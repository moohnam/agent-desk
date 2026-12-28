import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { mergeTaskEvents } from '../../web/src/posts.ts';
import * as noteEvents from '../../web/src/noteEvents.ts';
import * as searchQuery from '../../shared/search-query.ts';

type Page = { events: ReturnType<typeof event>[]; more: boolean; incremental?: true; moved?: ReturnType<typeof event>[] };

function event(id: number, task = 'a', clipped = false) {
  return { id, task_id: task, kind: 'assistant', payload: { text: String(id), ...(clipped && { clipped: true }) }, ts: '' };
}

function harness() {
  const slots: any[] = [];
  let cursor = 0;
  let effects: (() => void)[] = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimer = 0;
  const requests: { task: string; at: { since?: number; before?: number; after?: number }; signal: AbortSignal; resolve: (page: Page) => void; reject: (error: Error) => void }[] = [];
  const listeners = new Set<(value: ReturnType<typeof event>) => void>();
  const react = {
    useState(initial: any) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], (value: any) => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }];
    },
    useRef(value: any) { const i = cursor++; return slots[i] ??= { current: value }; },
    useCallback(fn: any, deps: any[]) {
      const i = cursor++, old = slots[i];
      if (!old || !deps.every((value, j) => Object.is(value, old.deps[j]))) slots[i] = { deps, fn };
      return slots[i].fn;
    },
    useEffect(fn: () => (() => void) | void, deps: any[]) {
      const i = cursor++, old = slots[i];
      if (old && deps.every((value, j) => Object.is(value, old.deps[j]))) return;
      effects.push(() => { old?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
    },
  };
  const api = { events(task: string, at: { since?: number; before?: number }, signal: AbortSignal) {
    return new Promise<Page>((resolve, reject) => requests.push({ task, at, signal, resolve, reject }));
  } };
  const source = readFileSync(new URL('../../web/src/useHub.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const imports: Record<string, unknown> = {
    react, './api.ts': { api }, './posts.ts': { mergeTaskEvents }, './federation.ts': {},
    './projects.ts': {}, './sharedProjects.ts': {}, './feedCache.ts': {}, './draftRetention.ts': {}, './sourceStream.ts': {}, './noteEvents.ts': noteEvents, './subagents.tsx': {},
    '../../shared/search-query.ts': searchQuery,
  };
  const context = {
    exports: {}, require: (name: string) => { assert.ok(name in imports, `missing ${name}`); return imports[name]; },
    AbortController, setTimeout: (fn: () => void, ms: number) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
  };
  runInNewContext(code, context);
  const useTaskEvents = (context.exports as any).useTaskEvents;
  const onEvent = (fn: (value: ReturnType<typeof event>) => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
  return {
    requests, timers,
    render(task: string | null, reload = 0, since?: number, sourceReload = 0, note = false) {
      cursor = 0;
      const result = useTaskEvents(task, onEvent, since, reload, sourceReload, note);
      const pending = effects; effects = []; pending.forEach(fn => fn());
      return result as { events: ReturnType<typeof event>[]; loaded: boolean; more: boolean; loadEarlier: () => void };
    },
    live(value: ReturnType<typeof event>) { for (const fn of listeners) fn(value); },
    tick() { const next = timers.entries().next().value; assert.ok(next); const [id, timer] = next; timers.delete(id); timer.fn(); },
    unmount() { for (const slot of slots) slot?.cleanup?.(); },
  };
}

const settled = async () => { await Promise.resolve(); await Promise.resolve(); };

test('a note moved into a recent thread page does not skip history before that page', async () => {
  const h = harness();
  const note = (id: number, revision = 0) => ({ ...event(id), kind: 'user', payload: { text: String(id), revision } });
  const render = () => h.render('a', 0, undefined, 0, true);
  try {
    render();
    h.requests[0].resolve({ events: [note(3), note(4)], moved: [note(1, 1)], more: true });
    await settled();
    assert.equal(render().events.map(e => e.id).join(','), '1,3,4');
    render().loadEarlier();
    assert.equal(h.requests[1].at.before, 3);
    h.requests[1].resolve({ events: [note(1, 1), note(2)], more: false });
    await settled();
    assert.equal(render().events.map(e => e.id).join(','), '1,2,3,4');
    assert.equal(render().more, false);
  } finally { h.unmount(); }
});

test('a source reload fills only the open task cursor gap and keeps the existing history visible', async () => {
  const h = harness();
  try {
    h.render('a');
    h.requests[0].resolve({ events: [event(10),event(11)], more: true });
    await settled();
    h.live(event(14));
    h.render('a',0,undefined,1);
    assert.equal(h.render('a',0,undefined,1).loaded,true);
    assert.equal(h.requests[1].at.after,11);
    h.requests[1].resolve({ events:[event(12)],more:true,incremental:true });
    await settled();
    assert.equal(h.requests[2].at.after,12);
    h.requests[2].resolve({ events:[event(13),event(14)],more:false,incremental:true });
    await settled();
    assert.equal(h.render('a',0,undefined,1).events.map(e=>e.id).join(','),'10,11,12,13,14');
    assert.equal(h.render('a',0,undefined,1).more,true);
  } finally { h.unmount(); }
});

test('failed initial history retries and replaces a cut live event with its whole payload', async () => {
  const h = harness();
  h.render('a');
  h.requests[0].reject(new Error('temporary failure'));
  await settled();
  h.live(event(2, 'a', true));
  assert.equal(h.render('a').loaded, false);
  assert.equal(h.timers.size, 2, 'history retry and cut-event hydration are both pending');
  h.tick();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].at.since, 2, 'the first live event bounds a retry before any server read succeeds');
  h.requests[1].resolve({ events: [event(1), event(2)], more: false });
  await settled();
  const result = h.render('a');
  assert.equal(result.loaded, true);
  assert.deepEqual(result.events.map(e => e.id), [1, 2]);
  assert.equal(result.events[1].payload.clipped, undefined);
  h.unmount();
});

test('deleting the first live note during the initial history read does not block an empty thread', async () => {
  const h = harness();
  const note = { ...event(44281), session_id: 'note-session', kind: 'user' as const, payload: { text: 'note', revision: 0 } };
  try {
    h.render('a');
    h.live(note);
    noteEvents.reportNoteChange({ type: 'event_removed', task_id: note.task_id, event_id: note.id });
    h.requests[0].resolve({ events: [], more: false });
    await settled();
    const result = h.render('a');
    assert.equal(result.loaded, true);
    assert.equal(result.events.length, 0);
    assert.equal(h.requests.length, 1);
  } finally { h.unmount(); }
});

test('reconnect fills a gap before a newer live event and preserves earlier paging', async () => {
  const h = harness();
  h.render('a');
  h.requests[0].resolve({ events: [event(10), event(11)], more: true });
  await settled();
  h.render('a').loadEarlier();
  assert.equal(h.requests[1].at.before, 10);
  h.requests[1].resolve({ events: [event(8), event(9)], more: true });
  await settled();
  h.live(event(603));
  h.render('a', 1);
  assert.equal(h.requests[2].at.since, 11, 'the cursor stays at the last successful history read');
  h.requests[2].resolve({ events: Array.from({ length: 593 }, (_, i) => event(i + 11)), more: true });
  await settled();
  const result = h.render('a', 1);
  assert.equal(result.loaded, true);
  assert.equal(result.more, true);
  assert.deepEqual(result.events.slice(0, 4).map(e => e.id), [8, 9, 10, 11]);
  assert.equal(result.events.length, 596, 'the live event and fetched event appear only once');
  result.loadEarlier();
  assert.equal(h.requests[3].at.before, 8, 'paging continues from the oldest retained event');
  h.unmount();
});

test('task switch aborts an old request and cancels its retry timer', async () => {
  const h = harness();
  h.render('a');
  h.requests[0].reject(new Error('temporary failure'));
  await settled();
  assert.equal(h.timers.size, 1);
  h.render('b');
  assert.equal(h.requests[0].signal.aborted, true);
  assert.equal(h.timers.size, 0);
  assert.equal(h.requests[1].task, 'b');
  assert.equal(h.requests[1].at.since, undefined);
  h.requests[1].resolve({ events: [event(5, 'b')], more: false });
  await settled();
  assert.equal(h.render('b').events.map(e => e.task_id).join(','), 'b');
  h.unmount();
});

test('a stale failed reload cannot schedule a retry after a newer reload succeeds', async () => {
  const h = harness();
  h.render('a');
  h.requests[0].resolve({ events: [event(10)], more: false });
  await settled();
  h.render('a', 1);
  h.render('a', 2);
  assert.equal(h.requests[1].signal.aborted, true);
  assert.equal(h.requests[2].at.since, 10);
  h.requests[2].resolve({ events: [event(10), event(11)], more: false });
  await settled();
  h.requests[1].reject(new Error('late failure'));
  await settled();
  assert.equal(h.render('a', 2).events.map(e => e.id).join(','), '10,11');
  assert.equal(h.timers.size, 0);
  h.unmount();
});

test('changing focus within a task does not skip the gap before the focused post', async () => {
  const h = harness();
  h.render('a');
  h.requests[0].resolve({ events: [event(10), event(11)], more: false });
  await settled();
  h.live(event(603));
  h.render('a', 0, 500);
  assert.equal(h.requests[1].at.since, 11);
  h.requests[1].resolve({ events: Array.from({ length: 593 }, (_, i) => event(i + 11)), more: false });
  await settled();
  assert.equal(h.render('a', 0, 500).events.length, 594);
  h.unmount();
});

test('history retries back off to ten seconds with only one pending timer', async () => {
  const h = harness();
  h.render('a');
  for (const delay of [1000, 2000, 4000, 8000, 10000, 10000]) {
    h.requests[h.requests.length - 1].reject(new Error('temporary failure'));
    await settled();
    assert.equal(h.timers.size, 1);
    assert.equal([...h.timers.values()][0].ms, delay);
    h.tick();
  }
  h.unmount();
  assert.equal(h.timers.size, 0);
});

test('first failed read recovers a gap larger than the newest page before advancing its cursor', async () => {
  const h = harness();
  h.render('a');
  h.requests[0].reject(new Error('temporary failure'));
  await settled();
  h.live(event(1));
  h.tick();
  assert.equal(h.requests[1].at.since, 1);
  h.requests[1].resolve({ events: Array.from({ length: 603 }, (_, i) => event(i + 1)), more: false });
  await settled();
  const result = h.render('a');
  assert.equal(result.loaded, true);
  assert.equal(result.more, false);
  assert.equal(result.events.length, 603);
  h.render('a', 1);
  assert.equal(h.requests[2].at.since, 603);
  h.unmount();
});

test('an in-flight first read backfills earlier live events before marking history loaded', async () => {
  const h = harness();
  h.render('a');
  h.live(event(1));
  h.requests[0].resolve({ events: Array.from({ length: 500 }, (_, i) => event(i + 104)), more: true });
  await settled();
  assert.equal(h.requests[1].at.since, 1);
  assert.equal(h.render('a').loaded, false);
  h.requests[1].resolve({ events: Array.from({ length: 603 }, (_, i) => event(i + 1)), more: false });
  await settled();
  const result = h.render('a');
  assert.equal(result.loaded, true);
  assert.equal(result.more, false);
  assert.equal(result.events.length, 603);
  h.unmount();
});

test('a superseded gap backfill cannot overwrite the newer history generation', async () => {
  const h = harness();
  h.render('a');
  h.live(event(1));
  h.requests[0].resolve({ events: Array.from({ length: 500 }, (_, i) => event(i + 104)), more: true });
  await settled();
  assert.equal(h.requests[1].at.since, 1);
  h.render('a', 1);
  assert.equal(h.requests[1].signal.aborted, true);
  assert.equal(h.requests[2].at.since, 1);
  h.requests[2].resolve({ events: Array.from({ length: 603 }, (_, i) => event(i + 1)), more: false });
  await settled();
  h.requests[1].resolve({ events: [event(1)], more: false });
  await settled();
  const result = h.render('a', 1);
  assert.equal(result.loaded, true);
  assert.equal(result.events.length, 603);
  assert.equal(result.more, false);
  h.unmount();
});

test('an incomplete backfill retries without declaring the gapped history loaded', async () => {
  const h = harness();
  h.render('a');
  h.live(event(1));
  const newest = { events: Array.from({ length: 500 }, (_, i) => event(i + 104)), more: true };
  h.requests[0].resolve(newest);
  await settled();
  h.requests[1].resolve(newest);
  await settled();
  assert.equal(h.render('a').loaded, false);
  assert.equal(h.timers.size, 1);
  h.tick();
  assert.equal(h.requests[2].at.since, 1);
  h.requests[2].resolve({ events: Array.from({ length: 603 }, (_, i) => event(i + 1)), more: false });
  await settled();
  assert.equal(h.render('a').events.length, 603);
  h.unmount();
});

test('revisiting a source-scoped task displays only its verified recent events before refreshing', async () => {
  const h = harness();
  const task = 'w:remote:a';
  const eventId = 1_000_000_000_000;
  h.render(task);
  h.requests[0].resolve({ events: [event(eventId + 1, task), event(eventId + 2, task)], more: true });
  await settled();
  h.live(event(eventId + 900, task));
  h.render(task);
  assert.equal(h.render('a').events.length, 0, 'the old task does not flash during a switch');
  assert.equal(h.requests[1].task, 'a');
  assert.equal(h.requests[1].at.since, undefined, 'a native ID does not share the remote task cache');
  const revisited = h.render(task);
  assert.equal(h.requests[2].at.since, eventId + 2, 'unverified live events cannot advance the cached cursor');
  assert.deepEqual(Array.from(revisited.events, e => e.id), [eventId + 1, eventId + 2]);
  assert.equal(revisited.loaded, false);
  assert.equal(h.requests.length, 3);
  h.requests[2].resolve({ events: [event(eventId + 2, task), event(eventId + 3, task)], more: true });
  await settled();
  assert.deepEqual(Array.from(h.render(task).events, e => e.id), [eventId + 1, eventId + 2, eventId + 3]);
  h.unmount();
});

test('an inactive thread retains at most the newest page and can still page through older history', async () => {
  const h = harness();
  h.render('a', 0, 1);
  h.requests[0].resolve({ events: Array.from({ length: 620 }, (_, i) => event(i + 1)), more: false });
  await settled();
  h.render(null);
  const revisited = h.render('a');
  assert.equal(revisited.events.length, 500);
  assert.equal(revisited.events[0].id, 121);
  assert.equal(revisited.more, true);
  h.requests[1].resolve({ events: revisited.events, more: true });
  await settled();
  h.render('a').loadEarlier();
  assert.equal(h.requests[2].at.before, 121);
  h.requests[2].resolve({ events: Array.from({ length: 120 }, (_, i) => event(i + 1)), more: false });
  await settled();
  assert.equal(h.render('a').events.length, 620);
  assert.equal(h.render('a').more, false);
  h.unmount();
});

test('an oversized older event is left on the hub without leaving a hole in cached history', async () => {
  const h = harness();
  const large = event(2);
  large.payload.text = '가'.repeat(1_000_000);
  h.render('a');
  h.requests[0].resolve({ events: [event(1), large, event(3), event(4)], more: false });
  await settled();
  h.render(null);
  const revisited = h.render('a');
  assert.deepEqual(Array.from(revisited.events, e => e.id), [3, 4]);
  assert.equal(revisited.more, true);
  assert.equal(h.requests[1].at.since, 4);
  h.unmount();
});

test('assistant snapshots retain one thread card across delayed history and reconnect recovery', async () => {
  const h = harness();
  const snapshot = (revision:number, text:string, streamComplete?:true) => ({...event(780001), kind:'assistant' as const, session_id:'stream-session', payload:{text, streamId:'66666666-6666-4666-8666-666666666666', revision, ...(streamComplete && {streamComplete})}});
  try {
    h.render('a');
    h.live(snapshot(1, '작성 중'));
    noteEvents.reportNoteChange({type:'event_updated', event:snapshot(3, '실시간 최신 응답')});
    h.requests[0].resolve({events:[snapshot(2, '늦게 온 기록')], more:false});
    await settled();
    assert.deepEqual(Array.from(h.render('a').events, e => e.payload.text), ['실시간 최신 응답']);
    h.render('a', 0, undefined, 1);
    h.requests[1].resolve({events:[], more:false});
    await settled();
    assert.deepEqual(Array.from((h.requests[2].at as {ids:number[]}).ids), [780001]);
    h.requests[2].resolve({events:[snapshot(4, '재접속 후 최종 응답', true)], more:false});
    await settled();
    assert.deepEqual(Array.from(h.render('a', 0, undefined, 1).events, e => e.payload.text), ['재접속 후 최종 응답']);
    h.render('a', 0, undefined, 2);
    h.requests[3].resolve({events:[], more:false});
    await settled();
    assert.equal(h.requests.length, 4, 'completed assistant streams need no ID recovery request');
    noteEvents.reportNoteChange({type:'event_updated', event:snapshot(3, '이전 revision')});
    assert.deepEqual(Array.from(h.render('a', 0, undefined, 2).events, e => e.payload.text), ['재접속 후 최종 응답']);

  } finally { h.unmount(); }
});

test('a thread opened mid-stream shows the final update before its initial history arrives', async () => {
  const h = harness();
  const partial = { ...event(780002), session_id: 's', kind: 'assistant' as const,
    payload: { text: '작성 중', streamId: '66666666-6666-4666-8666-666666666667', revision: 1 } };
  const final = { ...partial, payload: { ...partial.payload, text: '완료', revision: 2, streamComplete: true } };
  try {
    h.render('a');
    noteEvents.reportNoteChange({ type: 'event_updated', event: final });
    assert.deepEqual(Array.from(h.render('a').events, e => e.payload.text), ['완료']);
    h.requests[0].resolve({ events: [partial], more: false });
    await settled();
    assert.deepEqual(Array.from(h.render('a').events, e => e.payload.text), ['완료']);
  } finally { h.unmount(); }
});

test('returning to a stream keeps the earlier cached page and its paging boundary', async () => {
  const h = harness();
  const first = 790100, last = first + 499;
  const partial = { ...event(last), session_id: 's', kind: 'assistant' as const,
    payload: { text: '작성 중', streamId: '66666666-6666-4666-8666-666666666668', revision: 1 } };
  const final = { ...partial, payload: { ...partial.payload, text: '완료', revision: 2, streamComplete: true } };
  try {
    h.render('a');
    h.requests[0].resolve({ events: [...Array.from({ length: 499 }, (_, i) => event(first + i)), partial], more: true });
    await settled();
    h.render(null);
    noteEvents.reportNoteChange({ type: 'event_updated', event: final });
    h.render('a');
    assert.equal(h.requests[1].at.since, last);
    h.requests[1].resolve({ events: [final, ...Array.from({ length: 499 }, (_, i) => event(last + i + 1))], more: true });
    await settled();
    const result = h.render('a');
    assert.equal(result.events.length, 999);
    assert.equal(result.events[499].payload.text, '완료');
    result.loadEarlier();
    assert.equal(h.requests[2].at.before, first);
  } finally { h.unmount(); }
});
