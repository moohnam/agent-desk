import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {UsageProbe, usageQuery} from '../../hub/src/runner/usage-probe.ts';
import {checkUsageReading,checkUsageRequest} from '../../shared/runner-usage.ts';
import type {EngineUsage} from '../../shared/api.ts';
const a='11111111-1111-1111-1111-111111111111',b='22222222-2222-2222-2222-222222222222';
const value=(usedPercent:number):EngineUsage=>({engine:'claude',plan:null,fetchedAt:new Date().toISOString(),windows:[{label:'5시간',usedPercent,resetsAt:null,applicability:'all'}]});

test('usage profiles validate and cannot accept another account or legacy CLI reading',()=>{
 assert.equal(usageQuery(new URLSearchParams(`runner=local&engine=claude&profile=${a}`))?.profileId,a);
 for(const query of [`runner=local&engine=codex&profile=${a}`,'runner=local&engine=claude&profile=../other','profile='])assert.throws(()=>usageQuery(new URLSearchParams(query)));
 assert.equal(checkUsageRequest({requestId:randomUUID(),engine:'claude',refresh:false,profileId:a}),true);
 assert.equal(checkUsageReading({status:'ready',value:value(90)},'claude',a),false);
 assert.equal(checkUsageReading({status:'ready',profileId:b,value:value(90)},'claude',a),false);
 assert.equal(checkUsageReading({status:'ready',profileId:a,value:value(90)},'claude',a),true);
});

test('simultaneous accounts, late replies, offline caches and unsupported runners stay isolated',async()=>{
 const probe=new UsageProbe();
 const pa=probe.read('claude',false,()=>true,undefined,a),pb=probe.read('claude',false,()=>true,undefined,b),cli=probe.read('claude',false,()=>true);
 assert.equal(probe.read('claude',false,()=>true,undefined,a),pa);
 const [ra,rb,rc]=probe.requests();
 probe.accept({requestId:rb.requestId,profileId:b,value:value(70)});
 probe.accept({requestId:rc.requestId,value:value(10)});
 probe.accept({requestId:ra.requestId,profileId:a,value:value(40)});
 assert.equal((await pa).value?.windows[0].usedPercent,40);assert.equal((await pb).value?.windows[0].usedPercent,70);assert.equal((await cli).value?.windows[0].usedPercent,10);
 assert.equal(probe.offline('claude',a).value?.windows[0].usedPercent,40);assert.equal(probe.offline('claude',b).value?.windows[0].usedPercent,70);
 const other=randomUUID(),pending=probe.read('claude',false,()=>true,undefined,other);
 probe.accept({requestId:probe.requests()[0].requestId,value:value(1)});
 assert.deepEqual(await pending,{status:'unsupported',message:'러너의 계정별 사용량 조회 지원을 확인하세요.',profileId:other});
 const last=probe.read('claude',true,()=>true,undefined,randomUUID());probe.disconnect();assert.equal((await last).status,'offline');
});

test('sign-out clears only the affected account last reading',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.now()});
 const probe=new UsageProbe();
 const pending=probe.read('claude',false,()=>true,undefined,a);
 probe.accept({requestId:probe.requests()[0].requestId,profileId:a,value:value(40)});
 await pending;t.mock.timers.tick(6001);
 const again=probe.read('claude',true,()=>true,undefined,a);
 probe.accept({requestId:probe.requests()[0].requestId,profileId:a,value:{...value(40),auth:'signed-out',error:'signed out'}});
 assert.equal((await again).value,undefined);
 assert.equal(probe.offline('claude',a).value,undefined);
});

test('runner queries the registered profile environment and keeps CLI and account caches separate',()=>{
 const driver=`
import assert from 'node:assert/strict';
import {mock} from 'node:test';
import * as cp from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
const auth=[],queries=[];let email='first@example.test';
mock.module('node:child_process',{namedExports:{...cp,execFile(file,args,options,callback){
 if(args.join(' ')==='auth status --json'){auth.push(options.env);callback(null,JSON.stringify({loggedIn:true,authMethod:'claude.ai',email}));return {};}
 return cp.execFile(file,args,options,callback);
}}});
mock.module('@anthropic-ai/claude-agent-sdk',{namedExports:{query(input){queries.push(input.options.env);return {
 usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET:async()=>({rate_limits_available:true,subscription_type:'test',rate_limits:{five_hour:{utilization:input.options.env?42:9}}}),close(){}
};}}});
const {AccountProfiles}=await import('./hub/src/runner/account-profiles.ts');
const {Runner}=await import('./hub/src/runner/runner.ts');
const root=mkdtempSync(join(tmpdir(),'desk-profile-usage-'));
try{
 const profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'));
 const first=profiles.create('a'),second=profiles.create('b'),messages=[];
 const runner=new Runner('usage-test',m=>messages.push(m),{profiles,receiptPath:join(root,'receipts.db')});
 const send=(profileId)=>{const requestId=randomUUID();runner.handle({type:'refresh_usage',sessionId:'usage',request:{requestId,engine:'claude',refresh:false,...(profileId&&{profileId})}});return requestId;};
 send(first.id);send(second.id);send();
 for(let n=0;messages.length<3&&n<100;n++)await new Promise(r=>setTimeout(r,10));
 assert.equal(messages.length,3);assert.equal(queries.length,3);assert.equal(auth.length,3);
 for(const id of [first.id,second.id]){
  const dir=profiles.directory(id);const env=queries.find(e=>e?.CLAUDE_CONFIG_DIR===dir);assert.ok(env);
  assert.equal(env.ANTHROPIC_API_KEY,undefined);assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN,undefined);assert.equal(env.ANTHROPIC_BASE_URL,undefined);
  assert.equal(auth.find(e=>e?.CLAUDE_CONFIG_DIR===dir)?.ANTHROPIC_API_KEY,undefined);
  assert.equal(messages.find(m=>m.report.profileId===id).report.value.windows[0].usedPercent,42);
 }
 assert.equal(messages.find(m=>!m.report.profileId).report.value.windows[0].usedPercent,9);
 send(first.id);for(let n=0;messages.length<4&&n<100;n++)await new Promise(r=>setTimeout(r,10));assert.equal(queries.length,3);
 profiles.remove(first.id);send(first.id);for(let n=0;messages.length<5&&n<100;n++)await new Promise(r=>setTimeout(r,10));
 assert.ok(messages[4].report.value.error);assert.equal(messages[4].report.profileId,first.id);assert.equal(queries.length,3);
 const requests=[first.id,second.id,undefined,randomUUID()].map(profileId=>({requestId:randomUUID(),engine:'claude',refresh:false,...(profileId&&{profileId})}));
 runner.exchangeUsage([],requests);
 for(let n=0;runner.usageReports().length<3&&n<100;n++)await new Promise(r=>setTimeout(r,10));
 const batch=runner.usageReports();assert.equal(batch.length,3);
 runner.exchangeUsage(batch,[]);
 for(let n=0;runner.usageReports().length<1&&n<100;n++)await new Promise(r=>setTimeout(r,10));
 assert.equal(runner.usageReports().length,1,'more than three accounts are drained in compatible batches');
 runner.exchangeUsage(runner.usageReports(),[]);assert.equal(runner.usageReports().length,0);
 await profiles.check(second.id);
 const before=queries.length;
 email='second@example.test';
 runner.handle({type:'account_profiles',sessionId:'changed-account',request:{action:'check',id:second.id}});
 for(let n=0;!messages.some(m=>m.type==='account_profiles')&&n<100;n++)await new Promise(r=>setTimeout(r,10));
 assert.equal(messages.find(m=>m.type==='account_profiles').report.view.profiles.find(p=>p.id===second.id).account.email,email);
 send(second.id);
 for(let n=0;queries.length===before&&n<100;n++)await new Promise(r=>setTimeout(r,10));
 assert.equal(queries.length,before+1,'login confirmation invalidates the runner account usage cache');


}finally{rmSync(root,{recursive:true,force:true});}
`;
 const result=spawnSync(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',driver],{cwd:new URL('../../',import.meta.url),env:{...process.env,ANTHROPIC_API_KEY:'test-key',CLAUDE_CODE_OAUTH_TOKEN:'test-token',ANTHROPIC_BASE_URL:'https://example.invalid'},encoding:'utf8',timeout:20000});
 assert.equal(result.status,0,result.stderr||String(result.error));
});


test('identity changes discard cached readings and supersede pending usage',async()=>{
 const probe=new UsageProbe();
 const view=(email:string)=>({profiles:[{id:a,name:'account',status:'ready' as const,account:{email,org:null,plan:null}}],defaultId:a});
 probe.observeProfiles(view('first@example.test'));
 const initial=probe.read('claude',false,()=>true,undefined,a);
 probe.accept({requestId:probe.requests()[0].requestId,profileId:a,value:value(40)});await initial;
 probe.observeProfiles(view('first@example.test'));
 assert.equal((await probe.read('claude',true,()=>true,undefined,a)).value?.windows[0].usedPercent,40);
 assert.equal(probe.requests().length,0,'unchanged identities retain the refresh throttle');
 probe.observeProfiles(view('second@example.test'));
 const refresh=probe.read('claude',true,()=>true,undefined,a);
 assert.equal(probe.requests().length,1,'refresh must bypass even a recent cached reading');
 assert.equal(probe.offline('claude',a).value,undefined,'old identity is not retained as an offline fallback');
 const old=probe.requests()[0];
 probe.observeProfiles(view('third@example.test'));
 const newer=probe.read('claude',true,()=>true,undefined,a);
 const next=probe.requests()[0];assert.notEqual(next.requestId,old.requestId);
 assert.equal((await refresh).value,undefined);
 probe.accept({requestId:old.requestId,profileId:a,value:value(40)});
 assert.equal(probe.requests()[0].requestId,next.requestId);
 probe.accept({requestId:next.requestId,profileId:a,value:value(70)});
 assert.equal((await newer).value?.windows[0].usedPercent,70);
});


test('runner refresh starts a new identity probe while an old one is pending',()=>{
 const driver=`
import assert from 'node:assert/strict';
import {mock} from 'node:test';
import * as cp from 'node:child_process';
const reads=[];
mock.module('node:child_process',{namedExports:{...cp,execFile(file,args,options,callback){
 if(args.join(' ')==='auth status --json'){callback(null,JSON.stringify({loggedIn:true}));return {};}
 return cp.execFile(file,args,options,callback);
}}});
mock.module('@anthropic-ai/claude-agent-sdk',{namedExports:{query(){return {
 usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET:()=>new Promise(resolve=>reads.push(resolve)),close(){}
};}}});
const {readEngineUsage,invalidateEngineUsage}=await import('./hub/src/usage.ts');
const first=readEngineUsage('claude',false);
for(let n=0;reads.length<1&&n<100;n++)await new Promise(r=>setTimeout(r,10));
invalidateEngineUsage('claude');
const second=readEngineUsage('claude',true);
assert.notEqual(first,second,'refresh cannot reuse the previous identity pending request');
for(let n=0;reads.length<2&&n<100;n++)await new Promise(r=>setTimeout(r,10));
assert.equal(reads.length,2);
const result=n=>({rate_limits_available:true,rate_limits:{five_hour:{utilization:n}}});
reads[1](result(70));assert.equal((await second).windows[0].usedPercent,70);
reads[0](result(40));await first;
assert.equal((await readEngineUsage('claude')).windows[0].usedPercent,70,'late old reading cannot replace the new cache');
`;
 const result=spawnSync(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',driver],{cwd:new URL('../../',import.meta.url),encoding:'utf8',timeout:20000});
 assert.equal(result.status,0,result.stderr||String(result.error));
});
