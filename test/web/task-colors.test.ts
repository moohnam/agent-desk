import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTaskColors } from '../../web/src/task-colors.ts';

const ids = Array.from({ length: 30 }, (_, i) => `task-${i}`);
test('one column gets thirty distinct slots, including tasks 1 and 8', () => {
  const colors = createTaskColors();
  colors.assign([ids]);
  assert.equal(new Set(ids.map(colors.slot)).size, 30);
  assert.notEqual(colors.slot(ids[0]), colors.slot(ids[7]));
});
test('new posts, reordered columns and combined columns never recolor a task', () => {
  const colors = createTaskColors();
  colors.assign([ids.slice(0, 12), ids.slice(12)]);
  const before = ids.map(colors.slot);
  colors.assign([[...ids].reverse(), [ids[2], ids[2], 'new-task']]);
  assert.deepEqual(ids.map(colors.slot), before);
});
test('assignment persists across reload, including tasks temporarily absent', () => {
  let saved: string | null = null;
  const storage = { getItem: () => saved, setItem: (_: string, value: string) => { saved = value; } };
  const first = createTaskColors(storage);
  first.assign([ids]);
  const second = createTaskColors(storage);
  second.assign([['new']]);
  assert.deepEqual(ids.map(second.slot), ids.map(first.slot));
});
test('new task avoids colors used in every column it joins', () => {
  const colors = createTaskColors();
  colors.assign([ids.slice(0, 10)]);
  colors.assign([[...ids.slice(0, 5), 'new'], [...ids.slice(5, 10), 'new']]);
  assert.ok(!ids.slice(0, 10).map(colors.slot).includes(colors.slot('new')));
});
test('palette exhaustion reuses evenly without changing old assignments', () => {
  const colors = createTaskColors();
  const many = Array.from({ length: 65 }, (_, i) => `many-${i}`);
  colors.assign([many]);
  const counts = new Map<number, number>();
  many.forEach(id => counts.set(colors.slot(id), (counts.get(colors.slot(id)) ?? 0) + 1));
  assert.equal(counts.size, 30);
  assert.ok(Math.max(...counts.values()) - Math.min(...counts.values()) <= 1);
});
test('corrupt or unavailable storage does not prevent color assignment', () => {
  for (const raw of ['invalid', 'null', '[null, ["bad", -1], ["fraction", 1.5], ["large", 30]]']) {
    const colors = createTaskColors({ getItem: () => raw, setItem: () => { throw Error('blocked'); } });
    colors.assign([ids]);
    assert.equal(new Set(ids.map(colors.slot)).size, 30);
  }
});
