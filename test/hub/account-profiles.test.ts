import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,readlinkSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AccountProfiles, profileEnvironment} from '../../hub/src/runner/account-profiles.ts';

test('profile authentication is isolated while project history is shared; selection persists', async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profiles-test-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'));
 const a=profiles.create('개인'),b=profiles.create('업무');
 assert.notEqual(profiles.directory(a.id),profiles.directory(b.id));
 assert.equal(readlinkSync(join(profiles.directory(a.id),'projects')),join(root,'original','projects'));
 assert.equal(readlinkSync(join(profiles.directory(b.id),'projects')),join(root,'original','projects'));
 profiles.setDefault(a.id);profiles.bind('session',b.id);
 const restored=new AccountProfiles(join(root,'profiles'),join(root,'original'));
 assert.equal(restored.selected('session'),b.id);assert.equal(restored.selected('new-session'),a.id);
 assert.throws(()=>restored.remove(b.id),/사용/);
 assert.throws(()=>restored.directory('../outside'));
 const env=profileEnvironment('/profile',{PATH:'/bin',ANTHROPIC_API_KEY:'secret',CLAUDE_CODE_OAUTH_TOKEN:'secret',ANTHROPIC_BASE_URL:'https://gateway',CLAUDE_CODE_USE_BEDROCK:'1'});
 assert.equal(env.CLAUDE_CONFIG_DIR,'/profile');assert.equal(env.ANTHROPIC_API_KEY,undefined);assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN,undefined);assert.equal(env.ANTHROPIC_BASE_URL,undefined);assert.equal(env.CLAUDE_CODE_USE_BEDROCK,undefined);
});

test('status checks expose no credentials and distinguish failed probes from logout',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profiles-status-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 let response={loggedIn:true,authMethod:'claude.ai',email:'private@example.com',token:'secret'};
 const profiles=new AccountProfiles(root,join(root,'original'),async()=>response);
 const a=profiles.create('계정');await profiles.check(a.id);
 assert.equal(profiles.view().profiles[0].status,'ready');
 assert(!JSON.stringify(profiles.view()).includes('private@example.com'));assert(!JSON.stringify(profiles.view()).includes('secret'));
 response={...response,loggedIn:false};await profiles.check(a.id);assert.equal(profiles.view().profiles[0].status,'login_required');
});

import {Runner} from '../../hub/src/runner/runner.ts';
import type {RunnerToHub} from '../../shared/protocol.ts';
import type {StartOptions} from '../../hub/src/runner/engine.ts';
const tick=()=>new Promise(r=>setTimeout(r,5));
test('busy or background sessions cannot switch; idle switch waits for close and resumes with selected config',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-switch-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
 const a=profiles.create('A'),b=profiles.create('B');profiles.setDefault(a.id);
 const starts:StartOptions[]=[],out:RunnerToHub[]=[];let closeCalls=0;
 const runner=new Runner('test',m=>{if(m.type==='closed'&&closeCalls===1)assert.equal(profiles.selected('session'),b.id,'selection commits before close notification can trigger another start');out.push(m);},{profiles,start:o=>{starts.push(o);return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){closeCalls++;}};}});
 t.after(()=>runner.shutdown());
 const start={type:'start' as const,sessionId:'session',engine:'claude' as const,cwd:root,prompt:'first',permissionMode:'default' as const};
 runner.handle(start);assert.equal(starts[0].claudeConfigDir,profiles.directory(a.id));
 profiles.setDefault(b.id);assert.equal(profiles.selected('session'),a.id);
 starts[0].emit({type:'busy',sessionId:'session',busy:true});
 runner.handle({type:'account_profiles',sessionId:'busy-request',request:{action:'select',session:'session',id:b.id}});await tick();
 assert.equal(closeCalls,0);assert(out.some(m=>m.type==='account_profiles'&&m.report.error?.includes('끝난')));
 starts[0].emit({type:'busy',sessionId:'session',busy:false});
 starts[0].emit({type:'background',sessionId:'session',tasks:[{id:'bg',type:'command',description:'running'}]});
 runner.handle({type:'account_profiles',sessionId:'background-request',request:{action:'select',session:'session',id:b.id}});await tick();assert.equal(closeCalls,0);
 starts[0].emit({type:'background',sessionId:'session',tasks:[]});
 runner.handle({type:'account_profiles',sessionId:'idle-request',request:{action:'select',session:'session',id:b.id}});await tick();
 assert.equal(closeCalls,1);assert.equal(profiles.selected('session'),a.id);
 assert(!out.some(m=>m.type==='account_profiles'&&m.sessionId==='idle-request'));
 starts[0].emit({type:'closed',sessionId:'session'});await tick();assert.equal(profiles.selected('session'),b.id);
 runner.handle({...start,resume:'engine-history',prompt:'next'});
 assert.equal(starts[1].claudeConfigDir,profiles.directory(b.id));assert.equal(starts[1].resume,'engine-history');
});

test('expired remote account changes are rejected rather than applied after reconnect',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-expiry-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const profiles=new AccountProfiles(root,join(root,'original'));const out:RunnerToHub[]=[];
 const runner=new Runner('test',m=>out.push(m),{profiles});t.after(()=>runner.shutdown());
 runner.handle({type:'account_profiles',sessionId:'expired',expiresAt:Date.now()-100,request:{action:'create',name:'late'}});
 assert.equal(profiles.view().profiles.length,0);assert(out.some(m=>m.type==='account_profiles'&&m.report.error?.includes('만료')));
});
