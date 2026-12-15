import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {resolve} from 'node:path';

test('Claude warns on unclassified limits and safely retries personal quota interruptions once',()=>{
  const driver=`
import assert from 'node:assert/strict';
import {mock} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const messages=[],usageLimits=[],delivered=[];let publish;
mock.module('@anthropic-ai/claude-agent-sdk',{namedExports:{query(input){
  let finish;
  void(async()=>{for await(const message of input.prompt)delivered.push([input.options.resume,message.message.content])})();
  return {
    supportedModels:async()=>[],applyFlagSettings:async()=>{},
    interrupt:async()=>{},close(){finish?.({done:true});},
    [Symbol.asyncIterator](){return {next:()=>new Promise(resolve=>{
      finish=resolve;if(input.options.canUseTool)publish=value=>resolve({value,done:false});
    })};},
  };
}}});
const {startClaude}=await import(${JSON.stringify(new URL('../../hub/src/runner/claude.ts',import.meta.url).href)});
const engine=startClaude({sessionId:'fixture',cwd:'/private/tmp',prompt:'first',permissionMode:'default',
  onUsageLimit:(...args)=>usageLimits.push(args),emit:message=>messages.push(message)});
const send=async message=>{publish(message);await tick();};
const limit=async info=>send({type:'rate_limit_event',rate_limit_info:info});
const warnings=()=>messages.filter(m=>m.type==='event'&&m.event.kind==='status'&&m.event.state==='warning');
const reset=Math.floor(Date.now()/1000)+600;
await tick();
await limit({status:'rejected',isUsingOverage:false,overageInUse:false,overageEnabled:false,resetsAt:reset,utilization:1.2,authorization:'secret-token',message:'usage limit reached'});
assert.equal(warnings().length,1,'unclassified rejection must explain why no account switch occurred');
assert.deepEqual(warnings()[0].event.detail,{
  message:'Claude 요청이 제한되었지만 개인 사용 한도인지 확인할 수 없습니다. 계정은 자동 변경하지 않았습니다.',
  reason:'claude_quota_unclassified',status:'rejected',resetsAt:reset,utilization:1.2,
});
assert.deepEqual(usageLimits,[]);
await limit({status:'rejected'});
engine.send('steer',[],true);await tick();
await limit({status:'rejected'});
await send({type:'result',subtype:'success',is_error:false,num_turns:0});
await limit({status:'rejected'});
assert.equal(warnings().length,1,'steering and background notices do not begin a new turn');
await send({type:'result',subtype:'success',is_error:false,num_turns:1});
engine.send('second');await tick();
await limit({status:'rejected',overageEnabled:true});
assert.equal(warnings().length,2,'the next completed-turn boundary allows a new warning');
assert.deepEqual(warnings()[1].event.detail,{
  message:'Claude 요청이 제한되었지만 개인 사용 한도인지 확인할 수 없습니다. 계정은 자동 변경하지 않았습니다.',
  reason:'claude_quota_unclassified',status:'rejected',
});
await send({type:'result',subtype:'error_during_execution',is_error:true,num_turns:1,errors:['You have hit your usage limit. Try another account.']});
for(const info of [
  {status:'allowed'},{status:'allowed_warning'},
  {status:'rejected',limitScope:'group_pool'},{status:'rejected',limitScope:'service'},
  {status:'rejected',errorCode:'credits_required'},
  ...['overage','seven_day_overage_included'].map(rateLimitType=>({status:'rejected',rateLimitType})),
  ...['allowed','allowed_warning','rejected'].map(overageStatus=>({status:'rejected',overageStatus})),
  {status:'rejected',isUsingOverage:true},{status:'rejected',overageInUse:true},
  {status:'rejected',overageDisabledReason:'out_of_credits'},
])await limit(info);
await send({type:'assistant',parent_tool_use_id:null,message:{content:[{type:'text',text:'Usage limit reached. API rate limit, group pool and account quota are mixed.'}]}});
assert.equal(warnings().length,2);
assert.deepEqual(usageLimits,[],'unstructured SDK text must not trigger account exhaustion');
await limit({status:'rejected',rateLimitType:'five_hour',resetsAt:reset});
assert.deepEqual(usageLimits,[[reset*1000,false]],'known personal quota retains its callback');
assert.equal(warnings().length,2);
engine.close();
await tick();
const {Runner}=await import(${JSON.stringify(new URL('../../hub/src/runner/runner.ts',import.meta.url).href)});
const {AccountProfiles}=await import(${JSON.stringify(new URL('../../hub/src/runner/account-profiles.ts',import.meta.url).href)});
const root=mkdtempSync(join(tmpdir(),'claude-quota-warning-'));
let runner;
try{
  const profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
  const a=profiles.create('A'),b=profiles.create('B');
  await profiles.check(a.id);await profiles.check(b.id);
  profiles.setPriority(a.id,1);profiles.setAutoSwitch(true);
  const output=[];
  runner=new Runner('fixture',message=>output.push(message),{profiles,start:startClaude,receiptPath:join(root,'receipts.db')});
  runner.handle({type:'start',sessionId:'runner-fixture',engine:'claude',cwd:root,prompt:'first',permissionMode:'default'});
  await tick();
  const before=profiles.view();
  await limit({status:'rejected',resetsAt:reset});
  await send({type:'result',subtype:'error_during_execution',is_error:true,num_turns:1});
  await tick();
  assert.equal(output.filter(m=>m.type==='event'&&m.event.kind==='status'&&m.event.state==='warning').length,1);
  assert.equal(profiles.selected('runner-fixture'),a.id);
  assert.deepEqual(profiles.view(),before,'unclassified rejection does not mark any profile exhausted');
  assert.equal(profiles.available(a.id),true);
  assert.equal(profiles.available(b.id),true);
  assert.equal(output.some(m=>m.type==='closed'),false,'no account-switch shutdown occurs');
  await runner.shutdown();runner=undefined;
  const reject=async(progress=false,mode='')=>{
    await send({type:'system',subtype:'init',session_id:'history',model:'opus'});
    if(progress)await send({type:'assistant',parent_tool_use_id:null,message:{content:[{type:'tool_use',id:'call',name:'Read',input:{}}]}});
    const quota=()=>limit({status:'rejected',rateLimitType:'five_hour',resetsAt:reset});
    if(!mode.startsWith('late'))await quota();
    if(mode==='controls'){
      runner.handle({type:'set_mode',sessionId:mode,permissionMode:'default'});
      runner.handle({type:'set_model',sessionId:mode,model:'opus'});
    }
    if(mode==='duplicate')runner.handle({type:'send',sessionId:mode,text:'first',requestInputId:mode});
    const content=mode==='mixed'?[{type:'tool_use',id:'call',name:'Read',input:{}}]:[{type:'text',text:'limited'}];
    await send({type:'assistant',error:'rate_limit',parent_tool_use_id:null,message:{content}});
    await send({type:'result',subtype:'success',is_error:true,num_turns:progress?2:1});
    if(mode==='lateCancel')runner.handle({type:'interrupt',sessionId:mode});
    if(mode.startsWith('late'))await quota();
    await tick();await tick();
  };
  for(const mode of ['retry','continue','queued','interrupt','disabled','followup','late','lateCancel','controls','duplicate','mixed']){
    const store=new AccountProfiles(join(root,mode),join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
    for(const name of ['A','B','C'])await store.check(store.create(name).id);
    store.setAutoSwitch(mode!=='disabled');
    runner=new Runner(mode,message=>output.push(message),{profiles:store,start:startClaude,receiptPath:join(root,mode+'.db')});
    delivered.length=0;
    const sessionId=mode;
    runner.handle({type:'start',sessionId,requestInputId:mode==='duplicate'?mode:undefined,engine:'claude',cwd:root,prompt:'first',permissionMode:'default'});
    await tick();await tick();
    if(mode==='followup'){
      await send({type:'result',subtype:'success',is_error:false,num_turns:1});
      runner.handle({type:'send',sessionId,text:'new request'});await tick();
    }
    if(mode==='queued'||mode==='interrupt'){
      await limit({status:'rejected',rateLimitType:'five_hour',resetsAt:reset});
      runner.handle({type:'send',sessionId,text:'replacement'});
      if(mode==='interrupt')runner.handle({type:'interrupt',sessionId});
    }
    await reject(mode==='continue',mode);
    const expected=mode==='continue'||mode==='mixed'?'이어서 진행해주세요.':mode==='queued'?'replacement':mode==='followup'?'new request':'first';
    if(mode==='disabled'||mode==='interrupt'||mode==='lateCancel')assert.equal(delivered.length,1,mode);
    else {
      assert.equal(delivered.length,mode==='followup'?3:2,mode);
      assert.deepEqual(delivered.at(-1),['history',expected],mode);
      if(mode==='retry'||mode==='continue'){
        await reject();
        assert.equal(delivered.length,2,'do not repeat an automatic retry');
      }
    }
    await runner.shutdown();runner=undefined;
  }
}finally{
  await runner?.shutdown();
  rmSync(root,{recursive:true,force:true});
}
`;
  const result=spawnSync(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',driver],{
    cwd:resolve(import.meta.dirname,'../..'),encoding:'utf8',timeout:6000,
  });
  assert.equal(result.status,0,result.stderr||String(result.error));
});
