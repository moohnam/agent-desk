import { imeKey } from './keys.ts';

export type MarkdownEdit = {
  from: number; to: number; insert: string;
  start: number; end: number;
};

function replace(from: number, to: number, insert: string, start = insert.length, end = start): MarkdownEdit {
  return { from, to, insert, start: from + start, end: from + end };
}

function fenceBefore(text: string, before: number) {
  let fence = '';
  for (const match of text.slice(0, before).matchAll(/^[ \t]*(`{3,}|~{3,})(.*)$/gm)) {
    if (!fence) {
      if (match[1][0] !== '`' || !match[2].includes('`')) fence = match[1];
    }
    else if (match[1].startsWith(fence) && !match[2].trim()) fence = '';
  }
  return fence;
}

export function markdownBreak(text: string, at: number) {
  const from = at ? text.lastIndexOf('\n', at - 1) + 1 : 0;
  const line = text.slice(from, at);
  const end = text.indexOf('\n', at);
  const tail = text.slice(at, end < 0 ? undefined : end);
  const fence = /^([ \t]*)(`{3,}|~{3,})[^`~]*$/.exec(line);
  const list = /^([ \t]*)([-+*]|(\d{1,9})[.)])([ \t]+)(\[[ xX]\][ \t]+)?(.*)$/.exec(line);
  const quote = /^([ \t]*(?:>[ \t]*)+)(.*)$/.exec(line);
  if (!(fence || list || quote) || fenceBefore(text, from)) return;
  if (fence) {
    const next = '\n' + fence[1];
    const closed = text.slice(at).split('\n').some(line => {
      const delimiter = line.trim();
      return delimiter.startsWith(fence[2]) && !delimiter.split(fence[2][0]).join('');
    });
    if (!tail && !closed) {
      return replace(at, at, next + next + fence[2], next.length);
    }
  }
  if (list) {
    const [, indent, marker, number, space, check, body] = list;
    if ((!body.trim() || (!check && /^\[[ xX]\]$/.test(body))) && !tail.trim()) {
      return replace(from, at + tail.length, indent ? indent.replace(/(?: {1,2}|\t)$/, '') + line.slice(indent.length) : '');
    }
    const next = number ? String(Number(number) + 1) + marker.slice(-1) : marker;
    return replace(at, at, '\n' + indent + next + space + (check ? '[ ] ' : ''));
  }
  if (quote) {
    if (!quote[2].trim() && !tail.trim()) return replace(from, at + tail.length, quote[1].replace(/>[ \t]*$/, ''));
    return replace(at, at, '\n' + quote[1]);
  }
}

export function markdownKey(event: KeyboardEvent) {
  return !event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.altKey &&
    !imeKey(event) && ['*','~','`','[','>'].includes(event.key);
}

export function markdownSelection(text: string, from: number, to: number, key: string): MarkdownEdit | undefined {
  if (from === to) return;
  const selected = text.slice(from, to);
  if (!selected.trim()) return;
  if (key === '[') {
    const link = /^\[([^\[\]\n]*)\]\([^()\n]*\)$/.exec(selected);
    if (link) return replace(from, to, link[1], 0, link[1].length);
    return replace(from, to, '[' + selected + ']()', selected.length + 3);
  }
  if (key === '>') {
    const start = from ? text.lastIndexOf('\n', from - 1) + 1 : 0;
    const lines = text.slice(start, to - Number(selected.endsWith('\n'))).split('\n');
    const remove = lines.every(line => line.startsWith('>'));
    const insert = lines.map(line => remove ? line.replace(/^> ?/, '') : '> ' + line).join('\n');
    return replace(start, start + lines.join('\n').length, insert, 0, insert.length);
  }
  if (key === '`') {
    let width = 1;
    for (const run of selected.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
    if (selected.includes('\n')) {
      const block = /^(`{3,})\n([\s\S]*?)\n\1$/.exec(selected);
      if (block && !block[2].split('\n').some(line => line.trimStart().startsWith(block[1]))) {
        return replace(from, to, block[2], 0, block[2].length);
      }
      const fence = '`'.repeat(Math.max(3, width));
      const before = from && text[from-1] !== '\n' ? '\n' : '';
      const after = selected.endsWith('\n') || (text[to] && text[to] !== '\n') ? '\n' : '';
      const wrapped = fence + '\n' + selected.replace(/\n$/, '') + '\n' + fence;
      return replace(from, to, before + wrapped + after, before.length, before.length + wrapped.length);
    }
    const inline = /^(`+)(.+?)\1$/.exec(selected);
    if (inline && !inline[2].includes(inline[1])) {
      const inner = inline[2].replace(/^ (.*) $/, '$1');
      return replace(from, to, inner, 0, inner.length);
    }
    const fence = '`'.repeat(width);
    const pad = selected.startsWith('`') || selected.endsWith('`') ? ' ' : '';
    const wrapped = fence + pad + selected + pad + fence;
    return replace(from, to, wrapped, 0, wrapped.length);
  }
  const pair = key.repeat(2);
  const enclosed = (mark: string) => selected.length > 2 * mark.length && selected.startsWith(mark) && selected.endsWith(mark);
  if (enclosed(pair) || enclosed(key)) {
    const size = enclosed(pair) ? 2 : 1;
    const inner = selected.slice(size, -size);
    return replace(from, to, inner, 0, inner.length);
  }
  // Never delete markers outside the selection: they may close/open adjacent spans.
  const second = text[from-1] === key && text[to] === key && text[from-2] !== key && text[to+1] !== key;
  return replace(from, to, key + selected + key, second ? -1 : 1, selected.length + (second ? 3 : 1));
}
