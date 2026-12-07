import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../../hub/src/db.ts';
import { initQueueOrder } from '../../hub/src/queue-order.ts';
import type { Approval, Question } from '../../shared/api.ts';

const approval = (id:string,created_at='2030-01-01T00:00:00.000Z'):Approval => ({
  id,session_id:'session',task_id:'task',tool_name:'write_file',input:{},status:'pending',created_at,
});
const question = (id:string,created_at='1990-01-01T00:00:00.000Z'):Question => ({
  id,session_id:'session',task_id:'task',text:'질문',status:'pending',answer:null,created_at,answered_at:null,
});

function sessionFixture(store:Store, taskId:string, sessionId:string) {
 const at='2026-01-01T00:00:00.000Z';
 store.createProject({id:'p',name:'test',root_path:'/tmp/test',created_at:at});
 store.createTask({id:taskId,project_id:'p',title:'test',status:'running',checkpoint_md:null,created_by:'me',created_at:at,updated_at:at});
 store.createSession({id:sessionId,task_id:taskId,engine:'codex',engine_session_id:null,cwd:'/tmp/test',source:'app',status:'running',runner_id:'r',created_at:at,permission_mode:'default',model:null,effort:null});
}

test('mixed receipt order ignores producer timestamps, persists and only reads on replay',t=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-queue-order-'));
  let store=new Store(join(dir,'desk.db'));
  t.after(()=>{store.database.close();rmSync(dir,{recursive:true,force:true});});
  sessionFixture(store,'task','session');
  const a=approval('z');store.createApproval(a);
  const q=question('a');store.createQuestion(q);
  const event=store.addEvent('session','task','assistant',{text:'비동기 질문',questions:[{question:'어떻게 할까요?'}]},'1900-01-01T00:00:00.000Z');
  const ask=store.openAsyncQuestion('task')!;
  const connection=store.queueOrder('peer','workspace','a');
  assert.deepEqual([a.queue_order,q.queue_order,ask.queue_order,connection],[1,2,3,4]);
  assert.equal(ask.event_id,event.id);
  const changes=()=>store.database.prepare('SELECT total_changes() AS n').get()!.n;
  const before=changes();
  assert.equal(store.pendingApprovals()[0].queue_order,1);
  assert.equal(store.getApproval(a.id)!.queue_order,1);
  assert.equal(store.pendingQuestions()[0].queue_order,2);
  assert.equal(store.getQuestion(q.id)!.queue_order,2);
  assert.equal(store.openAsyncQuestion('task')!.queue_order,3);
  assert.equal(store.queueOrder('peer','workspace','a'),4);
  assert.equal(changes(),before);
  store.database.close();store=new Store(join(dir,'desk.db'));
  assert.equal(store.getApproval(a.id)!.queue_order,1);
  assert.equal(store.getQuestion(q.id)!.queue_order,2);
  assert.equal(store.openAsyncQuestion('task')!.queue_order,3);
  assert.equal(store.queueOrder('peer','workspace','a'),4);
  assert.equal(store.queueOrder('other-peer','workspace','a'),5);
  assert.equal(store.queueOrder('peer','approval','a'),6);
});

test('legacy approvals of every status receive their original mixed order before replay',t=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-queue-legacy-'));
  let store=new Store(join(dir,'desk.db'));
  t.after(()=>{store.database.close();rmSync(dir,{recursive:true,force:true});});
  sessionFixture(store,'t','s');
  // Insert through the old schema paths, without the new receipt allocator.
  store.database.exec('DROP TRIGGER queue_receipt_approval; DROP TRIGGER queue_receipt_question; DROP TRIGGER queue_receipt_event');
  store.database.prepare('INSERT INTO approval VALUES (?,?,?,?,?,?,?)').run('a','s','t','write','{}','pending','2000-01-03');
  store.database.prepare('INSERT INTO approval VALUES (?,?,?,?,?,?,?)').run('done','s','t','write','{}','allowed','2000-01-01');
  store.database.prepare('INSERT INTO approval VALUES (?,?,?,?,?,?,?)').run('lost','s','t','write','{}','lost','1999-01-01');
  store.database.prepare('INSERT INTO approval VALUES (?,?,?,?,?,?,?)').run('denied','s','t','write','{}','denied','1999-02-01');
  // Equal timestamps use stable identities rather than insertion order.
  store.database.prepare('INSERT INTO approval VALUES (?,?,?,?,?,?,?)').run('b-same','s','t','write','{}','pending','2000-01-04');
  store.database.prepare('INSERT INTO approval VALUES (?,?,?,?,?,?,?)').run('a-same','s','t','write','{}','pending','2000-01-04');
  store.database.prepare('INSERT INTO question VALUES (?,?,?,?,?,?,?,?)').run('q','s','t','?', 'pending',null,'2000-01-02',null);
  store.database.prepare('INSERT INTO event(session_id,task_id,ts,kind,payload_json) VALUES (?,?,?,?,?)')
    .run('s','t','2000-01-01','assistant',JSON.stringify({questions:[{question:'?'}]}));
  // An answered historic async question must not consume a migration receipt.
  store.database.prepare('INSERT INTO event(session_id,task_id,ts,kind,payload_json) VALUES (?,?,?,?,?)')
    .run('s','answered','1990-01-01','assistant',JSON.stringify({questions:[{question:'?'}]}));
  store.database.prepare('INSERT INTO event(session_id,task_id,ts,kind,payload_json) VALUES (?,?,?,?,?)')
    .run('s','answered','1990-01-02','user',JSON.stringify({text:'답변'}));
  store.database.exec('DELETE FROM queue_receipt_meta');
  store.database.close();store=new Store(join(dir,'desk.db'));
  const ids=['lost','denied','done','a','a-same','b-same'];
  assert.deepEqual(ids.map(id=>store.getApproval(id)!.queue_order),[1,2,3,6,7,8]);
  assert.deepEqual([store.openAsyncQuestion('t')!.queue_order,store.getQuestion('q')!.queue_order],[4,5]);
  assert.equal(store.database.prepare('SELECT count(*) AS n FROM queue_receipt').get()!.n,8);
  assert.equal(store.openAsyncQuestion('answered'),null);
  const next=question('new','1980-01-01');store.createQuestion(next);assert.equal(next.queue_order,9);
  for(const id of ['lost','denied'])store.setApprovalStatus(id,'pending');
  store.database.close();store=new Store(join(dir,'desk.db'));
  assert.equal(store.database.prepare('SELECT count(*) AS n FROM queue_receipt').get()!.n,9);
  assert.deepEqual(ids.map(id=>store.getApproval(id)!.queue_order),[1,2,3,6,7,8]);
  assert.equal(store.getQuestion('new')!.queue_order,9);
});

test('v1 migration restores skipped approvals without reversing existing receipt order',t=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-queue-v1-'));
  let store=new Store(join(dir,'desk.db'));
  t.after(()=>{store.database.close();rmSync(dir,{recursive:true,force:true});});
  const received=approval('received','2000-01-03');store.createApproval(received);
  // Once receipt allocation exists, a producer clock must not reorder known rows.
  const earlierClock=question('earlier-clock','1980-01-01');store.createQuestion(earlierClock);
  store.queueOrder('remote','approval','remote');
  store.database.exec("DROP TRIGGER queue_receipt_approval; DELETE FROM queue_receipt_meta WHERE key='seeded_v2'");
  for(const [id,status,at] of [['lost','lost','1999-01-01'],['allowed','allowed','2000-01-02'],['denied','denied','2000-01-04']])
    store.database.prepare('INSERT INTO approval VALUES (?,?,?,?,?,?,?)').run(id,'s','t','write','{}',status,at);
  store.database.close();store=new Store(join(dir,'desk.db'));
  const orders=()=>[store.getApproval('lost')!.queue_order,store.getApproval('allowed')!.queue_order,
    store.getApproval('received')!.queue_order,store.getQuestion('earlier-clock')!.queue_order,
    store.queueOrder('remote','approval','remote'),store.getApproval('denied')!.queue_order];
  assert.deepEqual(orders(),[1,2,3,4,5,6]);
  const fresh=approval('fresh','1900-01-01');store.createApproval(fresh);
  assert.ok(fresh.queue_order!>6);
  store.setApprovalStatus('lost','pending');store.setApprovalStatus('denied','pending');
  store.database.close();store=new Store(join(dir,'desk.db'));
  assert.deepEqual(orders(),[1,2,3,4,5,6]);
  assert.equal(store.getApproval('fresh')!.queue_order,fresh.queue_order);
});

test('receipt allocation participates in the surrounding hub transaction',t=>{
  const store=new Store(':memory:');t.after(()=>store.database.close());
  store.database.exec('SAVEPOINT operation');
  store.createApproval(approval('rollback'));
  store.database.exec('ROLLBACK TO operation; RELEASE operation');
  assert.equal(store.getApproval('rollback'),undefined);
  assert.equal(store.database.prepare('SELECT count(*) AS n FROM queue_receipt').get()!.n,0);
  const q=question('accepted');store.createQuestion(q);assert.equal(q.queue_order,1);
});

test('receipt failure rolls back autocommit approval, question and async event inserts',t=>{
  const store=new Store(':memory:');t.after(()=>store.database.close());
  store.database.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON queue_receipt
    BEGIN SELECT RAISE(ABORT,'receipt unavailable'); END;`);
  assert.throws(()=>store.createApproval(approval('failed')),/receipt unavailable/);
  assert.throws(()=>store.createQuestion(question('failed')),/receipt unavailable/);
  assert.throws(()=>store.addEvent('s','t','assistant',{questions:[{question:'?'}]}),/receipt unavailable/);
  for (const table of ['approval','question','event'])
    assert.equal(store.database.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n,0);
});

test('standalone SSH database allocates its receipt atomically at insert',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('CREATE TABLE ssh_enrollment_request(id TEXT PRIMARY KEY)');initQueueOrder(db);
  db.prepare('INSERT INTO ssh_enrollment_request VALUES (?)').run('first');
  assert.deepEqual({...db.prepare('SELECT source,kind,id,seq FROM queue_receipt').get()},
    {source:'',kind:'workspace',id:'first',seq:1});
  db.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON queue_receipt
    BEGIN SELECT RAISE(ABORT,'receipt unavailable'); END;`);
  assert.throws(()=>db.prepare('INSERT INTO ssh_enrollment_request VALUES (?)').run('failed'),/receipt unavailable/);
  assert.equal(db.prepare("SELECT 1 FROM ssh_enrollment_request WHERE id='failed'").get(),undefined);
});

test('all async questions retain receipt order and explicit answers remove only their target',()=>{
 const store=new Store(':memory:');
 try {
  sessionFixture(store,'task','session');
  const first=store.addEvent('session','task','assistant',{text:'first',questions:[{question:'first?'}]},'2030-01-01');
  const second=store.addEvent('session','task','assistant',{text:'second',questions:[{question:'second?'}]},'2000-01-01');
  assert.deepEqual(store.openAsyncQuestions('task').map(q=>[q.event_id,q.queue_order]),[[second.id,2],[first.id,1]]);
  store.addEvent('session','task','user',{text:'answer',async_question_id:second.id});
  assert.deepEqual(store.openAsyncQuestions('task').map(q=>[q.event_id,q.queue_order]),[[first.id,1]]);
 }finally{store.database.close();}
});
