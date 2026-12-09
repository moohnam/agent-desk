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

function fixture() {
 const dir=mkdtempSync(join(tmpdir(),'desk-approval-reconnect-'));
 let hub!:Hub,store!:Store,receive!:RunnerMessageListener,online=false,drop=false,throwWrite=false,dropAck=false;
 const emitters=new Map<string,(m:RunnerToHub)=>void>();
 const resolved:Extract<HubToRunner,{type:'approval_result'}>[]=[];
 const sent:HubToRunner[]=[];
 const runner=new Runner('fixture',m=>{if(online&&!(dropAck&&m.type==='event'&&m.event.kind==='status'&&m.event.state==='request_receipt'&&m.event.detail?.phase==='approval_resolved'))receive(m);},{receiptPath:join(dir,'receipts.db'),start:o=>{
  emitters.set(o.sessionId,o.emit);
  return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},close(){},resolveApproval(id,allow,message,answers){resolved.push({type:'approval_result',sessionId:o.sessionId,approvalId:id,allow,message,answers});}};
 }});
 const port:RunnerPort={get connected(){return online;},id:'fixture',engines:new Set(['agy']),has:id=>online&&runner.snapshot().some(s=>s.sessionId===id),handle(cmd){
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
 const hello=(atomic=false)=>{online=true;const report=()=>receive({type:'hello',runnerId:'fixture',host:'test',capabilities:{engines:['agy']},sessions:structuredClone(runner.snapshot())});if(atomic)hub.atomic(report);else report();};
 hello();const task=hub.compose(`@fixture:${dir} #agy #ask test`),sessionId=store!.latestSession(task.id)!.id;
 const emit=(m:RunnerToHub)=>emitters.get(sessionId)!(m);
 emit({type:'busy',sessionId,busy:true});
 return {get hub(){return hub!;},get store(){return store!;},taskId:task.id,sessionId,runner,resolved,sent,hello,emit,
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
 const proof=f.store.listEvents(f.taskId).find(e=>(e.payload as any).whitelist)!.payload as any;
 assert.equal(JSON.stringify(proof).includes(input.secret),false);assert.equal(proof.whitelist.rules[0].inputDigest,saved.items[0].inputDigest);
 const kept=f.hub.savePermissionRules(f.taskId,{...saved,items:[{...saved.items[0],scope:'hub',scopeId:'hub'}]});
 assert.equal(kept.items[0].inputDigest,saved.items[0].inputDigest);
 assert.throws(()=>f.hub.savePermissionRules(f.taskId,{...kept,items:[{...kept.items[0],inputDigest:'hmac-sha256:'+'a'.repeat(64)}]}),/새 입력/);
 const changed=f.hub.savePermissionRules(f.taskId,{...kept,items:[{...kept.items[0],input:{secret:'replacement'}}]});
 assert.notEqual(changed.items[0].inputDigest,kept.items[0].inputDigest);assert.equal(JSON.stringify(changed).includes('replacement'),false);
 f.ask('old-input',request);assert.equal(f.store.getApproval('old-input')?.status,'pending');
 f.ask('new-input',{...request,input:{secret:'replacement'}});assert.equal(f.store.getApproval('new-input')?.status,'allowed');
 f.hello();assert.equal(f.resolved.length,2,'reconnect compares freshly hashed request with stored digest and never repeats execution');
});
