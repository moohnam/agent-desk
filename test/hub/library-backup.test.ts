import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { LibraryBackup } from '../../hub/src/library-backup.ts';
import { LibraryArchive } from '../../hub/src/library-archive.ts';

function fixture() {
  const root=mkdtempSync(join(tmpdir(),'desk-library-'));
  const data=join(root,'data'), folder=join(root,'backup');
  mkdirSync(data); mkdirSync(folder);
  const db=new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE project (id TEXT, name TEXT);
    CREATE TABLE task(id TEXT, title TEXT, seq INTEGER, project_id TEXT, kind TEXT);
    CREATE TABLE event(id INTEGER, task_id TEXT, ts TEXT, kind TEXT, payload_json TEXT, session_id TEXT DEFAULT 's');
    INSERT INTO project VALUES ('p','프로젝트');
    INSERT INTO task VALUES ('t','테스트',1,'p',NULL);
    INSERT INTO event(id,task_id,ts,kind,payload_json) VALUES
    (1,'t','time','user','{"text":"사용자 원문","mode":"notExported"}'),
    (2,'t','time','assistant','{"text":"작성 중","streamId":"s"}'),
    (3,'t','time','tool_result','{"text":"notExported"}'),
    (4,'t','time','user','{"text":"notExported","handoff":"request"}');
  `);
  const archive=new LibraryArchive(':memory:');
  archive.save({source:'',task:'t',href:'docs.md',name:'docs.md',projectId:'p',project:'프로젝트',seq:1,title:'테스트',bytes:Buffer.from('버전 1')});
  const service=new LibraryBackup(()=>db,data,'source',archive);
  const setup={folder,password:'암호를저장하지않습니다1234'};
  return {service,db,archive,setup,data,folder,cleanup(){
    service.close(); db.close(); archive.close(); rmSync(root,{force:true,recursive:true});
  }};
}

test('encrypted library backup preserves the selected snapshot without replaying or exporting tool data',async t=>{
  const f=fixture(); t.after(f.cleanup);
  const {service,setup,db,archive,data,folder}=f;
  await assert.rejects(service.action({...setup,folder:data,action:'create'}),/분리/);
  await service.action({...setup,action:'create'});
  assert.equal(service.snapshots().length,0);
  const bytes=readFileSync(join(folder,readdirSync(folder)[0]));
  for(const secret of ['사용자 원문',setup.password,'버전 1']) assert(!bytes.includes(secret));
  await assert.rejects(service.action({...setup,action:'unlock',password:'wrong'}),/암호/);
  assert.equal(service.snapshots().length,0);
  await service.action({...setup,action:'unlock'});
  const [snap]=service.snapshots();
  assert(!JSON.stringify(snap).includes('notExported'));
  assert.equal(snap.threads[0].messages.length,2);
  assert.equal(snap.threads[0].messages[1].incomplete,true);
  db.exec('DELETE FROM event'); archive.db.exec('DELETE FROM archive');
  await service.action({action:'save'});
  assert.equal(service.snapshots()[0].id,snap.id);
  assert.equal(Buffer.from(snap.documents[0].base64,'base64').toString(),'버전 1');
  await service.action({action:'open',id:service.status().ids[0]});
  assert.equal(service.snapshots()[0].threads.length,0);
  await service.action({action:'lock'});
  assert.deepEqual(service.snapshots(),[]);
  const other=new LibraryBackup(()=>db,data,'foreign',archive); t.after(()=>other.close());
  await other.action({...setup,action:'unlock',id:snap.id});
  assert.deepEqual(other.snapshots()[0],snap);
  await assert.rejects(other.action({action:'save'}));
  assert.equal(db.prepare('SELECT count(*) n FROM event').get()?.n,0);
});

test('corruption never discards an older copy, auto backup stops on lock',async t=>{
  const {service,setup,folder,cleanup}=fixture(); t.after(cleanup);
  await service.action({...setup,action:'create'});
  await service.action({...setup,action:'unlock'});
  const old=service.status().selected;
  await service.action({action:'save'});
  const newest=join(folder,'desk-'+service.status().ids[0]+'.deskbackup');
  const bytes=readFileSync(newest); bytes[bytes.length-1]^=1; writeFileSync(newest,bytes);
  await assert.rejects(service.action({action:'save'}));
  assert.equal(readdirSync(folder).length,2);
  assert.equal((await service.action({action:'auto',enabled:true})).auto,true);
  await service.action({action:'lock'});
  assert(!service.status().auto);
  await assert.rejects(service.action({...setup,action:'unlock'}));
  await service.action({...setup,action:'unlock',id:old});
  assert.equal(service.status().selected,old);
});

test('retention protects the selected older copy, ignores unrelated files and refuses a changed folder',async t=>{
  const {service,setup,folder,cleanup}=fixture(); t.after(cleanup);
  await service.action({...setup,action:'create'});
  await service.action({...setup,action:'unlock'});
  const first=service.status().selected;
  writeFileSync(join(folder,'other-file'),'keep');
  for(let i=0;i<9;i++){
    await new Promise(resolve=>setTimeout(resolve,3));
    await service.action({action:'save'});
  }
  assert.equal(service.status().ids.length,8);
  assert.equal(service.status().ids.at(-1),first);
  assert.equal(readFileSync(join(folder,'other-file'),'utf8'),'keep');
  await service.action({action:'open',id:service.status().ids[0]});
  await service.action({action:'save'});
  assert.equal(service.status().ids.length,7);
  rmSync(folder,{recursive:true}); mkdirSync(folder);
  await assert.rejects(service.action({action:'save'}));
  assert.deepEqual(readdirSync(folder),[]);
});
