import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markdownExternalUrl } from '../../web/src/markdownExternalUrl.ts';
import { markdownImageSource } from '../../web/src/markdownImageSource.ts';

test('external Markdown resolves relative links and images against their publisher', () => {
  const base = 'https://publisher.example/posts/story';
  for (const [input, expected] of [
    ['../next', 'https://publisher.example/next'],
    ['/root', 'https://publisher.example/root'],
    ['#part', base + '#part'],
    ['//cdn.example/image.png', 'https://cdn.example/image.png'],
    ['https://other.example/page', 'https://other.example/page'],
  ]) assert.equal(markdownExternalUrl(input, base), expected);
  assert.deepEqual(markdownImageSource(markdownExternalUrl('./image.png', base)),
    { kind: 'external', src: 'https://publisher.example/posts/image.png', host: 'publisher.example' });
  assert.equal(markdownExternalUrl('https://other.example/page'), 'https://other.example/page');
  assert.equal(markdownExternalUrl('../next'), undefined);
});

test('external Markdown never enables app, file, data or executable links', () => {
  for (const input of ['file:///tmp/a', 'akb://a', 'lectern://doc/a', 'agent-desk://open', 'javascript:alert(1)',
    'data:text/plain,hello', 'mailto:a@example.com', 'https://user:secret@example.com/', 'java\tscript:alert(1)',
    'https://example.com/\\bad', 'https://']) {
    assert.equal(markdownExternalUrl(input, 'https://publisher.example/posts/story'), undefined, input);
    assert.equal(markdownImageSource(markdownExternalUrl(input, 'https://publisher.example/posts/story')), undefined, input);
  }
  assert.equal(markdownExternalUrl('../next', 'file:///tmp/base'), undefined);
});
