import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {request,type IncomingHttpHeaders,type RequestListener,type Server} from 'node:http';
import {connect,type AddressInfo} from 'node:net';
import {hostname} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {Access} from '../../hub/src/access.ts';
import {WorkspaceAuth} from '../../hub/src/collaboration/auth.ts';
import {RunnerModels} from '../../hub/src/collaboration/execution.ts';
import {CollaborationLinks} from '../../hub/src/collaboration/links.ts';
import {workspaceServer} from '../../hub/src/collaboration/server.ts';
import {Collaboration} from '../../hub/src/collaboration/service.ts';
import {Store} from '../../hub/src/db.ts';
import {createHttpServer} from '../../hub/src/http.ts';
import {Hub} from '../../hub/src/hub.ts';
import {controlRequest,hubBlockers,registerRuntimeControl} from '../../hub/src/runtime-control.ts';
import {SkillStore} from '../../hub/src/skills.ts';
import type {CatalogModel,ModelCatalogs} from '../../shared/model-catalog.ts';
import type {RunnerToHub} from '../../shared/protocol.ts';
import type {SharedModelInfo} from '../../shared/shared-model.ts';
import {publicKey as fingerprint} from '../../hub/src/ssh-signature.ts';

// The whole path with disposable keys and folders: ssh-agent login, a real shared server, the hub's HTTP API.
const SECRET='비공개-고유문자열-7f3a9c';
const other={id:'other',device:'x'};
const stop=(server:Server)=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve());});
async function until(done:()=>unknown){
  const end=Date.now()+15_000;
  while(!await done()){if(Date.now()>end)throw Error('시간 초과');await delay(20);}
}
const files=(dir:string):string[]=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(join(dir,e.name)):e.isFile()?[join(dir,e.name)]:[]);

/** Only these engines are on this computer; each one fails at once, without a model. */
function bins(t:TestContext,...names:string[]){
  const bin=realpathSync(mkdtempSync('/tmp/desk-gw-bin-')),{PATH,PI_BIN}=process.env;
  for(const name of names)writeFileSync(join(bin,name),'#!/bin/sh\nexit 1\n',{mode:0o755});
  process.env.PATH=bin+':/usr/bin:/bin';delete process.env.PI_BIN;
  t.after(()=>{process.env.PATH=PATH;if(PI_BIN!==undefined)process.env.PI_BIN=PI_BIN;rmSync(bin,{recursive:true,force:true});});
  return bin;
}
async function fixture(t:TestContext){
  const dir=realpathSync(mkdtempSync('/tmp/desk-gw-'));
  const data=join(dir,'data'),far=join(dir,'far'),root=join(far,'project'),socket=join(dir,'rpc');
  for(const path of [data,far,root,join(data,'uploads'),join(dir,'local')])mkdirSync(path);
  const key=join(dir,'id');
  execFileSync('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-f',key]);
  const agent=execFileSync('/usr/bin/ssh-agent',['-s','-a',join(dir,'agent')],{encoding:'utf8'});
  const previous=process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK=join(dir,'agent');
  execFileSync('/usr/bin/ssh-add',['-q',key],{stdio:'ignore'});
  const publicKey=readFileSync(key+'.pub','utf8').split(' ').slice(0,2).join(' ');

  const farDb=new DatabaseSync(join(far,'workspace.sqlite')),auth=new WorkspaceAuth(farDb),s=new Collaboration(farDb);
  const me=await auth.enroll('민지',publicKey,()=>{});
  const project=s.create('공유',root,me,'민지'),thread=s.state({id:me,device:''},project).threads[0].id;
  s.change({id:me,device:''},project,other.id,'준호','Editor');
  const remote=workspaceServer(s,auth);
  // Holds every answer back to imitate a slow server.
  let wait=0;
  const handle=remote.listeners('request')[0] as RequestListener;
  remote.removeAllListeners('request').on('request',(req,res)=>{setTimeout(()=>handle(req,res),wait).unref();});
  await new Promise<void>(resolve=>remote.listen(socket,()=>resolve()));

  const store=new Store(join(data,'hub.db')),skills=new SkillStore(join(dir,'skills'));
  let hello=(_message:RunnerToHub)=>{};
  const hub=new Hub(store,{skills,runner:emit=>(hello=emit,{connected:true,id:'local',engines:new Set(['claude']),has:()=>false,handle:()=>{}})});
  const routes={open:0,closed:0};
  const make=()=>new CollaborationLinks(store.database,join(data,'collaboration'),skills,
    ()=>({socket,open:async()=>{routes.open++;},close:()=>{routes.closed++;}}));
  make().close();
  const id=randomUUID();
  store.database.prepare('INSERT INTO collaboration_links VALUES(?,?,?,?,?,1)').run(id,'shared-host',auth.ssh.workspaceId,4400,publicKey);
  const collaboration=make();
  const access=new Access(join(data,'token'),4317);
  const server=createHttpServer(hub,access,join(data,'uploads'),{collaboration,libraryPath:join(data,'hub.db')});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',()=>resolve()));
  const {port}=server.address() as AddressInfo;
  t.after(async()=>{
    await stop(server);await stop(remote);
    hub.dispose();store.database.close();farDb.close();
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
  const phone={host:hostname().replace(/\.local$/,'')+'.local:4317',cookie:access.addDevice('phone','10.0.0.2')[0].split(';')[0]};
  const run=(who:{id:string;device:string},text:string,result:string,on=thread)=>{
    const {seq}=s.submit(who,project,{thread:on,key:randomUUID(),engine:'claude',text});
    s.finish(who,seq,s.claim(who,project,on,0,seq)!.lease,result);
  };
  return {port,hello,dir,data,far,s,me:{id:me,device:'seed'},project,thread,store,hub,collaboration,id,http,open,phone,run,routes,farDb,
    base:'/api/workspaces/'+id,identity:{workspace:auth.ssh.workspaceId,fingerprint:fingerprint(publicKey).fingerprint},slow:(ms:number)=>{wait=ms;}};
}

test('공유 글은 요청한 화면에만 나오고, 로컬 파일과 에이전트 도구에는 남지 않는다',{timeout:60_000},async t=>{
  const f=await fixture(t);
  f.run(f.me,SECRET+' 질문',SECRET+' 답변');
  const local=f.hub.createProject('로컬',join(f.dir,'local')),task=f.hub.createTask(local.id,'작업','로컬 질문','default','claude');
  const plain=async()=>Promise.all(['/api/workspaces','/api/state','/api/feed','/api/message-sources'].map(async p=>{
    const {status,headers,text}=await f.http(p);
    return {status,type:headers['content-type'],cache:headers['cache-control'],text};
  }));
  const before=await plain();
  assert.equal(before[0].text,'[]');
  assert.equal((await f.http(f.base+'/state')).status,503,'화면이 열리기 전에는 준비 중이다');

  const page=f.open('/api/streams?shared=1'),old=f.open('/api/streams');
  await until(()=>page.packets.some(p=>p.source===f.id&&p.connected));
  const {json:[link],headers}=await f.http('/api/workspaces?shared=1');
  assert.equal(headers['cache-control'],'no-store');
  assert.deepEqual([link.id,link.name,link.shared.state,link.shared.connected,link.shared.events],[f.id,'shared-host','ready',true,2]);
  assert.ok(link.view_index>0&&link.shared.bytes>0);
  const state=await f.http(f.base+'/state');
  assert.equal(state.headers['cache-control'],'no-store');
  assert.deepEqual(state.json.tasks.map((x:any)=>x.id),[f.thread]);
  assert.match((await f.http(f.base+'/feed?before_ts=9999-12-31T23:59:59.999Z')).text,new RegExp(SECRET));
  assert.deepEqual((await f.http(f.base+'/feed/count')).json,{posts:2,tasks:1});
  assert.equal((await f.http(`${f.base}/tasks/${f.thread}/events`)).json.events.length,2);

  const sent=Date.now();
  f.run(other,'준호의 질문','준호의 답변');
  await until(()=>page.packets.filter(p=>p.source===f.id&&p.message?.type==='event').length===2);
  assert.ok(Date.now()-sent<5000);
  assert.ok(page.packets.filter(p=>p.source===f.id).every(p=>p.view_index===link.view_index));

  // Pages that do not ask for shared work see exactly what they did before.
  assert.deepEqual(await plain(),before);
  assert.ok(old.packets.every(p=>p.source===''));
  for(const [method,path] of [['POST',`/tasks/${f.thread}/fork`],['DELETE',''],['GET','/runners'],['GET','/ssh-peers'],['POST','/open']])
    assert.equal((await f.http(f.base+path,{method,...(method==='POST'&&{body:{text:'x'}})})).status,405,path);

  const token=f.hub.requests.sessionCredential(f.store.latestSession(task.id)!.id);
  const tool=async(name:string,args:object)=>(await f.http('/mcp',{method:'POST',headers:{'x-desk-session':token},
    body:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}})).text;
  assert.match(await tool('desk_search_messages',{query:'로컬 질문'}),/로컬 질문/);
  const found=JSON.parse(JSON.parse(await tool('desk_search_messages',{query:SECRET})).result.content[0].text);
  assert.doesNotMatch(JSON.stringify({...found,query:undefined}),new RegExp(SECRET));
  assert.doesNotMatch(await tool('desk_list_tasks',{}),new RegExp(f.thread));
  assert.doesNotMatch(await tool('desk_read_thread',{task_id:f.thread}),new RegExp(SECRET));
  f.store.database.exec('PRAGMA wal_checkpoint(FULL)');
  f.store.database.prepare('VACUUM INTO ?').run(join(f.data,'backup.db'));
  const written=files(f.dir).filter(path=>!path.startsWith(f.far));
  assert.ok(written.some(path=>path.endsWith('hub.db'))&&written.some(path=>path.endsWith('runner.sqlite')));
  for(const path of written)assert.ok(!readFileSync(path).includes(SECRET),path);
});

test('다른 기기에는 공유 항목을 주지 않고 로컬 화면은 그대로 동작한다',{timeout:60_000},async t=>{
  const f=await fixture(t);
  f.run(f.me,SECRET,SECRET);
  const page=f.open('/api/streams?shared=1');
  await until(()=>page.packets.some(p=>p.source===f.id&&p.connected));
  const {packets}=f.open('/api/streams?shared=1',f.phone);
  await until(()=>packets.some(p=>p.source===''&&p.connected));
  const list=await f.http('/api/workspaces?shared=1',{headers:f.phone});
  assert.deepEqual([list.status,list.json],[200,[]]);
  assert.equal((await f.http('/api/state',{headers:f.phone})).status,200);
  for(const path of ['/state','/feed','/feed/count',`/tasks/${f.thread}/events`]){
    const reply=await f.http(f.base+path+'?shared=1',{headers:f.phone});
    assert.equal(reply.status,403,path);
    assert.doesNotMatch(reply.text,new RegExp(SECRET));
  }
  assert.equal((await f.http(f.base+'/state',{headers:{origin:'https://other.example'}})).status,403);
  f.run(other,'새 글','새 답');
  await until(()=>page.packets.some(p=>p.message?.type==='event'));
  await delay(1200);
  assert.ok(packets.every(p=>p.source===''));
});

test('이 컴퓨터의 화면만 공유 요청을 중단할 수 있다',{timeout:60_000},async t=>{
  const f=await fixture(t);
  const {seq}=f.s.submit(f.me,f.project,{thread:f.thread,key:randomUUID(),engine:'claude',text:'#write 오래 걸리는 일'});
  f.s.claim(f.me,f.project,f.thread,0,seq);
  const path=f.base+`/tasks/${f.thread}/interrupt`,state=()=>f.farDb.prepare('SELECT state FROM turns WHERE seq=?').get(seq)!.state;
  assert.equal((await f.http(path,{method:'POST',body:{seq}})).status,503,'준비되기 전');
  const page=f.open('/api/streams?shared=1');
  await until(()=>page.packets.some(p=>p.source===f.id&&p.connected));
  for(const headers of [f.phone,{origin:'https://other.example'}])
    assert.equal((await f.http(path,{method:'POST',body:{seq},headers})).status,403);
  assert.equal(state(),'running');
  const [task]=(await f.http(f.base+'/state')).json.tasks;
  assert.deepEqual([task.shared.actions,task.queued],[['interrupt'],[]]);
  const reply=await f.http(path,{method:'POST',body:{seq}});
  assert.deepEqual([reply.status,reply.json],[200,{ok:true,stopped:true}]);
  assert.equal(state(),'stopping');
  assert.equal((await f.http(f.base+'/tasks/'+f.thread,{method:'DELETE'})).status,405);
});

test('요청과 새 스레드를 보내고, Pi에서 고른 모델 이름은 서버에 알리지 않는다',{timeout:60_000},async t=>{
  bins(t,'codex','claude','pi');
  const f=await fixture(t),model='omlx/minji-private-model';
  const read={checkedAt:'2026-12-27T00:00:00Z',updatedAt:'2026-12-27T00:00:00Z'};
  const engines=async()=>(await f.http('/api/collaboration/'+f.id,{method:'POST',body:{action:'engines'}})).json;
  assert.deepEqual((await engines()).engines.map((e:any)=>e.models.length),[0,0,0],'러너가 목록을 보내기 전');
  const hello=(models?:CatalogModel[]):RunnerToHub=>({type:'hello',runnerId:'local',host:'mac',sessions:[],capabilities:{engines:['claude','codex','pi'],close:true,modelCatalogs:{
    claude:{engine:'claude',...read,models:[{id:'opus-1',label:'Opus',aliases:['opus'],efforts:['low','max']}]},
    ...(models&&{pi:{engine:'pi',...read,models}})}}});
  f.hello(hello([{id:model,label:'민지 모델',efforts:['low']}]));
  const choices=await engines();
  assert.equal(choices.engineChoice,true);
  assert.deepEqual(choices.engines.map((e:any)=>[e.engine,e.available,e.models.map((m:any)=>m.id)]),[['codex',true,[]],['claude',true,['opus-1']],['pi',true,[model]]]);

  const page=f.open('/api/streams?shared=1');
  await until(()=>page.packets.some(p=>p.source===f.id&&p.connected));
  const post=(path:string,body:object,operation:string,headers={})=>f.http(f.base+path,{method:'POST',body,headers:{'x-desk-operation-id':operation,...headers}});
  const messages=`/tasks/${f.thread}/messages`,pi={text:'로컬로 봐줘',engine:'pi',model,effort:'low',shown_write:false};
  assert.equal((await post(messages,pi,'operation-phone',f.phone)).status,403);
  assert.equal((await post(messages,{...pi,effort:'max'},'operation-bad')).status,400);
  const sent=await post(messages,pi,'operation-pi');
  assert.equal(sent.status,200,sent.text);
  assert.deepEqual((await post(messages,pi,'operation-pi')).json,sent.json);
  // As after a restart, before the model list is read: only the request already sent can go again.
  f.hello(hello());
  assert.deepEqual((await post(messages,pi,'operation-pi')).json,sent.json);
  assert.equal((await post(messages,pi,'operation-pi-other')).status,400);
  f.hello(hello([{id:model,label:'민지 모델',efforts:['low']}]));
  const started=await post('/tasks',{project_id:f.project,text:'#opus 새 일',engine:'claude',effort:'max',shown_write:false},'operation-new');
  assert.equal(started.status,200,started.text);
  const own=await post('/tasks',{project_id:f.project,...pi},'operation-pi-new');
  assert.equal(own.status,200,own.text);
  const rows=f.farDb.prepare('SELECT engine,model,effort FROM turns ORDER BY seq').all().map(x=>({...x}));
  assert.deepEqual(rows,[{engine:'pi',model:null,effort:null},{engine:'claude',model:'opus-1',effort:null},{engine:'pi',model:null,effort:null}]);
  f.farDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  for(const file of files(f.far))assert.ok(!readFileSync(file).includes('minji-private-model'),file);
  // This computer runs them; the reason stays here.
  await until(async()=>(await f.http(f.base+'/state')).json.tasks.find((x:any)=>x.id===started.json.task_id)?.shared.problem);
  assert.doesNotMatch(JSON.stringify(f.s.state(other,f.project,started.json.task_id).entries),/로그인/);
});

test('공유 요청의 승인을 기다리는 동안에는 허브를 업데이트하지 않는다',{timeout:60_000},async t=>{
  const bin=realpathSync(mkdtempSync('/tmp/desk-gw-bin-')),{PATH}=process.env;
  // Stands in for Claude: always asks to run a command.
  const answer=JSON.stringify([{type:'result',session_id:'one',is_error:false,result:'{"action":"command","command":"true"}'}]);
  writeFileSync(join(bin,'claude'),`#!/bin/sh\ncat >/dev/null\necho '${answer}'\n`,{mode:0o755});
  process.env.PATH=bin+':/usr/bin:/bin';
  t.after(()=>{process.env.PATH=PATH;rmSync(bin,{recursive:true,force:true});});
  const f=await fixture(t),socket=join(f.dir,'ctl.sock');
  const control=(await registerRuntimeControl({role:'hub',socket,commit:'a'.repeat(40),ready:()=>true,blockers:()=>hubBlockers(f.hub),stop(){}}))!;
  t.after(()=>new Promise(r=>control.close(r)));
  const page=f.open('/api/streams?shared=1');
  await until(()=>page.packets.some(p=>p.source===f.id&&p.connected));
  const {instance}=(await controlRequest(socket,{action:'status'})).status;
  const prepare=()=>controlRequest(socket,{action:'prepare',instance});
  const free=await prepare();
  assert.equal(free.ok,true,free.error??'');
  await controlRequest(socket,{action:'cancel',instance,lease:free.lease});
  const sent=await f.http(f.base+`/tasks/${f.thread}/messages`,{method:'POST',headers:{'x-desk-operation-id':'operation-update'},
    body:{text:'#write 실행해줘',engine:'claude',shown_write:true}});
  assert.equal(sent.status,200,sent.text);
  let approval:{id:string}|undefined;
  await until(async()=>approval=(await f.http(f.base+'/state')).json.approvals[0]);
  assert.deepEqual(hubBlockers(f.hub),['승인 대기']);
  assert.equal((await prepare()).ok,false);
  assert.equal((await f.http(`${f.base}/approvals/${approval!.id}`,{method:'POST',body:{allow:false}})).status,200);
  await until(()=>!hubBlockers(f.hub).length);
  const after=await prepare();
  assert.equal(after.ok,true,after.error??'');
  await controlRequest(socket,{action:'cancel',instance,lease:after.lease});
});

test('공유 경로로 온 비정상 요청은 그 요청만 끝내고 허브는 계속 답한다',{timeout:60_000},async t=>{
  // The hub logs each request that was cut short.
  t.mock.method(console,'error',()=>{});
  const f=await fixture(t);
  f.run(f.me,'질문','답변'.repeat(9_000));
  const page=f.open('/api/streams?shared=1');
  await until(()=>page.packets.some(p=>p.source===f.id&&p.connected));
  /** Sends raw bytes and leaves after `ms`; Node fails this test on any unhandled rejection. */
  const raw=(text:string,ms?:number)=>new Promise<string>(resolve=>{
    let reply='';
    const socket=connect(f.port,'127.0.0.1',()=>{
      socket.write(text);
      if(ms!==undefined)setTimeout(()=>{if(ms%2)socket.destroy();else socket.resetAndDestroy();},ms);
    }).on('data',chunk=>{reply+=chunk;}).on('error',()=>{}).on('close',()=>resolve(reply));
  });
  const message=(method:string,path:string,body='',length=Buffer.byteLength(body))=>
    `${method} ${path} HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\ncontent-type: application/json\r\nx-desk-operation-id: operation-raw\r\ncontent-length: ${length}\r\n\r\n${body}`;
  const thread=`/tasks/${f.thread}`,requests:[string,string][]=[['GET','/state'],['GET',thread+'/events'],['GET','/feed'],['POST',thread+'/messages'],['POST','/tasks'],
    ['POST',thread+'/interrupt'],['POST','/approvals/x'],['DELETE',thread+'/queue/1']];
  const status=async(method:string,path:string,body?:string)=>Number(/^HTTP\/1\.1 (\d+)/.exec(await raw(message(method,path,body)))?.[1]);
  for(const [method,path] of requests){
    if(method!=='GET')for(const body of ['','{','null','[]','7','{"text":{}}']){
      const code=await status(method,f.base+path,body);
      assert.ok(code>=400&&code<500,`${method} ${path} ${body} ${code}`);
    }
  }
  for(const path of ['/%zz','/tasks/%zz/messages','/tasks/%E0%A4%A/interrupt','//','/tasks//messages'])for(const method of ['GET','POST']){
    const code=await status(method,f.base+path,'{}');
    assert.ok(code>=400&&code<500,`${method} ${path} ${code}`);
  }
  assert.equal(await status('GET','//'),400);
  const {n}=f.farDb.prepare('SELECT count(*) AS n FROM turns').get()!;
  // Pages leave at any moment: before the body is complete, while the server is asked, and while the answer is sent.
  f.slow(15);
  await Promise.all(requests.flatMap(([method,path])=>[0,1,4,9,20,41].flatMap(ms=>{
    const body=JSON.stringify({seq:1,allow:true});
    return [raw(message(method,f.base+path,method==='GET'?'':body),ms),...(method==='GET'?[]:[raw(message(method,f.base+path,'{"text":',500),ms)])];
  })));
  f.slow(0);
  await delay(300);
  assert.equal(f.farDb.prepare('SELECT count(*) AS n FROM turns').get()!.n,n);
  assert.equal((await f.http(f.base+'/state')).status,200);
  assert.equal((await f.http('/api/state')).status,200);
});

test('오류 응답을 만들다 실패한 요청도 그 요청만 끝난다',{timeout:60_000},async t=>{
  const f=await fixture(t);
  t.mock.method(console,'error',()=>{});
  // Its message cannot be read, so the usual error reply fails too.
  const error=Object.defineProperty(Error(),'message',{get(){throw Error('unreadable');}});
  const broken=t.mock.method(f.collaboration,'workspace',()=>{throw error;});
  const reply=await f.http(f.base+'/state');
  assert.deepEqual([reply.status,reply.json],[500,{error:'요청을 처리하지 못했습니다'}]);
  broken.mock.restore();
  assert.equal((await f.http('/api/state')).status,200);
});

test('모델 목록이 없는 동안 다시 보낸 요청은 다른 요청이라고 하지 않고 기다리게 한다',{timeout:60_000},async t=>{
  bins(t,'claude','codex');
  const f=await fixture(t),read={checkedAt:'2026-12-27T00:00:00Z',updatedAt:'2026-12-27T00:00:00Z'};
  const hello=(listed:boolean)=>f.hello({type:'hello',runnerId:'local',host:'mac',sessions:[],capabilities:{engines:['claude','codex'],close:true,modelCatalogs:listed?{
    claude:{engine:'claude',...read,models:[{id:'opus-1',label:'Opus',aliases:['opus'],efforts:['low']},{id:'claude-nova-1',label:'Nova',efforts:['low']}]},
    codex:{engine:'codex',...read,models:[{id:'gpt-1',label:'GPT',efforts:['low']}]}}:{}}});
  hello(true);
  const page=f.open('/api/streams?shared=1');
  await until(()=>page.packets.some(p=>p.source===f.id&&p.connected));
  const post=(path:string,body:object,operation:string)=>f.http(f.base+path,{method:'POST',headers:{'x-desk-operation-id':operation},body:{engine:'codex',shown_write:false,...body}});
  const reply=`/tasks/${f.thread}/messages`,start={project_id:f.project};
  const requests:[string,object][]=[[reply,{text:'#opus 일'}],[reply,{engine:'claude',model:'opus',text:'일'}],[reply,{text:'#nova #low 일'}],
    [reply,{text:'#nova #write 일',shown_write:true}],[reply,{text:'#write #nova 일',shown_write:true}],['/tasks',{...start,text:'#nova 새 일'}]];
  const first=[];
  for(const [i,[path,body]] of requests.entries()){
    const sent=await post(path,body,'operation-'+i);
    assert.equal(sent.status,200,sent.text);
    first.push(sent.json);
  }
  const count=()=>['turns','threads'].map(table=>f.farDb.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n),were=count();
  hello(false);
  for(const [i,[path,body]] of requests.entries()){
    const again=await post(path,body,'operation-'+i);
    assert.equal(again.status,503,again.text);
    assert.match(again.json.error,/그대로 다시 시도/);
  }
  // A request with its model's own ID needs no list, and a tag that is only text is not held back.
  const exact={engine:'claude',model:'opus-1',text:'#123 이슈'};
  hello(true);
  const known=(await post(reply,exact,'operation-exact')).json;
  hello(false);
  assert.deepEqual((await post(reply,exact,'operation-exact')).json,known);
  hello(true);
  for(const [i,[path,body]] of requests.entries())assert.deepEqual((await post(path,body,'operation-'+i)).json,first[i]);
  assert.deepEqual(count(),[Number(were[0])+1,were[1]]);
  // Another request is refused as before.
  for(const other of [{text:'#nova 일'},{text:'#opus 다른 일'},{text:'일'}])assert.equal((await post(reply,other,'operation-0')).status,409);
});

test('다시 보낸 요청의 태그는 설치된 엔진의 목록만 기다려 확인한다',{timeout:60_000},async t=>{
  const bin=bins(t,'claude','codex'),f=await fixture(t),read={checkedAt:'2026-12-27T00:00:00Z',updatedAt:'2026-12-27T00:00:00Z'};
  const lists={claude:{engine:'claude',...read,models:['opus-1','opus-2','claude-nova-1'].map(id=>({id,label:id,efforts:['low']}))},
    codex:{engine:'codex',...read,models:[{id:'gpt-1',label:'GPT',efforts:['low']}]}} as const;
  const hello=(...engines:('claude'|'codex')[])=>f.hello({type:'hello',runnerId:'local',host:'mac',sessions:[],capabilities:{engines,close:true,
    modelCatalogs:Object.fromEntries(engines.map(e=>[e,lists[e]])) as unknown as ModelCatalogs}});
  hello('claude','codex');
  const page=f.open('/api/streams?shared=1');
  await until(()=>page.packets.some(p=>p.source===f.id&&p.connected));
  const post=(body:object,operation:string)=>f.http(`${f.base}/tasks/${f.thread}/messages`,{method:'POST',headers:{'x-desk-operation-id':operation},body:{engine:'claude',shown_write:false,...body}});
  const nova={text:'#nova 일'},gpt={text:'#gpt-1 일'},exact={model:'opus-1',text:'#123 이슈'};
  const written={text:'#write 일',effort:'low',shown_write:true};
  const first=[];
  for(const [i,body] of [nova,gpt,exact,written].entries()){
    const sent=await post(body,'operation-'+i);
    assert.equal(sent.status,200,sent.text);
    first.push(sent.json);
  }
  // Either engine's list may be the one that has the tag.
  hello('codex');
  assert.equal((await post(nova,'operation-0')).status,503);
  // `#write` is not a model's tag, so another choice after it is another request.
  assert.equal((await post({...written,effort:undefined},'operation-3')).status,409);
  assert.deepEqual((await post(gpt,'operation-1')).json,first[1]);
  hello('claude');
  assert.equal((await post(gpt,'operation-1')).status,503);
  assert.deepEqual((await post(nova,'operation-0')).json,first[0]);
  // The runner may have an engine that this process does not find. It reads every list, and says when an engine is not there.
  rmSync(join(bin,'codex'));
  const says=(codex?:string)=>f.hello({type:'hello',runnerId:'local',host:'mac',sessions:[],capabilities:{engines:['claude','codex'],close:true,modelCatalogs:{claude:lists.claude,
    ...(codex&&{codex:{engine:'codex',models:[],checkedAt:read.checkedAt,updatedAt:null,error:codex}})} as unknown as ModelCatalogs}});
  for(const [error,guide] of [[undefined,/잠시 뒤 그대로/],['로그인하세요',/Codex의 설치와 로그인을 확인한 뒤 그대로/]] as const){
    says(error);
    const again=await post(gpt,'operation-1');
    assert.equal(again.status,503);
    assert.match(again.json.error,guide);
  }
  says('spawn codex ENOENT');
  assert.equal((await post({...exact,model:'opus-2'},'operation-2')).status,409);
  // Without Codex there is no list to wait for, so another model is another request.
  hello('claude');
  assert.deepEqual((await post(exact,'operation-2')).json,first[2]);
  assert.equal((await post({...exact,model:'opus-2'},'operation-2')).status,409);
});

test('러너가 연결되기 전이나 목록을 읽는 중에 다시 보낸 요청은 태그를 글로 읽지 않는다',{timeout:60_000},async t=>{
  // The engines are only where the runner looks for them.
  bins(t);
  const f=await fixture(t),read={checkedAt:'2026-12-27T00:00:00Z',updatedAt:'2026-12-27T00:00:00Z'};
  const claude={engine:'claude',...read,models:[{id:'claude-nova-1',label:'Nova',efforts:['low']}]};
  const known={supported:true,engines:['claude','codex'],defaults:{},catalogs:{claude}} as unknown as SharedModelInfo;
  // The gateway asks another process, as after a restart: it has read nothing yet.
  let info:()=>Promise<SharedModelInfo>=async()=>known;
  const restart=(next:typeof info)=>{info=next;f.collaboration.models=new RunnerModels({info:()=>info(),call:async()=>({notStarted:true})},()=>true);};
  restart(async()=>known);
  const page=f.open('/api/streams?shared=1');
  await until(()=>page.packets.some(p=>p.source===f.id&&p.connected));
  const post=(body:object,operation:string)=>f.http(`${f.base}/tasks/${f.thread}/messages`,{method:'POST',headers:{'x-desk-operation-id':operation},body:{engine:'codex',shown_write:false,...body}});
  const nova={text:'#nova 일'},written={text:'#nova #write 일',shown_write:true};
  const first=await post(nova,'operation-0');
  assert.equal(first.status,200,first.text);
  assert.equal(f.farDb.prepare('SELECT engine FROM turns WHERE seq=?').get(first.json.seq)!.engine,'claude');
  const count=()=>f.farDb.prepare('SELECT count(*) AS n FROM turns').get()!.n,were=count();

  const away={catalogs:{},defaults:{},engines:[]};
  for(const next of [async()=>away,async():Promise<SharedModelInfo>=>{throw Error('꺼짐');}]){
    restart(next);
    const again=await post(nova,'operation-0');
    assert.equal(again.status,503,again.text);
    assert.match(again.json.error,/러너가 연결된 뒤 그대로 다시 시도.*러너가 실행 중인지 확인/);
  }
  // An answer that takes a moment is waited for before the tag is read, also by a request sent for the first time.
  restart(async()=>{await delay(100);return known;});
  assert.deepEqual((await post(nova,'operation-0')).json,first.json);
  assert.equal(count(),were);
  restart(async()=>{await delay(100);return known;});
  const other=await post(written,'operation-1');
  assert.equal(other.status,200,other.text);
  assert.equal(f.farDb.prepare('SELECT engine FROM turns WHERE seq=?').get(other.json.seq)!.engine,'claude');
  // The same for a model sent by its name, on the way that reads no tags.
  restart(async()=>{await delay(100);return known;});
  const named=await f.http('/api/collaboration/'+f.id,{method:'POST',body:{action:'submit',project:f.project,
    input:{thread:f.thread,key:randomUUID(),engine:'claude',model:'claude-nova-1',text:'일'}}});
  assert.equal(named.status,200,named.text);
});

test('처음 보내는 요청도 태그일 수 있는 글로 시작하면 목록을 기다리고, 다른 글은 막지 않는다',{timeout:60_000},async t=>{
  bins(t,'claude','codex');
  const f=await fixture(t),read={checkedAt:'2026-12-27T00:00:00Z',updatedAt:'2026-12-27T00:00:00Z'};
  const claude={engine:'claude',...read,models:['claude-nova-1','opus-1'].map(id=>({id,label:id,efforts:['low']}))},codex={engine:'codex',...read,models:[{id:'gpt-1',label:'GPT',efforts:['low']}]};
  const failed=(error:string)=>({...codex,models:[],updatedAt:null,error}),away={catalogs:{},defaults:{},engines:[]};
  const knows=(catalogs:object)=>{
    const info={supported:true,engines:['claude','codex'],defaults:{},catalogs} as unknown as SharedModelInfo;
    f.collaboration.models=new RunnerModels({info:()=>info,call:async()=>({notStarted:true})},()=>true);
  };
  const leaves=()=>{f.collaboration.models=new RunnerModels({info:()=>away,call:async()=>({notStarted:true})},()=>true);};
  leaves();
  const page=f.open('/api/streams?shared=1');
  await until(()=>page.packets.some(p=>p.source===f.id&&p.connected));
  let n=0;
  const post=(body:{text:string}&Record<string,unknown>,operation='operation-'+ ++n,path=`/tasks/${f.thread}/messages`)=>
    f.http(f.base+path,{method:'POST',headers:{'x-desk-operation-id':operation},body:{engine:'codex',shown_write:/#write\s/.test(body.text),...body}});
  const count=()=>['turns','threads'].map(table=>Number(f.farDb.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n));
  const engine=(seq:number)=>f.farDb.prepare('SELECT engine,text FROM turns WHERE seq=?').get(seq);

  const held:[string,object,string][]=[['held-reply',{text:'#nova 일'},`/tasks/${f.thread}/messages`],['held-write',{text:'#write #nova 일'},`/tasks/${f.thread}/messages`],
    ['held-low',{text:'#low #nova 일'},`/tasks/${f.thread}/messages`],['held-task',{text:'#nova 새 일',project_id:f.project},'/tasks']];
  const none=count();
  for(const [operation,body,path] of held){
    const reply=await post(body as {text:string},operation,path);
    assert.equal(reply.status,503,reply.text);
    assert.match(reply.json.error,/#nova이\(가\) 모델 태그인지.*러너가 연결된 뒤 그대로 다시 시도.*러너가 실행 중인지 확인.*#nova의 #을 빼고/);
  }
  assert.deepEqual(count(),none,'서버에는 아무것도 만들지 않는다');
  // Text that cannot be a tag is taken without a runner, as before.
  for(const text of ['일','#write 일','# 제목\n본문','## 소제목','#123 이슈','#write #123 이슈','#한글 태그','본문 #nova','`#nova` 설명','    #nova','#write\n\n    #nova 일'])
    assert.equal((await post({text})).status,200,text);

  // Read, and still not a model's tag: it is text.
  knows({claude,codex});
  const text=await post({text:'#todo 정리'});
  assert.deepEqual([text.status,{...engine(text.json.seq)}],[200,{engine:'codex',text:'#todo 정리'}]);
  // The same requests go on with what they named.
  for(const [operation,body,path] of held){
    const reply=await post(body as {text:string},operation,path);
    assert.equal(reply.status,200,reply.text);
    assert.equal(engine(reply.json.seq)!.engine,'claude',operation);
  }
  // The list that is there may not have it.
  knows({claude});
  assert.match((await post({text:'#gpt-1 일'})).json.error,/잠시 뒤 그대로/);
  assert.equal((await post({text:'#nova 일'})).status,200);
  knows({claude,codex:failed('로그인하세요')});
  assert.match((await post({text:'#gpt-1 일'})).json.error,/Codex의 설치와 로그인을 확인/);
  assert.match((await post({text:'#write #todo 정리'})).json.error,/#todo의 #을 빼고/);
  // The list of the engine that a tag names is enough.
  for(const text of ['#claude #todo 정리','#opus-1 #todo 정리']){
    const {status,json}=await post({text});
    assert.deepEqual([status,{...engine(json.seq)}],[200,{engine:'claude',text:'#todo 정리'}],text);
  }
  knows({codex});
  assert.equal((await post({text:'#claude #nova 일'})).status,503);
  assert.equal((await post({text:'#codex #todo 정리'})).status,200);
  // Nothing more can come from an engine that is not there, or from a runner that gives no lists.
  knows({claude,codex:failed('spawn codex ENOENT')});
  assert.equal((await post({text:'#todo 정리'})).status,200);
  f.collaboration.models=new RunnerModels({info:()=>({...away,supported:false}),call:async()=>({unsupported:true})},()=>true);
  assert.equal((await post({text:'#todo 정리'})).status,200);
});

test('태그를 읽은 뒤 목록이 들어와도 읽지 못한 태그를 글로 접수하지 않는다',{timeout:60_000},async t=>{
  bins(t,'claude','codex');
  const f=await fixture(t),read={checkedAt:'2026-12-27T00:00:00Z',updatedAt:'2026-12-27T00:00:00Z'};
  const claude={engine:'claude',...read,models:[{id:'claude-nova-1',label:'Nova',efforts:['low']}]},codex={engine:'codex',...read,models:[{id:'gpt-1',label:'GPT',efforts:['low']}]};
  const info=(catalogs:object)=>({supported:true,engines:['claude','codex'],defaults:{},catalogs}) as unknown as SharedModelInfo;
  let asked=0;
  /** Every reading after the first one has all lists. */
  const first=(answer:()=>Promise<SharedModelInfo>)=>{
    asked=0;
    f.collaboration.models=new RunnerModels({info:()=>asked++?Promise.resolve(info({claude,codex})):answer(),call:async()=>({notStarted:true})},()=>true);
  };
  const page=f.open('/api/streams?shared=1');
  await until(()=>page.packets.some(p=>p.source===f.id&&p.connected));
  const epoch=(await f.http(f.base+'/state')).json.projects[0].shared.write_epoch;
  const count=()=>['turns','threads'].map(table=>Number(f.farDb.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n));
  const reply=`/tasks/${f.thread}/messages`,write={write:true,shown_write:true};
  const ways:[string,object][]=[[reply,{}],['/tasks',{project_id:f.project}],[reply,{...write,write_epoch:epoch}],
    // Another epoch makes the hub ask the shared server in between.
    [reply,{...write,write_epoch:epoch+1}]];
  const firsts:[string,()=>Promise<SharedModelInfo>][]=[['연결 전',async()=>({catalogs:{},defaults:{},engines:[]})],['실패',async()=>{throw Error('꺼짐');}],['Claude 목록 없음',async()=>({...info({codex}),supported:undefined})]];
  let n=0;
  for(const [name,answer] of firsts)for(const [path,over] of ways){
    const send=()=>f.http(f.base+path,{method:'POST',headers:{'x-desk-operation-id':'operation-'+n},body:{engine:'codex',shown_write:false,text:'#nova 일',...over}});
    n++;
    first(answer);
    const were=count(),held=await send();
    assert.equal(held.status,503,`${name} ${path} ${held.text}`);
    assert.deepEqual([count(),asked],[were,1],name);
    if('write_epoch' in over&&over.write_epoch!==epoch)continue;
    const sent=await send();
    assert.equal(sent.status,200,sent.text);
    assert.equal(f.farDb.prepare('SELECT engine FROM turns WHERE seq=?').get(sent.json.seq)!.engine,'claude');
  }
  // A model is confirmed by the lists it was read with too, and they are asked for once.
  const send=(body:object)=>f.http(f.base+reply,{method:'POST',headers:{'x-desk-operation-id':'operation-'+ ++n},body:{engine:'claude',shown_write:false,text:'일',...body}});
  first(async()=>info({codex}));
  assert.equal((await send({model:'claude-nova-1'})).status,400);
  assert.equal(asked,1);
  for(const body of [{text:'#low 일'},{text:'#nova 일'},{effort:'low'}]){
    first(async()=>info({claude,codex}));
    assert.deepEqual([(await send(body)).status,asked],[200,1],JSON.stringify(body));
  }
  // While the local workspace does not answer, only a request that needs the lists waits, and once.
  let fail=(_:Error)=>{};
  first(()=>new Promise((_,reject)=>{fail=reject;}));
  for(const text of ['일','#write 일','# 제목','#claude 일'])assert.equal((await send({text,shown_write:text==='#write 일'})).status,200,text);
  assert.equal(asked,0);
  let done=false;
  const waiting=send({model:'claude-nova-1'}).finally(()=>{done=true;});
  await until(()=>asked);await delay(100);
  assert.equal(done,false);
  fail(Error('시간 초과'));
  assert.equal((await waiting).status,400);
  assert.equal(asked,1);
});

test('회수, 연결 해제와 키 취소 뒤에는 글과 연결이 남지 않는다',{timeout:60_000},async t=>{
  const f=await fixture(t);
  const hidden=f.s.fork(other,f.project,'준호의 스레드');
  f.run(other,SECRET,SECRET,hidden);
  const page=f.open('/api/streams?shared=1');
  await until(()=>page.packets.some(p=>p.source===f.id&&p.connected));
  f.s.setAccess(other,f.project,hidden,'private',[],1);
  await until(()=>page.packets.some(p=>p.message?.type==='access_revoked'));
  assert.deepEqual(page.packets.find(p=>p.message?.type==='access_revoked').message.taskIds,[hidden]);
  assert.doesNotMatch((await f.http(f.base+'/state')).text,new RegExp(hidden));
  assert.equal((await f.http(`${f.base}/tasks/${hidden}/events`)).status,404);

  f.farDb.exec('UPDATE workspace_peer SET revoked=1;DELETE FROM ssh_session');
  const info=async()=>(await f.http('/api/workspaces?shared=1')).json[0]?.shared;
  await until(async()=>(await info()).state==='denied');
  assert.equal((await info()).events,undefined);
  assert.equal((await f.http(f.base+'/state')).status,403);
  f.farDb.exec('UPDATE workspace_peer SET revoked=0');
  await until(async()=>(await info()).state==='ready');

  await until(async()=>(await f.http('/api/collaboration/'+f.id,{method:'POST',body:{action:'disconnect'}})).status===200);
  const {closed}=f.routes;
  assert.ok(closed>0);
  assert.deepEqual((await f.http('/api/workspaces?shared=1')).json,[]);
  assert.notEqual((await f.http(f.base+'/state')).status,200);
  await until(()=>page.packets.findLast(p=>p.source===f.id)?.connected===false);
  const {open}=f.routes;
  await delay(2500);
  assert.equal(f.routes.open,open,'해제한 서버에는 더 묻지 않는다');
});

test('공유 서버가 늦게 답해도 로컬 응답은 늦어지지 않는다',{timeout:60_000},async t=>{
  const f=await fixture(t);
  const local=f.hub.createProject('로컬',join(f.dir,'local'));
  f.hub.createTask(local.id,'작업','로컬 질문','default','claude');
  f.slow(30_000);
  f.open('/api/streams?shared=1');
  await delay(2000);
  const started=performance.now();
  for(let i=0;i<20;i++)for(const path of ['/api/state','/api/feed','/api/workspaces?shared=1'])assert.equal((await f.http(path)).status,200);
  const each=(performance.now()-started)/60;
  t.diagnostic(`응답 평균 ${each.toFixed(1)}ms`);
  assert.ok(each<100);
  assert.equal((await f.http(f.base+'/state')).status,503);
});

test('창 여러 개가 같은 변경을 받고, 마지막 창을 닫으면 더 묻지 않는다',{timeout:60_000},async t=>{
  const f=await fixture(t);
  const pages=Array.from({length:3},()=>f.open('/api/streams?shared=1'));
  const from=(page:{packets:any[]})=>page.packets.filter(p=>p.source===f.id);
  await until(()=>pages.every(page=>from(page).some(p=>p.connected)));
  const events=(page:{packets:any[]})=>from(page).filter(p=>p.message?.type==='event').map(p=>p.message.event.payload.text);
  f.run(other,'하나','둘');
  await until(()=>pages.every(page=>events(page).length===2));
  pages[0].close();
  f.run(other,'셋','넷');
  await until(()=>pages.slice(1).every(page=>events(page).length===4));
  assert.deepEqual(events(pages[1]),['하나','둘','셋','넷']);
  pages[1].close();pages[2].close();
  const checked=async()=>(await f.http('/api/workspaces?shared=1')).json[0].shared.checked_at;
  await delay(2500);
  const last=await checked();
  await delay(2500);
  assert.equal(await checked(),last);
  assert.equal((await f.http(f.base+'/state')).status,503,'창이 없는 동안에는 회수를 알 수 없어 글을 주지 않는다');
  const again=f.open('/api/streams?shared=1');
  await until(()=>from(again).some(p=>p.connected));
  assert.equal((await f.http(f.base+'/state')).status,200);
});

test('화면 순번은 연결마다 하나이고 다시 연결해도 바뀌지 않는다',{timeout:60_000},async t=>{
  const f=await fixture(t);
  assert.equal(f.store.database.prepare('SELECT count(*) AS n FROM workspace_view_index').get()!.n,0,'요청하기 전에는 기록하지 않는다');
  const index=async()=>(await f.http('/api/workspaces?shared=1')).json[0].view_index;
  const first=await index();
  assert.equal(await index(),first);
  assert.equal(f.store.database.prepare('SELECT count(*) AS n FROM workspace_view_index').get()!.n,1);
  await until(async()=>(await f.http('/api/collaboration/'+f.id,{method:'POST',body:{action:'disconnect'}})).status===200);
  const again=await f.http('/api/collaboration',{method:'POST',body:{address:'shared-host',port:4400,...f.identity}});
  assert.deepEqual([again.status,again.json.id],[200,f.id],again.text);
  assert.equal(await index(),first);
});
