const TAG = /(^|\s)#write(?=\s|$)/i;
/** The first line that is not empty is code by its indent or fence, which `#write` before it on one line would undo. */
const CODE = /^(?:[^\S\n]*\n)*(?: {4}|\t| {0,3}(?:```|~~~))/;

/** Where a request goes, the part of `text` that `body` leaves out, takes `removed` letters from `at` on; `end` is without the space after it. */
function targetIn(text: string, body: string): { at: number; removed: number; end: number } | undefined {
  const removed = text.length - body.length;
  for (let at = 0; at <= body.length; at++) if (text.slice(0, at) + text.slice(at + removed) === body) return { at, removed, end: text.slice(0, at + removed).trimEnd().length };
}

/**
 * The edit that puts `#write` at the start of a request or takes it out, or undefined when the text cannot take it.
 * `bodyOf`: a text without the `@project` or server folder it goes to, undefined when it goes elsewhere.
 * `writes` reads a body as the page and the hub do; an edit that would not change its answer is not made.
 */
export function writeTagEdit(text: string, bodyOf: (text: string) => string | undefined, writes: (body: string) => boolean): { from: number; to: number; insert: string } | undefined {
  const body = bodyOf(text);
  if (body === undefined) return;
  if (!writes(body)) {
    const edit = insertion(text, body), now = edit && bodyOf(text.slice(0, edit.at) + edit.insert + text.slice(edit.at));
    return now !== undefined && writes(now) ? { from: edit!.at, to: edit!.at, insert: edit!.insert } : undefined;
  }
  let next = text, from = text.length;
  for (let left: string | undefined = body; writes(left);) {
    // Nothing comes before the tags read, so the first one in the text is the one that counts.
    const match = TAG.exec(left), target = targetIn(next, left);
    if (!match || !target) return;
    let start = match.index + match[1].length;
    if (start >= target.at) start += target.removed;
    let end = start + '#write'.length;
    const code = next.startsWith('\n\n', end) && CODE.test(next.slice(end + 2));
    if (code && !start) end += 2;
    else if (code && target.removed && start - 2 === target.end && next.startsWith('  ', target.end)) { start -= 2; end += 2; }
    else if (next[end] === ' ' && (!start || /\s/.test(next[start - 1]))) end++;
    else if (next[start - 1] === ' ') start--;
    from = Math.min(from, start);
    next = next.slice(0, start) + next.slice(end);
    left = bodyOf(next);
    if (left === undefined) return;
  }
  let same = 0;
  while (same < next.length - from && next[next.length - 1 - same] === text[text.length - 1 - same]) same++;
  return { from, to: text.length - same, insert: next.slice(from, next.length - same) };
}

/** Where `#write` goes and what is put there: right after the place the request goes to, or first. */
function insertion(text: string, body: string): { at: number; insert: string } | undefined {
  const target = targetIn(text, body);
  if (!target) return;
  const at = target.removed ? target.end : 0, rest = text.slice(at), code = CODE.test(rest);
  if (!at) return { at, insert: code ? '#write\n\n' : '#write ' };
  if (rest[0] === '\n') return { at, insert: ' #write' };
  // Code gets a line of its own. The two spaces tell that from line breaks that were there, so all of it is taken out again.
  if (code) return { at, insert: '  #write\n\n' };
  return rest[0] === ' ' ? { at: at + 1, insert: '#write ' } : { at, insert: ' #write ' };
}
