import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store, now, type Event } from '../../hub/src/db.ts';
import { Hub } from '../../hub/src/hub.ts';
import { workspaceApi } from '../../hub/src/workspace-api.ts';
import { eventId, mapEvent, scopeId } from '../../web/src/federation.ts';
import { buildPosts, matches, mergeEvents } from '../../web/src/posts.ts';
import type { HubEvent, Post } from '../../web/src/types.ts';

function fixture(t: any) {
  const hub = new Hub(new Store(':memory:'), { runner: () => ({ connected: false, id: 'fake', engines: new Set(), has: () => false, handle() {} }) as any });
  t.after(() => { hub.dispose(); hub.store.database.close(); });
  const task = hub.external.attachExternal({ title: '작업', summary: '시작', cwd: process.cwd(), engine: 'codex' });
  const session = hub.store.latestSession(task.id)!.id;
  const add = (kind: string, payload: object) => hub.store.addEvent(session, task.id, kind as any, payload as any) as Event;
  const feed = (params: Record<string, string>) =>
    workspaceApi(hub, 'GET', new URL(`/feed?${new URLSearchParams(params)}`, 'http://workspace')).body as HubEvent[];
  const count = (params: Record<string, string>) =>
    workspaceApi(hub, 'GET', new URL(`/feed/count?${new URLSearchParams(params)}`, 'http://workspace')).body.posts as number;
  const thread = () => buildPosts(hub.store.listEvents(task.id) as HubEvent[]);
  return { hub, taskId: task.id, add, feed, count, thread };
}
const state = (post?: Post) => post?.resolution && [post.resolution.id, post.resolution.kind, post.resolution.payload.text];
const async = (text: string) => ({ text, questions: [{ title: text, options: ['스테이징', '운영'] }] });

test('search results keep the state each question has in its thread', t => {
  const f = fixture(t);
  const answered = f.hub.external.ask(f.taskId, '배포 대상을 골라 주세요');
  f.hub.external.answerQuestion(answered.id, '스테이징');
  const first = f.add('assistant', async('배포 시점은?'));
  const second = f.add('assistant', async('배포 방식은?'));
  f.add('user', { text: '무중단', async_question_id: second.id });
  f.add('user', { text: '다른 에이전트', request: { id: 'r', task_id: 'x', from: 'x', title: 'x' } });
  f.add('user', { text: '먼저 대기한 말', async_question_watermark: first.id - 1 });
  f.add('user', { text: '내일이요', async_question_watermark: first.id });
  f.add('user', { text: '그다음 말' });
  const open = f.add('assistant', async('배포 알림은?'));
  const pending = f.hub.external.ask(f.taskId, '배포 담당은?');
  const thread = new Map(f.thread().map(p => [p.id, p]));
  assert.deepEqual([first, second, open].map(e => state(thread.get(e.id))?.[2]), ['내일이요', '무중단', undefined]);
  for (const params of [{ q: '배포' }, { q: '배포', kind: 'question,assistant' }, { kind: 'question,assistant' }] as Record<string, string>[]) {
    const events = f.feed(params), posts = buildPosts(events);
    for (const post of posts.filter(p => p.kind === 'question' || p.event.payload.questions))
      assert.deepEqual(state(post), state(thread.get(post.id)), `${JSON.stringify(params)} ${post.event.payload.text}`);
    assert.ok(posts.some(p => p.event.payload.questionId === answered.id && p.resolution));
    assert.ok(events.every(e => e.kind !== 'user'), 'answers are not results of their own');
    assert.equal(posts.length, f.count(params));
  }
  f.hub.external.finishExternal(f.taskId);
  const cancelled = buildPosts(f.feed({ q: '배포' })).find(p => p.event.payload.questionId === pending.id)!;
  assert.equal(cancelled.resolution!.payload.decision, 'cancelled');
});

test('attached answers do not move page boundaries', t => {
  const f = fixture(t), ids: number[] = [];
  for (let i = 0; i < 5; i++) { ids.push(f.add('assistant', async(`배포 ${i}`)).id); f.add('user', { text: '스테이징' }); }
  const found: HubEvent[] = [];
  let before: HubEvent | undefined;
  for (let i = 0; i < 4; i++) {
    const page = f.feed({ q: '배포', limit: '2', edited_order: '1', before_ts: before?.ts ?? '9999-12-31T23:59:59.999Z', cursor_id: String(before?.id ?? Number.MAX_SAFE_INTEGER) });
    assert.ok(page.length <= 2);
    if (!page.length) break;
    found.unshift(...page); before = page[0];
  }
  assert.deepEqual(found.map(e => e.id), ids);
  assert.ok(buildPosts(found).every(p => p.resolution?.payload.text === '스테이징'));
});

test('a shared workspace result maps the attached answer to the same workspace', t => {
  const f = fixture(t), ask = f.add('assistant', async('배포 시점은?')), answer = f.add('user', { text: '내일', async_question_id: ask.id });
  const [event] = f.feed({ q: '배포' }).map(e => mapEvent('peer', 2, e));
  assert.equal(event.resolution!.id, eventId(2, answer.id));
  assert.equal(event.resolution!.task_id, scopeId('peer', f.taskId));
  assert.equal(event.resolution!.payload.async_question_id, event.id);
  assert.equal(buildPosts([event])[0].resolution!.payload.text, '내일');
});

test('attached channel and note bodies stay cut and damaged answers are ignored', t => {
  const f = fixture(t), ask = f.add('assistant', async('배포 시점은?'));
  f.hub.store.database.prepare("INSERT INTO event(session_id,task_id,ts,kind,payload_json) VALUES('s',?,?,'user','broken')").run(f.taskId, now());
  assert.equal(f.feed({ q: '배포' })[0].resolution, undefined);
  f.add('user', { text: '내일', note_context: [{ title: '메모', text: '긴 본문' }] });
  const [event] = f.feed({ q: '배포' });
  assert.equal(event.id, ask.id);
  assert.equal(event.resolution!.payload.note_context[0].text, '');
});

test('a refreshed page settles a question already held, and an older copy does not reopen it', t => {
  const f = fixture(t);
  f.add('assistant', async('배포 시점은?'));
  const held = f.feed({ q: '배포' });
  f.add('user', { text: '내일' });
  const fresh = f.feed({ q: '배포' }), merged = mergeEvents(held, fresh);
  assert.equal(buildPosts(merged)[0].resolution?.payload.text, '내일');
  assert.equal(mergeEvents(merged, held)[0], merged[0]);
  assert.equal(mergeEvents(merged, f.feed({ q: '배포' })), merged, 'nothing new keeps the list');
  assert.ok(matches({ query: '배포' }, buildPosts(merged)[0], undefined));
});
