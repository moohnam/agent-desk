import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {resolve} from 'node:path';

test('Claude approval uses matching tool hook cwd and refuses stale or broader contexts',()=>{
 const driver=`
import assert from 'node:assert/strict';
import {mock} from 'node:test';
import {realpathSync} from 'node:fs';
const cwd=realpathSync(process.cwd());
let options,finish;const messages=[];
mock.module('@anthropic-ai/claude-agent-sdk',{namedExports:{query(input){if(input.options.canUseTool)options=input.options;return {
 supportedModels:async()=>[],applyFlagSettings:async()=>{},close(){finish?.({done:true})},
 [Symbol.asyncIterator](){return {next:()=>new Promise(resolve=>{finish=resolve})}}
}}}});
const {startClaude}=await import(${JSON.stringify(new URL('../../hub/src/runner/claude.ts',import.meta.url).href)});
const engine=startClaude({sessionId:'desk',cwd,prompt:'mock only',permissionMode:'default',emit:m=>messages.push(m)});
const hook=options.hooks.PreToolUse[0].hooks[0];
for(const [id,patch,expected] of [['normal',{},true],['agent',{agentID:'other'},false],['blocked',{blockedPath:'/secret'},false],['persistent',{suppressAlwaysAllowRule:true},false],['forced',{matchedAskRule:{source:'user',toolName:'Bash'}},false],['explicit',{defaultToNo:true},false]]){
 const input={command:'git status'};
 await hook({hook_event_name:'PreToolUse',tool_use_id:id,tool_name:'Bash',tool_input:input,cwd,session_id:'native'});
 const answer=options.canUseTool('Bash',input,{signal:new AbortController().signal,toolUseID:id,...patch});
 const request=messages.filter(m=>m.type==='approval_request').at(-1);
 assert.equal(request.permission.supported,expected,id);
 engine.resolveApproval(request.approvalId,false);assert.equal((await answer).behavior,'deny');
}
engine.close();
`;
 const result=spawnSync(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',driver],{cwd:resolve(import.meta.dirname,'../..'),encoding:'utf8',timeout:6000});
 assert.equal(result.status,0,result.stderr||String(result.error));
});
