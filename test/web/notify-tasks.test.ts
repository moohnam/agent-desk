import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskNotificationTransition, type TaskNotificationSnapshot, waitedCards } from '../../web/src/notifyTasks.ts';
import type { TaskView } from '../../web/src/types.ts';

const a = { event_id: 10, text: 'A', ts: '2026-12-03T00:00:00Z' };
const b = { ...a, event_id: 20, text: 'B' };
const c = { ...a, event_id: 30, text: 'C' };
function tracker() {
  let before: TaskNotificationSnapshot | undefined;
  return (status: TaskView['status'], pending: typeof a[], legacy = false, last_event: TaskView['last_event'] = null, latestInput = 0) => {
    const task = { status, pending_ask: pending.at(-1) ?? null, ...(!legacy && { pending_asks: pending }), last_event };
    const result = taskNotificationTransition(task, before, latestInput);
    before = result.snapshot;
    assert.deepEqual(task.pending_asks, legacy ? undefined : pending, 'notification tracking preserves unresolved questions');
    return result;
  };
}

test('answering B leaves A pending without notifying A again or suppressing later turn completions', () => {
  for (const legacy of [false, true]) {
    const next = tracker();
    assert.deepEqual(next('idle', [a, b], legacy).asked, []);
    assert.deepEqual(next('running', [a], legacy).asked, []);
    assert.equal(next('idle', [a], legacy).done, true);
    next('running', [a], legacy);
    assert.equal(next('done', [a], legacy).done, true);
  }
});

test('a question newly asked during this turn suppresses completion, including a later state update', () => {
  const next = tracker();
  next('idle', [a]);
  next('running', [a]);
  assert.deepEqual(next('running', [a, b]).asked, [b]);
  assert.equal(next('waiting', [a, b]).done, false);
  assert.equal(next('idle', [a, b]).done, false);
  next('running', [a]);
  const end = next('done', [a, c]);
  assert.deepEqual(end.asked, [c]);
  assert.equal(end.done, false);
});

test('answered new questions do not suppress completion and interrupted tasks remain silent', () => {
  const next = tracker();
  next('idle', [a]);
  next('running', [a, b]);
  assert.equal(next('idle', [a]).done, true);
  next('running', [a]);
  const interrupted = { id: 50, session_id: 's', task_id: 't', ts: a.ts, kind: 'status', payload: { state: 'interrupted' } } as TaskView['last_event'];
  assert.equal(next('idle', [a], false, interrupted).done, false);
});

test('initial sync is silent and an already running question turn remains suppressed', () => {
  const next = tracker();
  const initial = next('running', [a, b]);
  assert.deepEqual(initial.asked, []);
  assert.equal(initial.done, false);
  assert.equal(next('idle', [a, b]).done, false);
});

test('#now user input resets question suppression even while status stays running', () => {
  const next = tracker();
  next('idle', []);
  next('running', []);
  next('running', [a, b]);
  assert.deepEqual(next('running', [a], false, null, 25).asked, []);
  assert.equal(next('idle', [a], false, null, 25).done, true);
});

test('a new question after #now still suppresses completion with batched state updates', () => {
  const next = tracker();
  next('idle', []);
  next('running', [a, b]);
  const end = next('idle', [a, c], false, null, 25);
  assert.deepEqual(end.asked, [c]);
  assert.equal(end.done, false);
});

test('snapshot input boundary survives reload and reconnect without replaying user events', () => {
  const snapshot = (status: TaskView['status'], pending: typeof a[], input: number) => ({status, pending_asks: pending, pending_ask: pending[0] ?? null, last_event: null, last_user_message_id: input});
  const reloaded = taskNotificationTransition(snapshot('running', [a], 25));
  assert.equal(taskNotificationTransition(snapshot('idle', [a], 25), reloaded.snapshot).done, true);
  const disconnected = taskNotificationTransition(snapshot('running', [a,b], 5));
  assert.equal(taskNotificationTransition(snapshot('idle', [a], 25), disconnected.snapshot).done, true);
  const newQuestion = {...a,event_id:40};
  const coalesced = taskNotificationTransition(snapshot('idle', [a,newQuestion], 50), disconnected.snapshot);
  assert.deepEqual(coalesced.asked, [newQuestion]);
  assert.equal(coalesced.done, false, 'a newly notified question does not also emit completion');
});


test('authoritative turn boundary distinguishes immediate inputs from a reconnect gap', () => {
  const snapshot = (status: TaskView['status'], asks: typeof a[], input: number, turn: number) => ({status,pending_ask:asks.at(-1)??null,pending_asks:asks,last_event:null,last_user_message_id:input,last_turn_input_id:turn});
  const before = taskNotificationTransition(snapshot('running', [], 5, 5)).snapshot;
  const immediate = taskNotificationTransition(snapshot('running', [b], 30, 5), before);
  assert.deepEqual(immediate.asked,[b]);
  assert.equal(taskNotificationTransition(snapshot('idle',[b],30,5),immediate.snapshot).done,false);
  const gap = taskNotificationTransition(snapshot('running',[b],30,30),before);
  assert.equal(taskNotificationTransition(snapshot('idle',[b],30,30),gap.snapshot).done,true);
  const reloaded = taskNotificationTransition(snapshot('running',[b],30,30));
  assert.equal(taskNotificationTransition(snapshot('idle',[b],30,30),reloaded.snapshot).done,true);
  const joinedReload = taskNotificationTransition(snapshot('running',[b],30,5));
  assert.equal(taskNotificationTransition(snapshot('idle',[b],30,5),joinedReload.snapshot).done,false);
});

test('a turn that ends on a card from before is told once, and answering the card does not tell it again', () => {
  const step = (status: TaskView['status'], before?: TaskNotificationSnapshot, oldCards = true, last_event: TaskView['last_event'] = null) =>
    taskNotificationTransition({ status, pending_ask: null, pending_asks: [], last_event }, before, 0, oldCards);
  const running = step('running', step('waiting').snapshot).snapshot;
  const end = step('waiting', running);
  assert.equal(end.done, true);
  assert.equal(step('waiting', end.snapshot).done, false);
  assert.equal(step('done', step('waiting', end.snapshot).snapshot, false).done, false, 'the card was answered');
  assert.equal(step('done', step('running', end.snapshot).snapshot, false).done, true, 'the next turn is told');
  assert.equal(step('waiting', running, false).done, false, 'a new approval is told as one');
});

test('a card is one from before only once its task has waited on it', () => {
  const card = [{ id: 'card', task_id: 'task' }], look = (status: string, before?: Set<string>) => waitedCards(card, () => status, before);
  const arrived = look('running', new Set());
  assert.deepEqual([...arrived], [], 'its approval came before its task turned to waiting');
  assert.deepEqual([...look('running', look('waiting', arrived))], ['card']);
  assert.deepEqual([...look('running')], ['card'], 'there at the first look');
});
