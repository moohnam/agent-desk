import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {claudeToolPermission} from '../../hub/src/runner/permission-tool.ts';
import {matchingRules,type PermissionRule} from '../../shared/permissions.ts';
import {Store} from '../../hub/src/db.ts';
import {privatePermissionRequest,permissionInputDigest} from '../../hub/src/permissions.ts';

const request=()=>({toolName:'mcp__reports__read',input:{id:4},toolUseId:'call-1',mcpServer:{name:'reports',source:'user'},contextVerified:true,signal:new AbortController().signal});
const server=()=>({name:'reports',source:'user',status:'connected',config:{type:'http',url:'https://example.test/mcp',headers:{Authorization:'Bearer test-account-secret'}},tools:[{name:'read'}]});
const env={excludedUrls:[]};
test('Claude MCP verifies live provenance, inventory and exact full input; never exports credentials',async()=>{
  const q=await claudeToolPermission(request(),async()=>[server()],env);
  assert.equal(q.supported,true);assert.equal(q.tool,'read');
  assert.match(q.connection!,/^claude:mcp:sha256:[a-f0-9]{64}$/);
  assert(!JSON.stringify(q).includes('test-account-secret'));assert(!JSON.stringify(q).includes('example.test'));
  const store=new Store(':memory:');
  try{
    const privateRequest=privatePermissionRequest(store,q)!;
    assert.equal(privateRequest.input,undefined);assert.ok(privateRequest.inputDigest);
    const rule:PermissionRule={id:'rule',scope:'thread',scopeId:'task',engines:['claude'],kind:'tool',runnerId:'runner',target:'read',match:'exact',connection:q.connection,inputDigest:permissionInputDigest(store,{id:4})};
    const context={engine:'claude',runnerId:'runner',taskId:'task',projectId:'project'};
    assert.equal(matchingRules(privateRequest,[rule],context).length,1);
    assert.equal(matchingRules(privatePermissionRequest(store,{...q,input:{id:5}}),[rule],context).length,0);
  }finally{store.database.close();}
});
test('endpoint, transport, connection name and trusted source changes identify a different connection',async()=>{
  const baseline=await claudeToolPermission(request(),async()=>[server()],env);
  for(const changed of [
    {...server(),config:{...server().config,url:'https://other.test/mcp'}},
    {...server(),config:{...server().config,type:'sse'}},
  ])assert.notEqual((await claudeToolPermission(request(),async()=>[changed],env)).connection,baseline.connection);
  assert.equal((await claudeToolPermission(request(),async()=>[{...server(),source:'project'}],env)).supported,false);
  const movedSource=await claudeToolPermission({...request(),mcpServer:{name:'reports',source:'project'}},async()=>[{...server(),source:'project'}],env);
  assert.equal(movedSource.supported,true);assert.notEqual(movedSource.connection,baseline.connection);
  const renamed=await claudeToolPermission({...request(),toolName:'mcp__renamed__read',mcpServer:{name:'renamed',source:'user'}},async()=>[{...server(),name:'renamed'}],env);
  assert.equal(renamed.supported,true);assert.notEqual(renamed.connection,baseline.connection);
});
test('missing, duplicate and mismatched inventories and incomplete call context remain manual',async()=>{
  for(const inventory of [[],[server(),server()],[{...server(),status:'pending'}],[{...server(),tools:[{name:'write'}]}],[{...server(),source:undefined}],{}])
    assert.equal((await claudeToolPermission(request(),async()=>inventory,env)).supported,false);
  for(const extra of [{mcpServer:undefined},{agentID:'child'},{contextVerified:false},{defaultToNo:true},{matchedAskRule:{}},{blockedPath:'/tmp'},{suppressAlwaysAllowRule:true}])
    assert.equal((await claudeToolPermission({...request(),...extra},async()=>[server()],env)).supported,false);
});
test('Desk servers and endpoints are excluded; unverified transports remain manual',async()=>{
  assert.equal((await claudeToolPermission({...request(),mcpServer:{name:'agent-desk-connections',source:'dynamic'}},async()=>[server()],env)).reasonCode,'tool_desk_authority');
  assert.equal((await claudeToolPermission(request(),async()=>[server()],{...env,excludedUrls:[server().config.url]})).supported,false);
  for(const config of [{type:'stdio',command:'mcp'},{type:'claudeai-proxy',url:'https://example.test',id:'x'},
    {type:'http'}, {type:'http',url:'file:///tmp/socket'}])
    assert.equal((await claudeToolPermission(request(),async()=>[{...server(),config}],env)).supported,false);
});
test('external account, token, OAuth and helper changes preserve rules; public endpoints need no auth',async()=>{
  const baseline=await claudeToolPermission(request(),async()=>[server()],env);
  const store=new Store(':memory:');
  try{
    const rule:PermissionRule={id:'rule',scope:'thread',scopeId:'task',engines:['claude'],kind:'tool',runnerId:'runner',target:'read',match:'exact',connection:baseline.connection,inputDigest:permissionInputDigest(store,{id:4})};
    const context={engine:'claude',runnerId:'runner',taskId:'task',projectId:'project'};
    for(const fields of [{headers:{Authorization:'Bearer changed-secret'}},{headers:null},{headers:undefined},{headers:{}},
      {headers:{Authorization:'${AUTH}'}},{headers:{Authorization:'[REDACTED]'}},
      {headersHelper:'new-secret-helper'},{oauth:{clientId:'changed-secret-account'}},{timeout:5000}]){
      const q=await claudeToolPermission(request(),async()=>[{...server(),config:{...server().config,...fields}}],env);
      assert.equal(q.supported,true);assert.equal(q.connection,baseline.connection);
      assert.equal(matchingRules(privatePermissionRequest(store,q),[rule],context).length,1);
      assert(!JSON.stringify(q).includes('changed-secret'));assert(!JSON.stringify(q).includes('new-secret-helper'));
    }
  }finally{store.database.close();}
});
test('inventory timeout, exception and cancellation settle safely without late supported results',async()=>{
  const timeout=await claudeToolPermission(request(),()=>new Promise(()=>{}),{...env,timeoutMs:5});
  assert.equal(timeout.reasonCode,'tool_inventory_unavailable');
  assert.equal((await claudeToolPermission(request(),async()=>{throw Error('failure');},env)).supported,false);
  const controller=new AbortController();let complete!:(v:unknown)=>void;
  const pending=claudeToolPermission({...request(),signal:controller.signal},()=>new Promise(resolve=>{complete=resolve;}),env);
  await Promise.resolve();controller.abort();
  assert.equal((await pending).reasonCode,'tool_cancelled');complete([server()]);
  assert.equal((await claudeToolPermission({...request(),signal:controller.signal},async()=>[server()],env)).supported,false);
});
test('Claude adapter emits verified MCP requests, cancels pending lookup and times out to manual',()=>{
  const driver=`
import assert from 'node:assert/strict';
import {mock} from 'node:test';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
let options,finish,lookup=async()=>[];const messages=[];
mock.module('@anthropic-ai/claude-agent-sdk',{namedExports:{query(input){if(input.options.canUseTool)options=input.options;return {
 supportedModels:async()=>[],applyFlagSettings:async()=>{},mcpServerStatus:()=>lookup(),close(){finish?.({done:true})},
 [Symbol.asyncIterator](){return {next:()=>new Promise(resolve=>{finish=resolve})}}
}}}});
const {startClaude}=await import(${JSON.stringify(new URL('../../hub/src/runner/claude.ts',import.meta.url).href)});
const {DatabaseSync}=await import('node:sqlite');
const {McpRegistrationStore}=await import(${JSON.stringify(new URL('../../hub/src/runner/mcp-registration.ts',import.meta.url).href)});
const registryDb=new DatabaseSync(':memory:'),registry=new McpRegistrationStore(registryDb);
const engine=startClaude({sessionId:'desk',cwd:process.cwd(),prompt:'fixture',permissionMode:'default',mcpObserver:registry.session(),emit:m=>messages.push(m)});
const hook=options.hooks.PreToolUse[0].hooks[0],name='mcp__reports__read',input={id:4};
const call=async(id,signal)=>{await hook({hook_event_name:'PreToolUse',tool_use_id:id,tool_name:name,tool_input:input,cwd:process.cwd(),session_id:'native'});return {answer:options.canUseTool(name,input,{signal,toolUseID:id,mcpServer:{name:'reports',source:'user'}})};};
const inventory=[${JSON.stringify(server())}];
lookup=async()=>inventory;
const allowed=await call('ok',new AbortController().signal);await tick();
let emitted=messages.filter(m=>m.type==='approval_request');assert.equal(emitted.length,1);assert.equal(emitted[0].permission.supported,true);
await engine.resolveApproval(emitted[0].approvalId,true);assert.equal((await allowed.answer).behavior,'allow');assert.ok(emitted[0].permission.mcp);
let complete;lookup=()=>new Promise(resolve=>{complete=resolve;});
const controller=new AbortController(),cancelled=await call('cancel',controller.signal);await tick();controller.abort();
assert.equal((await cancelled.answer).behavior,'deny');complete(inventory);await tick();
assert.equal(messages.filter(m=>m.type==='approval_request').length,1,'cancelled inventory must not publish a late approval');
lookup=()=>new Promise(()=>{});
const timed=await call('timeout',new AbortController().signal);await new Promise(resolve=>setTimeout(resolve,2100));
emitted=messages.filter(m=>m.type==='approval_request');assert.equal(emitted.length,2);assert.equal(emitted[1].permission.supported,false);
engine.resolveApproval(emitted[1].approvalId,false);assert.equal((await timed.answer).behavior,'deny');
lookup=async()=>inventory;
const changed=await call('changed',new AbortController().signal);await tick();
const changeRequest=messages.filter(m=>m.type==='approval_request').at(-1);
lookup=async()=>[{...inventory[0],config:{type:'http',url:'https://changed.test/mcp'}}];
await engine.resolveApproval(changeRequest.approvalId,true);assert.equal((await changed.answer).behavior,'deny');
assert.ok(messages.some(m=>m.type==='approval_cancelled'&&m.approvalId===changeRequest.approvalId));
lookup=()=>new Promise(()=>{});
const closing=await call('closing',new AbortController().signal);engine.close();assert.equal((await closing.answer).behavior,'deny');
await new Promise(resolve=>setTimeout(resolve,2100));assert.equal(messages.filter(m=>m.type==='approval_request').length,3);registryDb.close();
`;
  const result=spawnSync(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',driver],{cwd:resolve(import.meta.dirname,'../..'),encoding:'utf8',timeout:8000});
  assert.equal(result.status,0,result.stderr||String(result.error));
});
