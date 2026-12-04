import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {Hub} from '../../hub/src/hub.ts';
import {Store} from '../../hub/src/db.ts';
import {SkillStore} from '../../hub/src/skills.ts';
import {Runner} from '../../hub/src/runner/runner.ts';
import {AccountProfiles} from '../../hub/src/runner/account-profiles.ts';
import {workspaceApi} from '../../hub/src/workspace-api.ts';
import type {RunnerToHub} from '../../shared/protocol.ts';
import type {StartOptions} from '../../hub/src/runner/engine.ts';

function fixture(t:TestContext,deferClose=false){
 const root=mkdtempSync(join(tmpdir(),'ad-profile-queue-'));
 let finish!:(value:unknown)=>void;
 const profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'),()=>new Promise(resolve=>{finish=resolve;}));
 const profile=profiles.create('선택 계정');
 let runner!:Runner,receive!:(message:RunnerToHub)=>void,report!:(message:RunnerToHub)=>void;
 const completed=new Promise<RunnerToHub>(resolve=>{report=resolve;});
 const starts:StartOptions[]=[],sends:string[]=[];
 const hub=new Hub(new Store(':memory:'),{skills:new SkillStore(join(root,'skills')),runner:message=>{
  receive=message;
  runner=new Runner('fixture',m=>queueMicrotask(()=>{message(m);if(m.type==='account_profiles')report(m);}),{profiles,receiptPath:join(root,'receipt.db'),start:o=>{
   starts.push(o);return {send(text){sends.push(text);},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){if(!deferClose)o.emit({type:'closed',sessionId:o.sessionId});}};
  }});
  return {id:'fixture',connected:true,engines:new Set(['claude']),has:id=>runner.snapshot().some(s=>s.sessionId===id),handle:cmd=>runner.handle(cmd)};
 }});
 receive({type:'hello',runnerId:'fixture',host:'fixture',capabilities:runner.capabilities,sessions:[]});
 t.after(async()=>{runner.shutdown();await tick();hub.dispose();hub.store.database.close();rmSync(root,{recursive:true,force:true});});
 const task=hub.compose(`@fixture:${root} #claude hello`),sid=hub.store.latestSession(task.id)!.id;
 const select=()=>workspaceApi(hub,'POST',new URL(`http://fixture/tasks/${task.id}/account-profiles`),{action:'select',id:profile.id});
 return {hub,runner,profiles,profile,starts,sends,task,sid,select,completed,finish:(loggedIn:boolean)=>finish({loggedIn,authMethod:'claude.ai'})};
}

for(const success of [false,true])test(`messages queued during account selection continue after ${success?'successful':'rejected'} authentication`,async t=>{
 const f=fixture(t);f.starts[0].emit({type:'busy',sessionId:f.sid,busy:false});await tick();
 f.select();f.hub.sendMessage(f.task.id,'during selection');await tick();
 f.hub.sendMessage(f.task.id,'queued during selection');
 assert.equal(f.sends.length,0,'선택 확인 중에는 기존 엔진으로 입력을 실행하지 않는다');
 assert.equal(f.hub.store.queued({sessionId:f.sid}).length,1);
 f.finish(success);await f.completed;await tick();
 assert.equal(f.hub.store.queued({sessionId:f.sid}).length,0,'선택 결과 후 다음 입력은 대기열에 멈추지 않는다');
 if(success){
  assert.equal(f.starts.length,2);assert.equal(f.starts[1].prompt,'queued during selection');
  assert.equal(f.starts[1].claudeConfigDir,f.profiles.directory(f.profile.id));assert.deepEqual(f.sends,[]);
 }else{
  assert.equal(f.starts.length,1);assert.deepEqual(f.sends,['queued during selection']);
  assert.equal(f.profiles.selected(f.sid),null);
 }
});

test('a rejected selection does not release an engine that is still running',async t=>{
 const f=fixture(t);f.starts[0].emit({type:'busy',sessionId:f.sid,busy:true});await tick();
 f.select();f.hub.sendMessage(f.task.id,'after running turn');f.finish(false);await f.completed;await tick();
 assert.deepEqual(f.sends,[]);assert.equal(f.hub.store.queued({sessionId:f.sid}).length,1);
 f.starts[0].emit({type:'busy',sessionId:f.sid,busy:false});await tick();
 assert.deepEqual(f.sends,['after running turn']);assert.equal(f.hub.store.queued({sessionId:f.sid}).length,0);
});

for(const success of [false,true])test(`a blocked start permits a new input after ${success?'successful':'rejected'} selection`,async t=>{
 const f=fixture(t);f.starts[0].emit({type:'closed',sessionId:f.sid});await tick();
 f.select();f.hub.sendMessage(f.task.id,'blocked start');await tick();
 f.finish(success);await f.completed;await tick();
 f.hub.sendMessage(f.task.id,'after blocked start');await tick();
 assert.equal(f.starts.length,2);assert.equal(f.starts[1].prompt,'after blocked start');
 assert.equal(f.starts[1].claudeConfigDir,success?f.profiles.directory(f.profile.id):undefined);
 assert.equal(f.hub.store.queued({sessionId:f.sid}).length,0);assert.deepEqual(f.sends,[]);
});

test('a late close releases queued input only after an expired selection actually closes',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const f=fixture(t,true);f.starts[0].emit({type:'busy',sessionId:f.sid,busy:false});await tick();
 f.select();f.hub.sendMessage(f.task.id,'blocked while checking');await tick();
 f.hub.sendMessage(f.task.id,'waiting for close');f.finish(true);await tick();
 t.mock.timers.tick(15001);await f.completed;await tick();
 assert.equal(f.starts.length,1);assert.deepEqual(f.sends,[]);assert.equal(f.hub.store.queued({sessionId:f.sid}).length,1);
 f.starts[0].emit({type:'closed',sessionId:f.sid});await tick();
 assert.equal(f.starts.length,2);assert.equal(f.starts[1].prompt,'waiting for close');
 assert.equal(f.starts[1].claudeConfigDir,undefined,'만료된 계정 선택은 늦게 적용하지 않는다');
 assert.equal(f.hub.store.queued({sessionId:f.sid}).length,0);
});
