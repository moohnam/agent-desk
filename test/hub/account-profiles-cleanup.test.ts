import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Hub} from '../../hub/src/hub.ts';
import {Store} from '../../hub/src/db.ts';
import {SkillStore} from '../../hub/src/skills.ts';
import {Runner} from '../../hub/src/runner/runner.ts';
import {AccountProfiles} from '../../hub/src/runner/account-profiles.ts';
import {workspaceApi} from '../../hub/src/workspace-api.ts';
import type {RunnerToHub} from '../../shared/protocol.ts';
import type {StartOptions} from '../../hub/src/runner/engine.ts';

const tick=()=>new Promise(resolve=>setTimeout(resolve,5));
function fixture(t:Parameters<Parameters<typeof test>[1]>[0]) {
 const root=mkdtempSync(join(tmpdir(),'ad-profile-cleanup-'));
 const profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
 const profile=profiles.create('disposable');profiles.setDefault(profile.id);
 let runner!:Runner,receive!:(m:RunnerToHub)=>void;const starts:StartOptions[]=[];
 const hub=new Hub(new Store(':memory:'),{skills:new SkillStore(join(root,'skills')),runner:message=>{
  receive=message;
  runner=new Runner('fixture',message,{profiles,receiptPath:join(root,'receipts.db'),start:o=>{starts.push(o);return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){o.emit({type:'closed',sessionId:o.sessionId});}};}});
  return {id:'fixture',connected:true,engines:new Set(['claude']),has:id=>runner.snapshot().some(s=>s.sessionId===id),handle:cmd=>runner.handle(cmd)};
 }});
 receive({type:'hello',runnerId:'fixture',host:'fixture',capabilities:runner.capabilities,sessions:[]});
 t.after(()=>{runner.shutdown();hub.dispose();hub.store.database.close();rmSync(root,{recursive:true,force:true});});
 const remove=async()=>{
  const response=workspaceApi(hub,'POST',new URL('http://fixture/account-profiles'),{runner:'local',request:{action:'remove',id:profile.id},retainedSessionIds:[]})!;
  await tick();return hub.remotes.profileResult((response.body as {requestId:string}).requestId);
 };
 return {root,profiles,profile,hub,runner,starts,remove};
}

test('deleting a task permits removing its former profile without deleting CLI history',async t=>{
 const f=fixture(t);const task=f.hub.compose(`@fixture:${f.root} #claude hello`);
 const sid=f.hub.store.latestSession(task.id)!.id;const directory=f.profiles.directory(f.profile.id);
 assert.equal(f.profiles.selected(sid),f.profile.id);
 f.hub.deleteTask(task.id);f.profiles.setDefault(null);
 assert.equal(f.runner.snapshot().length,0);
 const report=await f.remove();assert.equal('error' in report?report.error:undefined,undefined);
 assert.equal(f.profiles.view().profiles.length,0);assert(existsSync(directory));
 const restored=new AccountProfiles(join(f.root,'profiles'),join(f.root,'original'));
 assert.equal(restored.selected(sid),null);
});

test('retained closed sessions protect their selected profile despite client cleanup hints',async t=>{
 const f=fixture(t);const task=f.hub.compose(`@fixture:${f.root} #claude hello`);
 const sid=f.hub.store.latestSession(task.id)!.id;
 f.starts[0].emit({type:'closed',sessionId:sid});f.profiles.setDefault(null);
 const report=await f.remove();assert.match('error' in report?report.error??'':'',/사용/);
 assert.equal(f.profiles.selected(sid),f.profile.id);
});
