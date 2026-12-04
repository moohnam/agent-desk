import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Store, now } from '../../hub/src/db.ts';
import { Hub } from '../../hub/src/hub.ts';
import { SkillStore } from '../../hub/src/skills.ts';
import { statusLabel } from '../../web/src/format.ts';
import { signRequest, toolFields } from '../../hub/src/request-proof.ts';

class Runner { connected = true; id = 'fake'; engines = new Set(['codex']); sent: any[] = []; live = new Set<string>(); on: any;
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
