import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {DeskState,HubMessage,Project,TaskView} from '../../shared/api.ts';
import {SharedView} from '../../hub/src/collaboration/adapter.ts';
import {LoginRefused} from '../../hub/src/collaboration/client.ts';
import type {PersonalRunner} from '../../hub/src/collaboration/runner.ts';
import {startProject} from '../../hub/src/collaboration/registration.ts';
import {Collaboration} from '../../hub/src/collaboration/service.ts';
import type {ModelCatalogs} from '../../shared/model-catalog.ts';
import {HttpError} from '../../hub/src/errors.ts';
import {SkillStore} from '../../hub/src/skills.ts';

const a={id:'a',device:'one'},b={id:'b',device:'two'};
type Body=Record<string,any>;
type Pending=ReturnType<PersonalRunner['approvals']>[number];
let key=0;
const read={checkedAt:'2026-12-27T00:00:00Z',updatedAt:'2026-12-27T00:00:00Z'};
const catalogs:ModelCatalogs={claude:{engine:'claude',...read,models:[{id:'opus-1',label:'Opus',aliases:['opus'],efforts:['low','max']}]}};
/** A real shared server's rules, called directly; `before` may fail or change a call. `b` is the reader. */
function fixture(t:TestContext){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-adapter-')));
  const db=new DatabaseSync(':memory:');
  mkdirSync(join(dir,'data'));mkdirSync(join(dir,'one'));writeFileSync(join(dir,'one','src'),'one\ntwo');
  const s=new Collaboration(db),p=s.create('demo',join(dir,'one'),a.id,'민지');
  const thread=s.state(a,p).threads[0].id;
  s.change(a,p,b.id,'준호','Editor');
  const f={s,p,thread,db,dir,calls:[] as Body[],sent:[] as Body[],checked:[] as Body[],problems:[] as {seq:number;text:string}[],online:true,guards:true,approvals:[] as Pending[],decided:[] as [string,boolean][],messages:[] as HubMessage[],
    reading:async(_wait:boolean)=>{},before:async(_body:Body):Promise<unknown>=>undefined,after:async(_body:Body)=>{}};
  const call=async(body:Body)=>{
    f.calls.push(body);
    const early=await f.before(body);
    if(early!==undefined)return early;
    const {project,thread,seq}=body;
    const result=body.action==='sync'?s.sync(b,body.tag):body.action==='cancel'?(s.cancel(b,seq),true)
      :body.action==='source'?s.file(b,project,body.path):body.action==='submit'?s.submit(b,project,body.input)
      :body.action==='createThread'?s.fork(b,project,body.title,undefined,body.visibility,body.users,body.key)
      :body.action==='startProject'?startProject(s,{home:dir,admin:b.id,ownerName:'준호',data:join(dir,'data')},b,body as any)
      :body.action==='catalog'?{requestGuards:f.guards}:s.thread(b,project,thread,body.after);
    await f.after(body);
    return JSON.parse(JSON.stringify(result));
  };
  const view=new SharedView({call,send:body=>{f.sent.push(body);return call(body);},check:async input=>{f.checked.push(input);if(input.engine==='codex')throw new HttpError(400,'Codex 없음');},
    models:async wait=>{await f.reading(wait);return {catalogs,away:false,expects:()=>false};},problems:()=>f.problems,skills:new SkillStore(join(dir,'skills')),online:()=>f.online,approvals:()=>f.approvals,server:'서버',order:()=>7,
    decide:(id,allow)=>{
      if(!f.approvals.some(x=>x.id===id))throw new HttpError(409,'이미 종료된 승인입니다');
      f.approvals=f.approvals.filter(x=>x.id!==id);f.decided.push([id,allow]);
    }});
  t.after(()=>{view.close();db.close();rmSync(dir,{recursive:true,force:true});});
  const get=<T>(path:string)=>view.api('GET',new URL('http://x'+path)).body as T;
  const state=()=>get<DeskState>('/state');
  const act=(method:string,path:string,body:Body={},operation?:string)=>view.act(method,new URL('http://x'+path),body,operation).then(x=>x.body as any);
  return Object.assign(f,{view,get,state,act,
    task:(id=thread)=>state().tasks.find(x=>x.id===id) as TaskView,
    project:(id=p)=>state().projects.find(x=>x.id===id)!.shared!,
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
  assert.equal(f.project().role,'Editor');
  assert.deepEqual(task.shared!.requests.map(r=>[r.seq,r.author,r.write,r.state]),[[seq,'a',true,'running'],[mine,'b',true,'queued']]);
  assert.deepEqual(task.shared!.access,{visibility:'project',users:[],creator:'a',version:1,restrictedFork:false});
  const events=f.events();
  assert.deepEqual(events.map(e=>e.kind),['user','assistant','user','tool']);
  assert.deepEqual(events.map(e=>e.id),s.state(b,p,thread).entries.map(e=>e.id),'글 번호는 서버의 번호를 그대로 쓴다');
  assert.equal(events[0].payload.text,'고쳐줘');
  assert.equal(events[0].payload.shared.write,true);
  assert.equal(events[1].payload.shared.author,'a');
  assert.deepEqual(f.project().members,[{id:'a',name:'민지',role:'Owner'},{id:'b',name:'준호',role:'Editor'}]);
  assert.match(events[3].payload.input.diff,/바뀜/);
  assert.equal(events[3].payload.input.file_path,'src');
  assert.deepEqual({...f.get<object>('/feed/count')},{posts:3,tasks:1});
  assert.equal(f.get<any[]>('/feed?q='+encodeURIComponent('고쳤습니다')).length,1);
  assert.ok(f.view.info.events===4&&f.view.info.bytes!>0);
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
  f.approvals=[{id:'q',seq,project:p,proposal:{action:'command',command:'ls'}}];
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
  assert.equal(f.project().role,'Viewer');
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
  assert.throws(f.state,status(503));assert.throws(f.feed,/준비하고 있습니다/);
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
  assert.equal(f.view.info.events,undefined);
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
  f.view.rest();late.resolve();
  await delay(50);
  assert.deepEqual([f.view.info.state,f.view.info.events,f.view.live],['denied',undefined,false]);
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

test('목록보다 글을 먼저 받아도 갱신 시각은 최신이다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  await f.synced();
  let once=true;
  f.before=async body=>{if(body.action==='thread'&&once){once=false;await delay(20);send(s,a,p,thread,'나중 질문');}return undefined;};
  send(s,a,p,thread);
  await f.synced();await f.synced();
  assert.equal(f.task().queued.length,2);
  assert.equal(Date.parse(f.task().updated_at),s.sync(b).projects![0].threads[0].updated);
});

test('화면이 없으면 묻지 않고, 닫으면 아무것도 남지 않는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  await f.synced();
  f.view.rest();
  assert.equal(f.view.live,false);
  const {length}=f.calls;
  answer(s,a,p,thread);
  await delay(100);
  assert.equal(f.calls.length,length);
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

test('느린 스레드가 있어도 회수와 다른 스레드의 변경은 바로 나타난다',{timeout:30_000},async t=>{
  const f=fixture(t),{s,p,thread}=f;
  // More slow threads than are read at once.
  const slow=Array.from({length:6},(_,i)=>s.fork(a,p,'느린 '+i)),hidden=s.fork(a,p,'회수할 스레드');
  answer(s,a,p,hidden,'비밀');
  await f.synced();
  await until(()=>f.view.live);
  const gate=Promise.withResolvers<void>();
  f.before=async body=>{if(slow.includes(body.thread))await gate.promise;return undefined;};
  for(const id of slow)answer(s,a,p,id,'느린 질문');
  await f.synced();
  await until(()=>f.calls.some(c=>c.thread===slow[3]&&c.after===0));
  s.setAccess(a,p,hidden,'private',[],1);
  answer(s,a,p,thread,'빠른 질문');
  const started=Date.now();
  f.view.wake();
  await until(()=>!f.state().tasks.some(x=>x.id===hidden));
  assert.ok(Date.now()-started<500,'회수는 스레드 읽기를 기다리지 않는다');
  assert.equal(f.get<any[]>('/feed?q='+encodeURIComponent('비밀')).length,0);
  await until(()=>f.events().length===2);
  assert.ok(Date.now()-started<4000,'느린 스레드는 자리를 넘겨준다');
  assert.equal(f.view.live,true);
  assert.equal(f.events(slow[0]).length,0);
  gate.resolve();
  await until(()=>slow.every(id=>f.events(id).length===2));
});

test('창을 모두 닫은 사이 회수된 글은 다시 열어도 보이지 않는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  answer(s,a,p,thread,'비밀');
  const other=s.fork(a,p,'남는 스레드');
  await f.synced();
  assert.equal(f.events().length,2);
  // A check that began before the pages closed must not count as one made after they reopened.
  const late=Promise.withResolvers<void>(),next=Promise.withResolvers<void>();
  let asked=0;
  f.after=async body=>{if(body.action==='sync')await (asked++?next:late).promise;};
  f.view.wake();
  await until(()=>asked===1);
  f.view.rest();
  assert.throws(f.state,status(503));
  s.setAccess(a,p,thread,'private',[],1);
  void f.view.watch();
  late.resolve();
  await until(()=>asked===2);await delay(30);
  for(const path of ['/state','/feed','/feed/count',`/tasks/${thread}/events`])assert.throws(()=>f.get(path),/연결을 기다리고/,path);
  next.resolve();
  await until(()=>f.view.live);
  assert.deepEqual(f.state().tasks.map(x=>x.id),[other]);
  assert.throws(()=>f.events(),status(404));
});

test('서버가 끊긴 채 다시 열면 이전 글 대신 연결을 기다린다고 알린다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  answer(s,a,p,thread);
  await f.synced();
  f.view.rest();
  f.online=false;
  void f.view.watch();
  await delay(50);
  assert.deepEqual([f.view.info.state,f.view.info.connected,f.view.live],['loading',false,false]);
  assert.throws(f.state,/연결을 기다리고/);
  f.online=true;f.view.wake();
  await until(()=>f.view.live);
  assert.equal(f.events().length,2);
  assert.equal(f.calls.filter(c=>c.action==='thread').length,1,'바뀌지 않은 글은 다시 받지 않는다');
});

test('멤버 이름은 프로젝트마다 따로이고, 바뀌면 새 이름을 보낸다',async t=>{
  const f=fixture(t),{s,p,thread,dir}=f,c={id:'c',device:'three'};
  mkdirSync(join(dir,'two'));
  s.change(a,s.create('둘째',join(dir,'two'),a.id,'다른 민지'),b.id,'준호','Editor');
  await f.synced();
  f.listen();
  const names=()=>f.project().members.map(m=>m.name);
  assert.deepEqual(names(),['민지','준호']);
  // Someone who joined after the list was made.
  let once=true;
  f.before=async body=>{if(body.action==='thread'&&once){once=false;s.change(a,p,c.id,'서연','Editor');answer(s,c,p,thread);}return undefined;};
  answer(s,a,p,thread);
  await f.synced();await f.synced();
  assert.equal(f.events().at(-1).payload.shared.author,'c');
  assert.deepEqual(names(),['민지','준호','서연']);
  f.messages.length=0;
  s.change(a,p,c.id,'',null);
  await f.synced();
  assert.deepEqual(f.messages.flatMap(m=>m.type==='project'?[m.project.shared!.members.length]:[]),[2]);
  assert.ok(!f.messages.some(m=>m.type==='task'),'멤버가 바뀌어도 스레드는 다시 보내지 않는다');
});

test('형식이 잘못된 응답은 정상 연결로 보지 않고, 서명 실패는 스레드 실패로 보지 않는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  f.before=async body=>body.action==='sync'?{}:undefined;
  void f.view.watch();
  await delay(50);
  assert.deepEqual([f.view.info.state,f.view.info.connected],['loading',false]);
  f.before=async()=>undefined;
  await f.synced();
  answer(s,a,p,thread);
  let failed=false;
  f.before=async body=>{if(body.action==='thread')failed=true;if(failed)throw new HttpError(503,'ssh-agent');return undefined;};
  f.view.wake();
  await until(()=>failed);await delay(30);f.view.wake();
  await until(()=>!f.view.info.connected);
  assert.equal(f.task().shared!.failed,false);
  f.before=async()=>undefined;
  await f.synced();
  assert.equal(f.events().length,2);
});

test('창을 닫은 동안에는 받은 글의 개수와 크기도 알리지 않는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  answer(s,a,p,thread);
  await f.synced();
  assert.equal(f.view.info.events,2);
  f.view.rest();
  assert.deepEqual([f.view.info.events,f.view.info.bytes],[undefined,undefined]);
  await f.synced();
  assert.equal(f.view.info.events,2);
});

test('늦은 목록 때문에 다시 읽다가 실패해도 다음에 풀린다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  answer(s,a,p,thread);
  await f.synced();
  // The list that made it read again was older than its records, so the next one has the same `rev`.
  const kept=(f.view as any).threads.get(thread);
  kept.failed=true;
  await f.synced();
  assert.equal(f.task().shared!.failed,false);
});

test('변경 확인 중에 이전 목록을 잊어도 정상 응답을 오류로 보지 않는다',async t=>{
  const f=fixture(t);
  await f.synced();
  const late=Promise.withResolvers<void>();
  let asked=false;
  f.after=async body=>{if(body.action==='sync'&&!asked){asked=true;await late.promise;}};
  let ended=false;
  void f.view.stream(new AbortController().signal,()=>{},()=>{}).then(()=>{ended=true;});
  f.view.wake();
  await until(()=>asked);
  f.view.reload();late.resolve();
  await delay(50);
  assert.deepEqual([ended,f.view.live],[false,true]);
  await f.synced();
  assert.ok(f.calls.some((c,i)=>i>1&&c.action==='sync'&&c.tag===undefined),'다음 확인에서 목록을 새로 받는다');
});

test('형식이 틀린 응답은 저장하지 않아, 정상 응답이 오면 회복한다',async t=>{
  const f=fixture(t),{s,p,thread,dir}=f;
  mkdirSync(join(dir,'two'));
  s.change(a,s.create('둘째',join(dir,'two'),a.id,'민지'),b.id,'준호','Editor');
  answer(s,a,p,thread);
  let sync:(list:any)=>unknown=list=>{delete list.projects[1].members;return list;};
  f.before=async body=>body.action==='sync'?sync(JSON.parse(JSON.stringify(s.sync(b)))):undefined;
  void f.view.watch();
  for(const broken of [sync,(list:any)=>{list.projects[1].threads=[null];return list;},(list:any)=>{list.projects[1].at='어제';return list;}]){
    sync=broken;f.view.wake();
    await delay(50);
    assert.deepEqual([f.view.info.state,f.view.info.connected],['loading',false]);
  }
  f.before=async()=>undefined;
  await f.synced();
  assert.equal(f.state().tasks.length,2);
  for(const broken of [{turns:[null]},{entries:[{id:9}]}]){
    f.before=async body=>body.action==='thread'?{...s.thread(b,p,thread,body.after),...broken}:undefined;
    answer(s,a,p,thread);
    await f.synced();
    assert.deepEqual([f.view.live,f.task().shared!.failed],[true,true]);
    f.before=async()=>undefined;
    (f.view as any).threads.get(thread).retry=0;
    await f.synced();
    assert.equal(f.task().shared!.failed,false);
  }
  assert.equal(f.events().length,6);
});

test('응답 없는 스레드가 많아도 먼저 열고, 다른 스레드의 변경을 계속 받는다',{timeout:60_000},async t=>{
  const f=fixture(t),{s,p,thread}=f;
  const stuck=Array.from({length:6},(_,i)=>s.fork(a,p,'응답 없음 '+i)),last=s.fork(a,p,'맨 뒤');
  for(const id of [thread,last])answer(s,a,p,id);
  const gate=Promise.withResolvers<void>();
  f.before=async body=>{if(stuck.includes(body.thread))await gate.promise;return undefined;};
  const started=Date.now();
  void f.view.watch();
  await until(()=>f.view.live);
  assert.ok(Date.now()-started<7000);
  assert.deepEqual(stuck.map(id=>f.task(id).shared!.failed),stuck.map(()=>true));
  assert.equal(f.events(last).length,2);
  // Threads that failed before are asked after the others, whatever their place in the list.
  const order:string[]=[];
  f.before=async body=>{if(body.action==='thread')order.push(body.thread);if(stuck.includes(body.thread))throw new HttpError(500,'읽기 오류');return undefined;};
  gate.reject(new HttpError(500,'읽기 오류'));
  await delay(50);
  for(const x of (f.view as any).threads.values())x.retry=0;
  order.length=0;
  answer(s,a,p,last);
  await f.synced();
  assert.equal(order[0],last);
  assert.equal(f.events(last).length,4);
  f.before=async()=>undefined;
  for(const x of (f.view as any).threads.values())x.retry=0;
  await f.synced();
  assert.ok(stuck.every(id=>!f.task(id).shared!.failed));
});

test('실패한 스레드를 계속 다시 읽는 중이어도 연다',{timeout:60_000},async t=>{
  const f=fixture(t),{s,p}=f;
  const bad=Array.from({length:12},(_,i)=>s.fork(a,p,'실패 '+i));
  f.before=async body=>{if(bad.includes(body.thread)){await delay(2200);throw new HttpError(500,'읽기 오류');}return undefined;};
  void f.view.watch();
  // Without the pause between attempts there is always one waiting for its turn.
  const again=setInterval(()=>{for(const x of (f.view as any).threads.values())x.retry=0;},5);
  t.after(()=>clearInterval(again));
  const end=Date.now()+15_000;
  while(!f.view.live&&Date.now()<end)await delay(20);
  assert.ok(f.view.live);
});

test('내 요청만 번호로 중단하고, 이미 끝난 요청은 다른 요청을 멈추지 않는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  const stop=(seq:unknown,extra={})=>f.act('POST',`/tasks/${thread}/interrupt`,{seq,...extra});
  const state=(seq:number)=>f.db.prepare('SELECT state FROM turns WHERE seq=?').get(seq)!.state;
  const mine=send(s,b,p,thread),lease=s.claim(b,p,thread,0,mine)!.lease;
  await assert.rejects(stop(mine),status(503),'준비되기 전');
  await f.synced();
  assert.deepEqual(f.task().shared!.actions,['interrupt']);
  // It ended and another member's request began after the page was drawn.
  s.finish(b,mine,lease,'끝');
  const other=send(s,a,p,thread);
  s.claim(a,p,thread,0,other);
  assert.deepEqual(await stop(mine),{ok:true,stopped:false});
  assert.equal(state(other),'running');
  await assert.rejects(stop(other),/민지 님의 요청/);
  await assert.rejects(stop(other,{author:'a'}),status(403),'Owner가 아니면 이름을 대도 안 된다');
  await assert.rejects(stop(undefined),status(400));
  assert.equal(f.calls.filter(c=>c.action==='cancel').length,0);
  s.cancel(a,other);
  s.stopped(a,other,s.db.prepare('SELECT lease FROM turns WHERE seq=?').get(other)!.lease as string);
  const next=send(s,b,p,thread);s.claim(b,p,thread,0,next);
  assert.deepEqual(await stop(next),{ok:true,stopped:true});
  assert.equal(state(next),'stopping');
  assert.equal(f.task().shared!.requests[0].state,'stopping','다음 확인을 기다리지 않고 바뀐다');
  f.online=false;
  await assert.rejects(stop(next),status(503));
});

test('중단은 됐지만 답을 받지 못했으면, 다시 눌렀을 때 멈췄다고 답한다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  const seq=send(s,b,p,thread),lease=s.claim(b,p,thread,0,seq)!.lease;
  await f.synced();
  const stop=()=>f.act('POST',`/tasks/${thread}/interrupt`,{seq});
  let cancelled=false;
  f.before=async body=>{if(body.action==='cancel')cancelled=true;else if(cancelled&&body.action==='thread')throw Error('ECONNRESET');return undefined;};
  await assert.rejects(stop(),status(502));
  f.before=async()=>undefined;
  assert.deepEqual(await stop(),{ok:true,stopped:true});
  await assert.rejects(f.act('DELETE',`/tasks/${thread}/queue/${seq}`),status(409));
  s.stopped(b,seq,lease);
  assert.deepEqual(await stop(),{ok:true,stopped:true},'중단이 끝난 뒤에도 같다');
  assert.equal(f.calls.filter(c=>c.action==='cancel').length,1);
  await assert.rejects(f.act('POST','/tasks/%E0%A4%A/interrupt',{seq}),status(400));
});

test('시작하기 전에 취소한 요청은 다시 중단해도 멈췄다고 답한다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  const seq=send(s,b,p,thread),done=answer(s,b,p,s.fork(b,p,'다른 글'));
  await f.synced();
  const stop=(n:number,id=thread)=>f.act('POST',`/tasks/${id}/interrupt`,{seq:n});
  assert.deepEqual(await stop(seq),{ok:true,stopped:true});
  assert.deepEqual(await stop(seq),{ok:true,stopped:true});
  assert.equal(f.calls.filter(c=>c.action==='cancel').length,1);
  const other=f.state().tasks.find(x=>x.id!==thread)!.id;
  assert.deepEqual(await stop(done,other),{ok:true,stopped:false},'끝난 요청은 그대로');
});

test('Owner는 누구의 요청인지 밝혀야 다른 멤버의 요청을 멈춘다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  s.change(a,p,b.id,'','Owner');
  const other=send(s,a,p,thread);s.claim(a,p,thread,0,other);
  await f.synced();
  assert.deepEqual(f.task().shared!.actions,['interrupt_other','takeover']);
  await assert.rejects(f.act('POST',`/tasks/${thread}/interrupt`,{seq:other}),/민지 님의 요청/);
  assert.deepEqual(await f.act('POST',`/tasks/${thread}/interrupt`,{seq:other,author:'a'}),{ok:true,stopped:true});
});

test('다른 멤버의 실행은 Editor 이상만 번호를 밝혀 인수하고, 공개 범위는 만든 사람만 바꾼다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  const other=send(s,a,p,thread,'남은 일'),{lease}=s.claim(a,p,thread,0,other)!;
  const take=(takeover:unknown,operation='takeover-1')=>f.act('POST',`/tasks/${thread}/messages`,{text:'이어서',engine:'claude',shown_write:false,takeover},operation);
  await f.synced();
  assert.deepEqual(f.task().shared!.actions,['takeover']);
  for(const bad of ['1',0,1.5,null])await assert.rejects(take(bad),status(400));
  s.change(a,p,b.id,'','Viewer');await f.synced();
  assert.deepEqual(f.task().shared!.actions,[]);
  await assert.rejects(take(other),status(409),'화면이 늦어도 서버가 막는다');
  s.change(a,p,b.id,'','Editor');await f.synced();
  await assert.rejects(take(other+1),status(409));
  assert.equal(f.db.prepare('SELECT state FROM turns WHERE seq=?').get(other)!.state,'running');
  const sent=await take(other);
  // Its answer was lost: the same request comes back though the other already stops.
  assert.deepEqual(await take(other),{...sent,existing:true});
  s.stopped(a,other,lease);
  const claimed=s.claim(b,p,thread,0,Number(sent.seq))!;
  assert.deepEqual([claimed.turn.write,claimed.inherited!.map(r=>r.text)],[false,['남은 일']]);
  const mine=s.fork(b,p,'내 스레드',undefined,'private'),copy=s.fork(b,p,'포크',mine);
  await f.synced();
  assert.deepEqual(f.task(mine).shared!.actions,['access']);
  assert.deepEqual([f.task(copy).shared!.actions,f.task(copy).shared!.access!.restrictedFork],[[],true]);
});

test('내 대기 요청만 취소하고, 시작한 요청은 취소 대신 중단하게 한다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  const running=send(s,b,p,thread),other=send(s,a,p,thread),mine=send(s,b,p,thread);
  s.claim(b,p,thread,0,running);
  await f.synced();
  assert.deepEqual(f.task().shared!.actions,['interrupt','cancel']);
  const withdraw=(seq:number)=>f.act('DELETE',`/tasks/${thread}/queue/${seq}`);
  await assert.rejects(withdraw(running),status(409));
  await assert.rejects(withdraw(other),status(403));
  await withdraw(mine);
  assert.deepEqual(f.task().queued.map(q=>q.id),[String(other)]);
  await assert.rejects(withdraw(mine),status(409));
  await assert.rejects(f.act('DELETE','/tasks/없음/queue/1'),status(404));
  for(const [method,path] of [["POST",`/tasks/${thread}/fork`],["DELETE","/tasks/"+thread],["POST","/projects"]])
    await assert.rejects(f.act(method,path),status(405),path);
});

test('서버의 로그인 오류를 이 허브의 로그인 오류로 보이지 않고, 늦은 조회가 중단 상태를 되돌리지 않는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  const seq=send(s,b,p,thread);s.claim(b,p,thread,0,seq);
  await f.synced();
  f.before=async body=>{if(body.action==='cancel')throw new HttpError(401,'만료');return undefined;};
  await assert.rejects(f.act('POST',`/tasks/${thread}/interrupt`,{seq}),status(502));
  f.before=async()=>undefined;
  // A background read answers with what it saw before the request was stopped.
  const late=Promise.withResolvers<void>();
  let held=false;
  f.after=async body=>{if(body.action==='thread'&&!held){held=true;await late.promise;}};
  send(s,a,p,thread);f.view.wake();
  await until(()=>held);
  await f.act('POST',`/tasks/${thread}/interrupt`,{seq});
  late.resolve();await delay(20);
  assert.equal(f.task().shared!.requests[0].state,'stopping');
});

test('편집 승인은 바뀌는 내용을, 명령 승인은 명령 전체를 보여 준다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  const seq=send(s,b,p,thread,'#write 일');s.claim(b,p,thread,0,seq);
  const {revision}=s.file(b,p,'src');
  await f.synced();f.listen();
  const edit=(id:string,over={}):Pending=>({id,seq,project:p,proposal:{action:'edit',path:'src',revision,text:'one\n바뀜',...over}});
  f.approvals=[edit('e1'),edit('e2',{revision:'옛 버전'}),{id:'c1',seq,project:p,proposal:{action:'command',command:'npm test'}},
    edit('n1',{path:'새 파일',revision:'new',text:''})];
  await f.synced();
  const cards=new Map(f.state().approvals.map(x=>[x.id,x]));
  assert.deepEqual([...cards.keys()].toSorted(),['c1','e1','e2','n1']);
  const input=(id:string)=>cards.get(id)!.input as any;
  assert.match(input('e1').diff,/-two\n\+바뀜/);
  assert.deepEqual([input('e2').diff,input('e2').content],[undefined,'one\n바뀜'],'비교할 수 없으면 전체 내용을 보인다');
  assert.deepEqual(input('c1'),{command:'npm test',shared:{seq,server:'서버'}});
  assert.deepEqual([input('n1').created,input('e1').created],[true,undefined],'새 빈 파일도 생긴다고 알린다');
  assert.equal(cards.get('e1')!.queue_order,7);
  assert.equal(f.task().status,'waiting');
  // Only once, only yes or no.
  for(const extra of [{always:true},{scope:'session'}])await assert.rejects(f.act('POST','/approvals/e1',{allow:true,...extra}),status(400));
  await f.act('POST','/approvals/e1',{allow:true});
  await assert.rejects(f.act('POST','/approvals/e1',{allow:true}),status(409));
  await f.act('POST','/approvals/c1',{allow:false});
  assert.deepEqual(f.decided,[['e1',true],['c1',false]]);
  // Its request ended elsewhere: the card goes away and cannot be allowed.
  f.approvals=[];
  await f.synced();
  assert.deepEqual(f.state().approvals.filter(x=>x.status==='pending'),[]);
  await assert.rejects(f.act('POST','/approvals/e2',{allow:true}),status(409));
  assert.ok(f.messages.some(m=>m.type==='approval'&&m.approval.id==='e2'&&m.approval.status==='cancelled'));
});

test('승인할 파일을 늦게 읽어도 회수는 바로 반영하고, 회수된 요청의 카드는 만들지 않는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  const seq=send(s,b,p,thread,'#write 일');s.claim(b,p,thread,0,seq);
  await f.synced();
  const gate=Promise.withResolvers<void>();
  f.after=async body=>{if(body.action==='source')await gate.promise;};
  f.approvals=[{id:'e',seq,project:p,proposal:{action:'edit',path:'src',revision:s.file(b,p,'src').revision,text:'x'}}];
  await f.synced();
  assert.deepEqual(f.state().approvals,[]);
  s.setAccess(a,p,thread,'private',[],1);
  await f.synced();
  assert.deepEqual(f.state().tasks,[]);
  gate.resolve();await delay(20);
  assert.deepEqual(f.state().approvals,[]);
});

test('연결이 끊기면 허용은 막고 거절은 받는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  const seq=send(s,b,p,thread,'#write 일');s.claim(b,p,thread,0,seq);
  f.approvals=['x','y'].map(id=>({id,seq,project:p,proposal:{action:'command',command:'ls'}}));
  await f.synced();await f.synced();
  f.online=false;
  await assert.rejects(f.act('POST','/approvals/x',{allow:true}),status(503));
  await f.act('POST','/approvals/x',{allow:false});
  assert.deepEqual(f.decided,[['x',false]]);
});

test('쓰기 권한을 잃은 적이 있으면 역할이 돌아와도 값이 달라진다',async t=>{
  const f=fixture(t),{s,p}=f;
  await f.synced();
  const before=f.project().write_epoch;
  f.view.rest();
  s.change(a,p,b.id,'','Viewer');s.change(a,p,b.id,'','Editor');
  await f.synced();
  assert.equal(f.project().role,'Editor');
  assert.notEqual(f.project().write_epoch,before);
});

test('답장은 요청 ID마다 한 번만 보내고 바로 대기 목록에 보인다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  const reply=(text:string,over:Body={},operation='operation-1')=>f.act('POST',`/tasks/${thread}/messages`,{text,engine:'claude',shown_write:false,...over},operation);
  await assert.rejects(reply('읽어줘'),status(503));
  await f.synced();
  const first=await reply('읽어줘');
  assert.equal(first.task_id,thread);
  assert.deepEqual(f.task().queued,[{id:String(first.seq),text:'읽어줘',created_at:f.task().queued[0].created_at}]);
  // The page did not hear back and asked again.
  assert.equal(first.existing,undefined);
  assert.deepEqual(await reply('읽어줘'),{...first,existing:true});
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM turns').get()!.n,1);
  await assert.rejects(reply('다른 내용'),/앞 요청은 이미 접수됐습니다/);
  await assert.rejects(f.act('POST',`/tasks/${thread}/messages`,{text:'읽어줘',engine:'claude',shown_write:false}),status(400),'요청 ID 없음');
  await assert.rejects(reply('#now 읽어줘',{},'operation-2'),status(400));
  await assert.rejects(reply('가'.repeat(30_000),{},'operation-3'),/64KiB/);
  await assert.rejects(f.act('POST','/tasks/없음/messages',{text:'읽어줘',engine:'claude',shown_write:false},'operation-4'),status(404));
  assert.equal(f.sent.filter(x=>x.action==='submit').length,3);
  // Sent, but it could not be read back.
  f.before=async body=>{if(body.action==='thread')throw Error('ECONNRESET');return undefined;};
  assert.ok((await reply('또 읽어줘',{},'operation-5')).seq);
  f.online=false;
  await assert.rejects(reply('끊김',{},'operation-6'),status(503));
});

test('파일의 줄을 붙인 답장은 그 줄로 접수되고, 변경 글에도 바뀐 자리가 남는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  await f.synced();
  const {revision}=s.file(b,p,'src'),at={path:'src',line:2,revision};
  const reply=(reference:unknown,operation:string,text='이 줄?')=>f.act('POST',`/tasks/${thread}/messages`,{text,engine:'claude',shown_write:false,reference},operation);
  for(const wrong of [null,'src',{},{...at,line:0},{...at,line:'2'},{...at,path:''},{...at,revision:'new'}])
    await assert.rejects(reply(wrong,'operation-0'),status(400));
  await assert.rejects(reply({...at,line:3},'operation-1'),status(409));
  await assert.rejects(reply({...at,revision:'다름'},'operation-1'),status(409));
  const {seq}=await reply({...at,secret:'넘기지 않음'},'operation-2');
  assert.deepEqual(f.sent.at(-1)!.input.reference,at);
  assert.deepEqual(f.task().shared!.requests.at(-1)!.reference,at);
  await assert.rejects(reply({...at,line:1},'operation-2'),/앞 요청은 이미 접수됐습니다/,'줄이 다르면 다른 요청이다');
  s.finish(b,seq,s.claim(b,p,thread,0,seq)!.lease,'답');
  const edit=s.submit(b,p,{key:'edit',thread,engine:'claude',text:'#write 고쳐줘'}).seq,{lease}=s.claim(b,p,thread,0,edit)!;
  s.edit(b,edit,lease,'src',revision,'one\nTWO');
  await f.synced();
  const events=f.events();
  assert.deepEqual(events.find(e=>e.kind==='user').payload.shared.reference,at);
  const {reference}=events.find(e=>e.kind==='tool').payload.shared;
  assert.deepEqual([reference.path,reference.line,reference.revision===revision],['src',2,false]);
});

test('쓰기는 고른 때의 권한이 그대로일 때만 보낸다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  await f.synced();
  let n=0;
  const reply=(text:string,over:Body={})=>f.act('POST',`/tasks/${thread}/messages`,{text,engine:'claude',shown_write:over.write===true||text.startsWith('#write'),...over},'write-'+n++ +'-operation');
  const {write_epoch}=f.project();
  await reply('고쳐줘',{write:true,write_epoch});
  await reply('읽어줘',{write_epoch});
  await reply('#write 고쳐줘');
  assert.deepEqual(f.sent.map(x=>x.input.text),['#write 고쳐줘','읽어줘','#write 고쳐줘']);
  assert.deepEqual(f.task().queued.map(q=>q.text),['고쳐줘','읽어줘','고쳐줘']);
  s.change(a,p,b.id,'','Viewer');
  await f.synced();
  await assert.rejects(reply('고쳐줘',{write:true,write_epoch}),/Viewer/);
  await assert.rejects(reply('#write 고쳐줘'),/Viewer/);
  await reply('읽어줘');
  s.change(a,p,b.id,'','Editor');
  await f.synced();
  await assert.rejects(reply('고쳐줘',{write:true,write_epoch}),/다시 고르세요/);
  await reply('고쳐줘',{write:true,write_epoch:f.project().write_epoch});
  // This hub knows a tag the page did not, so the page showed read-only.
  const {length}=f.sent;
  await assert.rejects(reply('#opus #write 고쳐줘',{shown_write:false}),status(409));
  await assert.rejects(reply('읽어줘',{shown_write:undefined}),status(409));
  assert.equal(f.sent.length,length);
  await reply('#opus #write 고쳐줘',{shown_write:true});
  await reply('    #write 예시');
  assert.deepEqual(f.sent.slice(length).map(x=>x.input.text),['#write 고쳐줘','    #write 예시']);
  assert.deepEqual(f.db.prepare('SELECT writing FROM turns ORDER BY seq DESC LIMIT 2').all().map(x=>x.writing),[0,1]);
});

test('고른 때의 확인값을 서버에 보내고, 다시 보낸 요청은 서버가 비교한다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  await f.synced();
  const reply=(operation:string,over:Body={})=>f.act('POST',`/tasks/${thread}/messages`,{text:'고쳐줘',engine:'claude',write:true,shown_write:true,...over},operation);
  const {write_epoch}=f.project(),count=()=>f.db.prepare('SELECT count(*) AS n FROM turns').get()!.n;
  // The server does not compare a missing value, so none may pass.
  for(const bad of [undefined,null,-1,1.5,'0',NaN])await assert.rejects(reply('write-bad-operation',{write_epoch:bad}),status(400),String(bad));
  assert.equal(f.sent.length,0);
  const first=await reply('write-one-operation',{write_epoch});
  assert.equal(f.sent.at(-1)!.input.writeEpoch,write_epoch);
  await reply('write-typed-operation',{text:'#write 고쳐줘',write_epoch});
  await reply('write-read-operation',{write:false,shown_write:false,write_epoch});
  assert.ok(f.sent.slice(-2).every(x=>!('writeEpoch' in x.input)),'직접 쓴 #write와 읽기에는 비교할 선택이 없다');
  // Changed and back again before this hub looked: only the server can tell.
  f.before=async body=>{if(body.action==='submit'&&body.input.key==='write-late-operation'){s.change(a,p,b.id,'','Viewer');s.change(a,p,b.id,'','Editor');}return undefined;};
  await assert.rejects(reply('write-late-operation',{write_epoch}),/다시 고르세요/);
  assert.equal(f.sent.at(-1)!.input.writeEpoch,write_epoch,'허브의 최신 값이 아니라 화면이 보낸 값');
  await f.synced();
  assert.notEqual(f.project().write_epoch,write_epoch);
  assert.deepEqual(await reply('write-one-operation',{write_epoch}),{...first,existing:true,state:'cancelled'},'이미 접수됐고, 권한을 잃을 때 취소된 요청');
  await assert.rejects(reply('write-new-operation',{write_epoch}),status(409));
  // An earlier server ignores the value, so this hub compares, also right after the server went back to one.
  f.guards=false;
  const {length}=f.sent.filter(x=>x.action==='submit');
  await assert.rejects(reply('write-old-operation',{write_epoch}),/다시 고르세요/);
  await assert.rejects(reply('write-one-operation',{write_epoch}),status(409));
  assert.equal(f.sent.filter(x=>x.action==='submit').length,length);
  assert.equal(count(),3);
});

test('모델 목록을 기다리는 동안 끝난 쓰기 권한과 역할로는 보내지 않는다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  await f.synced();
  // This server does not compare the choice itself.
  f.guards=false;
  let n=0;
  const during=async(...roles:('Viewer'|'Editor'|null)[])=>{
    const {write_epoch}=f.project(),{length}=f.sent.filter(x=>x.action==='submit');
    let waited=false;
    f.reading=async wait=>{waited=wait;for(const role of roles)s.change(a,p,b.id,'',role);await f.synced();};
    try{await f.act('POST',`/tasks/${thread}/messages`,{text:'#opus 고쳐줘',engine:'claude',write:true,shown_write:true,write_epoch},'during-'+n++ +'-operation');}
    finally{
      f.reading=async()=>{};
      assert.ok(waited);
      assert.equal(f.sent.filter(x=>x.action==='submit').length,length+(roles.length?0:1));
    }
  };
  await during();
  await assert.rejects(during('Viewer','Editor'),/다시 고르세요/);
  await assert.rejects(during('Viewer'),/Viewer/);
  s.change(a,p,b.id,'','Editor');
  await f.synced();
  await assert.rejects(during(null),status(404));
});

test('엔진과 모델은 고른 값이나 태그로 정하고, 다른 엔진의 선택은 섞지 않는다',async t=>{
  const f=fixture(t),{thread}=f;
  await f.synced();
  let n=0;
  const input=async(text:string,over:Body)=>{
    await f.act('POST',`/tasks/${thread}/messages`,{text,shown_write:false,...over},'engine-'+n++ +'-operation');
    const {key,thread:_,text:__,...chosen}=f.sent.at(-1)!.input;
    return chosen;
  };
  assert.deepEqual(await input('해줘',{engine:'claude'}),{engine:'claude'},'기본값이면 항목을 뺀다');
  assert.deepEqual(await input('해줘',{engine:'claude',model:'opus-1',effort:'max'}),{engine:'claude',model:'opus-1',effort:'max'});
  assert.deepEqual(await input('#opus 해줘',{engine:'claude',model:'haiku-1',effort:'max'}),{engine:'claude',model:'opus-1'});
  assert.deepEqual(await input('#low 해줘',{engine:'claude',model:'opus-1',effort:'max'}),{engine:'claude',model:'opus-1',effort:'low'});
  assert.deepEqual(await input('#pi 해줘',{engine:'claude',model:'opus-1',effort:'max'}),{engine:'pi'});
  assert.deepEqual(f.task().shared!.requests[1],{...f.task().shared!.requests[1],model:'opus-1',effort:'max'});
  const {length}=f.sent;
  await assert.rejects(input('해줘',{engine:'codex'}),/Codex 없음/);
  await assert.rejects(input('#agy 해줘',{engine:'claude'}),status(400));
  assert.equal(f.sent.length,length,'쓸 수 없는 선택은 보내기 전에 막는다');
});

test('새 스레드는 다시 보내도 하나만 만들고, 보낼 수 없으면 만들지 않는다',async t=>{
  const f=fixture(t),{s,p}=f;
  await f.synced();
  const start=(over:Body={},operation='thread-operation')=>f.act('POST','/tasks',{project_id:p,text:'#write 새 일\n자세히',engine:'claude',shown_write:true,...over},operation);
  const threads=()=>f.db.prepare('SELECT id,title FROM threads').all().slice(1);
  for(const over of [{text:'#now 일'},{engine:'codex'},{project_id:'없음'},{write:true,text:'일',write_epoch:-1}])await assert.rejects(start(over));
  assert.equal(threads().length,0);
  // An old choice to write makes no thread, though the server would refuse it too.
  const {write_epoch}=f.project();
  s.change(a,p,b.id,'','Viewer');s.change(a,p,b.id,'','Editor');
  await f.synced();
  await assert.rejects(start({text:'일',write:true,write_epoch},'stale-operation'),status(409));
  assert.equal(threads().length,0);
  // Made, but its first request did not arrive.
  let lost=true;
  f.before=async body=>{if(body.action==='submit'&&lost){lost=false;throw Error('ECONNRESET');}return undefined;};
  await assert.rejects(start(),status(502));
  const [one,two]=await Promise.all([start(),start()]);
  assert.deepEqual(two,{...one,existing:true});
  assert.ok(f.checked.slice(-3).every(x=>x.key==='thread-operation'),'다시 보낸 요청인지 알 수 있게 요청 ID를 넘긴다');
  assert.ok(f.sent.filter(x=>x.action==='createThread').every(x=>x.key==='thread-operation'));
  assert.deepEqual(threads().map(x=>({...x})),[{id:one.task_id,title:'새 일 자세히'}]);
  await assert.rejects(start({text:'다른 일',shown_write:false}),status(409));
  await until(()=>!!f.task(one.task_id));
  assert.deepEqual(f.task(one.task_id).queued.map(q=>q.text),['새 일\n자세히']);
  assert.equal(f.task(one.task_id).shared!.access!.visibility,'project');
  const own=await start({text:'혼자 볼 일',shown_write:false,visibility:'private'},'private-operation');
  assert.equal(s.state(b,p).threads.find(x=>x.id===own.task_id)!.access!.visibility,'private');
  assert.ok(!s.state(a,p).threads.some(x=>x.id===own.task_id));
});

test('스레드를 만들고 응답을 잃어도 하나만 남고, 접수 안내는 답장과 새 스레드에 모두 전한다',async t=>{
  const f=fixture(t),{p,thread}=f;
  await f.synced();
  const start=()=>f.act('POST','/tasks',{project_id:p,text:'새 일',engine:'claude',shown_write:false},'lost-operation');
  const count=()=>f.db.prepare('SELECT count(*) AS n FROM threads').get()!.n,was=Number(count());
  let lost=true;
  f.after=async body=>{if(body.action==='createThread'&&lost){lost=false;throw Error('ECONNRESET');}};
  await assert.rejects(start(),status(502));
  assert.equal(count(),was+1);
  const made=await start();
  assert.equal(count(),was+1);
  assert.equal('notice' in made,false);
  f.before=async body=>body.action==='submit'?{...f.s.submit(b,body.project,body.input),notice:'기본값으로 실행될 수 있습니다'}:undefined;
  assert.deepEqual(await start(),{...made,existing:true,notice:'기본값으로 실행될 수 있습니다'});
  assert.equal((await f.act('POST',`/tasks/${thread}/messages`,{text:'읽어줘',engine:'claude',shown_write:false},'notice-operation')).notice,'기본값으로 실행될 수 있습니다');
});

test('다시 보낸 요청이 이미 취소됐으면 그 상태를 함께 답한다',async t=>{
  const f=fixture(t),{thread}=f;
  await f.synced();
  const send=()=>f.act('POST',`/tasks/${thread}/messages`,{text:'읽어줘',engine:'claude',shown_write:false},'cancelled-operation');
  const first=await send();
  assert.equal('state' in first,false);
  f.s.cancel(b,first.seq);
  assert.deepEqual(await send(),{...first,existing:true,state:'cancelled'});
  // An earlier server does not say that it had the request, but a new one gets a higher number.
  f.before=async body=>{if(body.action!=='submit')return;const {existing:_,...turn}=f.s.submit(b,body.project,body.input) as any;return turn;};
  assert.deepEqual(await send(),{...first,existing:true,state:'cancelled'});
  assert.equal((await f.act('POST',`/tasks/${thread}/messages`,{text:'다른 일',engine:'claude',shown_write:false},'another-operation')).existing,undefined);
});

test('서버 폴더로 시작하면 그 스레드로 답하고, 다시 보내면 이미 받은 요청이나 취소됐다고 답한다',async t=>{
  const f=fixture(t);await f.synced();
  mkdirSync(join(f.dir,'quick'));
  const start=(over:Body={},operation='folder-operation')=>f.act('POST','/tasks',{path:'~/quick',alias:'보고서',text:'#write 작업 시작',engine:'claude',shown_write:true,...over},operation);
  for(const path of ['quick','/etc','',7])await assert.rejects(start({path}),{status:400});
  await assert.rejects(start({shown_write:false}),{status:409});
  await assert.rejects(start({},'x'),{status:400});
  assert.deepEqual(f.sent,[],'확인에 걸리면 서버에 보내지 않는다');
  // The answer is lost once.
  let lost=true;f.after=async body=>{if(lost&&body.action==='startProject'){lost=false;throw new HttpError(503,'끊김');}};
  await assert.rejects(start(),{status:503});
  const again=await start();
  assert.equal(again.existing,true);
  const last=(f.sent as Body[]).at(-1)!;
  assert.deepEqual([last.alias,last.path],['보고서','~/quick']);
  await f.synced();
  const quick=String(f.s.projects(b).find(x=>x.name==='quick')!.id);
  assert.equal(f.task(again.task_id).project_id,quick);
  assert.deepEqual(f.s.state(b,quick).turns.map(x=>[x.seq,x.write]),[[again.seq,true]]);
  await assert.rejects(start({text:'#write 다른 글'}),{status:409});
  f.s.cancel(b,again.seq);
  assert.equal((await start()).state,'cancelled');
  assert.equal(f.s.state(b,quick).turns.length,1);
  f.online=false;await assert.rejects(start({},'later-operation'),{status:503});
});

test('이 컴퓨터에서 실패한 이유는 마지막 요청에만 보인다',async t=>{
  const f=fixture(t),{s,p,thread}=f;
  const seq=answer(s,b,p,thread,'일','실패',true);
  f.problems=[{seq,text:'Claude 로그인을 확인하세요'}];
  await f.synced();
  assert.equal(f.task().shared!.problem,'Claude 로그인을 확인하세요');
  answer(s,b,p,thread);
  await f.synced();
  assert.equal(f.task().shared!.problem,undefined);
});

/** What a page keeps. It reads everything when its stream opens, and a thread again when it first sees it or its records became readable. */
function pageModel(f:ReturnType<typeof fixture>){
  const tasks=new Map<string,TaskView>(),projects=new Map<string,Project>(),events=new Map<string,Set<number>>(),problems:string[]=[];
  const read=(id:string)=>events.set(id,new Set(f.events(id).map(e=>e.id)));
  const end=new AbortController();
  void (async()=>{
    for(;!end.signal.aborted;await delay(2)){
      if(!f.view.live)continue;
      await f.view.stream(end.signal,()=>{
        tasks.clear();events.clear();projects.clear();
        for(const project of f.state().projects)projects.set(project.id,project);
        for(const task of f.state().tasks){tasks.set(task.id,task);read(task.id);}
      },m=>{try{
        if(m.type==='access_revoked'){
          for(const id of m.taskIds){tasks.delete(id);events.delete(id);}
          for(const id of m.projectIds)projects.delete(id);
        }
        if(m.type==='project')projects.set(m.project.id,m.project);
        if(m.type==='task'){
          const before=tasks.get(m.task.id);
          tasks.set(m.task.id,m.task);
          if(!before||before.shared!.failed&&!m.task.shared!.failed)read(m.task.id);
        }
        if(m.type==='event'){
          const known=events.get(m.event.task_id!);
          if(!known||known.has(m.event.id))problems.push((known?'중복 ':'없는 스레드 ')+m.event.id);
          known?.add(m.event.id);
        }
      }catch(error){problems.push(String(error));}});
    }
  })();
  return {tasks,projects,events,problems,close:()=>end.abort()};
}

test('무작위 변경과 장애 뒤에도 새로 연 화면과 같다',{timeout:120_000},async t=>{
  const rounds=Number(process.env.SHARED_FUZZ??6),first=Number(process.env.SHARED_SEED??1);
  for(let seed=first;seed<first+rounds;seed++)await t.test('시드 '+seed,async t=>{
    let x=seed*2654435761>>>0;
    const random=(n:number)=>{x^=x<<13;x>>>=0;x^=x>>>17;x^=x<<5;x>>>=0;return x%n;};
    const pick=<T>(list:T[])=>list[random(list.length)];
    const f=fixture(t),{s,p,dir}=f,c={id:'c',device:'three'};
    mkdirSync(join(dir,'two'));
    const projects=[p,s.create('둘째',join(dir,'two'),a.id,'다른 민지')];
    const threads=projects.map(id=>[s.state(a,id).threads[0].id]);
    let faults=true;
    f.before=async()=>{
      if(!faults)return undefined;
      const kind=random(12);
      if(kind<5)await delay(random(25));
      if(kind===5)throw new HttpError(500,'읽기 오류');
      if(kind===6)throw Error('ECONNRESET');
      if(kind===7)throw new HttpError(401,'만료');
      if(kind===8&&!random(3))throw new LoginRefused(401,'거절');
      return undefined;
    };
    f.after=async()=>{if(faults&&!random(3))await delay(random(25));};
    void f.view.watch();
    await until(()=>{f.view.wake();for(const x of (f.view as any).threads.values())x.retry=0;return f.view.live;});
    const page=pageModel(f);t.after(page.close);
    const running:{who:typeof a;seq:number;lease:string}[]=[];
    for(let i=0;i<120;i++){
      const at=random(2),project=projects[at],thread=pick(threads[at]),who=pick([a,b,c]);
      // The server refuses some of these, as it would from a page that is out of date.
      try{switch(random(11)){
        case 0:case 1:send(s,who,project,thread,pick(['','#write '])+'질문 '+i);break;
        case 2:case 3:{
          const seq=send(s,who,project,thread,'질문 '+i),lease=s.claim(who,project,thread,0,seq)?.lease;
          if(lease)running.push({who,seq,lease});
          break;
        }
        case 4:case 5:{const r=running.shift();if(r)s.finish(r.who,r.seq,r.lease,'답 '+i,!random(4));break;}
        case 6:{const row=pick(f.db.prepare("SELECT seq FROM turns WHERE state='queued'").all());if(row)s.cancel(who,Number(row.seq));break;}
        case 7:{
          const access=s.state(a,project).threads.find(x=>x.id===thread)!.access!;
          s.setAccess(a,project,thread,pick(['private','project','selected'] as const),[pick(['b','c'])],access.version);
          break;
        }
        case 8:s.change(a,project,pick(['b','c']),'이름 '+i,pick(['Editor','Viewer',null] as const));break;
        case 9:if(threads[at].length<6)threads[at].push(s.fork(a,project,'스레드 '+i,pick([thread,undefined])));break;
        case 10:if(!random(4)){f.view.rest();void f.view.watch();}
      }}catch(error){if(!(error instanceof HttpError))throw error;}
      if(!random(3)){f.view.wake();await delay(random(15));}
    }
    faults=false;
    for(const x of (f.view as any).threads.values())x.retry=0;
    await f.synced();
    for(const x of (f.view as any).threads.values())x.retry=0;
    await f.synced();
    await until(()=>[...(f.view as any).threads.values()].every(x=>x.rev===x.info.rev&&!x.failed&&!x.loading));
    await until(()=>f.view.live);await delay(20);
    const fresh=new SharedView({skills:new SkillStore(join(dir,'skills')),online:()=>true,approvals:()=>[],send:async()=>{},check:async()=>{},models:async()=>({catalogs:{},away:false,expects:()=>false}),problems:()=>[],server:'서버',order:()=>7,decide:()=>{},
      call:async body=>JSON.parse(JSON.stringify(body.action==='sync'?s.sync(b,body.tag):s.thread(b,String(body.project),String(body.thread),Number(body.after))))});
    void fresh.watch();
    try{
      await until(()=>fresh.live);
      const want=<T>(path:string)=>fresh.api('GET',new URL('http://x'+path)).body as T;
      const byId=<T extends {id:string|number}>(list:T[])=>list.toSorted((m,n)=>m.id<n.id?-1:1);
      const now=f.state(),expected=want<DeskState>('/state');
      assert.deepEqual(byId(now.tasks),byId(expected.tasks));
      assert.deepEqual(byId(now.projects),byId(expected.projects));
      assert.deepEqual(f.feed(),want('/feed?before_ts=9999-12-31T23:59:59.999Z&edited_order=1'));
      for(const {id} of expected.tasks)assert.deepEqual(f.events(id),want<{events:any[]}>(`/tasks/${id}/events`).events);
      assert.deepEqual(page.problems,[]);
      assert.deepEqual(byId([...page.tasks.values()]),byId(now.tasks),'실시간으로 받은 스레드');
      assert.deepEqual(byId([...page.projects.values()]),byId(now.projects),'실시간으로 받은 프로젝트');
      for(const {id} of now.tasks)assert.deepEqual([...page.events.get(id)!].toSorted((m,n)=>m-n),f.events(id).map(e=>e.id),'실시간으로 받은 글');
    }finally{fresh.close();}
  });
});
