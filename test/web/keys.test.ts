import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listenForDeckKeys, type DeckHandlers, holdsImeEscape, nextMineIndex, nextTaskIndex, nextUserIndex, onResponseQueueKey, releaseImeEscape, replyTaskId, startEscapeStroke } from '../../web/src/keys.ts';
import type { Approval, Post } from '../../web/src/types.ts';

/** Posts from a spec like 'a:u a:x b:x b:u': task letter and kind (u: the user's, else the agent's). */
const posts = (spec: string) => spec.split(' ').map((s, id) => {
  const [taskId, k] = s.split(':');
  return { id, taskId, kind: k === 'u' ? 'user' : 'assistant' } as Post;
});

test('an IME Escape keyup holds only the immediate duplicate and allows later Escape presses', () => {
  const key = (name: string, timeStamp: number) => ({ key: name, code: 'Escape', timeStamp } as KeyboardEvent);
  const first = startEscapeStroke(key('Escape', 0));
  assert.equal(holdsImeEscape(first, key('Escape', 1)), true);
  assert.equal(holdsImeEscape(first, key('Escape', 1001)), false);
  const held = releaseImeEscape(first, key('Process', 10));
  assert.equal(holdsImeEscape(held, key('Escape', 11)), true);
  assert.equal(holdsImeEscape(held, key('Escape', 100)), false);
  assert.equal(holdsImeEscape(releaseImeEscape(held, key('Escape', 12)), key('Escape', 13)), false);
});

test('r can target a thread or single-task column without selecting a post', () => {
  assert.equal(replyTaskId(undefined, null, ['task-1']), 'task-1');
  assert.equal(replyTaskId(undefined, 'thread-task'), 'thread-task');
  assert.equal(replyTaskId(posts('picked:u')[0], null, ['task-1']), 'picked');
  assert.equal(replyTaskId(undefined, null, ['task-1', 'task-2']), null);
  assert.equal(replyTaskId(undefined, null), null);
});

test('r on a mixed column uses its newest post unless a post is selected', () => {
  const [newest, selected] = posts('newest:x selected:u');
  assert.equal(replyTaskId(undefined, null, undefined, newest), 'newest');
  assert.equal(replyTaskId(undefined, null, ['a', 'b'], newest), 'newest');
  assert.equal(replyTaskId(selected, null, undefined, newest), 'selected');
  assert.equal(replyTaskId(undefined, 'thread-task', undefined, newest), 'thread-task');
  assert.equal(replyTaskId(undefined, null, ['column-task'], newest), 'column-task');
});

test('J / K go to the first post of the next / previous run of another task', () => {
  const p = posts('a:u a:x b:x b:x a:x c:u');
  assert.equal(nextTaskIndex(p, 0, 1), 2);
  assert.equal(nextTaskIndex(p, 2, 1), 4);
  assert.equal(nextTaskIndex(p, 3, -1), 0, 'up lands on the top of the run above');
  assert.equal(nextTaskIndex(p, 5, 1), 5, 'past the end stays at the last post');
  assert.equal(nextTaskIndex(p, -1, 1), 0, 'with nothing selected, the first post');
});

test('in a thread J / K step between the user\'s own posts', () => {
  const p = posts('a:u a:x a:x a:u a:x');
  assert.equal(nextUserIndex(p, 0, 1), 3);
  assert.equal(nextUserIndex(p, 3, 1), null);
  assert.equal(nextUserIndex(p, -1, -1), 3);
});

test('Ctrl+Shift J / K land on the topmost instruction of each task run', () => {
  const p = posts('a:u a:u a:x b:x c:x c:u');
  assert.equal(nextMineIndex(p, -1, 1), 0);
  assert.equal(nextMineIndex(p, 0, 1), 5, "a run's later instruction and a run without one are passed over");
  assert.equal(nextMineIndex(p, 5, 1), null);
  assert.equal(nextMineIndex(p, 5, -1), 0);
});

test('queue shortcuts use only the full queue first item as refreshes change its order', () => {
  const first = { kind: 'approval', approval: { id: 'other-location', tool_name: 'Bash' } as Approval };
  const second = { kind: 'approval', approval: { id: 'visible-location', tool_name: 'Bash' } as Approval };
  const calls: string[] = [];
  const actions = {
    allow: (approval: Approval) => calls.push(`allow:${approval.id}`),
    deny: (approval: Approval) => calls.push(`deny:${approval.id}`),
    open: (item: typeof first) => calls.push(`open:${item.approval.id}`),
    hint: (message: string) => calls.push(message),
  };
  assert.equal(onResponseQueueKey('y', [first, second], actions), true);
  assert.equal(onResponseQueueKey('n', [first, second], actions), true);
  assert.equal(onResponseQueueKey('Enter', [first, second], actions), true);
  onResponseQueueKey('y', [second, first], actions);
  onResponseQueueKey('y', [second], actions);
  assert.deepEqual(calls, ['allow:other-location', 'deny:other-location', 'open:other-location', 'allow:visible-location', 'allow:visible-location']);
});

test('empty queue and removed queue navigation consume keys without invoking deck actions', () => {
  const unexpected = () => assert.fail('empty queue or navigation must not invoke an action');
  for (const queue of [[], [{ kind: 'approval', approval: { tool_name: 'Bash' } as Approval }]]) {
    const keys = queue.length ? ['j', 'k', 'ArrowDown', 'ArrowUp'] : ['y', 'n', 'Enter', 'j', 'k', 'ArrowDown', 'ArrowUp'];
    for (const key of keys) assert.equal(onResponseQueueKey(key, queue, { allow: unexpected, deny: unexpected, open: unexpected, hint: unexpected }), true);
  }
  assert.equal(onResponseQueueKey('a', [], { allow: unexpected, deny: unexpected, open: unexpected, hint: unexpected }), false);
});

test('queue y/n never approve questions or workspace requests, while Enter opens the same first item', () => {
  const cases = [
    { kind: 'question' }, { kind: 'ask' }, { kind: 'workspace' },
    { kind: 'approval', approval: { tool_name: 'AskUserQuestion' } as Approval },
  ];
  for (const item of cases) {
    const hints: string[] = [], opened: unknown[] = [];
    const unexpected = () => assert.fail('questions require an explicit answer');
    const actions = { allow: unexpected, deny: unexpected, open: (value: typeof item) => opened.push(value), hint: (message: string) => hints.push(message) };
    onResponseQueueKey('y', [item], actions);
    onResponseQueueKey('n', [item], actions);
    onResponseQueueKey('Enter', [item], actions);
    assert.equal(hints.length, 2);
    assert.ok(hints.every(message => message.includes('Enter')));
    assert.deepEqual(opened, [item]);
  }
});

test('deck listeners act on the last committed target and detach cleanly on remount',()=>{
  const target=new EventTarget();
  const seen:string[]=[];
  const state=(id:string)=>({onKey:()=>seen.push(id),onDocumentKey:()=>seen.push('doc-'+id)});
  const handlers:{current:DeckHandlers|null}={current:state('A')};
  const mount=()=>listenForDeckKeys(target as Window,handlers);
  const send=()=>{target.dispatchEvent(new Event('keydown'));target.dispatchEvent(new Event('message'));};
  const stop=mount();
  const next=state('B');
  send();handlers.current=next;send();
  stop();send();
  handlers.current=state('C');const cleanup=mount();send();cleanup();
  assert.deepEqual(seen,['A','doc-A','B','doc-B','C','doc-C']);
});
