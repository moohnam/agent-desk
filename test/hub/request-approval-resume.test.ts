import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Store } from '../../hub/src/db.ts';
import { Hub } from '../../hub/src/hub.ts';
import { SkillStore } from '../../hub/src/skills.ts';
import { signRequest, toolFields } from '../../hub/src/request-proof.ts';
import { SharedWorkspace } from '../../hub/src/shared-workspace.ts';
import type { HubToRunner, LiveSession, RunnerToHub } from '../../shared/protocol.ts';

type Start = Extract<HubToRunner, { type: 'start' }>;
const tick = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };

/** An asker whose turn ended with one request already allowed and one still on its card. */
function fixture(t: TestContext, engine: 'claude' | 'codex' | 'agy' = 'claude') {
  const dir = mkdtempSync(join(tmpdir(), 'desk-card-'));
  const store = new Store(':memory:'), skills = new SkillStore(join(dir, 'skills'));
  const sent: HubToRunner[] = [], live = new Set<string>();
  let emit!: (m: RunnerToHub) => void, connected = true;
  const open = () => new Hub(store, { skills, runner: onMessage => {
    emit = onMessage;
    return { get connected() { return connected; }, id: 'fake', engines: new Set(['claude', 'codex', 'agy']), agySteeringSupported: true, has: id => connected && live.has(id),
      handle: command => { sent.push(command); if (command.type === 'start') live.add(command.sessionId); } };
  } });
  let hub = open();
  t.after(() => { hub.dispose(); store.database.close(); rmSync(dir, { recursive: true, force: true }); });
  const say = (m: RunnerToHub) => { if (m.type === 'closed') live.delete(m.sessionId); emit(m); };
  const hello = (sessions: LiveSession[] = []) => say({ type: 'hello', runnerId: 'fake', host: 'test', sessions,
    capabilities: { engines: ['claude', 'codex', 'agy'], close: true, agyMcp: true } });
  hello();
  const begin = (name: string, kind: 'claude' | 'codex' | 'agy') => {
    const task = hub.compose(`@${name}:${dir} #${kind} 시작`), start = sent.filter(c => c.type === 'start').at(-1) as Start;
    store.updateSession(start.sessionId, { engine_session_id: 'engine-' + name });
    say({ type: 'busy', sessionId: start.sessionId, busy: true });
    return { id: task.id, sessionId: start.sessionId, credential: start.requestCredential!, engine: 'engine-' + name };
  };
  const end = (sessionId: string) => say({ type: 'busy', sessionId, busy: false });
  const peer = begin('peer', 'claude'), other = begin('other', 'claude');
  end(peer.sessionId); end(other.sessionId);
  const asker = begin('asker', engine);
  const ask = (to: { id: string }, question: string) => {
    const input = { session_id: asker.engine, to: to.id, question };
    return hub.requests.request({ sessionId: asker.engine, to: to.id, text: question,
      resumeProof: signRequest(asker.credential, toolFields('desk_request', input)) });
  };
  const reply = (who: typeof peer, id: string, answer: string) => {
    const input = { session_id: who.engine, question_id: id, answer };
    hub.requests.replyRequest(id, answer, who.engine, signRequest(who.credential, toolFields('desk_reply', input)));
  };
  const allowed = ask(peer, '먼저 허용한 문의');
  hub.resolveApproval(allowed.approval_id!, true);
  const card = ask(other, '승인을 기다리는 문의');
  assert.equal(card.status, 'approval');
  return { get hub() { return hub; }, store, sent, say, hello, end, peer, other, asker, ask, reply, allowed, card,
    status: () => store.getTask(asker.id)?.status,
    pending: () => store.pendingApprovals().filter(a => a.session_id === asker.sessionId).map(a => a.id),
    inputs: (sessionId = asker.sessionId) => sent.filter(c => c.type === 'send' && c.sessionId === sessionId) as Extract<HubToRunner, { type: 'send' }>[],
    resumes: (id: string) => sent.filter(c => c.type === 'send' && c.requestInputId === id).length,
    delivered: () => store.listEvents(other.id).filter(e => e.kind === 'user' && (e.payload as { request?: { id: string } }).request?.id === card.id).length,
    connect(on: boolean) { connected = on; },
    restart(sessions: LiveSession[]) { hub.dispose(); hub = open(); hello(sessions); } };
}
const engines = ['claude', 'codex', 'agy'] as const;

for (const engine of engines) test(`${engine}: another request's result resumes an asker whose send card still waits`, async t => {
  const f = fixture(t, engine);
  f.reply(f.peer, f.allowed.id, '먼저 온 답');
  await tick();
  assert.equal(f.resumes(f.allowed.id), 0, 'the running turn is not interrupted');
  f.end(f.asker.sessionId);
  await tick();
  assert.equal(f.resumes(f.allowed.id), 1);
  assert.deepEqual(f.pending(), [f.card.approval_id], 'the card stays');
  assert.equal(f.delivered(), 0, 'nothing is sent before the user allows it');
  f.end(f.asker.sessionId);
  assert.equal(f.status(), 'waiting', 'the task waits on its card again');
  f.hub.resolveApproval(f.card.approval_id!, true);
  assert.equal(f.delivered(), 1);
  assert.equal(f.status(), 'done');
  f.reply(f.other, f.card.id, '나중에 온 답');
  await tick();
  assert.equal(f.resumes(f.card.id), 1);
  assert.equal(f.resumes(f.allowed.id), 1);
});

test('messages, the queue, plain later and due reservations reach an asker whose send card still waits', t => {
  const f = fixture(t);
  f.hub.sendMessage(f.asker.id, '턴 도중에 쓴 글');
  f.hub.sendMessage(f.asker.id, '#now 바로 전할 글');
  f.hub.sendMessage(f.asker.id, '#high');
  assert.equal(f.store.getSession(f.asker.sessionId)?.effort, 'high');
  assert.equal(f.inputs().length, 1, 'only #now joins the running turn');
  assert.match(f.inputs()[0].text, /바로 전할 글/);
  f.end(f.asker.sessionId);
  assert.match(f.inputs().at(-1)!.text, /턴 도중에 쓴 글/);
  f.end(f.asker.sessionId);
  f.hub.sendMessage(f.asker.id, '쉬는 동안 쓴 글');
  assert.match(f.inputs().at(-1)!.text, /쉬는 동안 쓴 글/);
  f.hub.sendMessage(f.asker.id, '#later 턴 뒤에 전할 글');
  f.end(f.asker.sessionId);
  assert.match(f.inputs().at(-1)!.text, /턴 뒤에 전할 글/);
  f.end(f.asker.sessionId);
  f.hub.scheduleReply(f.asker.id, '예약한 글', new Date(Date.now() + 60_000).toISOString());
  f.hub.sendQueuedNow(f.asker.id, f.store.scheduledReplies(f.asker.id)[0].id);
  assert.match(f.inputs().at(-1)!.text, /예약한 글/);
  assert.equal(f.inputs().length, 5);
  assert.deepEqual(f.pending(), [f.card.approval_id]);
  assert.equal(f.delivered(), 0);
});

test('a reservation that comes due is sent while the send card still waits', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const f = fixture(t);
  f.end(f.asker.sessionId);
  f.hub.scheduleReply(f.asker.id, '예약한 글', new Date(Date.now() + 2000).toISOString());
  t.mock.timers.tick(2100);
  assert.equal(f.inputs().length, 1);
  assert.match(f.inputs()[0].text, /예약한 글/);
});

test('any other approval still holds the asker, and answering it alone lets the asker go on', async t => {
  for (const toolName of ['Bash', 'AskUserQuestion', 'desk_request']) await t.test(toolName, async t => {
    const f = fixture(t);
    // An engine naming its own approval desk_request does not make it a card the hub sends.
    f.say({ type: 'approval_request', sessionId: f.asker.sessionId, approvalId: 'engine-approval', toolName, input: { command: 'make' } });
    f.reply(f.peer, f.allowed.id, '답');
    f.end(f.asker.sessionId);
    f.hub.sendMessage(f.asker.id, '#now 기다릴 글', false);
    await tick();
    if (toolName === 'AskUserQuestion') {
      assert.equal(f.resumes(f.allowed.id), 0);
      return;
    }
    assert.equal(f.inputs().length, 0);
    assert.throws(() => f.hub.sendQueuedNow(f.asker.id, f.store.queued({ taskId: f.asker.id })[0].id), /승인·질문/);
    assert.throws(() => f.hub.sendMessage(f.asker.id, '#auto #high'), /승인·질문/);
    if (toolName === 'desk_request') return;
    f.hub.resolveApproval(f.card.approval_id!, true);
    assert.equal(f.inputs().length, 0, 'allowing the card does not answer the command');
    f.hub.resolveApproval('engine-approval', true);
    assert.match(f.inputs()[0].text, /기다릴 글/);
  });
  await t.test('the card is left', t => {
    const f = fixture(t);
    f.say({ type: 'approval_request', sessionId: f.asker.sessionId, approvalId: 'engine-approval', toolName: 'Bash', input: {} });
    f.end(f.asker.sessionId);
    f.hub.sendMessage(f.asker.id, '기다릴 글');
    assert.equal(f.inputs().length, 0);
    f.hub.resolveApproval('engine-approval', false);
    assert.equal(f.inputs().length, 1);
    f.end(f.asker.sessionId);
    assert.equal(f.status(), 'waiting');
  });
});

for (const during of [true, false]) for (const allow of [true, false])
  test(`${allow ? 'allowing' : 'denying'} the card ${during ? 'during' : 'after'} a later turn settles it once`, async t => {
    const f = fixture(t);
    f.end(f.asker.sessionId);
    f.hub.sendMessage(f.asker.id, '다음 일을 하세요');
    f.say({ type: 'busy', sessionId: f.asker.sessionId, busy: true });
    assert.equal(f.ask(f.other, '승인을 기다리는 문의').id, f.card.id, 'asking again reuses the waiting request');
    if (!during) f.end(f.asker.sessionId);
    f.hub.resolveApproval(f.card.approval_id!, allow);
    assert.throws(() => f.hub.resolveApproval(f.card.approval_id!, true), /no pending approval/);
    assert.equal(f.delivered(), allow ? 1 : 0);
    if (allow) f.reply(f.other, f.card.id, '답');
    await tick();
    if (during) {
      assert.equal(f.status(), 'running');
      assert.equal(f.resumes(f.card.id), 0, 'the result waits for the turn');
      f.end(f.asker.sessionId);
      await tick();
    }
    assert.equal(f.store.getRequest(f.card.id)?.status, allow ? 'answered' : 'denied');
    assert.equal(f.resumes(f.card.id), 1);
    f.end(f.asker.sessionId);
    await tick();
    assert.equal(f.status(), 'done');
    assert.equal(f.resumes(f.card.id), 1);
  });

test('a restarted hub goes on past the card, keeps it, and sends the request once when it is allowed', async t => {
  const f = fixture(t);
  f.end(f.asker.sessionId);
  f.hub.dispose();
  const idle = [f.peer, f.other, f.asker].map(s => ({ sessionId: s.sessionId, busy: false, approvals: [] }));
  f.restart(idle);
  assert.equal(f.status(), 'waiting');
  f.reply(f.peer, f.allowed.id, '답');
  await tick();
  assert.equal(f.resumes(f.allowed.id), 1);
  f.end(f.asker.sessionId);
  f.restart(idle);
  await tick();
  assert.equal(f.status(), 'waiting');
  assert.deepEqual(f.pending(), [f.card.approval_id]);
  f.hub.resolveApproval(f.card.approval_id!, true);
  assert.equal(f.delivered(), 1);
  f.restart(idle);
  await tick();
  assert.equal(f.delivered(), 1);
});

test('a context reset still waits for the card, so its answer reaches the session that asked', async t => {
  const f = fixture(t);
  f.end(f.asker.sessionId);
  assert.deepEqual(f.hub.resetContext(f.asker.id, '새 문맥'), { queued: true });
  assert.equal(f.store.latestSession(f.asker.id)?.id, f.asker.sessionId);
  f.hub.resolveApproval(f.card.approval_id!, false);
  assert.notEqual(f.store.latestSession(f.asker.id)?.id, f.asker.sessionId);
});

for (const [end, why] of [['interrupt', '중단해서'], ['closeSession', '세션을 닫아서']] as const) test(`${end} on a closed session starts nothing that waited behind its card`, t => {
  const f = fixture(t);
  f.end(f.asker.sessionId);
  f.say({ type: 'closed', sessionId: f.asker.sessionId, reason: 'idle', busy: false });
  assert.deepEqual(f.hub.resetContext(f.asker.id, '새 문맥'), { queued: true });
  f.hub.sendMessage(f.asker.id, '재구성 뒤에 보낼 글');
  f.hub.scheduleReply(f.asker.id, '예약한 글', new Date(Date.now() + 60_000).toISOString());
  const before = f.sent.length;
  f.hub[end](f.asker.id);
  assert.equal(f.store.getRequest(f.card.id)?.status, 'failed');
  assert.deepEqual(f.sent.slice(before), []);
  assert.equal(f.store.latestSession(f.asker.id)?.id, f.asker.sessionId);
  assert.equal(f.store.queued({ sessionId: f.asker.sessionId }).length, 0);
  assert.equal(f.store.scheduledReplies(f.asker.id).length, 0);
  assert.equal(f.status(), 'done');
  const dropped = f.store.listEvents(f.asker.id).filter(e => (e.payload as { state?: string }).state === 'queue_dropped');
  assert.equal(dropped.length, 2);
  for (const e of dropped) assert.ok(JSON.stringify(e.payload).includes(why));
});

for (const [end, did] of [['interrupt', '중단하지'], ['closeSession', '닫지']] as const) test(`${end} out of the runner's reach is refused and cancels nothing`, async t => {
  const f = fixture(t), state = () => f.hub.requests.resumeState(f.allowed.id);
  f.hub.sendMessage(f.asker.id, '턴 뒤에 보낼 글');
  f.hub.scheduleReply(f.asker.id, '예약한 글', new Date(Date.now() + 60_000).toISOString());
  assert.equal(state(), 'waiting');
  const before = f.sent.length;
  f.connect(false);
  assert.throws(() => f.hub[end](f.asker.id), { status: 409, message: `러너 연결이 끊겨 세션을 ${did} 못했습니다. 다시 연결된 뒤 시도해 주세요` });
  assert.equal(f.store.queued({ sessionId: f.asker.sessionId }).length, 1);
  assert.equal(f.store.scheduledReplies(f.asker.id).length, 1);
  assert.equal(state(), 'waiting');
  f.connect(true);
  f.hello([{ sessionId: f.asker.sessionId, busy: true, approvals: [] } as unknown as LiveSession]);
  assert.equal(f.status(), 'running');
  f.hub[end](f.asker.id);
  assert.deepEqual(f.sent.slice(before).filter(c => c.type === 'interrupt' || c.type === 'close').map(c => c.sessionId), [f.asker.sessionId]);
  assert.equal(state(), 'cancelled');
  f.say({ type: 'closed', sessionId: f.peer.sessionId, reason: 'idle', busy: false });
  assert.throws(() => f.hub[end](f.peer.id), { status: 409, message: '열려 있는 세션이 없습니다' });
});

test('a turn that went on past the card stays running over a reconnect and an answered command', t => {
  const f = fixture(t), live = (busy: boolean): LiveSession[] => [{ sessionId: f.asker.sessionId, busy, approvals: [] } as unknown as LiveSession];
  f.end(f.asker.sessionId);
  f.hub.sendMessage(f.asker.id, '다음 일을 하세요');
  f.say({ type: 'busy', sessionId: f.asker.sessionId, busy: true });
  f.hello(live(true));
  assert.equal(f.status(), 'running');
  f.say({ type: 'approval_request', sessionId: f.asker.sessionId, approvalId: 'engine-approval', toolName: 'Bash', input: {} });
  assert.equal(f.status(), 'waiting');
  f.hub.resolveApproval('engine-approval', true);
  assert.equal(f.status(), 'running');
  f.say({ type: 'approval_request', sessionId: f.asker.sessionId, approvalId: 'expiring', toolName: 'Bash', input: {} });
  f.say({ type: 'approval_cancelled', sessionId: f.asker.sessionId, approvalId: 'expiring', reason: 'expired' });
  assert.equal(f.status(), 'running');
  const second = f.ask(f.peer, '둘째 문의');
  assert.equal(f.status(), 'waiting');
  f.hub.resolveApproval(second.approval_id!, true);
  assert.equal(f.status(), 'running');
  f.hello(live(false));
  assert.equal(f.status(), 'waiting');
});

test('an engine approval named desk_request is answered to its engine, and goes with it', t => {
  const f = fixture(t);
  const ask = (approvalId: string) => f.say({ type: 'approval_request', sessionId: f.asker.sessionId, approvalId, toolName: 'desk_request', input: {} });
  ask('named');
  f.hub.resolveApproval('named', true);
  assert.deepEqual(f.sent.filter(c => c.type === 'approval_result').map(c => [c.approvalId, c.allow]), [['named', true]]);
  ask('left');
  f.hello();
  assert.equal(f.store.getApproval('left')?.status, 'lost');
  assert.deepEqual(f.pending(), [f.card.approval_id], "the hub's own card stays");
});

test('an answer the engine is waiting for after a stop is not called left behind', async t => {
  const f = fixture(t);
  f.hub.interrupt(f.asker.id);
  const answer = f.hub.requests.waitRequest(f.allowed.id, 5000);
  f.reply(f.peer, f.allowed.id, '답');
  assert.equal((await answer).answer, '답');
  assert.doesNotMatch(JSON.stringify(f.store.listEvents(f.asker.id)), /자동으로 이어 가지 않았습니다/);
});

for (const cause of ['a stop', "another hub's turn"]) test(`a result that ${cause} keeps from going on says so`, async t => {
  const f = fixture(t);
  f.end(f.asker.sessionId);
  if (cause === 'a stop') {
    f.hub.sendMessage(f.asker.id, '다음 일을 하세요');
    f.say({ type: 'busy', sessionId: f.asker.sessionId, busy: true });
    await f.hub.interrupt(f.asker.id);
  } else f.store.origins.with({ peerId: new SharedWorkspace(f.hub).grant('B').id, ownerId: 'B', ownerName: 'B', fingerprint: 'test' }, () => f.hub.sendMessage(f.asker.id, '다른 허브의 글'));
  f.end(f.asker.sessionId);
  f.reply(f.peer, f.allowed.id, '답');
  await tick();
  assert.equal(f.resumes(f.allowed.id), 0);
  assert.equal(f.store.listEvents(f.asker.id).filter(e => /자동으로 이어 가지 않았습니다/.test(JSON.stringify(e.payload))).length, 1);
});

test('a card allowed after another hub used the session keeps its author, and that hub leaving spares the session', t => {
  const f = fixture(t);
  const workspace = new SharedWorkspace(f.hub), peer = workspace.grant('B');
  f.end(f.asker.sessionId);
  const from = <T>(work: () => T) => f.store.origins.with({ peerId: peer.id, ownerId: peer.id, ownerName: 'B', fingerprint: 'test' }, work);
  from(() => f.hub.sendMessage(f.asker.id, '다른 허브의 글'));
  assert.match(f.inputs().at(-1)!.text, /다른 허브의 글/);
  f.end(f.asker.sessionId);
  workspace.revoke(peer.id);
  assert.equal(f.sent.some(c => c.type === 'close'), false);
  assert.deepEqual(f.pending(), [f.card.approval_id]);
  f.hub.resolveApproval(f.card.approval_id!, true);
  assert.equal(f.store.origins.queued(f.card.id), undefined);
  assert.equal(f.delivered(), 1);
});
