import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Hub} from '../../hub/src/hub.ts';
import {Store} from '../../hub/src/db.ts';
import {SkillStore} from '../../hub/src/skills.ts';
import type {HubToRunner} from '../../shared/protocol.ts';
import {SharedRuntime} from '../../hub/src/runner/shared-runtime.ts';
import {workspaceApi} from '../../hub/src/workspace-api.ts';
import type {ProfileAction,ProfileReport} from '../../shared/account-profiles.ts';

for(const target of ['id','local'] as const)
test(`shared runner supports profile list, create and status check through workspace API (${target})`,{timeout:15000},async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-shared-profiles-'));
 const bin=join(root,'bin');mkdirSync(bin);
 writeFileSync(join(bin,'claude'),`#!/bin/sh
[ "$*" = 'auth status --json' ] || exit 99
printf '%s' "$CLAUDE_CONFIG_DIR" > '${root}/probe-directory'
printf '%s' '{"loggedIn":true,"authMethod":"claude.ai"}'
`,{mode:0o700});
 const oldPath=process.env.PATH,oldConfig=process.env.CLAUDE_CONFIG_DIR;
 process.env.PATH=bin;process.env.CLAUDE_CONFIG_DIR=join(root,'original');
 let runtime:SharedRuntime|undefined;
 t.after(()=>{
  runtime?.close();
  if(oldPath===undefined)delete process.env.PATH;else process.env.PATH=oldPath;
  if(oldConfig===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=oldConfig;
  rmSync(root,{recursive:true,force:true});
 });
 runtime=new SharedRuntime(join(root,'runtime'),'test@shared',{autoStart:false});
 runtime.exchange();
 const runner=runtime.hub.remotes.list()[0];assert.equal(runner.connected,true);
 const operation=async(request:ProfileAction):Promise<ProfileReport>=>{
  const accepted=workspaceApi(runtime!.hub,'POST',new URL('http://fixture/account-profiles'),{runner:target==='local'?'local':runner.id,request});
  assert.equal(accepted.status,202);assert.equal(typeof accepted.body.requestId,'string');
  for(;;){
   runtime!.exchange();
   const result=workspaceApi(runtime!.hub,'GET',new URL(`http://fixture/account-profiles/${accepted.body.requestId}`));
   assert.equal(result.status,200);
   if(!result.body.pending){assert.equal(result.body.error,undefined);return result.body;}
   await delay(5,undefined,{signal:t.signal});
  }
 };
 assert.deepEqual((await operation({action:'list'})).view,{rankedDefault:true,autoSwitch:false,profiles:[],defaultId:null});
 assert.equal((await operation({action:'autoSwitch',enabled:true})).view?.autoSwitch,true);
 const created=await operation({action:'create',name:'공유 계정'});
 const profile=created.view!.profiles[0];assert.equal(profile.name,'공유 계정');assert.equal(profile.status,'unknown');
 assert.deepEqual((await operation({action:'list'})).view,created.view);
 assert.equal((await operation({action:'priority',id:profile.id,priority:1})).view!.profiles[0].priority,1);
 const checked=await operation({action:'check',id:profile.id});
 assert.equal(checked.view!.profiles[0].status,'ready');
 assert.equal(typeof checked.view!.profiles[0].checkedAt,'string');
 assert.equal(readFileSync(join(root,'probe-directory'),'utf8'),join(root,'runtime','delivery.db.receipts.profiles',profile.id));
});

test('ordinary hub keeps local profile management on the local runner',t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-local-profiles-api-'));
 const store=new Store(':memory:');const sent:HubToRunner[]=[];
 const hub=new Hub(store,{skills:new SkillStore(join(root,'skills')),runner:()=>({
  connected:true,id:'local-test',engines:new Set(['claude']),has:()=>false,handle:m=>{sent.push(m);}
 })});
 t.after(()=>{hub.dispose();store.database.close();rmSync(root,{recursive:true,force:true});});
 assert.equal(hub.connectorRuntimeId,undefined);
 hub.remotes.profilesHello('local',true,true);
 assert.throws(()=>hub.remotes.profileOperation('local',{action:'priority',id:randomUUID(),priority:1}),/러너를 업데이트/);
 assert.equal(sent.length,0);
 const result=workspaceApi(hub,'POST',new URL('http://fixture/account-profiles'),{runner:'local',request:{action:'list'}});
 assert.equal(result.status,202);assert.equal(sent.length,1);
 assert.equal(sent[0].type,'account_profiles');
 if(sent[0].type!=='account_profiles')assert.fail('계정 요청이 로컬 러너에 전달되지 않았습니다');
 assert.equal(sent[0].sessionId,result.body.requestId);assert.deepEqual(sent[0].request,{action:'list'});
 hub.remotes.acceptProfiles({requestId:result.body.requestId,view:{profiles:[],defaultId:null}});
 assert.deepEqual(workspaceApi(hub,'GET',new URL(`http://fixture/account-profiles/${result.body.requestId}`)).body.view,{profiles:[],defaultId:null});
});

import {Access} from '../../hub/src/access.ts';
import {createHttpServer} from '../../hub/src/http.ts';
import {WorkspaceLinks} from '../../hub/src/workspace-links.ts';
import type {Server} from 'node:http';
import {randomUUID} from 'node:crypto';
const listen=(server:Server)=>new Promise<string>(resolve=>server.listen(0,'127.0.0.1',()=>resolve(`http://127.0.0.1:${(server.address() as {port:number}).port}`)));
const stop=(server:Server)=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve());});
for(const primary of [true,false])test(`profile API crosses the HTTP gateway to ${primary?'primary':'linked'} workspace`,async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-http-'));
 const runtime=new SharedRuntime(join(root,'runtime'),'profile@worker',{autoStart:false});runtime.exchange();
 const timer=setInterval(()=>runtime.exchange(),20);
 const authority=runtime.workspace.server();
 const store=new Store(':memory:');
 const hub=new Hub(store,{skills:new SkillStore(join(root,'skills')),runner:()=>({connected:false,id:null,engines:new Set(),has:()=>false,handle(){throw Error('unexpected gateway runner command');}})});
 const links=new WorkspaceLinks(store);let gateway:Server|undefined;
 t.after(async()=>{clearInterval(timer);if(gateway)await stop(gateway);await stop(authority);links.close();hub.dispose();store.database.close();runtime.close();rmSync(root,{recursive:true,force:true});});
 const origin=await listen(authority),peer=runtime.workspace.grant('profile-api-test');
 const link=await links.attach({name:'runner',url:origin,token:peer.token});
 gateway=createHttpServer(hub,new Access(join(root,'access'),4317),join(root,'uploads'),{workspaces:links,...(primary&&{localAuthorityId:link.id})});
 const base=await listen(gateway),path=primary?'/api/account-profiles':`/api/workspaces/${link.id}/account-profiles`;
 const response=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json','x-desk-operation-id':randomUUID()},body:JSON.stringify({runner:'local',request:{action:'list'}})});
 assert.equal(response.status,202);const accepted=await response.json() as {requestId:string};assert.equal(typeof accepted.requestId,'string');
 for(let n=0;n<100;n++){
  const result=await fetch(`${base}${path}/${accepted.requestId}`);assert.equal(result.status,200);
  const report=await result.json() as ProfileReport & {pending?:boolean};
  if(!report.pending){assert.equal(report.error,undefined);assert.deepEqual(report.view,{rankedDefault:true,autoSwitch:false,profiles:[],defaultId:null});return;}
  await delay(20);
 }
 assert.fail('계정 조회가 HTTP 게이트웨이를 통과하지 못했습니다');
});
