// A shared request through the real processes: gateway, local workspace and runner daemon, each of which can be
// killed. The shared server is real too; a script stands in for Claude, and no login or model of this computer is used.
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn,type ChildProcess} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {connect,createServer,type Server} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {WorkspaceAuth} from '../../hub/src/collaboration/auth.ts';
import {Commands} from '../../hub/src/collaboration/commands.ts';
import {workspaceServer} from '../../hub/src/collaboration/server.ts';
import {Collaboration} from '../../hub/src/collaboration/service.ts';
import {Store} from '../../hub/src/db.ts';
import {AccountProfiles} from '../../hub/src/runner/account-profiles.ts';
import {runnerToken} from '../../hub/src/runner/wire.ts';
import {SharedWorkspace} from '../../hub/src/shared-workspace.ts';

const SECRET='공유-고유문자열-41c8e7';
const src=(path:string)=>resolve(import.meta.dirname,'../../hub/src',path);
// The processes keep working meanwhile: a file, such as a database's journal, can go away while this looks.
const gone=<T>(read:()=>T,none:T)=>{try{return read();}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return none;throw e;}};
const files=(dir:string):string[]=>gone(()=>readdirSync(dir,{withFileTypes:true}),[]).flatMap(e=>e.isDirectory()?files(join(dir,e.name)):e.isFile()?[join(dir,e.name)]:[]);
async function until<T>(read:()=>T|Promise<T>,what:string):Promise<NonNullable<T>>{
  const end=Date.now()+20_000;
  for(;;){
    const value=await read();
    if(value)return value;
    if(Date.now()>end)throw Error('시간 초과: '+what);
    await delay(40);
  }
}
async function freePort(){
  const server=createServer().listen(0,'127.0.0.1');
  await once(server,'listening');
  const {port}=server.address() as {port:number};
  await new Promise(done=>server.close(done));
  return port;
}
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};

/**
 * Stands in for Claude. A word in the request decides the answer: SLOW waits for a file, LIMIT asks for a command and
 * then reaches the account's limit. Like the real one, it keeps a session in its folder and refuses an unknown one.
 */
const CLAUDE=`#!/usr/bin/env node
const fs=require('fs'),path=require('path'),root=path.dirname(__dirname),args=process.argv.slice(2);
const {CLAUDE_CONFIG_DIR:home='',CLAUDE_SECURESTORAGE_CONFIG_DIR:login}=process.env;
if(args[0]==='auth'){console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',email:path.basename(home)+'@example.invalid',orgName:'o'}));process.exit();}
if(args[0]!=='-p'||!args.includes('--verbose')||args.includes('stream-json'))process.exit(1);
const input=fs.readFileSync(0,'utf8'),at=args.indexOf('--resume'),old=at<0?undefined:args[at+1];
const session=old||require('crypto').randomUUID(),file=path.join(home,'projects','x',session+'.jsonl');
if(old&&!fs.existsSync(file))process.exit(1);
const model=args.includes('--model')?args[args.indexOf('--model')+1]:null;
fs.appendFileSync(path.join(root,'calls.jsonl'),JSON.stringify({pid:process.pid,account:path.basename(login||''),home,folder:path.dirname(fs.realpathSync(path.join(home,'projects'))),old,model,input})+'\\n');
fs.mkdirSync(path.dirname(file),{recursive:true});
fs.appendFileSync(file,input+'\\n');
const done=(result,more=[])=>console.log(JSON.stringify([...more,{type:'result',session_id:session,is_error:false,result}]));
const request=old?'':JSON.parse(input.split('\\n').at(-1)).currentRequest.text;
if(/LIMIT/.test(fs.readFileSync(file,'utf8'))&&(old||/LIMIT/.test(request))){
  if(!old)done('{"action":"command","command":"make check"}');
  else{console.log(JSON.stringify([{type:'rate_limit_event',rate_limit_info:{status:'rejected',rateLimitType:'five_hour',resetsAt:Math.floor(Date.now()/1000)+3600}},
    {type:'result',session_id:session,is_error:true,result:'limit'}]));process.exitCode=1;}
}else if(/SLOW/.test(request)){
  const end=Date.now()+30000;
  const wait=()=>fs.existsSync(path.join(root,'release'))||Date.now()>end?done('늦은 답'):setTimeout(wait,50);
  wait();
}else done('답 '+(request||'도구')+' ${SECRET}');
`;

async function fixture(t:TestContext,{accounts=['A','B'],start=true}={}){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-se-'))),far=join(dir,'far'),root=join(far,'project');
  for(const path of [root,join(dir,'bin'),join(dir,'home'),join(dir,'original')])mkdirSync(path,{recursive:true});
  writeFileSync(join(dir,'bin','claude'),CLAUDE,{mode:0o755});
  // Neither the login keychain nor the network of this computer.
  writeFileSync(join(dir,'bin','security'),'#!/bin/sh\nexit 44\n',{mode:0o755});
  const [hubPort,localPort,runnerPort]=[await freePort(),await freePort(),await freePort()];
  const key=join(dir,'id'),agent=join(dir,'agent');
  execFileSync('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-f',key]);
  const agentPid=Number(execFileSync('/usr/bin/ssh-agent',['-s','-a',agent],{encoding:'utf8'}).match(/SSH_AGENT_PID=(\d+)/)![1]);
  execFileSync('/usr/bin/ssh-add',['-q',key],{stdio:'ignore',env:{...process.env,SSH_AUTH_SOCK:agent}});
  const publicKey=readFileSync(key+'.pub','utf8').split(' ').slice(0,2).join(' ');

  const farDb=new DatabaseSync(join(far,'workspace.sqlite')),auth=new WorkspaceAuth(farDb),service=new Collaboration(farDb);
  const me=await auth.enroll('민지',publicKey,()=>{});
  const project=service.create('공유',root,me,'민지'),first=service.state({id:me,device:''},project).threads[0].id;
  const commands:string[]=[];
  t.mock.method(Commands.prototype,'run',async(s:Collaboration,a:any,seq:number,lease:string,command:string)=>{
    s.active(a,seq,lease,true);commands.push(command);return {code:0,output:'명령 결과'};
  });
  const remote=workspaceServer(service,auth);
  await new Promise<void>(done=>remote.listen(join(dir,'rpc'),()=>done()));

  const env:NodeJS.ProcessEnv={PATH:[join(dir,'bin'),dirname(process.execPath),'/usr/bin','/bin'].join(':'),HOME:join(dir,'home'),TMPDIR:process.env.TMPDIR,USER:'nobody',LANG:'en_US.UTF-8',
    CLAUDE_CONFIG_DIR:join(dir,'original'),SSH_AUTH_SOCK:agent,HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1',
    AGENT_DESK_DB:join(dir,'desk.db'),AGENT_DESK_GATEWAY_DB:join(dir,'gateway.db'),AGENT_DESK_UPDATE_SOCKET:'',AGENT_DESK_MANAGED_RUNNERS:'1',HOST:'127.0.0.1',PORT:String(hubPort),
    AGENT_DESK_SHARED_PORT:String(localPort),RUNNER_PORT:String(runnerPort)};
  const profiles=new AccountProfiles(join(dir,'request-receipts.db.profiles'),join(dir,'original'),
    async env=>({loggedIn:true,authMethod:'claude.ai',email:env.CLAUDE_CONFIG_DIR!.split('/').at(-1)+'@example.invalid',orgName:'o'}));
  const account:Record<string,string>={};
  for(const name of accounts){account[name]=profiles.create(name).id;await profiles.check(account[name]);}

  const authority=new Store(env.AGENT_DESK_DB!),{token}=new SharedWorkspace(undefined,authority).grant('gateway');
  authority.database.close();
  const gatewayDb=new Store(join(dir,'gateway.db')),link=randomUUID();
  gatewayDb.database.exec(`CREATE TABLE IF NOT EXISTS collaboration_links(id TEXT PRIMARY KEY,address TEXT NOT NULL UNIQUE,workspace TEXT NOT NULL UNIQUE,
    port INTEGER NOT NULL,key TEXT NOT NULL,enabled INTEGER NOT NULL)`);
  gatewayDb.database.prepare('INSERT INTO collaboration_links VALUES(?,?,?,?,?,1)').run(link,'shared-host',auth.ssh.workspaceId,4400,publicKey);
  gatewayDb.database.close();

  const running=new Map<string,ChildProcess>();
  type Name='daemon'|'local'|'gateway';
  const launch=async(name:Name)=>{
    const url=`http://127.0.0.1:${localPort}/`;
    const child=spawn(process.execPath,name!=='gateway'?[src(`runner/${name}.ts`)]
      :[resolve(import.meta.dirname,'shared-gateway-process.ts'),dir,url,token,String(hubPort)],{env,stdio:['ignore','pipe','pipe','ipc']});
    running.set(name,child);
    let log='';
    child.stderr!.on('data',c=>{log+=c;});child.stdout!.on('data',c=>{log+=c;});
    await until(()=>{
      if(child.exitCode!==null)throw Error(`${name}: ${log}`);
      return log.includes({daemon:'listening on',local:'로컬 작업공간:',gateway:'ready'}[name]);
    },name+' 시작');
  };
  const kill=async(name:Name)=>{
    const child=running.get(name);
    running.delete(name);
    if(!child||child.exitCode!==null||child.signalCode)return;
    const exit=once(child,'exit');child.kill('SIGKILL');await exit;
  };
  const api=async(path:string,body?:object,headers:Record<string,string>={})=>{
    const reply=await fetch(`http://127.0.0.1:${hubPort}/api${path}`,{method:body?'POST':'GET',headers:{'content-type':'application/json',...headers},...(body&&{body:JSON.stringify(body)})});
    return {status:reply.status,body:await reply.json() as any};
  };
  const ui=async(body:object)=>{
    const reply=await api('/collaboration/'+link,body);
    assert.equal(reply.status,200,JSON.stringify(reply.body));
    return reply.body;
  };
  const model=(credential:string,body:object)=>fetch(`http://127.0.0.1:${localPort}/v1/shared-model`,{method:'POST',
    headers:{authorization:'Bearer '+credential,'content-type':'application/json','x-workspace-id':workspaceId()},body:JSON.stringify(body)});
  const connected=()=>until(async()=>(await ui({action:'engines'})).engines.find((e:any)=>e.engine==='claude')?.available
    &&(await model(token,{action:'info'}).then(r=>r.json()) as any).supported!==undefined,'러너 연결');
  const workspaceId=()=>{
    const db=new DatabaseSync(join(dir,'gateway.db'),{readOnly:true});
    try{return String(db.prepare('SELECT workspace_id FROM workspace_link').get()!.workspace_id);}finally{db.close();}
  };
  t.after(async()=>{
    writeFileSync(join(dir,'release'),'');
    for(const name of ['gateway','local','daemon'] as const)await kill(name);
    await until(()=>calls().every(call=>!alive(call.pid)),'모델 종료');
    remote.closeAllConnections();await new Promise(done=>remote.close(done));
    farDb.close();process.kill(agentPid);
    rmSync(dir,{recursive:true,force:true,maxRetries:3});
  });
  const calls=():{pid:number;account:string;home:string;folder:string;old?:string;model:string|null;input:string}[]=>
    existsSync(join(dir,'calls.jsonl'))?readFileSync(join(dir,'calls.jsonl'),'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line)):[];
  const send=(text:string,thread=first)=>ui({action:'submit',project,input:{thread,key:randomUUID(),engine:'claude',text}});
  const row=(seq:number)=>farDb.prepare('SELECT * FROM turns WHERE seq=?').get(seq) as {state:string};
  const settled=(seq:number)=>until(()=>['done','failed'].includes(row(seq).state)&&row(seq).state,'요청 '+seq);
  const problem=async(seq:number)=>(await ui({action:'state',project})).problems.find((p:any)=>p.seq===seq)?.text;
  const history=(call:{input:string})=>JSON.parse(call.input.split('\n').at(-1)!).publicHistory.map((e:any)=>e.text);
  const blockers=async(name:'gateway')=>{const child=running.get(name)!,reply=once(child,'message');child.send('blockers');return (await reply)[0] as string[];};
  if(start){await launch('daemon');await launch('local');await launch('gateway');await connected();}
  const pause=(name:Name)=>running.get(name)!.kill('SIGSTOP');
  const stop=async(name:Name)=>{const child=running.get(name)!,exit=once(child,'exit');child.kill('SIGTERM');await exit;};
  return {link,url:`http://127.0.0.1:${hubPort}`,dir,env,pause,stop,model,token,account,project,first,me,service,commands,calls,send,settled,row,problem,history,launch,kill,connected,api,ui,blockers,runnerPort,
    data:()=>files(dir).filter(path=>!path.startsWith(far)&&!path.startsWith(join(dir,'bin'))&&!path.endsWith('calls.jsonl'))};
}

test('데스크의 기본 계정으로 실행하고, 계정이 바뀌면 전체 기록으로 시작하고, 로컬 기록에는 남지 않는다',{timeout:90_000},async t=>{
  const f=await fixture(t);
  const one=await f.send(SECRET+' 하나');
  assert.equal(one.notice,undefined);
  assert.equal(await f.settled(one.seq),'done',await f.problem(one.seq));
  assert.equal(await f.settled((await f.send('둘')).seq),'done');
  const [a,b]=f.calls();
  assert.deepEqual([a.account,a.old,b.account,!!b.old],[f.account.A,undefined,f.account.A,true]);
  assert.deepEqual(f.history(b),[],'같은 계정은 세션을 이어 간다');

  // The user puts the other account first.
  await f.kill('daemon');
  new AccountProfiles(join(f.dir,'request-receipts.db.profiles'),join(f.dir,'original')).setPriority(f.account.B,1);
  await f.launch('daemon');await f.connected();
  assert.equal(await f.settled((await f.send('셋')).seq),'done');
  const third=f.calls()[2];
  assert.deepEqual([third.account,third.old],[f.account.B,undefined]);
  assert.equal(f.history(third).length,4,'다른 계정은 전체 공개 기록으로 시작한다');
  assert.notEqual(third.folder,a.folder);

  // The model's own session holds the text, as before. Nothing else on this computer does.
  const kept=f.data().filter(path=>gone(()=>readFileSync(path).includes(SECRET),false));
  assert.ok(kept.length>0&&kept.every(path=>path.includes('/collaboration/')&&path.includes('/projects/')),kept.join('\n'));
});

test('데스크의 스레드에서 보낸 공유 요청도 로컬 기본 러너로 실행하고, 쓰는 중에는 알리지 않고 완성된 답만 한 번 보인다',{timeout:90_000},async t=>{
  const f=await fixture(t),end=new AbortController(),desk=`/workspaces/${f.link}`,packets:any[]=[];
  t.after(()=>end.abort());
  const stream=await fetch(f.url+'/api/streams?shared=1',{signal:end.signal});
  void (async()=>{
    const decoder=new TextDecoder();let rest='';
    for await(const part of stream.body as unknown as AsyncIterable<Uint8Array>){
      const frames=(rest+decoder.decode(part,{stream:true})).split('\n\n');rest=frames.pop()!;
      for(const frame of frames)if(frame.startsWith('data: '))packets.push(JSON.parse(frame.slice(6)));
    }
  })().catch(()=>{});
  await until(()=>packets.some(p=>p.source===f.link&&p.connected),'공유 연결');
  const sent=await f.api(`${desk}/tasks/${f.first}/messages`,{text:'SLOW 일',engine:'claude',shown_write:false},{'x-desk-operation-id':'desk-send-1'});
  assert.equal(sent.status,200,JSON.stringify(sent.body));
  await until(()=>f.calls().length,'모델 시작');
  assert.equal(f.calls()[0].account,f.account.A,'데스크의 기본 계정');
  const own=()=>packets.filter(p=>p.source===f.link&&p.message?.type==='event').map(p=>p.message.event);
  const texts=async()=>(await f.api(`${desk}/tasks/${f.first}/events`)).body.events.map((e:any)=>e.payload.text);
  await until(()=>own().length,'질문');await delay(1500);
  assert.ok(own().every((e:any)=>e.kind==='user'),JSON.stringify(own()));
  assert.deepEqual((await texts()).length,1);
  writeFileSync(join(f.dir,'release'),'');
  assert.equal(await f.settled(sent.body.seq),'done');
  await until(()=>own().some((e:any)=>e.payload.text==='늦은 답'),'답');
  const answers=own().filter((e:any)=>e.payload.text==='늦은 답');
  assert.equal(new Set(answers.map((e:any)=>e.id)).size,1);
  assert.equal((await texts()).filter((x:string)=>x==='늦은 답').length,1);
});

test('명령을 실행한 뒤 한도에 걸리면 계정을 바꾸거나 명령을 반복하지 않고 끝내고, 다음 요청은 다른 계정으로 시작한다',{timeout:90_000},async t=>{
  const f=await fixture(t);
  const {seq}=await f.send('#write LIMIT 점검');
  const approval=await until(async()=>(await f.ui({action:'state',project:f.project})).approvals[0],'승인 요청');
  assert.deepEqual(await f.blockers('gateway'),['승인 대기']);
  await f.ui({action:'approve',id:approval.id,allow:true});
  assert.equal(await f.settled(seq),'failed');
  assert.match(await f.problem(seq),/사용 한도에 걸려.*바꾸지 않았습니다/);
  assert.deepEqual(f.commands,['make check']);
  assert.deepEqual(f.calls().map(c=>c.account),[f.account.A,f.account.A]);
  assert.doesNotMatch(JSON.stringify(f.service.state({id:f.me,device:''},f.project).entries),/한도/);
  await until(()=>JSON.parse(readFileSync(join(f.dir,'request-receipts.db.profiles/profiles.json'),'utf8')).exhausted?.[f.account.A],'한도 기록');
  assert.equal(await f.settled((await f.send('다음')).seq),'done');
  assert.equal(f.calls()[2].account,f.account.B);
  await delay(2000);
  assert.deepEqual([f.commands.length,f.calls().length],[1,3]);
});

test('두 요청을 동시에 실행하고, 그동안 업데이트와 실행 방식 변경을 막는다',{timeout:90_000},async t=>{
  const f=await fixture(t);
  const other=f.service.fork({id:f.me,device:''},f.project,'다른 스레드');
  const one=await f.send('SLOW 하나'),two=await f.send('SLOW 둘',other);
  await until(()=>f.calls().length===2,'동시 실행');
  assert.ok((await f.blockers('gateway')).includes('실행 중인 턴'));
  assert.equal((await f.api('/collaboration/execution',{execution:'gateway'})).status,409);
  writeFileSync(join(f.dir,'release'),'');
  assert.deepEqual([await f.settled(one.seq),await f.settled(two.seq)],['done','done']);
  assert.equal(new Set(f.calls().map(c=>JSON.parse(c.input.split('\n').at(-1)!).currentRequest.text)).size,2);
  await until(async()=>!(await f.blockers('gateway')).length,'업데이트 가능');

  assert.equal((await f.api('/collaboration/execution',{execution:'x'})).status,400);
  assert.deepEqual((await f.api('/collaboration/execution',{execution:'gateway'})).body,{execution:'gateway'});
  await f.kill('gateway');await f.launch('gateway');
  assert.deepEqual((await f.api('/collaboration/execution')).body,{execution:'gateway'});
  assert.equal(await f.settled((await f.send('이전 방식')).seq),'done');
  assert.deepEqual([f.calls()[2].account,f.calls()[2].folder.endsWith('/claude')],['original',true]);
});

for(const [name,label] of [['gateway','게이트웨이'],['local','로컬 작업공간'],['daemon','러너 데몬']] as const)
test(`${label}: 비정상 종료하면 요청을 실패로 끝내고 다시 실행하지 않는다`,{timeout:90_000},async t=>{
  const f=await fixture(t);
  const {seq}=await f.send('SLOW 일');
  const {pid}=await until(()=>f.calls()[0],'모델 시작');
  await f.kill(name);
  // Whoever is left stops the model, except for a daemon that can no longer do so.
  if(name!=='daemon')await until(()=>!alive(pid),'모델 중단');
  await f.launch(name);
  assert.equal(await f.settled(seq),'failed');
  if(name!=='gateway')assert.match(await f.problem(seq),/확인하지 못했습니다/);
  await f.connected();
  writeFileSync(join(f.dir,'release'),'');
  const next=await f.send('다음');
  assert.equal(await f.settled(next.seq),'done',await f.problem(next.seq));
  assert.deepEqual(f.calls().filter(c=>/SLOW/.test(JSON.parse(c.input.split('\n').at(-1)!).currentRequest?.text)).length,1);
  assert.equal(f.calls().length,2);
  assert.equal(f.row(seq).state,'failed');
});

test('새 명령을 모르는 러너에서는 이전 방식으로 실행하고 요청한 사람에게만 알린다',{timeout:90_000},async t=>{
  const f=await fixture(t,{start:false}),received:string[]=[];
  const old:Server=createServer(socket=>{
    let rest='';
    socket.on('error',()=>{}).setEncoding('utf8').on('data',(chunk:string)=>{
      const lines=(rest+chunk).split('\n');rest=lines.pop()!;
      for(const line of lines){
        const {type}=JSON.parse(line);received.push(type);
        if(type==='auth')socket.write(JSON.stringify({type:'hello',runnerId:'old',host:'mac',protocolVersion:1,sessions:[],capabilities:{engines:['claude'],close:true}})+'\n');
      }
    });
    t.after(()=>socket.destroy());
  }).listen(f.runnerPort,'127.0.0.1');
  await once(old,'listening');
  t.after(()=>old.close());
  await f.launch('local');await f.launch('gateway');await f.connected();
  const sent=await f.send('이전 러너');
  assert.match(sent.notice,/데스크에서 고른 계정이 아니라/);
  assert.equal(await f.settled(sent.seq),'done');
  assert.equal(f.calls()[0].account,'original');
  assert.ok(!received.includes('shared_model'));
  assert.doesNotMatch(JSON.stringify(f.service.state({id:f.me,device:''},f.project)),/데스크에서 고른/);
});

const signIn=(f:{dir:string;account:Record<string,string>},accountUuid:string)=>
  writeFileSync(join(f.dir,'request-receipts.db.profiles',f.account.A,'.claude.json'),JSON.stringify({oauthAccount:{accountUuid,organizationUuid:'o',emailAddress:'a@example.invalid'}}));

test('세션 파일이 없어졌거나 같은 프로필에 다른 계정으로 로그인하면 전체 기록으로 새로 시작한다',{timeout:90_000},async t=>{
  const f=await fixture(t);
  signIn(f,'one');
  const next=async(text:string)=>{
    const {seq}=await f.send(text);
    assert.equal(await f.settled(seq),'done',await f.problem(seq));
    const call=f.calls().at(-1)!;
    return [!!call.old,f.history(call).length];
  };
  assert.deepEqual([await next('하나'),await next('둘')],[[false,0],[true,0]]);
  // CLIs delete old sessions by themselves.
  rmSync(join(f.calls()[0].folder,'projects','x'),{recursive:true});
  assert.deepEqual(await next('셋'),[false,4]);
  signIn(f,'two');
  assert.deepEqual([await next('넷'),await next('다섯')],[[false,6],[true,0]]);
  assert.equal(new Set(f.calls().map(c=>c.account)).size,1);
});

test('승인을 기다리는 동안 계정에 다시 로그인하거나 계정을 지우면 보내지 않고 이유를 알린다',{timeout:90_000},async t=>{
  const f=await fixture(t);
  const interrupted=async(change:()=>unknown)=>{
    signIn(f,'one');
    const {seq}=await f.send('#write LIMIT 점검'),before=f.calls().length;
    const approval=await until(async()=>(await f.ui({action:'state',project:f.project})).approvals[0],'승인 요청');
    await change();
    await f.ui({action:'approve',id:approval.id,allow:true});
    assert.equal(await f.settled(seq),'failed');
    assert.equal(f.calls().length,before+1);
    return f.problem(seq);
  };
  assert.match(await interrupted(()=>signIn(f,'two')),/로그인한 계정이 바뀌어 중단/);
  assert.match(await interrupted(async()=>{
    await f.kill('daemon');
    new AccountProfiles(join(f.dir,'request-receipts.db.profiles'),join(f.dir,'original')).remove(f.account.A);
    await f.launch('daemon');await f.connected();
  }),/계정이 데스크에서 삭제되어 중단/);
});

test('러너가 응답하지 않으면 이전 방식으로 되돌릴 수 있고, 기다리던 요청은 그 방식으로 한 번 실행한다',{timeout:90_000},async t=>{
  const f=await fixture(t);
  f.pause('daemon');
  const {seq}=await f.send('멈춘 러너');
  // Longer than the gateway takes to look for new requests, so it is asking for the account by now.
  await delay(3000);
  assert.deepEqual([f.row(seq).state,f.calls().length],['queued',0]);
  assert.equal((await f.api('/collaboration/execution',{execution:'gateway'})).status,200);
  assert.equal(await f.settled(seq),'done',await f.problem(seq));
  assert.deepEqual(f.calls().map(c=>c.account),['original']);
});

test('실행 엔진에 준 토큰으로는 모델을 부를 수 없다',{timeout:90_000},async t=>{
  const f=await fixture(t),store=new Store(join(f.dir,'desk.db'));
  const {token}=new SharedWorkspace(undefined,store).grant('engine',true);
  store.database.close();
  for(const body of [{action:'info'},{action:'plan',engine:'claude'},{action:'run',engine:'claude',folder:join(f.dir,'x/model'),account:null,input:'x'}])
    assert.equal((await f.model(token,body)).status,403);
  assert.equal((await f.model(f.token,{action:'info'})).status,200);
  assert.equal(f.calls().length,0);
});

test('러너는 연결이 바뀌거나 끊기거나 종료될 때 모델을 멈추고, 끊긴 동안의 결과를 다음 연결에 보내지 않는다',{timeout:90_000},async t=>{
  const f=await fixture(t,{start:false});
  await f.launch('daemon');
  const open=async()=>{
    const received:string[]=[],socket=connect(f.runnerPort,'127.0.0.1');
    let rest='';
    socket.on('error',()=>{}).setEncoding('utf8').on('data',(chunk:string)=>{
      const lines=(rest+chunk).split('\n');rest=lines.pop()!;
      received.push(...lines.map(line=>JSON.parse(line).type));
    });
    t.after(()=>socket.destroy());
    socket.write(JSON.stringify({type:'auth',token:runnerToken(join(f.dir,'runner-token')),protocolVersion:1,confirmOutput:true})+'\n');
    await until(()=>received.includes('hello'),'러너 연결');
    const run=async()=>{
      const count=f.calls().length;
      socket.write(JSON.stringify({type:'shared_model',sessionId:'shared-'+count,request:{action:'run',engine:'claude',folder:join(f.dir,'link','model'),account:null,
        input:JSON.stringify({currentRequest:{text:'SLOW'}})}})+'\n');
      return (await until(()=>f.calls()[count],'모델 시작')).pid;
    };
    return {socket,received,run};
  };
  mkdirSync(join(f.dir,'link','model'),{recursive:true});
  const first=await open(),one=await first.run();
  const second=await open();
  await until(()=>!alive(one),'연결이 바뀐 뒤 모델 중단');
  const two=await second.run();
  second.socket.destroy();
  await until(()=>!alive(two),'연결이 끊긴 뒤 모델 중단');
  // Time to pass on what the stopped call returned.
  await delay(300);
  const third=await open(),three=await third.run();
  assert.ok(!third.received.includes('shared_model'));
  await f.stop('daemon');
  await until(()=>!alive(three),'종료한 뒤 모델 중단');
  assert.deepEqual(readdirSync(join(f.dir,'link','claude','runs')),[]);
});
