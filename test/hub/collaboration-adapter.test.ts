import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {DeskState,HubMessage,TaskView} from '../../shared/api.ts';
import {SharedView} from '../../hub/src/collaboration/adapter.ts';
import {LoginRefused} from '../../hub/src/collaboration/client.ts';
import {Collaboration} from '../../hub/src/collaboration/service.ts';
import {HttpError} from '../../hub/src/errors.ts';
import {SkillStore} from '../../hub/src/skills.ts';

const a={id:'a',device:'one'},b={id:'b',device:'two'};
type Body=Record<string,any>;
let key=0;
/** A real shared server's rules, called directly; `before` may fail or change a call. `b` is the reader. */
function fixture(t:TestContext){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-adapter-')));
  const db=new DatabaseSync(':memory:');
  mkdirSync(join(dir,'one'));writeFileSync(join(dir,'one','src'),'one\ntwo');
  const s=new Collaboration(db),p=s.create('demo',join(dir,'one'),a.id,'민지');
  const thread=s.state(a,p).threads[0].id;
  s.change(a,p,b.id,'준호','Editor');
  const f={s,p,thread,db,dir,calls:[] as Body[],watched:true,online:true,approvals:[] as {seq:number}[],messages:[] as HubMessage[],
    before:async(_body:Body):Promise<unknown>=>undefined,after:async(_body:Body)=>{}};
  const view=new SharedView({skills:new SkillStore(join(dir,'skills')),online:()=>f.online,watched:()=>f.watched,approvals:()=>f.approvals,
    call:async body=>{
      f.calls.push(body);
      const early=await f.before(body);
      if(early!==undefined)return early;
      const result=body.action==='sync'?s.sync(b,body.tag):s.thread(b,body.project as string,body.thread as string,body.after);
      await f.after(body);
      return JSON.parse(JSON.stringify(result));
    }});
  t.after(()=>{f.watched=false;view.close();db.close();rmSync(dir,{recursive:true,force:true});});
  const get=<T>(path:string)=>view.api('GET',new URL('http://x'+path)).body as T;
  const state=()=>get<DeskState>('/state');
  return Object.assign(f,{view,get,state,
    task:(id=thread)=>state().tasks.find(x=>x.id===id) as TaskView,
    events:(id=thread)=>get<{events:any[]}>(`/tasks/${id}/events`).events,
    feed:()=>get<any[]>('/feed?before_ts=9999-12-31T23:59:59.999Z&edited_order=1'),
    listen(){void view.stream(new AbortController().signal,()=>{},m=>f.messages.push(m));},
    /** Two further checks: the first may have started before the change. */
    async synced(){
      void view.watch();
      for(let i=0;i<2;i++){
        const from=f.calls.filter(c=>c.action==='sync').length;
        view.wake();
        await until(()=>f.calls.filter(c=>c.action==='sync').length>from);
        await delay(30);
      }
    }});
}
async function until(done:()=>boolean){
  const end=Date.now()+8000;
  while(!done()){if(Date.now()>end)throw Error('시간 초과');await delay(5);}
}
const send=(s:Collaboration,who:typeof a,p:string,thread:string,text='읽기')=>s.submit(who,p,{thread,key:'k'+key++,engine:'claude',text}).seq;
function answer(s:Collaboration,who:typeof a,p:string,thread:string,text='읽기',result='답변',failed=false){
  const seq=send(s,who,p,thread,text);
  s.finish(who,seq,s.claim(who,p,thread,0,seq)!.lease,result,failed);
  return seq;
}
const status=(code:number)=>(e:unknown)=>e instanceof HttpError&&e.status===code;

test('공유 스레드를 데스크의 작업과 글로 바꾼다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  assert.throws(f.state,status(503));
  answer(s,a,p,thread,'#write 고쳐줘','고쳤습니다');
  const seq=send(s,a,p,thread,'#write 파일');
  const {lease}=s.claim(a,p,thread,0,seq)!;
  s.edit(a,seq,lease,'src',s.file(a,p,'src').revision,'one\n바뀜');
  const mine=send(s,b,p,thread,'#write 다음 일');
  await f.synced();
  assert.equal(f.view.info.state,'ready');
  const [project]=f.state().projects;
  assert.deepEqual([project.id,project.name],[p,'demo']);
  assert.ok(Math.abs(Date.now()-Date.parse(project.created_at))<60_000);
  const task=f.task();
  assert.deepEqual([task.seq,task.title,task.status,task.engine,task.project_name],[1,'일반','running','claude','demo']);
  assert.deepEqual(task.queued.map(q=>[q.id,q.text]),[[String(mine),'다음 일']]);
  assert.equal(task.shared!.role,'Editor');
  assert.deepEqual(task.shared!.requests.map(r=>[r.seq,r.author.name,r.write,r.state]),[[seq,'민지',true,'running'],[mine,'준호',true,'queued']]);
  assert.deepEqual(task.shared!.access,{visibility:'project',users:[],creator:{id:'a',name:'민지'}});
  const events=f.events();
  assert.deepEqual(events.map(e=>e.kind),['user','assistant','user','tool']);
  assert.deepEqual(events.map(e=>e.id),s.state(b,p,thread).entries.map(e=>e.id),'글 번호는 서버의 번호를 그대로 쓴다');
  assert.equal(events[0].payload.text,'고쳐줘');
  assert.equal(events[0].payload.shared.write,true);
  assert.equal(events[1].payload.shared.author.name,'민지');
  assert.match(events[3].payload.input.diff,/바뀜/);
  assert.equal(events[3].payload.input.file_path,'src');
  assert.deepEqual({...f.get<object>('/feed/count')},{posts:3,tasks:1});
  assert.equal(f.get<any[]>('/feed?q='+encodeURIComponent('고쳤습니다')).length,1);
  assert.ok(f.view.info.events===4&&f.view.info.bytes>0);
  for(const [method,path] of [['POST',`/tasks/${thread}/messages`],['GET','/settings'],['GET','/runners'],['GET',`/tasks/${thread}/subagents`],['DELETE','/tasks/'+thread]])
    assert.throws(()=>f.view.api(method,new URL('http://x'+path)),status(405),path);
  assert.throws(()=>f.events('없음'),status(404));
});

test('내 승인과 줄 확인은 응답 대기, 마지막 요청 실패는 오류로 보인다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  const seq=send(s,b,p,thread,'#write 일');
  const {lease}=s.claim(b,p,thread,0,seq)!;
  await f.synced();
  assert.equal(f.task().status,'running');
  f.listen();
  f.approvals=[{seq}];
  await f.synced();
  assert.equal(f.task().status,'waiting','승인 대기는 서버의 변경 없이도 나타난다');
  assert.ok(f.messages.some(m=>m.type==='task'&&m.task.status==='waiting'));
  f.approvals=[];
  s.finish(b,seq,lease,'실패했습니다',true);
  await f.synced();
  assert.equal(f.task().status,'error');
  assert.equal(f.events().at(-1).payload.state,'error');
  answer(s,b,p,thread);
  await f.synced();
  assert.equal(f.task().status,'idle');
  f.db.prepare("UPDATE turns SET state='confirm' WHERE seq=?").run(send(s,b,p,thread));
  await f.synced();
  assert.equal(f.task().status,'waiting');
});

test('새 글만 실시간으로 보내고, 바뀐 것이 없으면 변경 확인만 한다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  answer(s,a,p,thread,'옛 질문');
  await f.synced();
  f.listen();
  f.calls.length=0;
  await f.synced();
  assert.ok(f.calls.length&&f.calls.every(c=>c.action==='sync'&&c.tag));
  assert.equal(f.messages.length,0);
  answer(s,a,p,thread,'새 질문','새 답변');
  await f.synced();
  assert.deepEqual(f.messages.flatMap(m=>m.type==='event'?[(m.event.payload as any).text]:[]),['새 질문','새 답변']);
  assert.deepEqual(f.calls.filter(c=>c.action==='thread').map(c=>c.after),[2],'마지막으로 받은 글 뒤만 받는다');

  // Old records that came with a newly visible thread are not news.
  f.messages.length=0;
  const other=s.fork(a,p,'포크',thread);
  await f.synced();
  assert.equal(f.events(other).length,4);
  assert.deepEqual([...new Set(f.messages.map(m=>m.type))],['task']);

  // A request withdrawn before it ran leaves the queue without any record.
  const seq=send(s,a,p,thread);
  await f.synced();
  assert.equal(f.task().queued.length,1);
  f.messages.length=0;
  s.cancel(a,seq);
  await f.synced();
  assert.deepEqual([f.task().queued.length,f.task().status],[0,'idle']);
  assert.ok(!f.messages.some(m=>m.type==='event'));
});

test('회수된 스레드와 프로젝트는 지우고, 복구되면 처음부터 다시 받는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  answer(s,a,p,thread,'비밀 질문');
  const other=s.fork(a,p,'남는 스레드');
  await f.synced();
  f.listen();
  s.setAccess(a,p,thread,'private',[],1);
  await f.synced();
  assert.deepEqual(f.messages.filter(m=>m.type==='access_revoked'),[{type:'access_revoked',taskIds:[thread],projectIds:[]}]);
  assert.ok(!f.messages.some(m=>m.type==='removed'));
  assert.deepEqual(f.state().tasks.map(x=>x.id),[other]);
  assert.deepEqual(f.feed(),[]);
  s.setAccess(a,p,thread,'project',[],2);
  await f.synced();
  assert.equal(f.events()[0].payload.text,'비밀 질문');
  f.messages.length=0;
  s.change(a,p,b.id,'',null);
  await f.synced();
  const [gone]=f.messages.filter(m=>m.type==='access_revoked');
  assert.deepEqual([gone.taskIds.toSorted(),gone.projectIds],[[thread,other].toSorted(),[p]]);
  assert.deepEqual([f.state().projects,f.state().tasks,f.view.info.events],[[],[],0]);
  s.change(a,p,b.id,'준호','Viewer');
  await f.synced();
  assert.equal(f.task().shared!.role,'Viewer');
  assert.equal(f.events().length,2);
});

test('목록을 받은 뒤 회수되면 오류로 표시하지 않고, 늦게 온 글도 남기지 않는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  await f.synced();
  // Revoked between the list and the thread: the server refuses it.
  let once=true;
  f.before=async body=>{if(body.action==='thread'&&once){once=false;s.setAccess(a,p,thread,'private',[],1);}return undefined;};
  answer(s,a,p,thread,'비밀 하나');
  f.listen();
  await f.synced();
  assert.ok(!f.messages.some(m=>m.type==='task'&&m.task.shared!.failed));
  assert.deepEqual(f.state().tasks,[]);
  // Revoked after the server answered: the records arrive and the next list removes them.
  once=true;f.before=async()=>undefined;
  s.setAccess(a,p,thread,'project',[],2);
  f.after=async body=>{if(body.action==='thread'&&once){once=false;s.setAccess(a,p,thread,'private',[],3);}};
  await f.synced();await f.synced();
  assert.equal(once,false);
  assert.deepEqual([f.state().tasks,f.view.info.events],[[],0]);
});

test('준비되기 전에는 없다고 답하지 않고, 스레드 하나의 실패는 그 스레드에만 남는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  const bad=s.fork(a,p,'깨진 스레드');
  answer(s,a,p,thread);
  const gate=Promise.withResolvers<void>();
  f.before=async body=>{
    if(body.thread===bad)throw new HttpError(500,'읽기 오류');
    if(body.thread===thread)await gate.promise;
    return undefined;
  };
  void f.view.watch();
  await until(()=>f.calls.some(c=>c.thread===thread));
  assert.throws(f.state,status(503));assert.throws(f.feed,status(503));
  assert.deepEqual([f.view.live,f.view.info.state],[false,'loading']);
  gate.resolve();
  await until(()=>f.view.live);
  assert.equal(f.task(bad).shared!.failed,true);
  assert.equal(f.task().shared!.failed,false);
  assert.equal(f.events().length,2);
});

test('연결이 끊기면 스레드 탓으로 돌리지 않고, 받은 글은 계속 보여 준다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  answer(s,a,p,thread);
  // Lost while the first thread is read: still loading, nothing marked unreadable.
  let down=false;
  f.before=async body=>{if(body.action==='thread')down=true;if(down)throw Error('ECONNRESET');return undefined;};
  void f.view.watch();
  await until(()=>down);await delay(50);
  assert.throws(f.state,status(503));
  f.before=async()=>undefined;
  await f.synced();
  assert.equal(f.task().shared!.failed,false);
  const {checked_at}=f.view.info;
  f.online=false;f.view.wake();
  await until(()=>!f.view.info.connected);
  assert.equal(f.view.live,false);
  assert.equal(f.view.info.checked_at,checked_at);
  assert.equal(f.events().length,2);
  assert.equal(f.task().runner_connected,false);
  f.online=true;
  await f.synced();
  assert.equal(f.view.live,true);
});

test('세션 만료와 서명 실패는 회수가 아니고, 로그인이 거절되면 모두 지운다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  answer(s,a,p,thread);
  await f.synced();
  let expired=true;
  f.before=async()=>{if(expired){expired=false;throw new HttpError(401,'만료');}return undefined;};
  await f.synced();
  assert.equal(f.view.live,true);
  for(const error of [new HttpError(503,'ssh-agent'),new HttpError(401,'서명 만료'),Error('시간 초과')]){
    f.before=async()=>{throw error;};
    f.view.wake();
    await until(()=>!f.view.info.connected);
    assert.equal(f.events().length,2,error.message);
    f.before=async()=>undefined;
    await f.synced();
  }
  f.listen();
  f.before=async()=>{throw new LoginRefused(401,'취소된 공개키');};
  f.view.wake();
  await until(()=>f.view.info.state==='denied');
  assert.deepEqual(f.messages.filter(m=>m.type==='access_revoked'),[{type:'access_revoked',taskIds:[thread],projectIds:[p]}]);
  assert.equal(f.view.info.events,0);
  assert.throws(f.state,/접근이 거절됐습니다/);
  f.before=async()=>undefined;
  await f.synced();
  assert.equal(f.events().length,2,'다시 허용되면 처음부터 받는다');
});

test('글을 받는 도중 로그인이 거절되면 늦게 온 응답을 버린다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  await f.synced();
  const late=Promise.withResolvers<void>();
  let asked=false;
  f.after=async body=>{if(body.action==='thread'){asked=true;await late.promise;}};
  answer(s,a,p,thread,'비밀');
  f.view.wake();
  await until(()=>asked);
  // The connection's own polling learns of it first.
  f.view.deny();
  f.watched=false;late.resolve();
  await delay(50);
  assert.deepEqual([f.view.info.state,f.view.info.events,f.view.live],['denied',0,false]);
  assert.throws(f.state,status(403));
});

test('이전 서버는 통합하지 않는다',async t=>{
  const f=fixture(t);
  f.before=async()=>{throw new HttpError(404,'지원하지 않는 요청입니다');};
  void f.view.watch();
  await until(()=>f.view.info.state==='outdated');
  assert.throws(f.state,/업데이트/);
  f.before=async()=>undefined;
  await f.synced();
  assert.equal(f.view.info.state,'ready');
});

test('시각을 모르는 글은 프로젝트 생성 시각에 두고, rev가 0이어도 글을 받는다',async t=>{
  const f=fixture(t),{s,p,thread,db}=f;
  answer(s,a,p,thread,'옛 질문');
  // As converted from a server that kept no times.
  db.exec('UPDATE timeline SET at=NULL;UPDATE turns SET at=NULL;DELETE FROM thread_meta;UPDATE changes SET at=1000');
  await f.synced();
  const [event]=f.events();
  assert.equal(event.ts,new Date(1000).toISOString());
  assert.equal(event.payload.shared.time_unknown,true);
  assert.equal(f.task().shared!.time_unknown,true);
  answer(s,a,p,thread,'새 질문');
  await f.synced();
  assert.deepEqual(f.feed().filter(e=>e.kind==='user').map(e=>e.payload.text),['옛 질문','새 질문']);
  assert.equal(f.events().at(-1).payload.shared.time_unknown,undefined);
});

test('나눠 받는 도중에 생긴 변경을 놓치지 않는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  answer(s,a,p,thread,'가'.repeat(100),'나'.repeat(100));
  await f.synced();
  // Another member's request finishes after the first page was read.
  answer(s,a,p,thread,'셋');
  let pages=0;
  f.before=async body=>{
    if(body.action!=='thread')return undefined;
    const page=s.thread(b,p,thread,body.after);
    pages++;
    if(pages>1)return undefined;
    answer(s,a,p,thread,'넷');
    return {...page,entries:page.entries.slice(0,1),more:true};
  };
  await f.synced();
  assert.ok(pages>=3,'첫 페이지의 rev를 저장해 한 번 더 확인한다');
  assert.deepEqual(f.events().map(e=>e.id),s.state(b,p,thread).entries.map(e=>e.id));
});

test('화면이 없으면 묻지 않고, 닫으면 아무것도 남지 않는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  await f.synced();
  f.watched=false;f.view.wake();
  await until(()=>!f.view.live);
  const {length}=f.calls;
  answer(s,a,p,thread);
  await delay(100);
  assert.equal(f.calls.length,length);
  f.watched=true;
  await f.synced();
  assert.equal(f.events().length,2);
  // Closing while a response is on its way must not write to the closed copy.
  const late=Promise.withResolvers<void>();
  f.after=()=>late.promise;
  f.view.wake();
  await until(()=>f.calls.length>length+2);
  let ended=false;
  void f.view.stream(new AbortController().signal,()=>{},()=>{}).then(()=>{ended=true;});
  f.view.close();late.resolve();
  await delay(30);
  assert.ok(ended);
  assert.equal(f.view.live,false);
});
