import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {resolve} from 'node:path';

test('Claude warns once per turn for unclassified rejection without changing quota decisions',()=>{
  const driver=`
import assert from 'node:assert/strict';
import {mock} from 'node:test';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const messages=[],usageLimits=[];let publish;
mock.module('@anthropic-ai/claude-agent-sdk',{namedExports:{query(input){
  let finish;
  void(async()=>{for await(const message of input.prompt){}})();
  return {
    supportedModels:async()=>[],applyFlagSettings:async()=>{},
    close(){finish?.({done:true});},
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
await limit({status:'rejected',resetsAt:reset,utilization:1.2,authorization:'secret-token',message:'usage limit reached'});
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
await limit({status:'rejected'});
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
`;
  const result=spawnSync(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',driver],{
    cwd:resolve(import.meta.dirname,'../..'),encoding:'utf8',timeout:6000,
  });
  assert.equal(result.status,0,result.stderr||String(result.error));
});
