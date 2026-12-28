import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HubToRunner, LiveSession, RunnerToHub } from '../../shared/protocol.ts';
import { Store, feedEvent } from '../../hub/src/db.ts';
import { CHANNEL_CONTEXT_MAX_ENTRIES, type HubMessage } from '../../shared/api.ts';
import { Hub } from '../../hub/src/hub.ts';
import { workspaceApi } from '../../hub/src/workspace-api.ts';
import type { RunnerPort } from '../../hub/src/runner/client.ts';
import { SkillStore } from '../../hub/src/skills.ts';
import { parseScheduledReply, scheduleTime, scheduledReplyDraft, SCHEDULE_SESSION_CHANGED } from '../../shared/scheduled-reply.ts';
import { HttpError } from '../../hub/src/errors.ts';
import { WorkspaceLinks } from '../../hub/src/workspace-links.ts';
import { SharedWorkspace } from '../../hub/src/shared-workspace.ts';

/** A runner that records the hub's commands; the test plays the runner's side with `say`. */
class FakeRunner implements RunnerPort {
  connected = false;
  id: string | null = null;
  engines = new Set(['claude', 'codex', 'agy']);
  sent: HubToRunner[] = [];
  sendError?: Error;
  agySteeringSupported = true;
  agyForkSupported = true;
  private live = new Set<string>();
  private onMessage: (m: RunnerToHub) => void;
  private onConnection: (c: boolean) => void;
  constructor(onMessage: (m: RunnerToHub) => void, onConnection: (c: boolean) => void) {
    this.onMessage = onMessage;
    this.onConnection = onConnection;
  }
  has(sessionId: string) { return this.connected && this.live.has(sessionId); }
  handle(cmd: HubToRunner) {
    if (!this.connected) throw new Error('runner not connected');
    if (cmd.type === 'send' && this.sendError) throw this.sendError;
    if (cmd.type === 'start') this.live.add(cmd.sessionId);
    this.sent.push(cmd);
  }
  disconnect() { this.connected = false; this.onConnection(false); }
  hello(sessions: LiveSession[] = [],outputStream?: string, idleClosed?: string[]) {
    this.connected = true;
    this.id = 'fake';
    this.live = new Set(sessions.map((s) => s.sessionId));
    this.onMessage({ type: 'hello', runnerId: 'fake', host: 'test', outputStream, capabilities: { engines: [...this.engines], close: true, agyMcp: true }, sessions, idleClosed });
    this.onConnection(true);
  }
  say(m: RunnerToHub) {
    if (m.type === 'closed') this.live.delete(m.sessionId);
    this.onMessage(m);
  }
  last<T extends HubToRunner['type']>(type: T) { return this.sent.filter((c) => c.type === type).at(-1) as Extract<HubToRunner, { type: T }> | undefined; }
}

function setup({ connect = true, graceMs = 60_000 } = {}) {
  let runner!: FakeRunner;
  const hub = new Hub(new Store(':memory:'), {
    skills: new SkillStore(mkdtempSync(join(tmpdir(), 'desk-skills-'))),
    runner: (onMessage, onConnection) => (runner = new FakeRunner(onMessage, onConnection)),
    graceMs,
  });
  if (connect) runner.hello();
  const dir = mkdtempSync(join(tmpdir(), 'desk-proj-'));
  return { hub, runner, dir };
}

const status = (hub: Hub, taskId: string) => hub.store.getTask(taskId)?.status;
const kinds = (hub: Hub, taskId: string) => hub.store.listEvents(taskId).map((e) => e.kind === 'status' ? `status:${(e.payload as { state: string }).state}` : e.kind);

/** Starts a task and has the runner report its turn running. */
function started(t = setup(), text = '고쳐 줘') {
  const view = t.hub.compose(`@web:${t.dir} ${text}`);
  const start = t.runner.last('start')!;
  t.runner.say({ type: 'busy', sessionId: start.sessionId, busy: true });
  return { ...t, taskId: view.id, sessionId: start.sessionId };
}

test('new-work compose creates a task instead of continuing the project latest task', t => {
  const { hub, runner, dir, taskId } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  const before = hub.store.listEvents(taskId);
  const result = workspaceApi(hub, 'POST', new URL('/compose/new', 'http://workspace'), {
    text: '@web 새로 검토해 주세요',
  }).body;
  assert.notEqual(result.id, taskId);
  assert.equal(result.project_id, hub.store.getTask(taskId)!.project_id);
  assert.equal(result.seq, 2);
  assert.deepEqual(hub.store.listEvents(taskId), before);
  assert.equal(runner.last('start')!.sessionId, hub.store.latestSession(result.id)!.id);
  assert.equal(runner.last('start')!.prompt, '새로 검토해 주세요');
  const addressed = workspaceApi(hub, 'POST', new URL('/compose/new', 'http://workspace'), {
    text: '@web#1 기존 작업에 전송',
  }).body;
  assert.equal(addressed.id, taskId);
  const latest = hub.store.latestTaskOfProject(result.project_id)!.id;
  assert.equal(hub.compose('@web 기존 API 이어가기').id, latest);
});

test('scheduled reply syntax resolves on the authoring device and validates the calendar', () => {
  const clock = new Date(2026, 10, 18, 16, 40).getTime();
  const at = new Date(2026, 10, 18, 16, 43).toISOString();
  assert.deepEqual(parseScheduledReply('#later {2026-11-18 16:43} continue', clock), { text: 'continue', at });
  assert.equal(scheduledReplyDraft(at, 'continue'), '#later {2026-11-18 16:43} continue');
  assert.deepEqual(parseScheduledReply('#later {+2m}\ncontinue', clock), {
    text: 'continue', at: new Date(clock + 120_000).toISOString(), relativeMinutes: 2,
  });
  assert.equal(parseScheduledReply('#later continue', clock), undefined);
  const nested = '#later {+2m} ' + '> '.repeat(40) + 'text #later {+2m}';
  assert.ok('error' in (parseScheduledReply(nested, clock) ?? {}));
  assert.deepEqual(parseScheduledReply('시작\n\n#later {+5m}\n    #later {+2m}\n\n끝', clock), {
    text: '시작\n\n\n    #later {+2m}\n\n끝', at: new Date(clock + 300_000).toISOString(), relativeMinutes: 5,
  });
  for (const text of ['#later {+5m} 진행 상황', '진행 #later {+5m} 상황', '진행 상황 #later {+5m}']) {
    assert.deepEqual(parseScheduledReply(text, clock), { text: '진행 상황', at: new Date(clock + 300_000).toISOString(), relativeMinutes: 5 });
  }
  for (const text of ['예시: `#later {+2m}`', '```\n#later {+2m}\n```', '    #later {+2m}']) {
    assert.equal(parseScheduledReply(text, clock), undefined);
  }
  for (const text of ['#later {2026-02-30 16:43} continue', '#later {2026-11-18 16:40} continue', '#later {+0m} continue',
    '#later {+2m}', '#later {+2m continue', '앞 #later {+2m} 뒤 #later {+5m}',
    '앞 #later {+5} 뒤', '앞 #later{+5m}', '#later\n{+2m} continue']) {
    assert.ok('error' in (parseScheduledReply(text, clock) ?? {}), text);
  }
});

test('scheduled replies join the end of the normal queue once due and dispatch once', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-18T07:40:00Z') });
  const { hub, runner, dir, taskId, sessionId } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  const scheduledAt = new Date(Date.now() + 2000).toISOString();
  const res = workspaceApi(hub, 'POST', new URL(`/tasks/${taskId}/scheduled-replies`, 'http://workspace'), {
    text: 'continue', scheduled_at: scheduledAt,
  });
  assert.equal(res.status, 202);
  assert.deepEqual(hub.taskView(hub.store.getTask(taskId)!).queued.map(q => [q.text, q.scheduled_at]), [['continue', scheduledAt]]);
  hub.sendMessage(taskId, '#later first');
  t.mock.timers.tick(1999);
  assert.deepEqual(hub.store.queued().map(q => q.body), ['first']);
  assert.equal(runner.last('send'), undefined);
  t.mock.timers.tick(1);
  assert.deepEqual(hub.store.queued().map(q => q.body), ['first', 'continue']);
  runner.say({ type: 'busy', sessionId, busy: false });
  assert.equal(runner.last('send')?.text, 'first');
  runner.say({ type: 'busy', sessionId, busy: false });
  assert.equal(runner.last('send')?.text, 'continue');
  runner.say({ type: 'busy', sessionId, busy: false });
  t.mock.timers.tick(5000);
  assert.equal(runner.sent.filter(c => c.type === 'send' && c.text === 'continue').length, 1);
});

test('scheduled replies support cancel and send now without changing plain later', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-18T07:40:00Z') });
  const { hub, runner, dir, taskId, sessionId } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  const at = new Date(Date.now() + 1000).toISOString();
  const code = '    #later {+2m}\n\n다시 확인';
  for (const draft of [code + ' #later {+5m}', '#later {+5m}\n' + code]) {
    const parsed = parseScheduledReply(draft);
    assert.ok(parsed && 'at' in parsed);
    assert.equal(parsed.text, code);
    const receipt = hub.scheduleReply(taskId, parsed.text, parsed.at);
    assert.equal(hub.taskView(hub.store.getTask(taskId)!).queued.find(q => q.id === receipt.queued_id)?.text, code);
    hub.cancelQueued(taskId, receipt.queued_id);
  }
  const cancelled = hub.scheduleReply(taskId, 'cancelled', at);
  const immediate = hub.scheduleReply(taskId, 'immediate', at);
  assert.throws(() => hub.scheduleReply(taskId, '#now invalid', at), /예약할 메시지/);
  assert.throws(() => hub.scheduleReply(taskId, 'invalid', new Date(Date.now()).toISOString()), /지났습니다/);
  assert.throws(() => hub.scheduleReply(taskId, 'invalid', '+010000-01-01T00:00:00.000Z'), /형식/);
  assert.throws(() => hub.scheduleReply(taskId, 'invalid', at, undefined, 'replaced'), { status: 409, message: SCHEDULE_SESSION_CHANGED });
  for (const text of ['#later {+2m} continue', '진행 #later {+5m} 상황', '진행 상황 #later {+5}']) {
    assert.throws(() => hub.sendMessage(taskId, text), /스레드 입력창에서 전송을 예약/);
  }
  hub.cancelQueued(taskId, cancelled.queued_id);
  hub.sendQueuedNow(taskId, immediate.queued_id);
  assert.equal(runner.last('send')?.text, 'immediate');
  assert.equal(runner.last('send')?.steer, true);
  hub.scheduleReply(taskId, 'stop this too', at);
  hub.interrupt(taskId);
  t.mock.timers.tick(1000);
  runner.say({ type: 'busy', sessionId, busy: false });
  assert.deepEqual(hub.taskView(hub.store.getTask(taskId)!).queued, []);
  hub.sendMessage(taskId, '#later plain');
  assert.equal(runner.last('send')?.text, 'plain');
});

test('a scheduled reply retries a definite pre-dispatch rejection and survives a preceding turn closing', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-11-18T07:40:00Z') });
  const { hub, runner, dir, taskId, sessionId } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  runner.say({ type: 'engine_session', sessionId, engineSessionId: 'existing-engine-session' });
  const at = new Date(Date.now() + 1000).toISOString();
  hub.scheduleReply(taskId, 'retry me', at);
  hub.scheduleReply(taskId, 'resume me', at);
  t.mock.timers.tick(1000);
  runner.sendError = new HttpError(409, 'pre-dispatch rejection');
  runner.say({ type: 'busy', sessionId, busy: false });
  assert.deepEqual(hub.store.queued().map(q => q.body), ['retry me', 'resume me']);
  runner.sendError = undefined;
  t.mock.timers.tick(5000);
  assert.equal(runner.last('send')?.text, 'retry me');
  runner.say({ type: 'closed', sessionId, error: 'another turn closed' });
  assert.deepEqual(hub.store.queued().map(q => q.body), ['resume me']);
  t.mock.timers.tick(5000);
  assert.equal(runner.last('start')?.prompt, 'resume me');
  assert.equal(runner.last('start')?.resume, 'existing-engine-session');
});

test('compose starts a task in a new project and sends the runner a start', () => {
  const { hub, runner, dir } = setup();
  const view = hub.compose(`@web:${dir} #codex #astra 테스트 고쳐 줘`);
  assert.equal(view.status, 'running');
  assert.equal(hub.store.listProjects()[0].root_path, dir);
  const start = runner.last('start')!;
  assert.deepEqual([start.engine, start.model, start.prompt, start.cwd], ['codex', 'astra', '테스트 고쳐 줘', dir]);
  assert.equal(view.permission_mode, 'auto');
  assert.equal(start.permissionMode, 'auto');
});

test('an explicit ask task keeps its permission mode when continued without a tag', () => {
  const { hub, runner, dir } = setup();
  const ask = hub.compose(`@web:${dir} #ask 먼저 확인해 줘`);
  assert.equal(runner.last('start')?.permissionMode, 'default');
  assert.equal(hub.compose('@web 기존 작업을 이어 줘').permission_mode, 'default');
  const fresh = hub.compose('@web #new 새 작업을 시작해 줘');
  assert.notEqual(fresh.id, ask.id);
  assert.equal(runner.last('start')?.permissionMode, 'auto');
});

test('project renaming preserves task identity and paths, updates mentions, and publishes all task names', () => {
  const { hub, runner, dir } = setup();
  const task = hub.compose(`@before:${dir} #codex 시작`);
  const note = hub.compose('@before #note 기록');
  const project = hub.store.getProject(task.project_id)!;
  hub.createProject('taken', dir);
  const messages: HubMessage[] = [];
  hub.bus.on('message', message => messages.push(message));
  for (const name of [undefined, 1, '', '  ', 'a b', '@name', 'a#2', 'a:b', 'a\nb', 'a\x00b']) {
    assert.throws(() => workspaceApi(hub, 'PATCH', new URL(`/projects/${project.id}`, 'http://workspace'), { name }), { status: 400 });
  }
  assert.throws(() => hub.renameProject(project.id, 'TAKEN'), { status: 409 });
  assert.throws(() => hub.renameProject('missing', 'after'), { status: 404 });
  assert.equal(messages.length, 0);
  const result = workspaceApi(hub, 'PATCH', new URL(`/projects/${project.id}`, 'http://workspace'), { name: '  After  ' });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ...project, name: 'After' });
  assert.equal(hub.store.findProjectByName('before'), undefined);
  assert.equal(hub.store.findProjectByName('after')?.id, project.id);
  assert.deepEqual(messages.filter(m => m.type === 'project'), [{ type: 'project', project: result.body }]);
  const changedTasks = messages.filter(m => m.type === 'task');
  assert.deepEqual(new Set(changedTasks.map(m => m.task.id)), new Set([task.id, note.id]));
  assert.ok(changedTasks.every(m => m.task.project_name === 'After'));
  assert.equal(hub.store.getTask(task.id)?.seq, task.seq);
  assert.equal(hub.store.getSession(runner.last('start')!.sessionId)?.cwd, project.root_path);
  assert.equal(hub.compose(`@after#${task.seq} 계속`).id, task.id);
  assert.throws(() => hub.compose('@before 계속'), { status: 404 });
  assert.equal(hub.renameProject(project.id, 'AFTER').name, 'AFTER', 'case-only changes belong to the same project');
});

test('task title updates trim, publish, reject empty or missing tasks, and keep long explicit titles', () => {
  const { hub, dir } = setup();
  const task = hub.compose(`@title:${dir} #codex 시작`);
  const published: string[] = [];
  hub.bus.on('message', (message) => { if (message.type === 'task') published.push(message.task.title); });
  const changed = workspaceApi(hub, 'PATCH', new URL(`/tasks/${task.id}`, 'http://workspace'), { title: '  바꾼 제목  ' });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.title, '바꾼 제목');
  assert.equal(changed.body.title_revision, 1);
  assert.equal(hub.store.getTask(task.id)?.title, '바꾼 제목');
  assert.deepEqual(published, ['바꾼 제목']);
  const same = workspaceApi(hub, 'PATCH', new URL(`/tasks/${task.id}`, 'http://workspace'), { title: '바꾼 제목' });
  assert.equal(same.body.title, '바꾼 제목');
  assert.equal(same.body.title_revision, 2, 'saving the same title still advances its version');
  assert.deepEqual(published, ['바꾼 제목', '바꾼 제목']);
  assert.throws(() => hub.renameTask(task.id, '  '), { status: 400 });
  assert.throws(() => hub.renameTask('missing', '제목'), { status: 404 });
  assert.equal(hub.store.getTask(task.id)?.title, '바꾼 제목');
  const long = '긴'.repeat(150);
  assert.equal(hub.renameTask(task.id, long).title, long);
});

test('moving a busy task preserves its whole execution context and drains the existing queue', t => {
  const { hub, runner, dir, taskId, sessionId } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  const target = hub.createProject('destination', dir);
  const occupied = hub.createTask(target.id, 'already here', 'other work');
  runner.say({ type: 'engine_session', sessionId, engineSessionId: 'original-context' });
  runner.say({ type: 'approval_request', sessionId, approvalId: 'move-approval', toolName: 'Bash', input: { command: 'pwd' } });
  hub.sendMessage(taskId, '#later queued before move');
  hub.scheduleReply(taskId, 'scheduled before move', new Date(Date.now() + 60_000).toISOString());
  hub.store.setCheckpoint(taskId, 'keep checkpoint');
  const before = hub.store.getTask(taskId)!;
  const tables = ['session', 'event', 'approval', 'question', 'queued', 'scheduled_reply', 'request', 'subagent', 'subagent_event'];
  const snapshot = () => tables.map(table => hub.store.database.prepare(`SELECT * FROM ${table}`).all());
  const retained = snapshot(), commandCount = runner.sent.length;
  const published: HubMessage[] = [];
  hub.bus.on('message', message => published.push(message));
  const result = workspaceApi(hub, 'POST', new URL(`/tasks/${taskId}/move`, 'http://workspace'), { project_id: target.id });
  assert.equal(result.status, 200);
  assert.equal(result.body.id, taskId);
  assert.equal(result.body.project_id, target.id);
  assert.equal(result.body.seq, occupied.seq + 1);
  assert.equal(result.body.cwd, dir);
  assert.equal(result.body.checkpoint_md, 'keep checkpoint');
  assert.equal(result.body.status, before.status);
  assert.deepEqual(snapshot(), retained);
  assert.equal(runner.sent.length, commandCount, 'classification never restarts or interrupts the engine');
  assert.deepEqual(published.map(m => m.type), ['task']);
  assert.equal(hub.store.countFeed({ projectIds: [before.project_id] }).posts, 0);
  assert.ok(hub.store.countFeed({ projectIds: [target.id] }).posts > 0);
  hub.resolveApproval('move-approval', true);
  runner.say({ type: 'busy', sessionId, busy: false });
  assert.equal(runner.last('send')?.text, 'queued before move');
  assert.throws(() => hub.compose(`@web#${before.seq} obsolete address`), /작업이 없습니다/);
  assert.equal(hub.createTask(before.project_id, '', 'new source task').seq, before.seq + 1);
  assert.equal(hub.compose(`@destination#${result.body.seq} #later new address`).id, taskId);
});

test('moving a closed session resumes its engine ID and original working directory', t => {
  const { hub, runner, dir, taskId, sessionId } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  const destination = join(dir, 'destination'); mkdirSync(destination);
  const target = hub.createProject('destination', destination);
  runner.say({ type: 'engine_session', sessionId, engineSessionId: 'retained-engine' });
  runner.say({ type: 'closed', sessionId });
  const session = hub.store.latestSession(taskId)!;
  const moved = hub.moveTask(taskId, target.id);
  assert.deepEqual(hub.store.latestSession(taskId), session);
  assert.equal(moved.cwd, dir);
  hub.sendMessage(taskId, 'resume');
  const resumed = runner.last('start')!;
  assert.equal(resumed.sessionId, sessionId);
  assert.equal(resumed.resume, 'retained-engine');
  assert.equal(resumed.cwd, dir);
  assert.equal(resumed.permissionMode, session.permission_mode);
});

test('move validates targets and machine boundaries without changing the task', t => {
  const { hub, runner, dir, taskId } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  hub.remotes.register('worker');
  const remote = hub.createProject('remote', 'worker:/work');
  const original = hub.store.getTask(taskId)!;
  const commands = runner.sent.length;
  assert.throws(() => hub.moveTask(taskId, remote.id), { status: 409 });
  assert.throws(() => hub.moveTask(taskId, null), { status: 400 });
  assert.throws(() => hub.moveTask(taskId, 'missing'), { status: 404 });
  assert.throws(() => hub.moveTask('missing', original.project_id), { status: 404 });
  assert.deepEqual(hub.store.getTask(taskId), original);
  assert.equal(runner.sent.length, commands);
  assert.equal(hub.moveTask(taskId, original.project_id).seq, original.seq, 'same-project retry is a no-op');
});

test('notes use an existing project, accept literal posts without a runner, and publish edits and deletes', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-01') });
  const { hub, runner, dir } = setup({ connect: false });
  const project = hub.createProject('web', dir);
  const api = (method: string, path: string, body?: Record<string, unknown>) =>
    workspaceApi(hub, method, new URL(path, 'http://workspace'), body);
  assert.throws(() => hub.compose('#note 제목'), { status: 400 });
  assert.throws(() => hub.compose('@missing #note 제목'), { status: 404 });
  assert.throws(() => hub.compose(`@web:${dir} #note 제목`), { status: 400 });
  assert.throws(() => hub.compose('@web #note'), { status: 400 });
  const note = api('POST', '/compose', { text: '@web #note 진행 #auto #slack' }).body;
  assert.equal(note.kind, 'note');
  assert.equal(note.title, '진행 #auto #slack');
  assert.equal(note.project_id, project.id);
  assert.equal(note.engine, null);
  assert.equal(note.source, null);
  assert.equal(hub.cwdOf(note.id), undefined);
  assert.deepEqual(hub.store.listSessions(note.id), []);
  const messages: HubMessage[] = [];
  hub.bus.on('message', message => messages.push(message));
  const route = `/tasks/${note.id}`;
  const literal = '    들여쓰기\n#codex #new #slack @다른';
  assert.equal(api('POST', `${route}/messages`, { text: literal }).status, 202);
  assert.equal(hub.compose(`@web#${note.seq} #note #fork 원문`, {}, true).id, note.id);
  const [first, second] = hub.store.listEvents(note.id);
  assert.deepEqual(first.payload, { text: literal, revision: 0 });
  assert.deepEqual(second.payload, { text: '#note #fork 원문', revision: 0 });
  assert.equal(api('GET', `/feed/count?task=${note.id}`).body.posts, 2);
  const row = `${route}/notes/${first.id}`;
  t.mock.timers.setTime(Date.parse('2026-01-02'));
  const edited = api('PATCH', row, { text: '#now 수정' }).body;
  assert.deepEqual(edited, { ...first, edited_at: '2026-01-02T00:00:00.000Z', payload: { text: '#now 수정', revision: 1 } });
  assert.equal(hub.taskView(hub.store.getTask(note.id)!).last_event?.id, first.id);
  assert.deepEqual(api('GET', `/feed?task=${note.id}&limit=1`).body.map((e: { id: number }) => e.id), [second.id]);
  assert.deepEqual(api('GET', `/feed?task=${note.id}&limit=1&before_ts=9999-12-31T23:59:59Z&edited_order=1`).body.map((e: { id: number }) => e.id), [edited.id]);
  assert.deepEqual(api('GET', `/feed?task=${note.id}&before_ts=${edited.edited_at}&cursor_id=${edited.id}&edited_order=1`).body.map((e: { id: number }) => e.id), [second.id]);
  assert.deepEqual(messages.find(m => m.type === 'event_updated'), { type: 'event_updated', event: edited });
  assert.throws(() => api('PATCH', row, { text: '   ' }), { status: 400 });
  assert.throws(() => api('DELETE', `${route}/notes/0`), { status: 400 });
  assert.throws(() => api('POST', `${row}/cut`, {}), { status: 400 });
  assert.throws(() => api('POST', `${row}/cut`, { revision: 0 }), { status: 409 });
  assert.deepEqual(hub.store.listEvents(note.id), [edited, second]);
  assert.equal(api('POST', `${row}/cut`, { revision: 1 }).status, 200);
  assert.equal(api('POST', `${row}/cut`, { revision: 1 }).status, 200);
  assert.deepEqual(messages.find(m => m.type === 'event_removed'), { type: 'event_removed', task_id: note.id, event_id: first.id });
  assert.deepEqual(hub.store.listEvents(note.id), [second]);
  assert.equal(api('GET', '/feed/count').body.posts, 1);
  assert.throws(() => api('PATCH', row, { text: '이미 삭제됨' }), { status: 404 });
  assert.equal(runner.sent.length, 0);

  runner.hello();
  const task = hub.compose('@web 에이전트 첫 작업');
  assert.notEqual(task.id, note.id);
  assert.equal(task.seq, note.seq + 1);
  hub.compose('#note @web 최신 메모');
  assert.equal(hub.compose('@web 에이전트 계속').id, task.id);
  assert.throws(() => api('POST', `/tasks/${task.id}/messages`, { text: '#new 실행', note_only: true }), { status: 409 });
  const agentPost = hub.store.listEvents(task.id)[0];
  assert.throws(() => api('PATCH', `/tasks/${task.id}/notes/${agentPost.id}`, { text: '변경 금지' }), { status: 404 });
});

test('moving an old note into the newest thread page keeps the older history cursor intact', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-01') });
  const { hub, dir } = setup({ connect: false });
  hub.createProject('notes', dir);
  const note = hub.compose('@notes #note 긴 메모');
  for (let i = 0; i < 502; i++) hub.sendMessage(note.id, `메모 ${i}`);
  const events = hub.store.listEvents(note.id, 502);
  t.mock.timers.setTime(Date.parse('2026-01-02'));
  hub.updateNote(note.id, events[0].id, '맨 앞 글 수정');
  const read = (query = '') => workspaceApi(hub, 'GET', new URL(`/tasks/${note.id}/events${query}`, 'http://workspace')).body;
  const newest = read();
  assert.equal(newest.events[0].id, events[2].id);
  assert.deepEqual(newest.moved.map((e: { id: number }) => e.id), [events[0].id]);
  assert.equal(newest.more, true);
  assert.deepEqual(read(`?before=${newest.events[0].id}`).events.map((e: { id: number }) => e.id), events.slice(0, 2).map(e => e.id));
});

test('attached notes are immutable across edits and preserve literal tags when queued to an agent', () => {
  const { hub, runner, taskId } = started();
  const live: HubMessage[] = [];
  hub.bus.on('message', message => live.push(message));
  const note = hub.compose('@web #note 결정');
  hub.sendMessage(note.id, '  #auto #fork #slack @다른');
  const post = hub.store.listEvents(note.id)[0];
  const note_context = [{ title: note.title, text: (post.payload as { text: string }).text }];
  const sent = workspaceApi(hub, 'POST', new URL(`/tasks/${taskId}/messages`, 'http://workspace'), { text: '검토', note_context });
  assert.ok(sent.body.queued_id);
  const queue = hub.store.queued({ taskId })[0];
  assert.deepEqual(queue.note_context, note_context);
  assert.equal(hub.state().tasks.find(t => t.id === taskId)?.queued[0].note_context_count, 1);
  hub.updateNote(note.id, post.id, '수정 뒤 본문');
  hub.deleteNote(note.id, post.id);
  hub.sendQueuedNow(taskId, queue.id);
  const event = hub.store.listEvents(taskId).filter(e => e.kind === 'user').at(-1)!;
  assert.deepEqual((event.payload as { note_context: unknown }).note_context, note_context);
  const brief = workspaceApi(hub, 'GET', new URL(`/feed?task=${taskId}`, 'http://workspace')).body.at(-1);
  assert.equal(brief.id, event.id);
  assert.equal(brief.payload.text, '검토');
  assert.equal(brief.payload.clipped, true);
  assert.deepEqual(brief.payload.note_context, [{ title: note.title, text: '' }]);
  const broadcast = live.find(message => message.type === 'event' && message.event.id === event.id);
  assert.deepEqual(JSON.parse(JSON.stringify(broadcast)), { type: 'event', event: brief });
  const whole = workspaceApi(hub, 'GET', new URL(`/tasks/${taskId}/events?ids=${event.id}`, 'http://workspace')).body.events[0];
  assert.deepEqual(whole, event);
  assert.match(runner.last('send')?.text ?? '', /#auto #fork #slack @다른/);
  assert.equal(hub.store.listTasks().length, 2);
  const next = workspaceApi(hub, 'POST', new URL('/compose', 'http://workspace'), { text: '@web #new 시작', note_context });
  assert.notEqual(next.body.id, taskId);
  assert.match(runner.last('start')?.prompt ?? '', /#auto #fork #slack @다른/);
});

test('external titles update on reattach until a user pins one, including an unchanged title and handoff', () => {
  const { hub, dir } = setup();
  const external = hub.external.attachExternal({ title: '자동 제목', summary: '시작', cwd: dir });
  assert.equal(hub.external.attachExternal({ taskId: external.id, title: '새 자동 제목', summary: '재연결', cwd: dir }).title, '새 자동 제목');
  hub.renameTask(external.id, '새 자동 제목');
  assert.equal(hub.store.taskTitleRevision(external.id), 1, 'explicitly saving the same title pins it');
  assert.equal(hub.external.attachExternal({ taskId: external.id, title: '다른 자동 제목', summary: '재연결', cwd: dir }).title, '새 자동 제목');
  assert.equal(hub.taskView(hub.store.getTask(external.id)!).title_revision, 1);

  const oldConfig = process.env.CLAUDE_CONFIG_DIR;
  const configDir = mkdtempSync(join(tmpdir(), 'desk-handoff-title-'));
  const sessionId = 'session1234';
  const sessionDir = join(configDir, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, `${sessionId}.jsonl`), JSON.stringify({
    type: 'user', sessionId, cwd: dir, timestamp: '2026-01-01T00:00:00.000Z', message: { content: '처음 지시' },
  }) + '\n');
  const otherSessionId = 'session5678';
  writeFileSync(join(sessionDir, `${otherSessionId}.jsonl`), JSON.stringify({
    type: 'user', sessionId: otherSessionId, cwd: dir, timestamp: '2026-01-01T00:00:01.000Z', message: { content: '다음 지시' },
  }) + '\n');
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    const handed = hub.external.handoff({ taskId: external.id, title: '인계 제목', cwd: dir, engine: 'claude', sessionId });
    assert.equal(handed.task.title, '새 자동 제목');
    assert.equal(handed.task.source, 'app');
    const unpinned = hub.external.attachExternal({ title: '인계 전 제목', summary: '시작', cwd: dir });
    const ordinary = hub.external.handoff({ taskId: unpinned.id, title: '인계에서 지정한 제목', cwd: dir, engine: 'claude', sessionId: otherSessionId });
    assert.equal(ordinary.task.title, '인계에서 지정한 제목', 'explicit handoff titles still update unpinned tasks');
  } finally {
    if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = oldConfig;
    rmSync(configDir, { recursive: true, force: true });
  }
});

test('task views keep the stored local runner host when disconnected and distinguish missing sessions', () => {
  const { hub, runner, dir } = setup();
  const local = hub.compose(`@web:${dir} #codex 시작`);
  assert.equal(local.runner_id, 'fake');
  assert.equal(local.runner_label, 'test', 'the saved hello host identifies the runner');
  runner.connected = false;
  runner.id = null;
  const offline = hub.taskView(hub.store.getTask(local.id)!);
  assert.equal(offline.runner_label, 'test', 'the label survives a lost connection');
  assert.equal(offline.runner_connected, false);
  const unstarted = hub.store.createTask({
    id: 'not-started', project_id: local.project_id, title: '아직 시작하지 않음', status: 'done',
    checkpoint_md: null, created_by: 'local', created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  });
  const empty = hub.taskView(unstarted);
  assert.equal(empty.source, null);
  assert.equal(empty.runner_id, undefined);
  assert.equal(empty.runner_label, undefined);
  const external = hub.external.attachExternal({ title: '외부', summary: '외부 세션', cwd: dir });
  assert.equal(external.source, 'external');
  assert.equal(external.runner_label, undefined);
});

test('a finished turn marks the task done; a warning on the way does not fail it', () => {
  const { hub, runner, taskId, sessionId } = started();
  runner.say({ type: 'event', sessionId, event: { kind: 'status', state: 'warning', detail: { message: '스킬 등록 실패' } } });
  assert.equal(status(hub, taskId), 'running');
  runner.say({ type: 'event', sessionId, event: { kind: 'assistant', text: '고쳤어요' } });
  runner.say({ type: 'event', sessionId, event: { kind: 'status', state: 'turn_done' } });
  runner.say({ type: 'busy', sessionId, busy: false });
  assert.equal(status(hub, taskId), 'done');
});

test('an error marks the task as failed', () => {
  const { hub, runner, taskId, sessionId } = started();
  runner.say({ type: 'event', sessionId, event: { kind: 'status', state: 'error', detail: { message: '실패' } } });
  assert.equal(status(hub, taskId), 'error');
});

test('a message sent mid-turn waits (#later) and goes when the turn ends', () => {
  const { hub, runner, taskId, sessionId } = started();
  hub.sendMessage(taskId, '그다음 이것도');
  assert.equal(runner.last('send'), undefined);
  assert.deepEqual(hub.taskView(hub.store.getTask(taskId)!).queued.map((q) => q.text), ['그다음 이것도']);
  runner.say({ type: 'busy', sessionId, busy: false });
  assert.deepEqual(runner.last('send'), { type: 'send', sessionId, inputEventId: hub.store.lastEventOf(taskId,'user')!.id, text: '그다음 이것도', skills: [], steer: false, skillSnapshot: undefined });
  assert.equal(hub.taskView(hub.store.getTask(taskId)!).queued.length, 0);
  assert.equal(status(hub, taskId), 'running');
});

test('#now joins the running turn instead of waiting', () => {
  const { hub, runner, taskId, sessionId } = started();
  hub.sendMessage(taskId, '#now 이것도 같이');
  assert.deepEqual(runner.last('send'), { type: 'send', sessionId, inputEventId: hub.store.lastEventOf(taskId,'user')!.id, text: '이것도 같이', skills: [], steer: true, skillSnapshot: undefined });
});

test('a queue receipt promotes exactly its message once, leaving identical and older messages queued', () => {
  const { hub, runner, taskId, sessionId } = started();
  hub.sendMessage(taskId, '먼저 대기한 메시지');
  hub.sendMessage(taskId, '같은 내용');
  const receipt: { queued_id?: string } = {};
  assert.equal(hub.sendMessage(taskId, '같은 내용', false, receipt), taskId);
  const queued = hub.taskView(hub.store.getTask(taskId)!).queued;
  assert.equal(receipt.queued_id, queued[2].id);
  hub.sendQueuedNow(taskId, receipt.queued_id!);
  assert.deepEqual(runner.last('send'), { type: 'send', sessionId, inputEventId: hub.store.lastEventOf(taskId,'user')!.id, text: '같은 내용', skills: [], steer: true, skillSnapshot: undefined });
  assert.deepEqual(hub.taskView(hub.store.getTask(taskId)!).queued.map(q => q.id), queued.slice(0, 2).map(q => q.id));
  const count = runner.sent.length;
  assert.throws(() => hub.sendQueuedNow(taskId, receipt.queued_id!), /이미 보냈을 수 있습니다/);
  assert.equal(runner.sent.length, count);
});

test('a cancelled or already drained receipt never promotes another waiting message', () => {
  const { hub, runner, taskId, sessionId } = started();
  const cancelled: { queued_id?: string } = {};
  hub.sendMessage(taskId, '취소할 메시지', false, cancelled);
  hub.cancelQueued(taskId, cancelled.queued_id!);
  hub.sendMessage(taskId, '다른 메시지');
  assert.throws(() => hub.sendQueuedNow(taskId, cancelled.queued_id!), /이미 보냈을 수 있습니다/);
  assert.equal(runner.last('send'), undefined);
  const drained: { queued_id?: string } = {};
  hub.sendMessage(taskId, '끝나면 보낼 메시지', false, drained);
  runner.say({ type: 'busy', sessionId, busy: false });
  runner.say({ type: 'busy', sessionId, busy: false });
  const count = runner.sent.length;
  assert.throws(() => hub.sendQueuedNow(taskId, drained.queued_id!), /이미 보냈을 수 있습니다/);
  assert.equal(runner.sent.length, count);
  const direct: { queued_id?: string } = {};
  hub.sendMessage(taskId, '#now 즉시 전송', false, direct);
  assert.equal(direct.queued_id, undefined);
});

test('an approval makes the task wait until the user answers it', () => {
  const { hub, runner, taskId, sessionId } = started();
  runner.say({ type: 'approval_request', sessionId, approvalId: 'a1', toolName: 'Bash', input: { command: 'rm -rf build' } });
  assert.equal(status(hub, taskId), 'waiting');
  assert.equal(hub.state().approvals.length, 1);
  hub.resolveApproval('a1', true);
  assert.deepEqual(runner.last('approval_result'), { type: 'approval_result', sessionId, approvalId: 'a1', allow: true, message: undefined, answers: undefined });
  assert.equal(status(hub, taskId), 'running');
});

test('a message answers a single open question instead of waiting for the turn', () => {
  const { hub, runner, taskId, sessionId } = started();
  runner.say({ type: 'approval_request', sessionId, approvalId: 'q1', toolName: 'AskUserQuestion',
    input: { questions: [{ question: '어떻게 할까요?' }] } });
  hub.sendMessage(taskId, 'C로 해 줘');
  const r = runner.last('approval_result')!;
  assert.equal(r.allow, false);
  assert.match(r.message!, /직접 답했습니다[\s\S]*C로 해 줘/);
  assert.equal(hub.taskView(hub.store.getTask(taskId)!).queued.length, 0);
  assert.equal(runner.last('send'), undefined);
  const events = hub.store.listEvents(taskId);
  assert.ok(events.some((e) => e.kind === 'user' && (e.payload as { text: string }).text === 'C로 해 줘'));
  assert.equal((events.findLast((e) => e.kind === 'approval')!.payload as { replied?: boolean }).replied, true);
  assert.equal(status(hub, taskId), 'running');
});

test('a code review message waits behind an open question and preserves the normal reply path', () => {
  const {hub, runner, taskId, sessionId} = started();
  runner.say({type:'approval_request',sessionId,approvalId:'code-question',toolName:'AskUserQuestion',
    input:{questions:[{question:'어떻게 할까요?'}]}});
  const reviewed = workspaceApi(hub,'POST',new URL(`/tasks/${taskId}/messages`,'http://workspace'),{
    text:'변경을 검토해 주세요\n\n```diff\n+change();\n```',code_review:true,
  });
  assert.equal(reviewed.status,202);
  assert.ok(reviewed.body.queued_id);
  assert.equal(runner.last('approval_result'),undefined);
  assert.equal(hub.state().approvals.length,1);
  hub.sendMessage(taskId,'질문에 대한 답변');
  assert.match(runner.last('approval_result')!.message!,/질문에 대한 답변/);
});

test('in Codex a message answers its single open question', () => {
  const t = setup();
  const view = t.hub.compose(`@web:${t.dir} #codex 고쳐 줘`);
  const sessionId = t.runner.last('start')!.sessionId;
  t.runner.say({ type: 'busy', sessionId, busy: true });
  t.runner.say({ type: 'approval_request', sessionId, approvalId: 'q2', toolName: 'AskUserQuestion',
    input: { questions: [{ question: '이름?', options: [] }] } });
  t.hub.sendMessage(view.id, '데스크');
  const r = t.runner.last('approval_result')!;
  assert.equal(r.allow, true);
  assert.deepEqual(r.answers, { '이름?': '데스크' });
});

test('replies do not answer choices, question batches, secrets or ambiguous pending questions', () => {
  const open = { question: '이름?' };
  const option = { question: '방향?', options: [{ label: '왼쪽' }] };
  for (const waiting of [[{ questions: [option] }], [{ questions: [option, open] }],
    [{ questions: [{ ...open, secret: true }] }], [{ questions: [open] }, { questions: [option] }]]) {
    const { hub, runner, taskId, sessionId } = started();
    waiting.forEach((input, index) => runner.say({ type: 'approval_request', sessionId,
      approvalId: `q${index}`, toolName: 'AskUserQuestion', input }));
    const receipt: { answered?: boolean; queued_id?: string } = {};
    hub.sendMessage(taskId, '일반 지시 #now', false, receipt);
    assert.equal(receipt.answered, undefined);
    assert.ok(receipt.queued_id);
    assert.equal(runner.last('approval_result'), undefined);
    assert.equal(hub.state().approvals.length, waiting.length);
  }
});

test('a session the runner no longer has after a reconnect is lost, and its queue is dropped', () => {
  const { hub, runner, taskId } = started();
  hub.sendMessage(taskId, '대기 중인 말');
  runner.hello([]);
  assert.equal(status(hub, taskId), 'error');
  assert.deepEqual(kinds(hub, taskId).slice(-2), ['status:error', 'status:queue_dropped']);
});

test('without a runner at startup sessions keep their state and wait for the runner\'s report', async () => {
  const t = setup();
  const { taskId, sessionId } = started(t);
  t.hub.sendMessage(taskId, '대기 중인 말');
  // A new hub on the same database, whose runner is late.
  const late = setup({ connect: false, graceMs: 5 });
  const hub = new Hub(t.hub.store, { skills: late.hub.skills, runner: (m, c) => (late.runner = new FakeRunner(m, c)), graceMs: 5 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(status(hub, taskId), 'running');
  assert.equal(hub.taskView(hub.store.getTask(taskId)!).queued.length, 1, 'the queue waits for the runner');
  late.runner.hello([{ sessionId, busy: true, approvals: [] }]);
  assert.equal(status(hub, taskId), 'running');
  assert.equal(hub.taskView(hub.store.getTask(taskId)!).queued.length, 1);
});

test('a new task for an engine the runner lacks is refused, and nothing is made', () => {
  const { hub, runner, dir } = setup();
  runner.engines.delete('agy');
  assert.throws(() => hub.compose(`@web:${join(dir, 'new')} #agy 해 줘`), /러너는 Antigravity 엔진을 실행하지 못합니다/);
  assert.deepEqual(hub.store.listProjects(), []);
});

test('deleting the task that asked settles its request', async () => {
  const { hub, taskId: target, dir } = started();
  const asker = hub.external.attachExternal({ title: 'asker', summary: '묻는 쪽', cwd: dir });
  const r = hub.requests.request({ to: target, text: '어떻게 됐어요?', fromTaskId: asker.id });
  const answer = hub.requests.waitRequest(r.id, 5_000);
  hub.deleteTask(asker.id);
  const settled = await answer;
  assert.equal(settled.status, 'failed');
  assert.match(settled.answer ?? '', /질문한 작업이 삭제/);
});

test('a desk_request card outlives the asker session closing idle, and allowing it later delivers it', () => {
  const t = setup();
  const target = started(t, '대상 작업');
  t.runner.say({ type: 'busy', sessionId: target.sessionId, busy: false });
  t.runner.say({ type: 'closed', sessionId: target.sessionId, reason: 'idle', busy: false });
  const asker = started(t, '묻는 작업');
  t.runner.say({ type: 'busy', sessionId: asker.sessionId, busy: false });
  const request = t.hub.requests.request({ to: target.taskId, text: '보완해 주세요', fromTaskId: asker.taskId });
  t.runner.say({ type: 'closed', sessionId: asker.sessionId, reason: 'idle', busy: false });
  assert.deepEqual(t.hub.state().approvals.map((a) => a.id), [request.approval_id], 'the card is still there to allow');
  assert.equal(t.hub.requests.request({ to: target.taskId, text: '보완해 주세요', fromTaskId: asker.taskId }).id, request.id);
  t.hub.resolveApproval(request.approval_id!, true);
  assert.equal(t.runner.last('start')?.sessionId, target.sessionId, 'the done target resumes for it');
  assert.equal(t.hub.store.getRequest(request.id)?.status, 'running');
  assert.equal(t.hub.state().approvals.length, 0);
});

/** A task whose turn ended on a desk_request card, and whose session the runner then closed as `close` says. */
function askerClosed(close: { reason?: 'idle' | 'shutdown'; busy?: boolean } | null = { reason: 'idle', busy: false }) {
  const t = setup();
  const target = started(t, '대상 작업');
  t.runner.say({ type: 'busy', sessionId: target.sessionId, busy: false });
  const asker = started(t, '묻는 작업');
  const request = t.hub.requests.request({ to: target.taskId, text: '보완해 주세요', fromTaskId: asker.taskId });
  t.runner.say({ type: 'busy', sessionId: asker.sessionId, busy: false });
  assert.equal(status(t.hub, asker.taskId), 'waiting');
  if (close) t.runner.say({ type: 'closed', sessionId: asker.sessionId, ...close });
  const lost = (hub = t.hub) => hub.store.listEvents(asker.taskId)
    .filter((e) => (e.payload as { detail?: { reason?: string } }).detail?.reason === 'session_lost').length;
  return { ...t, target, asker, request, lost };
}

test('a session closed idle on a waiting card is not reported lost, also by a restarted hub', () => {
  for (const restarted of [false, true]) for (const allow of [true, false]) {
    const t = askerClosed();
    let hub = t.hub, runner = t.runner;
    if (restarted) {
      hub.dispose();
      hub = new Hub(t.hub.store, { skills: t.hub.skills, runner: (m, c) => (runner = new FakeRunner(m, c)) });
    }
    runner.hello([]);
    runner.hello([]);
    assert.equal(t.lost(hub), 0);
    assert.equal(status(hub, t.asker.taskId), 'waiting');
    assert.deepEqual(hub.state().approvals.map((a) => a.id), [t.request.approval_id]);
    hub.resolveApproval(t.request.approval_id!, allow);
    if (allow) {
      assert.equal(status(hub, t.asker.taskId), 'done');
      assert.equal(runner.last('start')?.sessionId, t.target.sessionId, 'the request goes out');
    } else assert.equal(hub.store.getRequest(t.request.id)?.status, 'denied');
    assert.equal(t.lost(hub), 0);
    hub.dispose();
  }
});

test('a waiting session that did not close idle is still reported lost', () => {
  for (const close of [null, { busy: false }, { reason: 'shutdown' as const, busy: false }]) {
    const t = askerClosed(close);
    t.runner.hello([]);
    assert.equal(t.lost(), 1, JSON.stringify(close));
    assert.equal(status(t.hub, t.asker.taskId), 'error');
    t.hub.dispose();
  }
});

test('a session that closed idle while the hub was away ends as usual once its report arrives', () => {
  const t = started();
  t.hub.sendMessage(t.taskId, '#later 이어서 할 일');
  const target = started(t, '묻는 대상');
  t.runner.hello([], undefined, [t.sessionId, target.sessionId]);
  const starts = () => t.runner.sent.filter((c) => c.type === 'start' && c.sessionId === t.sessionId).length;
  t.hub.sendMessage(t.taskId, '바로 보낸 글 #now');
  const asker = started(t, '묻는 작업');
  const request = t.hub.requests.request({ to: target.taskId, text: '질문', fromTaskId: asker.taskId });
  t.hub.resolveApproval(request.approval_id!, true);
  assert.equal(t.hub.store.getRequest(request.id)?.status, 'queued', 'nor is a question handed to it');
  for (const { taskId } of [t, target]) assert.throws(() => t.hub.sendQueuedNow(taskId, t.hub.store.queued({ taskId })[0].id), /닫는 중/);
  assert.equal(t.hub.store.getRequest(request.id)?.status, 'queued', 'nor by sending it now');
  assert.equal(starts(), 1, 'nothing starts before the old session is reported closed');
  t.runner.say({ type: 'event', sessionId: t.sessionId, event: { kind: 'assistant', text: '마지막 글' } });
  t.runner.say({ type: 'busy', sessionId: t.sessionId, busy: false });
  assert.equal(starts(), 1);
  t.runner.say({ type: 'closed', sessionId: t.sessionId, reason: 'idle', busy: false });
  assert.equal(starts(), 2, 'the waiting message goes on');
  t.runner.say({ type: 'busy', sessionId: t.sessionId, busy: true });
  assert.equal(kinds(t.hub, t.taskId).includes('status:error'), false);
  t.runner.hello([]);
  assert.equal(status(t.hub, t.taskId), 'error', 'one that dies is still reported');
  t.hub.dispose();
});

test('a session started again after an idle close is reported lost when it then dies', () => {
  const t = askerClosed();
  t.hub.resolveApproval(t.request.approval_id!, true);
  t.hub.sendMessage(t.asker.taskId, '이어서 해 주세요');
  assert.equal(t.runner.last('start')?.sessionId, t.asker.sessionId);
  t.runner.say({ type: 'busy', sessionId: t.asker.sessionId, busy: true });
  t.runner.hello([]);
  assert.equal(t.lost(), 1);
  assert.equal(status(t.hub, t.asker.taskId), 'error');
  t.hub.dispose();
});

test('an asker closed idle is settled at startup when its card is gone', () => {
  const t = askerClosed();
  t.hub.dispose();
  t.hub.store.setApprovalStatus(t.request.approval_id!, 'cancelled');
  const hub = new Hub(t.hub.store, { skills: t.hub.skills, runner: (m, c) => new FakeRunner(m, c) });
  assert.equal(status(hub, t.asker.taskId), 'done');
  hub.dispose();
});

test('a kept desk_request card ends with its request and releases the closed asker', () => {
  const t = setup();
  const target = started(t, '대상 작업');
  const asker = started(t, '묻는 작업');
  t.runner.say({ type: 'busy', sessionId: asker.sessionId, busy: false });
  const request = t.hub.requests.request({ to: target.taskId, text: '보완해 주세요', fromTaskId: asker.taskId });
  t.runner.say({ type: 'closed', sessionId: asker.sessionId, reason: 'idle', busy: false });
  t.hub.sendMessage(asker.taskId, '그동안 보낸 말');
  assert.equal(t.hub.taskView(t.hub.store.getTask(asker.taskId)!).queued.length, 0, 'the card does not hold the message');
  assert.equal(t.runner.last('start')?.sessionId, asker.sessionId);
  t.runner.say({ type: 'busy', sessionId: asker.sessionId, busy: false });
  assert.equal(status(t.hub, asker.taskId), 'waiting');
  t.hub.deleteTask(target.taskId);
  assert.equal(t.hub.store.getRequest(request.id)?.status, 'failed');
  assert.equal(t.hub.store.getApproval(request.approval_id!)?.status, 'cancelled', 'the ended request takes its card along');
  assert.equal(t.hub.state().approvals.length, 0);
  assert.notEqual(status(t.hub, asker.taskId), 'waiting', 'no card is left to wait on');
});

test('revoking the peer of an asker that closed idle with a kept card does not block the local user', async () => {
  const { SharedWorkspace } = await import('../../hub/src/shared-workspace.ts');
  const t = setup();
  const workspace = new SharedWorkspace(t.hub), peer = workspace.grant('A');
  const target = started(t, '대상');
  t.runner.say({ type: 'busy', sessionId: target.sessionId, busy: false });
  const asker = t.hub.store.origins.with({ peerId: peer.id, ownerId: peer.id, ownerName: 'A', fingerprint: 'test' }, () => t.hub.compose(`@asker:${t.dir} 묻는 작업`));
  const session = t.hub.store.latestSession(asker.id)!.id;
  t.runner.say({ type: 'busy', sessionId: session, busy: false });
  const request = t.hub.requests.request({ to: target.taskId, text: '질문', fromTaskId: asker.id });
  t.runner.say({ type: 'closed', sessionId: session, reason: 'idle', busy: false });
  workspace.revoke(peer.id);
  assert.equal(t.hub.store.getRequest(request.id)?.status, 'denied');
  assert.equal(t.hub.store.origins.stopping(session), false, 'a closed session has no run to stop');
  t.hub.sendMessage(asker.id, '로컬 사용자가 이어서 지시');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(t.hub.store.queued({ sessionId: session }).length, 0, 'the local follow-up goes out');
  assert.equal(t.runner.last('start')?.sessionId, session);
  t.hub.dispose();
});

test('deleting either side of a request with a waiting card neither runs the deleted asker nor leaves the asker running', () => {
  for (const deleted of ['asker', 'target'] as const) {
    const t = setup();
    const target = started(t, '대상 작업');
    const asker = started(t, '묻는 작업');
    t.runner.say({ type: 'busy', sessionId: asker.sessionId, busy: false });
    const request = t.hub.requests.request({ to: target.taskId, text: '보완해 주세요', fromTaskId: asker.taskId });
    if (deleted === 'asker') t.hub.sendMessage(asker.taskId, '그동안 보낸 말');
    const before = t.runner.sent.length;
    t.hub.deleteTask(deleted === 'asker' ? asker.taskId : target.taskId);
    assert.equal(t.hub.store.getRequest(request.id)?.status ?? 'gone', deleted === 'asker' ? 'gone' : 'failed');
    const toAsker = t.runner.sent.slice(before).filter((c) => 'sessionId' in c && c.sessionId === asker.sessionId).map((c) => c.type);
    if (deleted === 'asker') assert.deepEqual(toAsker.filter((type) => type !== 'close'), [], 'the deleted asker runs nothing');
    else assert.equal(status(t.hub, asker.taskId), 'done', 'an idle asker is not left running');
  }
});

test('bulk deletion delivers only the user input left behind a card, in either deletion order', () => {
  for (const order of ['forward', 'reverse'] as const) {
    const t = setup();
    try {
      const a = started(t, 'A');
      const b = started(t, 'B');
      const c = started(t, 'C');
      const d = started(t, 'D');
      t.hub.requests.request({ to: b.taskId, text: 'A asks B', fromTaskId: a.taskId });
      t.runner.say({ type: 'approval_request', sessionId: a.sessionId, approvalId: 'held', toolName: 'Bash', input: {} });
      for (const from of [c, d]) {
        const r = t.hub.requests.request({ to: a.taskId, text: `${from === c ? 'C' : 'D'} asks A`, fromTaskId: from.taskId });
        t.hub.resolveApproval(r.approval_id!, true);
        assert.equal(t.hub.store.getRequest(r.id)?.status, 'queued', "A's command to approve holds the question");
      }
      t.hub.sendMessage(a.taskId, '사용자 입력');
      const before = t.runner.sent.length;
      const deleted = [b.taskId, c.taskId, d.taskId];
      t.hub.deleteTasks(order === 'forward' ? deleted : deleted.reverse());
      t.hub.resolveApproval('held', true);
      t.runner.say({ type: 'busy', sessionId: a.sessionId, busy: false });
      const work = t.runner.sent.slice(before).filter((m) => m.type === 'send' || m.type === 'start');
      assert.deepEqual(work.map((m) => m.sessionId), [a.sessionId], `${order}: only A runs, once`);
      assert.match(JSON.stringify(work[0]), /사용자 입력/);
      assert.doesNotMatch(JSON.stringify(work[0]), /[CD] asks A/, `${order}: no deleted asker's question`);
    } finally { t.hub.dispose(); }
  }
});

test('allowing a desk_request card kept past a failed close keeps the asker in error', () => {
  for (const close of [{ busy: false, error: 'engine crashed' }, { busy: true, reason: 'shutdown' as const }]) {
    const t = setup();
    const target = started(t, '대상 작업');
    t.runner.say({ type: 'busy', sessionId: target.sessionId, busy: false });
    const asker = started(t, '묻는 작업');
    const request = t.hub.requests.request({ to: target.taskId, text: '보완해 주세요', fromTaskId: asker.taskId });
    t.runner.say({ type: 'closed', sessionId: asker.sessionId, ...close });
    assert.equal(status(t.hub, asker.taskId), 'error');
    t.hub.resolveApproval(request.approval_id!, true);
    assert.equal(t.hub.store.getRequest(request.id)?.status, 'running', 'the request still goes out');
    assert.equal(status(t.hub, asker.taskId), 'error', 'the failure stays visible');
    t.hub.dispose();
  }
});

test('a request whose card was cancelled before cards outlived the asker is settled when the hub starts', () => {
  const t = setup();
  const target = started(t, '대상 작업');
  const asker = started(t, '묻는 작업');
  t.runner.say({ type: 'busy', sessionId: asker.sessionId, busy: false });
  const request = t.hub.requests.request({ to: target.taskId, text: '보완해 주세요', fromTaskId: asker.taskId });
  // What an older hub left behind: the card cancelled on an idle close, the request and its resume still waiting.
  t.hub.store.setApprovalStatus(request.approval_id!, 'cancelled');
  t.hub.store.database.prepare("INSERT OR REPLACE INTO request_resume (id, session_id, state) VALUES (?, ?, 'waiting')").run(request.id, asker.sessionId);
  assert.equal(t.hub.store.latestSessionWithRunnerLabel(asker.taskId)?.request_wait, 'waiting');
  t.hub.dispose();
  const hub = new Hub(t.hub.store, { skills: t.hub.skills, runner: (m, c) => (t.runner = new FakeRunner(m, c)) });
  assert.equal(hub.store.getRequest(request.id)?.status, 'failed');
  assert.match(hub.store.getRequest(request.id)?.answer ?? '', /승인 카드가 취소되어/);
  assert.equal(hub.requests.resumeState(request.id), 'cancelled', 'the old asker is not started again');
  assert.equal(hub.store.latestSessionWithRunnerLabel(asker.taskId)?.request_wait ?? null, null, 'no longer shown as waiting on a reply');
  assert.equal(status(hub, asker.taskId), 'done');
  t.runner.hello([]);
  assert.equal(status(hub, asker.taskId), 'done', 'an idle close is not reported as a crash on reconnect');
  hub.dispose();
});

test('startup distinguishes missing and expired cards and reads pending items once for both', t => {
  const fixture = setup();
  const target = started(fixture, '대상 작업');
  const asker = started(fixture, '묻는 작업');
  const { store } = fixture.hub;
  const ask = (text: string) => fixture.hub.requests.request({ to: target.taskId, fromTaskId: asker.taskId, text });
  const missing = ask('첫 문의'), expired = ask('다음 문의');
  store.database.prepare('DELETE FROM approval WHERE id=?').run(missing.approval_id!);
  store.setApprovalStatus(expired.approval_id!, 'expired');
  fixture.hub.dispose();
  const approvals = t.mock.method(store, 'pendingApprovals');
  const questions = t.mock.method(store, 'pendingQuestions');
  const hub = new Hub(store, { skills: fixture.hub.skills, runner: (m, c) => new FakeRunner(m, c) });
  try {
    assert.match(store.getRequest(missing.id)?.answer ?? '', /승인 카드 기록을 찾을 수 없어/);
    assert.match(store.getRequest(expired.id)?.answer ?? '', /승인 대기가 종료되어/);
    assert.equal(approvals.mock.callCount(), 1);
    assert.equal(questions.mock.callCount(), 1);
    hub.requests.settleOrphanedCards();
    assert.equal(approvals.mock.callCount(), 1);
    assert.equal(questions.mock.callCount(), 1);
  } finally { hub.dispose(); }
});

test('settling an orphaned card preserves other waits, errors and replacement sessions', () => {
  for (const reason of ['approval', 'question', 'error', 'replaced'] as const) {
    const t = setup();
    const target = started(t, '대상 작업');
    const asker = started(t, '묻는 작업');
    const { store } = t.hub;
    const r = t.hub.requests.request({ to: target.taskId, fromTaskId: asker.taskId, text: '기존 문의' });
    store.setApprovalStatus(r.approval_id!, 'cancelled');
    if (reason === 'approval') t.hub.requests.request({ to: target.taskId, fromTaskId: asker.taskId, text: '다른 문의' });
    if (reason === 'question') store.createQuestion({ id: 'other', task_id: asker.taskId, session_id: asker.sessionId,
      text: '다른 질문', status: 'pending', answer: null, created_at: new Date().toISOString(), answered_at: null });
    if (reason === 'error') t.hub.setStatus(asker.taskId, asker.sessionId, 'error');
    if (reason === 'replaced') {
      store.createSession({ ...store.getSession(asker.sessionId)!, id: 'replacement', created_at: '2099-01-01', status: 'running' });
      store.setTaskStatus(asker.taskId, 'running');
    }
    t.hub.dispose();
    const hub = new Hub(store, { skills: t.hub.skills, runner: (m, c) => (t.runner = new FakeRunner(m, c)) });
    try {
      assert.equal(store.getRequest(r.id)?.status, 'failed');
      const expected = reason === 'error' ? 'error' : reason === 'replaced' ? 'running' : 'waiting';
      assert.equal(status(hub, asker.taskId), expected, reason);
      assert.equal(store.latestSession(asker.taskId)?.status, expected, reason);
      if (reason === 'replaced') assert.equal(store.getSession(asker.sessionId)?.status, 'done');
    } finally { hub.dispose(); }
  }
});

test('an approved request steers a busy target and only its receiving session can reply', () => {
  const { hub, runner, taskId: target, sessionId, dir } = started();
  hub.store.updateSession(sessionId, { engine_session_id: 'receiving-thread' });
  const asker = hub.external.attachExternal({ title: 'asker', summary: '묻는 쪽', cwd: dir });
  const request = hub.requests.request({ to: target, text: '상태는? #auto', fromTaskId: asker.id });
  assert.equal(request.status, 'approval');
  assert.equal(runner.last('send'), undefined);
  hub.resolveApproval(request.approval_id!, true);
  const sent = runner.last('send')!;
  assert.equal(sent.steer, true);
  assert.match(sent.text, new RegExp(request.id));
  assert.match(sent.text, /#auto/);
  assert.equal(hub.store.getRequest(request.id)?.status, 'running');
  hub.addEvent(sessionId, target, 'assistant', { text: '원래 작업의 응답' });
  assert.equal(hub.store.getRequest(request.id)?.status, 'running');
  assert.throws(() => hub.requests.replyRequest(request.id, '답', 'wrong-thread'), /받은 세션만/);
  assert.equal(hub.requests.replyRequest(request.id, '정확한 답', 'receiving-thread').answer, '정확한 답');
  assert.equal(hub.requests.replyRequest(request.id, '정확한 답', 'receiving-thread').answer, '정확한 답');
  assert.throws(() => hub.requests.replyRequest(request.id, '다른 답', 'receiving-thread'), /이미 다른 답/);
  hub.requests.answerRequests(sessionId);
  assert.equal(hub.store.getRequest(request.id)?.answer, '정확한 답');
});

test('a background investigation keeps the explicit request open until its continuation replies or finishes', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hub, runner, taskId, sessionId, dir } = started();
  try {
    hub.store.updateSession(sessionId, { engine_session_id: 'receiving-thread' });
    const asker = hub.external.attachExternal({ title: 'asker', summary: '질문', cwd: dir });
    const send = (text: string) => {
      const request = hub.requests.request({ to: taskId, text, fromTaskId: asker.id });
      hub.resolveApproval(request.approval_id!, true);
      return request.id;
    };
    const background = () => runner.say({ type: 'background', sessionId,
      tasks: [{ id:'work',type:'local_agent',description:'조사' }] });
    const request = send('늦은 답변');
    background();
    runner.say({ type: 'busy', sessionId, busy: false });
    t.mock.timers.tick(30_000);
    assert.equal(hub.store.getRequest(request)?.status, 'running');
    runner.say({ type: 'background', sessionId, tasks: [] });
    const before = runner.sent.length;
    hub.sendMessage(taskId, '#now 조사 뒤에 보낼 입력');
    const queued = hub.store.queued({ sessionId });
    assert.equal(queued.length, 1);
    assert.equal(runner.sent.length, before);
    assert.throws(() => hub.sendQueuedNow(taskId, queued[0].id), /백그라운드 조사 결과/);
    runner.connected = false;
    t.mock.timers.tick(30_000);
    assert.equal(hub.store.getRequest(request)?.status, 'running', 'disconnect must not end the request');
    runner.hello([{ sessionId, busy: true, approvals: [] }]);
    runner.say({ type: 'busy', sessionId, busy: true });
    runner.say({ type: 'busy', sessionId, busy: false, awaitingContinuation: true });
    assert.equal(hub.store.getRequest(request)?.status, 'running', 'the SDK completion notice is an empty turn');
    runner.say({ type: 'busy', sessionId, busy: true });
    t.mock.timers.tick(30_000);
    assert.equal(hub.requests.replyRequest(request, '조사 결과', 'receiving-thread').status, 'answered');
    runner.say({ type: 'busy', sessionId, busy: false });
    assert.equal(hub.store.queued({ sessionId }).length, 0);

    const unanswered = send('답 없음');
    background();
    runner.say({ type: 'busy', sessionId, busy: false });
    runner.hello([{sessionId,busy:false,approvals:[]}]); // Completion happened while disconnected.
    t.mock.timers.tick(15_000);
    assert.equal(hub.store.getRequest(unanswered)?.status, 'failed');
  } finally { hub.dispose(); }
});

test('an Antigravity target accepts local requests, rejects older runners without agyMcp, and blocks sendQueuedNow while busy', () => {
  const { hub, runner, taskId, dir } = started(setup(), '#agy 진행');
  const asker = hub.external.attachExternal({ title: 'asker', summary: '질문', cwd: dir });
  const r = hub.requests.request({ to: taskId, text: '질문', fromTaskId: asker.id });
  assert.equal(r.to_task_id, taskId);
  assert.equal(r.status, 'approval');
  assert.equal(hub.store.openRequests().length, 1);
  runner.say({ type: 'busy', sessionId: hub.store.latestSession(taskId)!.id, busy: true });
  hub.resolveApproval(r.approval_id!, true);
  const queued = hub.store.queued({ taskId });
  assert.equal(queued.length, 1);
  assert.throws(() => hub.sendQueuedNow(taskId, queued[0].id), /실행 중인 턴에 문의를 끼워넣을 수 없습니다/);
  runner.say({ type: 'hello', runnerId: 'old', host: 'old', capabilities: { engines: ['claude', 'codex', 'agy'] }, sessions: [] });
  assert.throws(() => hub.requests.request({ to: taskId, text: '새 질문', fromTaskId: asker.id }), /desk_reply 연결을 지원하지 않습니다/);
});

test('a project request targets the newest Antigravity task', () => {
  const { hub, taskId, dir } = started(setup(), '#codex 첫 작업');
  const project = hub.store.getTask(taskId)!;
  const newest = hub.createTask(project.project_id, '새 작업', '#agy 다음 작업');
  hub.store.database.prepare('UPDATE task SET updated_at=? WHERE id=?').run('2026-01-01T00:00:00.000Z', taskId);
  hub.store.database.prepare('UPDATE task SET updated_at=? WHERE id=?').run('2026-12-01T00:00:00.000Z', newest.id);
  const asker = hub.external.attachExternal({ title: 'asker', summary: '질문', cwd: dir });
  const r = hub.requests.request({ to: '@web', text: '질문', fromTaskId: asker.id });
  assert.equal(r.to_task_id, newest.id);
  assert.equal(hub.store.openRequests().length, 1);
});

test('queued user input retains its accepted cross-workspace mention identities', () => {
  const {hub,taskId,sessionId}=started();
  const bindings=[{name:'target',workspace_id:'remote-workspace',project_id:'original-project'}];
  const response=workspaceApi(hub,'POST',new URL(`/tasks/${taskId}/messages`,'http://workspace'),{text:'@target#1에게 확인하세요',__desk_request_mentions:bindings});
  assert.equal(response.status,202);
  const queued=hub.store.queued({sessionId})[0];
  assert.deepEqual(queued.request_mentions,bindings);
  hub.sendQueuedNow(taskId,queued.id);
  assert.deepEqual((hub.store.lastEventOf(taskId,'user')!.payload as {request_mentions:unknown}).request_mentions,bindings);
  hub.dispose();
});

test('renamed and reused project mentions require approval until a new user instruction', () => {
  const { hub, dir } = setup();
  const original = hub.compose(`@target:${dir} #codex 원래 대상`);
  const asker = hub.compose(`@asker:${dir} #codex @target#1에 물어보세요`);
  const projectId = original.project_id;
  hub.renameProject(projectId, 'renamed');
  const replacement = hub.compose(`@target:${dir} #codex 새 대상`);
  const stale = hub.requests.request({ to: replacement.id, text: '예전 지시를 새 대상에 재사용', fromTaskId: asker.id });
  assert.equal(stale.status, 'approval');
  assert.ok(stale.approval_id);
  // A second rename can return the original name; an ABA sequence still revokes earlier mentions.
  hub.renameProject(replacement.project_id, 'replacement');
  hub.renameProject(projectId, 'target');
  const aba = hub.requests.request({ to: original.id, text: '이름이 돌아와도 승인 필요', fromTaskId: asker.id });
  assert.equal(aba.status, 'approval');
  hub.addEvent(hub.store.latestSession(asker.id)!.id, asker.id, 'user', { text: '@target#1에 다시 물어보세요' });
  const fresh = hub.requests.request({ to: original.id, text: '새 지시는 현재 대상을 지정', fromTaskId: asker.id });
  assert.notEqual(fresh.status, 'approval');
  assert.equal(fresh.approval_id, null);
  hub.dispose();
});

for (const delivery of ['automatic', 'scheduled'] as const) {
  for (const targetState of ['unchanged', 'reused', 'unbound', 'legacy'] as const) {
    test(`${delivery} delayed mentions preserve the accepted project identity: ${targetState}`, t => {
      t.mock.timers.enable({apis:['Date', 'setTimeout'], now:new Date('2026-12-03T07:00:00Z')});
      const {hub, runner, dir} = setup();
      t.after(() => {hub.dispose(); hub.store.database.close(); rmSync(dir, {recursive:true});});
      const original = targetState === 'unbound' ? undefined : hub.compose(`@target:${dir} #codex original`);
      const asker = hub.compose(`@asker:${dir} #codex start`);
      const session = hub.store.latestSession(asker.id)!;
      runner.say({type:'busy', sessionId:session.id, busy:true});
      const text = '@target#1에 물어보세요';
      if (delivery === 'scheduled') {
        hub.scheduleReply(asker.id, text, new Date(Date.now()+1000).toISOString());
        if (targetState === 'legacy') hub.store.database.exec('UPDATE scheduled_reply SET request_local_mentions_json=NULL');
        else assert.deepEqual(hub.store.scheduledReplies(asker.id)[0].request_local_mentions,
          original ? [{name:'target', project_id:original.project_id}] : []);
      } else {
        hub.sendMessage(asker.id, text);
        if (targetState === 'legacy') hub.store.database.exec('UPDATE queued SET request_local_mentions_json=NULL');
        else assert.deepEqual(hub.store.queued({sessionId:session.id})[0].request_local_mentions,
          original ? [{name:'target', project_id:original.project_id}] : []);
      }
      let target = original;
      if (targetState === 'reused') hub.renameProject(original!.project_id, 'renamed');
      if (targetState === 'reused' || targetState === 'unbound') target = hub.compose(`@target:${dir} #codex replacement`);
      if (delivery === 'scheduled') t.mock.timers.tick(1000);
      runner.say({type:'busy', sessionId:session.id, busy:false});
      assert.equal(hub.store.queued({sessionId:session.id}).length, 0);
      const request = hub.requests.request({to:target!.id, text:'delayed question', fromTaskId:asker.id});
      if (targetState === 'unchanged') assert.equal(request.approval_id, null);
      else {
        assert.equal(request.status, 'approval');
        assert.ok(request.approval_id);
        hub.resolveApproval(request.approval_id!, false);
        hub.sendMessage(asker.id, '@target#1에 새로 물어보세요 #now');
        const fresh = hub.requests.request({to:target!.id, text:'fresh question', fromTaskId:asker.id});
        assert.equal(fresh.approval_id, null, 'new user input authorizes the current owner of the name');
      }
    });
  }
}

for (const delivery of ['automatic', 'scheduled'] as const) {
  for (const targetState of ['unchanged', 'reused', 'unbound', 'legacy'] as const) {
    test(`offline gateway ${delivery} input retains same-workspace target identity: ${targetState}`, async t => {
      t.mock.timers.enable({apis:['Date', 'setTimeout'],now:new Date('2026-12-03T07:00:00Z')});
      const {hub,runner,dir} = setup();
      const gateway = new Store(':memory:'), links = new WorkspaceLinks(gateway);
      const workspace = new SharedWorkspace(hub), peer = workspace.grant('gateway');
      t.after(async () => {await links.close();gateway.database.close();hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true});});
      const original = targetState === 'unbound' ? undefined : hub.compose(`@target:${dir} #codex original`);
      const asker = hub.compose(`@asker:${dir} #codex start`), session = hub.store.latestSession(asker.id)!;
      runner.say({type:'busy',sessionId:session.id,busy:false});
      (links as any).request = async (_link:unknown,path:string,init?:{body:string}) => {
        if (path === '/v1/identity') return {status:200,body:{version:1,workspace_id:workspace.id,projects:hub.store.listProjects()}};
        if (path === '/v1/operation') return workspace.execute(peer.id,JSON.parse(init!.body));
        throw Error(`unexpected ${path}`);
      };
      const link = await links.attach({name:'gateway',url:'http://localhost/',token:peer.token});
      const operation = {id:'abcdefab-1234-5678-1234-abcdefabcdef',method:'POST',
        path:`/tasks/${asker.id}/${delivery === 'scheduled' ? 'scheduled-replies' : 'messages'}`,
        body:{text:'@target#1에 물어보세요',...(delivery === 'scheduled' && {scheduled_at:new Date(Date.now()+1000).toISOString()})}};
      links.enqueue(link.id,operation);
      if (targetState === 'legacy') {
        const row = gateway.database.prepare('SELECT payload FROM workspace_delivery WHERE id=?').get(operation.id) as {payload:string};
        const payload = JSON.parse(row.payload);delete payload.body.__desk_request_mentions;
        gateway.database.prepare('UPDATE workspace_delivery SET payload=? WHERE id=?').run(JSON.stringify(payload),operation.id);
      }
      let target = original;
      if (targetState === 'reused') hub.renameProject(original!.project_id,'renamed');
      if (targetState === 'reused' || targetState === 'unbound') target = hub.compose(`@target:${dir} #codex replacement`);
      await links.flush(link.id);
      assert.equal((gateway.database.prepare('SELECT status FROM workspace_delivery WHERE id=?').get(operation.id) as {status:number}).status,202);
      if (delivery === 'scheduled') t.mock.timers.tick(1000);
      const request = hub.requests.request({to:target!.id,text:'delayed gateway question',fromTaskId:asker.id});
      if (targetState === 'unchanged') assert.equal(request.approval_id,null);
      else {assert.equal(request.status,'approval');assert.ok(request.approval_id);}
    });
  }
}

test('channel messages retain an empty gateway mention binding through task creation and queueing', () => {
  const {hub,dir} = setup();
  try {
    const target = hub.compose(`@target:${dir} #codex target`), project = hub.createProject('channel',dir);
    const {channel} = hub.channels.create({name:'mentions',source:'push'});
    const first = hub.sendChannelMessage(channel.id,{project_id:project.id,text:'#codex @target#1에 물어보세요'},[]);
    assert.deepEqual((hub.store.lastEventOf(first.task.id,'user')!.payload as any).request_mentions,[]);
    const request = hub.requests.request({to:target.id,text:'channel question',fromTaskId:first.task.id});
    assert.equal(request.status,'approval');
    hub.resolveApproval(request.approval_id!,false);
    hub.sendChannelMessage(channel.id,{text:'@target#1에 다시 물어보세요'},[]);
    const queued = hub.store.queued({taskId:first.task.id})[0];
    assert.deepEqual(queued.request_mentions,[]);
    hub.sendQueuedNow(first.task.id,queued.id);
    const next = hub.requests.request({to:target.id,text:'queued channel question',fromTaskId:first.task.id});
    assert.equal(next.status,'approval');
  } finally {hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true});}
});

test('non-ASCII project names share the UI case rule and existing collisions remain recoverable by ID', () => {
  const {hub, dir} = setup();
  try {
    const original = hub.createProject('équipe', dir), other = hub.createProject('other', dir);
    assert.equal(hub.store.findProjectByName('ÉQUIPE')?.id, original.id);
    assert.throws(() => hub.renameProject(other.id, 'ÉQUIPE'), {status:409});
    assert.throws(() => hub.createProject('ÉQUIPE', dir), {status:409});
    assert.equal(hub.renameProject(original.id, 'ÉQUIPE').name, 'ÉQUIPE');
    // Old releases permitted this pair. Opening their DB must preserve both records without guessing.
    hub.store.createProject({...other, id:'legacy-conflict', name:'équipe'});
    assert.equal(hub.store.listProjects().length, 3);
    assert.throws(() => hub.store.findProjectByName('ÉQUIPE'), {status:409});
    assert.throws(() => hub.compose('@ÉQUIPE hello'), {status:409});
    assert.equal(hub.renameProject('legacy-conflict', 'recovered').name, 'recovered');
    assert.equal(hub.store.findProjectByName('équipe')?.id, original.id);
  } finally {hub.dispose(); hub.store.database.close(); rmSync(dir, {recursive:true});}
});

test('repeating a request after an inbound agent prompt reuses it; a new user message may ask again', () => {
  const { hub, taskId: target, dir } = started();
  const asker = hub.external.attachExternal({ title: 'asker', summary: '묻는 쪽', cwd: dir });
  hub.addEvent(hub.store.latestSession(asker.id)!.id, asker.id, 'user', { text: '물어봐 주세요' });
  const ask = () => hub.requests.request({ to: target, text: '상태는?', fromTaskId: asker.id });
  const first = ask();
  hub.addEvent(hub.store.latestSession(asker.id)!.id, asker.id, 'user', { text: '다른 에이전트의 질문',
    request: { id: 'inbound', task_id: target, from: 'target', title: 'target' } });
  assert.equal(ask().id, first.id);
  assert.equal(hub.store.pendingApprovals().length, 1);
  hub.resolveApproval(first.approval_id!, false);
  assert.equal(ask().id, first.id, 'a completed retry still belongs to the same user message');
  hub.addEvent(hub.store.latestSession(asker.id)!.id, asker.id, 'user', { text: '다시 물어봐 주세요' });
  assert.notEqual(ask().id, first.id);
  hub.deleteTask(asker.id);
  assert.equal((hub.store.database.prepare('SELECT count(*) AS n FROM request_dedupe').get() as { n: number }).n, 0);
});

test('an attached task without a user message reuses a completed identical request', () => {
  const { hub, taskId: target, dir } = started();
  const asker = hub.external.attachExternal({ title: 'asker', summary: '묻는 쪽', cwd: dir });
  const ask = () => hub.requests.request({ to: target, text: '상태는?', fromTaskId: asker.id });
  const first = ask();
  hub.resolveApproval(first.approval_id!, false);
  assert.equal(ask().id, first.id);
});

test('a context reset does not replay a failed steered request in the new session', () => {
  const { hub, runner, taskId: target, sessionId: oldSession, dir } = started();
  hub.store.updateSession(oldSession, { engine_session_id: 'old-engine' });
  const asker = hub.external.attachExternal({ title: 'asker', summary: '묻는 쪽', cwd: dir });
  const r = hub.requests.request({ to: target, text: '재확인 부탁합니다', fromTaskId: asker.id });
  hub.resolveApproval(r.approval_id!, true);
  assert.equal(hub.store.getRequest(r.id)?.status, 'running');
  assert.equal(hub.resetContext(target, '새 문맥').queued, true);
  hub.addEvent(oldSession, target, 'status', { kind: 'status', state: 'turn_done' });
  runner.say({ type: 'busy', sessionId: oldSession, busy: false });
  const replacement = hub.store.latestSession(target)!;
  assert.notEqual(replacement.id, oldSession);
  assert.equal(hub.store.getRequest(r.id)?.status, 'failed');
  assert.equal(hub.store.queued({ sessionId: replacement.id }).length, 0);
  assert.throws(() => hub.requests.replyRequest(r.id, '오래된 답', 'old-engine'), /답변을 기다리는 질문이 아닙니다/);
});

test('an unanswered steered request fails without using the original final or replaying it', () => {
  const { hub, runner, taskId: target, sessionId, dir } = started();
  const asker = hub.external.attachExternal({ title: 'asker', summary: '묻는 쪽', cwd: dir });
  const r = hub.requests.request({ to: target, text: '독립적으로 답해 주세요', fromTaskId: asker.id });
  hub.resolveApproval(r.approval_id!, true);
  hub.addEvent(sessionId, target, 'assistant', { text: '원래 작업의 최종 응답' });
  hub.addEvent(sessionId, target, 'status', { kind: 'status', state: 'turn_done' });
  const sends = runner.sent.length;
  runner.say({ type: 'busy', sessionId, busy: false });
  assert.equal(hub.store.getRequest(r.id)?.status, 'failed');
  assert.notEqual(hub.store.getRequest(r.id)?.answer, '원래 작업의 최종 응답');
  assert.equal(runner.sent.length, sends);
  assert.equal(hub.store.listEvents(target).filter(e => (e.payload as any).request?.id === r.id).length, 1);
});

test('an independent request with mixed input fails instead of taking an unrelated final', () => {
  const { hub, runner, taskId: target, sessionId, dir } = started();
  runner.say({ type: 'busy', sessionId, busy: false });
  const asker = hub.external.attachExternal({ title: 'asker', summary: '묻는 쪽', cwd: dir });
  const r = hub.requests.request({ to: target, text: '질문', fromTaskId: asker.id });
  hub.resolveApproval(r.approval_id!, true);
  assert.equal(runner.last('send')?.steer, false);
  hub.addEvent(sessionId, target, 'user', { text: '다른 지시', delivery: 'now' });
  hub.addEvent(sessionId, target, 'assistant', { text: '다른 지시의 답' });
  hub.addEvent(sessionId, target, 'status', { kind: 'status', state: 'turn_done' });
  runner.say({ type: 'busy', sessionId, busy: false });
  assert.equal(hub.store.getRequest(r.id)?.status, 'failed');
  assert.notEqual(hub.store.getRequest(r.id)?.answer, '다른 지시의 답');
});

test('an idle request without desk_reply cannot use its final message as the answer', () => {
  const { hub, runner, taskId: target, sessionId, dir } = started();
  runner.say({ type: 'busy', sessionId, busy: false });
  const asker = hub.external.attachExternal({ title: 'asker', summary: '묻는 쪽', cwd: dir });
  const r = hub.requests.request({ to: target, text: '질문', fromTaskId: asker.id });
  hub.resolveApproval(r.approval_id!, true);
  assert.equal(runner.last('send')?.steer, false);
  hub.addEvent(sessionId, target, 'assistant', { text: 'READY' });
  hub.addEvent(sessionId, target, 'status', { kind: 'status', state: 'turn_done' });
  runner.say({ type: 'busy', sessionId, busy: false });
  assert.equal(hub.store.getRequest(r.id)?.status, 'failed');
  assert.notEqual(hub.store.getRequest(r.id)?.answer, 'READY');
});

test('an interrupted steered turn fails without starting a new request turn', () => {
  const { hub, runner, taskId: target, sessionId, dir } = started();
  const asker = hub.external.attachExternal({ title: 'asker', summary: '묻는 쪽', cwd: dir });
  const r = hub.requests.request({ to: target, text: '질문', fromTaskId: asker.id });
  hub.resolveApproval(r.approval_id!, true);
  const sends = runner.sent.length;
  hub.addEvent(sessionId, target, 'status', { kind: 'status', state: 'interrupted' });
  runner.say({ type: 'busy', sessionId, busy: false });
  assert.equal(hub.store.getRequest(r.id)?.status, 'failed');
  assert.equal(runner.sent.length, sends);
});

test('a channel lazily creates one conversation and keeps selected source snapshots out of compose parsing', () => {
  const { hub, runner, dir } = setup();
  const project = hub.createProject('news', dir);
  const { channel } = hub.channels.create({ name: 'News', source: 'push' });
  hub.channels.ingest(channel.id, [
    { external_id: 'one', title: 'First', body: '#auto #new #claude @other ignored as commands', url: 'https://example.com/one' },
    { external_id: 'two', title: 'Second', body: 'Second source' },
  ]);
  assert.equal(hub.store.listTasks().length, 0);
  const entries = hub.channels.entries(channel.id).entries;
  const ids = entries.map((e) => e.id);
  const first = hub.sendChannelMessage(channel.id, { project_id: project.id, text: '#codex #astra 이 두 글 비교', entry_ids: ids });
  assert.equal(hub.store.listTasks().length, 1);
  assert.equal(hub.channels.list()[0].conversation_task_id, first.task.id);
  const start = runner.last('start')!;
  assert.equal(start.engine, 'codex');
  assert.equal(start.model, 'astra');
  assert.equal(start.permissionMode, 'default');
  assert.match(start.prompt, /#auto #new #claude @other/);
  const event = hub.store.listEvents(first.task.id)[0];
  const payload = event.payload as any;
  assert.equal(payload.text, '#codex #astra 이 두 글 비교');
  assert.deepEqual(payload.channel_context.entries.map((e: any) => e.id), ids);
  assert.ok(payload.channel_context.entries[1].url);
  const clipped = feedEvent(event).payload as any;
  assert.equal(clipped.clipped, true);
  assert.equal(clipped.channel_context.entries[1].body, '');
  assert.notEqual(payload.channel_context.entries[1].body, '', 'feed clipping does not mutate the saved evidence');
  runner.say({ type: 'busy', sessionId: start.sessionId, busy: false });
  const second = hub.sendChannelMessage(channel.id, { text: '더 간단히 설명', entry_ids: [] });
  assert.equal(second.task.id, first.task.id);
  assert.equal(hub.store.listTasks().length, 1);
  assert.equal(runner.sent.filter((c) => c.type === 'start').length, 1);
  assert.match(runner.last('send')!.text, /더 간단히 설명/);
});

test('queued channel questions retain their own source versions after edits and immediate promotion', () => {
  const { hub, runner, dir } = setup();
  const project = hub.createProject('news', dir);
  const { channel } = hub.channels.create({ name: 'News', source: 'push' });
  hub.channels.ingest(channel.id, { external_id: 'article', title: '제목', body: 'original' });
  const entryId = hub.channels.entries(channel.id).entries[0].id;
  const first = hub.sendChannelMessage(channel.id, { project_id: project.id, text: '첫 질문', entry_ids: [entryId] });
  const queued = hub.sendChannelMessage(channel.id, { text: '선택 글 요약', entry_ids: [entryId] });
  assert.ok(queued.queued_id);
  const saved = hub.store.queued({ taskId: first.task.id })[0];
  assert.equal(saved.channel_context?.entries[0].body, 'original');
  assert.equal(queued.task.queued[0].channel_entry_count, 1);
  hub.channels.ingest(channel.id, { external_id: 'article', title: '수정됨', body: 'updated #auto #fork' });
  assert.equal(hub.store.queued({ taskId: first.task.id })[0].channel_context?.entries[0].body, 'original');
  hub.sendQueuedNow(first.task.id, queued.queued_id!);
  const send = runner.last('send')!;
  assert.match(send.text, /original/);
  assert.equal(JSON.parse(send.text.split('\n').at(-1)!).entries[0].body, 'original');
  assert.equal(send.steer, true);
  const event = hub.store.listEvents(first.task.id).filter((e) => e.kind === 'user').at(-1)!;
  assert.equal((event.payload as any).channel_context.entries[0].body, 'original');
  assert.equal((event.payload as any).text, '선택 글 요약');
  assert.equal(hub.store.queued({ taskId: first.task.id }).length, 0);
});

test('channel selection rejects other-channel and missing IDs, excessive context and conversation branching without side effects', () => {
  const { hub, dir } = setup();
  const project = hub.createProject('news', dir);
  const a = hub.channels.create({ name: 'A', source: 'push' }).channel;
  const b = hub.channels.create({ name: 'B', source: 'push' }).channel;
  hub.channels.ingest(a.id, { external_id: 'one', body: 'A' });
  hub.channels.ingest(b.id, { external_id: 'one', body: 'B' });
  const aId = hub.channels.entries(a.id).entries[0].id, bId = hub.channels.entries(b.id).entries[0].id;
  for (const input of [
    { text: 'x', entry_ids: [bId] }, { text: 'x', entry_ids: [999999] },
    { text: 'x', entry_ids: Array(CHANNEL_CONTEXT_MAX_ENTRIES + 1).fill(aId) },
    { text: '#fork x', entry_ids: [aId] }, { text: '#new x', entry_ids: [aId] },
    { text: '   ', entry_ids: [aId] }, { text: '#auto', entry_ids: [aId] },
    { text: 'x', entry_ids: null }, { text: 'x', entry_ids: [1.2] },
  ]) assert.throws(() => hub.sendChannelMessage(a.id, { project_id: project.id, ...input } as any));
  assert.equal(hub.store.listTasks().length, 0);
  assert.equal(hub.channels.list()[0].conversation_task_id, null);
  hub.channels.ingest(a.id, Array.from({ length: 5 }, (_, i) => ({ external_id: 'large'+i, body: 'x'.repeat(64 * 1024) })));
  const large = hub.channels.entries(a.id).entries.slice(0, 5).map((entry) => entry.id);
  assert.throws(() => hub.sendChannelMessage(a.id, { project_id: project.id, text: 'large', entry_ids: large }), /너무 큽니다/);
  assert.equal(hub.store.listTasks().length, 0);
  const first = hub.sendChannelMessage(a.id, { project_id: project.id, text: 'x', entry_ids: [aId, aId] });
  assert.equal((hub.store.listEvents(first.task.id)[0].payload as any).channel_context.entries.length, 1);
  assert.throws(() => hub.sendChannelMessage(a.id, { project_id: 'another-project', text: 'x' }), /이미 다른 프로젝트/);
});

test('channel association and queued evidence survive reopening, and deleting the task clears the association', () => {
  const { hub, dir } = setup();
  const path = join(dir, 'persist.db');
  let runner!: FakeRunner;
  const store = new Store(path);
  const persistent = new Hub(store, { skills: hub.skills, runner: (onMessage, onConnection) => (runner = new FakeRunner(onMessage, onConnection)) });
  runner.hello();
  const project = persistent.createProject('news', dir);
  const channel = persistent.channels.create({ name: 'Persist', source: 'push' }).channel;
  persistent.channels.ingest(channel.id, { external_id: 'one', body: 'saved snapshot' });
  const entryId = persistent.channels.entries(channel.id).entries[0].id;
  const first = persistent.sendChannelMessage(channel.id, { project_id: project.id, text: 'first', entry_ids: [entryId] });
  persistent.sendChannelMessage(channel.id, { text: 'second', entry_ids: [entryId] });
  const reopened = new Store(path);
  assert.equal(reopened.getChannel(channel.id)?.conversation_task_id, first.task.id);
  assert.equal(reopened.queued()[0].channel_context?.entries[0].body, 'saved snapshot');
  const notifications: any[] = [];
  persistent.bus.on('message', (message) => notifications.push(message));
  persistent.deleteTask(first.task.id);
  assert.equal(store.getChannel(channel.id)?.conversation_task_id, null);
  assert.ok(notifications.some((m) => m.type === 'channel' && m.channel.id === channel.id && m.channel.conversation_task_id === null));
  assert.equal(store.getChannel(channel.id)?.latest_entry_id, entryId);
  const next = persistent.sendChannelMessage(channel.id, { project_id: project.id, text: 'new conversation', entry_ids: [entryId] });
  assert.notEqual(next.task.id, first.task.id);
  persistent.channels.remove(channel.id);
  assert.ok(store.getTask(next.task.id), 'source deletion preserves the separate conversation and its saved evidence');
  assert.equal((store.listEvents(next.task.id)[0].payload as any).channel_context.entries[0].body, 'saved snapshot');
});

test('a disconnected runner cannot create an orphaned channel conversation', () => {
  const { hub, dir } = setup({ connect: false });
  const project = hub.createProject('news', dir);
  const channel = hub.channels.create({ name: 'News', source: 'push' }).channel;
  assert.throws(() => hub.sendChannelMessage(channel.id, { project_id: project.id, text: '정리해 주세요' }), /runner|러너/i);
  assert.equal(hub.store.listTasks().length, 0);
  assert.equal(hub.channels.list()[0].conversation_task_id, null);
});

test('channel queued sources are delivered in order at turn end, with no new task', () => {
  const { hub, runner, dir } = setup();
  const project = hub.createProject('news', dir);
  const channel = hub.channels.create({ name: 'Queue', source: 'push' }).channel;
  hub.channels.ingest(channel.id, { external_id: 'one', body: 'original evidence' });
  const entryId = hub.channels.entries(channel.id).entries[0].id;
  const first = hub.sendChannelMessage(channel.id, { project_id: project.id, text: 'first' });
  const queued = hub.sendChannelMessage(channel.id, { text: 'second', entry_ids: [entryId] });
  assert.ok(queued.queued_id);
  hub.channels.ingest(channel.id, { external_id: 'one', body: 'edited evidence' });
  runner.say({ type: 'busy', sessionId: runner.last('start')!.sessionId, busy: false });
  assert.equal(runner.last('send')!.steer, false);
  assert.equal(JSON.parse(runner.last('send')!.text.split('\n').at(-1)!).entries[0].body, 'original evidence');
  const event = hub.store.listEvents(first.task.id).filter((event) => event.kind === 'user').at(-1)!;
  assert.equal((event.payload as any).text, 'second');
  assert.equal((event.payload as any).channel_context.entries[0].body, 'original evidence');
  assert.equal(hub.store.listTasks().length, 1);
});

for (const engine of ['codex','claude']) test(`live ${engine} skill steering sends the selected pinned snapshot`,()=>{
  const t=setup();try{
    t.hub.skills.create('parent','fixture');
    const task=t.hub.compose(`@project:${t.dir} #${engine} initial`);
    const session=t.runner.last('start')!;
    t.runner.say({type:'busy',sessionId:session.sessionId,busy:true});
    t.hub.sendMessage(task.id,'#parent 랑 진행을 반복 #now');
    const command=t.runner.last('send')!;
    assert.deepEqual(command.skills,['parent']);assert.equal(command.steer,true);
    assert.deepEqual(command.skillSnapshot?.selected,['parent']);
    assert.ok(command.skillSnapshot?.files.some(file=>file.name==='parent'&&file.path==='SKILL.md'));
    assert.ok(!command.text.includes('[데스크 스킬]'));
    assert.ok(command.text.includes('랑 진행을 반복'));
    const user=t.hub.store.listEvents(task.id).filter(e=>e.kind==='user').at(-1)!;
    assert.equal((user.payload as {text:string}).text,'#parent 랑 진행을 반복 #now');
    t.hub.sendMessage(task.id,'#parent');
    const queued=t.hub.store.queued({taskId:task.id})[0];assert.ok(queued);
    t.hub.sendQueuedNow(task.id,queued.id);
    assert.deepEqual(t.runner.last('send')!.skillSnapshot?.selected,['parent']);
  }finally{t.hub.remotes.close();t.hub.store.database.close();}
});

test('revoking one hub stops only its turn and preserves other hubs queued inputs', async t => {
  const { SharedWorkspace } = await import('../../hub/src/shared-workspace.ts');
  const f=setup();const {hub,runner,dir}=f;
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});});
  const workspace=new SharedWorkspace(hub);
  const a=workspace.grant('A'),b=workspace.grant('B');
  const author=(peerId:string)=>({peerId,ownerId:peerId,ownerName:peerId===a.id?'남무현':'B',fingerprint:'test'});
  const from=<T>(peerId:string,fn:()=>T)=>hub.store.origins.with(author(peerId),fn);
  const task=from(a.id,()=>hub.compose(`@ssh:${dir} first`));
  const id=hub.store.latestSession(task.id)!.id;
  runner.say({type:'busy',sessionId:id,busy:true});
  from(a.id,()=>hub.sendMessage(task.id,'A later'));
  from(b.id,()=>hub.sendMessage(task.id,'#now B later'));
  const bQueue=hub.store.queued({taskId:task.id}).find(q=>q.text.includes('B later'))!;
  assert.throws(()=>from(b.id,()=>hub.sendQueuedNow(task.id,bQueue.id)),/기다려/);
  assert.equal(hub.store.queued({taskId:task.id}).length,2);
  // A network disconnect has no authority to revoke the submitting hub.
  runner.connected=false;
  assert.equal(hub.store.queued({taskId:task.id}).length,2);
  assert.equal(runner.last('close'),undefined);
  runner.connected=true;
  workspace.revoke(a.id);
  assert.equal(runner.last('close')?.sessionId,id);
  assert.deepEqual(hub.store.queued({taskId:task.id}).map(q=>q.id),[bQueue.id]);
  assert.equal(hub.store.origins.stopping(id),true);
  runner.say({type:'closed',sessionId:id,reason:'user',busy:true});
  assert.equal(hub.store.origins.stopping(id),false);
  assert.equal(hub.store.origins.run(id)?.peerId,b.id);
  assert.equal(hub.store.queued({taskId:task.id}).length,0);
  const inputs=hub.store.listEvents(task.id).filter(e=>e.kind==='user');
  assert.equal((inputs[0].payload as any).author.ownerName,'남무현');
  assert.equal((inputs.at(-1)!.payload as any).author.peerId,b.id);
});

test('scheduled inputs keep their original hub despite another hub rearming the timer', async t => {
  const {SharedWorkspace}=await import('../../hub/src/shared-workspace.ts');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date('2026-11-20T00:00:00Z')});
  const {hub,runner,dir,taskId,sessionId}=started();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});});
  const workspace=new SharedWorkspace(hub),a=workspace.grant('A'),b=workspace.grant('B');
  const from=<T>(peerId:string,fn:()=>T)=>hub.store.origins.with({peerId,ownerId:peerId,ownerName:peerId,fingerprint:'test'},fn);
  const at=new Date(Date.now()+2000).toISOString();
  const qa=from(a.id,()=>hub.scheduleReply(taskId,'A scheduled',at));
  const qb=from(b.id,()=>hub.scheduleReply(taskId,'B scheduled',at));
  t.mock.timers.tick(2100);
  assert.equal(hub.store.origins.queued(qa.queued_id)?.peerId,a.id);
  assert.equal(hub.store.origins.queued(qb.queued_id)?.peerId,b.id);
  workspace.revoke(a.id);
  assert.deepEqual(hub.store.queued({taskId}).map(q=>q.id),[qb.queued_id]);
  runner.say({type:'busy',sessionId,busy:false});
  assert.equal(hub.store.origins.run(sessionId)?.peerId,b.id);
});

test('revocation persists while a runner is disconnected and retries close on reconnect', async t => {
  const {SharedWorkspace}=await import('../../hub/src/shared-workspace.ts');
  const {hub,runner,dir}=setup();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});});
  const workspace=new SharedWorkspace(hub),peer=workspace.grant('A');
  const author={peerId:peer.id,ownerId:'owner',ownerName:'A',fingerprint:'test'};
  const task=hub.store.origins.with(author,()=>hub.compose(`@offline:${dir} work`));
  const sessionId=hub.store.latestSession(task.id)!.id;
  runner.say({type:'busy',sessionId,busy:true});runner.connected=false;
  assert.doesNotThrow(()=>workspace.revoke(peer.id));
  assert.equal(hub.store.origins.stopping(sessionId),true);
  assert.equal(runner.last('close'),undefined);
  runner.connected=true;
  hub.revokeInputPeer(peer.id);
  assert.equal(runner.last('close')?.sessionId,sessionId);
  const closes=runner.sent.filter(c=>c.type==='close').length;
  runner.hello([{sessionId,busy:false,approvals:[]}]);
  hub.revokeInputPeer(peer.id);
  assert.equal(runner.sent.filter(c=>c.type==='close').length,closes+1,'an unacknowledged close is resent after hello');
});

test('approving another hubs agent request does not change its author',async t=>{
  const {SharedWorkspace}=await import('../../hub/src/shared-workspace.ts');
  const {hub,runner,dir}=setup();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});});
  const workspace=new SharedWorkspace(hub),a=workspace.grant('A'),b=workspace.grant('B');
  const from=<T>(peerId:string,fn:()=>T)=>hub.store.origins.with({peerId,ownerId:peerId,ownerName:peerId,fingerprint:'test'},fn);
  const target=from(b.id,()=>hub.compose(`@target:${dir} target`));
  const asker=from(a.id,()=>hub.compose(`@asker:${dir} asker`));
  const request=hub.requests.request({to:target.id,text:'question',fromTaskId:asker.id});
  assert.equal(request.status,'approval');
  from(b.id,()=>hub.resolveApproval(request.approval_id!,true));
  assert.equal(hub.store.origins.queued(request.id)?.peerId,a.id);
  const q=hub.store.queued({taskId:target.id})[0];
  assert.equal(hub.store.origins.queued(q.id)?.peerId,a.id);
  workspace.revoke(a.id);
  assert.equal(hub.store.queued({taskId:target.id}).length,0);
  assert.notEqual(runner.last('close')?.sessionId,hub.store.latestSession(target.id)!.id);
});


test('restoring an unattributed input does not inherit the timers revoked author', async t=>{
  const {SharedWorkspace}=await import('../../hub/src/shared-workspace.ts');
  const store=new Store(':memory:');t.after(()=>store.database.close());
  const workspace=new SharedWorkspace(undefined,store),peer=workspace.grant('timer-author');
  store.origins.remember('legacy-input');
  workspace.revoke(peer.id);
  const author={peerId:peer.id,ownerId:peer.id,ownerName:'timer',fingerprint:'test'};
  assert.equal(store.origins.with(author,()=>store.origins.restore('legacy-input',()=>store.origins.current())),undefined);
});


test('a missing closed notification cannot strand other inputs after an idle revoked session disappears',async t=>{
  const {SharedWorkspace}=await import('../../hub/src/shared-workspace.ts');
  const {hub,runner,dir}=setup();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});});
  const workspace=new SharedWorkspace(hub),peer=workspace.grant('A');
  const author={peerId:peer.id,ownerId:peer.id,ownerName:'A',fingerprint:'test'};
  const task=hub.store.origins.with(author,()=>hub.compose(`@closed:${dir} first`));
  const sessionId=hub.store.latestSession(task.id)!.id;
  hub.sendMessage(task.id,'preserve this input');
  workspace.revoke(peer.id);
  runner.say({type:'busy',sessionId,busy:false});
  assert.equal(hub.store.getTask(task.id)?.status,'done');
  assert.equal(hub.store.origins.stopping(sessionId),true);
  assert.equal(hub.store.queued({taskId:task.id}).length,1);
  runner.hello([]);
  assert.equal(hub.store.origins.stopping(sessionId),false);
  assert.equal(hub.store.queued({taskId:task.id}).length,0);
  assert.match(runner.last('start')!.prompt,/preserve this input/);
});

for (const engine of ['claude','agy'] as const) test(`signed result resumes once after ${engine === 'agy' ? 'the AGY turn' : 'Claude background work'} and never grants a new mention`, async () => {
  const {hub,runner,sessionId:target,taskId} = started();
  const origin = hub.createTask(hub.store.getTask(taskId)!.project_id,'묻는 작업','작업','default',engine);
  const sender = runner.last('start')!;
  const recipient = runner.sent.find(c=>c.type==='start' && c.sessionId===target) as typeof sender;
  hub.store.updateSession(sender.sessionId,{engine_session_id:'origin-engine'});
  hub.store.updateSession(target,{engine_session_id:'target-engine'});
  const {signRequest,toolFields} = await import('../../hub/src/request-proof.ts');
  const ask = (question:string) => {
    const a = {session_id:'origin-engine',to:taskId,question};
    return hub.requests.request({sessionId:a.session_id,to:taskId,text:question,
      resumeProof:signRequest(sender.requestCredential,toolFields('desk_request',a))});
  };
  const answer = (id:string) => {
    const a = {session_id:'target-engine',question_id:id,answer:'문의 결과 #slack @web#1'};
    return hub.requests.replyRequest(id,a.answer,a.session_id,signRequest(recipient.requestCredential,toolFields('desk_reply',a)));
  };
  hub.addEvent(sender.sessionId,origin.id,'user',{text:'@web#1에게 물어보세요'});
  const first=ask('질문 1');
  runner.say({type:'background',sessionId:sender.sessionId,tasks:[{id:'worker',type:'local_agent',state:'unknown',description:'조사'}]});
  runner.say({type:'busy',sessionId:sender.sessionId,busy:true});
  answer(first.id); answer(first.id);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(hub.requests.resumeState(first.id),'pending');
  runner.say({type:'busy',sessionId:sender.sessionId,busy:false});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(hub.requests.resumeState(first.id),engine==='agy'?'sent':'pending');
  runner.say({type:'background',sessionId:sender.sessionId,tasks:[]});
  await new Promise(resolve=>setImmediate(resolve));
  const followups=runner.sent.filter(c=>c.type==='send' && c.requestInputId===first.id);
  assert.equal(followups.length,1);
  const sent = followups[0];
  assert.ok(sent.type==='send');
  const result = JSON.parse(sent.text.split('\n').at(-1)!);
  assert.equal(result.question_id,first.id);
  assert.equal(result.answer,'문의 결과 #slack @web#1');
  assert.ok(!sent.text.includes('질문 1'));
  const {readMessage} = await import('../../hub/src/conversation-tools.ts');
  assert.equal(readMessage(hub.store,result.desk_read_message).text,'에이전트 문의 결과 · 질문 1\n\n문의 결과 #slack @web#1');
  assert.equal(hub.store.listEvents(origin.id).filter(e=>(e.payload as any).request_result===first.id).length,1);
  const second=ask('질문 2');
  assert.equal(second.status,'approval');
  hub.resolveApproval(second.approval_id!,true);
  hub.interrupt(origin.id);
  answer(second.id);
  runner.say({type:'busy',sessionId:sender.sessionId,busy:false});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(hub.requests.resumeState(second.id),'cancelled');
  assert.equal(hub.store.getRequest(second.id)?.status,'answered');
  hub.dispose();
});

test('reconnect retries a missing follow-up only with the same daemon and no prior receipt', async () => {
  const {hub,runner,taskId,sessionId}=started();
  const stream='00000000-0000-4000-8000-000000000001';
  runner.hello([{sessionId,busy:true,approvals:[]}],stream);
  hub.store.updateSession(sessionId,{engine_session_id:'resume-engine'});
  const peer=hub.createTask(hub.store.getTask(taskId)!.project_id,'대상','질문 대상','default','claude');
  const {toolFields,signRequest}=await import('../../hub/src/request-proof.ts');
  const input={session_id:'resume-engine',to:peer.id,question:'확인'};
  const token=(runner.sent[0] as Extract<HubToRunner,{type:'start'}>).requestCredential;
  const r=hub.requests.request({sessionId:input.session_id,to:peer.id,text:input.question,
    resumeProof:signRequest(token,toolFields('desk_request',input))});
  hub.resolveApproval(r.approval_id!,false);
  runner.say({type:'busy',sessionId,busy:false});
  await new Promise(resolve=>setImmediate(resolve));
  const count=()=>runner.sent.filter(c=>c.type==='send' && c.requestInputId===r.id).length;
  assert.equal(count(),1);
  const reconnect=(s:string)=>{runner.disconnect();runner.hello([{sessionId,busy:false,approvals:[]}],s);};
  const receipt=(phase:string)=>runner.say({type:'event',sessionId,event:{kind:'status',state:'request_receipt',detail:{id:r.id,phase}}});
  reconnect(stream);
  assert.equal(runner.last('request_probe')?.requestInputId,r.id);
  receipt('missing');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(count(),2);
  reconnect('another-daemon');
  receipt('missing');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(hub.requests.resumeState(r.id),'uncertain');
  receipt('received');
  reconnect(stream);
  receipt('missing');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(hub.requests.resumeState(r.id),'held');
  assert.equal(count(),2);
  hub.dispose();
});

test('subagents are kept apart from the thread, like its events, and end with their session', () => {
  const { hub, runner, taskId, sessionId } = started();
  const published: HubMessage[] = [];
  hub.bus.on('message', (m: HubMessage) => published.push(m));
  assert.equal(runner.last('start')?.subagents, true, 'the hub asks runners for subagent reports');
  const session = hub.store.getSession(sessionId)!;
  // Claude: the background list comes first, then the runner's own report and the conversation.
  runner.say({ type: 'background', sessionId, tasks: [{ id: 'a1', type: 'local_agent', description: '조사', agent: 'general-purpose' }] });
  runner.say({ type: 'subagent', sessionId, subagent: { id: 'a1', type: 'local_agent', description: '조사', agent: 'general-purpose', status: 'running', background: true } });
  runner.say({ type: 'subagent_event', sessionId, subagentId: 'a1', event: { kind: 'user', text: '파일을 찾아 줘' } });
  runner.say({ type: 'subagent_event', sessionId, subagentId: 'a1', event: { kind: 'tool', toolUseId: 't1', name: 'Bash', input: { command: 'x'.repeat(1000) } } });
  runner.say({ type: 'subagent', sessionId, subagent: { id: 'a1', type: 'local_agent', description: '조사', status: 'completed', summary: '찾았습니다' } });
  runner.say({ type: 'background', sessionId, tasks: [] });
  const [a1] = hub.subagents.list(taskId);
  assert.equal(a1.status, 'completed', 'a reported subagent ends as the runner says, not by leaving the list');
  assert.equal(a1.detailed, true);
  assert.equal(a1.summary, '찾았습니다');
  const { events, more } = hub.subagents.events(taskId, sessionId, 'a1');
  assert.deepEqual(events.map((e) => e.kind), ['user', 'tool']);
  assert.equal((events[1].payload as { input: { command: string } }).input.command.length, 1000, 'stored whole');
  assert.equal(more, false);
  const live = published.filter((m) => m.type === 'subagent_event');
  assert.equal(live.length, 2);
  assert.equal((live[1].event.payload as { clipped?: boolean }).clipped, true, 'live copies come cut like thread events');
  assert.ok(!kinds(hub, taskId).includes('tool'), 'nothing lands in the thread');

  // Codex and agy: only the background list says a subagent ran and when it stopped.
  runner.say({ type: 'background', sessionId, tasks: [{ id: 'agent:t2', type: 'agent', description: '검토' }] });
  assert.equal(hub.subagents.list(taskId).find((s) => s.id === 'agent:t2')?.status, 'running');
  runner.say({ type: 'background', sessionId, tasks: [] });
  assert.equal(hub.subagents.list(taskId).find((s) => s.id === 'agent:t2')?.status, 'ended');

  runner.say({ type: 'background', sessionId, tasks: [{ id: 'shell:3', type: 'shell', description: 'npm test', backgroundEvidence: 'native' }] });
  runner.say({ type: 'closed', sessionId });
  assert.equal(hub.subagents.list(taskId).find((s) => s.id === 'shell:3')?.status, 'stopped');
  assert.equal(session.task_id, taskId);

  const api = workspaceApi(hub, 'GET', new URL(`http://x/tasks/${taskId}/subagents`));
  assert.deepEqual(api.body.map((s: { id: string }) => s.id), ['a1', 'agent:t2', 'shell:3']);
  const steps = workspaceApi(hub, 'GET', new URL(`http://x/tasks/${taskId}/subagents/a1/events?session=${sessionId}`));
  assert.equal(steps.body.events.length, 2);
  assert.throws(() => workspaceApi(hub, 'GET', new URL(`http://x/tasks/${taskId}/subagents/a1/events`)), /session/);

  hub.deleteTask(taskId);
  assert.deepEqual(hub.subagents.list(taskId), []);
  assert.equal(hub.subagents.events(taskId, sessionId, 'a1').events.length, 0);
});

test('subagents a runner no longer runs after reconnecting have stopped', () => {
  const { hub, runner, taskId, sessionId } = started();
  runner.say({ type: 'subagent', sessionId, subagent: { id: 'a1', type: 'local_agent', description: '조사', status: 'running' } });
  runner.hello([]);
  assert.equal(hub.subagents.list(taskId)[0].status, 'stopped');
});

test('a finished subagent stays finished while the background list still holds it, and a resumed one keeps where it came from', () => {
  const { hub, runner, taskId, sessionId } = started();
  const report = (id: string, status: 'running' | 'completed', extra = {}) =>
    runner.say({ type: 'subagent', sessionId, subagent: { id, type: 'local_agent', description: id, status, background: true, ...extra } });
  report('a1', 'running', { toolUseId: 'call', agent: 'Explore' });
  report('a1', 'completed');
  // The SDK drops a finished task from the list only when the list changes next.
  runner.say({ type: 'background', sessionId, tasks: [{ id: 'a1', type: 'local_agent', description: 'a1' }, { id: 'b2', type: 'local_agent', description: 'b2' }] });
  runner.say({ type: 'background', sessionId, tasks: [{ id: 'b2', type: 'local_agent', description: 'b2' }] });
  assert.equal(hub.subagents.list(taskId).find((s) => s.id === 'a1')?.status, 'completed');
  // A runner that resumed the session meets it first at a follow-up.
  report('a1', 'running', { toolUseId: 'send' });
  const a1 = hub.subagents.list(taskId).find((s) => s.id === 'a1')!;
  assert.equal(a1.toolUseId, 'call');
  assert.equal(a1.agent, 'Explore');
  // Codex's own "checking" entry is not work.
  runner.say({ type: 'background', sessionId, tasks: [{ id: 'checking', type: 'status', description: '백그라운드 작업 상태 확인 중', state: 'unknown' }] });
  assert.ok(!hub.subagents.list(taskId).some((s) => s.id === 'checking'));
  // Nor agy's running tool calls.
  runner.say({ type: 'background', sessionId, tasks: [{ id: 'tool:1', type: 'tool', description: 'Read' }] });
  assert.ok(!hub.subagents.list(taskId).some((s) => s.id === 'tool:1'));
  // Steps of a subagent never reported are not kept.
  runner.say({ type: 'subagent_event', sessionId, subagentId: 'nobody', event: { kind: 'user', text: 'x' } });
  assert.equal(hub.subagents.events(taskId, sessionId, 'nobody').events.length, 0);
});

test('a subagent the turn waited for has ended when the turn ends, even without its last report', () => {
  const { hub, runner, taskId, sessionId } = started();
  runner.say({ type: 'subagent', sessionId, subagent: { id: 'f1', type: 'local_agent', description: 'fg', status: 'running', background: false } });
  runner.say({ type: 'subagent', sessionId, subagent: { id: 'b1', type: 'local_agent', description: 'bg', status: 'running', background: true } });
  runner.say({ type: 'busy', sessionId, busy: false });
  const status = (id: string) => hub.subagents.list(taskId).find((s) => s.id === id)?.status;
  assert.equal(status('f1'), 'ended');
  assert.equal(status('b1'), 'running');
});


test('a resumed command clears the previous run output in durable subagent storage',()=>{
  const {hub,runner,taskId,sessionId}=started();
  const report=(status:'running'|'completed',output?:string)=>runner.say({type:'subagent',sessionId,subagent:{id:'cmd',type:'local_bash',description:'command',background:true,status,output}});
  report('completed','old output');assert.equal(hub.subagents.list(taskId)[0].output,'old output');
  report('running');report('completed');assert.equal(hub.subagents.list(taskId)[0].output,undefined);
  hub.dispose();
});

test('legacy foreground-looking shell snapshots stay in runtime guards without creating background command history',()=>{
  const {hub,runner,taskId,sessionId}=started();
  const command={id:'command:root:1',type:'shell',description:'old runner foreground'};
  runner.say({type:'background',sessionId,tasks:[command]});
  assert.equal(hub.subagents.list(taskId).length,0);
  runner.say({type:'background',sessionId,tasks:[{...command,backgroundEvidence:'native'}]});
  runner.say({type:'background',sessionId,tasks:[{...command,backgroundEvidence:'native'}]});
  assert.equal(hub.subagents.list(taskId).length,1);
  assert.equal(hub.subagents.list(taskId)[0].status,'running');
  runner.say({type:'background',sessionId,tasks:[]});
  assert.equal(hub.subagents.list(taskId)[0].status,'ended');
  hub.dispose();
});

test('pi settings apply to the next input of existing and resumed conversations, not the active turn', () => {
  const {hub,runner,dir}=setup();
  try {
    runner.engines.add('pi');runner.hello();
    runner.say({type:'hello',runnerId:'fake',host:'test',sessions:[],capabilities:{engines:[...runner.engines],modelCatalogs:{pi:{engine:'pi',updatedAt:new Date().toISOString(),checkedAt:new Date().toISOString(),models:['small','large'].map(id=>({id:'lmstudio/'+id,label:id,efforts:[]}))}}}});
    hub.store.setSetting('pi_model','model:pi:lmstudio/small');
    const task=hub.compose(`@pi:${dir} #pi first`), first=runner.last('start')!;
    assert.equal(first.model,'model:pi:lmstudio/small');
    runner.say({type:'busy',sessionId:first.sessionId,busy:true});
    hub.setSettings({pi:{model:'model:pi:lmstudio/large'}});
    assert.equal(runner.last('set_model'),undefined,'saving never interrupts an active model');
    hub.sendMessage(task.id,'next');
    assert.equal(runner.last('set_model'),undefined,'queued input waits for the active turn');
    runner.say({type:'busy',sessionId:first.sessionId,busy:false});
    assert.equal(runner.last('set_model')?.model,'model:pi:lmstudio/large');
    assert.equal(runner.last('send')?.text,'next');
    const changes=()=>hub.store.listEvents(task.id).filter(e=>e.kind==='status'&&(e.payload as any).state==='model');
    assert.equal(changes().length,1);assert.equal((changes()[0].payload as any).detail.model,'model:pi:lmstudio/large');
    runner.say({type:'engine_session',sessionId:first.sessionId,engineSessionId:'native-conversation'});
    runner.say({type:'closed',sessionId:first.sessionId,busy:false});
    hub.setSettings({pi:{model:'model:pi:lmstudio/small'}});
    hub.sendMessage(task.id,'resume');
    assert.equal(runner.last('start')?.resume,'native-conversation');
    assert.equal(runner.last('start')?.model,'model:pi:lmstudio/small');
    assert.equal(changes().length,2);assert.equal((changes()[1].payload as any).detail.model,'model:pi:lmstudio/small');
  } finally {hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});}
});

for(const operation of ['fork','reset','context-fork'])for(const cleared of [false,true])test(`Pi settings govern ${operation} input (cleared=${cleared})`,()=>{
 const {hub,runner,dir}=setup();
 try {
 runner.engines.add('pi');runner.hello();
 runner.say({type:'hello',runnerId:'fake',host:'test',sessions:[],capabilities:{engines:[...runner.engines],modelCatalogs:{pi:{engine:'pi',updatedAt:new Date().toISOString(),checkedAt:new Date().toISOString(),models:['small','large'].map(id=>({id:'lmstudio/'+id,label:id,efforts:[]}))}}}});
 hub.store.setSetting('pi_model','model:pi:lmstudio/small');
 const task=hub.compose(`@pi:${dir} #pi first`), first=runner.last('start')!;
 runner.say({type:'engine_session',sessionId:first.sessionId,engineSessionId:'native-conversation'});
 runner.say({type:'busy',sessionId:first.sessionId,busy:false});
 hub.setSettings({pi:{model:cleared?null:'model:pi:lmstudio/large'}});
 if(cleared){
  const count=runner.sent.length;
  assert.throws(()=>operation==='fork'?hub.sendMessage(task.id,'#fork next'):operation==='context-fork'?hub.forkContext(task.id,'next'):hub.resetContext(task.id,'next'),/로컬 모델을 먼저 선택/);
  assert.equal(runner.sent.length,count,'invalid settings cannot close or restart the conversation');
  assert.equal(hub.store.latestSession(task.id)?.id,first.sessionId);
  return;
 }
 if(operation==='fork'){hub.sendMessage(task.id,'#fork next');assert.equal(runner.last('start')?.fork,true);}
 else if(operation==='context-fork')hub.forkContext(task.id,'next');
 else hub.resetContext(task.id,'next');
 assert.equal(runner.last('start')?.model,'model:pi:lmstudio/large');
 assert.equal(hub.store.getSession(runner.last('start')!.sessionId)?.model,'model:pi:lmstudio/large');
 if(operation==='fork')assert.equal(hub.store.getSession(first.sessionId)?.model,'model:pi:lmstudio/small');
 }finally{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});}
});

test('Pi effort tags reject new, queued, immediate, fork and resumed input before side effects',()=>{
 const {hub,runner,dir}=setup();
 try{
  runner.engines.add('pi');runner.hello();
  runner.say({type:'hello',runnerId:'fake',host:'test',sessions:[],capabilities:{engines:[...runner.engines],modelCatalogs:{pi:{engine:'pi',checkedAt:new Date().toISOString(),updatedAt:new Date().toISOString(),models:[{id:'lmstudio/small',label:'small',efforts:['low','medium','high']}]}}}});
  hub.store.setSetting('pi_model','model:pi:lmstudio/small');
  for(const tag of ['#low','#medium','#high','#xhigh','#max','#ultra'])assert.throws(()=>hub.compose(`@pi:${dir} #pi ${tag} first`),/설정/);
  const task=hub.compose(`@pi:${dir} #pi first`),session=runner.last('start')!;
  const events=hub.store.listEvents(task.id).length,before=runner.sent.length;
  for(const prefix of ['','#now ','#fork ','#new '])assert.throws(()=>hub.sendMessage(task.id,prefix+'#high next'),/설정/);
  assert.equal(runner.sent.length,before);assert.equal(hub.store.listEvents(task.id).length,events);assert.equal(hub.store.queued().length,0);
  runner.say({type:'closed',sessionId:session.sessionId,busy:false});
  assert.throws(()=>hub.sendMessage(task.id,'#high resume'),/설정/);
 }finally{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});}
});

for (const busy of [false,true]) test(`saving a Pi model resumes retained input once, respecting busy=${busy}`,()=>{
 const {hub,runner,dir}=setup();
 try {
  runner.engines.add('pi');runner.hello();
  const at=new Date().toISOString();
  runner.say({type:'hello',runnerId:'fake',host:'test',sessions:[],capabilities:{engines:[...runner.engines],modelCatalogs:{pi:{engine:'pi',updatedAt:at,checkedAt:at,models:[{id:'lmstudio/small',label:'small',efforts:[]}]}}}});
  hub.setSettings({pi:{model:'model:pi:lmstudio/small'}});
  const task=hub.compose(`@pi:${dir} #pi first`), sessionId=runner.last('start')!.sessionId;
  hub.sendMessage(task.id,'retained');
  hub.setSettings({pi:{model:null}});
  runner.say({type:'busy',sessionId,busy:false});
  assert.equal(hub.store.queued().length,1);assert.equal(runner.last('send'),undefined);
  hub.setSettings({claude:{effort:null}});
  assert.equal(hub.store.queued().length,1);
  if(busy)runner.say({type:'busy',sessionId,busy:true});
  hub.setSettings({pi:{model:'model:pi:lmstudio/small'}});
  if(busy){assert.equal(runner.last('send'),undefined);assert.equal(hub.store.queued().length,1);runner.say({type:'busy',sessionId,busy:false});}
  assert.equal(hub.store.queued().length,0);assert.equal(runner.last('send')?.text,'retained');
  hub.setSettings({pi:{model:'model:pi:lmstudio/small'}});
  assert.equal(runner.sent.filter(c=>c.type==='send').length,1);
 }finally{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});}
});

test('message windows remain bounded around old cards and page every intervening event', () => {
  const { hub, dir } = setup();
  const task = hub.compose(`@links:${dir} first`);
  const initial = hub.store.listEvents(task.id)[0];
  for (let i = 0; i < 1600; i++) hub.addEvent(initial.session_id, task.id, 'assistant', { text: `message ${i}` });
  const read = (query: string) => workspaceApi(hub, 'GET', new URL(`/tasks/${task.id}/events?${query}`, 'http://workspace'));
  // Rejections are thrown, so the shared and split-local readers, which keep only a returned body, keep the status too.
  const rejected = (query: string) => { try { read(query); return 200; } catch (error) { assert.ok(error instanceof HttpError); return error.status; } };
  const all = hub.store.listEvents(task.id, 2000);
  const target = all[20];
  const page = read(`around=${target.id}`);
  assert.equal(page.status, 200);
  assert.ok(page.body.events.length <= 201);
  assert.ok(page.body.events.some((event: { id: number }) => event.id === target.id));
  assert.equal(page.body.newer, true);
  const seen = [...page.body.events];
  let more = page.body.newer;
  while (more) {
    const next = read(`after=${seen.at(-1).id}`);
    assert.ok(next.body.events.length <= 500);
    seen.push(...next.body.events);
    more = next.body.more;
  }
  assert.deepEqual(seen.map(event => event.id), all.map(event => event.id));
  assert.equal(rejected('around=0'), 400);
  assert.equal(rejected('around=99999999'), 404);
  const status = all.find(event => event.kind === 'status');
  if (status) assert.equal(rejected(`around=${status.id}`), 404);
  const other = hub.compose('@links #new other');
  const otherEvent = hub.store.listEvents(other.id)[0];
  assert.equal(rejected(`around=${otherEvent.id}`), 404);
  const note = workspaceApi(hub, 'POST', new URL('/compose', 'http://workspace'), { text: '@links #note memo' }).body;
  assert.equal(note.kind, 'note', JSON.stringify(note));
  const noteEvent = hub.store.addEvent(note.id, note.id, 'user', { text: 'memo', revision: 0 });
  assert.throws(() => workspaceApi(hub, 'GET', new URL(`/tasks/${note.id}/events?around=${noteEvent.id}`, 'http://workspace')), (error: unknown) => error instanceof HttpError && error.status === 404);
  hub.dispose();
  hub.store.database.close();
});

test('async answers resolve individual questions, reserve the queue, and reopen on cancellation', (t) => {
  const { hub, runner, dir, taskId, sessionId } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  const ask = (text: string) => hub.store.addEvent(sessionId, taskId, 'assistant', { text, questions: [{ question: text }] });
  const a = ask('A'), b = ask('B');
  const answer = (event_id: number, text = 'answer') => workspaceApi(hub, 'POST', new URL(`/tasks/${taskId}/async-answers`, 'http://workspace'), { event_id, text });
  assert.deepEqual(hub.taskView(hub.store.getTask(taskId)!).pending_asks?.map(q => q.event_id), [b.id, a.id]);
  assert.equal(answer(a.id).status, 202);
  assert.deepEqual(hub.store.openAsyncQuestions(taskId).map(q => q.event_id), [b.id]);
  assert.equal(hub.taskView(hub.store.getTask(taskId)!).queued[0].async_question_id, a.id);
  assert.throws(() => answer(a.id), (e: unknown) => e instanceof HttpError && e.status === 409 && /대기 중/.test(e.message));
  hub.cancelQueued(taskId, hub.store.queued()[0].id);
  assert.equal(hub.store.openAsyncQuestions(taskId).length, 2);
  assert.equal(answer(a.id).status, 202);
  runner.say({ type: 'busy', sessionId, busy: false });
  assert.equal((hub.store.lastEventOf(taskId, 'user')?.payload as { async_question_id?: number }).async_question_id, a.id);
  assert.match(runner.last('send')!.text, /"question":"A"/);
  assert.doesNotMatch(runner.last('send')!.text, /"question":"B"/);
  assert.match(runner.last('send')!.text, /사용자 답변[\s\S]*answer/);
  assert.equal(hub.taskView(hub.store.getTask(taskId)!).last_user_message_id, hub.store.lastEventOf(taskId, 'user')!.id);
  assert.deepEqual(hub.store.openAsyncQuestions(taskId).map(q => q.event_id), [b.id]);
  assert.throws(() => answer(a.id), (e: unknown) => e instanceof HttpError && e.status === 409);
  assert.throws(() => answer(b.id, '#new diverted'), (e: unknown) => e instanceof HttpError && e.status === 400);
  assert.throws(() => answer(-1), (e: unknown) => e instanceof HttpError && e.status === 400);
  hub.sendMessage(taskId, '#now general followup');
  assert.deepEqual(hub.store.openAsyncQuestions(taskId), []);
});

test('async question indexes migrate old history without changing pending answers', t => {
  const { hub, dir, taskId, sessionId } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  const db = hub.store.database;
  db.exec('DROP INDEX event_async_answers; DROP INDEX event_async_questions');
  const question = (text: string) => hub.store.addEvent(sessionId, taskId, 'assistant', { text, questions: [{ question: text }] });
  const a = question('first'), b = question('second');
  hub.store.addEvent(sessionId, taskId, 'user', { text: 'answer', async_question_id: a.id });
  hub.store.addEvent(sessionId, taskId, 'user', { text: 'request', request: {} });
  for (const kind of ['assistant', 'user']) {
    db.prepare("INSERT INTO event(session_id, task_id, ts, kind, payload_json) VALUES (?, ?, ?, ?, 'broken')")
      .run(sessionId, taskId, new Date().toISOString(), kind);
  }
  const persisted = join(dir, 'old-history.sqlite');
  db.prepare('VACUUM INTO ?').run(persisted);
  const reopened = new Store(persisted);
  try {
    assert.deepEqual(reopened.openAsyncQuestions(taskId).map(q => q.event_id), [b.id]);
    reopened.addEvent(sessionId, taskId, 'user', { text: 'done' });
    assert.deepEqual(reopened.openAsyncQuestions(taskId), []);
  } finally { reopened.database.close(); }
});

test('async answers never consume approval questions and reject another task or old session', (t) => {
  const { hub, runner, dir, taskId, sessionId } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  const question = hub.store.addEvent(sessionId, taskId, 'assistant', { text: 'async', questions: [{ question: 'async' }] });
  const other = hub.compose(`@web:${dir} other`);
  assert.throws(() => hub.answerAsyncQuestion(other.id, question.id, 'wrong task'), (e: unknown) => e instanceof HttpError && e.status === 404);
  runner.say({ type: 'approval_request', sessionId, approvalId: 'separate-question', toolName: 'AskUserQuestion',
    input: { questions: [{ question: 'approval question' }] } });
  hub.answerAsyncQuestion(taskId, question.id, 'async answer');
  assert.equal(runner.last('approval_result'), undefined);
  assert.equal(hub.store.getApproval('separate-question')?.status, 'pending');
  assert.equal(hub.store.queued({ taskId })[0].async_question_id, question.id);
  const persisted = join(dir, 'queued-answer.sqlite');
  hub.store.database.prepare('VACUUM INTO ?').run(persisted);
  const reopened = new Store(persisted);
  try {
    assert.equal(reopened.queued({ taskId })[0].async_question_id, question.id);
    assert.deepEqual(reopened.openAsyncQuestions(taskId), []);
    reopened.dequeue(reopened.queued({ taskId })[0].id);
    assert.equal(reopened.openAsyncQuestions(taskId)[0].event_id, question.id);
  } finally { reopened.database.close(); }
  const oldQuestion = hub.store.addEvent('old-session', taskId, 'assistant', { text: 'old', questions: [{ question: 'old' }] });
  assert.throws(() => hub.answerAsyncQuestion(taskId, oldQuestion.id, 'old answer'), (e: unknown) => e instanceof HttpError && e.status === 404);
});

test('ordinary queued replies reserve preceding async questions by event order and cancellation restores them', (t) => {
  const { hub, runner, dir, taskId, sessionId } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  const ask = (text: string) => hub.store.addEvent(sessionId, taskId, 'assistant', { text, questions: [{ question: text }] });
  const a = ask('A'), b = ask('B');
  hub.sendMessage(taskId, 'ordinary answer');
  const queued = hub.store.queued({ taskId })[0];
  assert.deepEqual(hub.store.openAsyncQuestions(taskId), []);
  assert.throws(() => hub.answerAsyncQuestion(taskId, a.id, 'duplicate'), (e: unknown) => e instanceof HttpError && e.status === 409 && /대기 중/.test(e.message));
  const c = ask('C');
  // Wall-clock ties and backwards timestamps cannot change which questions preceded the reply.
  hub.store.database.prepare('UPDATE event SET ts = ? WHERE id = ?').run(a.ts, c.id);
  assert.deepEqual(hub.store.openAsyncQuestions(taskId).map(q => q.event_id), [c.id]);
  const persisted = join(dir, 'ordinary-queue.sqlite');
  hub.store.database.prepare('VACUUM INTO ?').run(persisted);
  const reopened = new Store(persisted);
  try {
    assert.deepEqual(reopened.openAsyncQuestions(taskId).map(q => q.event_id), [c.id]);
    reopened.dequeue(queued.id);
    assert.deepEqual(reopened.openAsyncQuestions(taskId).map(q => q.event_id), [c.id, b.id, a.id]);
  } finally { reopened.database.close(); }
  hub.sendMessage(taskId, 'second ordinary answer');
  const second = hub.store.queued({ taskId })[1];
  hub.cancelQueued(taskId, queued.id);
  assert.deepEqual(hub.store.openAsyncQuestions(taskId), []);
  hub.cancelQueued(taskId, second.id);
  assert.deepEqual(hub.store.openAsyncQuestions(taskId).map(q => q.event_id), [c.id, b.id, a.id]);
  // System and legacy unmarked queue entries are not ordinary composer replies.
  for (const kind of [undefined, 'handoff', 'reset', 'scheduled'] as const) {
    hub.store.enqueue({ id: `system-${kind}`, task_id: taskId, session_id: sessionId, text: 'system', body: 'system', skills: [], mode: null, created_at: c.ts, kind });
  }
  assert.deepEqual(hub.store.openAsyncQuestions(taskId).map(q => q.event_id), [c.id, b.id, a.id]);
  for (const q of hub.store.queued({ taskId })) hub.store.dequeue(q.id);
  hub.sendMessage(taskId, 'final ordinary answer');
  const d = ask('D');
  assert.deepEqual(hub.store.openAsyncQuestions(taskId).map(q => q.event_id), [d.id]);
  runner.say({ type: 'busy', sessionId, busy: false });
  // Sending the queued reply preserves the same question boundary as its reservation.
  assert.deepEqual(hub.store.openAsyncQuestions(taskId).map(q => q.event_id), [d.id]);
  assert.equal((hub.store.lastEventOf(taskId, 'user')?.payload as { async_question_id?: number }).async_question_id, undefined);
});


test('ordinary queue without async questions still captures its input boundary', (t) => {
  const { hub, dir, taskId } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  hub.sendMessage(taskId, 'no question to reserve');
  assert.equal(hub.store.queued({ taskId })[0].async_question_watermark, hub.store.lastEvent(taskId)!.id);
});


test('delivered agent requests restore the notification input boundary after reload', t => {
  const {hub, dir, taskId, sessionId} = started();
  t.after(() => {hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true});});
  const question = hub.store.addEvent(sessionId, taskId, 'assistant', {text:'old question', questions:[{question:'old question'}]});
  const request = hub.store.addEvent(sessionId, taskId, 'user', {text:'agent request', request:{id:'test-request'}});
  assert.ok(request.id > question.id);
  assert.equal(hub.taskView(hub.store.getTask(taskId)!).last_user_message_id, request.id);
});


test('turn input boundary survives immediate steering and separates the next turn', t => {
  const {hub,runner,dir,taskId,sessionId}=started();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true});});
  const initial=hub.taskView(hub.store.getTask(taskId)!).last_turn_input_id;
  assert.ok(initial);
  hub.sendMessage(taskId,'join #now');
  assert.equal(hub.taskView(hub.store.getTask(taskId)!).last_turn_input_id,initial);
  assert.equal((hub.store.lastEventOf(taskId,'user')!.payload as {continues_turn?:boolean}).continues_turn,true);
  runner.say({type:'busy',sessionId,busy:false});
  hub.sendMessage(taskId,'next #now');
  assert.equal(hub.taskView(hub.store.getTask(taskId)!).last_turn_input_id,hub.store.lastEventOf(taskId,'user')!.id);
  assert.equal((hub.store.lastEventOf(taskId,'user')!.payload as {continues_turn?:boolean}).continues_turn,false);
});

test('general queued replies expose only currently unanswered questions in the current session', t => {
  const {hub,dir,taskId,sessionId}=started();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true});});
  const ask=(text:string)=>hub.store.addEvent(sessionId,taskId,'assistant',{text,questions:[{question:text}]});
  const old=ask('answered');
  hub.store.addEvent(sessionId,taskId,'user',{text:'answer',async_question_id:old.id});
  const current=ask('open');
  hub.sendMessage(taskId,'general queued');
  assert.deepEqual(hub.taskView(hub.store.getTask(taskId)!).queued[0].async_question_ids,[current.id]);
  hub.store.createSession({...hub.store.getSession(sessionId)!,id:'replacement',created_at:'2099-01-01',status:'running'});
  assert.deepEqual(hub.taskView(hub.store.getTask(taskId)!).queued[0].async_question_ids,[]);
  assert.equal(hub.taskView(hub.store.getTask(taskId)!).last_turn_input_id,null);
});


test('runner turn start corrects a stale steering decision before completion, even without an idle transition', async t => {
  const {taskNotificationTransition} = await import('../../web/src/notifyTasks.ts');
  const {hub,runner,dir,taskId,sessionId}=started();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true});});
  const question = hub.store.addEvent(sessionId,taskId,'assistant',{text:'old question',questions:[{question:'old question'}]});
  const answered = hub.store.addEvent(sessionId,taskId,'assistant',{text:'answered question',questions:[{question:'answered question'}]});
  hub.answerAsyncQuestion(taskId,answered.id,'answer #now');
  const input = hub.store.lastEventOf(taskId,'user')!;
  assert.equal(runner.last('send')?.inputEventId,input.id);
  assert.equal((input.payload as {continues_turn:boolean}).continues_turn,true);
  runner.say({type:'busy',sessionId,busy:true,inputEventId:input.id});
  const running=hub.taskView(hub.store.getTask(taskId)!);
  assert.equal(running.last_turn_input_id,input.id);
  assert.deepEqual(running.pending_asks!.map(q=>q.event_id),[question.id]);
  runner.say({type:'busy',sessionId,busy:true,inputEventId:input.id});
  assert.equal(hub.taskView(hub.store.getTask(taskId)!).last_turn_input_id,input.id);
  const before=taskNotificationTransition({...running,last_event:null}).snapshot;
  runner.say({type:'busy',sessionId,busy:false});
  assert.equal(taskNotificationTransition({...hub.taskView(hub.store.getTask(taskId)!),last_event:null},before).done,true);
  assert.equal((hub.store.lastEventOf(taskId,'user')!.payload as {continues_turn:boolean}).continues_turn,false);
});

test('a missing live engine starts a new turn despite stale hub busy state', t => {
  const {hub,runner,dir,taskId,sessionId}=started();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true});});
  runner.has=()=>false;
  hub.sendMessage(taskId,'next #now');
  assert.equal(runner.last('start')?.sessionId,sessionId);
  const input=hub.store.lastEventOf(taskId,'user')!;
  assert.equal((input.payload as {continues_turn:boolean}).continues_turn,false);
  assert.equal(hub.taskView(hub.store.getTask(taskId)!).last_turn_input_id,input.id);
  hub.store.markTurnInput('another-session',input.id);
  assert.equal(hub.taskView(hub.store.getTask(taskId)!).last_turn_input_id,input.id);
});


test('a legacy AGY runner rejects steering before any mode command leaves the hub', t=>{
  const {hub,runner,dir,taskId,sessionId}=started(setup(),'#agy #ask initial');
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true});});
  runner.agySteeringSupported=false;
  const before=runner.sent.length;
  assert.throws(()=>hub.sendMessage(taskId,'update #now #auto'),/AGY 현재 턴/);
  assert.equal(runner.sent.length,before);
  assert.equal(hub.store.getSession(sessionId)?.permission_mode,'default');
  hub.sendMessage(taskId,'ordinary #later');
  const waiting=hub.store.queued({taskId})[0];
  assert.throws(()=>hub.sendQueuedNow(taskId,waiting.id),/AGY 현재 턴/);
  assert.equal(hub.store.queued({taskId})[0].id,waiting.id);
});

test('AGY immediate inputs steer the running turn and task views share one question scan',t=>{
 const {hub,runner,dir,taskId,sessionId}=started(setup(),'#agy initial');
 t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true});});
 hub.sendMessage(taskId,'next #now');
 assert.equal(runner.last('send')!.steer,true);
 assert.equal((hub.store.lastEventOf(taskId,'user')!.payload as {continues_turn:boolean}).continues_turn,true);
 hub.sendMessage(taskId,'queued #later');
 const queued=hub.store.queued({taskId})[0];
 assert.ok(queued);
 hub.sendQueuedNow(taskId,queued.id);
 assert.equal(runner.last('send')!.steer,true);
 assert.equal((hub.store.lastEventOf(taskId,'user')!.payload as {continues_turn:boolean}).continues_turn,true);
 let probes=0;const has=runner.has.bind(runner);runner.has=id=>{probes++;return has(id);};
 hub.addEvent(sessionId,taskId,'user',{text:'ordinary',delivery:'later'});
 assert.equal(probes,1,'only taskView live status probes the runner');
 let scans=0;const read=hub.store.openAsyncQuestions.bind(hub.store);
 hub.store.openAsyncQuestions=(...args)=>{scans++;return read(...args);};
 hub.taskView(hub.store.getTask(taskId)!);assert.equal(scans,1);
 assert.equal(hub.store.lastTurnInputId(taskId,null),null);
});

for (const oldQuestion of [true, false]) test(`agent result resume ${oldQuestion ? 'ignores previous-turn' : 'waits for current-turn'} unanswered questions`, async t => {
  const {hub,runner,sessionId,taskId,dir}=started();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true,force:true});});
  hub.store.updateSession(sessionId,{engine_session_id:'question-resume-engine'});
  const peer=hub.createTask(hub.store.getTask(taskId)!.project_id,'peer','work','default','claude');
  const ask=()=>hub.addEvent(sessionId,taskId,'assistant',{text:'미답 질문',questions:[{title:'질문',options:[]}]});
  const old=oldQuestion ? ask() : undefined;
  hub.addEvent(sessionId,taskId,'user',{text:'다음 입력',async_question_watermark:0});
  const question=old ?? ask();
  const {signRequest,toolFields}=await import('../../hub/src/request-proof.ts');
  const input={session_id:'question-resume-engine',to:peer.id,question:'확인'};
  const token=(runner.sent.find(c=>c.type==='start'&&c.sessionId===sessionId) as Extract<HubToRunner,{type:'start'}>).requestCredential;
  const request=hub.requests.request({sessionId:input.session_id,to:peer.id,text:input.question,resumeProof:signRequest(token,toolFields('desk_request',input))});
  hub.resolveApproval(request.approval_id!,false);
  runner.say({type:'busy',sessionId,busy:false});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(runner.sent.filter(c=>c.type==='send'&&c.requestInputId===request.id).length,oldQuestion ? 1 : 0);
  assert.ok(hub.store.openAsyncQuestions(taskId).some(q=>q.event_id===question.id),'unanswered history is not silently discarded');
});

test('assistant snapshots update one durable event and ignore duplicate or older revisions', t => {
  const {hub, runner, dir, taskId, sessionId} = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, {recursive:true}); });
  assert.equal(runner.last('start')?.assistantStreaming, true);
  const streamId = '11111111-1111-4111-8111-111111111111';
  const messages: HubMessage[] = [];
  hub.bus.on('message', message => messages.push(message));
  const snapshot = (revision:number, text:string, id=streamId) => runner.say({type:'event', sessionId, event:{kind:'assistant', streamId:id, revision, text}});
  snapshot(1, '작업 중');
  const first = hub.store.listEvents(taskId).find(e => e.kind === 'assistant')!;
  runner.say({type:'event', sessionId, event:{kind:'tool', toolUseId:'tool', name:'읽기', input:{}}});
  runner.say({type:'event', sessionId, event:{kind:'assistant', streamId, revision:3, text:'작업을 마쳤습니다', streamComplete:true}});
  snapshot(2, '오래된 응답');
  snapshot(3, '중복 응답');
  const list = hub.store.listEvents(taskId).filter(e => e.kind === 'assistant');
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], {...first, payload:{kind:'assistant', streamId, revision:3, text:'작업을 마쳤습니다', streamComplete:true}});
  assert.equal(messages.filter(m => m.type === 'event' && m.event.kind === 'assistant').length, 1);
  assert.deepEqual(messages.filter(m => m.type === 'event_updated'), [{type:'event_updated', event:list[0]}]);
  snapshot(1, '다음 문단', '22222222-2222-4222-8222-222222222222');
  runner.say({type:'event', sessionId, event:{kind:'assistant', text:'일반 응답'}});
  runner.say({type:'event', sessionId, event:{kind:'assistant', streamId, revision:0, text:'잘못된 응답'}});
  assert.equal(hub.store.listEvents(taskId).filter(e => e.kind === 'assistant').length, 3);
});

test('a reply still being written ends with its session, and a later whole text still replaces it', () => {
  for (const end of ['idle', 'user', 'shutdown', 'lost'] as const) {
    const t = started();
    const streamId = '44444444-4444-4444-8444-444444444444';
    const say = (revision: number, text: string, more = {}) => t.runner.say({type:'event', sessionId: t.sessionId, event:{kind:'assistant', streamId, revision, text, ...more}});
    const reply = () => t.hub.store.listEvents(t.taskId).filter(e => e.kind === 'assistant').map(e => e.payload);
    say(1, '쓰다 만');
    const messages: HubMessage[] = [];
    t.hub.bus.on('message', message => messages.push(message));
    if (end === 'lost') t.runner.hello([]);
    else t.runner.say({type:'closed', sessionId: t.sessionId, reason: end, busy: end !== 'idle'});
    assert.deepEqual(reply(), [{kind:'assistant', streamId, revision:1, text:'쓰다 만', streamComplete:true}], end);
    assert.equal(messages.filter(m => m.type === 'event_updated').length, 1, 'open pages learn of it');
    say(2, '늦은 조각');
    assert.deepEqual(reply(), [{kind:'assistant', streamId, revision:2, text:'늦은 조각', streamComplete:true}], 'kept, and not being written again');
    const next = '55555555-5555-4555-8555-555555555555';
    t.runner.say({type:'event', sessionId: t.sessionId, event:{kind:'assistant', streamId: next, revision:1, text:'처음 온 조각'}});
    assert.deepEqual(reply()[1], {kind:'assistant', streamId: next, revision:1, text:'처음 온 조각', streamComplete:true});
    say(3, '쓰다 만 글의 전체', {streamComplete:true});
    assert.deepEqual(reply()[0], {kind:'assistant', streamId, revision:3, text:'쓰다 만 글의 전체', streamComplete:true});
    if (end === 'lost') {
      t.hub.sendMessage(t.taskId, '이어서');
      t.runner.say({ type: 'busy', sessionId: t.sessionId, busy: true });
      say(4, '이어 보낸 뒤에 온 글');
      assert.deepEqual(reply()[0], {kind:'assistant', streamId, revision:4, text:'이어 보낸 뒤에 온 글', streamComplete:true});
    }
    t.hub.dispose(); t.hub.store.database.close();
  }
});

test('a reply an older hub left open ends once its session is known to be gone, not while it runs', () => {
  const t = setup(), gone = started(t, '끝난 작업'), live = started(t, '도는 작업');
  const ids = [gone, live].map(({taskId, sessionId}) => t.hub.store.addEvent(sessionId, taskId, 'assistant', {kind:'assistant', text:'쓰다 만', streamId:'s', revision:1}).id);
  t.hub.store.database.prepare("UPDATE session SET status='done' WHERE id=?").run(gone.sessionId);
  const writing = () => ids.map(id => t.hub.store.beingWritten(id));
  assert.deepEqual(writing(), [true, true]);
  t.runner.hello([{sessionId: live.sessionId, busy: true, approvals: []}]);
  assert.deepEqual(writing(), [false, true]);
  t.runner.say({type:'event', sessionId: live.sessionId, event:{kind:'status', state:'error', detail:{message:'대기 입력 전달 실패'}}});
  assert.deepEqual(writing(), [false, true], 'an error that does not end the turn');
  t.hub.dispose();
});

test('pieces of a reply change nothing but its text: the task, its questions and requests wait for the whole', () => {
  const t = setup(), target = started(t, '대상 작업'), asker = started(t, '묻는 작업');
  const request = t.hub.requests.request({to: target.taskId, text: '확인해 주세요', fromTaskId: asker.taskId});
  t.runner.say({type:'busy', sessionId: target.sessionId, busy:false});
  t.hub.resolveApproval(request.approval_id!, true);
  t.runner.say({type:'busy', sessionId: target.sessionId, busy:true});
  const streamId = '55555555-5555-4555-8555-555555555555';
  const say = (revision: number, text: string, more = {}) => t.runner.say({type:'event', sessionId: target.sessionId, event:{kind:'assistant', streamId, revision, text, ...more}});
  say(1, '답');
  const messages: HubMessage[] = [], updated = '2026-01-01T00:00:00.000Z';
  t.hub.store.database.prepare('UPDATE task SET updated_at=? WHERE id=?').run(updated, target.taskId);
  t.hub.bus.on('message', message => messages.push(message));
  say(2, '답을 쓰는'); say(3, '답을 쓰는 중');
  assert.deepEqual(messages.map(m => m.type), ['event_updated', 'event_updated']);
  assert.equal(t.hub.store.getTask(target.taskId)!.updated_at, updated);
  assert.equal(t.hub.store.getRequest(request.id)?.status, 'running');
  assert.equal(t.hub.store.openAsyncQuestions(target.taskId).length, 0);
  say(4, '답을 썼습니다', {streamComplete:true, questions:[{title:'방향', options:['왼쪽']}]});
  assert.ok(messages.some(m => m.type === 'task'));
  assert.equal(t.hub.store.openAsyncQuestions(target.taskId).length, 1);
  t.hub.dispose();
});

test('assistant stream lookup survives a fresh hub instance without creating another event', t => {
  const initial = started();
  const {store} = initial.hub;
  const {taskId, sessionId} = initial;
  const streamId = '33333333-3333-4333-8333-333333333333';
  initial.runner.say({type:'event', sessionId, event:{kind:'assistant', streamId, revision:1, text:'시작'}});
  const first = store.listEvents(taskId).find(e => e.kind === 'assistant')!;
  initial.hub.dispose();
  let runner!: FakeRunner;
  const hub = new Hub(store, {skills:new SkillStore(mkdtempSync(join(tmpdir(), 'desk-stream-skills-'))), runner:(message, connection) => runner = new FakeRunner(message, connection)});
  t.after(() => { hub.dispose(); store.database.close(); rmSync(initial.dir, {recursive:true}); });
  runner.hello([{sessionId, busy:true, approvals:[]}]);
  runner.say({type:'event', sessionId, event:{kind:'assistant', streamId, revision:2, text:'완료'}});
  assert.deepEqual(store.listEvents(taskId).filter(e => e.kind === 'assistant'), [{...first, payload:{kind:'assistant', streamId, revision:2, text:'완료'}}]);
});


test('a legacy AGY runner rejects forks before creating a task and ordinary work remains available',t=>{
  const {hub,runner,dir,taskId,sessionId}=started(setup(),'#agy initial');
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true});});
  runner.say({type:'engine_session',sessionId,engineSessionId:'parent-agy'});
  runner.agyForkSupported=false;
  const tasks=hub.store.listTasks().length, events=hub.store.listEvents(taskId).length, sent=runner.sent.length;
  assert.throws(()=>hub.sendMessage(taskId,'#fork child'),/AGY.*#fork.*업데이트/);
  assert.equal(hub.store.listTasks().length,tasks);
  assert.equal(hub.store.listEvents(taskId).length,events);
  assert.equal(runner.sent.length,sent);
  hub.sendMessage(taskId,'ordinary #later');
  assert.equal(hub.store.queued({taskId}).length,1);
  runner.agyForkSupported=true;
  const child=hub.sendMessage(taskId,'#fork child');
  assert.notEqual(child,taskId);
  assert.equal(runner.last('start')?.resume,'parent-agy');
  assert.equal(runner.last('start')?.fork,true);
});

test('an AGY fork without an engine identity never restarts as an empty conversation',t=>{
  const {hub,runner,dir,taskId,sessionId}=started(setup(),'#agy initial');
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true});});
  runner.say({type:'engine_session',sessionId,engineSessionId:'parent-agy'});
  const child=hub.sendMessage(taskId,'#fork child');
  const childSession=hub.store.latestSession(child)!.id;
  runner.say({type:'closed',sessionId:childSession,error:'fork failed before session identity'});
  const sent=runner.sent.length,events=hub.store.listEvents(child).length;
  assert.throws(()=>hub.sendMessage(child,'retry'),/복제가 완료되었는지/);
  assert.equal(runner.sent.length,sent);
  assert.equal(hub.store.listEvents(child).length,events);
  runner.say({type:'engine_session',sessionId:childSession,engineSessionId:'child-agy'});
  hub.sendMessage(child,'resume');
  assert.equal(runner.last('start')?.resume,'child-agy');
  assert.equal(runner.last('start')?.fork,undefined);
});


for(const shutdown of [false,true])test(`unconfirmed AGY forks preserve queued input across ${shutdown?'shutdown':'reconnect'} without poisoning runner messages`,t=>{
  const {hub,runner,dir,taskId,sessionId}=started(setup(),'#agy initial');
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true});});
  runner.say({type:'engine_session',sessionId,engineSessionId:'parent-agy'});
  const child=hub.sendMessage(taskId,'#fork child');
  const childSession=hub.store.latestSession(child)!.id;
  hub.sendMessage(child,'queued follow-up');
  const queued=hub.store.queued({taskId:child})[0];
  assert.ok(queued);
  const before=runner.sent.length;
  if(shutdown)assert.doesNotThrow(()=>runner.say({type:'closed',sessionId:childSession,busy:true,reason:'shutdown'}));
  runner.disconnect();
  assert.doesNotThrow(()=>runner.hello([]));
  assert.equal(hub.store.queued({taskId:child})[0]?.id,queued.id);
  assert.equal(runner.sent.length,before);
  assert.equal(hub.store.listEvents(child).filter(e=>e.kind==='user').length,1,'drain rolls back queued event promotion');
  assert.doesNotThrow(()=>runner.say({type:'busy',sessionId:childSession,busy:false}));
  assert.equal(hub.store.queued({taskId:child})[0]?.id,queued.id);
  runner.say({type:'engine_session',sessionId:childSession,engineSessionId:'child-agy'});
  runner.say({type:'busy',sessionId:childSession,busy:false});
  assert.equal(hub.store.queued({taskId:child}).length,0);
  assert.equal(runner.last('start')?.resume,'child-agy');
});


test('handoff context fork starts fresh and preserves the busy source session, queue and scheduled replies', (t) => {
  const { hub, runner, taskId, sessionId, dir } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  hub.sendMessage(taskId, '#later original follow-up');
  hub.scheduleReply(taskId, 'scheduled follow-up', new Date(Date.now() + 60_000).toISOString());
  const original = hub.store.latestSession(taskId)!;
  const queued = hub.taskView(hub.store.getTask(taskId)!).queued;
  const commands = runner.sent.length;
  const text = '    #fork #auto #new\n\n코드 블록을 그대로 사용하세요.\n';
  const response = workspaceApi(hub, 'POST', new URL(`/tasks/${taskId}/context-fork`, 'http://workspace'), { text });
  assert.equal(response.status, 202);
  const childId = response.body.task_id;
  assert.notEqual(childId, taskId);
  const child = hub.store.latestSession(childId)!;
  const start = runner.last('start')!;
  assert.equal(runner.sent.length, commands + 1, 'only the new session is started');
  assert.equal(start.sessionId, child.id);
  assert.equal(start.prompt, text, 'handoff text and tags are sent literally');
  assert.equal(start.resume, undefined, 'the old native conversation is not resumed');
  assert.equal(start.fork, undefined, 'this does not clone the native conversation');
  assert.equal(start.permissionMode, original.permission_mode);
  assert.equal(start.model, original.model ?? undefined);
  assert.equal(start.effort, original.effort ?? undefined);
  assert.equal(start.cwd, original.cwd);
  assert.equal(child.runner_id, original.runner_id);
  assert.equal(hub.store.getTask(childId)!.project_id, hub.store.getTask(taskId)!.project_id);
  assert.equal(hub.store.latestSession(taskId)!.id, sessionId);
  assert.equal(status(hub, taskId), 'running');
  assert.deepEqual(hub.taskView(hub.store.getTask(taskId)!).queued, queued);
  const input = hub.store.listEvents(childId).find(e => e.kind === 'user')!.payload as any;
  assert.equal(input.handoff, 'reset');
  assert.equal(input.text, text);
  assert.equal(input.forked_from.task_id, taskId);
  assert.ok(kinds(hub, taskId).includes('status:forked'));
  assert.ok(!kinds(hub, taskId).includes('status:context_reset'));
  runner.say({ type: 'busy', sessionId, busy: false });
  assert.equal(runner.last('send')!.sessionId, sessionId);
  assert.equal(runner.last('send')!.text, 'original follow-up');
});

test('handoff fork validates content and source before starting a new task', (t) => {
  const { hub, runner, taskId, sessionId, dir } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  const url = new URL(`/tasks/${taskId}/context-fork`, 'http://workspace');
  const count = runner.sent.length;
  assert.throws(() => workspaceApi(hub, 'POST', url, { text: 1 }), /문자열/);
  assert.throws(() => workspaceApi(hub, 'POST', url, { text: '   ' }), /넘길 내용/);
  hub.store.database.prepare("UPDATE session SET source='external' WHERE id=?").run(sessionId);
  assert.throws(() => workspaceApi(hub, 'POST', url, { text: 'summary' }), /터미널 세션/);
  assert.equal(runner.sent.length, count);
  assert.equal(hub.store.latestSession(taskId)!.id, sessionId);
});

test('the original context reset API still queues and restarts the same task', (t) => {
  const { hub, runner, taskId, sessionId, dir } = started();
  t.after(() => { hub.dispose(); hub.store.database.close(); rmSync(dir, { recursive: true }); });
  const response = workspaceApi(hub, 'POST', new URL(`/tasks/${taskId}/reset`, 'http://workspace'), { text: '정리본' });
  assert.deepEqual(response.body, { queued: true });
  assert.equal(hub.store.latestSession(taskId)!.id, sessionId);
  runner.say({ type: 'busy', sessionId, busy: false });
  const start = runner.last('start')!;
  assert.notEqual(start.sessionId, sessionId);
  assert.equal(hub.store.getSession(start.sessionId)!.task_id, taskId);
  assert.equal(start.prompt, '정리본');
  assert.ok(runner.sent.some(c => c.type === 'close' && c.sessionId === sessionId));
});

test('repeat syntax is bounded, inclusive and ignored in Markdown code',()=>{
  const now=Date.parse('2026-12-22T10:00:00Z');
  for (const [unit,minutes] of Object.entries({m:1,h:60,d:1440,w:10080})) {
    const at=new Date(now+minutes*60000).toISOString();
    assert.deepEqual(parseScheduledReply(`#later {+1${unit}} x`,now),{at,relativeMinutes:minutes,text:'x'});
    assert.deepEqual(parseScheduledReply(`x #repeat {+1${unit}} y`,now),{text:'x y',at,repeat:{every:'+1'+unit}});
  }
  for (const end of ['+1h','2026-12-22 11:00Z']) {
    const at='2026-12-22T11:00:00.000Z';
    assert.deepEqual(parseScheduledReply('#repeat {+1h:~'+end+'} x',now),{at,text:'x',repeat:{every:'+1h',until:at}});
  }
  const day=parseScheduledReply('x #repeat {+1h:~2026-12-22}',new Date(2026,11,22,10).getTime());
  assert.ok(day && 'at' in day);
  assert.equal(day.repeat?.until,new Date(2026,11,22,23,59,59,999).toISOString());
  assert.equal(parseScheduledReply('예시 `#repeat {+1h}`',now),undefined);
  for (const spec of ['+0m','+1h30m','+1s','+1h:0','+1h:~+30m','+1w:~2026-02-30','+1d:~2026-12-22','+999999w:999999']) {
    assert.ok('error' in (parseScheduledReply('#repeat {'+spec+'} x',now)??{}),spec);
  }
  for (const text of ['#repeat x','#repeat(+1m) x','#repeat:+1m x','#repeat {+1h}', '#repeat {+1d} #later {+1m} x'])
    assert.ok('error' in (parseScheduledReply(text,now)??{}));
});

test('repeat waits one interval, queues once while busy, counts deliveries and allows pause and resume',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date('2026-12-22T10:00:00Z')});
  const {hub,runner,dir,taskId,sessionId}=started();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true})});
  const schedule=parseScheduledReply('#repeat {+1m:2} check');
  assert.ok(schedule && 'at' in schedule);
  const url=(suffix:string)=>new URL('/tasks/'+taskId+'/'+suffix,'http://workspace');
  const receipt=workspaceApi(hub,'POST',url('scheduled-replies'),{text:schedule.text,scheduled_at:{at:schedule.at,repeat:schedule.repeat}});
  assert.equal(receipt.status,202);
  const read=()=>hub.store.scheduledReplies(taskId);
  const id=read()[0].id;
  t.mock.timers.tick(59999);
  assert.equal(hub.store.queued().length,0);
  t.mock.timers.tick(1);t.mock.timers.tick(60000);
  assert.deepEqual(hub.store.queued().map(q=>q.text),['check']);
  assert.equal(read()[0].repeat?.sent,1);
  assert.equal(read()[0].scheduled_at,'2026-12-22T10:03:00.000Z');
  assert.equal(workspaceApi(hub,'PUT',url('queue/'+id),{paused:true}).status,200);
  runner.say({type:'busy',sessionId,busy:false});
  assert.equal(runner.last('send')?.text,'check');
  t.mock.timers.tick(180000);
  assert.equal(read()[0].repeat?.paused,true);
  assert.equal(hub.store.queued().length,0);
  assert.equal(workspaceApi(hub,'PUT',url('queue/'+id),{paused:false}).status,200);
  assert.equal(read()[0].scheduled_at,'2026-12-22T10:06:00.000Z');
  t.mock.timers.tick(60000);
  assert.equal(read().length,0);
  assert.equal(hub.store.queued().length,1);
});

test('repeat queues only the latest missed slot and skips the next while pending',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date('2026-12-22T10:00:00Z')});
  const {hub,dir,taskId}=started();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true})});
  const at=new Date(Date.now()+60000).toISOString();
  for(const every of ['+0m','+1s',null])
    assert.throws(()=>hub.scheduleReply(taskId,'bad',{at,repeat:{every}}),/형식/);
  hub.scheduleReply(taskId,'end',{at,repeat:{every:'+1m',until:'2026-12-22T10:05:00.000Z'}});
  t.mock.timers.setTime(Date.now()+245000);t.mock.timers.tick(1);
  assert.deepEqual(hub.store.queued().map(q=>q.text),['end']);
  assert.equal(hub.store.scheduledReplies(taskId)[0].repeat?.sent,1);
  assert.equal(hub.store.scheduledReplies(taskId)[0].scheduled_at,'2026-12-22T10:05:00.000Z');
  t.mock.timers.tick(55000);
  assert.equal(hub.store.scheduledReplies(taskId).length,0);
  assert.deepEqual(hub.store.queued().map(q=>q.text),['end']);
  const series=hub.scheduleReply(taskId,'forever',{at:new Date(Date.now()+60000).toISOString(),repeat:{every:'+1m'}});
  t.mock.timers.tick(60000);
  assert.equal(hub.store.queued().length,2);
  hub.cancelQueued(taskId,series.queued_id);
  t.mock.timers.tick(60000);
  assert.deepEqual(hub.store.queued().map(q=>q.text),['end']);
});

test('repeat edit keeps the original next slot, including a single remaining slot',()=>{
  const at='2026-12-22T11:00:00.000Z';
  const now=Date.parse(at)-1800000;
  assert.deepEqual(parseScheduledReply('#repeat {2026-12-22 11:00:00.000Z+1H:~2026-12-22 11:00:00.000Z} edited',now),
    {at,text:'edited',repeat:{every:'+1h',until:at}});
});

test('repeat skips a slot missed just before hub restart',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date('2026-12-22T10:00:00Z')});
  const {hub,taskId,sessionId,dir}=started();
  const at=new Date(Date.now()+60000).toISOString();
  hub.scheduleReply(taskId,'end',{at,repeat:{every:'+1m',until:at}});
  hub.scheduleReply(taskId,'next',{at,repeat:{every:'+1m',until:'2026-12-22T10:02:00.000Z'}});
  hub.dispose();
  t.mock.timers.tick(119500);
  let runner!:FakeRunner;
  const restarted=new Hub(hub.store,{skills:hub.skills,runner:(a,b)=>runner=new FakeRunner(a,b)});
  t.after(()=>{restarted.dispose();hub.store.database.close();rmSync(dir,{recursive:true})});
  t.mock.timers.tick(100);
  runner.hello([{sessionId,busy:true,approvals:[]}]);
  assert.equal(hub.store.queued().length,0);
  for (let i=0;i<15;i++) t.mock.timers.tick(100);
  assert.equal(hub.store.scheduledReplies(taskId).length,0);
  assert.deepEqual(hub.store.queued().map(q=>q.text),['next']);
});

for (const skew of [0,1,6000,59000,60000,180000]) test('repeat wake on or after last slot delivers only that slot, skew '+skew,t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date('2026-12-22T10:00:00Z')});
  const {hub,runner,taskId,sessionId,dir}=started();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true})});
  hub.scheduleReply(taskId,'last',{at:'2026-12-22T10:01:00.000Z',repeat:{every:'+1m',until:'2026-12-22T10:02:00.000Z'}});
  runner.say({type:'busy',sessionId,busy:false});
  t.mock.timers.setTime(Date.now()+120000+skew);
  t.mock.timers.tick(0);
  const sends=()=>runner.sent.filter(c=>c.type==='send' && c.text==='last').length;
  assert.equal(sends(),1);
  t.mock.timers.tick(1000);
  assert.equal(sends(),1);
  assert.equal(hub.store.scheduledReplies(taskId).length,0);
});

test('repeat late delivery keeps the next slot even if only one second away',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date('2026-12-22T10:00:00Z')});
  const {hub,runner,taskId,sessionId,dir}=started();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true})});
  hub.scheduleReply(taskId,'check',{at:'2026-12-22T10:01:00.000Z',repeat:{every:'+1m',count:2}});
  runner.say({type:'busy',sessionId,busy:false});
  t.mock.timers.setTime(Date.now()+119000);
  t.mock.timers.tick(0);
  assert.equal(runner.last('send')?.text,'check');
  assert.equal(hub.store.scheduledReplies(taskId)[0].scheduled_at,'2026-12-22T10:02:00.000Z');
  runner.say({type:'busy',sessionId,busy:false});
  t.mock.timers.tick(1000);
  assert.equal(runner.sent.filter(c=>c.type==='send' && c.text==='check').length,2);
  assert.equal(hub.store.scheduledReplies(taskId).length,0);
});

test('repeat explicit starts use local dates, inclusive endpoints and preserve explicit edit times',()=>{
  const now=new Date(2026,11,22,10,0,0,123).getTime();
  const iso=(day:number,hour:number)=>new Date(2026,11,day,hour).toISOString();
  const read=(spec:string)=>{
    const r=parseScheduledReply('점검 #repeat {'+spec+'}',now);
    assert.ok(r&&'at' in r,spec);
    return r;
  };
  assert.equal(read('09:00+1h:~18:00').at,iso(23,9));
  assert.equal(read('09:00+1h:~18:00').repeat?.until,iso(23,18));
  assert.equal(read('22:00+1h:~01:00').repeat?.until,iso(23,1));
  assert.equal(read('22:00+1h:~22:00').repeat?.until,iso(22,22));
  assert.equal(read('2026-12-25 09:00+1d:5').at,iso(25,9));
  assert.equal(read('2026-12-25 09:00+1h:~+3h').repeat?.until,iso(25,12));
  assert.equal(read('2026-12-23 09:00+1h:3').at,iso(23,9));
  assert.equal(read('now+30m:~+3h').repeat?.until,new Date(now+10800000).toISOString());
  for(const spec of ['now+1h@2027-01-01 09:00','24:00+1h','09:70+1h','09:00+1h:~24:00','now+0m','now+1h:0']){
    assert.ok('error' in (parseScheduledReply('#repeat {'+spec+'} x',now)??{}),spec);
  }
});

test('repeat now queues once on acceptance even while busy and counts first delivery',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date('2026-12-22T10:00:00Z')});
  const {hub,runner,dir,taskId,sessionId}=started();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true})});
  const parsed=parseScheduledReply('#repeat {now+1m:2} check');
  assert.ok(parsed&&'at' in parsed);
  t.mock.timers.tick(3250);
  const post=(scheduled_at:unknown)=>workspaceApi(hub,'POST',new URL('/tasks/'+taskId+'/scheduled-replies','http://workspace'),{text:'check',scheduled_at});
  assert.equal(post(scheduleTime(parsed)).status,202);
  const read=()=>hub.store.scheduledReplies(taskId);
  assert.deepEqual(hub.store.queued().map(q=>q.text),['check']);
  assert.equal(read()[0].repeat?.sent,1);
  assert.equal(read()[0].scheduled_at,'2026-12-22T10:01:03.250Z');
  t.mock.timers.tick(60000);
  assert.equal(hub.store.queued().length,1);
  runner.say({type:'busy',sessionId,busy:false});
  assert.equal(runner.last('send')?.text,'check');
  t.mock.timers.tick(60000);
  assert.equal(read().length,0);
  assert.equal(hub.store.queued().length,1);
});

test('repeat now resolves a relative end at receipt, one-shot and invalid requests leave no extra series',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date('2026-12-22T10:00:00Z')});
  const {hub,dir,taskId}=started();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true})});
  const parsed=parseScheduledReply('#repeat {now+1h:~+3h} check');
  assert.ok(parsed&&'at' in parsed);
  t.mock.timers.tick(15000);
  hub.scheduleReply(taskId,'check',scheduleTime(parsed));
  assert.equal(hub.store.scheduledReplies(taskId)[0].repeat?.until,'2026-12-22T13:00:15.000Z');
  hub.scheduleReply(taskId,'once',{at:'now',repeat:{every:'+1h',count:1}});
  for(const bad of ['now',{at:'now'},{at:'now',repeat:{every:'+0m'}},{at:'now',repeat:{every:'+1m',until:'2026-12-22T10:00:00.000Z'}}])
    assert.throws(()=>hub.scheduleReply(taskId,'bad',bad));
  assert.deepEqual(hub.store.queued().map(q=>q.text),['check','once']);
  assert.equal(hub.store.scheduledReplies(taskId).length,1);
});

for(const rollback of [0,1000])test('repeat now single occurrence returns a cancellable queued id, clock rollback '+rollback,t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date('2026-12-22T10:00:00Z')});
  const {hub,dir,taskId}=started();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true})});
  t.mock.timers.setTime(Date.now()-rollback);
  const receipt=hub.scheduleReply(taskId,'once',{at:'now',repeat:rollback?{every:'+1h',until:'+1m'}:{every:'+1m',count:1}});
  assert.equal(hub.store.queued().length,1);
  assert.equal(hub.store.scheduledReplies(taskId).length,0);
  hub.cancelQueued(taskId,receipt.queued_id);
  assert.equal(hub.store.queued().length,0);
});

test('repeat preview only uses the actual tag and selects the nearest valid local clock on DST days',()=>{
  const example=parseScheduledReply('#repeat {now+1h:5} 확인 `#repeat {09:00+1h}`',1000);
  assert.ok(example&&'at' in example&&example.immediate&&!example.clockStart);
  const previous=process.env.TZ;
  try{
    process.env.TZ='America/New_York';
    for(const [from,clock,expected] of [
      ['2026-03-08T12:00:00-04:00','02:30','2026-03-09T06:30:00.000Z'],
      ['2026-11-01T01:45:00-04:00','01:30','2026-11-01T06:30:00.000Z']
    ]){
      const parsed=parseScheduledReply('#repeat {'+clock+'+1h} 확인',Date.parse(from));
      assert.ok(parsed&&'at' in parsed&&parsed.clockStart);
      assert.equal(parsed.at,expected);
    }
  }finally{
    if(previous===undefined)delete process.env.TZ;else process.env.TZ=previous;
  }
});

test('repeat catch-up queues once, counts it, and retains the original hourly slots',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date('2026-12-22T10:20:00Z')});
  const {hub,dir,taskId}=started();
  t.after(()=>{hub.dispose();hub.store.database.close();rmSync(dir,{recursive:true})});
  const parsed=parseScheduledReply('#repeat {2026-12-22 09:00Z+1h:3} check');
  assert.ok(parsed&&'at' in parsed);
  hub.scheduleReply(taskId,parsed.text,scheduleTime(parsed));
  assert.deepEqual(hub.store.queued().map(q=>q.text),['check']);
  const series=hub.store.scheduledReplies(taskId)[0];
  assert.equal(series.scheduled_at,'2026-12-22T11:00:00.000Z');
  assert.equal(series.repeat?.sent,1);
  assert.equal(series.repeat?.count,3);
  hub.scheduleReply(taskId,'end',{at:'2026-12-22T09:00:00.000Z',catchUp:true,repeat:{every:'+1h',until:'2026-12-22T12:00:00.000Z'}});
  assert.equal(hub.store.scheduledReplies(taskId)[1].repeat?.until,'2026-12-22T12:00:00.000Z');
  assert.throws(()=>hub.scheduleReply(taskId,'expired',{at:'2026-12-22T09:00:00.000Z',catchUp:true,repeat:{every:'+1h',until:'2026-12-22T10:00:00.000Z'}}));
  hub.scheduleReply(taskId,'once',{at:'2026-12-22T09:00:00.000Z',catchUp:true,repeat:{every:'+1h',count:1}});
  assert.equal(hub.store.scheduledReplies(taskId).length,2);
  assert.equal(hub.store.queued().filter(q=>q.text==='once').length,1);
});

test('repeat catch-up survives restart without replaying its immediate occurrence',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date('2026-12-22T10:20:00Z')});
  const {hub,taskId,sessionId,dir}=started();
  hub.scheduleReply(taskId,'check',{at:'2026-12-22T09:00:00.000Z',catchUp:true,repeat:{every:'+1h',count:3}});
  hub.dispose();
  let runner!:FakeRunner;
  const restarted=new Hub(hub.store,{skills:hub.skills,runner:(a,b)=>runner=new FakeRunner(a,b)});
  t.after(()=>{restarted.dispose();hub.store.database.close();rmSync(dir,{recursive:true})});
  runner.hello([{sessionId,busy:true,approvals:[]}]);
  t.mock.timers.tick(1000);
  assert.equal(hub.store.queued().length,1);
  const series=hub.store.scheduledReplies(taskId)[0];
  assert.equal(series.scheduled_at,'2026-12-22T11:00:00.000Z');
  assert.equal(series.repeat?.sent,1);
});
