import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {WorkspaceAuth} from '../../hub/src/collaboration/auth.ts';
import {workspaceServer} from '../../hub/src/collaboration/server.ts';
import {Collaboration} from '../../hub/src/collaboration/service.ts';

const a={id:'a',device:'one'},b={id:'b',device:'two'};
/** A real server where the token is the member's ID. */
async function fixture(t:TestContext){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-retry-')));
  for(const name of ['one','two'])mkdirSync(join(dir,name));
  const db=new DatabaseSync(':memory:'),s=new Collaboration(db);
  const p=s.create('demo',join(dir,'one'),a.id,'민지'),q=s.create('other',join(dir,'two'),a.id,'민지');
  for(const project of [p,q])s.change(a,project,b.id,'준호','Editor');
  const auth={identify:(id:string)=>({id,device:id})} as unknown as WorkspaceAuth;
  const server=workspaceServer(s,auth).listen(0,'127.0.0.1');
  t.after(()=>{server.closeAllConnections();server.close();db.close();rmSync(dir,{recursive:true,force:true});});
  await once(server,'listening');
  const call=async(who:string,body:object)=>{
    const r=await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/rpc`,{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer '+who},body:JSON.stringify({device:'d',project:p,...body})});
    const value=await r.json();
    return r.ok?value:{status:r.status,error:value.error};
  };
  const make=(who:string,body:object={})=>call(who,{action:'createThread',title:'새 대화',visibility:'project',users:[],...body});
  const threads=()=>Number(db.prepare('SELECT count(*) AS n FROM threads').get()!.n);
  return {db,s,p,q,call,make,threads,first:s.state(a,p).threads[0].id};
}

test('같은 요청 ID로 다시 만든 스레드는 처음 것이고 첫 글도 처음 접수된 요청으로 이어진다',async t=>{
  const {make,call,threads,s,p,q}=await fixture(t),before=threads();
  const id=await make('b',{key:'first'});
  const send=(thread:string)=>call('b',{action:'submit',input:{key:'first',thread,engine:'codex',text:'점검'}});
  const {seq}=await send(id);
  assert.equal(await make('b',{key:'first'}),id);
  assert.equal((await send(await make('b',{key:'first',device:'other'}))).seq,seq);
  assert.equal(threads(),before+1);
  for(const other of [{title:'다른 대화'},{visibility:'private'},{visibility:'selected',users:['a']}])
    assert.equal((await make('b',{key:'first',...other})).status,409);
  assert.equal(threads(),before+1);
  // The scope may have changed since, and the retry does not change it back.
  s.setAccess(b,p,id,'private',[],1);
  assert.equal(await make('b',{key:'first'}),id);
  assert.equal(s.state(b,p,id).threads.find(x=>x.id===id)!.access!.visibility,'private');
  // An earlier hub sends no ID: every request makes a thread.
  assert.notEqual(await make('b'),await make('b'));
  assert.notEqual(await make('b',{key:'first',project:q}),id);
  for(const key of ['',' x','x'.repeat(161),7,null])assert.equal((await make('b',{key})).status,400);
});

test('같은 요청 ID로 다시 만든 포크는 하나만 생긴다',async t=>{
  const {call,threads,first}=await fixture(t),before=threads();
  const fork=(body:object={})=>call('b',{action:'fork',title:'복사본',parent:first,key:'fork-1',...body});
  const id=await fork();
  assert.equal(await fork(),id);assert.equal(threads(),before+1);
  assert.equal((await fork({title:'다른 이름'})).status,409);
  assert.notEqual(await fork({key:'fork-2'}),id);assert.equal(threads(),before+2);
});

test('다시 만들 때도 지금의 권한을 따르고, 다른 멤버는 요청 ID가 쓰였는지 알 수 없다',async t=>{
  const {make,call,s,p}=await fixture(t);
  s.change(a,p,'c','지우','Editor');
  const picked={key:'secret',visibility:'selected',users:['c']},id=await make('b',picked);
  const mine=await make('a',{key:'secret',title:'내 대화'});
  assert.match(mine,/^[\da-f-]{36}$/);
  assert.notEqual(mine,id);
  assert.equal(JSON.stringify(await call('a',{action:'sync'})).includes(id),false);
  for(const who of ['a','b','c'])for(const action of ['sync','state'])
    assert.equal(JSON.stringify(await call(who,{action})).includes('secret'),false);
  // Someone it was shared with left: it was made already, so this is no longer checked.
  s.change(a,p,'c','',null);
  assert.equal(await make('b',picked),id);
  s.change(a,p,'b','',null);
  assert.equal((await make('b',picked)).status,403);
});

test('쓰기 요청은 고른 뒤 권한이 바뀌었으면 거절하고, 이미 접수된 요청의 재시도는 받는다',async t=>{
  const {call,s,p,first:thread,db}=await fixture(t);
  const epoch=async()=>(await call('b',{action:'sync'})).projects.find((x:{id:string})=>x.id===p).writeEpoch;
  const send=(key:string,writeEpoch?:unknown,text='#write 수정')=>call('b',{action:'submit',input:{key,thread,engine:'codex',text,writeEpoch}});
  const was=await epoch(),kept=await send('w1',was);
  assert.equal(kept.write,true);
  assert.equal('writeEpoch' in kept,false);
  // Both changes ended before the hub looked again.
  s.change(a,p,b.id,'','Viewer');s.change(a,p,b.id,'','Editor');
  const {status,error}=await send('w2',was);
  assert.deepEqual([status,/다시 고르세요/.test(error)],[409,true]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM turns WHERE request_key='w2'").get()!.n,0);
  assert.equal((await send('w1',was)).seq,kept.seq);
  assert.equal((await send('w2',await epoch())).write,true);
  // Reading needs no choice, and an earlier hub sends none.
  assert.equal((await send('r',was,'읽기')).write,false);
  assert.equal((await send('w3')).write,true);
  for(const bad of [-1,1.5,'0',null])assert.equal((await send('x',bad)).status,400);
});

test('새 허브가 지원 여부를 알 수 있고, 이전 DB를 변환한 뒤 이전 버전도 계속 쓸 수 있다',async t=>{
  const {call,make,db,p,threads}=await fixture(t);
  assert.equal((await call('a',{action:'catalog'})).requestGuards,true);
  await make('a',{key:'kept'});
  db.exec('DROP INDEX thread_request;ALTER TABLE thread_meta DROP COLUMN request_key;ALTER TABLE thread_meta DROP COLUMN payload');
  let next=new Collaboration(db);
  const id=next.fork(a,p,'새 대화',undefined,'project',[],'kept');
  assert.equal(next.fork(a,p,'새 대화',undefined,'project',[],'kept'),id);
  // The previous version's own statements, which name neither column.
  db.prepare('INSERT INTO threads VALUES(?,?,?,?)').run('old',p,'이전 버전',null);
  db.prepare('INSERT INTO thread_meta(thread,at,updated) VALUES(?,?,?)').run('old',1,1);
  db.prepare('INSERT INTO thread_access(thread,creator,visibility,users) VALUES(?,?,?,?)').run('old',a.id,'project','[]');
  const schema=()=>db.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all();
  const was=schema(),count=threads();
  next=new Collaboration(db);
  assert.deepEqual(schema(),was);
  assert.equal(next.fork(a,p,'새 대화',undefined,'project',[],'kept'),id);
  assert.equal(threads(),count);
  // IDs live and end with their threads.
  assert.equal(db.prepare('SELECT count(*) AS n FROM thread_meta').get()!.n,count);
  assert.match(JSON.stringify(db.prepare('EXPLAIN QUERY PLAN SELECT thread FROM thread_meta WHERE request_key=?').all('x')),/thread_request/);
});
