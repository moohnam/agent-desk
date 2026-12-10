import assert from 'node:assert/strict';
import {test} from 'node:test';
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
