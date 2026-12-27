import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import {workspaceServer} from '../../hub/src/collaboration/server.ts';
import type {WorkspaceAuth} from '../../hub/src/collaboration/auth.ts';
import {Collaboration} from '../../hub/src/collaboration/service.ts';
import {startProject} from '../../hub/src/collaboration/registration.ts';
import type {TurnInput} from '../../shared/collaboration.ts';

const a={id:'a',device:'one'},b={id:'b',device:'two'};
function fixture(t:TestContext){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-engines-')));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  writeFileSync(join(dir,'src'),'one');
  const s=new Collaboration(db),p=s.create('demo',dir,a.id,'민지');
  const thread=s.state(a,p).threads[0].id;
  s.change(a,p,b.id,'준호','Viewer');
  const input:TurnInput={thread,text:'읽기',engine:'codex',key:'k'};
  return {s,p,thread,db,dir,input};
}

test('고른 모델과 노력은 요청과 기록에 남고 고르지 않으면 항목이 없다',t=>{
  const {s,p,thread,input}=fixture(t);
  const x=s.submit(a,p,{...input,model:'gpt-6-sol',effort:'high'});
  assert.deepEqual([x.model,x.effort],['gpt-6-sol','high']);
  const claim=s.claim(a,p,thread,0,x.seq)!;
  assert.deepEqual([claim.turn.model,claim.turn.effort],['gpt-6-sol','high']);
  s.finish(a,x.seq,claim.lease,'답변');
  const y=s.submit(a,p,{...input,key:'k2'});
  s.finish(a,y.seq,s.claim(a,p,thread,0,y.seq)!.lease,'답변');
  const z=s.submit(a,p,{...input,key:'k3',effort:'low'});
  for(const page of [s.state(b,p,thread),s.thread(b,p,thread),s.state(b,p,s.fork(b,p,'포크',thread))]){
    assert.deepEqual(page.entries.map(e=>[e.model,e.effort]),[...Array(2).fill(['gpt-6-sol','high']),...Array(2).fill([undefined,undefined])]);
    assert.equal('model' in page.entries[2]||'effort' in page.entries[2],false);
  }
  const turn=s.thread(b,p,thread).turns[0];
  assert.deepEqual([turn.seq,'model' in turn,turn.effort],[z.seq,false,'low']);
});

test('엔진은 이름 형식만, 모델과 노력은 길이와 형식을 확인한다',t=>{
  const {s,p,input}=fixture(t);
  for(const [i,engine] of ['pi','next-engine'].entries())
    assert.equal(s.submit(a,p,{...input,key:'e'+i,engine:engine as TurnInput['engine']}).engine,engine);
  for(const engine of ['','Codex','a b','-x','a'.repeat(33),null,['codex']])
    assert.throws(()=>s.submit(a,p,{...input,engine:engine as TurnInput['engine']}),{status:403});
  for(const bad of [{model:''},{model:'-m'},{model:'a b'},{model:'a\n'},{model:'a'.repeat(201)},{model:null},{model:7},
    {effort:''},{effort:'high"'},{effort:'a'.repeat(33)},{effort:null},{effort:['high']}])
    assert.throws(()=>s.submit(a,p,{...input,...bad} as TurnInput),{status:400});
});

test('재시도는 모델과 노력까지 같아야 하고, 고르지 않은 요청의 확인값은 이전 버전과 같다',t=>{
  const {s,p,thread,input,db}=fixture(t);
  const x=s.submit(a,p,input);
  assert.equal(db.prepare('SELECT payload FROM turns WHERE seq=?').get(x.seq)!.payload,
    createHash('sha256').update(JSON.stringify([thread,'codex','읽기',undefined,undefined])).digest('hex'));
  assert.equal(s.submit(a,p,input).seq,x.seq);
  const picked={...input,key:'p',model:'m',effort:'low'};
  const y=s.submit(a,p,picked);
  assert.equal(s.submit(a,p,picked).seq,y.seq);
  for(const other of [{...input,model:'m'},{...picked,model:'n'},{...picked,effort:'high'},{...picked,effort:undefined}])
    assert.throws(()=>s.submit(a,p,other),{status:409});
  // One value can never read as the other.
  s.submit(a,p,{...input,key:'q',model:'low'});
  assert.throws(()=>s.submit(a,p,{...input,key:'q',effort:'low'}),{status:409});
});

test('이전 DB를 변환하고, 이전 버전으로 되돌려도 요청을 쓰고 읽을 수 있다',t=>{
  const {s,p,thread,db,input}=fixture(t);
  s.submit(a,p,input);
  for(const name of ['model','effort'])db.exec('ALTER TABLE turns DROP COLUMN '+name);
  let next=new Collaboration(db);
  assert.equal('model' in next.state(a,p,thread).turns[0],false);
  next.submit(a,p,{...input,key:'new',model:'m'});
  // The previous version's own statement, which names neither column.
  db.prepare(`INSERT INTO turns(project,thread,author,device,engine,request_key,payload,text,writing,state,reference,epoch,takeover,at)
    VALUES(?,?,?,?,?,?,?,?,?,'queued',?,?,?,?)`).run(p,thread,a.id,a.device,'codex','old','','이전',0,null,1,null,1);
  const schema=()=>db.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all();
  const was=schema();
  next=new Collaboration(db);
  assert.deepEqual(schema(),was);
  assert.deepEqual(next.thread(a,p,thread).turns.map(x=>x.model),[undefined,'m',undefined]);
});

test('경로로 시작한 첫 요청도 모델과 노력을 전달한다',t=>{
  const {s,dir}=fixture(t);
  const home=join(dir,'home'),data=join(dir,'data');
  for(const path of [join(home,'app'),data])mkdirSync(path,{recursive:true});
  const start=(model:string)=>startProject(s,{admin:a.id,ownerName:'민지',home,data},a,{path:'~/app',key:'s',engine:'claude',text:'점검',model,effort:'max'});
  // The other project's folder contains this one, so it is removed from the list first.
  s.db.exec('DELETE FROM projects');
  const {id,thread}=start('m');
  const [turn]=s.state(a,id,thread).turns;
  assert.deepEqual([turn.model,turn.effort],['m','max']);
  assert.throws(()=>start('n'),{status:409});
});

test('서버는 선택을 지원한다고 표시하고 대기 요청의 선택은 보낸 기기에만 알린다',async t=>{
  const {s,p,thread,input}=fixture(t);
  s.submit({id:'a',device:'d'},p,{...input,model:'m'});
  const auth={identify:(id:string)=>({id,device:id})} as unknown as WorkspaceAuth;
  const server=workspaceServer(s,auth).listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const call=async(body:object)=>(await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/rpc`,{method:'POST',
    headers:{'content-type':'application/json',authorization:'Bearer a'},body:JSON.stringify({device:'d',...body})})).json();
  assert.deepEqual(await call({action:'catalog'}),{admin:false,projects:[{id:p,name:'demo'}],engineChoice:true,requestGuards:true});
  assert.deepEqual(await call({action:'pending'}),[{seq:1,project:p,thread,engine:'codex',state:'queued',model:'m',effort:null,key:'k'}]);
  assert.deepEqual(await call({action:'pending',device:'other'}),[]);
});
