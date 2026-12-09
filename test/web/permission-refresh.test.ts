import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import {splitId,scopeId} from '../../web/src/federation.ts';

test('revision hints use the owning hub, skip unchanged revisions and refresh after reconnect',()=>{
 const source=readFileSync(new URL('../../web/src/permissionRefresh.ts',import.meta.url),'utf8');
 const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 let opened='',closed=false,refreshes=0,revision='one';const stream:any={close(){closed=true;}};
 const context={exports:{} as any,require:(name:string)=>name==='./federation.ts'?{splitId}:{openSourceStream:(source:string)=>{opened=source;return stream;}}};
 runInNewContext(code,context);
 const stop=context.exports.subscribePermissionRules(scopeId('owner','thread'),()=>revision,()=>refreshes++);
 assert.equal(opened,'owner');assert.notEqual(scopeId('owner','thread'),scopeId('other','thread'));
 stream.onopen();assert.equal(refreshes,0);
 for(const value of ['{','{}',JSON.stringify({type:'permission_rules',revision:'one'}),JSON.stringify({type:'permission_rules',revision:3})])stream.onmessage({data:value});
 assert.equal(refreshes,0);
 stream.onmessage({data:JSON.stringify({type:'permission_rules',revision:'two'})});assert.equal(refreshes,1);
 revision='two';stream.onmessage({data:JSON.stringify({type:'permission_rules',revision:'two'})});assert.equal(refreshes,1);
 stream.onerror();stream.onopen();stream.onopen();assert.equal(refreshes,2);stop();assert.equal(closed,true);
});
