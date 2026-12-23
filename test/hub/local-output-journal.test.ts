import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {LocalOutputJournal} from '../../hub/src/runner/local-output-journal.ts';
import {LocalRunnerOutbox} from '../../hub/src/runner/local-outbox.ts';
import {Store} from '../../hub/src/db.ts';
import type {RunnerToHub} from '../../shared/protocol.ts';

const output:RunnerToHub={type:'event',sessionId:'s',event:{kind:'assistant',text:'진행 중'}};
const identity:RunnerToHub={type:'engine_session',sessionId:'s',engineSessionId:'native'};
const receipt:RunnerToHub={type:'event',sessionId:'s',event:{kind:'status',state:'request_receipt',detail:{id:'example',phase:'received'}}};
function directory(){
  const root=mkdtempSync(join(tmpdir(),'desk-output-'));
  return {path:join(root,'out.db'),root,cleanup:()=>rmSync(root,{recursive:true,force:true})};
}
test('restarting after hub commit but before ACK recovers the same sequence and never repeats controls', t=>{
  const {path,root,cleanup}=directory();t.after(cleanup);
  const dbPath=join(root,'desk.db');
  let store=new Store(dbPath);
  let journal=new LocalOutputJournal(path);
  const stream=journal.stream;
  let queue=new LocalRunnerOutbox(undefined,undefined,journal);
  queue.enqueue(output);
  queue.enqueue({type:'busy',sessionId:'s',busy:true});
  queue.enqueue(identity);
  queue.enqueue(receipt);
  assert.deepEqual([...journal.recover()],[]);
  queue.commit();
  const sent:number[]=[];
  const deliver=(line:string)=>{
    const message=JSON.parse(line);
    if(message.type==='output' && store.rememberLocalOutput('local',journal.stream,message.sequence))sent.push(message.sequence);
    return true;
  };
  queue.flush(true,deliver);
  queue.acknowledge(1); // Only in memory when both processes exit.
  store.database.close();journal.close();
  journal=new LocalOutputJournal(path);
  store=new Store(dbPath);
  assert.equal(journal.stream,stream);
  assert.deepEqual([...journal.recover()].map(item=>JSON.parse(item.line)),[output,identity,receipt]);
  queue=new LocalRunnerOutbox(undefined,undefined,journal);
  assert.throws(()=>queue.flush(false,deliver),/저장 확인/);
  const through=queue.flush(true,deliver);
  assert.deepEqual(sent,[1,3,4]);
  queue.acknowledge(through);queue.commit();journal.close();
  journal=new LocalOutputJournal(path);
  assert.deepEqual([...journal.recover()],[]);
  queue=new LocalRunnerOutbox(undefined,undefined,journal);
  queue.enqueue(output);queue.flush(true,deliver);
  assert.deepEqual(sent,[1,3,4,5]);
  store.database.close();journal.close();
});

test('refuse to overtake an uncommitted batch or evict a durable entry when full',t=>{
  const {path,cleanup}=directory();t.after(cleanup);
  const journal=new LocalOutputJournal(path);
  const queue=new LocalRunnerOutbox(2,2048,journal);
  const original=journal.commit.bind(journal);
  const packets:number[]=[];
  const write=(line:string)=>{packets.push(JSON.parse(line).sequence);return true;};
  queue.enqueue(output);
  journal.commit=()=>{throw new Error('disk full');};
  assert.throws(()=>queue.flush(true,write),/disk full/);
  queue.enqueue(identity);
  assert.equal(queue.enqueue(receipt).dropped,true);
  assert.deepEqual(packets,[]);
  journal.commit=original;
  queue.flush(true,write);
  assert.deepEqual(packets,[1,2]);
  assert.deepEqual([...journal.recover()].map(row=>row.sequence),[1,2]);
  queue.acknowledge(1);queue.enqueue(receipt);queue.commit();
  assert.deepEqual([...journal.recover()].map(row=>row.sequence),[2,4]);
  journal.close();
});
