import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import type { ExtraProps } from 'react-markdown';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import type { Root } from 'mdast';
import { MARKDOWN_REHYPE_PLUGINS, MARKDOWN_REMARK_PLUGINS, normalizeMathNotation } from '../../web/src/markdownMath.ts';
import { inDraftCode } from '../../web/src/slackEmoji.ts';

test('emoji completion detects Markdown blocks and unfinished inline code at the caret', () => {
  for (const draft of ['예시:\n\n    :ro', '\t:ro', '>     :ro', '- 예시:\n\n      :ro',
    '~~~text\n:ro', '인라인 \x60\x60코드 :ro']) assert.equal(inDraftCode(draft), true, draft);
  for (const draft of ['인라인 \x60코드\\\x60 뒤 :ro', '인라인 \\\x60문자 뒤 :ro', '예시\n    문단의 :ro',
    '~~~text\n코드\n~~~\n문장 :ro']) assert.equal(inDraftCode(draft), false, draft);
});
import { codeBlockText, prepareMarkdown } from '../../web/src/markdownSource.ts';

const render = (source: string) => renderToStaticMarkup(React.createElement(ReactMarkdown, {
  remarkPlugins: MARKDOWN_REMARK_PLUGINS, rehypePlugins: MARKDOWN_REHYPE_PLUGINS,
}, normalizeMathNotation(source)));

test('renders inline and display formulas as KaTeX HTML with accessible MathML', () => {
  const html = render(String.raw`평균 $c=\frac{S}{N}$입니다.

$$
S \leftarrow (1-\alpha)S+\alpha s
$$`);
  assert.equal((html.match(/class="katex"/g) ?? []).length, 2);
  assert.match(html, /class="katex-display"/);
  assert.match(html, /<math xmlns="http:\/\/www.w3.org\/1998\/Math\/MathML"/);
  assert.match(html, /<mfrac>/);
  assert.doesNotMatch(html, /katex-error/);
});

test('normalizes standard delimiters and the reported legacy average example', () => {
  const standard = render(String.raw`\(x_i^2+1\)

\[
\frac{S}{N}
\]`);
  assert.equal((standard.match(/class="katex"/g) ?? []).length, 2);
  assert.match(standard, /class="katex-display"/);
  const source = String.raw`새 배치의 합 (s), 개수 (n).
[
S \leftarrow (1-\alpha)S+\alpha s
]

[
N \leftarrow (1-\alpha)N+\alpha n
]

[
c=S/N
]
여기서 (\alpha)는 반영 비율이고 과거 유지율 (\gamma=1-\alpha)로도 씁니다.`;
  const html = render(source);
  assert.equal((html.match(/class="katex-display"/g) ?? []).length, 3);
  assert.equal((html.match(/class="katex"/g) ?? []).length, 5);
  assert.match(html, /합 \(s\), 개수 \(n\)/);
  assert.doesNotMatch(html, /katex-error/);
});

test('leaves code, Mermaid, links, arrays, prose brackets, and escaped dollar signs intact', () => {
  const source = String.raw`코드: \`$x$ \(x\) (\alpha)\`

\`\`\`mermaid
flowchart LR
 A["(\alpha) $5"] --> B
\`\`\`

[문서 (\alpha)](/tmp/report.md) ![그림](./image.png)

[1, 2, 3]와 (s), (n)
[
일반 문장
]
가격 \$5와 \$10입니다.`.replaceAll('\\`', '`');
  const html = render(source);
  assert.doesNotMatch(html, /class="katex"/);
  assert.match(html, /<code>\$x\$ \\\(x\\\) \(\\alpha\)<\/code>/);
  assert.match(html, /class="language-mermaid"/);
  assert.match(html, /href="\/tmp\/report.md"/);
  assert.match(html, /가격 \$5와 \$10입니다/);
  assert.match(html, /\[1, 2, 3\]와 \(s\), \(n\)/);
  assert.equal(normalizeMathNotation(source), source);
});

test('keeps dollar amounts literal while retaining intentional numeric formulas', () => {
  for (const source of ['가격 $5와 $10입니다.', '비용 $5~$10', '비용 $5, $10, $20입니다.', '$ 미완성 수식']) {
    assert.doesNotMatch(render(source), /class="katex"/);
    assert.match(render(source), /\$/);
  }
  assert.match(render('$2+2=4$'), /class="katex"/);
});

test('isolates malformed formulas and disables HTML, external resources, and trusted commands', () => {
  const html = render(String.raw`앞 $\frac{1}{$ 뒤 $x^2$ 끝

$\href{javascript:alert(1)}{누르기}$
$\includegraphics{https://example.com/track.png}$
$\htmlClass{injected}{x}$

<script>alert(1)</script>`);
  assert.match(html, /katex-error/);
  assert.match(html, /뒤 <span class="katex"/);
  assert.match(html, /끝/);
  assert.doesNotMatch(html, /<script|<a\b|<img\b|class="injected"/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotThrow(() => render(String.raw`$\def\x{\x}\x$ 정상 본문`));
});

test('math coexists with Korean strong text, soft breaks, and untouched code AST nodes', () => {
  const html = render('**“핵심”**은 $x$입니다.\n다음 줄\n\n1~2개와 ~~취소~~');
  assert.match(html, /<strong>“핵심”<\/strong>은/);
  assert.match(html, /입니다\.<br\/>\n다음 줄/);
  assert.match(html, /1~2개와 <del>취소<\/del>/);
  const parser = unified().use(remarkParse).use(MARKDOWN_REMARK_PLUGINS);
  const text = '```mermaid\nflowchart LR\n A["$x$"] --> B\n```\n\n`$x$`';
  const tree = parser.runSync(parser.parse(text)) as Root;
  assert.equal(tree.children[0].type, 'code');
  if (tree.children[0].type === 'code') assert.equal(tree.children[0].value, 'flowchart LR\n A["$x$"] --> B');
  assert.equal(tree.children[1].type, 'paragraph');
  if (tree.children[1].type === 'paragraph') assert.equal(tree.children[1].children[0].type, 'inlineCode');
});

test('copy uses the original source of rendered code and tables after math normalization', () => {
  const blocks = [
    ['> ~~~~ts linenums', '>   const n = 3;', '> ~~~~'].join('\r\n'),
    [String.raw`| \(x^2\) | *값* |`, '| :--- | ---: |', String.raw`| a\|b | \(\alpha\) |`].join('\r\n'),
    ['```mermaid', 'graph LR', '    A --> B', '```'].join('\r\n'),
    '    indented code',
  ];
  const source = '\ufeff' + [String.raw`한글과 이모지 🍀 \(\sqrt{2}\)`, String.raw`\[\alpha\]`, ...blocks, '끝'].join('\r\n\r\n');
  const { text, blockSource } = prepareMarkdown(source);
  assert.notEqual(text, source);
  const result: string[] = [];
  const collect = ({ node }: ExtraProps) => { result.push(blockSource(node!.position!)); return null; };
  renderToStaticMarkup(React.createElement(ReactMarkdown, {
    remarkPlugins: MARKDOWN_REMARK_PLUGINS, rehypePlugins: MARKDOWN_REHYPE_PLUGINS,
    components: { pre: collect, table: collect },
  }, text));
  assert.deepEqual(result, blocks);
});

test('code block copy yields only the code, without fences, info string or quote prefixes', () => {
  const source = [
    ['> ~~~~ts linenums', '>   const n = 3;', '> ~~~~'].join('\n'),
    ['- 목록', '', '  ```sh', '  npm test', '  ```'].join('\n'),
    ['```mermaid', 'graph LR', '    A --> B', '```'].join('\n'),
    '    indented code',
    ['```', '', '빈 줄로 시작', '```'].join('\n'),
  ].join('\n\n');
  const result: string[] = [];
  renderToStaticMarkup(React.createElement(ReactMarkdown, {
    remarkPlugins: MARKDOWN_REMARK_PLUGINS, rehypePlugins: MARKDOWN_REHYPE_PLUGINS,
    components: { pre: ({ node }: ExtraProps) => { result.push(codeBlockText(node)); return null; } },
  }, prepareMarkdown(source).text));
  assert.deepEqual(result, ['  const n = 3;', 'npm test', 'graph LR\n    A --> B', 'indented code', '\n빈 줄로 시작']);
});

for (const [name, first, prefix] of [
  ['list two spaces', '- 식:\n  ', '  '],
  ['list four spaces', '- 식:\n    ', '    '],
  ['quote', '> 식:\n> ', '> '],
  ['nested quote', '> > 식:\n> > ', '> > '],
  ['quoted list', '> - 식:\n>   ', '>   '],
  ['list quote', '- 식:\n  > ', '  > '],
  ['indented list quote', '1. 식:\n    > ', '    > '],
  ['inline list opening', '- 식: ', '  '],
  ['ordered list opening', '12. 식: ', '    '],
] as const) {
  for (const legacy of [false, true]) {
    if (legacy && name.includes('opening')) continue;
    test(`display math preserves ${name} containers (${legacy ? 'legacy' : 'LaTeX'})`, () => {
      const open = legacy ? '[' : String.raw`\[`, close = legacy ? ']' : String.raw`\]`;
      const tail = `${prefix}여기서 \\(a\\)는 상수입니다.\n${prefix}\n${prefix}\x60\x60\x60python\n${prefix}print(1)\n${prefix}\x60\x60\x60`;
      const source = `${first}${open}\n${prefix}a = b\n${prefix}${close}\n${tail}`;
      const expectedStart = name.includes('opening') ? `${first}\n${prefix}` : first;
      const expected = `${expectedStart}$$\n${prefix}a = b\n${prefix}$$\n${tail}`;
      assert.equal(render(source), render(expected));
      assert.match(render(source), /class="katex-display"/);
      assert.doesNotMatch(render(source), /katex-error/);
      const copied: string[] = [];
      const originals: string[] = [];
      const prepared = prepareMarkdown(source);
      renderToStaticMarkup(React.createElement(ReactMarkdown, {
        remarkPlugins: MARKDOWN_REMARK_PLUGINS, rehypePlugins: MARKDOWN_REHYPE_PLUGINS,
        components: { pre: ({ node }: ExtraProps) => {
          copied.push(codeBlockText(node)); originals.push(prepared.blockSource(node!.position!)); return null;
        } },
      }, prepared.text));
      assert.deepEqual(copied, ['print(1)']);
      assert.deepEqual(originals, [`${prefix}\x60\x60\x60python\n${prefix}print(1)\n${prefix}\x60\x60\x60`]);
      assert.equal(normalizeMathNotation(prepared.text), prepared.text);
    });
  }
}

for (const [source, expected] of [
  [String.raw`- \[a = b\] 뒤`, '- $$\n  a = b\n  $$\n  뒤'],
  [String.raw`> 식: \[a > b\] 뒤`, '> 식: \n> $$\n> a > b\n> $$\n> 뒤'],
  ['- 바깥\n  - 안쪽 \\[a=b\\]\n    끝', '- 바깥\n  - 안쪽 \n    $$\n    a=b\n    $$\n    끝'],
  ['> \\[\r\n> a=b\r\n> \\]\r\n> 끝', '> $$\n> a=b\n> $$\r\n> 끝'],
  [String.raw`> \[
> \begin{aligned}
> a &= b \\
> c &= d
> \end{aligned}
> \]
> 끝`, String.raw`> $$
> \begin{aligned}
> a &= b \\
> c &= d
> \end{aligned}
> $$
> 끝`],
]) test(`display math keeps continuation prefixes: ${JSON.stringify(source)}`, () => {
  assert.equal(render(source), render(expected));
  assert.doesNotMatch(render(source), /katex-error/);
});

test('quoted prose brackets and quoted fenced or inline code remain untouched', () => {
  for (const source of [
    '> [\n> 일반 문장\n> ]',
    '> ```latex\n> \\[a=b\\]\n> ```',
    '> `\\[a=b\\]`',
  ]) assert.equal(normalizeMathNotation(source), source);
});

test('quote continuation markers may omit spaces without entering the formula', () => {
  for (const [open, close] of [[String.raw`\[`, String.raw`\]`], ['[', ']']]) {
    const source = `> ${open}\n>a=b\n>${close}\n> 끝`;
    assert.equal(render(source), render('> $$\n> a=b\n> $$\n> 끝'));
  }
});

test('tab-separated list math keeps its following fenced code in the same item', () => {
  const source = '-\t\\[a=b\\] 뒤\n\t```js\n\tlet a=1;\n\t```';
  const expected = '-\t$$\n    a=b\n    $$\n    뒤\n\t```js\n\tlet a=1;\n\t```';
  assert.equal(render(source), render(expected));
  assert.match(render(source), /class="language-js"/);
  const prepared = prepareMarkdown(source);
  const copied: string[] = [], originals: string[] = [];
  renderToStaticMarkup(React.createElement(ReactMarkdown, {
    remarkPlugins: MARKDOWN_REMARK_PLUGINS, rehypePlugins: MARKDOWN_REHYPE_PLUGINS,
    components: { pre: ({ node }: ExtraProps) => {
      copied.push(codeBlockText(node)); originals.push(prepared.blockSource(node!.position!)); return null;
    } },
  }, prepared.text));
  assert.deepEqual(copied, ['let a=1;']);
  assert.deepEqual(originals, ['\t```js\n\tlet a=1;\n\t```']);
});

test('quote indentation may vary from zero to three spaces around display math', () => {
  for (const [open, close] of [[String.raw`\[`, String.raw`\]`], ['[', ']']]) {
    for (let start = 0; start <= 3; start++) {
      for (let continuation = 0; continuation <= 3; continuation++) {
        const source = `${' '.repeat(start)}> ${open}\n${' '.repeat(continuation)}> a=b\n${' '.repeat(continuation)}> ${close}\n> 뒤`;
        assert.equal(render(source), render('> $$\n> a=b\n> $$\n> 뒤'), source);
      }
    }
  }
});

test('inline display math preserves a leading greater-than operator in a quote', () => {
  assert.equal(render(String.raw`> \[>0\]`), render('> $$\n> >0\n> $$'));
});

test('issue 51 keeps a fenced block immediately following math inside its list item', () => {
  const source = '- 식:\n    \\[\n    a = b\n    \\]\n    ```python\n    print(1)\n    ```';
  const parser = unified().use(remarkParse).use(MARKDOWN_REMARK_PLUGINS);
  const tree = parser.parse(normalizeMathNotation(source));
  assert.equal(tree.children.length, 1);
  const list = tree.children[0];
  assert.equal(list.type, 'list');
  if (list.type !== 'list') return;
  const children = list.children[0].children;
  assert.deepEqual(children.map(node => node.type), ['paragraph', 'math', 'code']);
  const code = children[2];
  assert.equal(code.type, 'code');
  if (code.type === 'code') {
    assert.equal(code.lang, 'python');
    assert.equal(code.value, 'print(1)');
  }
});


test('display math retains lazy container paragraphs and removes prose indentation', () => {
  for (const legacy of [false, true]) {
    const formula = legacy ? '[\na=b\n]' : '\\[a=b\\]';
    for (const [first, prefix] of [['- 식:', '  '], ['> 식:', '> '], ['> - 식:', '>   ']]) {
      for (const tail of ['뒤\n계속', '`코드` 그리고 [링크](x)\n계속', '\\(x\\) 이어서', '`코드\n계속` 뒤\n다음']) {
        const source = `${first}\n${formula}\n${tail}`;
        const expected = `${first}\n${prefix}$$\n${prefix}a=b\n${prefix}$$\n${prefix}${tail}`;
        assert.equal(render(source), render(expected), source);
      }
    }
  }
  for (const [source, expected] of [
    ['- \\[\n  a=b\n  \\]    뒤', '- $$\n  a=b\n  $$\n  뒤'],
    ['> 식\n>     \\[a=b\\]\n> 뒤', '> 식\n> $$\n> a=b\n> $$\n> 뒤'],
    ['- 식\n      \\[a=b\\]\n  뒤', '- 식\n  $$\n  a=b\n  $$\n  뒤'],
  ]) assert.equal(render(source), render(expected), source);
});


test('display edits preserve protected suffix bytes and ordered original offsets', () => {
  for (const suffix of ['`코드`', '[링크](x)', '$x$']) {
    const source = `- \\[a=b\\]    ${suffix}\n\n  \x60\x60\x60js\n  let n=1;\n  \x60\x60\x60`;
    const expected = `- $$\n  a=b\n  $$\n  ${suffix}\n\n  \x60\x60\x60js\n  let n=1;\n  \x60\x60\x60`;
    assert.equal(render(source), render(expected));
    let cursor = 0, replay = '';
    const normalized = normalizeMathNotation(source, (start, original, replacement) => {
      assert.ok(start >= cursor);
      assert.equal(source.slice(start, start + original.length), original);
      replay += source.slice(cursor, start) + replacement;
      cursor = start + original.length;
    });
    assert.equal(replay + source.slice(cursor), normalized);
    const prepared = prepareMarkdown(source);
    const copied: string[] = [];
    renderToStaticMarkup(React.createElement(ReactMarkdown, {
      remarkPlugins: MARKDOWN_REMARK_PLUGINS, rehypePlugins: MARKDOWN_REHYPE_PLUGINS,
      components: { pre: ({ node }: ExtraProps) => { copied.push(prepared.blockSource(node!.position!)); return null; } },
    }, prepared.text));
    assert.deepEqual(copied, ['  ```js\n  let n=1;\n  ```']);
  }
});


test('task-list checkboxes are not copied into math continuation prefixes', () => {
  for (const mark of ['x', ' ']) {
    for (const formula of ['\\[a=b\\]', '[\na=b\n]']) {
      const source = `- [${mark}] 식:\n${formula}\n뒤`;
      assert.equal(render(source), render(`- [${mark}] 식:\n  $$\n  a=b\n  $$\n  뒤`));
    }
  }
});

test('formula-only task items keep checked state in the rendered checkbox', () => {
  for (const mark of ['x', 'X', ' ']) {
    for (const [prefix, continuation] of [['- ', '  '], ['> - ', '>   '], ['1. ', '   ']]) {
      const html = render(`${prefix}[${mark}] \\[a=b\\]`);
      assert.match(html, /type="checkbox"/);
      assert.equal(/checked=""/.test(html), mark !== ' ');
      assert.match(html, /class="katex-display"/);
      assert.doesNotMatch(html, /\[[xX ]\]/);
      assert.equal(html, render(`${prefix}[${mark}]\n${continuation}$$\n${continuation}a=b\n${continuation}$$`));
    }
  }
});

test('nested quote math strips present markers from lazy continuation lines', () => {
  for (const [open, close] of [['\\[', '\\]'], ['[', ']']]) {
    for (const continuation of ['', '> ', '> > ']) {
      const source = `> > ${open}\n${continuation}a=b\n${continuation}${close}\n> 끝`;
      assert.equal(render(source), render('> > $$\n> > a=b\n> > $$\n> > 끝'), source);
    }
  }
});

test('math spanning blank lines keeps lazy prose after its closing paragraph', () => {
  const source = '- 식 \\[a=b\n\n  \\]\n설명';
  assert.equal(render(source), render('- 식\n  $$\n  a=b\n  $$\n  설명'));
});

test('math task recovery leaves prose, escaped markers, code, and other items intact', () => {
  const cases = [
    '- [x] 설명\n  $$\n  a=b\n  $$',
    '- `[x]`\n  $$\n  a=b\n  $$',
    '- \\[x\\]\n  $$\n  a=b\n  $$',
    '- [x]\n\n  설명\n\n  $$\n  a=b\n  $$',
    '- [x]\n- $$\n  a=b\n  $$',
  ];
  for (const source of cases) {
    const parser = unified().use(remarkParse).use(MARKDOWN_REMARK_PLUGINS);
    const parsed = parser.parse(source);
    const before = structuredClone(parsed);
    const transformed = parser.runSync(parsed, { value: source }) as Root;
    const states = (tree: Root) => tree.children.flatMap(node => node.type === 'list'
      ? node.children.map(item => item.checked) : []);
    assert.deepEqual(states(transformed), states(before), source);
  }
  const source = '- [x] \\[a=b\\]\n\n  뒤\n\n- [ ] \\[c=d\\]';
  const html = render(source);
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 2);
  assert.equal((html.match(/checked=""/g) ?? []).length, 1);
  assert.match(html, /뒤/);
  assert.equal(render(source), html);
  const normalized = normalizeMathNotation(source);
  const parser = unified().use(remarkParse).use(MARKDOWN_REMARK_PLUGINS);
  const parsed = parser.parse(normalized);
  const before = structuredClone(parsed);
  parser.runSync(parsed, { value: normalized });
  assert.deepEqual(parser.parse(normalized), before);
});

test('blank lines inside delimiters remain one formula in lists and quotes', () => {
  for (const [first, prefix] of [['- 식:', '  '], ['> 식:', '> ']]) {
    for (const [open, close] of [['\\[', '\\]'], ['[', ']']]) {
      const source = `${first}\n${prefix}${open}\n${prefix}a=b\n${prefix}\n${prefix}c=d\n${prefix}${close}\n${prefix}설명`;
      const html = render(source);
      assert.equal((html.match(/class="katex-display"/g) ?? []).length, 1);
      assert.equal(html, render(`${first}\n${prefix}$$\n${prefix}a=b\n${prefix}\n${prefix}c=d\n${prefix}$$\n${prefix}설명`));
    }
  }
});
