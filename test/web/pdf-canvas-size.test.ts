import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pdfCanvasSize } from '../../web/src/pdfCanvasSize.ts';

test('PDF bitmap dimensions fit the page and zoom without exceeding backing-store limits', () => {
  assert.deepEqual(pdfCanvasSize(400, 200, 1), {width:400, height:200});
  assert.deepEqual(pdfCanvasSize(400, 200, 3), {width:800, height:400});
  assert.deepEqual(pdfCanvasSize(12000, 12000, 2), {width:4096, height:4096});
  assert.deepEqual(pdfCanvasSize(12000, 300, 2), {width:8192, height:204});
  assert.deepEqual(pdfCanvasSize(300, 12000, 2), {width:204, height:8192});
  assert.deepEqual(pdfCanvasSize(1, 1e80, 1), {width:1, height:8192});
  for (const value of [0, -1, Infinity, NaN]) {
    assert.throws(() => pdfCanvasSize(value, 200, 2), /페이지 크기/);
    assert.throws(() => pdfCanvasSize(400, value, 2), /페이지 크기/);
  }
});
