import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {RunnerModels,type ModelService} from '../../hub/src/collaboration/execution.ts';
import {LocalProblem,personalModel,PersonalRunner,type Execution} from '../../hub/src/collaboration/runner.ts';
import {Runner} from '../../hub/src/runner/runner.ts';
import {controlRequest,registerRuntimeControl} from '../../hub/src/runtime-control.ts';
import {SharedModels} from '../../hub/src/shared-models.ts';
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
  for(const [name,hours] of [['old',25],['new',1]] as const){
    mkdirSync(join(shared,'runs',name));
    utimesSync(join(shared,'runs',name),new Date(),new Date(Date.now()-hours*3600_000));
  }
  await ask('last','s-good');
  assert.deepEqual([readdirSync(join(shared,'runs')),existsSync(join(shared,'projects','s-good'))],[['new'],true]);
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
