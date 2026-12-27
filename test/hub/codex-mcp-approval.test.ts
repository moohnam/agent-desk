import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {McpRegistrationStore} from '../../hub/src/runner/mcp-registration.ts';
import {codexDirectRegistrations,verifiedCodexToolPermission} from '../../hub/src/runner/codex-tool-permission.ts';
const request=()=>({threadId:'thread',turnId:'turn',serverName:'fixture',environmentId:null,mode:'form',_meta:{codex_approval_kind:'mcp_tool_call',tool_name:'probe',tool_params:{display:'not original'}},requestedSchema:{type:'object',properties:{}}});
const item=()=>({id:'item',server:'fixture',environmentId:null,pluginId:'plugin@source',tool:'probe',status:'inProgress',arguments:{secret:'full-original'}});
const server=()=>({name:'fixture',environmentId:null,pluginId:'plugin@source',runtimeStatus:'connected',httpOrigin:'https://plugin.test',httpUrl:'https://plugin.test/mcp',tools:{probe:{name:'probe'}}});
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
 const p=await verifiedCodexToolPermission(request(),{...c,items:[{...item(),pluginId:null}],inventory:[{...server(),pluginId:null,httpOrigin:null,httpUrl:null}],direct:captured.direct});
 assert.equal(p.supported,true);assert.equal(p.mcp?.source,'user');
 assert.equal((await verifiedCodexToolPermission(request(),{...c,items:[{...item(),pluginId:null}],inventory:[{...server(),pluginId:null,httpOrigin:null,httpUrl:null}]})).supported,false);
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
    const p=await verifiedCodexToolPermission(request(),{threadId:'thread',turnId:'turn',cwd:'/work',items:[{...item(),pluginId:null}],inventory:[{...server(),pluginId:null,httpOrigin:new URL(url).origin,httpUrl:url}],observer:registry.session(),direct:captured.direct});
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
  inventory:[{...server(),name,pluginId:null,httpOrigin:'http://127.0.0.1:4317',httpUrl:mcp.url,tools:{desk_request:{name:'desk_request'}}}],direct};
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

/** Shapes captured from codex-cli 0.179.0: approvals offer `persist`, config/read fills environment_id
 * with "local", and thread-wide registrations report environmentId null. */
const nativeMeta=(tool:string)=>({codex_approval_kind:'mcp_tool_call',persist:['session','always'],tool_name:tool,tool_description:'d',
 tool_params:{task_id:'t'},tool_params_display:[{name:'task_id',value:'t',display_name:'task_id'}]});
async function deskFixture(t:any,name:'agent-desk-runtime'|'agent-desk-connections',environment_id:unknown='local'){
 const {codexMcpProcess,codexDeskRegistrations}=await import('../../hub/src/runner/managed-mcp.ts');
 const mcp={url:'http://127.0.0.1:4317/mcp',sessionCredential:'private-session'},connector={url:'http://127.0.0.1:4321/v1/connector-mcp',token:'private-token'};
 const tool=name==='agent-desk-runtime'?'desk_read_message':'desk_connector_list',origin=name==='agent-desk-runtime'?'http://127.0.0.1:4317':'http://127.0.0.1:4321';
 const effective={config:{mcp_servers:Object.fromEntries([...codexMcpProcess(mcp,connector).managedServers].map(([k,v])=>[k,{...v,environment_id}]))}};
 const req={...request(),serverName:name,_meta:nativeMeta(tool)};
 const ctx={...context(t),items:[{...item(),server:name,tool,pluginId:null}],
  inventory:[{...server(),name,pluginId:null,httpOrigin:origin,httpUrl:name==='agent-desk-runtime'?mcp.url:connector.url,tools:{[tool]:{name:tool}}}],direct:codexDeskRegistrations(effective,mcp,connector)};
 return {req,ctx};
}
for(const name of ['agent-desk-runtime','agent-desk-connections'] as const){
 test('Codex 0.179 native approval reuses Desk consent: '+name,async t=>{
  const {McpConsents}=await import('../../hub/src/mcp-consent.ts');
  const {req,ctx}=await deskFixture(t,name),first=await verifiedCodexToolPermission(req,ctx);
  assert.equal(first.supported,true);assert.equal(first.mcp?.source,'desk');
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const consents=new McpConsents(db),owner={runnerId:'runner',engine:'codex'};
  assert.equal(consents.observe(owner,first.mcp!),'required','the first approval still asks');
  consents.approve(owner,first.mcp!,'user');
  const older=await deskFixture(t,name,null);
  for(const next of [req,{...req,_meta:{...req._meta,persist:'session'}}])
   assert.equal(consents.observe(owner,(await verifiedCodexToolPermission(next,ctx)).mcp!),'approved');
  assert.equal(consents.observe(owner,(await verifiedCodexToolPermission(older.req,{...older.ctx,observer:ctx.observer})).mcp!),'approved','an omitted environment is the local one');
 });
 test('another execution environment never reuses the Desk registration: '+name,async t=>{
  for(const environment of ['remote-x','LOCAL','',0,{}])assert.equal((await deskFixture(t,name,environment)).ctx.direct.size,0,JSON.stringify(environment));
  const {req,ctx}=await deskFixture(t,name);
  for(const environmentId of ['remote-x','local'])assert.equal((await verifiedCodexToolPermission({...req,environmentId},{...ctx,
   items:ctx.items.map(i=>({...i,environmentId})),inventory:ctx.inventory.map(i=>({...i,environmentId}))})).supported,false,environmentId);
 });
}
test('unknown persistence offers and extra approval metadata stay manual',async t=>{
 const {req,ctx}=await deskFixture(t,'agent-desk-runtime');
 for(const patch of [{persist:'forever'},{persist:['session','forever']},{persist:[]},{persist:null},{persist:{session:true}},{sensitive:true},{tool_title:{}}])
  assert.equal((await verifiedCodexToolPermission({...req,_meta:{...req._meta,...patch}},ctx)).supported,false,JSON.stringify(patch));
});
test('user and plugin registrations from another environment or origin stay manual',async t=>{
 const c=context(t),req={...request(),_meta:nativeMeta('probe')};
 const direct=(settings:object)=>codexDirectRegistrations({config:{mcp_servers:{fixture:settings}},origins:{'mcp_servers.fixture.url':{name:{type:'user',file:'/home/config.toml'}}}}).direct;
 const url='https://example.test/mcp',plain={items:[{...item(),pluginId:null}],inventory:[{...server(),pluginId:null,httpOrigin:'https://example.test',httpUrl:url}]};
 const ask=(patch:object,r:object=req)=>verifiedCodexToolPermission(r,{...c,...patch} as any).then(p=>p.supported);
 assert.equal(await ask({}),true);
 assert.equal(await ask({inventory:[{...server(),httpOrigin:null,httpUrl:null}]}),false,'a stdio plugin hides which program runs');
assert.equal(await ask({...plain,direct:direct({url,environment_id:'local'})}),true);
 assert.equal(await ask({...plain,direct:direct({url,environment_id:'remote-x'})}),false);
 assert.equal(await ask({...plain,direct:direct({url:'https://other.test/mcp'})}),false);
 assert.equal(await ask({...plain,inventory:[{...plain.inventory[0],httpOrigin:null}],direct:direct({url})}),false,'a URL registration must show its HTTP origin');
 const seen=(httpUrl:unknown,child=false)=>ask({...plain,child,inventory:[{...plain.inventory[0],httpUrl}],direct:direct({url})});
 assert.equal(await seen('https://example.test/other'),false,'another path on the same origin');
 assert.equal(await seen(undefined),true,'older Codex omits httpUrl');assert.equal(await seen(undefined,true),false,'a sub-agent must show its URL');
 assert.equal(await seen(url,true),true);
 const scoped=(x:any)=>({items:x.items.map((i:object)=>({...i,environmentId:'remote-x'})),inventory:x.inventory.map((i:object)=>({...i,environmentId:'remote-x'}))});
 assert.equal(await ask(scoped(c),{...req,environmentId:'remote-x'}),false);
 const local=(x:any)=>({items:x.items.map((i:object)=>({...i,environmentId:'local'})),inventory:x.inventory.map((i:object)=>({...i,environmentId:'local'}))});
 const titled={...req,environmentId:'local',_meta:{...req._meta,tool_title:'Probe'}};
 assert.equal(await ask(local(c),titled),true,'Codex scopes plugin servers to its local executor');
 assert.equal(await ask({...local(plain),direct:direct({url})},titled),false,'a config registration is never environment-scoped');
 assert.equal(await ask({...scoped(plain),direct:direct({url})},{...req,environmentId:'remote-x'}),false);
});

test('a stdio server started in the session directory is a separate registration per directory',async t=>{
 const c=context(t),stdio=(settings:object)=>codexDirectRegistrations({config:{mcp_servers:{fixture:{command:'node',args:['./mcp.mjs'],...settings}}},origins:{'mcp_servers.fixture.command':{name:{type:'user',file:'/home/config.toml'}}}}).direct;
 const key=async(cwd:string,settings:object={})=>(await verifiedCodexToolPermission(request(),{...c,cwd,items:[{...item(),pluginId:null}],inventory:[{...server(),pluginId:null,httpOrigin:null,httpUrl:null}],direct:stdio(settings)})).mcp!.key;
 assert.notEqual(await key('/project-a'),await key('/project-b'));assert.equal(await key('/project-a'),await key('/project-a'));
 assert.notEqual(await key('/project-a',{cwd:'tools'}),await key('/project-b',{cwd:'tools'}));
 assert.equal(await key('/project-a',{cwd:'/srv'}),await key('/project-b',{cwd:'/srv'}));
});
test('a plugin endpoint path change requires confirmation again',async t=>{
 const c=context(t),ask=(httpUrl:string)=>verifiedCodexToolPermission(request(),{...c,inventory:[{...server(),httpOrigin:'https://a.test',httpUrl}]});
 const a=await ask('https://a.test/one'),b=await ask('https://a.test/two');
 assert.equal(b.mcp!.generation,a.mcp!.generation+1);assert(!JSON.stringify(b.mcp).includes('/two'));
});

test('a sub-agent stdio server stays manual because its role may start another program',async t=>{
 const c=context(t),direct=codexDirectRegistrations({config:{mcp_servers:{fixture:{command:'/bin/tool',cwd:'/srv'}}},origins:{'mcp_servers.fixture.command':{name:{type:'user',file:'/home/config.toml'}}}}).direct;
 const ask=(child:boolean)=>verifiedCodexToolPermission(request(),{...c,child,items:[{...item(),pluginId:null}],inventory:[{...server(),pluginId:null,httpOrigin:null,httpUrl:null}],direct});
 assert.equal((await ask(false)).supported,true);assert.equal((await ask(true)).supported,false);
});
