import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {Collaboration} from '../../hub/src/collaboration/service.ts';
import {claudeResult,PersonalRunner} from '../../hub/src/collaboration/runner.ts';
import {Commands} from '../../hub/src/collaboration/commands.ts';

const a={id:'a',device:'one'},b={id:'b',device:'two'};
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
  assert.equal(s.state(a,p,fork).entries.length,5);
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
  const x=s.submit(a,p,input);
  await runner.poll();await setImmediate();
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
  db.exec("INSERT INTO attempts VALUES(1,'x',1),(2,'y',1),(3,'z',0)");
  await runner.poll();await setImmediate();
  assert.deepEqual(actions,['stopped1','finish2','claim4']);
  assert.equal(db.prepare('SELECT settled FROM attempts WHERE seq=3').get()?.settled,0);
});

test('Claude accepts a result object and an event array, never a partial or failed answer',()=>{
  const msg={type:'result',session_id:'thread',result:'answer',is_error:false};
  const expected={native:'thread',output:'answer'};
  assert.deepEqual(claudeResult(JSON.stringify(msg)),expected);
  assert.deepEqual(claudeResult(JSON.stringify([{type:'system'},msg,{type:'rate_limit_event'}])),expected);
  assert.throws(()=>claudeResult(JSON.stringify([{...msg,type:'assistant'}])));
  assert.throws(()=>claudeResult(JSON.stringify([msg,{...msg,is_error:true}])));
});
