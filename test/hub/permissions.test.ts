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
test('tool input is structural, connection-specific, and cannot satisfy command requests',()=>{
 const q:PermissionRequest={...command,kind:'tool',connection:'verified-connection',tool:'search',input:{b:2,a:1}};
 const r:PermissionRule={...rule,kind:'tool',target:'search',connection:'verified-connection',input:{a:1,b:2}};
 assert.equal(matchingRules(q,[r],context).length,1);
 assert.equal(matchingRules({...q,connection:'other'},[r],context).length,0);
 assert.equal(matchingRules({...q,input:{a:'1',b:2}},[r],context).length,0);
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
