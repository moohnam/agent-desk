import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,readlinkSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AccountProfiles, profileEnvironment} from '../../hub/src/runner/account-profiles.ts';
import {validProfileAction,withoutIdentity} from '../../shared/account-profiles.ts';

test('profile authentication is isolated while project history is shared; selection persists', async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profiles-test-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
 const a=profiles.create('개인'),b=profiles.create('업무');
 await profiles.check(a.id);await profiles.check(b.id);
 assert.notEqual(profiles.directory(a.id),profiles.directory(b.id));
 assert.equal(readlinkSync(join(profiles.directory(a.id),'projects')),join(root,'original','projects'));
 assert.equal(readlinkSync(join(profiles.directory(b.id),'projects')),join(root,'original','projects'));
 profiles.setPriority(a.id,1);profiles.bind('session',b.id);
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
 // The runner's own user sees who is signed in; peers get the view without it.
 assert.equal(profiles.view().profiles[0].account?.email,'private@example.com');assert(!JSON.stringify(profiles.view()).includes('secret'));
 assert(!JSON.stringify(withoutIdentity(profiles.view())).includes('private@example.com'));
 response={...response,loggedIn:false};await profiles.check(a.id);assert.equal(profiles.view().profiles[0].status,'login_required');
});

import {Runner} from '../../hub/src/runner/runner.ts';
import type {RunnerToHub} from '../../shared/protocol.ts';
import type {StartOptions} from '../../hub/src/runner/engine.ts';
const tick=()=>new Promise(r=>setTimeout(r,5));
test('busy or background sessions cannot switch; idle switch waits for close and resumes with selected config',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-switch-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
 const a=profiles.create('A'),b=profiles.create('B');profiles.setPriority(a.id,1);
 await profiles.check(a.id);await profiles.check(b.id);
 const starts:StartOptions[]=[],out:RunnerToHub[]=[];let closeCalls=0;
 const runner=new Runner('test',m=>{if(m.type==='closed'&&closeCalls===1)assert.equal(profiles.selected('session'),b.id,'selection commits before close notification can trigger another start');out.push(m);},{profiles,start:o=>{starts.push(o);return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){closeCalls++;}};}});
 t.after(()=>runner.shutdown());
 const start={type:'start' as const,sessionId:'session',engine:'claude' as const,cwd:root,prompt:'first',permissionMode:'default' as const};
 runner.handle(start);assert.equal(starts[0].claudeConfigDir,profiles.directory(a.id));
 profiles.setPriority(b.id,1);assert.equal(profiles.selected('session'),a.id);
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

import {claudeQuotaReset} from '../../hub/src/runner/claude-quota.ts';

test('only rejected personal Claude usage windows trigger a switch',()=>{
 const quota={status:'rejected',rateLimitType:'five_hour',resetsAt:200} as const;
 const now=100000;
 assert.equal(claudeQuotaReset(quota,now),200000);
 for(const status of ['allowed','allowed_warning'] as const)assert.equal(claudeQuotaReset({...quota,status},now),undefined);
 assert.equal(claudeQuotaReset({...quota,limitScope:'group_pool'},now),undefined);
 assert.equal(claudeQuotaReset({...quota,overageStatus:'allowed_warning'},now),undefined);
 assert.equal(claudeQuotaReset({...quota,rateLimitType:'overage'},now),undefined);
 assert.equal(claudeQuotaReset({...quota,errorCode:'credits_required'},now),undefined);
});

test('opt-in auto switch waits for idle and close, skips exhausted profiles and never repeats the prompt',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-quota-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const profiles=new AccountProfiles(root,join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
 const [a,b,c]=['A','B','C'].map(name=>profiles.create(name));
 for(const p of [a,b,c])await profiles.check(p.id);
 profiles.setPriority(a.id,1);
 const starts:StartOptions[]=[], replies:RunnerToHub[]=[];let closes=0;
 const runner=new Runner('test',m=>replies.push(m),{profiles,start:o=>{starts.push(o);return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){closes++;}};}});
 t.after(()=>runner.shutdown());
 const start={type:'start' as const,sessionId:'s',engine:'claude' as const,cwd:root,prompt:'first',permissionMode:'default' as const};
 runner.handle(start);
 const opts=starts[0],reset=Date.now()+60000;
 opts.onUsageLimit!(reset);await tick();assert.equal(closes,0);
 runner.handle({type:'account_profiles',sessionId:'pref',request:{action:'autoSwitch',enabled:true}});
 profiles.markExhausted(b.id,reset);
 opts.emit({type:'background',sessionId:'s',tasks:[{id:'bg',type:'command',description:'running'}]});
 opts.onUsageLimit!(reset);await tick();assert.equal(closes,0);
 opts.emit({type:'background',sessionId:'s',tasks:[]});await tick();
 assert.equal(closes,1);assert.equal(profiles.selected('s'),a.id);
 opts.emit({type:'closed',sessionId:'s'});await tick();assert.equal(profiles.selected('s'),c.id);
 const saved=new AccountProfiles(root,join(root,'original'));
 assert.equal(saved.autoSwitch,true);assert.equal(saved.nextProfile(c.id),undefined);
 assert.equal(starts.length,1);
 runner.handle({type:'account_profiles',sessionId:'manual',request:{action:'select',session:'s',id:b.id}});
 await tick();
 assert(replies.some(m=>m.type==='account_profiles'&&m.sessionId==='manual'&&m.report.view?.selectedId===b.id));
 assert.equal(closes,1);
 runner.handle({...start,resume:'original-conversation',prompt:'next'});
 assert.equal(starts[1].claudeConfigDir,profiles.directory(b.id));
 assert.equal(starts[1].resume,'original-conversation');
});

test('inputs arriving during login and process shutdown resume once with the same history and request receipt',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-handoff-')); t.after(()=>rmSync(root,{recursive:true,force:true}));
 let probe:Promise<void>|undefined;
 const profiles=new AccountProfiles(root,join(root,'original'),async()=>{
   await probe; return {loggedIn:true,authMethod:'claude.ai'};
 });
 const [a,b,c]=['A','B','C'].map(name=>profiles.create(name));
 for(const profile of [a,b,c]) await profiles.check(profile.id);
 profiles.setPriority(a.id,1); profiles.setAutoSwitch(true);
 const starts:StartOptions[]=[], followups:string[]=[], events:RunnerToHub[]=[];
 let closes=0;
 const runner=new Runner('test',m=>events.push(m),{profiles,receiptPath:join(root,'receipts.db'),start:options=>{
   starts.push(options);
   return {send(text){followups.push(text);},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){closes++;}};
 }});
 t.after(()=>runner.shutdown());
 const sessionId='s';
 runner.handle({type:'start',sessionId,engine:'claude',cwd:root,prompt:'original',permissionMode:'default',fork:true,resume:'parent'});
 const old=starts[0], until=Date.now()+60000;
 old.emit({type:'engine_session',sessionId,engineSessionId:'forked-history'});
 old.emit({type:'busy',sessionId,busy:true});
 const checking=Promise.withResolvers<void>(); probe=checking.promise;
 old.onUsageLimit!(until);
 runner.handle({type:'set_mode',sessionId,permissionMode:'auto'});
 const input={type:'send' as const,sessionId,text:'first follow-up',requestInputId:'follow-up',skills:['skill'],steer:true};
 runner.handle(input);
 assert.deepEqual(followups,[],'an immediate input after rejection waits even while the previous turn is busy');
 old.emit({type:'busy',sessionId,busy:false});
 assert.equal(runner.snapshot()[0].busy,true);
 assert.equal(closes,0);
 runner.handle(input);
 // Another session can exhaust candidate B during the asynchronous auth check.
 profiles.markExhausted(b.id,until);
 checking.resolve(); await tick();
 assert.equal(closes,1); assert.equal(profiles.selected(sessionId),a.id);
 runner.handle(input);
 runner.handle({type:'send',sessionId,text:'second follow-up'});
 assert.equal(starts.length,1); assert.deepEqual(followups,[]);
 old.emit({type:'closed',sessionId}); await tick();
 assert.equal(profiles.selected(sessionId),c.id);
 assert.equal(starts.length,2);
 assert.equal(starts[1].claudeConfigDir,profiles.directory(c.id));
 assert.equal(starts[1].resume,'forked-history');
 assert.equal(starts[1].fork,false);
 assert.equal(starts[1].prompt,input.text); assert.deepEqual(starts[1].skills,input.skills);
 assert.equal(starts[1].permissionMode,'auto');
 assert.equal(starts[1].requestInputId,input.requestInputId);
 assert.deepEqual(followups,['second follow-up']);
 starts[1].onRequestStarted!(input.requestInputId);
 runner.handle({type:'request_probe',sessionId,requestInputId:input.requestInputId});
 const last=events.at(-1);
 assert(last?.type==='event'&&last.event.kind==='status'&&last.event.detail?.phase==='started');
});

test('a recovered quota or disabled preference during the login probe preserves the original session',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-recovered-')); t.after(()=>rmSync(root,{recursive:true,force:true}));
 const clock=Date.now();
 t.mock.timers.enable({apis:['Date'],now:clock});
 let probe:Promise<void>|undefined;
 const profiles=new AccountProfiles(root,join(root,'original'),async()=>{await probe;return {loggedIn:true,authMethod:'claude.ai'};});
 const a=profiles.create('A'), b=profiles.create('B'); await profiles.check(a.id);await profiles.check(b.id);
 profiles.setPriority(a.id,1); profiles.setAutoSwitch(true);
 let opts:StartOptions|undefined, closes=0;
 const runner=new Runner('test',()=>{},{profiles,start:o=>{opts=o; return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){closes++;}};}});
 t.after(()=>runner.shutdown());
 const sessionId='s';
 runner.handle({type:'start',sessionId,engine:'claude',cwd:root,prompt:'first',permissionMode:'default'});
 opts!.emit({type:'background',sessionId,tasks:[{id:'b',type:'command',description:'running'}]});
 opts!.onUsageLimit!(clock+100);
 t.mock.timers.tick(101);
 opts!.emit({type:'background',sessionId,tasks:[]}); await tick();
 assert.equal(closes,0);
 const gate=Promise.withResolvers<void>(); probe=gate.promise;
 opts!.onUsageLimit!(Date.now()+100);
 profiles.setAutoSwitch(false); gate.resolve(); await tick();
 assert.equal(closes,0); assert.equal(profiles.selected(sessionId),a.id);
});

test('a missing close acknowledgement warns, and closing the session cancels the pending switch and input',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-stalled-')); t.after(()=>rmSync(root,{recursive:true,force:true}));
 t.mock.timers.enable({apis:['setTimeout']});
 const profiles=new AccountProfiles(root,join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
 const a=profiles.create('A'), b=profiles.create('B'); await profiles.check(a.id);await profiles.check(b.id);
 profiles.setPriority(a.id,1); profiles.setAutoSwitch(true);
 const starts:StartOptions[]=[], events:RunnerToHub[]=[];
 const runner=new Runner('test',m=>events.push(m),{profiles,start:o=>{starts.push(o);return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){}};}});
 t.after(()=>runner.shutdown());
 const sessionId='s';
 runner.handle({type:'start',sessionId,engine:'claude',cwd:root,prompt:'first',permissionMode:'default'});
 starts[0].onUsageLimit!(Date.now()+60000);
 await new Promise<void>(r=>setImmediate(r));
 runner.handle({type:'send',sessionId,text:'queued until closed'});
 t.mock.timers.tick(15001);
 assert(events.some(m=>m.type==='event'&&m.event.kind==='status'&&m.event.state==='warning'&&String(m.event.detail?.message).includes('종료를 기다리고')));
 assert.equal(profiles.selected(sessionId),a.id);
 runner.handle({type:'close',sessionId});
 starts[0].emit({type:'closed',sessionId});
 await new Promise<void>(r=>setImmediate(r));
 assert.equal(profiles.selected(sessionId),a.id); assert.equal(starts.length,1); assert.deepEqual(runner.snapshot(),[]);
});

for (const manualFirst of [false,true]) test('quota follow-up survives manual selection '+(manualFirst?'before':'after')+' the rejection',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profile-contended-')); t.after(()=>rmSync(root,{recursive:true,force:true}));
 let gate:Promise<void>|undefined;
 const profiles=new AccountProfiles(root,join(root,'original'),async()=>{await gate;return {loggedIn:true,authMethod:'claude.ai'};});
 const [a,b,c]=['A','B','C'].map(name=>profiles.create(name));
 for(const profile of [a,b,c]) await profiles.check(profile.id);
 profiles.setPriority(a.id,1); profiles.setAutoSwitch(true);
 const starts:StartOptions[]=[], sends:string[]=[], out:RunnerToHub[]=[];
 const runner=new Runner('test',m=>out.push(m),{profiles,start:o=>{
   starts.push(o);
   return {send(text){sends.push(text);},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},
     close(){o.emit({type:'closed',sessionId:o.sessionId});}};
 }});
 t.after(()=>runner.shutdown());
 const sessionId='s';
 runner.handle({type:'start',sessionId,engine:'claude',cwd:root,prompt:'original',permissionMode:'default'});
 starts[0].emit({type:'engine_session',sessionId,engineSessionId:'history'});
 const probe=Promise.withResolvers<void>(); gate=probe.promise;
 const manual=()=>runner.handle({type:'account_profiles',sessionId:'manual',request:{action:'select',session:sessionId,id:c.id}});
 if(manualFirst) manual();
 starts[0].emit({type:'busy',sessionId,busy:true});
 starts[0].onUsageLimit!(Date.now()+60000);
 runner.handle({type:'send',sessionId,text:'steer',steer:true});
 if(!manualFirst) manual();
 starts[0].emit({type:'busy',sessionId,busy:false});
 probe.resolve(); await tick();
 assert.deepEqual(sends,[]);
 assert.deepEqual(starts.map(o=>o.prompt),['original','steer']);
 assert.equal(starts[1].resume,'history');
 assert.equal(starts[1].claudeConfigDir,profiles.directory(b.id));
 assert(out.some(m=>m.type==='account_profiles'&&m.sessionId==='manual'&&m.report.error));
});

test('a profile signed in as another account stays flagged until the user checks it',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-profiles-identity-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 let email='work@example.com';let cli:Record<string,unknown>={loggedIn:true,authMethod:'claude.ai',email:'cli@example.com',orgName:'Org',subscriptionType:'team'};
 const profiles=new AccountProfiles(root,join(root,'original'),async env=>env.CLAUDE_CONFIG_DIR?.startsWith(root)?{loggedIn:true,authMethod:'claude.ai',email,orgName:'Work',subscriptionType:'team'}:cli);
 const a=profiles.create('업무');
 await profiles.identify();
 assert.deepEqual(profiles.view().profiles[0].account,{email:'work@example.com',org:'Work',plan:'team'});
 assert.deepEqual(profiles.view().cliAccount,{email:'cli@example.com',org:'Org',plan:'team'});
 email='personal@example.com';await profiles.identify();
 assert.equal(profiles.view().profiles[0].previousEmail,'work@example.com');
 email='other@example.com';await profiles.identify();
 assert.equal(profiles.view().profiles[0].previousEmail,'work@example.com','the first unexpected change is the one reported');
 email='work@example.com';await profiles.identify();
 assert.equal(profiles.view().profiles[0].previousEmail,undefined,'returning to the earlier account clears the notice');
 email='personal@example.com';await profiles.identify();await profiles.check(a.id,true);
 assert.equal(profiles.view().profiles[0].previousEmail,undefined);
 cli={loggedIn:false};await profiles.identify();assert.equal(profiles.view().cliAccount,undefined);
 assert.equal(validProfileAction({action:'list',identify:true}),true);assert.equal(validProfileAction({action:'list',identify:'yes'}),false);
});
