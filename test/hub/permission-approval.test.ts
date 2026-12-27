import {agyPermission} from '../../hub/src/runner/permission-request.ts';
import {workspaceApi} from '../../hub/src/workspace-api.ts';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Hub} from '../../hub/src/hub.ts';
import {Store} from '../../hub/src/db.ts';
import {Runner} from '../../hub/src/runner/runner.ts';
import {SkillStore} from '../../hub/src/skills.ts';
import type {RunnerMessageListener,RunnerPort} from '../../hub/src/runner/client.ts';
import type {HubToRunner,RunnerToHub} from '../../shared/protocol.ts';

function fixture(engine:'agy'|'codex'|'claude'='agy',delayApproval=false) {
 let releaseApproval:(()=>void)|undefined;
 const dir=mkdtempSync(join(tmpdir(),'desk-approval-reconnect-'));
 let hub!:Hub,store!:Store,receive!:RunnerMessageListener,online=false,drop=false,throwWrite=false,dropAck=false;
 const emitters=new Map<string,(m:RunnerToHub)=>void>();
 const resolved:Extract<HubToRunner,{type:'approval_result'}>[]=[];
 const sent:HubToRunner[]=[];
 const runner=new Runner('fixture',m=>{if(online&&!(dropAck&&m.type==='event'&&m.event.kind==='status'&&m.event.state==='request_receipt'&&m.event.detail?.phase==='approval_resolved'))receive(m);},{receiptPath:join(dir,'receipts.db'),start:o=>{
  emitters.set(o.sessionId,o.emit);
  return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},close(){},resolveApproval(id,allow,message,answers){const finish=()=>resolved.push({type:'approval_result',sessionId:o.sessionId,approvalId:id,allow,message,answers});if(delayApproval)return new Promise<void>(resolve=>{releaseApproval=()=>{finish();resolve()}});finish();}};
 }});
 const port:RunnerPort={get connected(){return online;},id:'fixture',engines:new Set([engine]),has:id=>online&&runner.snapshot().some(s=>s.sessionId===id),handle(cmd){
  sent.push(cmd);
  if(cmd.type==='approval_result'){
   // A separate DB connection must see the decision before transport observes it.
   const reader=new Store(join(dir,'desk.db'));try{assert.ok(reader.approvalDelivery(cmd.approvalId,cmd.sessionId));}finally{reader.database.close();}
   if(throwWrite){online=false;throw new Error('disconnected during write');}
   if(drop){online=false;return;}
  }
  runner.handle(cmd);
 }};
 const open=()=>{store=new Store(join(dir,'desk.db'));hub=new Hub(store,{skills:new SkillStore(join(dir,'skills')),graceMs:5,runner:listener=>{receive=listener;return port;}});};
 open();
 const hello=(atomic=false)=>{online=true;const report=()=>receive({type:'hello',runnerId:'fixture',host:'test',capabilities:{engines:[engine]},sessions:structuredClone(runner.snapshot())});if(atomic)hub.atomic(report);else report();};
 hello();const task=hub.compose(`@fixture:${dir} #${engine} #ask test`),sessionId=store!.latestSession(task.id)!.id;
 const emit=(m:RunnerToHub)=>emitters.get(sessionId)!(m);
 emit({type:'busy',sessionId,busy:true});
 return {get hub(){return hub!;},get store(){return store!;},taskId:task.id,sessionId,runner,resolved,sent,hello,emit,releaseApproval:()=>releaseApproval?.(),
  ask(id:string,permission?: import('../../shared/permissions.ts').PermissionRequest){emit({type:'approval_request',sessionId,approvalId:id,toolName:'Bash',input:{command:'git status'},permission});},
  restart(){online=false;hub.dispose();store.database.close();open();},
  drop(value=true){drop=value;},throwWrite(value=true){throwWrite=value;},dropAck(value=true){dropAck=value;},disconnect(){online=false;},
  close(){online=false;runner.shutdown();hub.dispose();store.database.close();rmSync(dir,{recursive:true,force:true});}};
}


const request={version:1,engine:'agy',method:'agy.run_command',supported:true,kind:'command',lifetime:'once',cwd:'/work',command:['git','status'],toolUseId:'tool'} as const;
const q=()=>({...request,command:[...request.command]});
function rule(f:ReturnType<typeof fixture>){const v=f.hub.permissionRules(f.taskId);return {...v,items:[{id:'test-rule',scope:'thread' as const,scopeId:f.taskId,engines:'*' as const,kind:'command' as const,runnerId:'fixture',target:'git status',match:'exact' as const,cwd:'/work'}]};}
test('new matching request is approved once with persisted proof; pending requests are not reevaluated',t=>{
 const f=fixture();t.after(()=>f.close());f.ask('old',q());
 f.hub.savePermissionRules(f.taskId,rule(f));assert.equal(f.resolved.length,0);
 f.hello();assert.equal(f.resolved.length,0);
 f.ask('new',q());assert.equal(f.store.getApproval('new')?.status,'allowed');assert.equal(f.resolved.length,1);
 const event=f.store.listEvents(f.taskId).find(e=>e.kind==='approval'&&(e.payload as any).whitelist);
 assert.equal((event?.payload as any).whitelist.rules[0].id,'test-rule');
 assert.equal(f.store.getApproval('old')?.status,'pending');
 f.hello();assert.equal(f.resolved.length,1);
});
test('rule save and current approval commit together, stale/insufficient rules roll back',t=>{
 const f=fixture();t.after(()=>f.close());f.ask('request',q());const rules=rule(f);
 assert.throws(()=>f.hub.savePermissionRules(f.taskId,{...rules,items:[{...rules.items[0],target:'git diff'}]},'request'),/전체/);
 assert.equal(f.hub.permissionRules(f.taskId).items.length,0);assert.equal(f.resolved.length,0);
 f.hub.savePermissionRules(f.taskId,rules,'request');assert.equal(f.resolved.length,1);
 assert.throws(()=>f.hub.savePermissionRules(f.taskId,rules),/다른 화면/);
});
test('granted decision survives removal and reconnect, later request asks again',t=>{
 const f=fixture();t.after(()=>f.close());f.hub.savePermissionRules(f.taskId,rule(f));f.drop();f.ask('granted',q());
 assert.equal(f.store.getApproval('granted')?.status,'allowed');
 const v=f.hub.permissionRules(f.taskId);f.hub.savePermissionRules(f.taskId,{...v,items:[]});
 f.restart();f.drop(false);f.hello();assert.equal(f.resolved.length,1);
 f.ask('later',q());assert.equal(f.store.getApproval('later')?.status,'pending');
});
test('unknown old runner metadata, other cwd and question stay manual',t=>{
 const f=fixture();t.after(()=>f.close());f.hub.savePermissionRules(f.taskId,rule(f));
 f.ask('legacy');f.ask('different',{...q(),cwd:'/else'});f.ask('unknown',{...q(),supported:false});assert.equal(f.resolved.length,0);
});

test('first request seen only on reconnect uses current rules, not a stale offline decision',t=>{
 const f=fixture();t.after(()=>f.close());f.disconnect();f.ask('offline',q());
 assert.equal(f.store.getApproval('offline'),undefined);
 f.hub.savePermissionRules(f.taskId,rule(f));f.hello();
 assert.equal(f.store.getApproval('offline')?.status,'allowed');assert.equal(f.resolved.length,1);
 f.hello();assert.equal(f.resolved.length,1);
});
test('expired approval prevents both rule save and delivery',t=>{
 const f=fixture();t.after(()=>f.close());f.ask('expires',q());const rules=rule(f);
 f.emit({type:'approval_cancelled',sessionId:f.sessionId,approvalId:'expires',reason:'expired'});
 assert.throws(()=>f.hub.savePermissionRules(f.taskId,rules,'expires'),/만료/);
 assert.equal(f.hub.permissionRules(f.taskId).items.length,0);assert.equal(f.resolved.length,0);
});

test('rule revision hint publishes only after commit and never after rollback',t=>{
 const f=fixture();t.after(()=>f.close());const hints:unknown[]=[];
 f.hub.bus.on('message',message=>{if(message.type==='permission_rules'){
   assert.equal(f.hub.permissionRules(f.taskId).revision,message.revision);
   hints.push(message);
 }});
 f.ask('request',q());const rules=rule(f);
 assert.throws(()=>f.hub.savePermissionRules(f.taskId,{...rules,items:[{...rules.items[0],target:'git diff'}]},'request'));
 assert.deepEqual(hints,[]);
 const saved=f.hub.savePermissionRules(f.taskId,rules);
 assert.deepEqual(hints,[{type:'permission_rules',revision:saved.revision}]);
 assert.throws(()=>f.hub.savePermissionRules(f.taskId,rules));assert.equal(hints.length,1);
});

test('tool rules and approval proof keep only hub-keyed digests; clients cannot forge digest-only rules',t=>{
 const f=fixture();t.after(()=>f.close());
 const input={secret:'private-rule-token',nested:{z:[1,null],a:true}};
 const request={version:1 as const,engine:'agy',method:'agy.tool',supported:true,kind:'tool' as const,lifetime:'once' as const,connection:'verified',tool:'lookup',input};
 f.ask('private',request);
 const approval=f.store.getApproval('private')!;assert.equal(approval.permission?.input,undefined);assert.ok(approval.permission?.inputDigest);
 const view=f.hub.permissionRules(f.taskId),base={id:'private-rule',scope:'thread' as const,scopeId:f.taskId,engines:'*' as const,kind:'tool' as const,runnerId:'fixture',target:'lookup',match:'exact' as const,connection:'verified'};
 assert.throws(()=>f.hub.savePermissionRules(f.taskId,{...view,items:[{...base,inputDigest:approval.permission!.inputDigest}]}),/새 입력/);
 const saved=f.hub.savePermissionRules(f.taskId,{...view,items:[{...base,inputDigest:approval.permission!.inputDigest}]},'private');
 assert.equal(f.resolved.length,1);assert.equal(JSON.stringify(saved).includes(input.secret),false);
 assert.equal(f.store.setting('permission_rules_v1')!.includes(input.secret),false);
 const proof=f.store.listEvents(f.taskId).find(e=>(e.payload as any).savedRules)!.payload as any;
 assert.equal(JSON.stringify(proof).includes(input.secret),false);assert.equal(proof.savedRules.rules[0].inputDigest,saved.items[0].inputDigest);
 const kept=f.hub.savePermissionRules(f.taskId,{...saved,items:[{...saved.items[0],scope:'hub',scopeId:'hub'}]});
 assert.equal(kept.items[0].inputDigest,saved.items[0].inputDigest);
 assert.throws(()=>f.hub.savePermissionRules(f.taskId,{...kept,items:[{...kept.items[0],inputDigest:'hmac-sha256:'+'a'.repeat(64)}]}),/새 입력/);
 const changed=f.hub.savePermissionRules(f.taskId,{...kept,items:[{...kept.items[0],input:{secret:'replacement'}}]});
 assert.notEqual(changed.items[0].inputDigest,kept.items[0].inputDigest);assert.equal(JSON.stringify(changed).includes('replacement'),false);
 f.ask('old-input',request);assert.equal(f.store.getApproval('old-input')?.status,'pending');
 f.ask('new-input',{...request,input:{secret:'replacement'}});assert.equal(f.store.getApproval('new-input')?.status,'allowed');
 f.hello();assert.equal(f.resolved.length,2,'reconnect compares freshly hashed request with stored digest and never repeats execution');
});

const mcpRegistration={key:'a'.repeat(64),fingerprint:'b'.repeat(64),generation:1,name:'fixture-mcp',source:'plugin' as const};
function mcpRequest(){return {version:1 as const,engine:'codex',method:'codex.mcp',supported:true,kind:'tool' as const,lifetime:'once' as const,connection:'test-connection',tool:'probe',input:{marker:'test'},mcp:{...mcpRegistration}};}
test('MCP connection consent is separate from one-shot approval and existing Whitelist',t=>{
 const f=fixture('codex');t.after(()=>f.close());
 const view=f.hub.permissionRules(f.taskId);
 f.hub.savePermissionRules(f.taskId,{...view,items:[{id:'mcp',scope:'hub',scopeId:'hub',runnerId:'fixture',engines:'*',kind:'tool',target:'probe',connection:'test-connection',match:'inputs'}]});
 f.ask('once',mcpRequest());assert.equal(f.resolved.length,0);
 f.hub.resolveApproval('once',true);f.ask('first-connection',mcpRequest());assert.equal(f.resolved.length,1);
 f.ask('old-ask',mcpRequest());
 f.hub.approveMcpConnection('first-connection',f.hub.mcpConnectionReview('first-connection'));assert.equal(f.resolved.length,2);assert.equal(f.store.getApproval('old-ask')?.status,'pending');
 f.ask('new-matched',mcpRequest());assert.equal(f.resolved.length,3);assert.equal(f.store.getApproval('new-matched')?.status,'allowed');
});
test('MCP auto waits for explicit connection consent, then resumes only original auto waiters',t=>{
 const f=fixture('codex');t.after(()=>f.close());f.ask('ask-waiter',mcpRequest());
 f.store.updateSession(f.sessionId,{permission_mode:'auto'});
 f.ask('auto-first',mcpRequest());f.ask('auto-second',mcpRequest());assert.equal(f.resolved.length,0);
 f.hub.approveMcpConnection('auto-first',f.hub.mcpConnectionReview('auto-first'));assert.deepEqual(f.resolved.map(x=>x.approvalId),['auto-first','auto-second']);
 assert.equal(f.store.getApproval('ask-waiter')?.status,'pending');
 f.ask('auto-new',mcpRequest());assert.equal(f.store.getApproval('auto-new')?.status,'allowed');
});
test('new MCP generation rejects stale connection approval without rolling back a newer observation',t=>{
 const f=fixture('codex');t.after(()=>f.close());f.ask('old',mcpRequest());
 const newer=mcpRequest();newer.mcp.generation=2;newer.mcp.fingerprint='c'.repeat(64);f.ask('new',newer);
 assert.throws(()=>f.hub.approveMcpConnection('old',f.hub.mcpConnectionReview('old')),/달라졌/);assert.equal(f.resolved.length,0);
 f.hub.approveMcpConnection('new',f.hub.mcpConnectionReview('new'));assert.equal(f.store.getApproval('new')?.status,'allowed');
 assert.equal(f.store.getApproval('old')?.status,'pending');
});
test('MCP connection consent rolls back if the selected request cannot be delivered',t=>{
 const f=fixture('codex');t.after(()=>f.close());f.store.updateSession(f.sessionId,{permission_mode:'auto'});f.ask('first',mcpRequest());
 f.disconnect();assert.throws(()=>f.hub.approveMcpConnection('first',f.hub.mcpConnectionReview('first')));
 f.hello();f.ask('next',mcpRequest());assert.equal(f.resolved.length,0);assert.equal(f.store.getApproval('next')?.status,'pending');
});
test('foreign-engine MCP evidence cannot establish or invalidate a connection observation',t=>{
 const f=fixture('codex');t.after(()=>f.close());f.ask('valid',mcpRequest());
 const foreign=mcpRequest();foreign.engine='claude';foreign.mcp.generation=99;f.ask('foreign',foreign);
 assert.equal(f.store.getApproval('foreign')?.permission,undefined);
 f.hub.approveMcpConnection('valid',f.hub.mcpConnectionReview('valid'));assert.equal(f.store.getApproval('valid')?.status,'allowed');
 assert.throws(()=>f.hub.approveMcpConnection('foreign',f.hub.mcpConnectionReview('foreign')));
});
test('a pending auto request switched to ask is not resumed by another connection consent',t=>{
 const f=fixture('codex');t.after(()=>f.close());f.store.updateSession(f.sessionId,{permission_mode:'auto'});
 f.ask('chosen',mcpRequest());f.ask('other',mcpRequest());f.store.updateSession(f.sessionId,{permission_mode:'default'});
 f.hub.approveMcpConnection('chosen',f.hub.mcpConnectionReview('chosen'));assert.deepEqual(f.resolved.map(x=>x.approvalId),['chosen']);assert.equal(f.store.getApproval('other')?.status,'pending');
});

test('AGY keeps its existing approval path and cannot establish MCP connection consent',t=>{
 const f=fixture();t.after(()=>f.close());f.ask('agy-mcp',{...mcpRequest(),engine:'agy'});
 assert.equal(f.store.getApproval('agy-mcp')?.permission,undefined);
 assert.throws(()=>f.hub.approveMcpConnection('agy-mcp',f.hub.mcpConnectionReview('agy-mcp')),/연결 요청/);
 f.hub.resolveApproval('agy-mcp',true);assert.equal(f.resolved.length,1);
});


test('MCP consent requires the displayed rules revision and preserves pending requests on change',t=>{
 const f=fixture('codex');t.after(()=>f.close());f.ask('review',mcpRequest());
 const review=f.hub.mcpConnectionReview('review');
 const rules=f.hub.permissionRules(f.taskId);
 f.hub.savePermissionRules(f.taskId,{...rules,items:[{id:'existing',scope:'hub',scopeId:'hub',runnerId:'fixture',engines:'*',kind:'tool',target:'probe',connection:'test-connection',match:'inputs'}]});
 assert.throws(()=>f.hub.approveMcpConnection('review',review),/최신 내용/);
 assert.equal(f.resolved.length,0);assert.equal(f.store.getApproval('review')?.status,'pending');
 const updated=f.hub.mcpConnectionReview('review');assert.deepEqual(updated.rules.map(r=>r.id),['existing']);
 f.hub.approveMcpConnection('review',updated);assert.equal(f.resolved.length,1);
});
test('MCP consent rejects a confirmation for another target generation',t=>{
 const f=fixture('codex');t.after(()=>f.close());f.ask('review',mcpRequest());
 const review=f.hub.mcpConnectionReview('review');
 assert.throws(()=>f.hub.approveMcpConnection('review',{...review,registration:{...review.registration,generation:2}}),/최신 내용/);
 assert.equal(f.resolved.length,0);assert.equal(f.store.getApproval('review')?.status,'pending');
});


test('revoking connection consent preserves Whitelist and requires a new explicit confirmation',t=>{
 const f=fixture('codex');t.after(()=>f.close());f.store.updateSession(f.sessionId,{permission_mode:'auto'});
 f.ask('initial',mcpRequest());f.hub.approveMcpConnection('initial',f.hub.mcpConnectionReview('initial'));
 const saved=f.hub.mcpConnections(f.taskId);assert.equal(saved.length,1);assert.equal(saved[0].state,'approved');
 f.hub.revokeMcpConnection(f.taskId,saved[0].registration.key,saved[0].registration.generation);
 assert.equal(f.hub.mcpConnections(f.taskId)[0].state,'required');
 f.ask('next',mcpRequest());assert.equal(f.store.getApproval('next')?.status,'pending');assert.equal(f.resolved.length,1);
});


test('workspace MCP review/confirmation routes validate snapshots and return only private existing rules',t=>{
 const f=fixture('codex');t.after(()=>f.close());f.ask('route',mcpRequest());
 const url=new URL('http://fixture/approvals/route/mcp-consent');
 const review=workspaceApi(f.hub,'GET',url);assert.equal(review.status,200);assert.equal(review.body.registration.key,mcpRegistration.key);
 assert.throws(()=>workspaceApi(f.hub,'POST',url,{}),/최신 내용/);
 const result=workspaceApi(f.hub,'POST',url,review.body);assert.equal(result.status,200);assert.equal(f.resolved.length,1);
 const connections=workspaceApi(f.hub,'GET',new URL(`http://fixture/tasks/${f.taskId}/mcp-consents`));assert.equal(connections.body[0].state,'approved');
 const revoked=workspaceApi(f.hub,'POST',new URL(`http://fixture/tasks/${f.taskId}/mcp-consents`),{key:mcpRegistration.key,generation:1});assert.equal(revoked.body[0].state,'required');
});


test('reviewed legacy Claude endpoint rules migrate without widening scope or deleting inputs',t=>{
 const f=fixture('claude');t.after(()=>f.close());
 const legacy='claude:mcp:sha256:'+'f'.repeat(64),request={...mcpRequest(),engine:'claude',mcp:{...mcpRegistration,legacyConnection:legacy}};
 const before=f.hub.permissionRules(f.taskId);
 f.hub.savePermissionRules(f.taskId,{...before,items:[{id:'old',scope:'thread',scopeId:f.taskId,runnerId:'fixture',engines:['claude'],kind:'tool',target:'probe',connection:legacy,match:'inputs'}]});
 f.ask('migration',request);const review=f.hub.mcpConnectionReview('migration');assert.equal(review.rules.length,1);
 f.hub.approveMcpConnection('migration',review);
 const rules=f.hub.permissionRules(f.taskId);assert.equal(rules.items[0].connection,request.connection);assert.equal(rules.items[0].scope,'thread');assert.equal(rules.items[0].id,'old');
 f.ask('after',request);assert.equal(f.store.getApproval('after')?.status,'allowed');
});


test('runner keeps delivery until async revalidation and late cancellation is visible without revoking consent',async t=>{
 const f=fixture('codex',true);t.after(()=>f.close());f.ask('async',mcpRequest());
 f.hub.approveMcpConnection('async',f.hub.mcpConnectionReview('async'));
 assert.ok(f.store.approvalDelivery('async',f.sessionId));
 assert.ok(f.runner.snapshot()[0].approvals.some(a=>a.approvalId==='async'));
 f.emit({type:'approval_cancelled',sessionId:f.sessionId,approvalId:'async'});
 f.releaseApproval();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.store.getApproval('async')?.status,'cancelled');assert.equal(f.store.approvalDelivery('async',f.sessionId),undefined);
 assert.equal(f.hub.mcpConnections(f.taskId)[0].state,'approved');
});


test('first MCP approval can explicitly confirm connection and save a Whitelist rule atomically',t=>{
 const f=fixture('codex');t.after(()=>f.close());f.ask('combined',mcpRequest());
 const view=f.hub.permissionRules(f.taskId),review=f.hub.mcpConnectionReview('combined');
 const input={...view,items:[{id:'combined-rule',scope:'thread',scopeId:f.taskId,runnerId:'fixture',engines:['codex'],kind:'tool',target:'probe',match:'inputs',connection:'test-connection'}]};
 assert.throws(()=>f.hub.savePermissionRules(f.taskId,{...input,items:[]},'combined',review),/현재 요청/);
 assert.equal(f.hub.mcpConnections(f.taskId)[0].state,'required');assert.equal(f.resolved.length,0);
 f.hub.savePermissionRules(f.taskId,input,'combined',review);assert.equal(f.resolved.length,1);assert.equal(f.hub.mcpConnections(f.taskId)[0].state,'approved');
 f.ask('after-combined',mcpRequest());assert.equal(f.store.getApproval('after-combined')?.status,'allowed');
});

test('AGY auto saves the rule for this approval but only ask reuses it', t => {
 const f=fixture(); t.after(()=>f.close());
 f.store.updateSession(f.sessionId,{permission_mode:'auto'});
 const path=join(process.cwd(),'package.json');
 const edit=()=>agyPermission({name:'edit_file',rawInput:{Path:path,Target:'before',Replacement:'after'}});
 f.ask('first',edit());
 const view=f.hub.permissionRules(f.taskId);
 f.hub.savePermissionRules(f.taskId,{...view,items:[{id:'file',scope:'thread',scopeId:f.taskId,
   engines:['agy'],kind:'file',runnerId:'fixture',target:path,match:'exact',action:'write'}]},'first');
 assert.equal(f.store.getApproval('first')?.status,'allowed');
 f.ask('auto-again',edit());
 assert.equal(f.store.getApproval('auto-again')?.status,'pending');
 f.store.updateSession(f.sessionId,{permission_mode:'default'});
 f.ask('ask-again',edit());
 f.ask('read',agyPermission({name:'read_file',rawInput:{Path:path}}));
 assert.equal(f.store.getApproval('ask-again')?.status,'allowed');
 assert.equal(f.store.getApproval('read')?.status,'pending');
 assert.deepEqual(f.resolved.map(r=>r.approvalId),['first','ask-again']);
});

test('AGY recognizes an explicit filesystem root as a command directory',()=>{
 const result=agyPermission({name:'run_command',rawInput:{CommandLine:'pwd',Cwd:'/'}});
 assert.equal(result.supported,true);
 assert.equal(result.cwd,'/');
});

test('AGY does not approve conflicting ACP actions or extra paths',()=>{
 const path=join(process.cwd(),'package.json');
 const read={name:'read_file',kind:'read',rawInput:{Path:path},locations:[{path}]};
 assert.equal(agyPermission(read).supported,true);
 for(const patch of [{kind:'edit'},{locations:[{path},{path:'/other'}]},{locations:[null]},{args:{Path:'/other'}}])
   assert.equal(agyPermission({...read,...patch}).supported,false);
});

test('AGY command locations tolerate a single trailing slash only on folders',()=>{
 const cwd=process.cwd();
 const call={name:'run_command',rawInput:{CommandLine:'pwd',Cwd:cwd+'/'},locations:[{path:cwd}]};
 assert.equal(agyPermission(call).cwd,cwd);
 assert.equal(agyPermission({...call,locations:[{path:cwd+'//'}]}).supported,false);
 assert.equal(agyPermission({name:'write_file',rawInput:{Path:cwd+'/new.txt/'}}).supported,false);
});

test('preexisting slash variants remain editable but new duplicate rules are rejected',t=>{
 const f=fixture();t.after(()=>f.close());
 const original=rule(f).items[0];
 const pair=[original,{...original,id:'legacy',cwd:'/work/'}];
 f.store.setSetting('permission_rules_v1',JSON.stringify({revision:'legacy',items:pair}));
 const view=f.hub.permissionRules(f.taskId);
 const saved=f.hub.savePermissionRules(f.taskId,view);
 assert.deepEqual(saved.items.map(r=>r.id),['test-rule','legacy']);
 for(const items of [saved.items,[...saved.items].reverse()]){
   const duplicate={...original,id:'new',cwd:'/work/'};
   for(const next of [[duplicate,...items],[...items,duplicate]])
     assert.throws(()=>f.hub.savePermissionRules(f.taskId,{...saved,items:next}),/중복/);
 }
 const updated=f.hub.savePermissionRules(f.taskId,{...saved,items:[saved.items[0]]});
 assert.equal(updated.items.length,1);
});

test('AGY file rules require all ACP diffs to agree with the requested write',t=>{
 const f=fixture(); t.after(()=>f.close());
 const path=join(process.cwd(),'package.json');
 const call={name:'edit_file',kind:'edit',rawInput:{Path:path,Target:'before',Replacement:'after'}};
 const diff={type:'diff',path,oldText:'before',newText:'after'};
 const note={type:'content',content:{type:'text',text:'preview'}};
 const view=f.hub.permissionRules(f.taskId);
 f.hub.savePermissionRules(f.taskId,{...view,items:[{id:'file',scope:'thread',scopeId:f.taskId,
   engines:'*',kind:'file',runnerId:'fixture',target:path,match:'exact',action:'write'}]});
 const check=(id:string,content:unknown)=>{
   f.emit({type:'approval_request',sessionId:f.sessionId,approvalId:id,toolName:call.name,input:call.rawInput,
     permission:agyPermission({...call,content,toolCallId:id})});
   return f.store.getApproval(id)?.status;
 };
 assert.equal(check('same',[note,diff]),'allowed');
 assert.equal(check('conflict',[diff,{...diff,path:join(process.cwd(),'README.md')}]),'pending');
 for(const content of [[{type:'diff'}],diff])
   assert.equal(agyPermission({...call,content}).supported,false);
 assert.equal(agyPermission({name:'read_file',rawInput:{Path:path},content:[diff]}).supported,false);
});

const approvals=(f:ReturnType<typeof fixture>,id:string)=>f.store.listEvents(f.taskId).filter(e=>e.kind==='approval'&&(e.payload as any).approvalId===id).map(e=>e.payload as any);
const askMcp=(f:ReturnType<typeof fixture>,id:string,permission=mcpRequest() as import('../../shared/permissions.ts').PermissionRequest)=>
 f.emit({type:'approval_request',sessionId:f.sessionId,approvalId:id,toolName:'mcp__fixture-mcp',input:{message:'Allow?'},permission});
const granted={name:'fixture-mcp',source:'plugin',generation:1,tool:'probe'};

test('records separate a click, a consent reuse and a rule, and keep the mode the request arrived in',t=>{
 const f=fixture('codex');t.after(()=>f.close());f.store.updateSession(f.sessionId,{permission_mode:'auto'});
 askMcp(f,'clicked');askMcp(f,'waiting',{...mcpRequest(),tool:'delete_all',toolUseId:'call-2'});
 f.hub.approveMcpConnection('clicked',f.hub.mcpConnectionReview('clicked'));
 const [arrived,clicked]=approvals(f,'clicked');
 assert.equal(arrived.mode,'auto');assert.equal(clicked.decision,'allowed');
 assert.equal(clicked.mcpConsent,undefined);assert.equal(clicked.whitelist,undefined);
 const resumed=approvals(f,'waiting').at(-1);
 assert.deepEqual(resumed.mcpConsent,{...granted,tool:'delete_all'});assert.equal(resumed.toolUseId,'call-2');
 askMcp(f,'later',{...mcpRequest(),toolUseId:'call-3'});
 const later=approvals(f,'later');assert.equal(later.length,1);
 assert.deepEqual(later[0].mcpConsent,granted);assert.equal(later[0].mode,'auto');assert.equal(later[0].toolUseId,'call-3');assert.equal(later[0].whitelist,undefined);
 f.store.updateSession(f.sessionId,{permission_mode:'default'});askMcp(f,'asked');
 assert.equal(approvals(f,'asked')[0].mode,'default');
 // AGY's real cards name every MCP call `call_mcp_tool`.
 f.emit({type:'approval_request',sessionId:f.sessionId,approvalId:'agy',toolName:'call_mcp_tool',input:{}});
 assert.equal(approvals(f,'agy')[0].mode,'default');
 f.ask('command',q());assert.equal('mode' in approvals(f,'command')[0],false,'only MCP requests record a mode');
});
test('saving a rule from a card is a direct approval; only its reuse is a Whitelist grant',t=>{
 const f=fixture('codex');t.after(()=>f.close());askMcp(f,'saved');
 const view=f.hub.permissionRules(f.taskId);
 f.hub.savePermissionRules(f.taskId,{...view,items:[{id:'rule',scope:'thread',scopeId:f.taskId,runnerId:'fixture',engines:'*',kind:'tool',target:'probe',match:'inputs',connection:'test-connection'}]},'saved',f.hub.mcpConnectionReview('saved'));
 const saved=approvals(f,'saved').at(-1);
 assert.equal(saved.whitelist,undefined);assert.equal(saved.savedRules.rules[0].id,'rule');
 askMcp(f,'reused');const [reused]=approvals(f,'reused');
 assert.equal(reused.whitelist.rules[0].id,'rule');assert.equal(reused.savedRules,undefined);assert.equal(reused.mode,'default');
});
test('the recorded mode does not stop a reconnecting runner from receiving an earlier decision',t=>{
 const f=fixture('codex');t.after(()=>f.close());f.store.updateSession(f.sessionId,{permission_mode:'auto'});askMcp(f,'kept');
 f.throwWrite();f.hub.resolveApproval('kept',true);assert.equal(f.resolved.length,0);
 f.throwWrite(false);f.hello();
 assert.deepEqual(f.resolved.map(r=>r.approvalId),['kept']);
 assert.equal(JSON.stringify(f.store.getApproval('kept')?.permission).includes('"mode"'),false);
});
