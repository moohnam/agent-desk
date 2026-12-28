import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {LocalOutputJournal} from '../../hub/src/runner/local-output-journal.ts';
import {LocalRunnerOutbox} from '../../hub/src/runner/local-outbox.ts';
import {ReplyStream} from '../../hub/src/runner/reply-stream.ts';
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

const piece=(text:string,revision:number,more={},sessionId='s',streamId='44444444-4444-4444-8444-444444444444'):RunnerToHub=>({type:'event',sessionId,event:{kind:'assistant',text,streamId,revision,...more}});

test('a reply written while the hub is away keeps one place, in the queue and on disk, across a restart',t=>{
  const {path,cleanup}=directory();t.after(cleanup);
  let journal=new LocalOutputJournal(path),queue=new LocalRunnerOutbox(undefined,undefined,journal);
  const disk=()=>[...journal.recover()].map(row=>[row.sequence,JSON.parse(row.line)]);
  const packets:any[]=[],write=(line:string)=>{packets.push(JSON.parse(line));return true;};
  const waiting=()=>[[1,piece('하나 둘',2)],[2,piece('다른 세션',1,{},'other')],[3,identity]];
  queue.enqueue(piece('하나',1));queue.enqueue(piece('다른 세션',1,{},'other'));queue.enqueue(piece('하나 둘',2));queue.enqueue(identity);
  assert.ok(queue.pendingBytes>0);queue.commit();assert.equal(queue.pendingBytes,0);
  assert.deepEqual(disk(),waiting(),'changed before it was saved');
  queue.enqueue(piece('하나 둘 셋',3));assert.ok(queue.hasChanges&&queue.pendingBytes>0);queue.commit();
  assert.equal(queue.pendingBytes,0);assert.deepEqual(disk()[0],[1,piece('하나 둘 셋',3)],'and after');
  // Sent, but the receipt is lost: the hub ignores that sequence from now on, so it must not change.
  queue.enqueue(piece('하나 둘 셋 넷',4));
  const through=queue.flush(true,write);
  assert.deepEqual(packets.splice(0).map(p=>p.sequence),[1,2,3]);assert.deepEqual(disk()[0],[1,piece('하나 둘 셋 넷',4)],'saved before it is sent');
  queue.enqueue(piece('다섯',5));queue.enqueue(output);queue.enqueue(piece('여섯',6));queue.enqueue(piece('전체',7,{streamComplete:true}));queue.commit();
  assert.deepEqual(disk().slice(3),[[4,piece('전체',7,{streamComplete:true})],[5,output]]);
  journal.close();journal=new LocalOutputJournal(path);queue=new LocalRunnerOutbox(undefined,undefined,journal);
  queue.enqueue(piece('재시작 뒤',2,{},'other'));
  queue.flush(true,write);
  assert.deepEqual(packets.map(p=>[p.sequence,p.message]),[[1,piece('하나 둘 셋 넷',4)],...waiting().slice(1),
    [4,piece('전체',7,{streamComplete:true})],[5,output],[6,piece('재시작 뒤',2,{},'other')]],'what may have been sent before the restart stays as it was');
  assert.equal(through,3);queue.acknowledge(6);queue.commit();assert.deepEqual(disk(),[]);journal.close();
});

test('the rest of a reply fits a full queue, and a failed save loses none of it',t=>{
  const {path,cleanup}=directory();t.after(cleanup);
  const journal=new LocalOutputJournal(path),queue=new LocalRunnerOutbox(2,2048,journal);
  queue.enqueue(piece('처음',1));queue.commit();queue.enqueue(identity);
  assert.equal(queue.full,true);
  const original=journal.commit.bind(journal);journal.commit=()=>{throw new Error('disk full');};
  const last=piece('끝까지'.repeat(300),2,{streamComplete:true});
  assert.equal(queue.enqueue(last).dropped,false);assert.throws(()=>queue.commit(),/disk full/);
  journal.commit=original;queue.commit();
  assert.deepEqual([...journal.recover()].map(row=>JSON.parse(row.line)),[last,identity]);
  journal.close();
});

test('eight sessions writing for half an hour while the hub is away lose no reply',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {path,cleanup}=directory();t.after(cleanup);
  const journal=new LocalOutputJournal(path),queue=new LocalRunnerOutbox(undefined,undefined,journal),ends:string[]=[];
  let pieces=0;
  const replies=Array.from({length:8},(_,i)=>new ReplyStream(event=>{
    pieces++;assert.equal(queue.enqueue({type:'event',sessionId:'s'+i,event}).dropped,false);
  },true));
  for(let minute=0;minute<30;minute++)for(let step=1;step<=600;step++){
    replies.forEach((reply,i)=>{reply.append('가나다라마');if(step===600){ends.push(`${i}:${minute}`);reply.finish(`${i}:${minute}`);}});
    t.mock.timers.tick(100);
  }
  queue.commit();
  assert.ok(pieces>20_000,'more pieces than the queue has room for: '+pieces);
  assert.deepEqual([...journal.recover()].map(row=>JSON.parse(row.line).event.text),ends);
  journal.close();
});
