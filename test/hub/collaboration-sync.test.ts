import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import {workspaceServer} from '../../hub/src/collaboration/server.ts';
import type {WorkspaceAuth} from '../../hub/src/collaboration/auth.ts';
import {Collaboration} from '../../hub/src/collaboration/service.ts';
import {HttpError} from '../../hub/src/errors.ts';
import {threadPage} from '../../hub/src/collaboration/sync.ts';

const a={id:'a',device:'one'},b={id:'b',device:'two'},out={id:'out',device:'three'};
let key=0;
function fixture(t:TestContext){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-sync-')));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  for(const name of ['one','two'])mkdirSync(join(dir,name));
  writeFileSync(join(dir,'one','src'),'one\ntwo');
  const s=new Collaboration(db),p=s.create('demo',join(dir,'one'),a.id,'민지');
  const thread=s.state(a,p).threads[0].id;
  s.change(a,p,b.id,'준호','Editor');
  return {s,p,thread,db,dir};
}
const send=(s:Collaboration,who:typeof a,p:string,thread:string,text='읽기')=>
  s.submit(who,p,{thread,key:'k'+key++,engine:'codex',text});
function answer(s:Collaboration,who:typeof a,p:string,thread:string,text='읽기',result='답변'){
  const {seq}=send(s,who,p,thread,text);
  s.finish(who,seq,s.claim(who,p,thread,0,seq)!.lease,result);
  return seq;
}
const threadOf=(s:Collaboration,who:typeof a,id:string)=>s.sync(who).projects!.flatMap(p=>p.threads).find(t=>t.id===id);

test('변경 확인은 볼 수 있는 내용이 같으면 짧게 답하고 바뀐 스레드만 rev가 오른다',t=>{
  const {s,p,thread}=fixture(t);
  const other=s.fork(a,p,'다른 스레드');
  for(let i=0;i<50;i++)answer(s,a,p,thread,'요청'.repeat(300));
  const first=s.sync(b);
  assert.equal(first.me,b.id);
  assert.deepEqual(first.projects!.map(x=>[x.id,x.name,x.role]),[[p,'demo','Editor']]);
  assert.deepEqual(first.projects![0].members.map(m=>[m.name,m.role]),[['민지','Owner'],['준호','Editor']]);
  assert.ok(Math.abs(Date.now()-first.projects![0].at!)<60_000);
  assert.deepEqual(s.sync(b,first.tag),{tag:first.tag});
  assert.ok(JSON.stringify(s.sync(b,first.tag)).length<1024);
  assert.ok(s.sync(b,'다른 값').projects);
  assert.ok(s.sync(b,{}).projects);

  let rev=threadOf(s,b,thread)!.rev;
  const still=threadOf(s,b,other)!.rev;
  const grew=(step:string)=>{const next=threadOf(s,b,thread)!.rev;assert.ok(next>rev,step);rev=next;};
  const {seq}=send(s,a,p,thread);grew('대기');
  const {lease}=s.claim(a,p,thread,0,seq)!;grew('실행');
  s.cancel(a,seq);grew('중단');
  s.stopped(a,seq,lease);grew('종료 확인');
  assert.equal(threadOf(s,b,other)!.rev,still);
});

test('역할, 멤버와 공개 범위 변경도 변경 확인에 나타난다',t=>{
  const {s,p,thread}=fixture(t);
  let {tag}=s.sync(a);
  const changed=(step:string)=>{const next=s.sync(a,tag);assert.ok(next.projects,step);tag=next.tag;return next.projects![0];};
  s.change(a,p,b.id,'','Viewer');
  assert.equal(changed('역할').members[1].role,'Viewer');
  assert.equal(s.sync(b).projects![0].role,'Viewer');
  s.setAccess(a,p,thread,'private',[],1);
  assert.equal(changed('공개 범위').threads[0].access!.visibility,'private');
  s.change(a,p,b.id,'',null);
  assert.equal(changed('멤버').members.length,1);
});

test('쓰기 권한을 잃을 때마다 내 writeEpoch가 오르고 실행 중인 읽기 요청은 유지된다',t=>{
  const {s,p,thread}=fixture(t);
  const mine=()=>s.sync(b).projects![0];
  const first=mine().writeEpoch;
  const {seq}=send(s,b,p,thread);
  const {lease}=s.claim(b,p,thread,0,seq)!;
  const {tag}=s.sync(b);
  s.change(a,p,b.id,'','Viewer');
  s.change(a,p,b.id,'','Editor');
  // The role is the same as before, so only this tells a hub that was away.
  assert.equal(mine().role,'Editor');
  assert.equal(mine().writeEpoch,first+1);
  assert.ok(s.sync(b,tag).projects);
  s.finish(b,seq,lease,'계속 실행');
  s.change(a,p,b.id,'',null);
  s.change(a,p,b.id,'준호','Editor');
  assert.equal(mine().writeEpoch,first+2);
  s.change(a,p,b.id,'','Owner');
  assert.equal(mine().writeEpoch,first+2);
  // Another member's changes stay theirs.
  s.change(b,p,a.id,'','Viewer');
  assert.equal(mine().writeEpoch,first+2);
  assert.ok(mine().members.every(m=>!('writeEpoch' in m)));
});

test('볼 수 없는 스레드와 프로젝트는 변경 확인에 흔적을 남기지 않는다',t=>{
  const {s,p,thread,dir}=fixture(t);
  s.change(a,p,'c','서연','Viewer');
  const {tag}=s.sync(b);
  const hidden=s.fork(a,p,'숨긴 제목',undefined,'private');
  const selected=s.fork(a,p,'지정 제목',undefined,'selected',['c']);
  const secret=s.create('숨긴 프로젝트',join(dir,'two'),a.id,'민지');
  for(const id of [hidden,selected])answer(s,a,p,id,'숨긴 질문');
  answer(s,a,secret,s.state(a,secret).threads[0].id);
  s.fork(a,p,'숨긴 포크',hidden);
  assert.deepEqual(s.sync(b,tag),{tag},'숨은 활동은 해시도 바꾸지 않는다');
  assert.equal(s.sync(b).projects!.length,1);
  assert.deepEqual(s.sync(b).projects![0].threads.map(x=>x.id),[thread]);
  assert.deepEqual(s.sync({id:'c',device:'x'}).projects![0].threads.map(x=>x.id),[thread,selected]);
  assert.deepEqual(s.sync(out).projects,[]);

  // Missing, hidden and foreign targets are the same refusal.
  const refusal=(who:typeof a,project:string,id:string)=>{
    try{s.thread(who,project,id);}catch(e){return [(e as {status:number}).status,(e as Error).message].join();}
    assert.fail('거절해야 합니다');
  };
  assert.equal(refusal(b,p,hidden),refusal(b,p,'없는 스레드'));
  assert.equal(refusal(b,secret,'x'),refusal(b,'없는 프로젝트','x'));
  assert.match(refusal(b,p,hidden),/^403/);
  assert.match(refusal(a,secret,thread),/^403/,'다른 프로젝트의 스레드 ID');
});

test('회수된 스레드는 목록과 조회에서 빠지고 복구와 재초대 뒤 처음부터 받을 수 있다',t=>{
  const {s,p,thread}=fixture(t);
  answer(s,a,p,thread);
  const fork=s.fork(b,p,'포크',thread);
  const before=s.sync(b);
  s.setAccess(a,p,thread,'private',[],1);
  assert.deepEqual(s.sync(b,before.tag).projects![0].threads,[],'원본이 막히면 포크도 막힌다');
  for(const id of [thread,fork])assert.throws(()=>s.thread(b,p,id),{status:403});
  s.setAccess(a,p,thread,'project',[],2);
  assert.deepEqual(s.sync(b).projects![0].threads.map(x=>x.id),[thread,fork]);
  assert.equal(s.thread(b,p,thread,0).entries.length,2);
  s.change(a,p,b.id,'',null);
  assert.deepEqual(s.sync(b).projects,[]);
  assert.throws(()=>s.thread(b,p,thread),{status:403});
  s.change(a,p,b.id,'준호','Viewer');
  assert.equal(s.sync(b).projects![0].threads.length,2);
});

test('글은 기록 시각, 요청은 전송 시각을 가지며 포크는 원래 글의 시각을 유지한다',t=>{
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const {s,p,thread,db}=fixture(t);
  t.mock.timers.setTime(2_000_000);
  const {seq}=send(s,a,p,thread);
  assert.deepEqual(s.thread(a,p,thread).turns.map(x=>[x.seq,x.state,x.at]),[[seq,'queued',2_000_000]]);
  t.mock.timers.setTime(3_000_000);
  const {lease}=s.claim(a,p,thread,0,seq)!;
  t.mock.timers.setTime(4_000_000);
  s.finish(a,seq,lease,'답변');
  assert.deepEqual(s.thread(a,p,thread).entries.map(e=>[e.kind,e.at]),[['question',3_000_000],['answer',4_000_000]]);
  db.prepare("UPDATE timeline SET at=NULL WHERE kind='question'").run();
  t.mock.timers.setTime(5_000_000);
  const fork=s.fork(a,p,'포크',thread);
  assert.deepEqual(s.thread(a,p,fork).entries.map(e=>e.at),[null,4_000_000],'모르는 시각은 채우지 않는다');
  assert.equal(threadOf(s,a,fork)!.at,5_000_000);
  assert.equal(s.sync(a).projects![0].at,1_000_000);
});

test('스레드 조회는 진행 중인 요청과 인수 내역만 보내고 긴 기록은 나눠 준다',t=>{
  const {s,p,thread,db}=fixture(t);
  answer(s,a,p,thread,'끝난 요청');
  const x=send(s,a,p,thread,'인수될 요청'),{lease}=s.claim(a,p,thread,0,x.seq)!;
  const y=s.submit(b,p,{thread,key:'take',engine:'claude',text:'이어서',takeover:x.seq});
  s.stopped(a,x.seq,lease);
  assert.deepEqual(s.thread(b,p,thread).turns.map(q=>[q.seq,q.state,q.takeover]),[[x.seq,'cancelled',undefined],[y.seq,'queued',x.seq]]);
  s.cancel(b,y.seq);
  assert.deepEqual(s.thread(b,p,thread).turns,[]);

  const all=s.state(b,p,thread).entries;
  assert.deepEqual(s.thread(b,p,thread).entries.map(({at,...e})=>e),all);
  const seen:number[]=[];
  for(let after=0,more=true;more;after=seen.at(-1)!){
    const page=threadPage(db,p,thread,b.id,after,1);
    assert.equal(page.entries.length,1,'한도보다 커도 한 글은 보낸다');
    seen.push(page.entries[0].id);more=page.more;
  }
  assert.deepEqual(seen,all.map(e=>e.id));
  assert.deepEqual(s.thread(b,p,thread,seen.at(-1)).entries,[]);
  const big='가'.repeat(20_000);
  for(let i=0;i<40;i++)answer(s,a,p,thread,big,big);
  const page=s.thread(b,p,thread);
  assert.equal(page.more,true);
  assert.ok(Buffer.byteLength(JSON.stringify(page))<4.2*1024*1024);
  for(const after of [-1,1.5,'1',null])assert.throws(()=>s.thread(b,p,thread,after),{status:400});
});

test('이전 버전으로 되돌렸다가 다시 올려도 기록과 변경 횟수를 유지한다',t=>{
  const {s,p,thread,db}=fixture(t);
  answer(s,a,p,thread);
  // The previous version's own statements, which name neither `at` nor `thread_meta`.
  const oldThread=(id:string)=>{
    db.prepare('INSERT INTO threads VALUES(?,?,?,?)').run(id,p,'이전 버전',null);
    db.prepare('INSERT INTO thread_access(thread,creator,visibility,users) VALUES(?,?,?,?)').run(id,a.id,'project','[]');
  };
  const before=threadOf(s,a,thread)!;
  const {seq}=db.prepare(`INSERT INTO turns(project,thread,author,device,engine,request_key,payload,text,writing,state,reference,epoch,takeover)
    VALUES(?,?,?,?,?,?,?,?,?,'queued',?,?,?) RETURNING *`).get(p,thread,a.id,a.device,'codex','old','','이전',0,null,1,null)!;
  db.prepare('INSERT INTO timeline(project,thread,seq,author,kind,text,reference) VALUES(?,?,?,?,?,?,?)').run(p,thread,seq,a.id,'question','이전',null);
  db.prepare("UPDATE turns SET state='done' WHERE seq=?").run(seq);
  oldThread('empty');
  const schema=()=>db.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all();
  const was=schema();
  const again=new Collaboration(db);new Collaboration(db);
  assert.deepEqual(schema(),was);
  assert.equal(threadOf(again,a,thread)!.rev,before.rev+3);
  assert.equal(again.thread(a,p,thread).entries.at(-1)!.at,null);
  const empty=threadOf(again,a,'empty')!;
  assert.deepEqual([empty.at,empty.updated,empty.rev],[null,null,0]);
  assert.deepEqual(again.thread(a,p,'empty'),{rev:0,turns:[],entries:[],more:false});
  answer(again,a,p,'empty');
  assert.ok(threadOf(again,a,'empty')!.rev>0);
  assert.ok(again.thread(a,p,'empty').entries[0].at);
});

test('시각이 없던 기존 DB를 변환하고 기존 응답에는 새 항목을 넣지 않는다',t=>{
  const {s,p,thread,db}=fixture(t);
  const seq=answer(s,a,p,thread);
  for(const name of ['timeline_insert','turn_insert','turn_update'])db.exec('DROP TRIGGER thread_rev_'+name);
  db.exec('DROP TABLE thread_meta;ALTER TABLE timeline DROP COLUMN at;ALTER TABLE turns DROP COLUMN at');
  const next=new Collaboration(db);
  assert.deepEqual(next.thread(a,p,thread).entries.map(e=>e.at),[null,null]);
  assert.deepEqual([threadOf(next,a,thread)!.rev,threadOf(next,a,thread)!.at],[0,null]);
  assert.ok(next.sync(a).projects![0].at,'프로젝트 생성 시각은 변경 기록에서 얻는다');
  const state=next.state(a,p,thread);
  assert.deepEqual(Object.keys(state).sort(),['audit','canSetThreadAccess','entries','id','me','members','name','threads','turns']);
  assert.deepEqual(Object.keys(state.threads[0]).sort(),['access','id','number','parent','title']);
  assert.deepEqual(Object.keys(state.turns[0]).sort(),['author','engine','project','reference','seq','state','takeover','text','thread','write']);
  assert.deepEqual(Object.keys(state.entries[0]).sort(),['author','engine','id','kind','reference','seq','text','thread']);
  assert.equal(state.turns[0].seq,seq);
});

test('서버는 로그인한 멤버 기준으로 변경 확인과 스레드 조회에 답한다',async t=>{
  const {s,p,thread}=fixture(t);
  answer(s,a,p,thread);
  const auth={identify:(id:string)=>{if(!['a','b','out'].includes(id))throw new HttpError(401,'인증');return {id,device:id};}} as unknown as WorkspaceAuth;
  const server=workspaceServer(s,auth).listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const call=async(token:string,body:object)=>{
    const r=await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/rpc`,{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify({device:'d',...body})});
    return {status:r.status,cache:r.headers.get('cache-control'),body:await r.json()};
  };
  // The body cannot name another member.
  const seen=await call('b',{action:'sync',user:'a',id:'a'});
  assert.deepEqual([seen.status,seen.cache,seen.body.me],[200,'no-store','b']);
  assert.deepEqual((await call('b',{action:'sync',tag:seen.body.tag})).body,{tag:seen.body.tag});
  assert.equal((await call('b',{action:'thread',project:p,thread,after:0})).body.entries.length,2);
  s.setAccess(a,p,thread,'private',[],1);
  assert.equal((await call('b',{action:'thread',project:p,thread,after:0})).status,403);
  assert.deepEqual((await call('out',{action:'sync'})).body.projects,[]);
  assert.equal((await call('none',{action:'sync'})).status,401);
});
