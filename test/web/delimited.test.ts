import test from 'node:test';
import assert from 'node:assert/strict';
import { delimitedRows } from '../../web/src/delimited.ts';

test('CSV preserves identifiers, escaped quotes, empty cells and embedded CRLF', () => {
  assert.deepEqual(delimitedRows('\uFEFFid,name,last\r\n003,"a,""b""\r\nc",\r\n', ','), [
    ['id','name','last'], ['003','a,"b"\r\nc',''],
  ]);
});
test('TSV distinguishes an empty file, a blank row and an empty quoted field', () => {
  assert.deepEqual(delimitedRows('', '\t'), []);
  assert.deepEqual(delimitedRows('\n""\t"hello\tworld"', '\t'), [[''],['','hello\tworld']]);
  assert.throws(() => delimitedRows('a,"b', ','));
  assert.throws(() => delimitedRows('"b"x', ','));
});
