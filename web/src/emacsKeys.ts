/**
 * Emacs editing keys in every text field, whatever the input source (a Korean one included): keys
 * are read by position (`code`). Unassigned Option chords retain the native input behavior.
 *
 * Only on a Mac, where Ctrl is free; elsewhere Ctrl+A, Ctrl+F … are the system's own shortcuts.
 */

import { imeKey } from './keys.ts';

type Field = HTMLInputElement | HTMLTextAreaElement;

const WORD = /[\p{L}\p{N}_]/u;

/** Text killed by Ctrl+K / Alt+D, put back by Ctrl+Y. */
let killed = '';

function textField(t: EventTarget | null): Field | null {
  if (t instanceof HTMLTextAreaElement) return t;
  if (t instanceof HTMLInputElement && ['text', 'search', 'url', 'tel', 'password', ''].includes(t.type)) return t;
  return null;
}

const lineStart = (v: string, i: number) => i ? v.lastIndexOf('\n', i - 1) + 1 : 0;
const lineEnd = (v: string, i: number) => { const n = v.indexOf('\n', i); return n < 0 ? v.length : n; };

function wordForward(v: string, i: number) {
  while (i < v.length && !WORD.test(v[i])) i++;
  while (i < v.length && WORD.test(v[i])) i++;
  return i;
}
function wordBack(v: string, i: number) {
  while (i > 0 && !WORD.test(v[i - 1])) i--;
  while (i > 0 && WORD.test(v[i - 1])) i--;
  return i;
}

function moveTo(el: Field, i: number) {
  el.setSelectionRange(i, i);
  revealCaret(el);
}

/** Custom selection changes do not reliably scroll a text control like native key movement. */
export function revealCaret(el: Field) {
  if (el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth) return;
  const doc = el.ownerDocument, style = getComputedStyle(el);
  const mirror = doc.createElement('div');
  mirror.setAttribute('aria-hidden', 'true');
  mirror.style.cssText = 'position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;border:0;box-sizing:border-box';
  for (const property of ['font', 'line-height', 'letter-spacing', 'word-spacing', 'tab-size', 'text-indent', 'text-transform', 'direction', 'padding']) {
    mirror.style.setProperty(property, style.getPropertyValue(property));
  }
  mirror.style.width = `${el.clientWidth}px`;
  mirror.style.whiteSpace = el instanceof HTMLTextAreaElement && el.wrap !== 'off' ? 'pre-wrap' : 'pre';
  mirror.style.overflowWrap = 'break-word';
  // Password fields must never copy their clear text into the document.
  const value = el instanceof HTMLInputElement && el.type === 'password' ? '•'.repeat(el.value.length) : el.value;
  const at = el.selectionDirection === 'backward' ? el.selectionStart ?? 0 : el.selectionEnd ?? 0;
  mirror.textContent = value.slice(0, at);
  const marker = doc.createElement('span');
  marker.textContent = value.slice(at) || '\u200b';
  mirror.append(marker);
  doc.body.append(mirror);
  try {
    const box = mirror.getBoundingClientRect(), caret = marker.getClientRects()[0];
    if (!caret) return;
    const top = caret.top - box.top, left = caret.left - box.left;
    const bottom = top + caret.height;
    const padTop = parseFloat(style.paddingTop) || 0, padBottom = parseFloat(style.paddingBottom) || 0;
    const padLeft = parseFloat(style.paddingLeft) || 0, padRight = parseFloat(style.paddingRight) || 0;
    if (top < el.scrollTop + padTop) el.scrollTop = top - padTop;
    else if (bottom > el.scrollTop + el.clientHeight - padBottom) el.scrollTop = bottom - el.clientHeight + padBottom;
    if (left < el.scrollLeft + padLeft) el.scrollLeft = left - padLeft;
    else if (left + 1 > el.scrollLeft + el.clientWidth - padRight) el.scrollLeft = left + 1 - el.clientWidth + padRight;
  } finally { mirror.remove(); }
}

/** Replaces from..to as typing would: undo works and React's onChange sees it. */
function replace(el: Field, from: number, to: number, text: string, selection?: { start: number; end: number }) {
  if (from === to && !text) return;
  const direction = el.selectionDirection ?? undefined;
  el.setSelectionRange(from, to);
  const ok = text ? document.execCommand('insertText', false, text) : document.execCommand('delete');
  if (!ok) {
    el.setRangeText(text, from, to, 'end');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  if (selection) el.setSelectionRange(selection.start, selection.end, direction);
  revealCaret(el);
}

export { replace as replaceFieldText };

/** Ctrl+N / Ctrl+P: the field's completion list if one is open (or the field is one line), else a line. */
function upDown(el: Field, down: boolean) {
  const list = el.parentElement?.querySelector('.ac');
  if (list || el instanceof HTMLInputElement) {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: down ? 'ArrowDown' : 'ArrowUp', code: down ? 'ArrowDown' : 'ArrowUp', bubbles: true, cancelable: true }));
    return;
  }
  moveTo(el, adjacentLine(el.value, el.selectionStart ?? 0, down));
}

function adjacentLine(v: string, i: number, down: boolean) {
  const start = lineStart(v, i), col = i - start;
  if (down) {
    const end = lineEnd(v, i);
    if (end >= v.length) return v.length;
    const next = end + 1;
    return Math.min(next + col, lineEnd(v, next));
  }
  if (start === 0) return 0;
  const prev = lineStart(v, start - 1);
  return Math.min(prev + col, start - 1);
}

const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : undefined;

function extend(el: Field, code: string, word: boolean) {
  const start = el.selectionStart ?? 0, end = el.selectionEnd ?? start;
  const backward = el.selectionDirection === 'backward';
  const anchor = backward ? end : start, head = backward ? start : end;
  const v = el.value;
  let next = head;
  switch (code) {
    case 'KeyA': next = lineStart(v, head); break;
    case 'KeyE': next = lineEnd(v, head); break;
    case 'KeyN': case 'KeyP': next = adjacentLine(v, head, code === 'KeyN'); break;
    case 'KeyB': next = word ? wordBack(v, head) : Math.max(0, head - 1); break;
    case 'KeyF': next = word ? wordForward(v, head) : Math.min(v.length, head + 1); break;
  }
  // Column and word offsets are UTF-16 indices. Never stop inside an emoji or a combining sequence.
  if (next > 0 && next < v.length) {
    const part = graphemes?.segment(v).containing(next);
    if (part && part.index < next) next = part.index + (next > head ? part.segment.length : 0);
    else if (!part && /[\uDC00-\uDFFF]/.test(v[next])) next += next > head ? 1 : -1;
  }
  el.setSelectionRange(Math.min(anchor, next), Math.max(anchor, next), next < anchor ? 'backward' : 'forward');
  revealCaret(el);
}

/** The action for a key, or null to leave the key alone. */
function action(e: KeyboardEvent, el: Field): (() => void) | null {
  const v = () => el.value;
  const at = () => el.selectionStart ?? 0;
  const atEnd = () => el.selectionEnd ?? at();
  if (e.shiftKey && e.ctrlKey !== e.altKey) {
    const horizontal = e.code === 'KeyB' || e.code === 'KeyF';
    const edge = e.code === 'KeyA' || e.code === 'KeyE';
    const vertical = el instanceof HTMLTextAreaElement && (e.code === 'KeyN' || e.code === 'KeyP');
    if (horizontal || (e.ctrlKey && (edge || vertical))) return () => extend(el, e.code, e.altKey);
    return null;
  }
  if (e.ctrlKey && !e.altKey && !e.shiftKey) {
    switch (e.code) {
      case 'KeyA': return () => moveTo(el, lineStart(v(), at()));
      case 'KeyE': return () => moveTo(el, lineEnd(v(), atEnd()));
      case 'KeyB': return () => moveTo(el, Math.max(at() - (at() === atEnd() ? 1 : 0), 0));
      case 'KeyF': return () => moveTo(el, Math.min(atEnd() + (at() === atEnd() ? 1 : 0), v().length));
      case 'KeyN': return () => upDown(el, true);
      case 'KeyP': return () => upDown(el, false);
      case 'KeyD': return () => replace(el, at(), at() === atEnd() ? Math.min(at() + 1, v().length) : atEnd(), '');
      case 'KeyH': return () => replace(el, at() === atEnd() ? Math.max(at() - 1, 0) : at(), atEnd(), '');
      case 'KeyK': return () => {
        const i = at(), end = lineEnd(v(), i);
        const to = end === i ? Math.min(i + 1, v().length) : end;
        killed = v().slice(i, to);
        replace(el, i, to, '');
      };
      case 'KeyY': return () => { if (killed) replace(el, at(), atEnd(), killed); };
      // As in a shell: back to the previous space (a selection: cut it).
      case 'KeyW': return () => {
        const i = at(), to = atEnd();
        let from = i;
        if (from === to) { while (from > 0 && /\s/.test(v()[from - 1])) from--; while (from > 0 && !/\s/.test(v()[from - 1])) from--; }
        killed = v().slice(from, to);
        replace(el, from, to, '');
      };
      default: return null;
    }
  }
  if (e.altKey && !e.ctrlKey && !e.shiftKey) {
    switch (e.code) {
      case 'KeyB': return () => moveTo(el, wordBack(v(), at()));
      case 'KeyF': return () => moveTo(el, wordForward(v(), atEnd()));
      case 'KeyD': return () => { const i = at(), to = wordForward(v(), i); killed = v().slice(i, to); replace(el, i, to, ''); };
      case 'Backspace': return () => { const i = at(), from = wordBack(v(), i); killed = v().slice(from, i); replace(el, from, i, ''); };
      default: return null;
    }
  }
  return null;
}

export function installEmacsKeys() {
  if (!/Mac|iPhone|iPad/.test(navigator.platform)) return;
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || imeKey(e) || e.key === 'Dead' || e.metaKey || !(e.ctrlKey || e.altKey)) return;
    const el = textField(e.target);
    if (!el || el.readOnly || el.disabled) return;
    const run = action(e, el);
    if (!run) return;
    e.preventDefault();
    run();
  }, true);
}
