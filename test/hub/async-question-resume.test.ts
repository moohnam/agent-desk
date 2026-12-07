import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Store, now } from '../../hub/src/db.ts';
import { Hub } from '../../hub/src/hub.ts';
import { SkillStore } from '../../hub/src/skills.ts';
import { buildPosts } from '../../web/src/posts.ts';
import { statusLabel } from '../../web/src/format.ts';
import { signRequest, toolFields } from '../../hub/src/request-proof.ts';

class Runner { connected = true; id = 'fake'; engines = new Set(['codex','claude','agy']); sent: any[] = []; live = new Set<string>(); on: any;
  constructor(on: any) { this.on = on; } has(id: string) { return this.live.has(id); }
  handle(cmd: any) { if (cmd.type === 'start') this.live.add(cmd.sessionId); this.sent.push(cmd); } say(m: any) { this.on(m); } }

test('incoming agent request cannot permit resume past an unanswered user question', async () => {
  let runner!: Runner;
  const dir = mkdtempSync(join(tmpdir(), 'r13-'));
  const hub = new Hub(new Store(':memory:'), { skills: new SkillStore(join(dir, 'sk')), runner: (on: any) => (runner = new Runner(on)) } as any);
  try {
    runner.say({ type: 'hello', runnerId: 'fake', host: 't', capabilities: { engines: ['codex'], close: true }, sessions: [] });
    const a = hub.compose(`@w:${dir} #codex 시작`);
    const start = runner.sent.find(c => c.type === 'start');
    const sid = start.sessionId;
    runner.say({ type: 'busy', sessionId: sid, busy: true });
    hub.store.updateSession(sid, { engine_session_id: 'eng-a' });
    const c = hub.compose(`@w:${dir} #codex 다른 작업`);
    const cs = hub.store.latestSession(c.id)!;
    runner.say({ type: 'busy', sessionId: cs.id, busy: false });
    // Turn U1 of A: asks the user Q1 and asks peer C something (needs approval).
    const q1 = hub.addEvent(sid, a.id, 'assistant', { text: 'Q1?', questions: [{ title: 'Q1', options: ['예'] }] } as any).id;
    const input = { session_id: 'eng-a', to: c.id, question: '확인' };
    const out = hub.requests.request({ sessionId: 'eng-a', to: c.id, text: '확인', resumeProof: signRequest(start.requestCredential, toolFields('desk_request', input)) });
    runner.say({ type: 'busy', sessionId: sid, busy: false });
    // C's agent asks A (already allowed): delivered to idle A as a new turn.
    const r = { id: randomUUID(), from_task_id: c.id, from_session_id: cs.id, to_task_id: a.id, to_session_id: sid,
      text: '진행 상황은?', status: 'approval', answer: null, approval_id: null, queued_id: null, prompt_event_id: null, created_at: now(), answered_at: null } as any;
    hub.store.createRequest(r);
    hub.requests.deliverRequest(r);
    assert.ok(hub.store.lastUserTurnInputId(a.id, sid)! < q1, 'resume boundary excludes delivered requests');
    // The user denies A's outgoing request (A still answering C), then A's turn ends.
    hub.resolveApproval(out.approval_id!, false);
    runner.say({ type: 'busy', sessionId: sid, busy: false });
    await new Promise(res => setImmediate(res));
    await new Promise(res => setImmediate(res));
    assert.ok(hub.store.lastTurnInputId(a.id, sid)! > q1, 'notification boundary still includes delivered requests');
    const resumed = runner.sent.filter(x => x.type === 'send' && x.requestInputId === out.id).length;
    const view=hub.taskView(hub.store.getTask(a.id)!);
    assert.equal(view.request_wait_reason,'question');
    assert.equal(statusLabel(view as import('../../web/src/types.ts').TaskView),'미답 질문으로 후속 작업 대기');
    assert.equal(resumed, 0, 'incoming agent requests must not permit resume past an unanswered question');
    hub.sendMessage(a.id, '사용자 답변');
    runner.say({ type: 'busy', sessionId: sid, busy: false });
    await new Promise(res => setImmediate(res));
    assert.equal(runner.sent.filter(x => x.type === 'send' && x.requestInputId === out.id).length, 1);
    assert.equal(hub.taskView(hub.store.getTask(a.id)!).request_wait_reason,undefined);
  } finally { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true, force: true }); }
});

const tick = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };

for (const tag of ['#ask', '#auto']) test(`a mode-only message (${tag}) must not settle the open question nor unblock the resume`, async () => {
  let runner!: Runner;
  const dir = mkdtempSync(join(tmpdir(), 'r15-'));
  const hub = new Hub(new Store(':memory:'), { skills: new SkillStore(join(dir, 'sk')), runner: (on: any) => (runner = new Runner(on)) } as any);
  try {
    runner.say({ type: 'hello', runnerId: 'fake', host: 't', capabilities: { engines: ['codex'], close: true }, sessions: [] });
    const a = hub.compose(`@w:${dir} #codex 시작`);
    const start = runner.sent.find(c => c.type === 'start');
    const sid = start.sessionId;
    runner.say({ type: 'busy', sessionId: sid, busy: true });
    hub.store.updateSession(sid, { engine_session_id: 'eng-a' });
    const c = hub.compose(`@w:${dir} #codex 다른 작업`);
    const cs = hub.store.latestSession(c.id)!;
    runner.say({ type: 'busy', sessionId: cs.id, busy: false });
    const q1 = hub.addEvent(sid, a.id, 'assistant', { text: 'Q1?', questions: [{ title: 'Q1', options: ['예'] }] } as any).id;
    const input = { session_id: 'eng-a', to: c.id, question: '확인' };
    const out = hub.requests.request({ sessionId: 'eng-a', to: c.id, text: '확인', resumeProof: signRequest(start.requestCredential, toolFields('desk_request', input)) });
    runner.say({ type: 'busy', sessionId: sid, busy: false });
    hub.resolveApproval(out.approval_id!, false);
    await tick();
    const sends = () => runner.sent.filter(x => x.type === 'send' && x.requestInputId === out.id).length;
    let v = hub.taskView(hub.store.getTask(a.id)!);
    assert.equal(v.request_wait_reason, 'question');

    // The user only switches the approval mode; no text, no turn.
    const sentBefore = runner.sent.filter(x => x.type === 'send').length;
    if(tag==='#ask') { hub.sendMessage(a.id,'#auto'); await tick(); }
    const boundary=hub.store.lastUserTurnInputId(a.id,sid);
    const userCount=hub.store.listEvents(a.id).filter(e=>e.kind==='user').length;
    hub.sendMessage(a.id, tag);
    await tick();
    runner.say({type:'event',sessionId:sid,event:{kind:'status',state:'warning',detail:{message:'모드 변경 실패: test'}}});
    const modeCount = runner.sent.filter(x=>x.type==='set_mode').length;
    const receipt: import('../../shared/api.ts').MessageReceipt = {};
    hub.sendMessage(a.id, tag, false, receipt);
    assert.equal(runner.sent.filter(x=>x.type==='set_mode').length,modeCount+1);
    assert.equal(runner.sent.filter(x=>x.type==='set_mode').at(-1).permissionMode,tag==='#auto'?'auto':'default');
    assert.match(receipt.notice ?? '', /모드 적용을 요청했습니다/);
    v = hub.taskView(hub.store.getTask(a.id)!);

    assert.equal(hub.store.lastUserTurnInputId(a.id,sid),boundary);
    assert.equal(hub.store.listEvents(a.id).filter(e=>e.kind==='user').length,userCount);
    assert.equal(v.request_wait_reason,'question');
    assert.equal(runner.sent.filter(x=>x.type==='send').length,sentBefore);
    const posts = buildPosts(hub.store.listFeed(1000, undefined, { taskIds: [a.id] }) as any);
    const qp = posts.find(p => p.event.id === q1) as any;
    assert.equal(qp.resolution,undefined);
    assert.equal(hub.store.latestSession(a.id)!.permission_mode,tag==='#auto'?'auto':'default');
    // Another agent asks A: delivered as a turn, which ends -> scheduleResume.
    const r = { id: randomUUID(), from_task_id: c.id, from_session_id: cs.id, to_task_id: a.id, to_session_id: sid,
      text: '진행 상황은?', status: 'approval', answer: null, approval_id: null, queued_id: null, prompt_event_id: null, created_at: now(), answered_at: null } as any;
    hub.store.createRequest(r);
    hub.requests.deliverRequest(r);
    runner.say({ type: 'busy', sessionId: sid, busy: true });
    runner.say({ type: 'busy', sessionId: sid, busy: false });
    await tick();
    assert.deepEqual(hub.store.openAsyncQuestions(a.id).map(q => q.event_id), [q1], 'Q1 was never answered; a mode switch is not an answer');
    assert.equal(sends(), 0, 'request result must not resume past the unanswered Q1');
    hub.sendMessage(a.id, tag+' 실제 답변');
    assert.deepEqual(hub.store.openAsyncQuestions(a.id),[],'mode plus text remains a real answer');
  } finally { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true, force: true }); }
});


for (const engine of ['codex','agy','claude']) for (const question of [false,true]) test(`${engine} same-mode tagged ${question?'answer':'queued message'} remains accepted during approval`,()=>{
  let runner!: Runner;
  const dir=mkdtempSync(join(tmpdir(),'mode-pending-'));
  const hub=new Hub(new Store(':memory:'),{skills:new SkillStore(join(dir,'skills')),runner:(on:any)=>(runner=new Runner(on))} as any);
  try {
    runner.say({type:'hello',runnerId:'fake',host:'test',capabilities:{engines:[engine],close:true},sessions:[]});
    const tag=engine==='codex'?'#auto':'#ask';
    const task=hub.compose(`@w:${dir} #${engine} ${tag} 시작`);
    const sid=hub.store.latestSession(task.id)!.id;
    runner.say({type:'approval_request',sessionId:sid,approvalId:'pending',toolName:question?'AskUserQuestion':'Bash',input:question?{questions:[{question:'어떻게?'}]}:{command:'true'}});
    assert.throws(()=>hub.sendMessage(task.id,`${tag==='#ask'?'#auto':'#ask'} 변경`),/먼저 대기/);
    const receipt:import('../../shared/api.ts').MessageReceipt={};
    const commands=runner.sent.filter(c=>c.type==='set_mode').length;
    hub.sendMessage(task.id,`${tag} 3번으로`,false,receipt);
    assert.equal(runner.sent.filter(c=>c.type==='set_mode').length,commands);
    assert.match(receipt.notice??'',/재적용을 생략/);
    if(question) {
      assert.equal(receipt.answered,true);
      assert.equal(hub.store.pendingApprovals().length,0);
    } else {
      assert.ok(receipt.queued_id);
      assert.equal(hub.compose(`@w ${tag} 린트 오류를 모두 고쳐줘`).id,task.id);
      assert.equal(hub.store.queued({sessionId:sid}).length,2);
    }
    const events=hub.store.listEvents(task.id).length;
    const updated=hub.store.getTask(task.id)!.updated_at;
    const count=runner.sent.filter(c=>c.type==='set_mode').length;
    hub.sendMessage(task.id,tag);
    assert.equal(runner.sent.filter(c=>c.type==='set_mode').length,count+(question?1:0));
    assert.equal(hub.store.listEvents(task.id).length,events);
    assert.equal(hub.store.getTask(task.id)!.updated_at,updated);
  } finally {hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});}
});


test('closed session with mode and body starts now while mode-only waits for next start',()=>{
 let runner!: Runner;
 const dir=mkdtempSync(join(tmpdir(),'mode-closed-'));
 const hub=new Hub(new Store(':memory:'),{skills:new SkillStore(join(dir,'skills')),runner:(on:any)=>(runner=new Runner(on))} as any);
 try {
  runner.say({type:'hello',runnerId:'fake',host:'test',capabilities:{engines:['codex'],close:true},sessions:[]});
  const task=hub.compose(`@w:${dir} #codex #auto 시작`);
  const sid=hub.store.latestSession(task.id)!.id;
  runner.say({type:'busy',sessionId:sid,busy:false});runner.live.delete(sid);
  const saved:import('../../shared/api.ts').MessageReceipt={};
  hub.sendMessage(task.id,'#auto',false,saved);
  assert.match(saved.notice??'',/다음 실행/);
  const receipt:import('../../shared/api.ts').MessageReceipt={};
  const before=runner.sent.filter(c=>c.type==='start').length;
  hub.sendMessage(task.id,'#auto 계속 해줘',false,receipt);
  assert.equal(runner.sent.filter(c=>c.type==='start').length,before+1);
  assert.match(receipt.notice??'',/모드로 실행을 요청/);
 }finally{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});}
});


test('non-code auto tags override earlier ask requests sent to the runner',()=>{
 let runner!: Runner;
 const dir=mkdtempSync(join(tmpdir(),'mode-quote-'));
 const hub=new Hub(new Store(':memory:'),{skills:new SkillStore(join(dir,'skills')),runner:(on:any)=>(runner=new Runner(on))} as any);
 try {
  runner.say({type:'hello',runnerId:'fake',host:'test',capabilities:{engines:['codex'],close:true},sessions:[]});
  const task=hub.compose(`@w:${dir} #codex #ask 시작`);
  const sid=hub.store.latestSession(task.id)!.id;
  for(const quoted of ['> 원 요청: #auto 실행','- #auto 설명','<!-- #auto -->']) {
   runner.say({type:'busy',sessionId:sid,busy:false});
   const before=runner.sent.length;
   hub.sendMessage(task.id,`#ask 진행\n${quoted}`);
   assert.equal(hub.store.getSession(sid)!.permission_mode,'auto');
   const modes=runner.sent.slice(before).filter(c=>c.type==='set_mode');
   assert.deepEqual(modes.map(c=>c.permissionMode),['auto']);
   assert.ok(runner.sent.slice(before).some(c=>c.type==='send'&&c.text.replace(/\s+/g,' ').includes(quoted.replace('#auto','').replace(/\s+/g,' '))));
  }
 }finally{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});}
});


test('hub starts with the same last control values shown in compose preview',()=>{
 let runner!: Runner;
 const dir=mkdtempSync(join(tmpdir(),'last-controls-'));
 const hub=new Hub(new Store(':memory:'),{skills:new SkillStore(join(dir,'skills')),runner:(on:any)=>(runner=new Runner(on))} as any);
 try {
  runner.say({type:'hello',runnerId:'fake',host:'test',capabilities:{engines:['codex','claude'],close:true},sessions:[]});
  hub.compose(`@w:${dir} #codex #ask #opus #high #later 설명 #claude #auto #sonnet #low #now\n> #codex #ask #astra #high #later`);
  const start=runner.sent.find(c=>c.type==='start');
  assert.equal(start.engine,'codex');assert.equal(start.permissionMode,'default');assert.equal(start.model,'astra');assert.equal(start.effort,'high');
  assert.match(start.prompt,/^설명\s+>$/);
 }finally{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});}
});


test('large pasted text and explicit ask remain responsive through Hub.sendMessage',()=>{
 let runner!: Runner;
 const dir=mkdtempSync(join(tmpdir(),'tag-perf-'));
 const hub=new Hub(new Store(':memory:'),{skills:new SkillStore(join(dir,'skills')),runner:(on:any)=>(runner=new Runner(on))} as any);
 try {
  runner.say({type:'hello',runnerId:'fake',host:'test',capabilities:{engines:['codex'],close:true},sessions:[]});
  const task=hub.compose(`@w:${dir} #codex #auto 시작`),sid=hub.store.latestSession(task.id)!.id;
  runner.say({type:'busy',sessionId:sid,busy:false});
  const text='<b>#1</b> '.repeat(50000)+' #ask';
  const before=hub.store.lastEvent(task.id)?.id;
  const begin=performance.now();assert.throws(()=>hub.sendMessage(task.id,text),{status:400});const ms=performance.now()-begin;
  assert.equal(hub.store.lastEvent(task.id)?.id,before);
  console.log(`Hub.sendMessage 500KB plus #ask: ${ms.toFixed(1)}ms`);
  assert.ok(ms<2000);assert.equal(hub.store.getSession(sid)!.permission_mode,'auto');
 }finally{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});}
});

test('non-code tags apply at real start while code stays literal and explicit ask changes an auto session',()=>{
 let runner!:Runner;
 const dir=mkdtempSync(join(tmpdir(),'tag-boundaries-'));
 const hub=new Hub(new Store(':memory:'),{skills:new SkillStore(join(dir,'skills')),runner:(on:any)=>(runner=new Runner(on))} as any);
 try {
  runner.say({type:'hello',runnerId:'fake',host:'test',capabilities:{engines:['codex'],close:true},sessions:[]});
  for(const text of ['#ask\n\n- README\n\n  #auto 설명','#ask\n\n| A | B |\n|-|-|\n| x | #auto |',
    '#ask\r```\r#auto\r','#ask\n\\``x #auto 확인`','#ask\n\n---\n    #auto']) {
   hub.compose(`@w:${dir} #new #codex ${text}`);
   assert.equal(runner.sent.filter(c=>c.type==='start').at(-1)?.permissionMode,text.includes('- README')||text.includes('| A |')?'auto':'default',text);
  }
  const task=hub.compose(`@w:${dir} #codex #auto 시작`),sid=hub.store.latestSession(task.id)!.id;
  for(const text of ['이 함수 고쳐 줘\n    #ask 확인 받고 진행','로그에 ` 하나\n\n#ask\n\n다음 ` 확인',
    '[링크](x\n\n#ask 진행\n\n) 끝','a|b\n|---'+' '.repeat(60000)+'x #ask']) {
   runner.say({type:'busy',sessionId:sid,busy:false});
   hub.store.updateSession(sid,{permission_mode:'auto'});
   const before=runner.sent.length;
   hub.sendMessage(task.id,text);
   assert.equal(hub.store.getSession(sid)!.permission_mode,'default');
   assert.ok(runner.sent.slice(before).some(c=>c.type==='set_mode'&&c.permissionMode==='default'));
  }
 }finally{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});}
});
