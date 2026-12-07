import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AccountProfiles} from '../../hub/src/runner/account-profiles.ts';
import {Runner} from '../../hub/src/runner/runner.ts';
import type {StartOptions} from '../../hub/src/runner/engine.ts';
import {Hub} from '../../hub/src/hub.ts';
import {Store} from '../../hub/src/db.ts';
import {SkillStore} from '../../hub/src/skills.ts';
import {workspaceApi} from '../../hub/src/workspace-api.ts';
import type {RunnerToHub} from '../../shared/protocol.ts';

async function fixture(t:TestContext){
 const root=mkdtempSync(join(tmpdir(),'ad-profiles-legacy-'));
 const profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
 const profile=profiles.create('새 대화 계정');profiles.setPriority(profile.id,1);
 await profiles.check(profile.id);
 const starts:StartOptions[]=[];const reports:RunnerToHub[]=[];
 const runner=new Runner('fixture',m=>reports.push(m),{profiles,receiptPath:join(root,'receipts.db'),start:o=>{
  starts.push(o);return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){o.emit({type:'closed',sessionId:o.sessionId});}};
 }});
 t.after(()=>{runner.shutdown();rmSync(root,{recursive:true,force:true});});
 const start={type:'start' as const,sessionId:'legacy-session',engine:'claude' as const,cwd:root,prompt:'이어가기',permissionMode:'default' as const};
 return {root,profiles,profile,runner,starts,reports,start};
}

test('resuming an unbound pre-profile conversation preserves its CLI login and persists that choice',async t=>{
 const f=await fixture(t);
 f.runner.handle({...f.start,resume:'existing-cli-conversation'});
 assert.equal(f.starts[0].claudeConfigDir,undefined,'프로필 도입 전에 시작한 대화의 계정은 기본 계정 변경을 따라가지 않는다');
 assert.equal(new AccountProfiles(join(f.root,'profiles'),join(f.root,'original')).selected(f.start.sessionId),null);
});

test('new and forked conversations use the first available priority while bound resumes preserve explicit selection',async t=>{
 const f=await fixture(t);const other=f.profiles.create('선택한 계정');
 f.profiles.bind('bound',other.id);f.profiles.bind('explicit-cli',null);
 f.runner.handle({...f.start,sessionId:'bound',resume:'bound-history'});
 f.runner.handle({...f.start,sessionId:'explicit-cli',resume:'cli-history'});
 f.runner.handle({...f.start,sessionId:'new'});
 f.runner.handle({...f.start,sessionId:'fork',resume:'parent-history',fork:true});
 assert.deepEqual(f.starts.map(o=>o.claudeConfigDir),[f.profiles.directory(other.id),undefined,f.profiles.directory(f.profile.id),f.profiles.directory(f.profile.id)]);
});

test('task profile lookup displays the legacy CLI account before its first upgraded resume',async t=>{
 const f=await fixture(t);const store=new Store(':memory:');
 const hub=new Hub(store,{skills:new SkillStore(join(f.root,'skills')),runner:()=>({id:'fixture',connected:true,engines:new Set(['claude']),has:()=>false,handle:cmd=>{
  if(cmd.type==='account_profiles')f.runner.handle(cmd);
 }})});
 t.after(()=>{hub.dispose();store.database.close();});hub.remotes.profilesHello('local',true);
 const task=hub.compose(`@fixture:${f.root} #claude legacy conversation`);
 const session=store.latestSession(task.id)!;
 const queued=workspaceApi(hub,'POST',new URL(`http://fixture/tasks/${task.id}/account-profiles`),{action:'list'});
 const queuedReport=f.reports.find(m=>m.type==='account_profiles'&&m.sessionId===queued.body.requestId);
 assert(queuedReport?.type==='account_profiles');assert.equal(queuedReport.report.view?.selectedId,f.profile.id,'아직 시작하지 않은 새 대화에는 기본 계정을 표시한다');
 store.updateSession(session.id,{engine_session_id:'existing-cli-conversation'});
 const accepted=workspaceApi(hub,'POST',new URL(`http://fixture/tasks/${task.id}/account-profiles`),{action:'list'});
 const report=f.reports.find(m=>m.type==='account_profiles'&&m.sessionId===accepted.body.requestId);
 assert(report?.type==='account_profiles');assert.equal(report.report.view?.selectedId,null);
 assert.equal(report.report.view?.defaultId,f.profile.id);
});
