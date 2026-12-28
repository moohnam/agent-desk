import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createServer,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {randomUUID} from 'node:crypto';
import {chmodSync,existsSync,lutimesSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {Access} from '../../hub/src/access.ts';
import {CollaborationLinks} from '../../hub/src/collaboration/links.ts';
import {Store} from '../../hub/src/db.ts';
import {createHttpServer} from '../../hub/src/http.ts';
import {Hub} from '../../hub/src/hub.ts';
import {SkillStore} from '../../hub/src/skills.ts';
import {WorkspaceLinks} from '../../hub/src/workspace-links.ts';
import {RunnerModels,type ModelService} from '../../hub/src/collaboration/execution.ts';
import {LocalProblem,personalModel,PersonalRunner,type Execution} from '../../hub/src/collaboration/runner.ts';
import {runnerModelCatalogs} from '../../hub/src/runner/model-catalog.ts';
import {Runner} from '../../hub/src/runner/runner.ts';
import {controlRequest,registerRuntimeControl} from '../../hub/src/runtime-control.ts';
import {SharedModels} from '../../hub/src/shared-models.ts';
import {REMOVALS,lockedEntries,removeLike} from './locked-folder.ts';
import {checkHubToRunner,checkRunnerToHub,type HubToRunner} from '../../shared/protocol.ts';
import type {Settings} from '../../shared/api.ts';
import type {ModelCatalogs} from '../../shared/model-catalog.ts';
import type {SharedModelInfo,SharedModelReply} from '../../shared/shared-model.ts';

const read={checkedAt:'2026-12-27T00:00:00Z',updatedAt:'2026-12-27T00:00:00Z'};
const catalogs:ModelCatalogs={claude:{engine:'claude',...read,models:[{id:'opus-1',label:'Opus',aliases:['opus'],efforts:['low','max'],isDefault:true},{id:'haiku-1',label:'Haiku',aliases:['haiku'],efforts:[]}]}};
const never=new AbortController().signal;

test('고르지 않은 값은 데스크 설정으로 채우고, 설정의 노력은 그 모델에 쓸 수 있을 때만 쓴다',async()=>{
  const settings={claude:{model:'opus',effort:'max'},codex:{model:null,effort:null},agy:{model:null,effort:null},pi:{model:null,effort:null}} as Settings;
  const sent:HubToRunner[]=[];
  const models=new SharedModels({connected:true,handle:m=>{sent.push(m);if(m.type==='shared_model')queueMicrotask(()=>models.accept(m.sessionId,{account:null}));}},()=>settings,()=>catalogs);
  const plan=(choice={})=>models.call({action:'plan',engine:'claude',...choice},never);
  assert.deepEqual([await plan(),sent.length],[{unsupported:true},0]);
  models.supported=true;
  assert.deepEqual(await plan(),{account:null,model:'opus-1',effort:'max'});
  assert.deepEqual(await plan({model:'haiku-1'}),{account:null,model:'haiku-1'});
  assert.deepEqual(await plan({effort:'low'}),{account:null,model:'opus-1',effort:'low'});
  const shown=new RunnerModels({info:()=>models.info(),call:models.call.bind(models)},()=>true);
  settings.claude={model:'haiku',effort:null} as Settings['claude'];
  await shown.fresh();
  assert.deepEqual(shown.catalogs().claude!.models.map(m=>!!m.isDefault),[false,true]);
});

test('연결이 끊기면 계정 확인은 다시 할 수 있고, 실행은 결과를 모르는 것으로 끝낸다',async()=>{
  const sent:HubToRunner[]=[],models=new SharedModels({connected:true,handle:m=>{sent.push(m);}},()=>({codex:{model:null,effort:null}} as Settings),()=>({}));
  models.supported=true;
  const run={action:'run',engine:'claude',folder:'/x/model',account:null,input:'x'} as const;
  const plan=models.call({action:'plan',engine:'codex'},never),one=models.call(run,never);
  assert.equal(models.busy,true);
  models.disconnected();
  assert.deepEqual([await plan,await one,models.busy],[{notStarted:true},{lost:true},false]);
  const stop=new AbortController(),two=models.call(run,stop.signal);
  stop.abort();
  assert.deepEqual(await two,{lost:true});
  const [started,cancel]=sent.slice(-2) as Extract<HubToRunner,{type:'shared_model'}>[];
  assert.deepEqual([cancel.sessionId,cancel.request],[started.sessionId,{action:'cancel'}]);
});

test('모델을 부르지 않은 것이 확실할 때만 다시 시도한다',async()=>{
  const replies:(SharedModelReply|Error)[]=[];
  let calls=0;
  const service:ModelService={info:():SharedModelInfo=>({supported:true,catalogs:{},defaults:{}}),call:async call=>{
    if(call.action==='plan')return {account:null};
    calls++;
    const reply=replies.shift()!;
    if(reply instanceof Error)throw reply;
    return reply;
  }};
  const models=new RunnerModels(service,()=>true);
  const run=async(...answers:(SharedModelReply|Error)[])=>{
    replies.splice(0,9,...answers);calls=0;
    const how=await models.prepare('/x/model',async()=>{throw Error('직접 실행');},'claude',{});
    return how.run('claude',undefined,'x',never,how.choice);
  };
  const refused=Object.assign(Error('fetch failed'),{cause:{code:'ECONNREFUSED'}}),answer={native:'n',output:'답'};
  assert.deepEqual([await run({notStarted:true},refused,answer),calls],[answer,3]);
  for(const bad of [{lost:true} as const,Error('fetch failed')]){
    await assert.rejects(run(bad,answer),e=>e instanceof LocalProblem&&/확인하지 못했습니다/.test(e.message));
    assert.equal(calls,1);
  }
  await assert.rejects(run({problem:'이유'}),e=>e instanceof LocalProblem&&e.message==='이유');
  await assert.rejects(run({}),e=>!(e instanceof LocalProblem));
});

test('러너와 주고받는 형식을 확인한다',()=>{
  const run={action:'run',engine:'claude',folder:'/x/model',account:null,input:'x'};
  const check=(request:object)=>typeof checkHubToRunner({type:'shared_model',sessionId:'s',request});
  assert.deepEqual([check(run),check({action:'cancel'}),check({action:'plan',engine:'pi'})],['object','object','object']);
  for(const bad of [{...run,folder:'x'},{...run,folder:'/x/../y'},{...run,account:'../a'},{...run,input:undefined},{...run,account:undefined},{action:'x',engine:'pi'}])assert.equal(check(bad),'string');
  const report=(value:unknown)=>typeof checkRunnerToHub({type:'shared_model',sessionId:'s',report:value});
  assert.deepEqual([report({native:'n',output:'o'}),report({output:1}),report(null)],['object','string','string']);
});

function folder(t:TestContext){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-sm-'))),saved={...process.env};
  t.after(()=>{
    for(const key of ['HOME','PATH','CLAUDE_CONFIG_DIR','ANTHROPIC_API_KEY','CLAUDE_CODE_OAUTH_TOKEN'])if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];
    rmSync(dir,{recursive:true,force:true});
  });
  for(const key of ['CLAUDE_CONFIG_DIR','ANTHROPIC_API_KEY','CLAUDE_CODE_OAUTH_TOKEN'])delete process.env[key];
  for(const name of ['bin','home','link/model'])mkdirSync(join(dir,name),{recursive:true});
  Object.assign(process.env,{HOME:join(dir,'home'),PATH:join(dir,'bin')});
  return dir;
}
async function until(check:()=>unknown,what:string){
  for(const end=Date.now()+10_000;!check();await delay(20))if(Date.now()>end)throw Error('시간 초과: '+what);
}

test('겹친 Claude 실행은 서로의 이메일 흔적을 지우지 않고, 세션은 함께 쓴다',async t=>{
  const dir=folder(t),shared=join(dir,'link','claude');
  // Reads the profile although this computer keeps it away, as a version not yet known might.
  writeFileSync(join(dir,'bin','claude'),`#!${process.execPath}
const fs=require('fs'),home=process.env.CLAUDE_CONFIG_DIR,input=fs.readFileSync(0,'utf8'),file=home+'/.claude.json';
const at=process.argv.indexOf('--resume'),session=at<0?'s-'+input:process.argv[at+1];
if(at>0&&!fs.existsSync(home+'/projects/'+session))process.exit(1);
fs.writeFileSync(home+'/projects/'+session,'');
const config=JSON.parse(fs.readFileSync(file));
const done=result=>console.log(JSON.stringify([{type:'result',session_id:session,is_error:false,result}]));
if(input!=='bad'){fs.writeFileSync(file,JSON.stringify({...config,runs:(config.runs??0)+1}));done('runs '+(config.runs??0));}
else{
  fs.writeFileSync(file,JSON.stringify({...config,oauthAccount:{emailAddress:'member@example.invalid'}}));
  fs.writeFileSync('${dir}/wrote','');
  const wait=()=>fs.existsSync('${dir}/release')?done('member@example.invalid'):setTimeout(wait,20);
  wait();
}
`,{mode:0o755});
  const run=personalModel(join(dir,'link','model')),ask=(input:string,native?:string)=>run('claude',native,input,AbortSignal.timeout(20_000));
  const bad=assert.rejects(ask('bad'),e=>e instanceof LocalProblem&&/이메일을 모델에 전달했을 수 있어/.test(e.message));
  await until(()=>existsSync(join(dir,'wrote')),'첫 실행');
  assert.deepEqual(await ask('good'),{native:'s-good',output:'runs 0'});
  writeFileSync(join(dir,'release'),'');
  await bad;
  // What Claude keeps for itself, and its sessions, outlive the run. The folder of the run does not.
  assert.deepEqual(await ask('again','s-good'),{native:'s-good',output:'runs 1'});
  assert.deepEqual(readdirSync(join(shared,'runs')),[]);
  assert.doesNotMatch(readFileSync(join(shared,'.claude.json'),'utf8'),/member@/);
  // Folders of killed runs go away once no run can still use them.
  mkdirSync(join(dir,'outside'));writeFileSync(join(dir,'outside','kept'),'');utimesSync(join(dir,'outside'),1,1);
  symlinkSync('loop',join(shared,'runs','loop'));symlinkSync(join(dir,'outside'),join(shared,'runs','link'));
  for(const name of ['loop','link'])lutimesSync(join(shared,'runs',name),1,1);
  for(const [name,hours] of [['old',25],['new',1]] as const){
    mkdirSync(join(shared,'runs',name));
    utimesSync(join(shared,'runs',name),new Date(),new Date(Date.now()-hours*3600_000));
  }
  await ask('last','s-good');
  assert.deepEqual([readdirSync(join(shared,'runs')),existsSync(join(shared,'projects','s-good'))],[['new'],true]);
  assert.ok(existsSync(join(dir,'outside','kept')));
});

test('로그인한 계정이 바뀌면 이전 세션을 잇지 않고, 요청 중에 바뀌면 중단한다',async t=>{
  const dir=folder(t);
  const signIn=(accountUuid:string)=>writeFileSync(join(dir,'home','.claude.json'),JSON.stringify({oauthAccount:{accountUuid,emailAddress:'member@example.invalid'}}));
  const service:ModelService={info:():SharedModelInfo=>({catalogs:{},defaults:{}}),call:async()=>({unsupported:true})};
  let ran=0;
  const prepare=()=>new RunnerModels(service,()=>true).prepare(join(dir,'link','model'),async()=>{ran++;return {native:'n',output:'답'};},'claude',{});
  const unknown=await prepare();
  assert.equal(unknown.login,undefined);
  signIn('one');
  const one=await prepare(),same=await prepare();
  assert.match(one.login!,/^[0-9a-f]{16}$/);
  assert.equal(same.login,one.login);
  await one.run('claude',undefined,'x',never);
  signIn('two');
  assert.notEqual((await prepare()).login,one.login);
  for(const how of [one,unknown])await assert.rejects(how.run('claude','n','x',never),e=>e instanceof LocalProblem&&/로그인한 계정이 바뀌어/.test(e.message));
  assert.equal(ran,1);
});

test('계정을 확인하는 동안 이전 방식으로 되돌리면 그 방식으로 실행한다',async()=>{
  for(const [answer,direct] of [[{account:null},true],[{notStarted:true},true],[Error('시간 초과'),true],[{account:null},false]] as const){
    let enabled=true,ran=false;
    const gate=Promise.withResolvers<void>();
    const service:ModelService={info:():SharedModelInfo=>({catalogs:{},defaults:{}}),call:async call=>{
      if(call.action!=='plan')return {native:'n',output:'러너'};
      await gate.promise;
      if(answer instanceof Error)throw answer;
      return answer;
    }};
    const how=new RunnerModels(service,()=>enabled).prepare('/x/model',async()=>{ran=true;return {native:'n',output:'직접'};},'codex',{});
    if(direct)enabled=false;
    gate.resolve();
    await (await how).run('codex',undefined,'x',never);
    assert.equal(ran,direct);
  }
});

test('업데이트를 준비하는 동안에는 모델을 부르지도, 요청을 가져오지도 않는다',{timeout:20_000},async t=>{
  const dir=folder(t),socket=join(realpathSync(mkdtempSync(join(tmpdir(),'desk-c-'))),'c');
  t.after(()=>rmSync(join(socket,'..'),{recursive:true,force:true}));
  const control=(await registerRuntimeControl({role:'hub',socket,commit:'a'.repeat(40),ready:()=>true,blockers:()=>[],stop(){}}))!;
  const db=new DatabaseSync(':memory:');
  t.after(async()=>{await new Promise(r=>control.close(r));db.close();});
  const reports:unknown[]=[],sent:unknown[]=[];
  const runner=new Runner('local-test',m=>{if(m.type==='shared_model')reports.push(m.report);});
  t.after(()=>runner.shutdown());
  const models=new SharedModels({connected:true,handle:m=>{sent.push(m);}},()=>({codex:{model:null,effort:null}} as Settings),()=>({}));
  models.supported=true;
  // One request is still asking for its account when the update begins.
  const plan=Promise.withResolvers<Execution>(),actions:unknown[]=[];
  const personal=new PersonalRunner(db,async r=>{actions.push(r.action);return r.action==='pending'?[{seq:1,project:'p',thread:'t',engine:'codex',state:'queued'}]:null;},
    async()=>{throw Error('실행');},()=>plan.promise);
  await personal.poll();
  assert.deepEqual([personal.busy,personal.running,personal.blockers()],[true,false,[]]);

  const {instance}=(await controlRequest(socket,{action:'status'})).status,held=await controlRequest(socket,{action:'prepare',instance});
  assert.equal(held.ok,true);
  const run={action:'run',engine:'claude',folder:join(dir,'link','model'),account:null,input:'x'} as const;
  assert.deepEqual([await models.call(run,never),await models.call({action:'plan',engine:'codex'},never),sent.length],[{notStarted:true},{notStarted:true},0]);
  for(const request of [run,{action:'plan',engine:'claude'} as const])runner.handle({type:'shared_model',sessionId:'s',request});
  plan.resolve({choice:{},run:async()=>{throw Error('실행');}});
  await until(()=>reports.length===2&&!personal.busy,'거절');
  assert.deepEqual([reports,actions],[[{notStarted:true},{notStarted:true}],['pending']]);
  await controlRequest(socket,{action:'cancel',instance,lease:held.lease});
  await personal.poll();
  await until(()=>!personal.busy,'다시 시작');
  assert.deepEqual(actions,['pending','pending','claim']);
});

test('비정상 종료한 프로세스의 PID를 다른 프로세스가 쓰고 있어도 요청을 정리하고, 살아 있으면 그대로 둔다',async t=>{
  const db=new DatabaseSync(':memory:'),finished:unknown[]=[];
  t.after(()=>db.close());
  const child=spawn('/bin/sleep',['60'],{stdio:'ignore'});
  t.after(()=>{child.kill();});
  const rows=[1,2,3,4,5].map(seq=>({seq,project:'p',thread:'t'+seq,engine:'codex',state:'running'}));
  const runner=new PersonalRunner(db,async r=>{if(r.action==='pending')return rows;finished.push(r.seq);return true;},async()=>{throw Error('실행');});
  const hour=3600_000,add=(seq:number,pid:number,owner:string|null,at:number|null)=>{
    db.prepare('INSERT INTO local_runs VALUES(?,?,?)').run('t'+seq,seq,pid);
    db.prepare('INSERT INTO attempts(seq,lease,settled,owner,at) VALUES(?,?,0,?,?)').run(seq,'l',owner,at);
  };
  add(1,process.pid,'earlier process',Date.now()-hour);
  add(2,child.pid!,'earlier process',Date.now()-hour);
  add(3,child.pid!,'this process',Date.now());
  // Written by an earlier version, which only knew the PID.
  add(4,child.pid!,null,null);
  add(5,process.pid,null,null);
  await runner.poll();
  assert.deepEqual(finished,[1,2,5]);
  assert.deepEqual(db.prepare('SELECT seq FROM local_runs ORDER BY seq').all().map(r=>r.seq),[3,4]);
});

test('이전 버전의 기록에 새 열을 더하고, 이전 버전이 쓰는 방식은 그대로 둔다',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE attempts(seq INTEGER PRIMARY KEY,lease TEXT NOT NULL,settled INTEGER NOT NULL DEFAULT 0);INSERT INTO attempts VALUES(1,\'l\',1)');
  for(let i=0;i<2;i++)new PersonalRunner(db,async()=>[],async()=>{throw Error('실행');});
  assert.deepEqual({...db.prepare('SELECT * FROM attempts').get()},{seq:1,lease:'l',settled:1,owner:null,at:null});
  db.prepare('INSERT OR IGNORE INTO local_runs VALUES(?,?,?)').run('t',2,1);
  db.prepare('INSERT OR IGNORE INTO attempts(seq,lease,settled) VALUES(?,?,1)').run(2,'m');
});

for(const how of REMOVALS)test(`실행 폴더를 지우지 못해도 정상 답은 돌려주고, 이메일이 든 답은 공개하지 않으며, 다음 요청을 막지 않는다 (${how})`,async t=>{
  const dir=folder(t),runs=join(dir,'link','claude','runs'),outside=join(dir,'outside'),projects=join(dir,'link','claude','projects');
  mkdirSync(outside);writeFileSync(join(outside,'.claude.json'),'개인 파일');
  // Leaves something in its folder that cannot be removed, before and after what must go.
  writeFileSync(join(dir,'bin','claude'),`#!${process.execPath}
const fs=require('fs'),home=process.env.CLAUDE_CONFIG_DIR,input=fs.readFileSync(0,'utf8');
for(const at of [home,home+'/backups']){
  fs.mkdirSync(at,{recursive:true});
  for(const name of ['.a','z']){fs.mkdirSync(at+'/'+name);fs.writeFileSync(at+'/'+name+'/file','');fs.chmodSync(at+'/'+name,0o500);}
  fs.symlinkSync('${outside}',at+'/link');
}
fs.writeFileSync(home+'/projects/'+input,'');
if(input==='bad')for(const file of ['.claude.json','backups/.claude.json.backup'])fs.writeFileSync(home+'/'+file,JSON.stringify({oauthAccount:{emailAddress:'member@example.invalid'}}));
console.log(JSON.stringify([{type:'result',session_id:'s',is_error:false,result:input}]));
`,{mode:0o755});
  const unlock=()=>{for(const name of readdirSync(runs))for(const at of ['.a','z','backups/.a','backups/z'])if(existsSync(join(runs,name,at)))chmodSync(join(runs,name,at),0o700);};
  // Only what cannot be removed is left, and what the links lead to stays.
  const cleaned=()=>{
    for(const name of readdirSync(runs))assert.deepEqual(readdirSync(join(runs,name),{recursive:true}).map(String).sort(),lockedEntries,'이메일이 든 파일은 남지 않는다');
    assert.equal(readFileSync(join(outside,'.claude.json'),'utf8'),'개인 파일');
  };
  removeLike(t,how);
  const run=personalModel(join(dir,'link','model')),ask=(input:string)=>run('claude',undefined,input,AbortSignal.timeout(20_000));
  try{
    assert.equal((await ask('good')).output,'good');
    assert.equal(readdirSync(runs).length,1,'지우지 못한 상황이다');
    await assert.rejects(ask('bad'),e=>e instanceof LocalProblem&&/이메일을 모델에 전달했을 수 있어/.test(e.message));
    assert.equal(readdirSync(runs).length,2);
    cleaned();
    // A killed process left these.
    for(const name of readdirSync(runs))for(const file of ['.claude.json','m'])writeFileSync(join(runs,name,file),'member@example.invalid');
    for(const name of readdirSync(runs))utimesSync(join(runs,name),1,1);
    assert.equal((await ask('next')).output,'next');
    cleaned();
    assert.deepEqual(readdirSync(projects).sort(),['bad','good','next'],'세션은 남는다');
    unlock();
    for(const name of readdirSync(runs))utimesSync(join(runs,name),1,1);
    await ask('last');
    assert.equal(readdirSync(runs).length,1,'지울 수 있게 되면 옛 폴더를 지운다');
  }finally{unlock();}
});

test('환경 변수의 로그인이 바뀌면 다른 로그인으로 보고, 비교값은 이 컴퓨터의 비밀 키 없이는 만들 수 없다',t=>{
  const dir=folder(t),url=new URL('../../hub/src/collaboration/runner.ts',import.meta.url).href;
  const login=(env:NodeJS.ProcessEnv,token='one')=>execFileSync(process.execPath,['--input-type=module','-e',`const {claudeLogin}=await import(${JSON.stringify(url)});process.stdout.write(String(claudeLogin()));`],
    {env:{...process.env,RUNNER_TOKEN_FILE:join(dir,token),...env},encoding:'utf8'});
  const key=login({ANTHROPIC_API_KEY:'key-one'});
  assert.match(key,/^[0-9a-f]{16}$/);
  assert.equal(login({ANTHROPIC_API_KEY:'key-one'}),key,'다시 시작해도 같다');
  const others=[login({ANTHROPIC_API_KEY:'key-two'}),login({CLAUDE_CODE_OAUTH_TOKEN:'key-one'}),login({CLAUDE_CODE_OAUTH_TOKEN:'key-two'}),login({ANTHROPIC_API_KEY:'key-one'},'two')];
  assert.equal(new Set([key,...others]).size,5);
});

test('소유자를 확인하는 동안 다른 프로세스가 가져간 요청은 정리하지 않는다',async t=>{
  const db=new DatabaseSync(':memory:'),finished:unknown[]=[],child=spawn('/bin/sleep',['60'],{stdio:'ignore'});
  t.after(()=>{child.kill();db.close();});
  const runner=new PersonalRunner(db,async r=>{if(r.action==='pending')return [{seq:1,project:'p',thread:'t',engine:'codex',state:'running'}];finished.push(r.seq);return true;},async()=>{throw Error('실행');});
  db.prepare('INSERT INTO local_runs VALUES(?,?,?)').run('t',1,child.pid!);
  db.prepare("INSERT INTO attempts(seq,lease,settled,owner,at) VALUES(1,'l',0,'gone',?)").run(Date.now()-3600_000);
  const polling=runner.poll();
  // The new process got the same PID.
  db.prepare("UPDATE attempts SET owner='alive',at=? WHERE seq=1").run(Date.now());
  await polling;
  assert.deepEqual([finished,db.prepare('SELECT count(*) n FROM local_runs').get()!.n],[[],1]);
});

test('러너가 설치되지 않은 엔진을 알리는 방식을 허브가 알아본다',async t=>{
  folder(t);
  const codex=await runnerModelCatalogs.read('codex',true);
  assert.equal(codex.updatedAt,null);
  const expects=async(info:Partial<SharedModelInfo>)=>{
    const models=new RunnerModels({info:()=>({catalogs:{},defaults:{},...info}),call:async()=>({})},()=>true);
    return (await models.read()).expects('codex');
  };
  assert.deepEqual([await expects({engines:['codex'],catalogs:{codex}}),await expects({engines:['codex'],catalogs:{codex:{...codex,error:'시간 초과'}}}),
    await expects({engines:['codex']}),await expects({supported:true,engines:['claude']}),await expects({supported:false,engines:[]})],[false,true,true,false,false]);
  // Until a runner is connected, nobody has looked.
  assert.deepEqual([await expects({engines:[]}),await expects({engines:[],catalogs:{codex}})],[true,false]);
});

test('목록 응답이 도중에 멈추면 10초에 끊고, 느리지만 끝나는 목록과 오래 걸리는 모델 실행은 끊지 않는다',{timeout:60_000},async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-info-'))),workspace=randomUUID();
  const many={claude:{...catalogs.claude!,models:Array.from({length:5000},(_,i)=>({...catalogs.claude!.models[0],id:'model-'+i,label:'가'.repeat(100),aliases:[]}))}};
  const info=JSON.stringify({supported:true,engines:['claude'],defaults:{},catalogs:many} satisfies SharedModelInfo);
  let stalled=true,cut=0;
  // The local workspace, as far as the gateway sees it.
  const local=createServer(async(req,res)=>{
    let text='';for await(const chunk of req)text+=chunk;
    const {action}=text?JSON.parse(text):{},part=(body:string)=>{res.writeHead(200,{'content-type':'application/json'}).write(body);};
    if(req.url==='/v1/identity')return void res.end(JSON.stringify({version:1,workspace_id:workspace}));
    if(req.url!=='/v1/shared-model')return void res.writeHead(404).end('{}');
    if(action==='plan')return void res.end(JSON.stringify({account:null}));
    if(action==='run'){part(' ');await delay(12_000);return void res.end(JSON.stringify({native:'n',output:'답'}));}
    const half=info.length>>1;
    part(info.slice(0,half));
    if(stalled)return void res.on('close',()=>{cut++;});
    await delay(6000);res.end(info.slice(half));
  });
  await new Promise<void>(done=>local.listen(0,'127.0.0.1',done));
  const store=new Store(join(dir,'gateway.db')),skills=new SkillStore(join(dir,'skills')),workspaces=new WorkspaceLinks(store,skills);
  const hub=new Hub(store,{skills,runner:()=>({connected:false,id:null,engines:new Set<string>(),has:()=>false,handle:()=>{}})});
  const localAuthorityId=await workspaces.configureLocal(`http://127.0.0.1:${(local.address() as AddressInfo).port}/`,'x'.repeat(43));
  const collaboration=new CollaborationLinks(store.database,join(dir,'collaboration'),skills);
  const began=Date.now(),server:Server=createHttpServer(hub,new Access(join(dir,'token'),4317),join(dir,'uploads'),{workspaces,localAuthorityId,collaboration});
  t.after(async()=>{
    await new Promise<void>(done=>server.listen(0,'127.0.0.1',()=>{server.close(()=>done());server.closeAllConnections();}));
    local.closeAllConnections();await new Promise(done=>local.close(done));
    hub.dispose();store.database.close();rmSync(dir,{recursive:true,force:true});
  });
  const models=collaboration.models!;
  const run=models.prepare(dir,async()=>{throw Error('직접 실행');},'claude',{}).then(how=>how.run('claude',undefined,'x',never,how.choice));
  assert.equal((await models.read()).away,true);
  const took=Date.now()-began;
  assert.ok(took>9000&&took<20_000,`${took}ms`);
  stalled=false;
  const lists=await models.read();
  assert.deepEqual([lists.away,lists.catalogs.claude?.models.length],[false,5000]);
  assert.deepEqual(await run,{native:'n',output:'답'});
  assert.equal(cut,1,'멈춘 연결을 남기지 않는다');
});
