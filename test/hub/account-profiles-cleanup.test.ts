import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {mkdtempSync,rmSync,existsSync,mkdirSync,readFileSync} from 'node:fs';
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
async function fixture(t:TestContext) {
 const root=mkdtempSync(join(tmpdir(),'ad-profile-cleanup-'));
 const profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
 const profile=profiles.create('disposable');profiles.setPriority(profile.id,1);
 await profiles.check(profile.id);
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
 const f=await fixture(t);const task=f.hub.compose(`@fixture:${f.root} #claude hello`);
 const sid=f.hub.store.latestSession(task.id)!.id;const directory=f.profiles.directory(f.profile.id);
 assert.equal(f.profiles.selected(sid),f.profile.id);
 f.hub.deleteTask(task.id);
 assert.equal(f.runner.snapshot().length,0);
 const report=await f.remove();assert.equal('error' in report?report.error:undefined,undefined);
 assert.equal(f.profiles.view().profiles.length,0);assert(existsSync(directory));
 const restored=new AccountProfiles(join(f.root,'profiles'),join(f.root,'original'));
 assert.equal(restored.selected(sid),null);
});

test('retained closed sessions protect their selected profile despite client cleanup hints',async t=>{
 const f=await fixture(t);const task=f.hub.compose(`@fixture:${f.root} #claude hello`);
 const sid=f.hub.store.latestSession(task.id)!.id;
 f.starts[0].emit({type:'closed',sessionId:sid});
 const report=await f.remove();assert.match('error' in report?report.error??'':'',/사용/);
 assert.equal(f.profiles.selected(sid),f.profile.id);
});

test('restart removes persisted orphan bindings only with an authoritative session list',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-restart-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const original=join(root,'original');let profiles=new AccountProfiles(root,original);
 const profile=profiles.create('old');profiles.bind('deleted-session',profile.id);
 profiles=new AccountProfiles(root,original);const reports:RunnerToHub[]=[];
 const runner=new Runner('restart',m=>reports.push(m),{profiles,receiptPath:join(root,'receipts.db')});t.after(()=>runner.shutdown());
 runner.handle({type:'account_profiles',sessionId:'conservative',request:{action:'remove',id:profile.id}});await tick();
 assert(reports.some(m=>m.type==='account_profiles'&&m.report.error));
 runner.handle({type:'account_profiles',sessionId:'cleanup',request:{action:'remove',id:profile.id},retainedSessionIds:[]});await tick();
 assert.equal(profiles.view().profiles.length,0);
});

test('profile removal is blocked while selection awaits authentication',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-auth-race-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 let finish!:(value:unknown)=>void;
 const profiles=new AccountProfiles(root,join(root,'original'),()=>new Promise(resolve=>{finish=resolve;}));
 const profile=profiles.create('pending');const reports:RunnerToHub[]=[];
 const runner=new Runner('auth-race',m=>reports.push(m),{profiles,receiptPath:join(root,'receipts.db')});t.after(()=>runner.shutdown());
 runner.handle({type:'account_profiles',sessionId:'select',request:{action:'select',session:'retained',id:profile.id}});
 runner.handle({type:'account_profiles',sessionId:'remove',request:{action:'remove',id:profile.id},retainedSessionIds:[]});await tick();
 assert(reports.some(m=>m.type==='account_profiles'&&m.sessionId==='remove'&&m.report.error?.includes('변경 중')));
 finish({loggedIn:true,authMethod:'claude.ai'});await tick();assert.equal(profiles.selected('retained'),profile.id);
});

test('an orphan engine still alive on the runner protects its profile',async t=>{
 const f=await fixture(t);f.hub.compose(`@fixture:${f.root} #claude hello`);
 f.runner.handle({type:'account_profiles',sessionId:'live-remove',request:{action:'remove',id:f.profile.id},retainedSessionIds:[]});await tick();
 assert.equal(f.profiles.view().profiles.length,1);
});

test('remote offline task deletion is cleaned up after reconnect through exchanges',async t=>{
 const f=await fixture(t);const remote=f.hub.remotes.register('fixture@remote');
 const profiles=new AccountProfiles(join(f.root,'remote-profiles'),join(f.root,'remote-original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
 const profile=profiles.create('remote');profiles.setPriority(profile.id,1);
 await profiles.check(profile.id);
 let seq=0,ack=0;const events:{seq:number;value:RunnerToHub}[]=[];
 const runner=new Runner(remote.runner.id,m=>events.push({seq:++seq,value:m}),{profiles,receiptPath:join(f.root,'remote-receipts.db'),start:o=>({send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){o.emit({type:'closed',sessionId:o.sessionId});}})});
 t.after(()=>runner.shutdown());
 const exchange=()=>{
  const reply=f.hub.atomic(()=>f.hub.remotes.exchange(remote.runner.id,{version:1,journalId:'cleanup-remote',commandAck:ack,events,more:false,sessions:runner.snapshot(),engines:['claude'],accountProfiles:true,skillSnapshot:true}));
  events.splice(0,events.findIndex(event=>event.seq>reply.eventAck)===-1?events.length:events.findIndex(event=>event.seq>reply.eventAck));
  for(const command of reply.commands){runner.handle(command.value);ack=command.seq;}
 };
 exchange();const task=f.hub.compose(`@remote:fixture@remote:${f.root} #claude hello`);exchange();exchange();
 assert.equal(runner.snapshot().length,1);

 f.hub.store.database.prepare("UPDATE remote_runner SET last_seen='2000-01-01T00:00:00.000Z' WHERE id=?").run(remote.runner.id);
 f.hub.deleteTask(task.id);
 exchange();exchange();assert.equal(runner.snapshot().length,0);
 const response=workspaceApi(f.hub,'POST',new URL('http://fixture/account-profiles'),{runner:remote.runner.id,request:{action:'remove',id:profile.id}})!;
 exchange();await tick();exchange();
 const report=f.hub.remotes.profileResult((response.body as {requestId:string}).requestId);
 assert.equal('error' in report?report.error:undefined,undefined);assert.equal(profiles.view().profiles.length,0);
});


test('failed cleanup persistence restores both profile and orphan selection',t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-rollback-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const profiles=new AccountProfiles(root,join(root,'original'));const profile=profiles.create('keep');profiles.bind('orphan',profile.id);
 const before=readFileSync(join(root,'profiles.json'),'utf8');mkdirSync(join(root,'profiles.json.tmp'));
 assert.throws(()=>profiles.remove(profile.id,new Set()));
 assert.equal(profiles.selected('orphan'),profile.id);assert.equal(profiles.view().profiles.length,1);
 assert.equal(readFileSync(join(root,'profiles.json'),'utf8'),before);
});

test('authentication wait blocks start and send, and authentication failure releases selection lock',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-auth-lock-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 let finish!:(value:unknown)=>void;let starts=0;
 const profiles=new AccountProfiles(root,join(root,'original'),()=>new Promise(resolve=>{finish=resolve;}));
 const profile=profiles.create('pending');const reports:RunnerToHub[]=[];
 const runner=new Runner('auth-lock',m=>reports.push(m),{profiles,receiptPath:join(root,'receipts.db'),start:()=>{starts++;return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){}};}});t.after(()=>runner.shutdown());
 const start={type:'start' as const,sessionId:'session',engine:'claude' as const,cwd:root,prompt:'hello',permissionMode:'default' as const};
 runner.handle({type:'account_profiles',sessionId:'select',request:{action:'select',session:'session',id:profile.id}});
 runner.handle(start);runner.handle({type:'send',sessionId:'session',text:'wait'});
 assert.equal(starts,0);assert.equal(reports.filter(m=>m.type==='event'&&m.event.kind==='status'&&JSON.stringify(m.event).includes('계정 변경 중')).length,2);
 finish({loggedIn:false});await tick();runner.handle(start);assert.equal(starts,1);
});

test('close failure releases the selection lock while close timeout protects the live engine',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const root=mkdtempSync(join(tmpdir(),'ad-profile-close-lock-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const profiles=new AccountProfiles(root,join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
 const profile=profiles.create('next');const reports:RunnerToHub[]=[];let throwClose=true;let started!:StartOptions;
 const runner=new Runner('close-lock',m=>reports.push(m),{profiles,receiptPath:join(root,'receipts.db'),start:o=>{started=o;return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){if(throwClose)throw new Error('close failed');}};}});t.after(()=>runner.shutdown());
 runner.handle({type:'start',sessionId:'session',engine:'claude',cwd:root,prompt:'hello',permissionMode:'default'});
 const flush=async()=>{for(let n=0;n<10;n++)await Promise.resolve();};
 const select=(requestId:string)=>runner.handle({type:'account_profiles',sessionId:requestId,request:{action:'select',session:'session',id:profile.id}});
 select('close-failure');await flush();assert(reports.some(m=>m.type==='account_profiles'&&m.sessionId==='close-failure'&&m.report.error==='close failed'));
 throwClose=false;select('close-timeout');await flush();t.mock.timers.tick(15001);await flush();
 assert(reports.some(m=>m.type==='account_profiles'&&m.sessionId==='close-timeout'&&m.report.error?.includes('종료를 아직')),JSON.stringify(reports));
 runner.handle({type:'account_profiles',sessionId:'protected',request:{action:'remove',id:profile.id},retainedSessionIds:[]});await flush();
 assert(reports.some(m=>m.type==='account_profiles'&&m.sessionId==='protected'&&m.report.error?.includes('변경 중')));
 started.emit({type:'closed',sessionId:'session'});await flush();
 runner.handle({type:'account_profiles',sessionId:'removed',request:{action:'remove',id:profile.id},retainedSessionIds:[]});await flush();
 assert.equal(profiles.view().profiles.length,0);
});
