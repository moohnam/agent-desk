import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {link,mkdir,mkdtemp,rm,symlink,writeFile,readFile,utimes} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {LibraryStorage} from '../../hub/src/library-storage.ts';
import {DocumentPreviews} from '../../hub/src/document-previews.ts';
import {TemporaryFiles} from '../../hub/src/shared-files.ts';

function previews(){
  return new DocumentPreviews(async(_source,_task,_href,_base,receive)=>receive(new Response('test',{headers:{'content-length':'4'}})));
}
test('storage counts logical record bytes and completed uploads once, excluding symlinks and backups',async t=>{
  const root=await mkdtemp(join(tmpdir(),'desk-usage-'));
  const db=new DatabaseSync(':memory:');
  const preview=previews();
  t.after(async()=>{db.close();await preview.close();await rm(root,{force:true,recursive:true});});
  db.exec(`CREATE TABLE project(id,name); INSERT INTO project VALUES('p','project');
    CREATE TABLE task(id,project_id,seq,title); INSERT INTO task VALUES('a','p',1,'A'),('b','p',2,'B');
    CREATE TABLE event(task_id,kind,payload_json);
    CREATE TABLE subagent_event(task_id,payload_json); INSERT INTO subagent_event VALUES('a','코드');
    CREATE TABLE subagent(task_id,info_json); INSERT INTO subagent VALUES('a','{}')`);
  const folder=join(root,'2026-01-01');
  await mkdir(folder);
  const path=join(folder,'deadbeef-첨부.png');
  await writeFile(path,'abc');await link(path,join(folder,'12345678-other.png'));
  await writeFile(join(root,'backup'),'secret');
  await symlink(join(root,'backup'),join(folder,'23456789-link'));
  const payload=JSON.stringify({text:path});
  for(const id of ['a','b'])db.prepare("INSERT INTO event VALUES(?,'user',?)").run(id,payload);
  let size=100;
  const storage=new LibraryStorage({uploadsDir:root,db:()=>db,previews:preview,documents:()=>[{size,name:'doc.md',title:'A',project:'p',seq:1}]});
  const first=await storage.read();
  assert.equal(first.uploads.bytes,3);
  assert.deepEqual(first.uploads.items[0].threads,['a','b']);
  assert.equal(first.records.bytes,2*Buffer.byteLength(payload)+8);
  assert.equal(first.documents.bytes,100);
  assert.equal(first.records.partial,false);
  size=120;db.exec('DELETE FROM task; DELETE FROM project');
  const refreshed=await storage.read(true);
  assert.equal(refreshed.documents.bytes,120);
  assert.equal(refreshed.uploads.bytes,3);
  assert.equal(refreshed.records.items.length,0);
});
test('storage clear only removes reviewed idle copies and skips re-opened and new files',async t=>{
  const preview=previews();
  t.after(()=>preview.close());
  const open=async(name:string)=>(await preview.prepare('','task',name+'.md',false,()=>true)).url.split('/')[2];
  const storage=new LibraryStorage({uploadsDir:'/does-not-exist',db:()=>undefined,previews:preview,documents:()=>[],temporary:()=>new Map([['shared',12]])});
  await preview.release(await open('idle'));await preview.release(await open('reopen'));
  const active=await open('active');
  const prior=await storage.read();
  assert.equal(prior.cache.clearable,8);
  assert.equal(prior.cache.bytes,24);
  await preview.release(await open('reopen'));await preview.release(await open('new'));
  assert.deepEqual(await storage.clear(prior.generation),{removed:4,skipped:4,failed:0});
  await assert.rejects(storage.clear(prior.generation),/새로고침/);
  preview.renew(active);
  assert.equal((await storage.read()).cache.bytes,24);
});
test('storage reports partial failure without losing track of the remaining files',async t=>{
  const preview=previews();
  t.after(()=>preview.close());
  for(const name of ['a.md','b.md']){
    const opened=await preview.prepare('','task',name,false,()=>true);
    await preview.release(opened.url.split('/')[2]);
  }
  const actual=TemporaryFiles.prototype.discard;
  let calls=0;
  t.mock.method(TemporaryFiles.prototype,'discard',async function(this:TemporaryFiles,path:string){
    if(!calls++)throw Error('busy');
    return actual.call(this,path);
  });
  const snapshot=await preview.usage();
  assert.deepEqual(await snapshot.clear(),{removed:4,failed:4});
  assert.equal((await preview.usage()).bytes,4);
  assert.equal((await preview.clearIdle()).removed,4);
});

test('refresh reuses an unchanged record summary but invalidates on independent authority commits',async t=>{
  const root=await mkdtemp(join(tmpdir(),'desk-usage-'));
  const path=join(root,'desk.db');
  const writer=new DatabaseSync(path);
  writer.exec(`CREATE TABLE project(id,name); INSERT INTO project VALUES('p','project');
    CREATE TABLE task(id,project_id,seq,title); INSERT INTO task VALUES('t','p',1,'A');
    CREATE TABLE event(task_id,kind,payload_json);
    CREATE TABLE subagent_event(task_id,payload_json);
    CREATE TABLE subagent(task_id,info_json);`);
  const reader=new DatabaseSync(path,{readOnly:true});
  const preview=previews();
  t.after(async()=>{reader.close();writer.close();await preview.close();await rm(root,{force:true,recursive:true});});
  const storage=new LibraryStorage({uploadsDir:root,db:()=>reader,previews:preview,documents:()=>[]});
  const first=await storage.read();
  assert.equal((await storage.read(true)).records,first.records);
  writer.exec("INSERT INTO event VALUES('t','assistant','hello')");
  assert.equal((await storage.read(true)).records.bytes,5);
  writer.exec("UPDATE event SET payload_json='수정'");
  assert.equal((await storage.read(true)).records.bytes,6);
  writer.exec("DELETE FROM event");
  assert.equal((await storage.read(true)).records.bytes,0);
});

test('manual cleanup cannot be bypassed by shutdown or crash cleanup after a preview file is replaced',async t=>{
  const root=await mkdtemp(join(tmpdir(),'desk-replaced-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cache=new TemporaryFiles(root,{managed:true});
  const target=await cache.receive(new Response('test',{headers:{'content-length':'4'}}));
  assert(target.kind==='file');
  const folder=dirname(target.path),other=join(folder,'other');
  await writeFile(other,'other');
  await writeFile(target.path,'replacement');
  await assert.rejects(cache.discard(target.path));
  await cache.close();
  assert.equal(await readFile(target.path,'utf8'),'replacement');
  assert.equal(await readFile(other,'utf8'),'other');
  await utimes(folder,1,1);
  await new TemporaryFiles(root,{managed:true}).close();
  assert.equal(await readFile(other,'utf8'),'other');
  assert.equal(await readFile(target.path,'utf8'),'replacement');
});
