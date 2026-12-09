import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer,type Server} from 'node:http';
import {createHttpServer} from '../../hub/src/http.ts';
import {Access} from '../../hub/src/access.ts';
import {Hub} from '../../hub/src/hub.ts';
import {Store} from '../../hub/src/db.ts';
import {SkillStore} from '../../hub/src/skills.ts';
import {SharedWorkspace} from '../../hub/src/shared-workspace.ts';
import {WorkspaceLinks} from '../../hub/src/workspace-links.ts';
import type {ConnectorAuthority,ConnectorIdentity} from '../../hub/src/connector-authority.ts';
import type {RunnerToHub,HubToRunner} from '../../shared/protocol.ts';
const listen=(server:Server)=>new Promise<string>(resolve=>server.listen(0,'127.0.0.1',()=>resolve(`http://127.0.0.1:${(server.address() as {port:number}).port}`)));
const stop=(server:Server)=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve());});

for(const raw of [true,false])test(`shared ${raw?'direct raw':'durable digest'} approval binds server connector identity and replays once`,async()=>{
 const dir=mkdtempSync(join(tmpdir(),'permission-identity-')),store=new Store(':memory:'),gatewayStore=new Store(':memory:');
 const live=new Set<string>(),sent:HubToRunner[]=[];let emit!:(message:RunnerToHub)=>void;
 const hub=new Hub(store,{skills:new SkillStore(join(dir,'skills')),runner:receive=>{emit=receive;return {connected:true,id:'fixture',engines:new Set(['codex']),connectorMcpSupported:true,has:id=>live.has(id),handle:command=>{sent.push(command);if(command.type==='start')live.add(command.sessionId);}};}});
 const workspace=new SharedWorkspace(hub),peer=workspace.grant('identity-test'),authority=workspace.server(),origin=await listen(authority);
 hub.connectorMcpUrl=origin+'/v1/connector-mcp';
 const identity=(generation:string):ConnectorIdentity=>({hubId:'test-hub',connections:[{service:'jira',generation}]});let current=identity('A');
 const links=new WorkspaceLinks(gatewayStore);links.connectorAuthority={identity:()=>current} as ConnectorAuthority;
 const link=await links.attach({name:'identity',url:origin,token:peer.token});
 const gateway=createServer((req,res)=>{void links.proxy(link.id,req.url!,req,res).catch(error=>res.writeHead(error.status??500,{'content-type':'application/json'}).end(JSON.stringify({error:error.message})));});const url=await listen(gateway);
 try{
  const task=hub.withConnectorContext({sourcePeerId:peer.id,hubId:'test-hub',workspaceId:workspace.id,requestId:'input',capability:'a'.repeat(43),expiresAt:Date.now()+60_000,inputScoped:true,connections:[{service:'jira',generation:'A',tools:['getJiraIssue']}]},()=>hub.compose(`@fixture:${dir} #codex #ask start`));
  const start=sent.find(c=>c.type==='start')! as Extract<HubToRunner,{type:'start'}>;workspace.connectorBroker!.markScopedTools(start.connectorMcp!.token);
  const input={secret:'identity-private-input'};
  const ask=(id:string)=>emit({type:'approval_request',sessionId:start.sessionId,approvalId:id,toolName:'lookup',input:{},permission:{version:1,engine:'codex',method:'codex.tool',supported:true,kind:'tool',lifetime:'once',connection:'verified',tool:'lookup',input}});
  ask('bound');const view=hub.permissionRules(task.id);
  const rule={id:'rule',scope:'thread',scopeId:task.id,engines:'*',kind:'tool',runnerId:'fixture',target:'lookup',match:'exact',connection:'verified',...(raw?{input}:{inputDigest:store.getApproval('bound')!.permission!.inputDigest})};
  const body={rules:{...view,items:[rule]},approvalId:'bound'},path=`/tasks/${task.id}/permission-rules`;
  const put=(id:string,value:unknown=body)=>fetch(url+path,{method:'PUT',headers:{'content-type':'application/json','x-desk-operation-id':id},body:JSON.stringify(value)});
  const injected=await put(randomUUID(),{...body,__desk_connector_identity:identity('A')});assert.equal(injected.status,400);
  current=identity('B');assert.equal((await put(randomUUID())).status,409);assert.equal(store.getApproval('bound')!.status,'pending');assert.equal(hub.permissionRules(task.id).items.length,0);
  current=identity('A');const operationId=randomUUID(),request=(links as any).request.bind(links);let drop=true;
  (links as any).request=async(...args:any[])=>{const response=await request(...args);if(args[1]==='/v1/operation'&&drop){drop=false;throw Error('lost committed response');}return response;};
  const first=await put(operationId);assert.equal(first.status,raw?503:202);
  assert.equal(store.getApproval('bound')!.status,'allowed');
  current=identity('B');assert.equal((await put(operationId)).status,409,'same operation cannot be retried under another connector identity');
  current=identity('A');const retry=await put(operationId);assert.equal(retry.status,200);
  assert.equal(sent.filter(c=>c.type==='approval_result'&&c.approvalId==='bound').length,1);
  ask('offline');assert.equal(store.getApproval('offline')!.status,'pending');
  const waiting={rules:hub.permissionRules(task.id),approvalId:'offline'};
  if(raw)waiting.rules.items=waiting.rules.items.map(r=>({...r,input}));
  const waitingId=randomUUID();let offline=true;
  (links as any).request=(...args:any[])=>{if(offline)throw Error('offline before send');return request(...args);};
  assert.equal((await put(waitingId,waiting)).status,raw?503:202);
  current=identity('B');offline=false;
  if(!raw){await links.flush(link.id);assert.equal(links.deliveries(link.id).find(d=>d.id===waitingId)?.status,409);}
  assert.equal((await put(waitingId,waiting)).status,409);
  assert.equal(store.getApproval('offline')!.status,'pending','switching accounts must not deliver the earlier queued approval');
  assert.equal(JSON.stringify(gatewayStore.database.prepare('SELECT * FROM workspace_delivery').all()).includes(input.secret),false);
  assert.equal(JSON.stringify(gatewayStore.database.prepare('SELECT * FROM workspace_permission_direct').all()).includes(input.secret),false);
 }finally{await stop(gateway);await links.close();await stop(authority);hub.dispose();store.database.close();gatewayStore.database.close();rmSync(dir,{recursive:true,force:true});}
});

test('direct local HTTP Whitelist approval uses server identity, accepts the same account and rejects another',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'permission-local-identity-')),store=new Store(':memory:');
 const live=new Set<string>(),sent:HubToRunner[]=[];let emit!:(message:RunnerToHub)=>void;
 const hub=new Hub(store,{skills:new SkillStore(join(dir,'skills')),runner:receive=>{emit=receive;return {connected:true,id:'fixture',engines:new Set(['codex']),connectorMcpSupported:true,has:id=>live.has(id),handle:command=>{sent.push(command);if(command.type==='start')live.add(command.sessionId);}};}});
 const links=new WorkspaceLinks(store),server=createHttpServer(hub,new Access(join(dir,'access-token'),4317),join(dir,'uploads'),{workspaces:links});
 const url=await listen(server),authority=links.connectorAuthority!;
 let generation='A';
 t.mock.method(authority,'identity',()=>({hubId:authority.hubId,connections:[{service:'jira',generation}]}));
 try{
  const peer=(store.database.prepare('SELECT peer_id FROM connector_local_source').get() as {peer_id:string}).peer_id;
  const workspace=(store.database.prepare('SELECT id FROM workspace_identity').get() as {id:string}).id;
  const task=hub.withConnectorContext({sourcePeerId:peer,hubId:authority.hubId,workspaceId:workspace,requestId:'local-input',capability:'a'.repeat(43),expiresAt:Date.now()+60_000,inputScoped:true,connections:[{service:'jira',generation:'A',tools:['getJiraIssue']}]},()=>hub.compose(`@fixture:${dir} #codex #ask local`));
  const start=sent.find(c=>c.type==='start')! as Extract<HubToRunner,{type:'start'}>;hub.connectorBroker!.markScopedTools(start.connectorMcp!.token);
  const input={secret:'local-input'};
  emit({type:'approval_request',sessionId:start.sessionId,approvalId:'local-bound',toolName:'lookup',input:{},permission:{version:1,engine:'codex',method:'codex.tool',supported:true,kind:'tool',lifetime:'once',connection:'verified',tool:'lookup',input}});
  const view=hub.permissionRules(task.id),body={rules:{...view,items:[{id:'local-rule',scope:'thread',scopeId:task.id,engines:'*',kind:'tool',runnerId:'fixture',target:'lookup',match:'exact',connection:'verified',input}]},approvalId:'local-bound'};
  const put=(extra:Record<string,unknown>={})=>fetch(url+`/api/tasks/${task.id}/permission-rules`,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({...body,...extra})});
  generation='B';const denied=await put({__desk_connector_identity:{hubId:authority.hubId,connections:[{service:'jira',generation:'A'}]}});
  assert.equal(denied.status,409);assert.match((await denied.json() as {error:string}).error,/외부 연결 계정/);
  assert.equal(store.getApproval('local-bound')!.status,'pending');assert.equal(hub.permissionRules(task.id).items.length,0);
  generation='A';const accepted=await put();assert.equal(accepted.status,200);
  const saved=await accepted.json() as {items:{input?:unknown;inputDigest?:string}[]};assert.equal(saved.items[0].input,undefined);assert.ok(saved.items[0].inputDigest);
  assert.equal(store.getApproval('local-bound')!.status,'allowed');assert.equal(sent.filter(c=>c.type==='approval_result'&&c.approvalId==='local-bound').length,1);
 }finally{await stop(server);await links.close();hub.dispose();store.database.close();rmSync(dir,{recursive:true,force:true});}
});
