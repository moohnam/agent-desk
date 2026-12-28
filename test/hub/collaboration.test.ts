import {LINE_CHANGED,type RecordEntry} from "../../shared/collaboration.ts";
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync as makeDir,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {Collaboration} from '../../hub/src/collaboration/service.ts';
import {claudeResult,escapeSigils,LocalProblem,personalModel,PersonalRunner,prompt} from '../../hub/src/collaboration/runner.ts';
import {Commands} from '../../hub/src/collaboration/commands.ts';
import {LoginRefused} from '../../hub/src/collaboration/client.ts';
import {HttpError} from '../../hub/src/errors.ts';
import {CollaborationLinks} from '../../hub/src/collaboration/links.ts';
import {controlRequest,hubBlockers,registerRuntimeControl} from '../../hub/src/runtime-control.ts';
import {Store} from '../../hub/src/db.ts';
import {Hub} from '../../hub/src/hub.ts';
import {SkillStore} from '../../hub/src/skills.ts';

const a={id:'a',device:'one'},b={id:'b',device:'two'};
test('공유 스레드 번호는 참여자와 공개 범위에 관계없이 프로젝트에서 한 번 부여한다',t=>{
  const {s,p,db}=fixture(t);
  const privateId=s.fork(a,p,'비공개',undefined,'private');
  const next=s.fork(b,p,'두 번째 참여자');
  assert.deepEqual(s.state(a,p).threads.map(t=>t.number),[1,2,3]);
  assert.deepEqual(s.state(b,p).threads.map(t=>t.number),[1,3]);
  assert.equal(s.state(b,p).threads.find(t=>t.id===next)?.number,3);
  new Collaboration(db);
  assert.equal(s.state(a,p).threads.find(t=>t.id===privateId)?.number,2);
});

test('기존 스레드는 생성 순서대로 번호를 받고 재시작과 삭제 이후에도 번호를 재사용하지 않는다',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY,project TEXT,title TEXT,parent TEXT);
    INSERT INTO threads VALUES('old-z','p','first',NULL),('old-a','p','second',NULL),('other','q','other',NULL);`);
  new Collaboration(db);
  assert.deepEqual(db.prepare('SELECT thread,number FROM thread_numbers ORDER BY rowid').all().map(r=>[r.thread,r.number]),
    [['old-z',1],['old-a',2],['other',1]]);
  db.exec("DELETE FROM threads WHERE id='old-a'; INSERT INTO threads VALUES('new','p','third',NULL)");
  new Collaboration(db);
  assert.equal(db.prepare("SELECT number FROM thread_numbers WHERE thread='new'").get()?.number,3);
});
function fixture(t:TestContext){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-test-')));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  writeFileSync(join(dir,'src'),'one\ntwo');
  const s=new Collaboration(db),p=s.create('demo',dir,a.id,'민지');
  const thread=s.state(a,p).threads[0].id;
  s.change(a,p,b.id,'준호','Editor');
  const input={thread,text:'#write edit',engine:'codex' as const,key:'request'};
  return {s,p,thread,input,dir,db};
}

test('지워진 폴더와 링크는 바깥 경로를 밝히지 않고 거절하며, 가리킨 줄이 없어진 요청은 다시 묻는다',t=>{
  const {s,p,thread,dir}=fixture(t),outside=realpathSync(mkdtempSync(join(tmpdir(),'desk-outside-')));
  t.after(()=>rmSync(outside,{recursive:true,force:true}));
  makeDir(join(dir,'docs'));writeFileSync(join(dir,'docs/a.txt'),'하나');writeFileSync(join(outside,'secret'),'비밀');
  symlinkSync(join(outside,'secret'),join(dir,'link'));symlinkSync(join(outside,'none'),join(dir,'broken'));symlinkSync(outside,join(dir,'folder'));
  const refused=(work:()=>unknown,status:number,reason:RegExp)=>assert.throws(work,(e:any)=>e.status===status&&reason.test(e.message)&&!e.message.includes(outside)&&!e.message.includes(dir));
  for(const path of ['link','broken','folder/secret'])refused(()=>s.file(a,p,path),403,/링크/);
  refused(()=>s.browse(a,p,'folder'),403,/링크/);
  for(const path of ['gone/a.txt','src/a.txt'])refused(()=>s.file(a,p,path),404,/폴더가 없습니다/);
  for(const path of ['gone','src'])refused(()=>s.browse(a,p,path),404,/폴더가 없습니다/);
  const reference={path:'docs/a.txt',line:1,revision:s.file(a,p,'docs/a.txt').revision};
  const {seq}=s.submit(a,p,{thread,key:'line',text:'설명',engine:'codex',reference});
  rmSync(join(dir,'docs'),{recursive:true});
  assert.equal(s.claim(a,p,thread,0,seq),null);
  assert.equal(s.state(a,p,thread).turns.at(-1)?.state,'confirm');
  assert.throws(()=>s.confirm(a,seq,reference),{status:409});
  assert.throws(()=>s.submit(a,p,{thread,key:'again',text:'설명',engine:'codex',reference}),{status:409,message:LINE_CHANGED});
});

test('shared thread FIFO, canonical retries, missing history and private sessions',t=>{
  const {s,p,thread,input}=fixture(t);
  const {revision}=s.file(a,p,'src');
  const first=s.submit(a,p,{...input,reference:{path:'src',line:2,revision}});
  assert.equal(s.submit(a,p,{...input,reference:{revision,line:2,path:'src'}}).seq,first.seq);
  assert.throws(()=>s.submit(a,p,{...input,text:'other'}));
  const second=s.submit(b,p,{...input,engine:'claude',text:'> #write'});
  assert.equal(s.claim(b,p,thread,0,second.seq),null);
  assert.equal(s.claim({...a,device:'other'},p,thread,0,first.seq),null);
  const c=s.claim(a,p,thread,0,first.seq)!;
  assert.deepEqual(c.entries,[]);
  s.edit(a,first.seq,c.lease,'src',revision,'one\nthree');
  assert.throws(()=>s.edit(a,first.seq,c.lease,'src',revision,'stale'));
  const cursor=s.finish(a,first.seq,c.lease,'ok');
  const d=s.claim(b,p,thread,0,second.seq)!;
  assert.deepEqual(d.entries.map(e=>e.kind),['question','change','answer']);
  assert.throws(()=>s.edit(b,second.seq,d.lease,'new','new','no'));
  assert.throws(()=>s.active(b,second.seq,d.lease,true));
  s.finish(b,second.seq,d.lease,'reply');
  assert.deepEqual(s.state(a,p,thread,cursor).entries.map(e=>e.text),['> #write','reply']);
  assert.ok(!JSON.stringify(s.state(b,p)).includes(c.lease));
  const fork=s.fork(b,p,'fork',thread);
  assert.deepEqual(s.state(a,p,fork).entries.map(e=>e.engine),['codex','codex','codex','claude','claude']);
  assert.equal(s.state(a,p,s.fork(a,p,'again',fork)).entries[0].engine,'codex');
});

test('revocation fences late output, retains writes and holds writer until confirmed',t=>{
  const {s,p,thread,input,db}=fixture(t);
  const branch=s.fork(a,p,'another'),other=s.fork(a,p,'read');
  const x=s.submit(b,p,input),y=s.submit(a,p,{...input,thread:branch});
  s.submit(b,p,{...input,key:'later'});
  const c=s.claim(b,p,thread,0,x.seq)!;
  s.edit(b,x.seq,c.lease,'file','new','kept');
  const z=s.submit(a,p,{...input,thread:other,key:'read',text:'inspect'});
  assert.ok(s.claim(a,p,other,0,z.seq));
  assert.equal(s.claim(a,p,branch,0,y.seq),null);
  s.change(a,p,b.id,'',null);
  assert.throws(()=>s.state(b,p));
  assert.deepEqual(s.state(a,p).turns.map(r=>r.state),['stopping','cancelled']);
  assert.throws(()=>s.finish(b,x.seq,c.lease,'late'));
  assert.throws(()=>s.edit(b,x.seq,c.lease,'x','new','late'));
  assert.throws(()=>s.stopped(a,x.seq,c.lease));
  assert.equal(new Collaboration(db).claim(a,p,branch,0,y.seq),null);
  s.stopped(b,x.seq,c.lease);
  assert.ok(s.claim(a,p,branch,0,y.seq));
  assert.equal(s.file(a,p,'file').text,'kept');
  new Commands(db);
  db.prepare('INSERT INTO containers VALUES(?,?)').run(y.seq,'orphan');
  assert.equal(new Commands(db).busy(y.seq),true);
});

test('takeover, line changes, role transfer and path boundaries',t=>{
  const {s,p,thread,input,dir}=fixture(t);
  assert.throws(()=>s.create('x',dir,'c','c'));
  symlinkSync('src',join(dir,'link'));
  for(const path of ['link','../secret','.env','/absolute'])assert.throws(()=>s.file(a,p,path));
  const x=s.submit(a,p,input),c=s.claim(a,p,thread,0,x.seq)!;
  const ref={path:'src',line:2,revision:s.file(b,p,'src').revision};
  const y=s.submit(b,p,{...input,takeover:x.seq,reference:ref});
  assert.equal(s.claim(b,p,thread,0,y.seq),null);
  s.stopped(a,x.seq,c.lease);
  writeFileSync(join(dir,'src'),'a\nb');
  assert.equal(s.claim(b,p,thread,0,y.seq),null);
  assert.throws(()=>s.confirm(b,y.seq,ref));
  s.confirm(b,y.seq,{...ref,revision:s.file(b,p,'src').revision});
  assert.ok(s.claim(b,p,thread,0,y.seq));
  s.change(a,p,b.id,'','Owner');
  assert.throws(()=>s.change(a,p,b.id,'',null));
  s.change(b,p,a.id,'','Viewer');
  assert.throws(()=>s.submit(a,p,{...input,key:'new'}));
  assert.equal(s.state(b,p).audit[0].action,'Viewer');
});

test('lost claim response reconciles without replay or orphan lock',async t=>{
  const {s,p,thread,input,db}=fixture(t);
  let calls=0;
  const runner=new PersonalRunner(db,async r=>{
    if(r.action==='pending')return s.state(a,p).turns.filter(t=>t.state!=='cancelled');
    if(r.action==='claim'){
      s.claim(a,p,thread,0,Number(r.seq),String(r.attempt));
      throw Error('offline');
    }
    if(r.action==='stopped')return s.stopped(a,Number(r.seq),String(r.lease));
    throw Error('unexpected');
  },async()=>{calls++;throw Error('unexpected');});
  await runner.poll();
  const late=Promise.withResolvers<never[]>();
  const other=new PersonalRunner(db,async()=>late.promise,async()=>{throw Error('unexpected');});
  const poll=other.poll();
  const x=s.submit(a,p,input);
  await runner.poll();await setImmediate();
  late.resolve([]);
  await poll;
  s.cancel(a,x.seq);
  await runner.poll();
  assert.equal(s.state(a,p).turns[0].state,'cancelled');
  assert.equal(calls,0);
});

test('personal sessions consume only missing history, no calls on peer receipt',async t=>{
  const {s,p,thread,input,db}=fixture(t);
  const requests:{native?:string;input:string}[]=[];
  const runner=new PersonalRunner(db,async r=>{
    const seq=Number(r.seq),lease=String(r.lease);
    switch(r.action){
      case 'pending':return s.state(a,p).turns.filter(v=>v.author===a.id&&v.state==='queued');
      case 'claim':return s.claim(a,p,thread,Number(r.after),seq,String(r.attempt));
      case 'check':return s.active(a,seq,lease);
      case 'finish':return s.finish(a,seq,lease,String(r.result));
      default:throw Error('unexpected');
    }
  },async(_engine,native,input)=>{
    requests.push({native,input});
    return {native:'local',output:'my answer'};
  });
  s.submit(a,p,input);
  await runner.poll();await setImmediate();
  const peer=s.submit(b,p,{...input,engine:'claude',text:'review'});
  const c=s.claim(b,p,thread,0,peer.seq)!;
  s.finish(b,peer.seq,c.lease,'#write peer text');
  await runner.poll();
  assert.equal(requests.length,1);
  s.submit(a,p,{...input,key:'next',text:'read'});
  await runner.poll();await setImmediate();
  assert.equal(requests.length,2);
  assert.equal(requests[1].native,'local');
  const last=JSON.parse(requests[1].input.split('\n').at(-1)!);
  assert.equal(last.currentRequest.write,false);
  assert.deepEqual(last.publicHistory.map((e:{text:string})=>e.text),['review','#write peer text']);
});

test('문자열이 아닌 명령과 편집은 승인 카드를 만들지 않고 실패한다',async t=>{
  const {s,p,thread,input,db}=fixture(t);
  for(const [i,op] of [{action:'command',command:['ls']},{action:'edit',path:'src',revision:'r',text:{a:1}},{action:'edit',path:'src',text:'x'}].entries()){
    let cards=0,sent=0;
    const runner=new PersonalRunner(db,async r=>{
      const seq=Number(r.seq),lease=String(r.lease);
      switch(r.action){
        case 'pending':return s.state(a,p).turns.filter(v=>v.author===a.id&&v.state==='queued');
        case 'claim':return s.claim(a,p,thread,Number(r.after),seq,String(r.attempt));
        case 'check':return s.active(a,seq,lease);
        case 'finish':return s.finish(a,seq,lease,String(r.result),r.failed===true);
        default:sent++;throw Error('unexpected');
      }
    },async()=>({native:'local',output:JSON.stringify(op)}));
    const {seq}=s.submit(a,p,{...input,key:'bad'+i,text:'#write 일'});
    await runner.poll();
    for(let n=0;n<50&&runner.busy;n++){cards+=runner.approvals().length;await setImmediate();}
    assert.deepEqual([cards,sent,runner.busy],[0,0,false]);
    assert.equal(db.prepare('SELECT state FROM turns WHERE seq=?').get(seq)!.state,'failed');
  }
});

test('command requests require a live write turn even with a valid lease',async t=>{
  const {s,p,thread,input,db}=fixture(t);
  const commands=new Commands(db);
  const x=s.submit(a,p,{...input,text:'read'}),c=s.claim(a,p,thread,0,x.seq)!;
  await assert.rejects(commands.run(s,a,x.seq,c.lease,'true'),{status:403});
  s.cancel(a,x.seq);
  await assert.rejects(commands.run(s,a,x.seq,c.lease,'true'),{status:409});
});

test('Linux command runs on a disposable copy only',{
  skip:process.platform!=='linux'||!process.env.DESK_WORKSPACE_IMAGE||!process.getuid?.()
},async t=>{
  const {s,p,thread,input,db}=fixture(t);
  const x=s.submit(a,p,input),c=s.claim(a,p,thread,0,x.seq)!;
  const commands=new Commands(db);
  const r=await commands.run(s,a,x.seq,c.lease,'cat src && echo changed > src');
  assert.equal(r.code,0,r.output);
  assert.equal(r.output,'one\ntwo');
  assert.equal(s.file(a,p,'src').text,'one\ntwo');
  assert.equal(commands.busy(x.seq),false);
});

test('unconfirmed cleanup never blocks unrelated polls or settles another process attempt',async t=>{
  const {db,p,thread}=fixture(t);
  const {HttpError}=await import('../../hub/src/errors.ts');
  const actions:string[]=[];
  const runner=new PersonalRunner(db,async r=>{
    if(r.action==='pending')return ['stopping','running','queued','queued'].map((state,i)=>({
      state,seq:i+1,thread:thread+i,project:p,engine:'codex'
    }));
    actions.push(String(r.action)+r.seq);
    if(r.action==='claim')return null;
    throw new HttpError(409,'cleanup');
  },async()=>{throw Error('unexpected');});
  db.exec("INSERT INTO attempts(seq,lease,settled) VALUES(1,'x',1),(2,'y',1),(3,'z',0)");
  await runner.poll();await setImmediate();
  assert.deepEqual(actions,['stopped1','finish2','claim4']);
  assert.equal(db.prepare('SELECT settled FROM attempts WHERE seq=3').get()?.settled,0);
});

/** A real link's timer step and page request, with the SSH tunnel and the server's answers replaced. */
function connectedLink(t:TestContext,links:CollaborationLinks,runner:PersonalRunner,rpc:(r:Record<string,unknown>)=>Promise<unknown>){
  const inside=links as unknown as {db:DatabaseSync;root:string;links:Map<string,any>};
  const key='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI'+'A'.repeat(43);
  inside.db.prepare('INSERT INTO collaboration_links VALUES(?,?,?,?,?,1)').run('one','demo','00000000-0000-0000-0000-000000000000',4450,key);
  const again=new CollaborationLinks(inside.db,inside.root,new SkillStore(join(inside.root,'skills'))) as unknown as typeof inside;
  t.after(()=>(again as unknown as CollaborationLinks).close());
  const link=again.links.get('one');
  again.links.delete('one');inside.links.set('one',link);
  t.mock.method(link.tunnel,'open',async()=>{await rpc({action:'connect'});});
  link.client={runner,ui:rpc};
  return {tick:()=>link.tick() as Promise<void>,page:()=>link.ui({action:'catalog'}) as Promise<unknown>};
}

test('an update waits for shared turns and approvals but not for polling or an unreachable server',async t=>{
  const {db,s,p,thread,input}=fixture(t);
  const root=mkdtempSync(join(tmpdir(),'desk-shared-update-')),socket=join(root,'ctl.sock');
  const x=s.submit(a,p,{...input,text:'#write first'});
  const {HttpError}=await import('../../hub/src/errors.ts');
  let online=true,polling:PromiseWithResolvers<void>|undefined,calls=0;
  let model=Promise.withResolvers<{native:string;output:string}>();
  const rpc=async(r:Record<string,unknown>)=>{
    if(!online)throw new HttpError(502,'offline');
    if(r.action==='connect')return;
    if(r.action==='catalog')return {projects:[]};
    if(r.action==='pending'){await polling?.promise;return s.state(a,p).turns.filter(t=>['queued','running','stopping'].includes(t.state));}
    if(r.action==='claim')return s.claim(a,p,thread,0,Number(r.seq),String(r.attempt));
    if(r.action==='check')return s.active(a,Number(r.seq),String(r.lease));
    if(r.action==='finish')return s.finish(a,Number(r.seq),String(r.lease),String(r.result),!!r.failed);
    throw Error('unexpected');
  };
  const runner=new PersonalRunner(db,rpc,()=>{calls++;return model.promise;});
  const links=new CollaborationLinks(new DatabaseSync(':memory:'),root,new SkillStore(join(root,'skills')));
  const {tick}=connectedLink(t,links,runner,rpc);
  const store=new Store(':memory:');
  const hub=new Hub(store,{skills:new SkillStore(join(root,'skills')),runner:()=>({connected:true,id:'test',engines:new Set(),has:()=>false,handle(){}})});
  hub.sharedTurnBlockers=()=>links.blockers();
  const control=(await registerRuntimeControl({role:'hub',socket,commit:'a'.repeat(40),ready:()=>true,blockers:()=>hubBlockers(hub),stop(){}}))!;
  t.after(async()=>{
    await new Promise(r=>control.close(r));links.close();hub.dispose();store.database.close();rmSync(root,{recursive:true,force:true});
  });
  const {instance}=(await controlRequest(socket,{action:'status'})).status;
  const prepare=()=>controlRequest(socket,{action:'prepare',instance});

  // A poll in flight does not hold the update, and a held update starts nothing.
  polling=Promise.withResolvers();
  const poll=runner.poll();
  assert.equal(runner.busy,true);
  const held=await prepare();
  assert.equal(held.ok,true,held.error??'');
  polling.resolve();await poll;polling=undefined;await setImmediate();
  assert.equal(calls,0);
  assert.equal(s.state(a,p).turns[0].state,'queued');
  await controlRequest(socket,{action:'cancel',instance,lease:held.lease});

  await runner.poll();await setImmediate();
  assert.equal(calls,1);
  assert.deepEqual(hubBlockers(hub),['실행 중인 턴']);
  const refused=await prepare();
  assert.equal(refused.ok,false);
  // The settings screen shows this exact message as waiting for work.
  assert.equal(refused.error,'작업이 유휴 상태가 아닙니다');

  model.resolve({native:'one',output:'{"action":"command","command":"true"}'});await setImmediate();
  assert.deepEqual(hubBlockers(hub),['승인 대기']);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const HOUR=3_600_000,waits=(step:string)=>assert.deepEqual(hubBlockers(hub),['승인 대기'],step);
  await tick();
  now+=8*HOUR;waits('잠들었다 깨어난 직후');
  online=false;await tick();waits('깨어난 뒤 첫 실패');
  now+=8*HOUR;waits('실패가 시작된 뒤 잠듦');
  await tick();waits('다시 깨어난 뒤 첫 실패');
  online=true;now+=10_000;await tick();waits('다시 연결');
  // The link is down, so its project list fails and the runner is never polled.
  online=false;
  for(let i=0;i<12;i++){await tick();waits('끊긴 지 '+i*10+'초');now+=10_000;}
  await tick();
  assert.deepEqual(hubBlockers(hub),[],'2분 동안 이어서 실패');
  // Stopping now leaves the turn ready to be finished, not stuck, after the restart.
  runner.abort();await setImmediate();
  assert.equal(db.prepare('SELECT settled FROM attempts WHERE seq=?').get(x.seq)?.settled,1);
  t.mock.restoreAll();
  online=true;
  await new PersonalRunner(db,rpc,async()=>{throw Error('unexpected');}).poll();
  assert.equal(s.state(a,p).turns[0].state,'failed');

  // An ordinary turn releases the update when it ends.
  model=Promise.withResolvers();
  s.submit(a,p,{...input,key:'second'});
  await runner.poll();await setImmediate();
  assert.deepEqual(hubBlockers(hub),['실행 중인 턴']);
  model.resolve({native:'two',output:'done'});await setImmediate();
  assert.deepEqual(hubBlockers(hub),[]);
});

test('an open page neither keeps an unreachable approval waiting nor delays it after reconnecting',async t=>{
  const {db,s,p,thread,input}=fixture(t);
  const root=mkdtempSync(join(tmpdir(),'desk-shared-page-'));
  const {HttpError}=await import('../../hub/src/errors.ts');
  let online=true,listed=true,polls=0;
  const rpc=async(r:Record<string,unknown>)=>{
    if(!online)throw new HttpError(502,'offline');
    if(r.action==='connect')return;
    if(r.action==='catalog')return {projects:[]};
    if(r.action==='pending'){
      polls++;
      if(!listed)throw new HttpError(502,'pending');
      return s.state(a,p).turns.filter(t=>['queued','running','stopping'].includes(t.state));
    }
    if(r.action==='claim')return s.claim(a,p,thread,0,Number(r.seq),String(r.attempt));
    if(r.action==='check')return s.active(a,Number(r.seq),String(r.lease));
    throw Error('unexpected');
  };
  const runner=new PersonalRunner(db,rpc,async()=>({native:'one',output:'{"action":"command","command":"true"}'}));
  const links=new CollaborationLinks(new DatabaseSync(':memory:'),root,new SkillStore(join(root,'skills')));
  t.after(()=>{runner.abort();links.close();rmSync(root,{recursive:true,force:true});});
  const {tick,page}=connectedLink(t,links,runner,rpc);
  s.submit(a,p,{...input,text:'#write first'});
  await tick();await setImmediate();
  assert.deepEqual(links.blockers(),['승인 대기']);

  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  // A page asks as often as the timer runs, and always first.
  const step=async()=>{now+=1500;await page().catch(()=>{});await tick();};
  online=false;
  for(let i=0;i<78;i++){await step();assert.deepEqual(links.blockers(),['승인 대기'],'끊긴 지 '+i*1.5+'초');}
  for(let i=0;i<8;i++)await step();
  assert.deepEqual(links.blockers(),[],'화면이 열려 있어도 2분 뒤에는 풀림');

  online=true;polls=0;
  await step();
  assert.equal(polls,1);
  assert.deepEqual(links.blockers(),['승인 대기'],'다시 연결된 직후');

  // Reaching the server does not cancel the pause after a failed poll.
  listed=false;polls=0;
  for(let i=0;i<4;i++)await step();
  assert.equal(polls,1);
});

test('a login refused only while polling also ends what the page shows',async t=>{
  const {db}=fixture(t);
  const root=mkdtempSync(join(tmpdir(),'desk-shared-refused-'));
  let refuse:Error|undefined;
  const rpc=async(r:Record<string,unknown>)=>{
    if(r.action==='catalog')return {projects:[]};
    if(r.action!=='pending')return;
    if(refuse)throw refuse;
    return [];
  };
  const runner=new PersonalRunner(db,rpc,async()=>{throw Error('unexpected');});
  const links=new CollaborationLinks(new DatabaseSync(':memory:'),root,new SkillStore(join(root,'skills')));
  t.after(()=>{links.close();rmSync(root,{recursive:true,force:true});});
  const {tick}=connectedLink(t,links,runner,rpc);
  const {workspace}=links.workspaces()[0];
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  await tick();
  // An expired session signs in again; it is not a refusal.
  refuse=new HttpError(401,'expired');now+=1500;await tick();
  assert.equal(workspace.info.state,'loading');
  refuse=new LoginRefused(401,'refused');now+=6000;await tick();
  assert.equal(workspace.info.state,'denied');
});

test('a turn the server no longer lists stops waiting, unless it started after the list was asked for',async t=>{
  const {db,s,p,thread,input}=fixture(t);
  let list:PromiseWithResolvers<void>|undefined;
  const live=()=>s.state(a,p).turns.filter(t=>['queued','running','stopping'].includes(t.state));
  const runner=new PersonalRunner(db,async r=>{
    if(r.action==='pending'){const rows=live();await list?.promise;return rows;}
    if(r.action==='claim')return s.claim(a,p,thread,0,Number(r.seq),String(r.attempt));
    if(r.action==='check')return s.active(a,Number(r.seq),String(r.lease));
    if(r.action==='finish')return s.finish(a,Number(r.seq),String(r.lease),String(r.result),!!r.failed);
    throw Error('unexpected');
  },async()=>({native:'one',output:'{"action":"command","command":"true"}'}));
  // Cancelled and recovered on the server while this computer was offline.
  const x=s.submit(a,p,{...input,text:'#write first'});
  await runner.poll();await setImmediate();
  assert.deepEqual(runner.blockers(),['승인 대기']);
  await runner.poll();
  assert.deepEqual(runner.blockers(),['승인 대기']);
  db.prepare("UPDATE turns SET state='cancelled',lease=NULL WHERE seq=?").run(x.seq);
  await runner.poll();await setImmediate();
  assert.deepEqual([runner.blockers(),runner.approvals(),runner.busy],[[],[],false]);

  // The list was read before this turn existed.
  list=Promise.withResolvers();
  const poll=runner.poll(),y=s.submit(a,p,{...input,key:'later',text:'#write later'});
  void (runner as unknown as {execute(row:unknown):Promise<void>}).execute(y);
  await setImmediate();
  assert.deepEqual(runner.approvals().map(v=>v.seq),[y.seq]);
  list.resolve();await poll;
  assert.deepEqual(runner.approvals().map(v=>v.seq),[y.seq]);
  runner.abort();await setImmediate();
});

test('Claude accepts a result object and an event array, never a partial or failed answer',()=>{
  const msg={type:'result',session_id:'thread',result:'answer',is_error:false};
  const expected={native:'thread',output:'answer'};
  assert.deepEqual(claudeResult(JSON.stringify(msg)),expected);
  assert.deepEqual(claudeResult(JSON.stringify([{type:'system'},msg,{type:'rate_limit_event'}])),expected);
  assert.throws(()=>claudeResult(JSON.stringify([{...msg,type:'assistant'}])));
  assert.throws(()=>claudeResult(JSON.stringify([msg,{...msg,is_error:true}])));
  // At the output limit Claude tells itself to go on, and the result holds only the last piece.
  const said=(text:string)=>({type:'assistant',message:{content:[{type:'text',text}]}}),user=(content:unknown)=>({type:'user',message:{content}});
  const limit='Output token limit hit. Resume directly';
  for(const [go,reason] of [[limit,/출력 한도/],[[{type:'text',text:limit}],/출력 한도/],['words of a later version',/중간에 끊겨.*않았으니 다시 보내세요/]] as const)
    assert.throws(()=>claudeResult(JSON.stringify([said('ans'),user(go),said('wer'),{...msg,result:'wer'}])),e=>e instanceof LocalProblem&&reason.test(e.message));
  assert.throws(()=>claudeResult(JSON.stringify([said('ans'),user([{type:'text',text:'Your response above was stopped by a safety classifier'}]),said('wer'),msg])),
    e=>e instanceof LocalProblem&&/안전 분류기.*요청을 바꿔/.test(e.message));
  // Nothing is missing when nothing was said before, whatever the words are.
  for(const before of [[],[said(' ')],[{type:'assistant',message:{content:[{type:'thinking',thinking:limit}]}}],[said('reading'),user([{type:'tool_result',content:limit}])]])
    assert.deepEqual(claudeResult(JSON.stringify([...before,user(limit),said('answer'),msg])),expected);
  assert.deepEqual(claudeResult(JSON.stringify([said(limit),msg])),expected);
  // A refused tool call is not a cut answer.
  assert.deepEqual(claudeResult(JSON.stringify([user([{type:'tool_result',is_error:true}]),said('answer'),msg])),expected);
});

test('an answer that is one code block around an action runs it, and an example in prose does not',async t=>{
  const {db,s,p,thread,input}=fixture(t);
  const source='{"action":"source","path":"src"}',edit='{"action":"edit","path":"src","revision":"x","text":"```\\n"}';
  const calls:string[]=[],final:[string,boolean][]=[];
  let outputs:string[]=[];
  const runner=new PersonalRunner(db,async r=>{
    if(!['pending','claim','check'].includes(String(r.action)))calls.push(String(r.action));
    if(r.action==='pending')return s.state(a,p).turns.filter(t=>t.state==='queued');
    if(r.action==='claim')return s.claim(a,p,thread,0,Number(r.seq),String(r.attempt));
    if(r.action==='check')return s.active(a,Number(r.seq),String(r.lease));
    if(r.action==='source')return s.file(a,p,String(r.path));
    if(r.action==='edit')return {revision:'y'};
    if(r.action==='finish'){final.push([String(r.result),!!r.failed]);return s.finish(a,Number(r.seq),String(r.lease),String(r.result),!!r.failed);}
    throw Error('unexpected');
  },async()=>({native:'n',output:outputs.shift()!}));
  let n=0;
  const ask=async(text:string,...answers:string[])=>{
    calls.length=final.length=0;outputs=answers;
    s.submit(a,p,{...input,key:'fence'+ ++n,text});
    await runner.poll();
    for(let i=0;i<20;i++)await setImmediate();
  };
  for(const wrapped of ['```json\n'+source+'\n```','\n```\n'+source+'\n```\n','~~~JSON\r\n'+source+'\r\n~~~','````json\n'+JSON.stringify(JSON.parse(source),null,2)+'\n````']){
    await ask('읽기',wrapped,'done');
    assert.deepEqual([calls,final],[['source','finish'],[['done',false]]],wrapped);
  }
  for(const prose of ['이렇게 씁니다.\n```json\n'+source+'\n```','```json\n'+source+'\n```\n이렇게 씁니다.','```json\n'+source+'\n```\n```json\n'+source+'\n```',
    '```json\n{"action":"delete","path":"src"}\n```','```json\nnull\n```','```json\n'+source,'`'+source+'`','```js\n'+source+'\n```']){
    await ask('읽기',prose);
    assert.deepEqual([calls,final],[['finish'],[[prose,false]]],prose);
  }
  // Still nothing without a write request and an approval.
  await ask('읽기','```json\n'+edit+'\n```');
  assert.deepEqual([calls,final[0][1]],[['finish'],true]);
  await ask('#write 수정','```json\n'+edit+'\n```','done');
  assert.deepEqual(calls,[]);
  const [{id,proposal}]=runner.approvals();
  assert.deepEqual(proposal,JSON.parse(edit));
  runner.decide(id,true);
  for(let i=0;i<20;i++)await setImmediate();
  assert.deepEqual([calls,final],[['edit','finish'],[['done',false]]]);
});

// The requests real CLIs send are checked in test/engine/shared-model.test.mjs.
test('Codex runs in a separate home that shares only the login, and never runs without it',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'desk-codex-home-'))),saved={...process.env};
  t.after(()=>{
    for(const key of ['HOME','PATH','CODEX_HOME','DESK_CODEX_MODEL'])if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];
    rmSync(root,{recursive:true,force:true});
  });
  const home=join(root,'home'),cwd=join(root,'link','model'),bin=join(root,'bin');
  for(const dir of [home,cwd,bin])mkdirSync(dir,{recursive:true});
  const fake=(models:unknown)=>writeFileSync(join(bin,'codex'),`#!${process.execPath}
const fs=require('node:fs');
if(process.argv[2]==='debug')console.log(${JSON.stringify(JSON.stringify(models))});
else{
  const file=JSON.parse(process.argv.find(a=>a.startsWith('model_catalog_json=')).split('=')[1]);
  if(process.argv.includes('old')){console.error('Error: Unknown feature flag: view_image');process.exit(1);}
  const {HOME,CODEX_HOME,CODEX_EXEC_SERVER_URL}=process.env;
  const text=JSON.stringify({input:fs.readFileSync(0,'utf8'),HOME,CODEX_HOME,CODEX_EXEC_SERVER_URL,catalog:JSON.parse(fs.readFileSync(file)),login:fs.readlinkSync(CODEX_HOME+'/auth.json')});
  fs.writeFileSync(${JSON.stringify(join(root,'ran'))},'');
  console.log(JSON.stringify({type:'thread.started',thread_id:'native'}));
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));
}`,{mode:0o755});
  Object.assign(process.env,{HOME:home,PATH:bin});
  delete process.env.CODEX_HOME;delete process.env.DESK_CODEX_MODEL;
  const ask=()=>personalModel(cwd)('codex',undefined,JSON.stringify({text:'a@b $c'}),new AbortController().signal);
  fake({models:[]});
  await assert.rejects(ask(),e=>e instanceof LocalProblem&&/모델 목록/.test(e.message));
  assert.equal(existsSync(join(root,'ran')),false);
  fake({models:[{slug:'one',tool_mode:'code_mode_only',apply_patch_tool_type:'freeform',experimental_supported_tools:['clock']}]});
  const isolated=join(root,'link','codex');
  const expected={input:'{"text":"a\\u0040b \\u0024c"}',HOME:isolated,CODEX_HOME:isolated,CODEX_EXEC_SERVER_URL:'none',login:join(home,'.codex','auth.json'),
    catalog:{models:[{slug:'one',tool_mode:'direct',multi_agent_version:'disabled',shell_type:'disabled',
      apply_patch_tool_type:null,experimental_supported_tools:[],supports_search_tool:false}]}};
  assert.deepEqual(JSON.parse((await ask()).output),expected);
  // The user moved the personal home: follow the new login.
  process.env.CODEX_HOME=join(root,'moved');
  assert.deepEqual(JSON.parse((await ask()).output),{...expected,login:join(root,'moved','auth.json')});
  process.env.DESK_CODEX_MODEL='old';
  fake({models:[{slug:'one'}]});
  await assert.rejects(ask(),e=>e instanceof LocalProblem&&/모델 목록에 old 모델이 없습니다/.test(e.message));
  fake({models:[{slug:'old'}]});
  await assert.rejects(ask(),/로그인 파일이 없습니다/);
  mkdirSync(join(root,'moved'));writeFileSync(join(root,'moved','auth.json'),'{}');
  await assert.rejects(ask(),e=>e instanceof LocalProblem&&/지원하는 Codex 버전을 확인하세요/.test(e.message));
  // A regular file may hold a newer login: keep it and stop.
  const link=join(isolated,'auth.json');
  rmSync(link);writeFileSync(link,'new login');
  await assert.rejects(ask(),e=>e instanceof LocalProblem&&/일반 파일.*다시 로그인하세요/.test(e.message));
  assert.equal(readFileSync(link,'utf8'),'new login');
});

test('the prompt explains escaped characters and still does after escaping',t=>{
  const {s,p,thread,input}=fixture(t);
  const text='mail a@b.c costs $5 \\u0040 "quoted"';
  const x=s.submit(a,p,{...input,text});
  const sent=escapeSigils(prompt(s.claim(a,p,thread,0,x.seq)!));
  assert.doesNotMatch(sent,/[@$]/);
  const lines=sent.split('\n'),note=lines.find(l=>l.includes('골뱅이'))!;
  // Each escaped form in the note decodes to the character it names.
  const named=[...note.matchAll(/(\\u00\d\d)(?:은|는) ([^(]+)\(/g)].map(m=>[m[2],JSON.parse(`"${m[1]}"`)]);
  assert.deepEqual(named,[['골뱅이','@'],['달러 기호','$']]);
  assert.match(note,/원문의 문자를 쓰세요/);
  // The text's own \\u0040 is told apart by its second backslash.
  assert.match(note,/역슬래시가 두 개인 표기는 .*그대로 두세요/);
  assert.match(lines.at(-1)!,/a\\u0040b\.c costs \\u00245 \\\\u0040 /);
  assert.equal(JSON.parse(lines.at(-1)!).currentRequest.text,text);
});

test('the reason a model could not run stays on this computer',async t=>{
  const {db,s,p,thread,input}=fixture(t);
  const x=s.submit(a,p,input);
  const runner=new PersonalRunner(db,async r=>{
    if(r.action==='pending')return [x];
    if(r.action==='claim')return s.claim(a,p,thread,0,x.seq,String(r.attempt));
    if(r.action==='check')return s.active(a,x.seq,String(r.lease));
    if(r.action==='finish')return s.finish(a,x.seq,String(r.lease),String(r.result),!!r.failed);
    throw Error('unexpected');
  },async()=>{throw new LocalProblem('LOCAL-REASON');});
  await runner.poll();await setImmediate();
  assert.deepEqual(runner.problems(),[{seq:x.seq,text:'LOCAL-REASON'}]);
  assert.equal(s.state(a,p).turns[0].state,'failed');
  assert.equal(JSON.stringify(s.state(b,p,thread)).includes('LOCAL-REASON'),false);
});

test('a session from before the model was isolated is not resumed',async t=>{
  const {db,s,p,thread,input}=fixture(t);
  const x=s.submit(a,p,input);
  const natives:(string|undefined)[]=[],after:unknown[]=[];
  const runner=new PersonalRunner(db,async r=>{
    if(r.action==='pending')return [x];
    if(r.action==='claim'){after.push(r.after);return s.claim(a,p,thread,Number(r.after),x.seq,String(r.attempt));}
    if(r.action==='check')return s.active(a,x.seq,String(r.lease));
    if(r.action==='finish')return s.finish(a,x.seq,String(r.lease),String(r.result));
    throw Error('unexpected');
  },async(_,native)=>{natives.push(native);return {native:'fresh',output:'done'};});
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(JSON.stringify([p,thread,x.engine]),'old',99);
  await runner.poll();await setImmediate();
  assert.deepEqual([natives,after],[[undefined],[0]]);
});

test('restart before claim dispatch can retry a queued turn with the same proof',async t=>{
  const {db,s,p,thread,input}=fixture(t);
  const x=s.submit(a,p,input);
  const pending=()=>[x];
  let proof='';
  const first=new PersonalRunner(db,async r=>{
    if(r.action==='pending')return pending();
    proof=String(r.attempt);
    // Simulate process death at the RPC boundary, before reaching the server.
    return new Promise(()=>{});
  },async()=>{throw Error('unexpected model call');});
  await first.poll();
  assert.ok(proof);
  // Simulate a vanished process without signalling a live PID.
  db.exec("UPDATE local_runs SET pid=2147483647;UPDATE attempts SET owner='vanished'");
  let calls=0;
  const restarted=new PersonalRunner(db,async r=>{
    if(r.action==='pending')return pending();
    if(r.action==='claim')return s.claim(a,p,thread,0,x.seq,String(r.attempt));
    if(r.action==='check')return s.active(a,x.seq,String(r.lease));
    if(r.action==='finish')return s.finish(a,x.seq,String(r.lease),String(r.result));
    throw Error('unexpected');
  },async()=>{calls++;return {native:'session',output:'done'};});
  await restarted.poll();await setImmediate();
  assert.equal(calls,1);
  assert.equal(db.prepare('SELECT lease FROM attempts WHERE seq=?').get(x.seq)?.lease,proof);
  assert.equal(s.state(a,p).turns[0].state,'done');
});

test('next turn waits for the previous session cursor even after the server commits',async t=>{
  const {db,s,p,thread,input}=fixture(t);
  for(const key of ['first','second','third'])s.submit(a,p,{...input,key});
  const gate=Promise.withResolvers<void>();
  const sessions:(string|undefined)[]=[];
  const runner=new PersonalRunner(db,async r=>{
    const seq=Number(r.seq),lease=String(r.lease);
    if(r.action==='pending')return s.state(a,p).turns.filter(t=>t.state==='queued');
    if(r.action==='claim')return s.claim(a,p,thread,Number(r.after),seq,String(r.attempt));
    if(r.action==='check')return s.active(a,seq,lease);
    if(r.action==='finish'){
      const cursor=s.finish(a,seq,lease,String(r.result));
      if(seq===1)await gate.promise;
      return cursor;
    }
    throw Error('unexpected');
  },async(_,native)=>{sessions.push(native);return {native:'session'+sessions.length,output:'done'};});
  await runner.poll();await setImmediate();
  await runner.poll();await setImmediate();
  assert.deepEqual(sessions,[undefined]);
  gate.resolve();await setImmediate();
  await runner.poll();await setImmediate();
  await runner.poll();await setImmediate();
  assert.deepEqual(sessions,[undefined,'session1','session2']);
});

test('another runner must not reconcile a live claim as failed',async t=>{
  const {db,s,p,thread,input}=fixture(t);
  const x=s.submit(a,p,input);
  const gate=Promise.withResolvers<void>();
  const finishes:unknown[]=[];
  const rpc=async(r:Record<string,unknown>)=>{
    if(r.action==='pending')return s.state(a,p).turns;
    if(r.action==='claim'){
      const claim=s.claim(a,p,thread,0,x.seq,String(r.attempt));
      await gate.promise;
      return claim;
    }
    if(r.action==='check')return s.active(a,x.seq,String(r.lease));
    if(r.action==='finish'){
      finishes.push(r.failed);
      return s.finish(a,x.seq,String(r.lease),String(r.result),!!r.failed);
    }
    throw Error('unexpected');
  };
  const model=async()=>({native:'native',output:'answer'});
  const first=new PersonalRunner(db,rpc,model),second=new PersonalRunner(db,rpc,model);
  await first.poll();await setImmediate();
  await second.poll();await setImmediate();
  assert.equal(s.state(a,p).turns[0].state,'running');
  gate.resolve();await setImmediate();
  assert.deepEqual(finishes,[undefined]);
  assert.equal(s.state(a,p).turns[0].state,'done');
});

import {mkdirSync,existsSync} from 'node:fs';
import {registerProject,startProject} from '../../hub/src/collaboration/registration.ts';
import {validateLink} from '../../hub/src/collaboration/links.ts';

test('서버 관리자의 홈 안에서만 서로 독립된 프로젝트를 등록한다',t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'desk-home-')));
  const db=new DatabaseSync(':memory:'),s=new Collaboration(db);
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true});});
  const config={home,admin:a.id,ownerName:'민지',data:join(home,'service','data')};
  mkdirSync(config.data,{recursive:true});
  mkdirSync(join(home,'existing'));
  symlinkSync(tmpdir(),join(home,'alias'));
  const add=(path:string,create=true,actor=a.id)=>registerProject(s,config,actor,{name:'공유',path,create});
  assert.throws(()=>add('other',true,b.id),/관리자/);
  assert.equal(existsSync(join(home,'other')),false);
  for(const path of ['../escape','~/../bad','.ssh','/tmp','alias','service','service/data'])assert.throws(()=>add(path,false));
  const p=add('~/existing',false);
  assert.equal(s.projects(a)[0].id,p);
  assert.throws(()=>add('existing/nested'),/겹칩니다/);
  assert.throws(()=>add('existing',false),/겹칩니다/);
  add('fresh');
  assert.ok(existsSync(join(home,'fresh')));
  assert.deepEqual(s.projects(b),[]);
});

test('경로로 시작하면 등록과 첫 요청을 함께 확정하고 같은 기기의 재시도만 재사용한다',t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'desk-start-')));
  const db=new DatabaseSync(':memory:'),s=new Collaboration(db);
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true});});
  const config={home,admin:a.id,ownerName:'민지',data:join(home,'data')};
  mkdirSync(config.data);
  mkdirSync(join(home,'dev','demo'),{recursive:true});
  const input={key:'first',engine:'claude' as const,text:'#auto 점검',path:'~/dev/demo'};
  const start=(actor=a,overrides:Partial<typeof input>={})=>startProject(s,config,actor,{...input,...overrides});
  assert.throws(()=>start(b),{status:403});
  for(const path of ['~/data','~/missing','~/../demo'])assert.throws(()=>start(a,{path}));
  assert.equal(existsSync(join(home,'missing')),false);
  assert.throws(()=>start(a,{text:' '}));
  assert.deepEqual(s.projects(a),[]);
  assert.equal(db.prepare('SELECT count(*) n FROM threads').get()?.n,0);

  const first=start(),{id,name,thread}=first;
  assert.equal(name,'demo');
  assert.equal(first.state,'queued');
  assert.deepEqual(start(),{...first,existing:true});
  assert.throws(()=>start(a,{text:'수정'}),{status:409});
  assert.throws(()=>start({...a,device:'other'}),{status:409});
  const state=s.state(a,id,thread);
  assert.equal(state.threads.length,1);
  assert.equal(state.turns.length,1);
  const [turn]=state.turns;
  assert.equal(turn.engine,'claude');
  assert.equal(turn.text,input.text);
  assert.equal(turn.write,false);
  assert.equal(s.claim({...a,device:'other'},id,thread,0,turn.seq),null);
  assert.ok(s.claim(a,id,thread,0,turn.seq));

  mkdirSync(join(home,'dev','demo','in'));mkdirSync(join(home,'dev','new'));
  const refusals=['~/dev/demo','~/dev/demo/in','~/dev/new','~/missing'].map(path=>{try{start(b,{path});}catch(e){return [(e as {status?:number}).status,(e as Error).message];}});
  assert.match(String(refusals[0]),/^403,이 폴더에서는 시작할 수 없습니다/);
  for(const refusal of refusals)assert.deepEqual(refusal,refusals[0],'다른 사람의 프로젝트가 있는지 드러나지 않는다');
  // A name that is too long for a project is not told apart either, but its admin hears of it.
  const long='가'.repeat(80)+'a'.repeat(5),longer='a'.repeat(200);
  for(const path of [long,longer])mkdirSync(join(home,path));
  s.create('긴 이름',join(home,longer),'someone','준수');
  for(const path of [long,longer,'b'.repeat(200)])assert.throws(()=>start(b,{path:'~/'+path}),{status:403,message:refusals[0]![1] as string});
  assert.throws(()=>start(a,{path:'~/'+'b'.repeat(200)}),{status:400});
  s.change(a,id,b.id,'준호','Viewer');
  assert.throws(()=>start(b,{text:'#write 수정'}),{status:403,message:/현재 역할이 뷰어라서 .*편집자 이상/});
  assert.equal(s.state(a,id).threads.length,1);
  const next=start(b);
  assert.equal(next.id,id);
  assert.notEqual(next.thread,thread);
  assert.deepEqual(start(b),{...next,existing:true});
  s.cancel(b,next.seq);
  assert.deepEqual(start(b),{...next,state:'cancelled',existing:true},'취소된 요청을 다시 보내도 새로 실행하지 않고 그렇다고 답한다');
  assert.equal(s.state(a,id).threads.length,2);
  s.change(a,id,b.id,'',null);
  assert.throws(()=>start(b),{status:403});
});

test('공유 서버 연결은 SSH 주소와 서버 ID 및 포트를 구분한다',()=>{
  const id='00000000-0000-4000-8000-000000000001';
  assert.equal(validateLink('user@srv19',4450,id).workspace,id);
  for(const host of ['-L','host x','a@b@c','srv19\n'])assert.throws(()=>validateLink(host,4450,id));
  assert.throws(()=>validateLink('srv19',22,id));
  assert.throws(()=>validateLink('srv19',4450,''));
});

import {spawnSync,execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

test('초기 등록 실패 시 관리자 키도 남기지 않고 실제 ~ 디렉터리를 구별한다',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'desk-init-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const home=join(root,'home'),data=join(home,'data'),key=join(root,'key');
  mkdirSync(join(home,'~','demo'),{recursive:true});
  mkdirSync(join(home,'demo'));
  execFileSync('ssh-keygen',['-q','-t','ed25519','-N','','-f',key]);
  const init=(path:string)=>spawnSync(process.execPath,[...process.execArgv.filter(x=>x==='--experimental-strip-types'),
    fileURLToPath(new URL('../../hub/src/collaboration/cli.ts',import.meta.url)),'init',data,'프로젝트',path,'관리자',key+'.pub'],
    {env:{...process.env,HOME:home},encoding:'utf8'});
  assert.notEqual(init(root).status,0);
  assert.notEqual(init(data).status,0);
  const db=new DatabaseSync(join(data,'workspace.sqlite'));
  t.after(()=>db.close());
  assert.equal(db.prepare('SELECT count(*) n FROM ssh_peer').get()?.n,0);
  const path=join(home,'~','demo'),result=init(path);
  assert.equal(result.status,0,result.stderr);
  assert.equal(db.prepare('SELECT root FROM projects').get()?.root,path);
});

test('공유 파일 목록은 현재 폴더만 페이지로 읽고 접근 권한을 매번 확인한다',t=>{
  const {s,p,dir}=fixture(t);
  mkdirSync(join(dir,'nested'));
  symlinkSync(tmpdir(),join(dir,'link'));
  writeFileSync(join(dir,'.hidden'),'hidden');
  for(let i=0;i<201;i++)writeFileSync(join(dir,'nested','파일 '+i),'');
  assert.deepEqual(s.browse(b,p).items.map(x=>x.name),['nested','src']);
  const first=s.browse(b,p,'nested');
  const second=s.browse(b,p,'nested',first.next!);
  const last=s.browse(b,p,'nested',second.next!);
  assert.deepEqual([first.items.length,second.items.length,last.items.length,last.next],[100,100,1,null]);
  assert.equal(new Set([...first.items,...second.items,...last.items].map(x=>x.name)).size,201);
  for(const path of ['..','.hidden','link','link/sub','/tmp','nested/..'])assert.throws(()=>s.browse(a,p,path));
  s.change(a,p,b.id,'',null);
  assert.throws(()=>s.browse(b,p,'nested',second.next!));
});

test('인수는 중단한 요청만 이어받고 새 권한과 대기 순서를 지킨다',t=>{
  const {s,p,thread,input,db}=fixture(t);
  const first=s.submit(a,p,{...input,text:'#write 수정하고 테스트'});
  const c=s.claim(a,p,thread,0,first.seq)!;
  s.edit(a,first.seq,c.lease,'done','new','saved');
  const queued=s.submit(a,p,{...input,key:'queue',text:'다른 요청'});
  const next={...input,engine:'claude' as const,text:'검토도 해줘',takeover:first.seq};
  const second=s.submit(b,p,next);
  assert.equal(s.submit(b,p,next).seq,second.seq);
  assert.equal(s.claim(b,p,thread,0,second.seq),null);
  s.stopped(a,first.seq,c.lease);
  assert.equal(s.claim(b,p,thread,0,second.seq),null);
  const normal=s.claim(a,p,thread,0,queued.seq)!;
  assert.equal(normal.inherited,undefined);
  assert.doesNotMatch(prompt(normal),/inheritedRequests/);
  s.finish(a,queued.seq,normal.lease,'완료');
  const claim=new Collaboration(db).claim(b,p,thread,0,second.seq)!;
  const data=JSON.parse(prompt(claim).split('\n').at(-1)!);
  assert.deepEqual(data.inheritedRequests,[{seq:first.seq,author:a.id,text:'수정하고 테스트'}]);
  assert.deepEqual(data.publicHistory.map((e:RecordEntry)=>e.kind),['change','stop','question','answer']);
  assert.equal(data.currentRequest.text,next.text);
  assert.equal(data.currentRequest.write,false);
  assert.throws(()=>s.edit(b,second.seq,claim.lease,'blocked','new','no'),{status:403});
  const third=s.submit(a,p,{...input,key:'again',takeover:second.seq,text:'#write 문서도 갱신'});
  s.stopped(b,second.seq,claim.lease);
  const chain=s.claim(a,p,thread,999,third.seq)!;
  assert.deepEqual(chain.inherited?.map(r=>r.text),['수정하고 테스트','검토도 해줘']);
  assert.equal(chain.turn.write,true);
  s.edit(a,third.seq,chain.lease,'allowed','new','ok');
});

test('스레드 공개 범위는 프로젝트 역할과 독립적이며 작성자만 변경한다',t=>{
  const {s,p,input,thread,db}=fixture(t);
  const c={id:'c',device:'three'};
  s.change(a,p,c.id,'수진','Viewer');
  const id=s.fork(b,p,'비공개',undefined,'private');
  assert.ok(!JSON.stringify(s.state(a,p)).includes('비공개'));
  assert.throws(()=>s.state(a,p,id));
  assert.throws(()=>s.submit(a,p,{...input,thread:id}));
  assert.throws(()=>s.fork(a,p,'복사',id));
  assert.throws(()=>s.setAccess(a,p,id,'project',[],1));
  assert.throws(()=>s.setAccess(b,p,id,'selected',['unknown'],1));
  s.setAccess(b,p,id,'selected',[c.id],1);
  assert.throws(()=>s.setAccess(b,p,id,'project',[],1));
  assert.throws(()=>s.setAccess(c,p,id,'project',[],2));
  assert.throws(()=>s.submit(c,p,{...input,thread:id}));
  const q=s.submit(c,p,{...input,thread:id,text:'조회'});
  assert.throws(()=>s.cancel(a,q.seq));
  assert.equal(s.state(c,p,id).turns[0].text,'조회');
  s.change(a,p,c.id,'',null);
  s.change(a,p,c.id,'수진','Viewer');
  assert.throws(()=>s.state(c,p,id));
  s.setAccess(a,p,thread,'private',[],1);
  assert.deepEqual(s.state(c,p).threads,[]);
  assert.deepEqual(s.state(c,p).entries,[]);
  assert.throws(()=>new Collaboration(db).state(a,p,id));
});

test('원본 공개 범위 회수는 모든 포크의 실행과 후속 조회에도 적용된다',t=>{
  const {s,p,input,thread}=fixture(t);
  const first=s.fork(b,p,'분기',thread),second=s.fork(b,p,'재분기',first);
  const q=s.submit(b,p,{...input,thread:second});
  const run=s.claim(b,p,second,0,q.seq)!;
  s.submit(b,p,{...input,thread:first,key:'wait'});
  s.setAccess(a,p,thread,'private',[],1);
  assert.deepEqual(s.state(b,p).threads,[]);
  assert.throws(()=>s.finish(b,q.seq,run.lease,'늦은 결과'));
  assert.throws(()=>s.edit(b,q.seq,run.lease,'test','new','no'));
  assert.throws(()=>s.state(b,p,second));
  assert.equal(s.state(a,p,second).turns[0].state,'stopping');
  assert.equal(s.state(a,p,first).turns[0].state,'cancelled');
  s.stopped(b,q.seq,run.lease);
  assert.equal(s.state(a,p,second).turns[0].state,'cancelled');
});

test('탈퇴한 작성자는 포크 권한 상속에서 제외하고 남은 독자는 유지한다',t=>{
  const {s,p}=fixture(t);
  const c={id:'c',device:'three'};
  s.change(a,p,c.id,'수진','Editor');
  const id=s.fork(b,p,'제한',undefined,'selected',[c.id]);
  s.change(a,p,b.id,'',null);
  const child=s.fork(c,p,'복사',id);
  assert.throws(()=>s.state(a,p,child));
  assert.throws(()=>s.setAccess(c,p,child,'project',[],1));
  assert.equal(s.state(c,p,child).threads.find(t=>t.id===child)?.access?.visibility,'private');
});
