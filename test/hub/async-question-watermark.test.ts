import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { HubToRunner, RunnerToHub } from '../../shared/protocol.ts';
import { Store, now } from '../../hub/src/db.ts';
import { Hub } from '../../hub/src/hub.ts';
import { SkillStore } from '../../hub/src/skills.ts';
import type { RunnerPort } from '../../hub/src/runner/client.ts';

class Runner implements RunnerPort {
  connected = true; id = 'fake'; engines = new Set(['codex']); sent: HubToRunner[] = []; live = new Set<string>();
  on: (m: RunnerToHub) => void;
  constructor(on: (m: RunnerToHub) => void) { this.on = on; }
  has(id: string) { return this.live.has(id); }
  handle(cmd: HubToRunner) { if (cmd.type === 'start') this.live.add(cmd.sessionId); this.sent.push(cmd); }
  say(m: RunnerToHub) { this.on(m); }
}

function fixture() {
  let runner!: Runner;
  const dir = mkdtempSync(join(tmpdir(), 'adv-r11-'));
  const hub = new Hub(new Store(':memory:'), { skills: new SkillStore(join(dir, 'sk')), runner: on => (runner = new Runner(on)) });
  runner.say({ type: 'hello', runnerId: 'fake', host: 't', capabilities: { engines: ['codex'], close: true }, sessions: [] } as RunnerToHub);
  const view = hub.compose(`@w:${dir} #codex 시작`);
  const sessionId = runner.sent.find(c => c.type === 'start')!.sessionId;
  runner.say({ type: 'busy', sessionId, busy: true });
  const ask = (text: string) => runner.say({ type: 'event', sessionId, event: { kind: 'assistant', text, questions: [{ title: text, options: ['예', '아니오'] }] } } as RunnerToHub);
  const view_ = () => hub.taskView(hub.store.getTask(view.id)!);
  const close = () => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true, force: true }); };
  return { hub, runner, taskId: view.id, sessionId, ask, view: view_, close, dir };
}

test('queued ordinary reply (watermark before Q2) preserves later Q2 when it is sent', () => {
  const f = fixture();
  try {
    f.ask('Q1');
    const q1 = f.view().pending_asks![0].event_id;
    f.hub.sendMessage(f.taskId, 'Q1에 대한 답입니다');            // busy -> queued with watermark
    const queued = f.view().queued![0] as any;
    f.ask('Q2');                                                   // same turn, after the reply was queued
    const during = f.view();
    const q2 = during.pending_asks![0].event_id;
    assert.deepEqual(during.pending_asks!.map(a => a.event_id), [q2], 'precondition: Q2 is open and not reserved by the queued reply');
    f.runner.say({ type: 'busy', sessionId: f.sessionId, busy: false }); // turn ends -> drain sends the reply
    const after = f.view();
    const sent = f.hub.store.lastEventOf(f.taskId, 'user')!;
    assert.deepEqual(after.pending_asks!.map(a => a.event_id), [q2], 'Q2 was asked after the reply was written and was never reserved; it must stay open');
    assert.equal((sent.payload as any).async_question_watermark, queued.async_question_watermark);
    const saved = join(f.dir, 'settled.db');
    f.hub.store.database.prepare('VACUUM INTO ?').run(saved);
    const reopened = new Store(saved);
    try { assert.deepEqual(reopened.openAsyncQuestions(f.taskId).map(q => q.event_id), [q2]); }
    finally { reopened.database.close(); }
  } finally { f.close(); }
});

test('another agent request delivered to the task preserves the user\'s open question', () => {
  const f = fixture();
  try {
    f.ask('Q1');
    f.runner.say({ type: 'busy', sessionId: f.sessionId, busy: false });
    const q1 = f.view().pending_asks![0].event_id;
    // A second task in the same project asks this task something (approval already granted).
    const asker = f.hub.compose(`@w:${f.dir} #codex 다른 작업`);
    const askerSession = f.hub.store.latestSession(asker.id)!;
    const r = { id: randomUUID(), from_task_id: asker.id, from_session_id: askerSession.id, to_task_id: f.taskId, to_session_id: f.sessionId,
      text: '진행 상황은?', status: 'approval', answer: null, approval_id: null, queued_id: null, prompt_event_id: null, created_at: now(), answered_at: null } as any;
    f.hub.store.createRequest(r);
    f.hub.requests.deliverRequest(r);
    const ev = f.hub.store.lastEventOf(f.taskId, 'user')!;
    const after = f.view();
    assert.deepEqual(after.pending_asks!.map(a => a.event_id), [q1], 'an agent request is not the user\'s answer; Q1 must stay open');
  } finally { f.close(); }
});

test('legacy malformed user payload does not prevent Store startup or turn lookup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'question-migration-'));
  const path = join(dir, 'desk.db');
  let store = new Store(path);
  try {
    store.database.exec('DROP INDEX event_turn_input');
    store.database.prepare("INSERT INTO event(session_id,task_id,ts,kind,payload_json) VALUES('s','t','now','user',?)").run('not json');
    store.database.close();
    store = new Store(path);
    assert.equal(store.lastTurnInputId('t', 's'), null);
    assert.deepEqual(store.openAsyncQuestions('t', 's'), []);
    const valid = store.database.prepare("INSERT INTO event(session_id,task_id,ts,kind,payload_json) VALUES('s','t','now','user','{}')").run();
    assert.equal(store.lastTurnInputId('t', 's'), Number(valid.lastInsertRowid));
  } finally { store.database.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('existing unguarded turn index is migrated on reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'question-old-index-'));
  const path = join(dir, 'desk.db');
  let store = new Store(path);
  try {
    store.database.exec("DROP INDEX event_turn_input; CREATE INDEX event_turn_input ON event(task_id,session_id,id DESC) WHERE kind='user' AND COALESCE(json_extract(payload_json,'$.continues_turn'),0)!=1");
    store.database.close();
    store = new Store(path);
    assert.match(String(store.database.prepare("SELECT sql FROM sqlite_master WHERE name='event_turn_input'").get()!.sql), /json_valid/);
    store.database.prepare("INSERT INTO event(session_id,task_id,ts,kind,payload_json) VALUES('s','t','now','user','broken')").run();
    assert.equal(store.lastTurnInputId('t', 's'), null);
  } finally { store.database.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a reply queued before any question cannot settle a later question', () => {
  const f = fixture();
  try {
    f.hub.sendMessage(f.taskId, '추가 지시');
    f.ask('새 질문');
    const id = f.view().pending_asks![0].event_id;
    f.runner.say({ type: 'busy', sessionId: f.sessionId, busy: false });
    assert.deepEqual(f.view().pending_asks!.map(a => a.event_id), [id]);
  } finally { f.close(); }
});
