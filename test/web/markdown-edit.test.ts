import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markdownBreak, markdownSelection, type MarkdownEdit } from '../../web/src/markdownEdit.ts';

function apply(text: string, edit?: MarkdownEdit) {
  assert.ok(edit);
  return text.slice(0,edit.from) + edit.insert + text.slice(edit.to);
}

test('lists and quotes preserve depth, reset checks, outdent or exit', () => {
  for (const [line, expected] of [
    ['1. 항목','1. 항목\n2. '],['  - 항목','  - 항목\n  - '],['- [x] 완료','- [x] 완료\n- [ ] '],
    ['  - ','- '], ['- [ ]',''], ['- [ ] [x]','- [ ] [x]\n- [ ] '], ['- [ ] ',''], ['1. ',''], ['> 문장','> 문장\n> '],['> > ','> '],
  ]) assert.equal(apply(line,markdownBreak(line,line.length)),expected);
  assert.equal(apply('- 이어쓰기',markdownBreak('- 이어쓰기',4)),'- 이어\n- 쓰기');
});

test('code fences close once, preserve the caret, and suppress list continuation', () => {
  const open = '```ts';
  const edit = markdownBreak(open,open.length);
  assert.equal(apply(open, edit),open+'\n\n```');
  assert.equal(edit?.start,open.length+1);
  assert.equal(markdownBreak(open+'\nfoo\n```\n\n```ts\nbar\n```',open.length),undefined);
  for (const fence of ['~~~','```']) {
    const code = fence+'\n- 코드';
    assert.equal(markdownBreak(code,code.length),undefined);
  }
  const inline = '```a```\n- item';
  assert.equal(markdownBreak(inline,inline.length)?.insert,'\n- ');
});

test('Markdown selections keep text, including links with neighboring parentheses', () => {
  for (const [key, text, expected] of [
    ['**','본문','**본문**'], ['~~','본문','~~본문~~'], ['`','본문','`본문`'], ['`','a`b','``a`b``'],
    ['`','가\n나','```\n가\n나\n```'], ['>','가\n나','> 가\n> 나'],
    ['[','본문','[본문]()'], ['[','[one](url) (note)','[[one](url) (note)]()'],
  ]) {
    let value = text, start=0, end=text.length;
    for(const k of key) {
      const edit = markdownSelection(value,start,end,k)!;
      value = apply(value,edit);
      ({start,end}=edit);
    }
    assert.equal(value,expected);
    if (key==='[') assert.equal(start,expected.length-1);
    else assert.equal(apply(value,markdownSelection(value,start,end,key[0])),text);
  }
});

test('selection never removes adjacent spans or code fences', () => {
  const adjacent = '**앞**사이**뒤**';
  assert.equal(apply(adjacent,markdownSelection(adjacent,5,7,'*')),'**앞***사이***뒤**');
  const blocks = '```\n앞\n```\n사이\n본문\n``` js\n뒤\n```';
  const edit = markdownSelection(blocks,blocks.indexOf('사이'),blocks.indexOf('본문')+2,'`')!;
  assert.equal(edit.from,blocks.indexOf('사이'));
  assert.equal(edit.to,blocks.indexOf('본문')+2);
});
