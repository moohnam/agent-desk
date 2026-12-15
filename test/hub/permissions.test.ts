import {Store} from '../../hub/src/db.ts';
import {permissionInputDigest,privatePermissionRequest,readPermissionRules,migratePermissionInputs} from '../../hub/src/permissions.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,symlinkSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {matchingRules,validateRule,canonicalInput,simpleCommand,type PermissionRequest,type PermissionRule} from '../../shared/permissions.ts';
import {normalizePermission} from '../../hub/src/runner/permission-request.ts';
const context={engine:'codex',runnerId:'runner',taskId:'thread',projectId:'project'};
const command:PermissionRequest={version:1,engine:'codex',supported:true,method:'codex.command',kind:'command',lifetime:'once',command:['git','status'],cwd:'/work'};
const rule:PermissionRule={id:'r',scope:'thread',scopeId:'thread',runnerId:'runner',engines:'*',kind:'command',target:'git status',cwd:'/work',match:'exact'};
test('scope union, engine/runner separation and exact arguments',()=>{
 assert.equal(matchingRules(command,[rule],context).length,1);
 for(const patch of [{taskId:'fork'},{projectId:'other',taskId:'other'},{engine:'agy'},{runnerId:'other'}])assert.equal(matchingRules(command,[rule],{...context,...patch}).length,0);
 assert.equal(matchingRules(command,[{...rule,scope:'project',scopeId:'project'}],{...context,taskId:'another'}).length,1);
 assert.equal(matchingRules(command,[{...rule,scope:'hub',scopeId:'hub'}],{...context,taskId:'another',projectId:'another'}).length,1);
 assert.equal(matchingRules({...command,command:['git','status','--short']},[rule],context).length,0);
 assert.equal(matchingRules({...command,command:['git','status','--short']},[{...rule,match:'arguments'}],context).length,1);
 assert.equal(matchingRules({...command,cwd:'/other'},[rule],context).length,0);
 assert.equal(matchingRules(command,[{...rule,engines:['claude']}],context).length,0);
});
test('compound, substitutions, quoted and missing command context remain manual',()=>{
 for(const text of ['git status; rm a','git status | cat','echo $(x)','echo "x"','echo a\nb','FOO=1 x'])assert.equal(simpleCommand(text),undefined,text);
 assert.equal(normalizePermission('codex','codex.command',{command:'git status'}).supported,false);
});
test('files require every action and target, turn permissions cannot use one-call rules',()=>{
 const q:PermissionRequest={...command,kind:'turn',lifetime:'turn',targets:[{path:'/work',action:'write',tree:true},{path:'/work',action:'delete',tree:true}]};
 const r:PermissionRule={...rule,kind:'turn',target:'/work',action:'write',match:'tree'};
 assert.equal(matchingRules(q,[r],context).length,0);
 assert.equal(matchingRules(q,[r,{...r,id:'delete',action:'delete'}],context).length,2);
 assert.equal(matchingRules(q,[{...r,kind:'file'},{...r,id:'delete',kind:'file',action:'delete'}],context).length,0);
 assert.equal(matchingRules({...q,targets:[{path:'/workspace',action:'write'}]},[r],context).length,0);
 assert.equal(matchingRules(q,[{...r,match:'exact'}],context).length,0);
});
test('tool input is structural, connection-specific, and cannot satisfy command requests',t=>{
 const store=new Store(':memory:');t.after(()=>store.database.close());
 const q:PermissionRequest={...command,kind:'tool',connection:'verified-connection',tool:'search',inputDigest:permissionInputDigest(store,{b:2,a:1})};
 const r:PermissionRule={...rule,kind:'tool',target:'search',connection:'verified-connection',inputDigest:permissionInputDigest(store,{a:1,b:2})};
 assert.equal(matchingRules(q,[r],context).length,1);
 assert.equal(matchingRules({...q,connection:'other'},[r],context).length,0);
 assert.equal(matchingRules({...q,inputDigest:permissionInputDigest(store,{a:'1',b:2})},[r],context).length,0);
 assert.equal(matchingRules(command,[{...r,match:'connection'}],context).length,0);
 assert.equal(canonicalInput({b:2,a:1}),canonicalInput({a:1,b:2}));
 assert.throws(()=>validateRule({...rule,id:123}));
});
test('actual host paths, missing targets, native scope widening and unknown profiles are conservative',t=>{
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-permission-')));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 writeFileSync(join(dir,'file'),'test');symlinkSync(join(dir,'file'),join(dir,'link'));
 assert.equal(normalizePermission('claude','claude.Read',{file_path:join(dir,'file')}).supported,true);
 assert.equal(normalizePermission('claude','claude.Read',{file_path:join(dir,'link')}).supported,false);
 assert.equal(normalizePermission('claude','claude.Write',{file_path:join(dir,'new')}).supported,true);
 assert.equal(normalizePermission('claude','claude.Write',{file_path:join(dir,'new'),suppressAlwaysAllowRule:true}).supported,false);
 assert.equal(normalizePermission('codex','codex.files',{grantRoot:dir,changes:[{path:join(dir,'file'),kind:'update'}]}).supported,false);
 const turn=normalizePermission('codex','codex.permissions',{permissions:{fileSystem:{write:[dir]}}});
 assert.equal(turn.supported,true);assert.deepEqual(turn.targets?.map(t=>t.action),['write','read','delete']);
 for(const permissions of [{network:{enabled:true},fileSystem:{read:[dir]}},{fileSystem:{read:[dir],entries:[]}}])assert.equal(normalizePermission('codex','codex.permissions',{permissions}).supported,false);
 for(const engine of ['claude','codex','agy'])assert.equal(normalizePermission(engine,engine+'.AskUserQuestion',{}).supported,false);
});

test('manual command diagnostics preserve the reason without copying restricted context',()=>{
 const fields={blockedPath:'blocked_path',suppressAlwaysAllowRule:'persistent_rule_disabled',networkApprovalContext:'network_permission',environmentId:'execution_environment',kind:'non_command_request'};
 for(const [field,code] of Object.entries(fields)){
  const result=normalizePermission('codex','codex.command',{command:'git status',cwd:process.cwd(),[field]:'secret-context'});
  assert.equal(result.supported,false);assert.equal(result.reasonCode,code);assert.equal(JSON.stringify(result).includes('secret-context'),false);
 }
 assert.equal(normalizePermission('codex','codex.command',{command:'git status && echo yes',cwd:process.cwd()}).reasonCode,'command_syntax');
 assert.equal(normalizePermission('codex','codex.command',{command:'git status'}).reasonCode,'unverified_cwd');
});

test('legacy rules and proof inputs migrate once without rewriting original approval records',t=>{
 const store=new Store(':memory:');t.after(()=>store.database.close());
 const input={token:'legacy-private-token',order:[1,null,'1']};
 const legacy={...rule,kind:'tool' as const,connection:'connection',target:'tool',input};
 store.setSetting('permission_rules_v1',JSON.stringify({revision:'legacy',items:[legacy]}));
 store.database.prepare("INSERT INTO event(session_id,task_id,ts,kind,payload_json) VALUES ('session','thread','now','approval',?)").run(JSON.stringify({input,whitelist:{rules:[legacy],revision:'legacy',at:'now'}}));
 store.database.prepare("INSERT INTO approval VALUES ('approval','session','thread','tool',?,'pending','now')").run(JSON.stringify(input));
 store.setApprovalPermission('approval',{version:1,engine:'codex',method:'codex.tool',supported:true,kind:'tool',lifetime:'once',connection:'connection',tool:'tool',input});
 const migrated=readPermissionRules(store);assert.equal(migrated.revision,'legacy');
 assert.equal(JSON.stringify(migrated).includes('legacy-private-token'),false);
 assert.equal(migrated.items[0].inputDigest,permissionInputDigest(store,input));
 const event=store.database.prepare('SELECT payload_json FROM event').get() as {payload_json:string};const payload=JSON.parse(event.payload_json);
 assert.deepEqual(payload.input,input);assert.equal(JSON.stringify(payload.whitelist).includes('legacy-private-token'),false);
 assert.deepEqual(store.getApproval('approval')?.input,input);
 assert.equal(store.approvalPermission('approval')?.input,undefined);
 assert.equal(store.approvalPermission('approval')?.inputDigest,migrated.items[0].inputDigest);
 const key=store.setting('permission_input_hmac_v1');migratePermissionInputs(store);assert.equal(store.setting('permission_input_hmac_v1'),key);
 const other=new Store(':memory:');try{assert.notEqual(permissionInputDigest(other,input),migrated.items[0].inputDigest);}finally{other.database.close();}
 assert.equal(privatePermissionRequest(store,{...store.approvalPermission('approval')})?.supported,false,'runner cannot substitute a digest for original input');
 store.setSetting('permission_input_hmac_v1','corrupt');assert.throws(()=>permissionInputDigest(store,input),/비교 키/);
});

test('Codex local execution IDs use runner paths and existing rules, not the hub location',t=>{
 const cwd=realpathSync(mkdtempSync(join(tmpdir(),'desk-local-environment-')));t.after(()=>rmSync(cwd,{recursive:true,force:true}));
 const localRule={...rule,cwd};
 for(const environmentId of [undefined,null,'local']){
  const q=normalizePermission('codex','codex.command',{environmentId,command:'git status',cwd});
  assert.equal(q.supported,true);assert.equal(matchingRules(q,[localRule],context).length,1);
  assert.equal(matchingRules(q,[localRule],{...context,runnerId:'another-runner'}).length,0);
  assert.equal(normalizePermission('codex','codex.permissions',{environmentId,permissions:{fileSystem:{read:[cwd]}}}).supported,true);
 }
 for(const environmentId of ['remote','ws20','localhost','LOCAL','local ', '',false,0,{}]){
  for(const method of ['codex.command','codex.permissions']){
   const q=normalizePermission('codex',method,{environmentId,command:'git status',cwd,permissions:{fileSystem:{read:[cwd]}}});
   assert.equal(q.supported,false,JSON.stringify({environmentId,method}));
   assert.equal(q.reasonCode,'execution_environment');assert.equal(matchingRules(q,[localRule],context).length,0);
  }
 }
});

test('Codex local IDs do not bypass syntax, path, explicit confirmation or permission-profile checks',()=>{
 const p={environmentId:'local',command:'git status',cwd:process.cwd()};
 for(const patch of [{command:'git status; echo ok'},{cwd:'relative/path'},{matchedAskRule:true},{defaultToNo:true},{blockedPath:'/blocked'},{suppressAlwaysAllowRule:true},{networkApprovalContext:{}},{kind:'humanCommand'}])
  assert.equal(normalizePermission('codex','codex.command',{...p,...patch}).supported,false,JSON.stringify(patch));
 for(const permissions of [{network:{enabled:true},fileSystem:{read:[process.cwd()]}},{fileSystem:{read:['relative']}},{fileSystem:{read:[process.cwd()],unknown:true}}])
  assert.equal(normalizePermission('codex','codex.permissions',{environmentId:'local',permissions}).supported,false);
 for(const [engine,method] of [['claude','claude.Bash'],['agy','agy.run_command']])assert.equal(normalizePermission(engine,method,p).supported,false);
});


test('command rules never cover a separate additional-permission overlay',()=>{
 const cwd=process.cwd(),localRule={...rule,cwd};
 for(const environmentId of [undefined,null,'local']){
  for(const additionalPermissions of [{network:null,fileSystem:{read:[cwd],write:null}},{network:{enabled:true},fileSystem:null},{}]){
   const q=normalizePermission('codex','codex.command',{environmentId,command:'git status',cwd,additionalPermissions});
   assert.equal(q.supported,false);assert.equal(q.reasonCode,'additional_permissions');
   assert.equal(matchingRules(q,[localRule],context).length,0);
  }
  assert.equal(normalizePermission('codex','codex.command',{environmentId,command:'git status',cwd,additionalPermissions:null}).supported,true);
 }
});

test('command rules ignore one final directory slash without weakening path checks', t => {
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-cwd-')));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 writeFileSync(join(dir,'file'),'test');
 symlinkSync(dir,join(dir,'link'));
 assert.equal(validateRule({...rule,cwd:dir+'/'}).cwd,dir);
 assert.equal(validateRule({...rule,cwd:'/'}).cwd,'/');
 for(const [engine,method] of [['agy','agy.run_command'],['codex','codex.command'],['claude','claude.Bash']]){
   const request=(cwd:string)=>normalizePermission(engine,method,{command:'git status',cwd});
   assert.equal(request(dir+'/').cwd,dir);
   for(const cwd of [dir,dir+'/']){
     assert.equal(matchingRules(request(cwd),[{...rule,cwd:dir+'/'}],{...context,engine}).length,1);
     assert.equal(matchingRules(request(cwd),[{...rule,cwd:dir+'2'}],{...context,engine}).length,0);
   }
   for(const suffix of ['//','/../','/link/','/file/','/missing/'])
     assert.equal(request(dir+suffix).supported,false,engine+suffix);
 }
});
