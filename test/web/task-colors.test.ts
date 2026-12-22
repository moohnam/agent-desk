import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskColor } from '../../web/src/task-colors.ts';

test('fixed ID colors are independent of lookup order and neighboring tasks', () => {
  assert.equal(taskColor('task-b'), 'var(--task-9)');
  for (let i = 0; i < 100; i++) taskColor(`task-${i}`);
  assert.equal(taskColor('task-b'), 'var(--task-9)');
});
test('all IDs map into thirty theme slots, including source-qualified and unicode IDs', () => {
  for (const id of ['', '작업😀', 'w:remote:task', ...Array.from({length:1000}, (_,i)=>`task-${i}`)]) {
    const slot=Number(taskColor(id).match(/--task-(\d+)/)![1]);
    assert.ok(slot>=1 && slot<=30);
  }
});
test('saved assignments are never read or written', () => {
  const old=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,get(){throw Error('storage accessed');}});
  try { assert.equal(taskColor('unseen-id'), 'var(--task-13)'); }
  finally { if(old) Object.defineProperty(globalThis,'localStorage',old); else Reflect.deleteProperty(globalThis,'localStorage'); }
});
