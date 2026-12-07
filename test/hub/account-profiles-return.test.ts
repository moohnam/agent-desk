import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AccountProfiles} from '../../hub/src/runner/account-profiles.ts';
import {Runner} from '../../hub/src/runner/runner.ts';
import type {StartOptions} from '../../hub/src/runner/engine.ts';
import type {RunnerToHub} from '../../shared/protocol.ts';

const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
async function fixture(t:TestContext){
 const root=mkdtempSync(join(tmpdir(),'ad-profile-return-'));
 const clock=Date.now();t.mock.timers.enable({apis:['Date'],now:clock});
 let probe:Promise<void>|undefined;
 const profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'),async()=>{await probe;return {loggedIn:true,authMethod:'claude.ai'};});
 const [a,b,c]=['A','B','C'].map(name=>profiles.create(name));
 for(const profile of [a,b,c])await profiles.check(profile.id);
 profiles.setPriority(a.id,1);profiles.setAutoSwitch(true);
 const starts:StartOptions[]=[],sends:string[]=[],events:RunnerToHub[]=[];let closes=0;
 const runner=new Runner('return-test',m=>events.push(m),{profiles,receiptPath:join(root,'receipts.db'),start:o=>{
  starts.push(o);return {send(text){sends.push(text);},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){closes++;}};
 }});
 t.after(()=>{runner.shutdown();rmSync(root,{recursive:true,force:true});});
 const start={type:'start' as const,sessionId:'s',engine:'claude' as const,cwd:root,prompt:'original',permissionMode:'default' as const};
 const fallBack=async()=>{
  runner.handle(start);starts[0].emit({type:'engine_session',sessionId:'s',engineSessionId:'same-history'});
  starts[0].onUsageLimit!(clock+100,true);await flush();assert.equal(closes,1);
  starts[0].emit({type:'closed',sessionId:'s'});await flush();assert.equal(profiles.selected('s'),b.id);
  runner.handle({...start,resume:'same-history',prompt:'before recovery'});
  assert.equal(starts[1].claudeConfigDir,profiles.directory(b.id));
 };
 return {root,clock,profiles,a,b,c,runner,starts,sends,events,start,fallBack,get closes(){return closes;},setProbe(value:Promise<void>){probe=value;}};
}

test('automatic fallback returns only on the next idle input, retaining history and delivering each request once',async t=>{
 const f=await fixture(t);await f.fallBack();
 t.mock.timers.tick(101);await flush();
 assert.equal(f.closes,1,'회복 시각 자체로 실행 중인 계정이 바뀌지 않는다');
 const gate=Promise.withResolvers<void>();f.setProbe(gate.promise);
 const input={type:'send' as const,sessionId:'s',text:'after recovery',requestInputId:'return-input',skills:['chosen-skill']};
 f.runner.handle(input);f.runner.handle(input);
 f.runner.handle({type:'send',sessionId:'s',text:'following input',requestInputId:'following-input'});
 assert.deepEqual(f.sends,[]);assert.equal(f.closes,1);
 gate.resolve();await flush();assert.equal(f.closes,2);
 assert.equal(f.profiles.selected('s'),f.b.id,'이전 프로세스 종료 전에는 선택을 확정하지 않는다');
 f.starts[1].emit({type:'closed',sessionId:'s'});await flush();
 assert.equal(f.profiles.selected('s'),f.a.id);
 assert.deepEqual(f.starts.map(o=>o.prompt),['original','before recovery','after recovery']);
 assert.equal(f.starts[2].resume,'same-history');assert.equal(f.starts[2].claudeConfigDir,f.profiles.directory(f.a.id));
 assert.equal(f.starts[2].requestInputId,input.requestInputId);assert.deepEqual(f.starts[2].skills,input.skills);
 assert.deepEqual(f.sends,['following input']);
 f.runner.handle(input);assert.equal(f.starts.length,3);assert.deepEqual(f.sends,['following input']);
 assert(f.events.some(m=>m.type==='event'&&m.event.kind==='status'&&m.event.state==='account_changed'&&String(m.event.detail?.message).includes('복귀')));
});

for(const state of ['busy','background','approval'] as const)test(`recovered priority does not interrupt an active ${state} session`,async t=>{
 const f=await fixture(t);await f.fallBack();t.mock.timers.tick(101);
 const current=f.starts[1];
 if(state==='busy')current.emit({type:'busy',sessionId:'s',busy:true});
 if(state==='background')current.emit({type:'background',sessionId:'s',tasks:[{id:'bg',type:'command',description:'working'}]});
 if(state==='approval')current.emit({type:'approval_request',sessionId:'s',approvalId:'approval',toolName:'Bash',input:{command:'pwd'}});
 f.runner.handle({type:'send',sessionId:'s',text:'keep current',requestInputId:'during-work'});await flush();
 assert.equal(f.closes,1);assert.equal(f.profiles.selected('s'),f.b.id);assert.deepEqual(f.sends,['keep current']);
 if(state==='busy')current.emit({type:'busy',sessionId:'s',busy:false});
 if(state==='background')current.emit({type:'background',sessionId:'s',tasks:[]});
 if(state==='approval')current.emit({type:'approval_cancelled',sessionId:'s',approvalId:'approval'});
 await flush();assert.equal(f.closes,1,'유휴 상태로 바뀌는 것만으로 복귀하지 않는다');
 f.runner.handle({type:'send',sessionId:'s',text:'next idle input'});await flush();assert.equal(f.closes,2);
 current.emit({type:'closed',sessionId:'s'});await flush();assert.equal(f.profiles.selected('s'),f.a.id);
 assert.equal(f.starts[2].prompt,'next idle input');
});

test('manual selection cancels automatic return even when it chooses the fallback account again',async t=>{
 const f=await fixture(t);await f.fallBack();t.mock.timers.tick(101);
 f.runner.handle({type:'account_profiles',sessionId:'manual',request:{action:'select',session:'s',id:f.b.id}});await flush();
 if(f.closes===2){f.starts[1].emit({type:'closed',sessionId:'s'});await flush();}
 const closed=f.closes;
 f.runner.handle({...f.start,resume:'same-history',prompt:'manual account'});await flush();
 assert.equal(f.closes,closed);assert.equal(f.profiles.selected('s'),f.b.id);
 assert.equal(f.starts.at(-1)?.claudeConfigDir,f.profiles.directory(f.b.id));
 assert.equal(new AccountProfiles(join(f.root,'profiles'),join(f.root,'original')).preferred('s'),undefined);
});

test('runner restart restores automatic provenance and returns before starting the resumed input',async t=>{
 const f=await fixture(t);await f.fallBack();f.runner.shutdown();t.mock.timers.tick(101);
 const profiles=new AccountProfiles(join(f.root,'profiles'),join(f.root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
 const starts:StartOptions[]=[];
 const runner=new Runner('restored',()=>{},{profiles,receiptPath:join(f.root,'restored-receipts.db'),start:o=>{starts.push(o);return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){}};}});
 t.after(()=>runner.shutdown());
 const input={...f.start,resume:'same-history',prompt:'after restart',requestInputId:'restart-input'};
 runner.handle(input);runner.handle(input);await flush();
 assert.equal(profiles.selected('s'),f.a.id);assert.equal(starts.length,1);
 assert.equal(starts[0].claudeConfigDir,profiles.directory(f.a.id));assert.equal(starts[0].resume,'same-history');assert.equal(starts[0].prompt,'after restart');
});

for(const origin of ['restart','idle close'] as const)for(const nextInputDuringProbe of [false,true])
test(`interrupting return after ${origin} keeps the conversation for the next input ${nextInputDuringProbe?'during':'after'} the probe`,async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-return-interrupt-'));
 t.mock.timers.enable({apis:['setTimeout']});
 let gate:Promise<void>|undefined;
 let profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'),async()=>{await gate;return {loggedIn:true,authMethod:'claude.ai'};});
 const a=profiles.create('우선 계정'),b=profiles.create('자동 이관 계정');
 await profiles.check(a.id);await profiles.check(b.id);profiles.setAutoSwitch(true);
 profiles.setPriority(b.id,1);profiles.bind('s',b.id,'auto');
 const starts:StartOptions[]=[],sends:string[]=[],events:RunnerToHub[]=[];
 const makeRunner=()=>new Runner('interrupt-return',m=>events.push(m),{profiles,idleMs:50,receiptPath:join(root,'receipts.db'),start:o=>{
  starts.push(o);return {send(text){sends.push(text);},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){o.emit({type:'closed',sessionId:'s'});}};
 }});
 let runner=makeRunner();t.after(()=>{runner.shutdown();rmSync(root,{recursive:true,force:true});});
 const base={type:'start' as const,sessionId:'s',engine:'claude' as const,cwd:root,prompt:'previous input',permissionMode:'auto' as const,model:'sonnet' as const,effort:'high' as const};
 runner.handle({...base,requestInputId:'previous-input'});
 starts[0].emit({type:'engine_session',sessionId:'s',engineSessionId:'same-history'});
 if(origin==='restart'){
  runner.shutdown();profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'),async()=>{await gate;return {loggedIn:true,authMethod:'claude.ai'};});runner=makeRunner();
 }else t.mock.timers.tick(51);
 assert.deepEqual(runner.snapshot(),[]);
 profiles.setPriority(a.id,1);
 const pending=Promise.withResolvers<void>();gate=pending.promise;
 runner.handle({...base,resume:'same-history',prompt:'cancel this input',requestInputId:'cancelled-input',skills:['cancelled-skill']});
 assert.equal(runner.snapshot()[0]?.busy,true);assert.equal(starts.length,1);
 runner.handle({type:'interrupt',sessionId:'s'});
 const next={type:'send' as const,sessionId:'s',text:'next actual input',requestInputId:'next-input',skills:['next-skill']};
 if(nextInputDuringProbe){runner.handle(next);runner.handle(next);}
 pending.resolve();await flush();
 if(!nextInputDuringProbe){runner.handle(next);runner.handle(next);await flush();}
 assert.deepEqual(starts.map(o=>o.prompt),['previous input','next actual input']);
 assert.equal(starts[1].resume,'same-history');assert.equal(starts[1].claudeConfigDir,profiles.directory(a.id));
 assert.equal(starts[1].permissionMode,'auto');assert.equal(starts[1].model,'sonnet');assert.equal(starts[1].effort,'high');
 assert.equal(starts[1].requestInputId,next.requestInputId);assert.deepEqual(starts[1].skills,next.skills);assert.deepEqual(sends,[]);
 runner.handle({type:'request_probe',sessionId:'s',requestInputId:'cancelled-input'});
 assert(events.some(m=>m.type==='event'&&m.event.kind==='status'&&m.event.state==='interrupted'));
 assert(events.at(-1)?.type==='event');
 const receipt=events.at(-1);assert(receipt?.type==='event'&&receipt.event.kind==='status'&&receipt.event.detail?.phase==='missing');
 starts[1].onRequestStarted!('next-input');runner.handle(next);assert.equal(starts.length,2);assert.deepEqual(sends,[]);
});

test('disabled automatic switching persists and suppresses return on the next input',async t=>{
 const f=await fixture(t);await f.fallBack();t.mock.timers.tick(101);
 f.profiles.setAutoSwitch(false);
 f.runner.handle({type:'send',sessionId:'s',text:'stay here'});await flush();
 assert.equal(f.closes,1);assert.equal(f.profiles.selected('s'),f.b.id);assert.deepEqual(f.sends,['stay here']);
 const restored=new AccountProfiles(join(f.root,'profiles'),join(f.root,'original'));
 assert.equal(restored.autoSwitch,false);restored.setAutoSwitch(true);assert.equal(restored.preferred('s'),undefined);
});

test('priority changed during an authentication probe determines the automatic fallback target',async t=>{
 const f=await fixture(t);f.runner.handle(f.start);
 const gate=Promise.withResolvers<void>();f.setProbe(gate.promise);
 f.starts[0].onUsageLimit!(f.clock+1000);
 f.runner.handle({type:'account_profiles',sessionId:'reorder',request:{action:'priority',id:f.c.id,priority:1}});
 gate.resolve();await flush();assert.equal(f.closes,1);
 f.starts[0].emit({type:'closed',sessionId:'s'});await flush();
 assert.equal(f.profiles.selected('s'),f.c.id);
 assert(f.events.some(m=>m.type==='account_profiles'&&m.sessionId==='reorder'&&!m.report.error));
});

test('replaying a previously accepted input cannot trigger an account return',async t=>{
 const f=await fixture(t);f.profiles.setPriority(f.b.id,1);f.profiles.bind('s',f.b.id,'auto');
 const prior={...f.start,requestInputId:'prior-input'};
 f.runner.handle(prior);f.starts[0].onRequestStarted!('prior-input');
 f.profiles.setPriority(f.a.id,1);
 f.runner.handle(prior);await flush();
 assert.equal(f.closes,0);assert.equal(f.profiles.selected('s'),f.b.id);assert.equal(f.starts.length,1);
 f.runner.handle({type:'send',sessionId:'s',text:'new input',requestInputId:'new-input'});await flush();
 assert.equal(f.closes,1);f.starts[0].emit({type:'closed',sessionId:'s'});await flush();
 assert.equal(f.profiles.selected('s'),f.a.id);assert.equal(f.starts[1].prompt,'new input');
});

test('background work appearing during the return probe postpones return and retains the queued input',async t=>{
 const f=await fixture(t);await f.fallBack();t.mock.timers.tick(101);
 const gate=Promise.withResolvers<void>();f.setProbe(gate.promise);
 const input={type:'send' as const,sessionId:'s',text:'wait for background',requestInputId:'background-input'};
 f.runner.handle(input);
 f.starts[1].emit({type:'background',sessionId:'s',tasks:[{id:'bg',type:'command',description:'active'}]});
 gate.resolve();await flush();
 assert.equal(f.closes,1);assert.equal(f.profiles.selected('s'),f.b.id);assert.deepEqual(f.sends,[]);
 f.starts[1].emit({type:'background',sessionId:'s',tasks:[]});await flush();assert.equal(f.closes,2);
 f.starts[1].emit({type:'closed',sessionId:'s'});await flush();
 assert.equal(f.profiles.selected('s'),f.a.id);assert.equal(f.starts[2].prompt,input.text);
 assert.equal(f.starts[2].requestInputId,input.requestInputId);assert.deepEqual(f.sends,[]);
 f.runner.handle(input);assert.equal(f.starts.length,3);assert.deepEqual(f.sends,[]);
});

test('duplicate names retain distinct numbers, priority and estimated recovery survive storage reload',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-metadata-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const clock=Date.now();t.mock.timers.enable({apis:['Date'],now:clock});
 let profiles=new AccountProfiles(root,join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
 const [a,b,c]=['같은 이름','같은 이름','다른 이름'].map(name=>profiles.create(name));
 for(const profile of [a,b,c])await profiles.check(profile.id);
 assert.notEqual(a.id,b.id);assert.notEqual(a.number,b.number);
 profiles.setPriority(c.id,1);profiles.bind('automatic',b.id,'auto');profiles.bind('manual',b.id,'manual');profiles.setAutoSwitch(true);
 profiles.markExhausted(c.id,clock+100,true);profiles.markExhausted(a.id,clock+200);profiles.markExhausted(null,clock+300,true);
 profiles=new AccountProfiles(root,join(root,'original'));
 assert.deepEqual(profiles.view().profiles.map(p=>[p.id,p.number,p.priority]),[[a.id,a.number,2],[b.id,b.number,3],[c.id,c.number,1]]);
 assert.deepEqual(profiles.view().profiles.find(p=>p.id===c.id)?.recovery,{until:clock+100,estimated:true});
 assert.deepEqual(profiles.view().cliRecovery,{until:clock+300,estimated:true});
 assert.equal(profiles.preferred('automatic'),undefined);assert.equal(profiles.preferred('manual'),undefined);
 t.mock.timers.tick(101);assert.equal(profiles.preferred('automatic'),c.id);assert.equal(profiles.preferred('manual'),undefined);
 assert.equal(profiles.view().profiles.find(p=>p.id===c.id)?.recovery,undefined);
 profiles.setPriority(a.id,1);assert.equal(profiles.preferred('automatic'),c.id,'회복 전인 최상위 계정은 건너뛴다');
 t.mock.timers.tick(100);assert.equal(profiles.preferred('automatic'),a.id);
 assert.throws(()=>profiles.setPriority(a.id,0));assert.throws(()=>profiles.setPriority(a.id,4));
});

test('legacy duplicate names receive stable numbers without changing saved session selections',t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-number-migration-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const original=join(root,'original');const profiles=new AccountProfiles(root,original);
 const a=profiles.create('중복'),b=profiles.create('중복');profiles.bind('existing',b.id);
 const file=join(root,'profiles.json'),saved=JSON.parse(readFileSync(file,'utf8'));
 for(const profile of saved.profiles)delete profile.number;
 writeFileSync(file,JSON.stringify(saved));
 const migrated=new AccountProfiles(root,original);const values=migrated.view().profiles.map(p=>p.number);
 assert.equal(new Set(values).size,2);assert.equal(migrated.selected('existing'),b.id);
 migrated.setPriority(a.id,1);
 assert.deepEqual(new AccountProfiles(root,original).view().profiles.map(p=>p.number),values);
});
