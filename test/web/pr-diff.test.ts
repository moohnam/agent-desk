import assert from 'node:assert/strict';
import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {chmodSync,mkdirSync,mkdtempSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {parsePrDiff} from '../../web/src/prDiff.ts';

test('PR 파일 경계마다 줄 번호를 다시 계산하고 변경 줄만 센다',()=>{
 const files=parsePrDiff('diff --git a/a.ts b/a.ts\nindex abc..def 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -8 +8 @@\n-old\n+new\ndiff --git a/space name.ts b/space name.ts\nnew file mode 100644\n--- /dev/null\n+++ b/space name.ts\n@@ -0,0 +1 @@\n+hello\n');
 assert.deepEqual(files.map(f=>[f.path,f.additions,f.deletions]),[['a.ts',1,1],['space name.ts',1,0]]);
 assert.equal(files[1].rows.find(r=>r.kind==='add')?.next,1);
 assert.equal(files[0].rows[0].text,'@@ -8 +8 @@');
});
test('인용된 UTF-8 경로, 삭제, 바이너리와 이름만 바꾼 파일을 표시한다',()=>{
 const files=parsePrDiff('diff --git "a/\\355\\225\\234.txt" "b/\\355\\225\\234.txt"\ndeleted file mode 100644\n--- "a/\\355\\225\\234.txt"\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\ndiff --git a/old name b/new name\nsimilarity index 100%\nrename from old name\nrename to new name\ndiff --git a/pic.png b/pic.png\nindex 123..456 100644\nBinary files a/pic.png and b/pic.png differ\n');
 assert.deepEqual(files.map(f=>f.path),['한.txt','new name','pic.png']);
 assert.ok(files[2].rows.some(r=>r.text.startsWith('Binary files')));
 assert.equal(parsePrDiff('+unknown').length,0);
});

for(const quotePath of ['true','false']){
 test(`실제 Git 패치에서 파일명 공백과 C escape를 보존한다 (core.quotePath=${quotePath})`,async t=>{
  const cwd=mkdtempSync(join(tmpdir(),'pr-diff-paths-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const git=(...args:string[])=>execFileSync('git',['-c',`core.quotePath=${quotePath}`,'-c','core.fileMode=true',...args],{cwd,encoding:'utf8'});
  const write=(name:string,body:string)=>{mkdirSync(dirname(join(cwd,name)),{recursive:true});writeFileSync(join(cwd,name),body);};
  git('init','-q');
  const textPaths=['space name.txt','trailing.txt ','tab\tname.txt','한글.txt','slash\\name.txt','quote"name.txt'];
  const modePath='mode b/folder b/name.txt ';
  const binaryPath='binary b/folder b/name.bin ';
  for(const name of textPaths)write(name,'old\n');
  write(modePath,'mode\n');write(binaryPath,'old\0data');write('rename-source','rename\n');write('copy-source','copy\n');
  git('add','.');
  const base=git('write-tree').trim();
  for(const name of textPaths)write(name,'new\n');
  chmodSync(join(cwd,modePath),0o755);write(binaryPath,'new\0data');
  const renamePath='renamed b-name ';
  renameSync(join(cwd,'rename-source'),join(cwd,renamePath));
  const copyPath='copied b/name ';
  write(copyPath,'copy\n');
  git('add','.');
  const patch=git('diff','--cached','--find-renames','--find-copies','--find-copies-harder',base);
  const files=parsePrDiff(patch);
  for(const name of [...textPaths,modePath,binaryPath,renamePath,copyPath]){
   await t.test(JSON.stringify(name),()=>assert.ok(files.some(file=>file.path===name),`실제 경로 ${JSON.stringify(name)}, 파싱 결과 ${JSON.stringify(files.map(file=>file.path))}`));
  }
  assert.equal(files.length,textPaths.length+4);
  const renamePatch=git('diff','--cached','--find-renames',base,'--','rename-source',renamePath);
  assert.equal(parsePrDiff(renamePatch)[0].path,renamePath);
 });
}
