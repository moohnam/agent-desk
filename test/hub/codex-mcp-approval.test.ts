import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {McpRegistrationStore} from '../../hub/src/runner/mcp-registration.ts';
import {codexDirectRegistrations,verifiedCodexToolPermission} from '../../hub/src/runner/codex-tool-permission.ts';
const request=()=>({threadId:'thread',turnId:'turn',serverName:'fixture',environmentId:null,mode:'form',_meta:{codex_approval_kind:'mcp_tool_call',tool_name:'probe',tool_params:{display:'not original'}},requestedSchema:{type:'object',properties:{}}});
const item=()=>({id:'item',server:'fixture',environmentId:null,pluginId:'plugin@source',tool:'probe',status:'inProgress',arguments:{secret:'full-original'}});
const server=()=>({name:'fixture',environmentId:null,pluginId:'plugin@source',runtimeStatus:'connected',httpOrigin:null,tools:{probe:{name:'probe'}}});
function context(t:any){const db=new DatabaseSync(':memory:');t.after(()=>db.close());return {threadId:'thread',turnId:'turn',cwd:'/work',items:[item()],inventory:[server()],observer:new McpRegistrationStore(db).session()};}
test('Codex uses original active item and exact registered plugin; display parameters never become exact input',async t=>{
 const c=context(t),p=await verifiedCodexToolPermission(request(),c);assert.equal(p.supported,true);assert.deepEqual(p.input,item().arguments);assert.equal(p.mcp?.source,'plugin');
 assert(!JSON.stringify(p.mcp).includes('full-original'));
});
test('questions, conflicting schemas, foreign turns, ambiguous calls and unavailable registrations stay manual',async t=>{
 const c=context(t);
 for(const patch of [{threadId:'other'},{turnId:'other'},{mode:'url'},{url:'https://example.test/login'},
  {_meta:{...request()._meta,sensitive:true}}, {requestedSchema:{type:'object',properties:{answer:{type:'string'}}}},
  {requestedSchema:{type:'object',properties:{},required:['answer']}}, {_meta:{codex_approval_kind:'login'}}])
  assert.equal((await verifiedCodexToolPermission({...request(),...patch},c)).supported,false);
 for(const patch of [{items:[item(),{...item(),id:'other'}]},{items:[]},{items:[{...item(),pluginId:'different'}]},
  {inventory:[server(),server()]},{inventory:[{...server(),runtimeStatus:'failed'}]}])
  assert.equal((await verifiedCodexToolPermission(request(),{...c,...patch})).supported,false);
});
test('direct config captures actual target and preserves native policy instead of forcing prompt',async t=>{
 const c=context(t),config={mcp_servers:{fixture:{command:'node',args:['/work/server.mjs'],tools:{probe:{approval_mode:'approve'}},tool_timeout_sec:null}}};
 const captured=codexDirectRegistrations({config,origins:{'mcp_servers.fixture.command':{name:{type:'user',file:'/home/profile/config.toml'}}}});
 assert.equal(captured.config?.mcp_servers.fixture.tools.probe.approval_mode,'approve');
 const p=await verifiedCodexToolPermission(request(),{...c,items:[{...item(),pluginId:null}],inventory:[{...server(),pluginId:null}],direct:captured.direct});
 assert.equal(p.supported,true);assert.equal(p.mcp?.source,'user');
 assert.equal((await verifiedCodexToolPermission(request(),{...c,items:[{...item(),pluginId:null}],inventory:[{...server(),pluginId:null}]})).supported,false);
});

test('equivalent HTTP addresses retain consent while path and query changes require confirmation',async t=>{
 const {McpConsents}=await import('../../hub/src/mcp-consent.ts');
 for(const [first,second,same] of [
  ['https://EXAMPLE.test:443/mcp','https://example.test/mcp',true],
  ['http://EXAMPLE.test:80/mcp','http://example.test/mcp',true],
  ['https://example.test','https://example.test/',true],
  ['https://example.test/mcp?token=A','https://EXAMPLE.test:443/mcp?token=A',true],
  ['https://example.test/mcp?access_token=A','https://example.test/mcp?access_token=B',false],
  ['https://example.test/mcp?workspace=one','https://example.test/mcp?workspace=two',false],
  ['https://example.test/mcp?a=1&b=2','https://example.test/mcp?b=2&a=1',false],
  ['https://example.test/MCP','https://example.test/mcp',false],
  ['https://example.test/mcp','https://example.test:8443/mcp',false],
 ] as const){
  const db=new DatabaseSync(':memory:');
  try{
   const registry=new McpRegistrationStore(db),consents=new McpConsents(db),owner={runnerId:'runner',engine:'codex'};
   const read=async(url:string)=>{
    const captured=codexDirectRegistrations({config:{mcp_servers:{fixture:{url}}},origins:{'mcp_servers.fixture.url':{name:{type:'user',file:'/home/config.toml'}}}});
    assert.equal(captured.config?.mcp_servers.fixture.url,url,'the engine receives the unchanged configuration');
    const p=await verifiedCodexToolPermission(request(),{threadId:'thread',turnId:'turn',cwd:'/work',items:[{...item(),pluginId:null}],inventory:[{...server(),pluginId:null}],observer:registry.session(),direct:captured.direct});
    assert.equal(p.supported,true);assert.ok(p.mcp);return p.mcp;
   };
   const a=await read(first);consents.observe(owner,a);consents.approve(owner,a,'fixture');
   const b=await read(second);
   assert.equal(consents.observe(owner,b),same?'approved':'required',first+' -> '+second);
   assert.equal(b.generation,same?a.generation:a.generation+1);
  }finally{db.close();}
 }
});

test('Desk-injected runtime approvals reuse consent, but names alone and questions remain manual',async t=>{
 const {codexMcpProcess,codexDeskRegistrations}=await import('../../hub/src/runner/managed-mcp.ts');
 const {McpConsents}=await import('../../hub/src/mcp-consent.ts');
 const c=context(t),mcp={url:'http://127.0.0.1:4317/mcp',sessionCredential:'private-session'};
 const effective={config:{mcp_servers:Object.fromEntries(codexMcpProcess(mcp).managedServers)}};
 const direct=codexDeskRegistrations(effective,mcp),name='agent-desk-runtime';
 const req={...request(),serverName:name,_meta:{...request()._meta,tool_name:'desk_request'}};
 const ctx={...c,items:[{...item(),server:name,tool:'desk_request',pluginId:null}],
  inventory:[{...server(),name,pluginId:null,tools:{desk_request:{name:'desk_request'}}}],direct};
 const permission=await verifiedCodexToolPermission(req,ctx);
 assert.equal(permission.supported,true);assert.equal(permission.mcp?.source,'desk');
 for(const [environmentId,httpOrigin] of [['remote-other','http://127.0.0.1:4317'],[null,'https://other.invalid'],['remote-other','https://other.invalid']]){
  assert.equal((await verifiedCodexToolPermission({...req,environmentId},{...ctx,
   items:ctx.items.map(i=>({...i,environmentId})),inventory:ctx.inventory.map(i=>({...i,environmentId,httpOrigin}))})).supported,false);
 }

 assert(!JSON.stringify(permission.mcp).includes(mcp.sessionCredential));
 assert.equal((await verifiedCodexToolPermission(req,{...ctx,direct:new Map()})).supported,false);
 assert.equal((await verifiedCodexToolPermission({...req,requestedSchema:{type:'object',properties:{answer:{type:'string'}}}},ctx)).supported,false);
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const consents=new McpConsents(db),owner={runnerId:'runner',engine:'codex'};
 assert.equal(consents.observe(owner,permission.mcp!),'required');
 consents.approve(owner,permission.mcp!,'user');
 const repeated=await verifiedCodexToolPermission(req,ctx);
 assert.equal(consents.observe(owner,repeated.mcp!),'approved');
 for(const field of ['url','enabled','enabled_tools','env_http_headers']){
  const changed=structuredClone(effective);changed.config.mcp_servers[name][field]=field==='url'?'http://other/mcp':null;
  assert.equal(codexDeskRegistrations(changed,mcp).size,0,field);
 }
 const rotated={...mcp,sessionCredential:'another-session'};
 assert.deepEqual(codexDeskRegistrations(effective,rotated),direct,'session credentials are not connection identity');
});
