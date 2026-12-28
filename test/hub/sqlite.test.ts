import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ReusingDatabase} from '../../hub/src/sqlite.ts';
import {Store} from '../../hub/src/db.ts';

const rows=(value:unknown)=>JSON.parse(JSON.stringify(value));
function open(){
  const db=new ReusingDatabase(':memory:');
  db.exec('CREATE TABLE item(id INTEGER PRIMARY KEY,name TEXT);INSERT INTO item(name) VALUES (\'a\'),(\'b\'),(\'c\')');
  return db;
}

test('the same SQL is compiled once and leaves nothing of the previous call behind',()=>{
  const db=open(),sql='SELECT name FROM item WHERE id=?';
  assert.equal(db.prepare(sql),db.prepare(sql));
  assert.deepEqual(rows(db.prepare(sql).get(1)),{name:'a'});
  assert.equal(db.prepare(sql).get(),undefined,'a missing argument is NULL, not the last call\'s value');
  assert.throws(()=>db.prepare('INSERT INTO item(id,name) VALUES(?,?)').run(1,'x'),/UNIQUE/);
  assert.equal(db.prepare('INSERT INTO item(id,name) VALUES(?,?)').run(4,'d').changes,1,'usable after a failed call');
  db.close();
});

test('overlapping reads of the same SQL do not disturb each other',()=>{
  const db=open(),sql='SELECT id FROM item ORDER BY id',seen:number[]=[];
  for(const {id} of db.prepare(sql).iterate() as Iterable<{id:number}>){
    seen.push(id);
    assert.equal(db.prepare(sql).all().length,3);
    assert.equal([...db.prepare(sql).iterate()].length,3);
  }
  assert.deepEqual(seen,[1,2,3]);
  const held=db.prepare(sql),walk=held.iterate();walk.next();held.get();
  assert.deepEqual(rows(walk.next().value),{id:2},'also through one held statement');
  db.close();
});

test('kept statements follow schema changes, including rolled back ones, and do not block them',()=>{
  const db=open(),all='SELECT * FROM item WHERE id=1';
  assert.deepEqual(rows(db.prepare(all).get()),{id:1,name:'a'});
  db.exec("BEGIN;ALTER TABLE item ADD COLUMN extra TEXT DEFAULT 'e'");
  assert.deepEqual(rows(db.prepare(all).get()),{id:1,name:'a',extra:'e'});
  db.exec('ROLLBACK');
  assert.deepEqual(rows(db.prepare(all).get()),{id:1,name:'a'});
  db.exec('DROP TABLE item');
  assert.throws(()=>db.prepare(all).get(),/no such table/);
  db.exec("CREATE TABLE item(name TEXT,id INTEGER);INSERT INTO item VALUES('new',1)");
  assert.deepEqual(rows(db.prepare(all).get()),{name:'new',id:1});
  db.close();
});

test('a closed database refuses, and a reopened one starts afresh',()=>{
  const db=open(),sql='SELECT 1 AS n';db.prepare(sql).get();
  db.close();
  assert.throws(()=>db.prepare(sql),/not open/);
  db.open();
  assert.deepEqual(rows(db.prepare(sql).get()),{n:1});
  db.close();
});

test('generated SQL cannot grow the set without bound or push out what is in use',()=>{
  const db=open(),hot='SELECT count(*) AS n FROM item',first=db.prepare(hot),old=db.prepare('SELECT -1 AS n');
  for(let i=0;i<2000;i++){db.prepare(`SELECT ${i} AS n`).get();assert.equal(db.prepare(hot),first);}
  assert.notEqual(db.prepare('SELECT -1 AS n'),old,'the least recently used one is dropped');
  assert.deepEqual(rows(old.get()),{n:-1},'whoever still holds it can go on');
  const long=`SELECT 1 AS n /* ${'x'.repeat(8000)} */`;
  assert.notEqual(db.prepare(long),db.prepare(long));
  db.close();
});

test('statement settings never leak to other callers',()=>{
  const db=open(),sql='SELECT id FROM item WHERE id=1';
  assert.deepEqual({...db.prepare(sql,{readBigInts:true}).get()},{id:1n});
  assert.deepEqual({...db.prepare(sql).get()},{id:1});
  assert.throws(()=>db.prepare(sql).setReadBigInts(true),/재사용/);
  db.close();
});

test('the hub\'s own database reuses its statements',()=>{
  const store=new Store(':memory:');
  assert.equal(store.database.prepare('SELECT 1 AS n'),store.database.prepare('SELECT 1 AS n'));
  store.database.close();
});
