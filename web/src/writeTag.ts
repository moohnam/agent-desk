import type { SharedPlan } from './sharedPlan.ts';

const TAG = /(^|\s)#write(?=\s|$)/i;
/** The first line that is not empty is code by its indent or fence, which `#write` before it on one line would undo. */
const CODE = /^(?:[^\S\n]*\n)*(?: {4}| {0,3}\t| {0,3}(?:```|~~~))/;

/** Where a request goes, the part of `text` that `body` leaves out, takes `removed` letters from `at` on; `end` is without the space after it. */
function targetIn(text: string, body: string): { at: number; removed: number; end: number } | undefined {
  const removed = text.length - body.length;
  for (let at = 0; at <= body.length; at++) if (text.slice(0, at) + text.slice(at + removed) === body) return { at, removed, end: text.slice(0, at + removed).trimEnd().length };
}

type Read = Pick<SharedPlan, 'write' | 'engine' | 'model' | 'effort' | 'asks'>;
interface Edit { from: number; to: number; insert: string }
const apply = (text: string, { from, to, insert }: Edit) => text.slice(0, from) + insert + text.slice(to);

/**
 * The edit that puts `#write` at the start of a request or takes it out, or undefined when the text cannot take it.
 * `bodyOf`: a text without the `@project` or server folder it goes to, undefined when it goes elsewhere.
 * `read` reads a body as the page and the hub do. All but the right to write must read as before: the spaces
 * around the tag also tell code from tags.
 */
export function writeTagEdit(text: string, bodyOf: (text: string) => string | undefined, read: (body: string) => Read): Edit | undefined {
  const body = bodyOf(text);
  if (body === undefined) return;
  const was = read(body), asked = ({ engine, model, effort, asks }: Read) => JSON.stringify([engine, model, effort, asks.trim()]);
  const same = (next: string) => { const left = bodyOf(next), now = left === undefined ? undefined : read(left); return now && asked(now) === asked(was) ? now : undefined; };
  if (!was.write) return insertions(text, body).find(edit => same(apply(text, edit))?.write);
  let next = text, from = text.length;
  for (let write = true; write;) {
    const edit = removals(next, bodyOf(next)!).find(edit => same(apply(next, edit)));
    if (!edit) return;
    from = Math.min(from, edit.from);
    next = apply(next, edit);
    write = same(next)!.write;
  }
  let kept = 0;
  while (kept < next.length - from && next[next.length - 1 - kept] === text[text.length - 1 - kept]) kept++;
  return { from, to: text.length - kept, insert: next.slice(from, next.length - kept) };
}

/** Ways to take out the first `#write`, the best first. Nothing comes before the tags read, so it is the one that counts. */
function removals(text: string, body: string): Edit[] {
  const match = TAG.exec(body), target = targetIn(text, body);
  if (!match || !target) return [];
  let start = match.index + match[1].length;
  if (start >= target.at) start += target.removed;
  const end = start + '#write'.length, cut = (from: number, to: number): Edit => ({ from, to, insert: '' });
  const code = text.startsWith('\n\n', end) && CODE.test(text.slice(end + 2)), open = !start || /\s/.test(text[start - 1]);
  return [
    // As `insertions` puts it before code.
    code && !start ? cut(start, end + 2)
      : code && target.removed && start - 2 === target.end && text.startsWith('  ', target.end) ? cut(start - 2, end + 2)
      : text[end] === ' ' && open ? cut(start, end + 1)
      : text[start - 1] === ' ' ? cut(start - 1, end) : cut(start, end),
    // Tags further in, which would be code without it.
    ...(open ? [cut(start, end + /^\s*/.exec(text.slice(end))![0].length)] : []),
  ];
}

/** Ways to put `#write` right after the place the request goes to, or first, the best first. */
function insertions(text: string, body: string): Edit[] {
  const target = targetIn(text, body);
  if (!target) return [];
  const at = target.removed ? target.end : 0, rest = text.slice(at), code = CODE.test(rest);
  const put = (insert: string, from = at): Edit => ({ from, to: from, insert });
  // Code gets a line of its own. After a target, two spaces tell that from line breaks that were there, so all of it is taken out again.
  const line = put(at ? '  #write\n\n' : '#write\n\n');
  // Beside tags further in, which read as tags after a server folder alone.
  const inside = put('#write ', at + rest.search(/\S|$/));
  if (!at) return code ? [line, inside] : [put('#write ')];
  if (rest[0] === '\n') return [put(' #write'), line, inside];
  if (code) return [line, put(' #write'), inside];
  return [rest[0] === ' ' ? put('#write ', at + 1) : put(/^\s/.test(rest) ? ' #write' : ' #write ')];
}
