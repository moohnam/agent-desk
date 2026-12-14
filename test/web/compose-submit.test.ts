import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composeEnterAction } from '../../web/src/composeSubmit.ts';

const enter = (overrides: Partial<KeyboardEvent> = {}) => ({ key: 'Enter', code: 'Enter',
  metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
  isComposing: false, keyCode: 13, defaultPrevented: false, ...overrides }) as KeyboardEvent;

test('Enter sending is opt-in and respects completion and Vim mode boundaries', () => {
  assert.equal(composeEnterAction(enter(), false, true, false), undefined);
  assert.equal(composeEnterAction(enter(), true, true, false), 'send');
  assert.equal(composeEnterAction(enter(), true, true, true), 'complete');
  assert.equal(composeEnterAction(enter({ shiftKey: true }), true, true, true), undefined);
  assert.equal(composeEnterAction(enter({ shiftKey: true }), true, true, false), undefined);
  assert.equal(composeEnterAction(enter({ altKey: true }), true, true, false), undefined);
  assert.equal(composeEnterAction(enter(), true, false, false), undefined);
  assert.equal(composeEnterAction(enter(), true, false, true), undefined);
});

test('explicit send shortcuts retain precedence in either setting and Vim mode', () => {
  for (const enabled of [false, true]) for (const insert of [false, true]) {
    assert.equal(composeEnterAction(enter({ metaKey: true }), enabled, insert, true), 'send');
    assert.equal(composeEnterAction(enter({ ctrlKey: true }), enabled, insert, true), 'send');
  }
});

test('IME and handled Enter never submit or choose a completion', () => {
  for (const overrides of [{ isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }, { key: 'Process' }]) {
    for (const completion of [false, true]) {
      assert.equal(composeEnterAction(enter(overrides), true, true, completion), undefined);
      assert.equal(composeEnterAction(enter({ ...overrides, metaKey: true }), true, true, completion), undefined);
    }
  }
});
