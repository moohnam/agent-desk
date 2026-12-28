import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentHref, documentPath, isDocumentLink, isCodeLink } from '../../web/src/documentLinks.ts';
import { readReferences, toggleReference } from '../../web/src/threadReferences.ts';

test('document dispatch recognizes local files and leaves websites and other files alone',()=>{
 for(const href of ['/tmp/report.html','~/docs/a.md','file:///tmp/a%20b.HTML','report.markdown#L3','./doc.htm:12','file.pdf','a.png','b.webp','c.JPG','d.jpeg','data.JSON','events.jsonl','a.yaml','a.yml','a.toml','runtime.log#L100','notes.txt:3'])assert.equal(isDocumentLink(href),true,href);
 for(const href of ['https://site/a.html','lectern:report.md','image.bmp','broken%ZZ.md'])assert.equal(isDocumentLink(href),false,href);
});
test('document-only references retain choices without reopening and coexist with selected posts',()=>{
 const state=readReferences(JSON.stringify({task:{ids:[],files:['/tmp/a.md','/tmp/a.md'],open:true}}));
 assert.equal(state.task.open,false);assert.deepEqual(state.task.files,['/tmp/a.md']);
 const added=toggleReference(state,'task',9);assert.deepEqual(added.task.files,['/tmp/a.md']);
 const removed=toggleReference(added,'task',9);assert.deepEqual(removed.task.ids,[]);assert.equal(removed.task.open,true);
 assert.equal(readReferences(JSON.stringify({task:{ids:[],files:[],open:true}})).task.open,false);
});

test('copied document links preserve source task and encoded file path instead of navigating to filesystem URLs',()=>{
 const task='w:runner-id:task-id',path='/home/user/memory/한 글.md#L3';
 const url=new URL(documentHref(task,path),'http://127.0.0.1:4317');
 assert.equal(url.pathname,'/');
 assert.equal(url.searchParams.get('documentTask'),task);
 assert.equal(url.searchParams.get('documentPath'),path);
 assert.equal(documentPath('sibling.md','/home/user/memory/MEMORY.md'),'/home/user/memory/sibling.md');
 assert.equal(documentPath('/home/other.md','/home/user/memory/MEMORY.md'),'/home/other.md');
 assert.equal(documentPath('https://example.com/a.md','/home/user/MEMORY.md'),'https://example.com/a.md');
});


test('source dispatch recognizes code and configuration links while preserving document previews',()=>{
 for(const href of ['/tmp/a.ts:12:3','config.yaml#L2-L5','file:///tmp/a%20b.rs#L8','./Dockerfile','~/project/.env.local','package.json','./box.hpp:3','box.cxx','box.hxx#L2'])assert.equal(isCodeLink(href),true,href);
 for(const href of ['https://host/a.ts','lectern:config.json','file://other/tmp/a.ts','report.md','report.html','picture.png','broken%ZZ.ts'])assert.equal(isCodeLink(href),false,href);
});

test('project settings prefer code while data files and external configurations retain their previews',async()=>{
 const {projectConfigLink}=await import('../../web/src/documentLinks.ts');
 assert.equal(projectConfigLink('package.json','/repo'),true);
 assert.equal(projectConfigLink('/repo/config/runner.yaml:7','user@remote:/repo'),true);
 assert.equal(projectConfigLink('/repo2/config/runner.yaml','/repo'),false);
 assert.equal(projectConfigLink('../config/runner.yaml','/repo'),false);
 assert.equal(projectConfigLink('data.json','/repo'),false);
 assert.equal(projectConfigLink('notes.txt','/repo'),false);
 for(const href of ['CMakeLists.txt#L12','lib/CMakeLists.txt:5','pnpm-workspace.yaml#L2'])
   assert.equal(projectConfigLink(href,'/repo'),true,href);
 for(const href of ['config/notes.txt','../other/CMakeLists.txt','../other/pnpm-workspace.yaml'])
   assert.equal(projectConfigLink(href,'/repo'),false,href);
});

test('configuration links compare filesystem paths with literal punctuation and remote home directories',async()=>{
 const {projectConfigLink}=await import('../../web/src/documentLinks.ts');
 for(const href of ['package.json','config/runner.yaml','/opt/repo%232/package.json','file:///opt/repo%232/config/runner.yaml#L2']) {
   assert.equal(projectConfigLink(href,'/opt/repo#2'),true,href);
 }
 assert.equal(projectConfigLink('package.json','/opt/repo?2'),true);
 assert.equal(projectConfigLink('~/project/dir/../package.json','runner@mac:~/project'),true);
 assert.equal(projectConfigLink('~/other/package.json','runner@mac:~/project'),false);
 assert.equal(projectConfigLink('/~/project/package.json','runner@mac:~/project'),false);
 assert.equal(projectConfigLink('/opt/repo%233/package.json','/opt/repo#2'),false);
});
