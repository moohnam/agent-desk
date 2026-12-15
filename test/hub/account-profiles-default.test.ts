import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,join} from 'node:path';
import {AccountProfiles} from '../../hub/src/runner/account-profiles.ts';
import {Runner} from '../../hub/src/runner/runner.ts';
import type {StartOptions} from '../../hub/src/runner/engine.ts';
import type {RunnerToHub} from '../../shared/protocol.ts';
import {Hub} from '../../hub/src/hub.ts';
import {Store} from '../../hub/src/db.ts';
import {SkillStore} from '../../hub/src/skills.ts';
import {workspaceApi} from '../../hub/src/workspace-api.ts';

const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
function fixture(t:TestContext){
 const root=mkdtempSync(join(tmpdir(),'ad-ranked-default-'));
 const responses=new Map<string,boolean>();
 const profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'),async env=>({loggedIn:responses.get(basename(env.CLAUDE_CONFIG_DIR!))??true,authMethod:'claude.ai'}));
 const [a,b,c]=['A','B','C'].map(name=>profiles.create(name));
 const starts:StartOptions[]=[],sends:string[]=[],events:RunnerToHub[]=[];let closes=0;
 let receive:((m:RunnerToHub)=>void)|undefined;
 const runner=new Runner('ranked-default',m=>{events.push(m);receive?.(m);},{profiles,receiptPath:join(root,'receipts.db'),start:o=>{
  starts.push(o);return {send(text){sends.push(text);},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){closes++;}};
 }});
 t.after(()=>{runner.shutdown();rmSync(root,{recursive:true,force:true});});
 const start={type:'start' as const,sessionId:'s',engine:'claude' as const,cwd:root,prompt:'hello',permissionMode:'default' as const};
 return {root,profiles,responses,a,b,c,starts,sends,events,runner,start,get closes(){return closes;},setReceiver(value:(m:RunnerToHub)=>void){receive=value;}};
}

test('first priority is the default and fresh selection skips unverified, logged-out and exhausted accounts',async t=>{
 const f=fixture(t),clock=Date.now();t.mock.timers.enable({apis:['Date'],now:clock});
 assert.equal(f.profiles.view().rankedDefault,true);assert.equal(f.profiles.view().defaultId,f.a.id);
 assert.equal(f.profiles.selected('unverified'),null);
 f.responses.set(f.a.id,false);await f.profiles.check(f.a.id);await f.profiles.check(f.b.id);await f.profiles.check(f.c.id);
 assert.equal(f.profiles.selected('new'),f.b.id);assert.equal(f.profiles.view('new').selectedId,f.b.id);
 f.profiles.markExhausted(f.b.id,clock+100,true);assert.equal(f.profiles.selected('new'),f.c.id);
 f.profiles.setPriority(f.c.id,1);assert.equal(f.profiles.view().defaultId,f.c.id);
 f.profiles.markExhausted(f.c.id,clock+100,true);assert.equal(f.profiles.selected('new'),null);
 t.mock.timers.tick(101);assert.equal(f.profiles.selected('new'),f.c.id);
 const restored=new AccountProfiles(join(f.root,'profiles'),join(f.root,'original'));
 assert.equal(restored.view().defaultId,f.c.id);assert.equal(restored.selected('new'),f.c.id);
});

test('legacy nonempty default migrates to first priority once while preserving saved and manual bindings',async t=>{
 const f=fixture(t);for(const profile of [f.a,f.b,f.c])await f.profiles.check(profile.id);
 f.profiles.bind('manual',f.a.id,'manual');f.profiles.bind('automatic',f.c.id,'auto');f.profiles.bind('cli',null,'manual');
 const file=join(f.root,'profiles','profiles.json'),saved=JSON.parse(readFileSync(file,'utf8'));
 delete saved.rankedDefault;saved.defaultId=f.b.id;saved.order=[f.a.id,f.c.id,f.b.id];writeFileSync(file,JSON.stringify(saved));
 let profiles=new AccountProfiles(join(f.root,'profiles'),join(f.root,'original'));
 assert.equal(profiles.view().defaultId,f.b.id);
 assert.deepEqual(profiles.view().profiles.toSorted((a,b)=>a.priority!-b.priority!).map(p=>p.id),[f.b.id,f.a.id,f.c.id]);
 assert.equal(profiles.selected('manual'),f.a.id);assert.equal(profiles.selected('automatic'),f.c.id);assert.equal(profiles.selected('cli'),null);
 assert.equal(JSON.parse(readFileSync(file,'utf8')).rankedDefault,true);
 profiles.setPriority(f.c.id,1);profiles=new AccountProfiles(join(f.root,'profiles'),join(f.root,'original'));
 assert.equal(profiles.view().defaultId,f.c.id,'후속 순위 변경을 이전 기본 계정으로 되돌리지 않는다');
 assert.equal(profiles.selected('manual'),f.a.id);assert.equal(profiles.selected('cli'),null);
});

test('legacy CLI default preserves priority order and new threads choose the first available registered account',async t=>{
 const f=fixture(t);await f.profiles.check(f.b.id);await f.profiles.check(f.c.id);
 const file=join(f.root,'profiles','profiles.json'),saved=JSON.parse(readFileSync(file,'utf8'));
 delete saved.rankedDefault;saved.defaultId=null;saved.order=[f.c.id,f.a.id,f.b.id];writeFileSync(file,JSON.stringify(saved));
 const profiles=new AccountProfiles(join(f.root,'profiles'),join(f.root,'original'));
 assert.equal(profiles.view().defaultId,f.c.id);assert.equal(profiles.selected('new'),f.c.id);assert.equal(profiles.selected('legacy',true),null);
});

test('fresh and forked threads choose the first available account without becoming automatic-return threads',async t=>{
 const f=fixture(t),clock=Date.now();t.mock.timers.enable({apis:['Date'],now:clock});
 await f.profiles.check(f.a.id);await f.profiles.check(f.b.id);f.profiles.setAutoSwitch(true);f.profiles.markExhausted(f.a.id,clock+100);
 f.runner.handle(f.start);f.runner.handle({...f.start,sessionId:'fork',resume:'parent-history',fork:true});
 assert.deepEqual(f.starts.map(o=>o.claudeConfigDir),[f.profiles.directory(f.b.id),f.profiles.directory(f.b.id)]);
 t.mock.timers.tick(101);assert.equal(f.profiles.preferred('s'),undefined);
 f.runner.handle({type:'send',sessionId:'s',text:'stay with chosen account'});await flush();
 assert.equal(f.closes,0);assert.equal(f.profiles.selected('s'),f.b.id);assert.deepEqual(f.sends,['stay with chosen account']);
});

test('changing first priority preserves active, manually selected and legacy CLI conversations',async t=>{
 const f=fixture(t);await f.profiles.check(f.a.id);await f.profiles.check(f.b.id);
 f.runner.handle(f.start);f.profiles.bind('manual',f.a.id,'manual');f.profiles.bind('explicit-cli',null,'manual');
 f.profiles.setPriority(f.b.id,1);
 f.runner.handle({...f.start,sessionId:'manual',resume:'manual-history'});
 f.runner.handle({...f.start,sessionId:'explicit-cli',resume:'cli-history'});
 f.runner.handle({...f.start,sessionId:'legacy-cli',resume:'legacy-history'});
 f.runner.handle({...f.start,sessionId:'new'});
 assert.equal(f.profiles.selected('s'),f.a.id);assert.equal(f.profiles.selected('manual'),f.a.id);
 assert.deepEqual(f.starts.map(o=>o.claudeConfigDir),[f.profiles.directory(f.a.id),f.profiles.directory(f.a.id),undefined,undefined,f.profiles.directory(f.b.id)]);
});

test('all registered accounts unavailable uses CLI only while its recorded quota allows a fresh conversation',async t=>{
 const f=fixture(t),clock=Date.now();t.mock.timers.enable({apis:['Date'],now:clock});
 await f.profiles.check(f.a.id);f.profiles.markExhausted(f.a.id,clock+100);
 f.runner.handle(f.start);assert.equal(f.starts[0].claudeConfigDir,undefined);
 f.starts[0].onUsageLimit!(clock+100,true);
 assert.equal(f.profiles.autoSwitch,false);assert.deepEqual(f.profiles.view().cliRecovery,{until:clock+100,estimated:true});
 f.runner.handle({...f.start,sessionId:'blocked'});
 assert.equal(f.starts.length,1);assert(!f.runner.snapshot().some(s=>s.sessionId==='blocked'));
 assert(f.events.some(m=>m.type==='closed'&&m.sessionId==='blocked'&&m.error?.includes('기존 CLI 계정도')));
 t.mock.timers.tick(101);f.runner.handle({...f.start,sessionId:'recovered'});assert.equal(f.starts[1].claudeConfigDir,f.profiles.directory(f.a.id));
});

test('quota recording with automatic switching off keeps the active account but excludes it from new conversations',async t=>{
 const f=fixture(t);await f.profiles.check(f.a.id);await f.profiles.check(f.b.id);
 f.runner.handle(f.start);f.starts[0].onUsageLimit!(Date.now()+60000);
 assert.equal(f.closes,0);assert.equal(f.profiles.selected('s'),f.a.id);
 f.runner.handle({...f.start,sessionId:'next'});assert.equal(f.starts[1].claudeConfigDir,f.profiles.directory(f.b.id));
});

test('removing an unused first priority promotes the next account but retained sessions still protect their account',async t=>{
 const f=fixture(t);await f.profiles.check(f.a.id);await f.profiles.check(f.b.id);
 f.profiles.remove(f.a.id);assert.equal(f.profiles.view().defaultId,f.b.id);assert.equal(f.profiles.selected('new'),f.b.id);
 f.profiles.bind('retained',f.b.id,'manual');assert.throws(()=>f.profiles.remove(f.b.id),/사용/);
});

test('legacy default requests return an explicit policy error through the hub without changing priority',async t=>{
 const f=fixture(t),store=new Store(':memory:');
 const hub=new Hub(store,{skills:new SkillStore(join(f.root,'skills')),runner:receive=>{
  f.setReceiver(receive);return {id:'ranked-default',connected:true,engines:new Set(['claude']),has:()=>false,handle:cmd=>f.runner.handle(cmd)};
 }});
 t.after(()=>{f.setReceiver(()=>{});hub.dispose();store.database.close();});hub.remotes.profilesHello('local',true);
 for(const id of [f.b.id,'']){
  const accepted=workspaceApi(hub,'POST',new URL('http://fixture/account-profiles'),{runner:'local',request:{action:'default',id}});
  assert.equal(accepted.status,202);await flush();
  const report=f.events.find(m=>m.type==='account_profiles'&&m.sessionId===accepted.body.requestId);
  assert(report?.type==='account_profiles');assert.match(report.report.error??'',/1순위/);
  const result=workspaceApi(hub,'GET',new URL(`http://fixture/account-profiles/${accepted.body.requestId}`));
  assert.equal(result.status,200);assert.match(result.body.error,/1순위/);assert.equal(result.body.pending,undefined);
  assert.equal(f.profiles.view().defaultId,f.a.id);
 }
});

test('CLI 한도 도달 시 같은 로그인은 건너뛰고 다른 조직은 별도로 취급한다',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-identity-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const clock=Date.now();t.mock.timers.enable({apis:['Date'],now:clock});
 const cli={loggedIn:true,authMethod:'claude.ai',email:'A@example.org',orgName:'One'};
 const accounts=new Map<string,typeof cli>();
 const profiles=new AccountProfiles(root,root,async env=>accounts.get(env.CLAUDE_CONFIG_DIR!)??cli);
 const [a,b]=['A','B'].map(name=>profiles.create(name));
 accounts.set(profiles.directory(a.id),{...cli,email:'a@example.org'});
 accounts.set(profiles.directory(b.id),{...cli,orgName:'Two'});
 await profiles.identify();
 profiles.setAutoSwitch(true);
 profiles.markExhausted(null,clock+300,true);
 assert.equal(profiles.nextProfile(null),b.id);
 assert.equal(profiles.forStart('new'),b.id);
 profiles.bind('s',b.id,'auto');
 assert.equal(profiles.preferred('s'),undefined);
 assert.deepEqual(profiles.view().profiles[0].recovery,{until:clock+300,estimated:true});
 const saved=new AccountProfiles(root,root);
 assert.equal(saved.nextProfile(null),b.id);
 saved.markExhausted(a.id,clock+500);
 assert.deepEqual(saved.view().cliRecovery,{until:clock+500,estimated:false});
 t.mock.timers.tick(501);
 assert.equal(saved.preferred('s'),a.id);
});

test('기존 CLI 세션에 저장된 신원이 없어도 전환 전에 확인하고 중복 계정을 건너뛴다',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-cli-handoff-'));
 const profiles=new AccountProfiles(root,root,async env=>({loggedIn:true,authMethod:'claude.ai',
   email:env.CLAUDE_CONFIG_DIR===other?'other@example.org':'same@example.org',orgName:'Team'}));
 const [a,b]=['A','B'].map(name=>profiles.create(name));
 const other:string=profiles.directory(b.id);
 for(const p of [a,b])await profiles.check(p.id);
 profiles.setAutoSwitch(true);
 const starts:StartOptions[]=[];
 const runner=new Runner('cli-duplicate',()=>{},{profiles,receiptPath:join(root,'receipts.db'),start:o=>{
  starts.push(o);return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){o.emit({type:'closed',sessionId:'s'});}};
 }});
 t.after(()=>{runner.shutdown();rmSync(root,{recursive:true,force:true});});
 runner.handle({type:'start',sessionId:'s',resume:'old',engine:'claude',cwd:root,prompt:'original',permissionMode:'default'});
 assert.equal(starts[0].claudeConfigDir,undefined);
 starts[0].onUsageLimit!(Date.now()+60000);await flush();
 assert.equal(profiles.selected('s'),b.id);
 assert.equal(starts.length,1);
});

test('한도 거절 시 바뀐 CLI 로그인을 확인하고 로그아웃 후 다른 계정에 한도를 넘기지 않는다',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-cli-change-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const old={loggedIn:true,authMethod:'claude.ai',email:'old@example.org',orgName:'One'};
 let cli=old,profile:{loggedIn:boolean;authMethod:string;email:string;orgName?:string}={...old,email:'now@example.org'};
 const probe=async(env:NodeJS.ProcessEnv)=>env.CLAUDE_CONFIG_DIR?.startsWith(root)?profile:cli;
 const profiles=new AccountProfiles(root,root,probe);
 const a=profiles.create('등록 계정');
 await profiles.identify();
 cli={...profile,orgName:'One'};
 const until=Date.now()+60000;
 await profiles.recordUsageLimit(null,until);
 assert.equal(profiles.available(a.id),false);
 assert.throws(()=>profiles.forStart('new'),/회복/);
 profile={...profile,orgName:undefined};await profiles.check(a.id);
 assert.equal(profiles.available(a.id),false);
 profile={...profile,loggedIn:false};await profiles.check(a.id);
 const saved=new AccountProfiles(root,root,probe);
 profile=old;await saved.check(a.id);
 assert.equal(saved.available(a.id),true);
 assert.equal(saved.view().cliRecovery?.until,until);
});

test('로그인 조회 중에도 새 세션은 한도에 걸린 동일 계정을 선택하지 않는다',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-quota-probe-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 let wait:Promise<void>|undefined;
 const profiles=new AccountProfiles(root,root,async()=>{await wait;return {loggedIn:true,authMethod:'claude.ai',email:'same@example.org',orgName:'A'};});
 profiles.create('A');await profiles.identify();
 let finish!:()=>void;
 wait=new Promise<void>(resolve=>{finish=resolve;});
 const pending=profiles.recordUsageLimit(null,Date.now()+60000);
 assert.throws(()=>profiles.forStart('fresh'),/회복/);
 finish();await pending;
 assert.throws(()=>profiles.forStart('fresh'),/회복/);
});

test('로그인을 맞바꿔도 먼저 확인한 프로필과 무관하게 기존 계정의 회복 시각을 유지한다',async t=>{
 for(const first of [0,1]){
  const root=mkdtempSync(join(tmpdir(),'ad-quota-swap-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const emails=['a@example.org','b@example.org'];
  const dirs:string[]=[];
  const profiles=new AccountProfiles(root,root,async env=>({loggedIn:true,authMethod:'claude.ai',orgName:'Org',email:emails[dirs.indexOf(env.CLAUDE_CONFIG_DIR!)]}));
  const ids=['A','B'].map(name=>profiles.create(name).id);
  dirs.push(...ids.map(id=>profiles.directory(id)));
  for(const id of ids)await profiles.check(id);
  const until=Date.now()+60000;
  await profiles.recordUsageLimit(ids[0],until);
  emails.reverse();
  for(const i of [first,1-first])await profiles.check(ids[i],true);
  const saved=new AccountProfiles(root,root,async()=>{throw Error()});
  assert.equal(saved.available(ids[0]),true);
  assert.equal(saved.view().profiles[1].recovery?.until,until);
  assert.equal(saved.nextProfile(ids[0]),undefined);
 }
});

test('늦게 도착한 이전 로그인 응답이 최신 한도를 덮어쓰지 않는다',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-quota-order-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 let email='before@example.org',wait:Promise<void>|undefined;
 const profiles=new AccountProfiles(root,root,async()=>{
  const current=email;
  if(current==='before@example.org')await wait;
  return {loggedIn:true,authMethod:'claude.ai',orgName:'Org',email:current};
 });
 const id=profiles.create('A').id;
 await profiles.identify();
 let finish!:()=>void;
 wait=new Promise<void>(resolve=>{finish=resolve;});
 const pending=profiles.identify();
 email='after@example.org';
 await profiles.recordUsageLimit(null,Date.now()+60000);
 await profiles.check(id);
 finish();await pending;
 assert.equal(profiles.view().cliAccount?.email,email);
 assert.equal(profiles.available(id),false);
 assert.throws(()=>profiles.forStart('fresh'),/회복/);
});

test('최신 로그인 확인 실패 뒤 이전 성공 응답으로 프로필이 다시 활성화되지 않는다',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-quota-failure-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 let finish!:()=>void,failed=false;
 const wait=new Promise<void>(resolve=>{finish=resolve;});
 const profiles=new AccountProfiles(root,root,async()=>{
  if(failed)throw Error('offline');
  await wait;
  return {loggedIn:true,authMethod:'claude.ai',orgName:'Org',email:'old@example.org'};
 });
 const id=profiles.create('A').id;
 const pending=profiles.check(id);
 failed=true;
 await assert.rejects(profiles.check(id),/offline/);
 finish();await pending;
 assert.equal(profiles.available(id),false);
});
