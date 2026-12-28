const TAG = /(^|\s)#write(?=\s|$)/i;
/** The first line that is not empty is code by its indent or fence, which `#write` before it on one line would undo. */
const CODE = /^(?:[^\S\n]*\n)*(?: {4}|\t| {0,3}(?:```|~~~))/;

/**
 * The edit that puts `#write` at the start of a request or takes it out, or undefined when the text cannot take it.
 * `body`: `text` without the `@project` or server folder it goes to. `writes` reads a body as the page and the hub do.
 */
export function writeTagEdit(text: string, body: string, writes: (body: string) => boolean): { from: number; to: number; insert: string } | undefined {
  let left = body, count = 0;
  // Nothing comes before the tags read, so the first ones in the text are the ones that count.
  while (writes(left)) { const next = left.replace(TAG, '$1'); if (next === left) return; left = next; count++; }
  if (count) {
    let next = text, from = text.length;
    for (; count; count--) {
      const match = TAG.exec(next);
      if (!match) return;
      let start = match.index + match[1].length, end = start + '#write'.length;
      if (!start && next.startsWith('\n\n', end)) end += 2;
      else if (next[end] === ' ') end++;
      else if (next[start - 1] === ' ') start--;
      from = Math.min(from, start);
      next = next.slice(0, start) + next.slice(end);
    }
    let same = 0;
    while (same < next.length - from && next[next.length - 1 - same] === text[text.length - 1 - same]) same++;
    return { from, to: text.length - same, insert: next.slice(from, next.length - same) };
  }
  if (!writes('#write ' + body)) return;
  const removed = text.length - body.length;
  let at = text.endsWith(body) ? removed : 0;
  if (!at && removed) { while (text.slice(0, at) + text.slice(at + removed) !== body) if (++at > body.length) return; at += removed; }
  if (at && !/\s/.test(text[at - 1])) {
    if (text[at] !== ' ') return { from: at, to: at, insert: at === text.length ? ' #write ' : ' #write' };
    at++;
  }
  return { from: at, to: at, insert: CODE.test(text.slice(at)) ? '#write\n\n' : '#write ' };
}
