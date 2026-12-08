import type { Parent, Root, RootContent } from 'mdast';
import type { PluggableList } from 'unified';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { remarkKoreanSuffixStrong } from './markdownKoreanStrong.ts';
import { remarkLineBreaks } from './markdownLineBreaks.ts';
import { remarkCachedParse } from './markdownParseCache.ts';
import { remarkSlackEmoji } from './slackEmoji.ts';

const notationParser = unified().use(remarkParse).use(remarkGfm, { singleTilde: false }).use(remarkMath).use(remarkCachedParse);
const protectedTypes = new Set(['code', 'inlineCode', 'link', 'image', 'linkReference', 'imageReference', 'definition', 'html', 'math', 'inlineMath']);
const containerPrefix = /^(?:[ \t]*(?:>[ \t]?|(?:[-+*]|\d+[.)])[ \t]+))*[ \t]*/;
const command = /\\[a-zA-Z]+/;
// Legacy bare brackets are accepted only around a command or a compact equation.
const equation = /^[\w\s.+*/^{}()-]+=[\w\s.+*/^{}()=-]+$/;

// Quote indentation may vary, and continuation markers may omit their following space.
function mathBody(value: string, prefix: string, startsOnOpeningLine = false) {
  const strip = new RegExp('^' + prefix.replace(/[ \t]*>|[ \t]+/g,
    token => token.endsWith('>') ? '(?:[ \\t]*>)?' : '[ \\t]*'));
  return value.split(/\r?\n/).map((line, index) => startsOnOpeningLine && index === 0
    ? line : line.replace(strip, '')).join('\n').trim();
}
function displayBlock(body: string, prefix: string) {
  return `$$\n${body.split('\n').map(line => prefix + line).join('\n')}\n${prefix}$$`;
}

/** Normalize alternate math notation outside Markdown code, links, HTML, and existing math. */
export function normalizeMathNotation(source: string, onReplace?: (offset: number, original: string, replacement: string) => void): string {
  if (!/\\[([]|\([^\n)]*\\[a-zA-Z]|^[\t >]*\[\s*$/m.test(source)) return source;
  const ranges: [number, number][] = [];
  const paragraphs: { start: number; end: number; prefix: string; parent: Root | RootContent }[] = [];
  const edits: { start: number; end: number; replacement: string }[] = [];
  const continuations: typeof edits = [];
  const displays: typeof edits = [];
  const protect = (node: Root | RootContent, parent: Root | RootContent = node) => {
    const start = node.position?.start.offset, end = node.position?.end.offset;
    if (protectedTypes.has(node.type)) {
      if (start != null && end != null) ranges.push([start, end]);
    } else {
      if (node.type === 'paragraph' && start != null && end != null) {
        const leading = source.slice(source.lastIndexOf('\n', start - 1) + 1, start).match(containerPrefix)?.[0] ?? '';
        let column = 0;
        const expanded = leading.replace(/./g, char => {
          const width = char === '\t' ? 4 - column % 4 : 1;
          column += width;
          return char === '\t' ? ' '.repeat(width) : char;
        });
        const prefix = expanded.replace(/(?:[-+*]|\d+[.)])([ ]+)/g, marker => ' '.repeat(marker.length));
        paragraphs.push({ start, end, prefix, parent });
      }
      if ('children' in node) for (const child of node.children) protect(child as RootContent, node);
    }
  };
  protect(notationParser.parse(source));

  const normalize = (start: number, end: number) => source.slice(start, end).replace(
    /(?<!\\)\\\[([\s\S]*?)(?<!\\)\\\]|(?<!\\)\\\(([^\n]*?)(?<!\\)\\\)|^([ \t>]*?)\[[ \t]*\r?\n([\s\S]*?)\r?\n[ \t>]*\](?=[ \t]*(?:\r?$))|(?<![\\\w])\(([^\n()]*\\[a-zA-Z][^\n()]*)\)/gm,
    (whole: string, display: string | undefined, inline: string | undefined, indent: string | undefined, legacyBlock: string | undefined, legacyInline: string | undefined, offset: number) => {
      let editStart = start + offset, editEnd = editStart + whole.length;
      let replacement = whole;
      if (display != null || legacyBlock != null) {
        const opening = editStart + (indent?.length ?? 0);
        const paragraph = paragraphs.find(node => node.start <= opening && opening < node.end);
        const prefix = paragraph?.prefix ?? indent ?? '';
        const body = mathBody(display ?? legacyBlock!, prefix, display != null);
        if (legacyBlock != null && !command.test(body) && !equation.test(body)) return whole;
        const lineStart = source.lastIndexOf('\n', opening - 1) + 1;
        const before = source.slice(lineStart, opening);
        const leading = before.match(containerPrefix)?.[0] ?? '';
        // Reuse the paragraph's container, not extra indentation on a continuation line.
        if (paragraph && lineStart > paragraph.start && before === leading) {
          editStart = lineStart;
          replacement = prefix + displayBlock(body, prefix);
        } else {
          replacement = (display == null ? indent ?? '' : '')
            + (before === leading ? '' : `\n${prefix}`) + displayBlock(body, prefix);
        }
        const after = source.slice(editEnd).split(/\r?\n/, 1)[0];
        if (after.trim()) {
          editEnd += after.match(/^[ \t]*/)?.[0].length ?? 0;
          replacement += `\n${prefix}`;
        } else if (paragraph) {
          const closing = paragraphs.find(node => node.start < editEnd && editEnd <= node.end && node.parent === paragraph.parent);
          const next = source.indexOf('\n', editEnd);
          if (closing && next !== -1 && next + 1 < closing.end) {
            const tailStart = next + 1;
            const tail = source.slice(tailStart, closing.end).split(/\r?\n/, 1)[0];
            const leading = tail.match(/^[ \t>]*(?=\S)/)?.[0] ?? '';
            const tailEnd = tailStart + leading.length;
            // A zero-width edit before inline code or a link preserves its original bytes.
            if (!ranges.some(([a, b]) => tailStart < b && tailEnd > a || a < tailStart && tailStart < b))
              continuations.push({ start: tailStart, end: tailEnd, replacement: prefix });
          }
        }
      }
      else if (inline != null) replacement = `$${inline}$`;
      else replacement = `$${legacyInline}$`;
      if (replacement !== source.slice(editStart, editEnd)) {
        const edit = { start: editStart, end: editEnd, replacement };
        edits.push(edit);
        if (display != null || legacyBlock != null) displays.push(edit);
      }
      return whole;
    },
  );
  let cursor = 0;
  for (const [start, end] of ranges) {
    normalize(cursor, start);
    cursor = end;
  }
  normalize(cursor, source.length);
  for (const continuation of continuations) {
    if (continuation.replacement !== source.slice(continuation.start, continuation.end)
      && !displays.some(edit => edit.start <= continuation.end && continuation.start < edit.end)) edits.push(continuation);
  }
  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  let result = '';
  cursor = 0;
  for (const { start, end, replacement } of edits) {
    result += source.slice(cursor, start) + replacement;
    onReplace?.(start, source.slice(start, end), replacement);
    cursor = end;
  }
  return result + source.slice(cursor);
}

/** A display block can leave the task marker alone in its opening paragraph. */
function remarkMathTaskItems() {
  return (tree: Root, file: { value: unknown }) => {
    const source = String(file.value);
    const visit = (parent: Parent) => {
      for (const node of parent.children) {
        if (node.type === 'listItem' && node.checked == null) {
          const [first, second] = node.children;
          if (first?.type === 'paragraph' && first.children.length === 1
            && first.children[0].type === 'text' && /^\[[xX ]\]$/.test(first.children[0].value)
            && second?.type === 'math'
            && source.slice(first.position?.start.offset, first.position?.end.offset).trim() === first.children[0].value) {
            node.checked = first.children[0].value !== '[ ]';
            first.children = [];
          }
        }
        if ('children' in node) visit(node);
      }
    };
    visit(tree);
  };
}

/** Avoid interpreting ordinary dollar amounts ("$5 and $10") as one math expression. */
function remarkDollarGuard() {
  return (tree: Root, file: { value: unknown }) => {
    const source = String(file.value);
    const visit = (parent: Parent) => {
      parent.children = parent.children.map((node) => {
        if ('children' in node) visit(node);
        if (node.type !== 'inlineMath') return node;
        const start = node.position?.start.offset, end = node.position?.end.offset;
        if (start == null || end == null) return node;
        const raw = source.slice(start, end);
        if (!raw.startsWith('$$') && (/^\$\s|\s\$$|[\r\n]/.test(raw) || /\d/.test(source[end] ?? ''))) {
          return { type: 'text', value: raw, position: node.position };
        }
        return node;
      });
    };
    visit(tree);
  };
}

// Single tildes occur in ordinary prose ("1~2개", "~/path"). Keep their existing behavior.
const remarkPlugins: PluggableList = [
  [remarkGfm, { singleTilde: false }], remarkMath, remarkCachedParse, remarkMathTaskItems, remarkDollarGuard, remarkKoreanSuffixStrong,
];
export const MARKDOWN_REMARK_PLUGINS: PluggableList = [...remarkPlugins, remarkLineBreaks];
export const CONVERSATION_REMARK_PLUGINS: PluggableList = [...remarkPlugins, remarkSlackEmoji, remarkLineBreaks];
// rehype-katex catches per-formula errors and renders invalid input as escaped source.
export const MARKDOWN_REHYPE_PLUGINS: PluggableList = [
  [rehypeKatex, { trust: false, strict: 'ignore', maxSize: 20, maxExpand: 1000 }],
];
