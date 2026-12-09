import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync,unlinkSync} from 'node:fs';
import {opendir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PathCompletion} from '../../hub/src/runner/path-completion.ts';
import {SharedRuntime} from '../../hub/src/runner/shared-runtime.ts';
import {workspaceApi} from '../../hub/src/workspace-api.ts';
import {setTimeout as delay} from 'node:timers/promises';
import {checkHubToRunner,checkRunnerToHub} from '../../shared/protocol.ts';

test('path listing filters directories, keeps names, and refreshes changed directory cache',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-paths-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 mkdirSync(join(root,'src'));writeFileSync(join(root,'sample file.ts'),'x');writeFileSync(join(root,'.env'),'secret');
 const paths=new PathCompletion();
 const request={directory:root+'/',prefix:'s',directoriesOnly:false};
 assert.deepEqual((await paths.read(request)).entries,[{name:'src',directory:true},{name:'sample file.ts',directory:false}]);
 assert.deepEqual((await paths.read({...request,directoriesOnly:true})).entries,[{name:'src',directory:true}]);
 assert.deepEqual((await paths.read({...request,prefix:'.'})).entries,[{name:'.env',directory:false}]);
 writeFileSync(join(root,'second.ts'),'y');
 assert.ok((await paths.read(request)).entries.some(e=>e.name==='second.ts'));
 await assert.rejects(paths.read({...request,directory:'relative'}));
 assert.equal(typeof checkHubToRunner({type:'path_completion',sessionId:'r',request,expiresAt:Date.now()+1000}),'object');
 assert.equal(typeof checkRunnerToHub({type:'path_completion',sessionId:'r',report:{requestId:'r',entries:[{name:'../escape',directory:true}]}}),'string');
});

test('Unicode prefixes match canonical equivalents and preserve filesystem names',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-path-unicode-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const paths=new PathCompletion();
 for(const form of ['NFD','NFC'] as const){
  await t.test(`${form} names with ${form==='NFD'?'NFC':'NFD'} prefixes`,async()=>{
   const listing=join(root,form);mkdirSync(listing);
   mkdirSync(join(listing,'한글폴더'.normalize(form)));
   writeFileSync(join(listing,'한글파일.txt'.normalize(form)),'x');
   const expected=[];
   for await(const entry of await opendir(listing))expected.push({name:entry.name,directory:entry.isDirectory()});
   expected.sort((a,b)=>Number(b.directory)-Number(a.directory)||a.name.localeCompare(b.name));
   const request={directory:listing,prefix:'한'.normalize(form==='NFD'?'NFC':'NFD'),directoriesOnly:false};
   assert.deepEqual((await paths.read(request)).entries,expected);
   assert.deepEqual((await paths.read({...request,directoriesOnly:true})).entries,expected.filter(entry=>entry.directory));
  });
 }
});

test('shared runner lists its filesystem through workspace API and result polling', {timeout:15000},async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-shared-paths-'));
 const runtime=new SharedRuntime(join(root,'runtime'),'test@paths',{autoStart:false});
 t.after(()=>{runtime.close();rmSync(root,{recursive:true,force:true});});
 mkdirSync(join(root,'folder'));runtime.exchange();
 for(const directory of [root+'/',`test@paths:${root}/`]){
  const accepted=workspaceApi(runtime.hub,'POST',new URL('http://fixture/path-completions'),{directory,prefix:'fol',directoriesOnly:true});
  runtime.hub.remotes.acceptPaths({requestId:accepted.body.requestId,entries:[{name:"wrong-peer",directory:true}]},"another-runner");
  assert.ok("pending" in runtime.hub.remotes.pathResult(accepted.body.requestId));
  let report;
  for(let n=0;n<100;n++){
   runtime.exchange();
   report=workspaceApi(runtime.hub,'GET',new URL(`http://fixture/path-completions/${accepted.body.requestId}`)).body;
   if(!report.pending)break;
   await delay(5);
  }
  assert.equal(report.error,undefined);
  assert.deepEqual(report.entries,[{name:'folder',directory:true}]);
 }
 runtime.hub.remotes.pathsHello(runtime.hub.remotes.list()[0].id,false);
 assert.throws(()=>workspaceApi(runtime.hub,'POST',new URL('http://fixture/path-completions'),{directory:root,prefix:'',directoriesOnly:true}),/업데이트/);
});


test('cached symbolic links follow target changes and listings remain bounded',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-path-links-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const target=join(root,'target'),listing=join(root,'listing');mkdirSync(listing);mkdirSync(target);
 symlinkSync(target,join(listing,'link'));
 const paths=new PathCompletion(),request={directory:listing,prefix:'',directoriesOnly:true};
 assert.deepEqual((await paths.read(request)).entries,[{name:'link',directory:true}]);
 rmSync(target,{recursive:true});writeFileSync(target,'file');
 assert.deepEqual((await paths.read(request)).entries,[]);
 assert.deepEqual((await paths.read({...request,directoriesOnly:false})).entries,[{name:'link',directory:false}]);
 unlinkSync(target);
 assert.deepEqual((await paths.read({...request,directoriesOnly:false})).entries,[]);
 for(let i=0;i<105;i++)writeFileSync(join(listing,`file-${i}`),'');
 const result=await paths.read({...request,directoriesOnly:false});
 assert.equal(result.entries.length,100);assert.equal(result.truncated,true);
});


test('completed path results remain readable without consuming pending request capacity',t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-path-cap-'));
 const runtime=new SharedRuntime(join(root,'runtime'),'test@paths',{autoStart:false});
 t.after(()=>{runtime.close();rmSync(root,{recursive:true,force:true});});runtime.exchange();
 const runner=runtime.hub.remotes.list()[0].id;
 const post=()=>workspaceApi(runtime.hub,'POST',new URL('http://fixture/path-completions'),{directory:root,prefix:'',directoriesOnly:true}).body.requestId as string;
 const get=(id:string)=>workspaceApi(runtime.hub,'GET',new URL(`http://fixture/path-completions/${id}`)).body;
 const ids=Array.from({length:100},post);
 assert.throws(post,(e:any)=>e.status===429);
 runtime.hub.remotes.acceptPaths({requestId:ids[0],entries:[]},'wrong-runner');
 assert.equal(get(ids[0]).pending,true);
 assert.throws(post,(e:any)=>e.status===429);
 for(const requestId of ids){
  runtime.hub.remotes.acceptPaths({requestId,entries:[{name:'folder',directory:true}]},runner);
  assert.deepEqual(get(requestId).entries,[{name:'folder',directory:true}]);
  assert.deepEqual(get(requestId).entries,[{name:'folder',directory:true}]);
 }
 const next=post();
 assert.equal(get(next).pending,true);
 runtime.hub.remotes.acceptPaths({requestId:next,entries:[]},runner);
 assert.deepEqual(get(next).entries,[]);
 assert.throws(()=>get(ids[0]),(e:any)=>e.status===404);
 assert.deepEqual(get(ids[1]).entries,[{name:'folder',directory:true}]);
 t.mock.timers.enable({apis:['Date'],now:Date.now()});
 t.mock.timers.tick(30001);
 assert.throws(()=>get(next),(e:any)=>e.status===404);
});

test('directory-only listings ignore regular files before limiting link resolution',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-path-filter-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const listing=join(root,'listing'),target=join(root,'target');mkdirSync(listing);mkdirSync(target);
 for(let i=0;i<1103;i++)writeFileSync(join(listing,`entry-${i}`),'');
 const names:string[]=[];for await(const entry of await opendir(listing))names.push(entry.name);
 const [folder,link,broken]=names.slice(-3);
 for(const name of [folder,link,broken])unlinkSync(join(listing,name));
 mkdirSync(join(listing,folder));symlinkSync(target,join(listing,link));symlinkSync(join(root,'missing'),join(listing,broken));
 const result=await new PathCompletion().read({directory:listing,prefix:'',directoriesOnly:true});
 assert.deepEqual(result.entries,[folder,link].sort((a,b)=>a.localeCompare(b)).map(name=>({name,directory:true})));
 assert.equal(result.truncated,false);
});

test('known directories remain visible after the symbolic-link resolution budget',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-path-links-cap-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(let i=0;i<1101;i++)symlinkSync(join(root,'missing'),join(root,`entry-${i}`));
 const names:string[]=[];for await(const entry of await opendir(root))names.push(entry.name);
 const folder=names.at(-1)!;unlinkSync(join(root,folder));mkdirSync(join(root,folder));
 const result=await new PathCompletion().read({directory:root,prefix:'',directoriesOnly:true});
 assert.deepEqual(result.entries,[{name:folder,directory:true}]);
 assert.equal(result.truncated,true);
});
