import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sentImages } from '../../web/src/sentImages.ts';

test('sent messages split the appended image line back into paths', () => {
  assert.deepEqual(sentImages('설명해 줘\n\n첨부 이미지: `/d/uploads/a.png` "/d/uploads/b`c.png"'),
    { text: '설명해 줘', paths: ['/d/uploads/a.png', '/d/uploads/b`c.png'] });
  assert.deepEqual(sentImages('\n\n첨부 이미지: `/d/uploads/a.png`\n'), { text: '', paths: ['/d/uploads/a.png'] });
});

test('only a trailing image line written by the composer is treated as attachments', () => {
  for (const text of ['첨부 이미지: `/a.png`', '본문\n\n첨부 이미지: `/a.png`\n\n더 쓴 줄', '본문\n\n첨부 이미지: /a.png', '본문\n첨부 이미지: `/a.png`'])
    assert.deepEqual(sentImages(text), { text, paths: [] });
});
