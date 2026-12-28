import type {TestContext} from 'node:test';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {request,type IncomingHttpHeaders,type RequestListener,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {hostname} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {Access} from '../../hub/src/access.ts';
import {WorkspaceAuth} from '../../hub/src/collaboration/auth.ts';
import {CollaborationLinks} from '../../hub/src/collaboration/links.ts';
import {workspaceServer} from '../../hub/src/collaboration/server.ts';
import {Collaboration} from '../../hub/src/collaboration/service.ts';
import {Store} from '../../hub/src/db.ts';
import {createHttpServer} from '../../hub/src/http.ts';
import {UpdateService} from '../../hub/src/update-service.ts';
import {Hub} from '../../hub/src/hub.ts';
import {SkillStore} from '../../hub/src/skills.ts';
import type {RunnerToHub} from '../../shared/protocol.ts';
import {publicKey as fingerprint} from '../../hub/src/ssh-signature.ts';

// The whole path with disposable keys and folders: ssh-agent login, a real shared server, the hub's HTTP API.
export const SECRET='비공개-고유문자열-7f3a9c';
export const other={id:'other',device:'x'};
const stop=(server:Server)=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve());});
export async function until(done:()=>unknown){
  const end=Date.now()+15_000;
  while(!await done()){if(Date.now()>end)throw Error('시간 초과');await delay(20);}
}
export const files=(dir:string):string[]=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(join(dir,e.name)):e.isFile()?[join(dir,e.name)]:[]);

/**
 * `port`: a fixed one lets a page come back to the same hub after `restart`. `admin`: I may add folders of `far` as projects.
 * `linked` false: the hub does not know the server yet, and the ssh-agent holds the key of a `guest` too.
 */
export async function fixture(t:Pick<TestContext,'after'>,{port:fixed=0,admin=false,linked=true}:{port?:number;admin?:boolean;linked?:boolean}={}){
  const dir=realpathSync(mkdtempSync('/tmp/desk-gw-'));
  const data=join(dir,'data'),far=join(dir,'far'),root=join(far,'project'),socket=join(dir,'rpc');
  for(const path of [data,far,root,join(data,'uploads'),join(dir,'local')])mkdirSync(path);
  const key=join(dir,'id');
  execFileSync('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-f',key]);
  const agent=execFileSync('/usr/bin/ssh-agent',['-s','-a',join(dir,'agent')],{encoding:'utf8'});
  const previous=process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK=join(dir,'agent');
  execFileSync('/usr/bin/ssh-add',['-q',key],{stdio:'ignore'});
  const keyOf=(path:string)=>readFileSync(path+'.pub','utf8').split(' ').slice(0,2).join(' ');
  const publicKey=keyOf(key),guestKey=join(dir,'guest');
  execFileSync('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-C','guest','-f',guestKey]);
  if(!linked)execFileSync('/usr/bin/ssh-add',['-q',guestKey],{stdio:'ignore'});

  const farDb=new DatabaseSync(join(far,'workspace.sqlite')),auth=new WorkspaceAuth(farDb),s=new Collaboration(farDb);
  const me=await auth.enroll('민지',publicKey,()=>{});
  const project=s.create('공유',root,me,'민지'),thread=s.state({id:me,device:''},project).threads[0].id;
  s.change({id:me,device:''},project,other.id,'준호','Editor');
  const own=join(far,'server');mkdirSync(own);
  const remote=workspaceServer(s,auth,admin?{admin:me,ownerName:'민지',home:far,data:own}:undefined);
  // Holds every answer back to imitate a slow server.
  let wait=0,down=false;
  const handle=remote.listeners('request')[0] as RequestListener;
  remote.removeAllListeners('request').on('request',(req,res)=>{if(down)return void req.destroy();setTimeout(()=>handle(req,res),wait).unref();});
  await new Promise<void>(resolve=>remote.listen(socket,()=>resolve()));

  const skills=new SkillStore(join(dir,'skills')),routes={open:0,closed:0},id=randomUUID();
  let hello=(_message:RunnerToHub)=>{};
  const start=async()=>{
    const store=new Store(join(data,'hub.db'));
    const hub=new Hub(store,{skills,runner:emit=>(hello=emit,{connected:true,id:'local',engines:new Set(['claude']),has:()=>false,handle:()=>{}})});
    const make=()=>new CollaborationLinks(store.database,join(data,'collaboration'),skills,
      ()=>({socket,open:async()=>{routes.open++;if(down)throw Error('연결할 수 없습니다');},close:()=>{routes.closed++;}}));
    make().close();
    if(linked)store.database.prepare('INSERT OR IGNORE INTO collaboration_links VALUES(?,?,?,?,?,1)').run(id,'shared-host',auth.ssh.workspaceId,4400,publicKey);
    const collaboration=make(),access=new Access(join(data,'token'),fixed||4317);
    // Without its own it reads this computer's installed desk, and looks for a newer version of that one.
    const updates=new UpdateService({configPath:join(data,'update.json')});
    const server=createHttpServer(hub,access,join(data,'uploads'),{collaboration,updates,libraryPath:join(data,'hub.db')});
    await new Promise<void>(resolve=>server.listen(fixed,'127.0.0.1',()=>resolve()));
    return {store,hub,collaboration,access,server,end:async()=>{await stop(server);hub.dispose();store.database.close();}};
  };
  let now=await start();
  const {store,hub,collaboration,access}=now,{port}=now.server.address() as AddressInfo;
  t.after(async()=>{
    await now.end();await stop(remote);
    farDb.close();
    process.kill(Number(agent.match(/SSH_AGENT_PID=(\d+)/)![1]));
    if(previous===undefined)delete process.env.SSH_AUTH_SOCK;else process.env.SSH_AUTH_SOCK=previous;
    rmSync(dir,{recursive:true,force:true});
  });
  const http=(path:string,{method='GET',body,headers={}}:{method?:string;body?:object;headers?:Record<string,string>}={})=>
    new Promise<{status:number;headers:IncomingHttpHeaders;text:string;json:any}>((resolve,reject)=>{
      const req=request({host:'127.0.0.1',port,path,method,agent:false,headers:{'content-type':'application/json',...headers}},res=>{
        let text='';res.setEncoding('utf8').on('data',c=>{text+=c;}).on('end',()=>{
          let json;try{json=JSON.parse(text);}catch{/* not JSON */}
          resolve({status:res.statusCode!,headers:res.headers,text,json});
        });
      }).on('error',reject);
      req.end(body&&JSON.stringify(body));
    });
  const open=(path:string,headers:Record<string,string>={})=>{
    const packets:any[]=[];
    let rest='';
    const req=request({host:'127.0.0.1',port,path,agent:false,headers},res=>{
      res.setEncoding('utf8').on('data',chunk=>{
        rest+=chunk;
        const frames=rest.split('\n\n');rest=frames.pop()!;
        for(const frame of frames)if(frame.startsWith('data: '))packets.push(JSON.parse(frame.slice(6)));
      }).on('error',()=>{});
    }).on('error',()=>{});
    req.end();
    const close=()=>req.destroy();
    t.after(close);
    return {packets,close};
  };
  const phone={host:hostname().replace(/\.local$/,'')+`.local:${fixed||4317}`,cookie:access.addDevice('phone','10.0.0.2')[0].split(';')[0]};
  const run=(who:{id:string;device:string},text:string,result:string,on=thread)=>{
    const {seq}=s.submit(who,project,{thread:on,key:randomUUID(),engine:'claude',text});
    s.finish(who,seq,s.claim(who,project,on,0,seq)!.lease,result);
  };
  return {hello,dir,data,far,s,auth,socket,guest:keyOf(guestKey),me:{id:me,device:'seed'},project,thread,store,hub,collaboration,id,port,http,open,phone,run,routes,farDb,
    base:'/api/workspaces/'+id,identity:{workspace:auth.ssh.workspaceId,fingerprint:fingerprint(publicKey).fingerprint},slow:(ms:number)=>{wait=ms;},
    /** The shared server cannot be reached. */
    offline:(on:boolean)=>{down=on;},
    restart:async()=>{await now.end();now=await start();}};
}
