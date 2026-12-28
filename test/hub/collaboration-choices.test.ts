import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {WorkspaceAuth} from '../../hub/src/collaboration/auth.ts';
import {personalClient} from '../../hub/src/collaboration/client.ts';
import {choiceProblem,sharedEngines} from '../../hub/src/collaboration/engines.ts';
import {LocalProblem,personalModel} from '../../hub/src/collaboration/runner.ts';
import {workspaceServer} from '../../hub/src/collaboration/server.ts';
import {Collaboration} from '../../hub/src/collaboration/service.ts';
import {publicKey} from '../../hub/src/ssh-signature.ts';
import type {ModelCatalogs} from '../../shared/model-catalog.ts';
import type {ModelChoice} from '../../shared/collaboration.ts';

const read={checkedAt:'2026-12-27T00:00:00Z',updatedAt:'2026-12-27T00:00:00Z'};
const catalogs:ModelCatalogs={
  codex:{engine:'codex',...read,models:[{id:'sol',label:'Sol',efforts:['low','high'],defaultEffort:'low',isDefault:true},{id:'luna',label:'Luna',efforts:null}]},
  claude:{engine:'claude',...read,models:[{id:'opus-1',label:'Opus',aliases:['opus'],efforts:['low','max'],isDefault:true},{id:'haiku-1',label:'Haiku',efforts:[]}]},
  pi:{engine:'pi',...read,models:[{id:'omlx/minji-tuned',label:'민지 모델',efforts:['low','medium','high'],isDefault:true},{id:'omlx/plain',label:'plain',efforts:[]}]},
};
function env(t:TestContext,values:Record<string,string|undefined>){
  for(const [name,value] of Object.entries(values)){
    const was=process.env[name];
    if(value===undefined)delete process.env[name];else process.env[name]=value;
    t.after(()=>{if(was===undefined)delete process.env[name];else process.env[name]=was;});
  }
}
function folder(t:TestContext,...bins:string[]){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-choice-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'bin'));
  for(const bin of bins)writeFileSync(join(dir,'bin',bin),'#!/bin/sh\nexit 1\n',{mode:0o755});
  return dir;
}

test('엔진 목록은 쓸 수 있는 모델과 노력, 쓸 수 없는 이유를 한 번에 알려 준다',t=>{
  const dir=folder(t,'codex','pi');
  env(t,{PATH:join(dir,'bin'),PI_BIN:undefined,DESK_CODEX_MODEL:undefined,DESK_CLAUDE_MODEL:undefined});
  const [codex,claude,pi]=sharedEngines(catalogs,true);
  assert.deepEqual([codex.engine,codex.available,codex.modelShared,'reason' in codex],['codex',true,true,false]);
  assert.deepEqual(codex.models,[{id:'sol',label:'Sol',efforts:['low','high'],defaultEffort:'low',isDefault:true},
    {id:'luna',label:'Luna',efforts:['low','medium','high','xhigh','max','ultra']}]);
  assert.deepEqual([claude.available,claude.models],[false,[]]);
  assert.match(claude.reason!,/설치/);
  assert.deepEqual([pi.available,pi.modelShared,pi.models.map(m=>m.efforts)],[true,false,[['low','medium','high'],[]]]);
  // Codex runs without a list; Pi has no model to run without one.
  assert.deepEqual(sharedEngines({},true).map(e=>e.available),[true,false,false]);
  assert.equal(sharedEngines({pi:{engine:'pi',...read,updatedAt:null,models:[],error:'서버 꺼짐'}},true)[2].reason,'서버 꺼짐');
  const old=sharedEngines(catalogs,false);
  assert.deepEqual(old.map(e=>[e.available,e.models.length]),[[true,0],[false,0],[false,0]]);
  assert.match(old[2].reason!,/서버를 업데이트/);
  env(t,{DESK_CODEX_MODEL:'luna'});
  assert.deepEqual(sharedEngines(catalogs,true)[0].models.map(m=>!!m.isDefault),[false,true]);
});

test('안 되는 조합은 이유를 알려 주고, 재시작 직후의 대기 요청은 목록이 없다는 이유로 막지 않는다',t=>{
  env(t,{DESK_CODEX_MODEL:undefined,DESK_CLAUDE_MODEL:undefined});
  const problem=(engine:string,choice:ModelChoice={},lists=catalogs,verified=true)=>choiceProblem(engine,choice,lists,verified);
  for(const [engine,choice] of [['codex',{}],['codex',{model:'sol',effort:'high'}],['codex',{effort:'low'}],['codex',{model:'luna',effort:'ultra'}],
    ['claude',{model:'opus',effort:'max'}],['pi',{model:'omlx/minji-tuned',effort:'medium'}],['pi',{}]] as const)
    assert.equal(problem(engine,choice),undefined);
  assert.match(problem('agy')!,/지원하지 않는 엔진/);
  assert.match(problem('codex',{model:'opus-1'})!,/목록에 opus-1/);
  assert.match(problem('codex',{model:'sol',effort:'max'})!,/Sol에서 max.*low, high/);
  assert.match(problem('codex',{effort:'max'})!,/Sol에서 max/,'고르지 않은 모델은 기본 모델로 확인한다');
  assert.match(problem('claude',{model:'haiku-1',effort:'low'})!,/노력 선택 없음/);
  assert.match(problem('codex',{model:'sol'},{})!,/아직 확인하지 못했습니다/);
  assert.equal(problem('codex',{},{}),undefined);
  assert.equal(problem('codex',{model:'sol',effort:'high'},{},false),undefined);
  assert.match(problem('codex',{model:'gone'},catalogs,false)!,/목록에 gone/);
  for(const [engine,effort] of [['codex','extreme'],['claude','ultra'],['pi','max']])
    assert.match(problem(engine,{effort},{},false)!,new RegExp(effort+' 노력을 쓸 수 없습니다'));
  // The server returns these, and they become command options.
  for(const choice of [{model:'--help'},{effort:'low" x="'},{effort:7}])
    assert.match(problem('codex',choice as ModelChoice,{},false)!,/값을 확인/);
});

test('서버가 돌려준 엔진과 선택도 실행하기 전에 다시 확인한다',async t=>{
  const dir=folder(t);
  env(t,{PATH:join(dir,'bin')});
  const model=personalModel(join(dir,'model'),()=>catalogs);
  const run=(engine:string,choice?:ModelChoice)=>model(engine as 'codex',undefined,'x',new AbortController().signal,choice);
  await assert.rejects(run('agy'),e=>e instanceof LocalProblem&&/지원하지 않는 엔진/.test(e.message));
  await assert.rejects(run('claude',{model:'gone'}),e=>e instanceof LocalProblem&&/목록에 gone/.test(e.message));
});

/** A real server and login, with a stand-in for the model. */
async function connect(t:TestContext){
  const dir=folder(t,'codex','claude','pi'),project=join(dir,'project');
  // The hub checks that an engine is installed before it asks for one, so do not depend on this computer's.
  env(t,{PATH:join(dir,'bin')+':'+process.env.PATH,PI_BIN:undefined});
  mkdirSync(project);
  const db=new DatabaseSync(':memory:'),local=new DatabaseSync(join(dir,'runner.sqlite'));
  const service=new Collaboration(db),auth=new WorkspaceAuth(db);
  /** `drop`: the server went back to a version that ignores the choice, and this hub has not noticed. */
  const mode={old:false,lose:false,drop:false,lists:catalogs};
  const front=createServer((req,res)=>{
    const end=res.end.bind(res);
    res.end=((body:string)=>{
      // Only a stored request's response has this field.
      if(mode.lose&&body.includes('"write"')){mode.lose=false;req.socket.destroy();return res;}
      if(mode.drop){const {model,effort,...rest}=JSON.parse(body)??{};if(rest.thread)return end(JSON.stringify(rest));}
      if(!mode.old)return end(body);
      return end(body.replace(',"engineChoice":true',''));
    }) as typeof res.end;
    server.emit('request',req,res);
  });
  let pid=0;
  t.after(()=>{
    front.closeAllConnections();front.close();db.close();local.close();
    if(pid)process.kill(pid,'SIGTERM');
  });
  const socket=join(dir,'agent'),file=join(dir,'key');
  pid=Number(execFileSync('/usr/bin/ssh-agent',['-s','-a',socket],{encoding:'utf8'}).match(/SSH_AGENT_PID=(\d+)/)![1]);
  env(t,{SSH_AUTH_SOCK:socket});
  execFileSync('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-f',file]);
  execFileSync('/usr/bin/ssh-add',[file],{stdio:'ignore'});
  const key=publicKey(readFileSync(file+'.pub','utf8')).key;
  const {peerId}=await auth.ssh.register({name:'owner',ownerName:'owner',publicKey:key});
  const id=service.create('demo',project,peerId,'민지'),home=join(dir,'home');
  for(const path of ['data','home/app'])mkdirSync(join(dir,path),{recursive:true});
  const server=workspaceServer(service,auth,{admin:peerId,ownerName:'민지',home,data:join(dir,'data')});
  const transport={socketPath:join(dir,'rpc')};
  front.listen(transport.socketPath);await once(front,'listening');
  const runs:{engine:string;native?:string;input:string;choice?:ModelChoice}[]=[];
  const client=personalClient(local,key,auth.ssh.workspaceId,transport,async(engine,native,input,_signal,choice)=>{
    runs.push({engine,native,input,choice});
    return {native:native??'n'+runs.length,output:'답변 '+runs.length};
  },()=>mode.lists);
  const thread=(await client.ui({action:'state',project:id})).threads[0].id;
  let n=0;
  const submit=(input:Record<string,unknown>)=>client.ui({action:'submit',project:id,input:{thread,key:'k'+ ++n,text:'요청 '+n,...input}});
  const settle=async()=>{
    await client.runner.poll();
    for(let i=0;i<200&&client.runner.busy;i++)await new Promise(r=>setTimeout(r,5));
  };
  return {db,local,client,runs,submit,settle,id,thread,mode,service,all:()=>JSON.stringify(db.prepare('SELECT * FROM turns').all())
    +JSON.stringify(db.prepare('SELECT * FROM timeline').all())};
}

test('Claude와 Codex의 선택은 서버를 거쳐, Pi의 선택은 이 컴퓨터에만 남아 실행에 쓰인다',async t=>{
  const x=await connect(t);
  const listed=await x.client.ui({action:'engines'});
  assert.deepEqual([listed.engineChoice,listed.engines.map((e:{available:boolean})=>e.available)],[true,[true,true,true]]);
  const sent=await x.submit({engine:'claude',model:'opus-1',effort:'max'});
  assert.deepEqual([sent.model,sent.effort],['opus-1','max']);
  await x.settle();
  const pi={engine:'pi',model:'omlx/minji-tuned',effort:'high',key:'pi'};
  const turn=await x.submit(pi);
  assert.deepEqual([turn.engine,'model' in turn,'effort' in turn],['pi',false,false]);
  assert.equal((await x.submit({...pi,text:turn.text})).seq,turn.seq,'같은 요청의 재시도');
  await assert.rejects(x.submit({...pi,text:turn.text,model:'omlx/plain',effort:undefined}),{status:409});
  await x.settle();
  await x.submit({engine:'pi'});await x.settle();
  assert.deepEqual(x.runs.map(r=>[r.engine,r.choice]),[['claude',{model:'opus-1',effort:'max'}],
    ['pi',{model:'omlx/minji-tuned',effort:'high'}],['pi',{model:undefined,effort:undefined}]]);
  assert.equal(x.all().includes('minji'),false);
  assert.deepEqual((await x.client.ui({action:'state',project:x.id})).entries.map((e:{model?:string})=>e.model),
    ['opus-1','opus-1',undefined,undefined,undefined,undefined]);
});

test('대기 중에 다른 선택으로 보낸 요청은 저마다 보낼 때 고른 값으로 실행한다',async t=>{
  const x=await connect(t);
  await x.submit({engine:'codex',model:'sol',effort:'high'});
  await x.submit({engine:'codex',model:'luna'});
  await x.submit({engine:'pi',model:'omlx/plain'});
  await x.submit({engine:'codex'});
  for(let i=0;i<4;i++)await x.settle();
  assert.deepEqual(x.runs.map(r=>[r.choice?.model,r.choice?.effort]),[['sol','high'],['luna',undefined],['omlx/plain',undefined],[undefined,undefined]]);
});

test('모델을 바꾸면 그 모델의 세션으로 이어 가고 그사이의 공개 기록을 받는다',async t=>{
  const x=await connect(t);
  const steps:[ModelChoice,string|undefined,string[]][]=[
    [{},undefined,[]],
    [{model:'luna'},undefined,['요청 1','답변 1']],
    [{model:'luna',effort:'low'},'n2',[]],
    [{},'n1',['요청 2','답변 2','요청 3','답변 3']],
    // Codex keeps an effort chosen without a model, so it does not join the default session.
    [{effort:'high'},undefined,['요청 1','답변 1','요청 2','답변 2','요청 3','답변 3','요청 4','답변 4']],
    [{},'n1',['요청 5','답변 5']],
  ];
  for(const [i,[choice,native,missed]] of steps.entries()){
    await x.submit({engine:'codex',...choice});await x.settle();
    const run=x.runs[i],history=JSON.parse(run.input.split('\n').at(-1)!).publicHistory;
    assert.deepEqual([run.native,history.map((e:{text:string})=>e.text)],[native,missed],'단계 '+(i+1));
  }
});

test('거절한 선택은 아무것도 보내거나 남기지 않고, 응답을 잃은 요청의 선택은 지킨다',async t=>{
  const x=await connect(t);
  const kept=()=>x.local.prepare('SELECT key,model FROM local_choices').all().map(r=>[r.key,r.model]);
  for(const bad of [{engine:'agy'},{engine:'codex',model:'gone'},{engine:'claude',model:'haiku-1',effort:'low'},{engine:'pi',model:'sol'}])
    await assert.rejects(x.submit(bad),{status:400});
  // The server refuses these, so the same key may be used again with another choice.
  await assert.rejects(x.submit({engine:'pi',model:'omlx/plain',key:'r',text:' '}),{status:403});
  assert.deepEqual([x.all(),kept()],['[][]',[]]);
  x.mode.lose=true;
  await assert.rejects(x.submit({engine:'pi',model:'omlx/minji-tuned',key:'r',text:'요청'}));
  assert.deepEqual(kept(),[['r','omlx/minji-tuned']]);
  await x.settle();
  assert.equal(x.runs[0].choice?.model,'omlx/minji-tuned');
  // Without the row the default model must not answer instead.
  await x.submit({engine:'pi',model:'omlx/plain'});
  x.local.exec('DELETE FROM local_choices');
  await x.settle();
  assert.equal(x.runs.length,1);
  assert.match(x.client.runner.problems()[0].text,/로컬 모델을 확인할 수 없습니다/);
});

test('이전 서버에는 무시될 선택을 보내지 않고, 고르지 않은 요청은 그대로 보낸다',async t=>{
  const x=await connect(t);
  x.mode.old=true;
  const old=await x.client.ui({action:'engines'});
  assert.deepEqual([old.engineChoice,old.engines.map((e:{available:boolean})=>e.available)],[false,[true,true,false]]);
  for(const input of [{engine:'pi'},{engine:'codex',model:'sol'},{engine:'claude',effort:'low'}])
    await assert.rejects(x.submit(input),{status:409});
  await x.submit({engine:'codex'});await x.settle();
  assert.equal(x.runs.length,1);
  x.mode.old=false;
  await x.submit({engine:'codex',model:'sol'});
  // The server went back to the earlier version.
  x.mode.old=true;
  await x.client.ui({action:'catalog'});
  await assert.rejects(x.submit({engine:'codex',model:'sol'}),{status:409});
});

test('응답을 잃은 요청은 모델 목록이 없어도 다시 보낼 수 있고, 새 요청은 여전히 목록을 확인한다',async t=>{
  env(t,{PATH:join(folder(t,'codex','pi'),'bin'),PI_BIN:undefined});
  const x=await connect(t);
  for(const [i,input] of [{engine:'codex',model:'sol',effort:'high'},{engine:'pi',model:'omlx/plain'}].entries()){
    const again={...input,key:'lost'+i,text:'요청'};
    x.mode.lists=catalogs;x.mode.lose=true;
    await assert.rejects(x.submit(again));
    // The hub restarted and has not read its lists yet.
    x.mode.lists={};
    const {seq}=await x.submit(again);
    assert.equal(seq,i+1);
    // Whether another name is the same model is known only with the list.
    await assert.rejects(x.submit({...again,model:'luna'}),{status:503});
    await assert.rejects(x.submit({...again,effort:i?'high':'low'}),{status:409});
    x.mode.lists=catalogs;
    await assert.rejects(x.submit({...again,model:i?'omlx/minji-tuned':'luna'}),{status:409});
    x.mode.lists={};
    await assert.rejects(x.submit({...input,text:'요청'}),{status:400});
    await assert.rejects(x.submit({...again,effort:'extreme'}),{status:400});
  }
  assert.equal(x.db.prepare('SELECT count(*) AS n FROM turns').get()!.n,2);
  await assert.rejects(x.submit({engine:'codex',model:'sol',key:'new',text:'요청'}),{status:400});
  assert.equal(x.local.prepare("SELECT count(*) AS n FROM local_choices WHERE key='new'").get()!.n,0);
});

test('서버가 선택을 받지 않고 접수하면 알려 주고 다시 보내지 않는다',async t=>{
  const x=await connect(t);
  const start=(key:string)=>x.client.ui({action:'startProject',path:'~/app',key,engine:'claude',text:'점검',model:'opus-1'});
  assert.equal((await x.submit({engine:'codex',model:'sol'})).notice,undefined);
  assert.equal((await start('s1')).notice,undefined);
  x.mode.drop=true;
  const count=()=>x.db.prepare('SELECT count(*) AS n FROM turns').get()!.n;
  const before=Number(count());
  assert.match((await x.submit({engine:'codex',model:'sol'})).notice,/이미 접수됐습니다/);
  assert.match((await x.submit({engine:'claude',effort:'low'})).notice,/이미 접수됐습니다/);
  assert.match((await start('s2')).notice,/이미 접수됐습니다/);
  // Nothing was chosen, or the server is never told.
  assert.equal((await x.submit({engine:'codex'})).notice,undefined);
  assert.equal((await x.submit({engine:'pi',model:'omlx/plain'})).notice,undefined);
  assert.equal(count(),before+5);
});

test('선택 기록은 최근 것과 아직 끝나지 않은 요청의 것만 남긴다',async t=>{
  const x=await connect(t);
  const rows=()=>x.local.prepare('SELECT key FROM local_choices ORDER BY rowid').all().map(r=>String(r.key));
  await x.submit({engine:'codex',model:'sol',key:'done'});await x.settle();
  await x.submit({engine:'codex',key:'ahead'});
  await x.submit({engine:'pi',model:'omlx/plain',key:'waiting'});
  x.local.exec("INSERT INTO local_choices(key) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<999) SELECT 'n'||i FROM n");
  assert.deepEqual(rows().slice(0,2),['done','waiting']);
  x.local.exec("INSERT INTO local_choices(key) VALUES('n1000')");
  await x.settle();
  assert.deepEqual([rows().slice(0,2),rows().length],[['waiting','n1'],1001]);
  await x.settle();
  assert.equal(x.runs.at(-1)!.choice?.model,'omlx/plain');
  await x.settle();
  assert.deepEqual([rows()[0],rows().length],['n1',1000]);
});
