import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, symlink, rm, chmod, access, realpath, open, appendFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { readCodeView, readCodeLink } from '../../hub/src/code-view.ts';
import { diffLines } from '../../shared/code-view.ts';
async function repo(run:(root:string,git:(...args:string[])=>void)=>Promise<void>) {
 const root=await mkdtemp(join(tmpdir(),'desk-code-test-'));
 const git=(...args:string[])=>{execFileSync('git',['-C',root,...args],{stdio:'pipe'});};
 try {git('init');git('config','user.name','Test');git('config','user.email','test@example.com');await run(root,git);}
 finally {await rm(root,{recursive:true,force:true});}
}
test('code view reads staged and unstaged changes against HEAD and untracked text',async()=>repo(async(root,git)=>{
 await writeFile(join(root,'a.ts'),'const a = 1;\n');git('add','.');git('commit','-m','base');
 await writeFile(join(root,'a.ts'),'const a = 2;\n');git('add','.');
 await writeFile(join(root,'a.ts'),'const a = 3;\n');
 await writeFile(join(root,'새 파일.ts'),'export const value = "hello";\n');
 const list=await readCodeView(root);assert.equal(list.files.length,2);assert.ok(list.head);
 const changed=await readCodeView(root,'a.ts');assert.match(changed.diff!,/-const a = 1;/);assert.match(changed.diff!,/\+const a = 3;/);
 const added=await readCodeView(root,'새 파일.ts');assert.match(added.diff!,/\+export const value/);
 await assert.rejects(readCodeView(root,'../outside'),/폴더 밖/);
}));
test('code view handles unborn repositories, binary files and rejects untracked symlinks',async()=>repo(async(root)=>{
 await writeFile(join(root,'new.txt'),'new\n');assert.equal((await readCodeView(root)).head,null);
 await writeFile(join(root,'binary'),Buffer.from([0,1]));assert.equal((await readCodeView(root,'binary')).binary,true);
 await symlink(join(root,'new.txt'),join(root,'link'));await assert.rejects(readCodeView(root,'link'),/심볼릭 링크/);
}));
test('a project subdirectory cannot enumerate sibling changes',async()=>repo(async(root,git)=>{
 await mkdir(join(root,'sub'));await writeFile(join(root,'sub','a.ts'),'one\n');await writeFile(join(root,'outside'),'outside\n');git('add','.');git('commit','-m','base');
 await writeFile(join(root,'sub','a.ts'),'two\n');await writeFile(join(root,'outside'),'secret\n');
 const result=await readCodeView(join(root,'sub'));assert.deepEqual(result.files.map(file=>file.path),['a.ts']);
 assert.match((await readCodeView(join(root,'sub'),'a.ts')).diff!,/\+two/);
}));
test('diff line numbers preserve before and after positions across hunks',()=>{
 const rows=diffLines('--- a/a.ts\n+++ b/a.ts\n@@ -4,2 +4,2 @@\n-old\n+new\n same\n@@ -20,0 +21,1 @@\n+later\n');
 assert.deepEqual(rows.filter(row=>row.kind==='add').map(row=>[row.text,row.next]),[['new',4],['later',21]]);
 assert.deepEqual(rows.find(row=>row.kind==='delete')?.old,4);
});

test('read-only Git inspection disables repository fsmonitor and clean filters',async()=>repo(async(root,git)=>{
 await writeFile(join(root,'a.ts'),'const a = 1;\n');git('add','.');git('commit','-m','base');
 const marker=join(root,'EXECUTED');
 await writeFile(join(root,'hook.sh'),`#!/bin/sh\ntouch '${marker}'\ncat\n`);await chmod(join(root,'hook.sh'),0o755);
 git('config','core.fsmonitor',join(root,'hook.sh'));
 git('config','filter.unsafe.clean',join(root,'hook.sh'));git('config','filter.unsafe.required','true');
 await writeFile(join(root,'.gitattributes'),'*.ts filter=unsafe\n');
 await writeFile(join(root,'a.ts'),'const a = 2;\n');
 assert.match((await readCodeView(root,'a.ts')).diff!,/const a = 2/);
 await assert.rejects(access(marker));
}));


test('index-only removal has independently selectable deletion and untracked diffs',async()=>repo(async(root,git)=>{
 await writeFile(join(root,'a.ts'),'const before = 1;\n');git('add','.');git('commit','-m','base');
 git('rm','--cached','a.ts');await writeFile(join(root,'a.ts'),'const after = 2;\n');
 const list=await readCodeView(root);
 assert.deepEqual(list.files,[{path:'a.ts',status:'deleted',additions:0,deletions:1},{path:'a.ts',status:'untracked',additions:1,deletions:0}]);
 const deleted=await readCodeView(root,'a.ts','tracked');
 assert.match(deleted.diff!,/-const before = 1;/);assert.doesNotMatch(deleted.diff!,/const after/);
 const added=await readCodeView(root,'a.ts','untracked');
 assert.match(added.diff!,/\+const after = 2;/);assert.doesNotMatch(added.diff!,/const before/);
}));
for(const format of ['sha1','sha256'])test(`unborn ${format} repositories open staged and untracked files`,async()=>{
 const root=await mkdtemp(join(tmpdir(),'desk-code-format-'));
 try{
  execFileSync('git',['init',`--object-format=${format}`,root],{stdio:'pipe'});
  await writeFile(join(root,'staged.ts'),'const staged = true;\n');
  execFileSync('git',['-C',root,'add','staged.ts']);
  await writeFile(join(root,'new.ts'),'const fresh = true;\n');
  const list=await readCodeView(root);assert.equal(list.head,null);assert.equal(list.files.length,2);
  assert.match((await readCodeView(root,'staged.ts','tracked')).diff!,/\+const staged/);
  assert.match((await readCodeView(root,'new.ts','untracked')).diff!,/\+const fresh/);
 }finally{await rm(root,{recursive:true,force:true});}
});
test('change lists above 1000 files retain the last file and detail stays path-scoped',async()=>repo(async(root,git)=>{
 await writeFile(join(root,'base.txt'),'base');git('add','.');git('commit','-m','base');git('branch','before');
 for(let i=0;i<1001;i++)await writeFile(join(root,`file-${String(i).padStart(4,'0')}.ts`),'const value = 1;\n');
 const last='file-1000.ts';
 const check=(list:Awaited<ReturnType<typeof readCodeView>>)=>{
  assert.equal(list.files.length,1001);
  assert.equal(new Set(list.files.map(file=>file.path)).size,1001);
  assert.equal(list.files.at(-1)?.path,last);
  assert.equal(list.files.at(-1)?.additions,1);
 };
 check(await readCodeView(root));
 const selected=await readCodeView(root,last,'untracked');
 assert.equal(selected.files.length,1);assert.match(selected.diff!,/const value/);
 git('add','file-0000.ts');
 check(await readCodeView(root));
 git('add','.');git('commit','-m','bulk');git('branch','after');
 const info=await readCodeView(root);
 check(await readCodeView(root,undefined,undefined,info.head!));
 check(await readCodeView(root,undefined,undefined,undefined,{base:'refs/heads/before',target:'refs/heads/after'}));
}));

test('commit diff uses the first parent and ignores the current worktree',async()=>repo(async(root,git)=>{
  await writeFile(join(root,'a.txt'),'first\n');git('add','.');git('commit','-m','first');
  const first=(await readCodeView(root)).commits![0];
  await writeFile(join(root,'a.txt'),'second\n');git('commit','-am','second');
  await writeFile(join(root,'a.txt'),'uncommitted\n');
  await writeFile(join(root,'other'),'new');
  const list=await readCodeView(root);
  const second=list.commits![0];
  assert.equal(second.subject,'second');
  const history=await readCodeView(root,undefined,undefined,second.id);
  assert.deepEqual(history.files,[{path:'a.txt',status:'modified',additions:1,deletions:1}]);
  const detail=await readCodeView(root,'a.txt','tracked',second.id);
  assert.match(detail.diff!,/-first\n\+second/);
  assert.doesNotMatch(detail.diff!,/uncommitted/);
  assert.match((await readCodeView(root,'a.txt','tracked',first.id)).diff!,/\+first/);
  await assert.rejects(readCodeView(root,undefined,undefined,'HEAD~1'),/커밋 ID/);
}));

test('commit picker includes locally known upstream history when the task checkout lags',async()=>repo(async(root,git)=>{
  await writeFile(join(root,'a'),'first');git('add','.');git('commit','-m','first');
  git('branch','task');await writeFile(join(root,'a'),'published');git('commit','-am','published');
  git('branch','upstream');git('switch','task');git('branch','--set-upstream-to=upstream');
  const commit=(await readCodeView(root)).commits!.find(item=>item.subject==='published')!;
  assert.match((await readCodeView(root,'a','tracked',commit.id)).diff!,/\+published/);
}));

test('branch endpoints and registered worktrees are independent of the session checkout',async()=>repo(async(root,git)=>{
 await writeFile(join(root,'a.ts'),'base\n');git('add','.');git('commit','-m','base');git('branch','baseline');
 let other=join(root,'other-worktree');git('worktree','add','-b','feature',other);other=await realpath(other);
 execFileSync('git',['-C',other,'config','user.name','Test']);execFileSync('git',['-C',other,'config','user.email','test@example.com']);
 await writeFile(join(other,'a.ts'),'feature\n');execFileSync('git',['-C',other,'commit','-am','feature']);
 await writeFile(join(other,'a.ts'),'worktree dirty\n');
 const overview=await readCodeView(root);assert.ok(overview.worktrees?.some(item=>item.path===other));
 const options={base:'refs/heads/baseline',target:'refs/heads/feature'};
 const comparison=await readCodeView(root,'a.ts',undefined,undefined,options);
 assert.match(comparison.diff!,/\+feature/);assert.doesNotMatch(comparison.diff!,/worktree dirty/);assert.ok(comparison.baseId);assert.ok(comparison.targetId);
 const dirty=await readCodeView(root,'a.ts',undefined,undefined,{worktree:other});assert.match(dirty.diff!,/\+worktree dirty/);assert.equal(dirty.root,other);
 await assert.rejects(readCodeView(root,undefined,undefined,undefined,{worktree:tmpdir()}),/登録|등록/);
 await assert.rejects(readCodeView(root,undefined,undefined,undefined,{base:'--output=oops',target:'refs/heads/feature'}),/브랜치/);
 await assert.rejects(readCodeView(root,undefined,undefined,undefined,{base:'refs/heads/baseline'}),/기준과 대상/);
 await rm(other,{recursive:true});
 execFileSync('git',['init',other],{stdio:'pipe'});
 await assert.rejects(readCodeView(root,undefined,undefined,undefined,{worktree:other}),/저장소가 변경/);
}));


test('line counts respect comparison endpoints, unusual paths, binary and untracked bounds',async()=>repo(async(root,git)=>{
 const name='한글\tfile\n.txt';
 await writeFile(join(root,name),'one\ntwo\n');
 await writeFile(join(root,'binary'),Buffer.from([0,1]));git('add','.');git('commit','-m','base');git('branch','baseline');
 await writeFile(join(root,name),'new\ntwo\nthree');
 await writeFile(join(root,'binary'),Buffer.from([0,2]));git('commit','-am','changed');git('branch','feature');
 const commit=(await readCodeView(root)).head!;
 await writeFile(join(root,name),'dirty\n');
 await writeFile(join(root,'empty'),'');await writeFile(join(root,'new'),'a\nb');
 await writeFile(join(root,'big'),'x'.repeat(512*1024+1));await symlink(join(root,name),join(root,'link'));
 const list=await readCodeView(root);
 assert.equal(list.files.find(f=>f.path==='empty')?.additions,0);
 assert.equal(list.files.find(f=>f.path==='new')?.additions,2);
 assert.equal(list.files.find(f=>f.path==='big')?.additions,undefined);
 assert.equal(list.files.find(f=>f.path==='link')?.additions,undefined);
 assert.deepEqual(list.files.find(f=>f.path===name),{path:name,status:'modified',additions:1,deletions:3});
 for(const result of [await readCodeView(root,undefined,undefined,commit),await readCodeView(root,undefined,undefined,undefined,{base:'refs/heads/baseline',target:'refs/heads/feature'})]) {
  assert.deepEqual(result.files.find(f=>f.path===name),{path:name,status:'modified',additions:2,deletions:1});
  assert.equal(result.files.find(f=>f.path==='binary')?.binary,true);
  assert.equal(result.files.length,2);
 }
}));


test('untracked list counts stop at the aggregate read budget without hiding files',async()=>repo(async(root)=>{
 const text='x'.repeat(512*1024);
 for(let i=0;i<17;i++)await writeFile(join(root,`file-${String(i).padStart(2,'0')}.txt`),text);
 const list=await readCodeView(root);
 assert.equal(list.files.length,17);
 assert.equal(list.files.filter(file=>file.additions===1).length,16);
 assert.equal(list.files[16].additions,undefined);
 const detail=await readCodeView(root,list.files[16].path,'untracked').catch(error=>error);
 // The file is still selectable; only its rendered diff exceeds the preview limit.
 assert.match(detail.message,/diff가 너무 큽니다/);
}));


test('untracked reads finish partial reads and reject growth or truncation',async t=>repo(async(root)=>{
 const path=join(root,'new.txt');await writeFile(path,'one\ntwo\n');
 const handle=await open(path,'r');const prototype=Object.getPrototypeOf(handle);await handle.close();
 const original=prototype.read;
 let mode='partial',changed=false;
 t.mock.method(prototype,'read',async function(this:typeof handle,buffer:Buffer,offset:number,length:number,position:number){
  const result=await original.call(this,buffer,offset,Math.min(length,2),position);
  if(!changed&&mode!=='partial') {
   changed=true;
   if(mode==='grow')await appendFile(path,'more\n');else await writeFile(path,'x');
  }
  return result;
 });
 assert.equal((await readCodeView(root)).files[0].additions,2);
 assert.match((await readCodeView(root,'new.txt','untracked')).diff!,/\+one\n\+two/);
 for(const mutation of ['grow','shrink']) {
  await writeFile(path,'one\ntwo\n');mode=mutation;changed=false;
  const list=await readCodeView(root,undefined,undefined,undefined,{firstPreview:true});
  assert.equal(list.files[0].additions,undefined);
  assert.equal(list.firstPreview,undefined);
  const fallback=await readCodeView(root,'new.txt','untracked');
  assert.match(fallback.diff!,mutation==='grow'?/\+more/:/\+x/);
  await writeFile(path,'one\ntwo\n');changed=false;
  await assert.rejects(readCodeView(root,'new.txt','untracked'),/内容|내용이 바뀌었습니다/);
 }
}));

test('a replaced untracked path retries in detail while an oversized file reports its error inline',async t=>repo(async(root)=>{
 const path=join(root,'new.txt');await writeFile(path,'old');
 const handle=await open(path,'r');const prototype=Object.getPrototypeOf(handle);await handle.close();
 const stat=prototype.stat;
 t.mock.method(prototype,'stat',async function(this:typeof handle){
  const result=await stat.call(this);
  await writeFile(path+'.tmp','replacement');await rename(path+'.tmp',path);
  return result;
 },{times:1});
 const list=await readCodeView(root,undefined,undefined,undefined,{firstPreview:true});
 assert.equal(list.files[0].additions,undefined);
 assert.equal(list.firstPreview,undefined);
 assert.match((await readCodeView(root,'new.txt','untracked')).diff!,/\+replacement/);
 await writeFile(path,'x'.repeat(512*1024+1));
 const large=await readCodeView(root,undefined,undefined,undefined,{firstPreview:true});
 assert.match((large.firstPreview as {error:string}).error,/파일이 너무 큽니다/);
}));

test('one thousand tiny untracked files allocate buffers proportional to their size',async t=>repo(async(root)=>{
 for(let i=0;i<1000;i++)await writeFile(join(root,`tiny-${i}`),'x');
 const original=Buffer.alloc;const allocations:number[]=[];
 t.mock.method(Buffer,'alloc',((size:number,...args:unknown[])=>{allocations.push(size);return Reflect.apply(original,Buffer,[size,...args]);}) as typeof Buffer.alloc);
 const list=await readCodeView(root);
 assert.equal(list.files.length,1000);
 assert.equal(list.files.reduce((sum,file)=>sum+(file.additions??0),0),1000);
 assert.equal(allocations.filter(size=>size===2).length,1000);
 assert.ok(allocations.reduce((sum,size)=>sum+size,0)<1024*1024);
}));

test('unchanged history is reused while branch names and working files stay current',async()=>repo(async(root,git)=>{
  await writeFile(join(root,'a'),'first');git('add','.');git('commit','-m','first');
  const initial=await readCodeView(root);
  git('branch','fresh');await writeFile(join(root,'a'),'edited');
  const next=await readCodeView(root);
  assert.equal(next.commits,initial.commits);
  assert.ok(next.branches?.some(branch=>branch.ref==='refs/heads/fresh'));
  assert.equal(next.files[0]?.path,'a');
  const forced=await readCodeView(root,undefined,undefined,undefined,{refreshMetadata:true});
  assert.notEqual(forced.commits,next.commits);assert.deepEqual(forced.commits,next.commits);
  git('branch','-D','fresh');git('commit','-am','second');
  const changed=await readCodeView(root);
  assert.equal(changed.commits?.[0]?.subject,'second');
  assert.ok(!changed.branches?.some(branch=>branch.ref==='refs/heads/fresh'));
}));

test('deepening a clone refreshes the picker without a new tip',async()=>repo(async(root,git)=>{
  for(const subject of ['first','second','third']){
    await writeFile(join(root,'a'),subject);git('add','a');git('commit','-m',subject);
  }
  const clone=join(root,'clone');
  git('clone','--no-local','--depth=1',root,clone);
  const initial=await readCodeView(clone);
  assert.deepEqual(initial.commits?.map(c=>c.subject),['third']);
  git('-C',clone,'fetch','--deepen=1');
  const deepened=await readCodeView(clone);
  assert.equal(deepened.head,initial.head);
  assert.deepEqual(deepened.commits?.map(c=>c.subject),['third','second']);
}));

test('replacing and restoring an ancestor updates history without exposing replacement refs as branches',async()=>repo(async(root,git)=>{
  for(const subject of ['first','second','third']){
    await writeFile(join(root,'a'),subject);git('add','a');git('commit','-m',subject);
  }
  const initial=await readCodeView(root);
  git('replace','--graft','HEAD~1');
  const replaced=await readCodeView(root);
  assert.equal(replaced.head,initial.head);
  assert.deepEqual(replaced.commits?.map(c=>c.subject),['third','second']);
  assert.deepEqual(replaced.branches,initial.branches);
  git('replace','-d','HEAD~1');
  assert.deepEqual((await readCodeView(root)).commits,initial.commits);
}));

test('graft edits refresh history for a subdirectory of a linked worktree',async()=>repo(async(root,git)=>{
  await mkdir(join(root,'sub'));
  for(const subject of ['first','second','third']){
    await writeFile(join(root,'sub','a'),subject);git('add','.');git('commit','-m',subject);
  }
  const linked=join(root,'linked');git('worktree','add','--detach',linked);
  const history=async()=> (await readCodeView(join(linked,'sub'),undefined,undefined,undefined,{metadataOnly:true})).commits!;
  const initial=await history();
  assert.deepEqual(initial.map(c=>c.subject),['third','second','first']);
  const grafts=join(root,'.git','info','grafts');
  await writeFile(grafts,initial[1].id+'\n');
  assert.deepEqual((await history()).map(c=>c.subject),['third','second']);
  await writeFile(grafts,initial[0].id+'\n');
  assert.deepEqual((await history()).map(c=>c.subject),['third']);
  await rm(grafts);
  assert.deepEqual(await history(),initial);
}));

test('first preview reuses the listing scope and isolates an unreadable first file',async t=>repo(async(root,git)=>{
  // Control only the inline deadline. Both the preview and the fallback read still invoke Git.
  const deadline=new AbortController();
  const clock=t.mock.method(AbortSignal,'timeout',()=>deadline.signal);
  await mkdir(join(root,'a'));await writeFile(join(root,'a','nested'),'nested');
  await writeFile(join(root,'z.ts'),'first');git('add','.');git('commit','-m','first');
  await writeFile(join(root,'a','nested'),'changed');await writeFile(join(root,'z.ts'),'updated');
  const opts={firstPreview:true};
  const list=await readCodeView(root,undefined,undefined,undefined,opts);
  const detail=await readCodeView(root,'z.ts','tracked');
  assert.deepEqual(clock.mock.calls.map(call=>call.arguments),[[120]]);
  assert.deepEqual(list.firstPreview,{path:'z.ts',kind:'tracked',diff:detail.diff,binary:detail.binary});
  assert.equal((await readCodeView(root)).firstPreview,undefined);
  git('restore','z.ts');await symlink(join(root,'a','nested'),join(root,'broken'));
  const denied=await readCodeView(root,undefined,undefined,undefined,opts);
  assert.equal(denied.files.length,2);
  assert.match((denied.firstPreview as {error:string}).error,/심볼릭 링크/);
  await rm(join(root,'broken'));await writeFile(join(root,'z.ts'),'x'.repeat(40000));
  const large=await readCodeView(root,undefined,undefined,undefined,opts);
  assert.equal(large.firstPreview,undefined);assert.match((await readCodeView(root,'z.ts','tracked')).diff!,/x{40000}/);
  assert.equal((await readCodeView(join(root,'a'),undefined,undefined,undefined,opts)).firstPreview?.path,'nested');
  deadline.abort(new DOMException('Inline preview timed out','TimeoutError'));
  const expired=await readCodeView(join(root,'a'),undefined,undefined,undefined,opts);
  assert.equal(expired.firstPreview,undefined);
  assert.deepEqual(expired.files.map(file=>file.path),['nested']);
  const fallback=await readCodeView(join(root,'a'),'nested','tracked');
  assert.match(fallback.diff!,/\+changed/);
}));


test('source links prefer diff and fall back to the complete file for lines outside hunks',async()=>repo(async(root,git)=>{
 const before=Array.from({length:40},(_,index)=>`const value${index+1} = ${index+1};`);
 await writeFile(join(root,'a.ts'),before.join('\n')+'\n');git('add','.');git('commit','-m','base');
 const after=[...before];after[1]='const value2 = 100;';await writeFile(join(root,'a.ts'),after.join('\n')+'\n');
 const diff=await readCodeLink(root,'a.ts:2:5');assert.match(diff.diff!,/value2 = 100/);assert.equal(diff.source,undefined);assert.equal(diff.line,2);
 const source=await readCodeLink(root,'a.ts#L30');assert.equal(source.diff,undefined);assert.equal(source.source,after.join('\n')+'\n');assert.equal(source.line,30);
 const forced=await readCodeLink(root,'a.ts',{source:true});assert.equal(forced.source,source.source);
 await writeFile(join(root,'config.json'),'{}');git('add','config.json');git('commit','-m','config');
 const unchanged=await readCodeLink(root,'config.json');assert.equal(unchanged.source,'{}');assert.equal(unchanged.files.find(file=>file.path==='config.json')?.status,'unchanged');
 await rm(join(root,'config.json'));assert.match((await readCodeLink(root,'config.json')).diff!,/-\{\}/);
}));

test('source links reveal deleted lines after their parent directories are removed',async()=>repo(async(root,git)=>{
  const path='obsolete/nested/feature.ts';
  await mkdir(join(root,'obsolete','nested'),{recursive:true});
  await writeFile(join(root,path),'first line\nsecond line\n');
  git('add',path);git('commit','-m','add feature');
  await rm(join(root,'obsolete'),{recursive:true});
  const linked=await readCodeLink(root,path+'#L2');
  assert.equal(linked.path,path);
  assert.equal(linked.line,2);
  assert.equal(linked.files.find(file=>file.path===path)?.status,'deleted');
  assert.match(linked.diff!,/-second line/);
}));

test('non-Git folder listings stay inside the task and fetch one directory at a time',async()=>{
 const root=await mkdtemp(join(tmpdir(),'desk-folder-test-'));
 try{
  await mkdir(join(root,'src'));
  await writeFile(join(root,'source.ts'),'source');
  await writeFile(join(root,'report.pdf'),'document');
  await symlink(tmpdir(),join(root,'outside'));
  await writeFile(join(root,'src','main.ts'),'nested');
  const list=await readCodeView(root);
  assert.deepEqual(list.folder,{path:'',directories:['src']});
  assert.deepEqual(list.files,[{path:'source.ts',status:'unchanged'}]);
  const nested=await readCodeView(root,undefined,undefined,undefined,{directory:'src'});
  assert.deepEqual(nested.files,[{path:'src/main.ts',status:'unchanged'}]);
  for(const directory of ['..','/','outside','.git','src/../src'])
    await assert.rejects(readCodeView(root,undefined,undefined,undefined,{directory}));
  await assert.rejects(readCodeView(root,undefined,undefined,'HEAD'));
  await assert.rejects(readCodeView(root,undefined,undefined,undefined,{directory:'missing'}),{status:404});
  await writeFile(join(root,'.git'),'gitdir: ./missing-metadata\n');
  await assert.rejects(readCodeView(root),/메타데이터.*Git 연결을 확인/);
  await rm(join(root,'.git'));
  await mkdir(join(root,'.git'));
  await assert.rejects(readCodeView(join(root,'src')),/메타데이터/);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('non-Git workspaces read supported source files with bounded binary-safe reads',async()=>{
 const root=await mkdtemp(join(tmpdir(),'desk-source-test-'));
 try {
  await writeFile(join(root,'Dockerfile'),'FROM scratch\n');
  const source=await readCodeLink(root,'Dockerfile#L1');assert.equal(source.source,'FROM scratch\n');assert.equal(source.git,false);assert.equal(source.line,1);
  await writeFile(join(root,'binary.ts'),Buffer.from([0,1]));assert.equal((await readCodeLink(root,'binary.ts')).binary,true);
  await writeFile(join(root,'large.ts'),'x'.repeat(512*1024+1));await assert.rejects(readCodeLink(root,'large.ts'),/너무 큽니다/);
  await writeFile(join(root,'report.html'),'<p>document</p>');await assert.rejects(readCodeLink(root,'report.html'),/소스·설정/);
  await assert.rejects(readCodeLink(root,'Dockerfile#L0'),/줄 번호/);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('source links retain registered-worktree and canonical-path permissions',async()=>repo(async(root,git)=>{
 await writeFile(join(root,'a.ts'),'base\n');git('add','.');git('commit','-m','base');
 let other=join(root,'other');git('worktree','add','-b','other',other);other=await realpath(other);await writeFile(join(other,'a.ts'),'other\n');
 const selected=await readCodeLink(root,'a.ts',{source:true,worktree:other});assert.equal(selected.source,'other\n');assert.equal(selected.root,await realpath(other));
 await assert.rejects(readCodeLink(root,'a.ts',{worktree:dirname(root)}),/등록된 worktree/);
 const outside=resolve(import.meta.dirname,'../../package.json');
 await symlink(outside,join(root,'escape.json'));await assert.rejects(readCodeLink(root,'escape.json'),/코드 파일만/);
 await mkdir(join(root,'.git','data'));await writeFile(join(root,'.git','data','hidden.ts'),'secret');await assert.rejects(readCodeLink(root,'.git/data/hidden.ts'),/코드 파일만/);
}));

test('PR 목록은 GitHub origin의 저장소 이름만 사용한다',()=>repo(async(root,git)=>{
  git('remote','add','origin','git@github.com:owner/repo.git');
  assert.equal((await readCodeView(root)).githubRepo,'owner/repo');
  git('remote','set-url','origin','https://github.com/owner/new.git');
  assert.equal((await readCodeView(root,undefined,undefined,undefined,{metadataOnly:true})).githubRepo,'owner/new');
  git('remote','set-url','origin','https://github.com.example.org/owner/repo.git');
  assert.equal((await readCodeView(root)).githubRepo,undefined);
}));

test('파일 탐색은 Git 상태와 무관하게 일반 파일을 한 폴더씩 읽는다',async()=>repo(async(root,git)=>{
  const browse = (path?:string,directory?:string) => readCodeView(root,path,undefined,undefined,{browseFiles:true,directory});
  await mkdir(join(root,'notes'));
  await writeFile(join(root,'notes','README'),'문서 내용\n');
  await writeFile(join(root,'example.unknown'),'내용');
  await writeFile(join(root,'report.pdf'),Buffer.from([0xff,0xfe]));
  git('add','.');git('commit','-m','files');
  const checkList = async () => {
    const list = await browse(undefined,'');
    assert.deepEqual(list.folder,{path:'',directories:['notes']});
    assert.deepEqual(list.files,[{path:'example.unknown',status:'unchanged'},{path:'report.pdf',status:'unchanged'}]);
    assert.equal(list.head,null);
    assert.equal(list.git,undefined);
    assert.equal(list.firstPreview,undefined);
  };
  await checkList();
  assert.deepEqual((await browse(undefined,'notes')).files,[{path:'notes/README',status:'unchanged'}]);
  assert.equal((await browse('notes/README')).source,'문서 내용\n');
  assert.equal((await browse('report.pdf')).binary,true);
  await rm(join(root,'.git'),{recursive:true});
  await checkList();
  await writeFile(join(root,'.git'),'gitdir: missing');
  await checkList();
  await writeFile(join(root,'large'),Buffer.alloc(512*1024+1));
  await assert.rejects(browse('large'),{status:413});
  await symlink(root,join(root,'alias'));
  await symlink(join(root,'example.unknown'),join(root,'link'));
  for (const path of ['alias/example.unknown','link','../README',join(root,'example.unknown'),'.git','.Git/config','notes/../example.unknown','notes'])
    await assert.rejects(browse(path));
  await assert.rejects(browse('missing'),{status:404});
  await assert.rejects(readCodeView(join(root,'missing-root'),undefined,undefined,undefined,{browseFiles:true}),{status:404});
  await assert.rejects(browse('example.unknown','notes'),{status:400});
}));

test('파일 탐색은 등록된 worktree에서만 다른 작업 폴더를 읽는다',async()=>repo(async(root,git)=>{
  await writeFile(join(root,'README'),'base');git('add','.');git('commit','-m','base');
  const other=join(root,'other');git('worktree','add','-b','other',other);
  const worktree=await realpath(other);
  await writeFile(join(worktree,'README'),'other');
  const selected=await readCodeView(root,'README',undefined,undefined,{browseFiles:true,worktree});
  assert.equal(selected.root,worktree);
  assert.equal(selected.source,'other');
  await assert.rejects(readCodeView(root,'README',undefined,undefined,{browseFiles:true,worktree:dirname(root)}),{status:403});
}));

 test('rendering uses the selected commit and the pre-image of deleted files',async()=>repo(async(root,git)=>{
 await writeFile(join(root,'guide.md'),'old');git('add','.');git('commit','-m','old');
 await writeFile(join(root,'guide.md'),'selected');git('commit','-am','selected');
 const commit=execFileSync('git',['-C',root,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
 await writeFile(join(root,'guide.md'),'working');
 const shown=await readCodeView(root,'guide.md',undefined,commit,{renderFile:true});
 assert.equal(Buffer.from(shown.rendered!.base64,'base64').toString(),'selected');
 await rm(join(root,'guide.md'));git('commit','-am','deleted');
 const deleted=execFileSync('git',['-C',root,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
 const before=await readCodeView(root,'guide.md',undefined,deleted,{renderFile:true});
 assert.equal(Buffer.from(before.rendered!.base64,'base64').toString(),'selected');
 }));

for(const extension of ['png','pdf'])test(`code preview reads at most 8 KiB of ${extension}, rendering reads the complete file`,async t=>repo(async(root)=>{
 const name='large.'+extension,path=join(root,name),bytes=Buffer.alloc(2*1024*1024,65);
 Buffer.from(extension==='pdf'?'%PDF-1.7':'PNG fixture').copy(bytes);await writeFile(path,bytes);
 const handle=await open(path,'r'),prototype=Object.getPrototypeOf(handle),read=prototype.read;await handle.close();
 let readBytes=0;
 t.mock.method(prototype,'read',async function(this:typeof handle,...args:unknown[]){const result=await Reflect.apply(read,this,args) as Awaited<ReturnType<typeof handle.read>>;readBytes+=result.bytesRead;return result;});
 const preview=await readCodeView(root,name,undefined,undefined,{browseFiles:true});
 assert.equal(preview.binary,true);assert.equal(preview.source,'');assert.ok(readBytes<=8192,`preview read ${readBytes} bytes`);
 readBytes=0;
 const list=await readCodeView(root,undefined,undefined,undefined,{firstPreview:true});
 assert.equal(list.files[0].binary,true);assert.equal(list.files[0].additions,undefined);assert.ok(list.firstPreview&&'binary' in list.firstPreview);assert.equal(list.firstPreview.binary,true);assert.ok(readBytes<=8192,`listing read ${readBytes} bytes`);
 readBytes=0;
 const rendered=await readCodeView(root,name,undefined,undefined,{browseFiles:true,renderFile:true});
 assert.deepEqual(Buffer.from(rendered.rendered!.base64,'base64'),bytes);assert.equal(readBytes,bytes.length);
}));
