import { ASK_USER } from '../../shared/protocol.ts';
import type { Approval, Post } from './types.ts';

export function isEditingTarget(target: EventTarget | null): boolean {
  return target instanceof Element && (!!target.closest('input, textarea, select, [data-desk-input], [data-desk-select]') || !!(target as HTMLElement).isContentEditable);
}

/** Some WebKit IME confirmation events are marked only by the legacy key code. */
export function imeKey(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229 || e.key === 'Process';
}

/** The pane a shortcut opens or closes, by key position: Ctrl+; the pins, Ctrl+/ the code view. Works while typing. */
export function paneToggle(e: Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'shiftKey' | 'metaKey' | 'altKey'>): 'references' | 'code' | undefined {
  if (!e.ctrlKey || e.shiftKey || e.metaKey || e.altKey) return;
  return e.code === 'Semicolon' ? 'references' : e.code === 'Slash' ? 'code' : undefined;
}

/** Cap the hold so a lost keyup cannot make Escape stop working. */
export function startEscapeStroke(event: KeyboardEvent) {
  return event.timeStamp + 1000;
}

export function holdsImeEscape(stroke: number | undefined, event: KeyboardEvent) {
  return stroke !== undefined && event.timeStamp < stroke;
}

/** An IME-marked keyup can precede the plain Escape event of the same physical key press. */
export function releaseImeEscape(stroke: number | undefined, event: KeyboardEvent): number | undefined {
  if (stroke === undefined || (event.key !== 'Escape' && event.code !== 'Escape')) return stroke;
  if (event.key === 'Escape' && !imeKey(event)) return undefined;
  return Math.min(stroke, event.timeStamp + 40);
}

/** Without a selected post, reply to the column's task or its newest post (feed order). */
export function replyTaskId(selected: Post | undefined, threadTask: string | null, columnTaskIds?: string[], newest?: Post): string | null {
  return selected?.taskId ?? threadTask ?? (columnTaskIds?.length === 1 ? columnTaskIds[0] : null) ?? newest?.taskId ?? null;
}

/** In queue mode, keyboard actions always target the oldest request in the full queue. */
export function onResponseQueueKey<Item extends { kind: string; approval?: Approval }>(key: string, queue: readonly Item[], actions: {
  allow: (approval: Approval) => void;
  deny: (approval: Approval) => void;
  open: (item: Item) => void;
  hint: (message: string) => void;
}): boolean {
  // Consume navigation even in an empty queue, so it cannot move the deck underneath.
  if (['j', 'k', 'ArrowDown', 'ArrowUp'].includes(key)) return true;
  if (!['y', 'n', 'Enter'].includes(key)) return false;
  const item = queue[0];
  if (!item) return true;
  if (key === 'Enter') actions.open(item);
  else if (item.kind === 'approval' && item.approval && item.approval.tool_name !== ASK_USER) {
    if (key === 'y') actions.allow(item.approval);
    else actions.deny(item.approval);
  } else actions.hint(item.kind === 'workspace'
    ? '연결 요청은 Enter로 승인 관리에서 확인합니다.'
    : '질문은 Enter로 스레드를 열어 답합니다.');
  return true;
}

/**
 * Normalize a shortcut key by position for non-Latin input sources, such as ㅏ → k.
 */
export function latinKey(e: KeyboardEvent): string {
  const m = /^Key([A-Z])$/.exec(e.code);
  if (!m || /^[a-zA-Z]$/.test(e.key)) return e.key;
  return e.shiftKey ? m[1] : m[1].toLowerCase();
}

// Where J / K and Ctrl+Shift J / K land in a column's posts (newest first in a feed, oldest first in a
// thread): an index into `posts`, from the selected one at `cur` (-1: none), going `dir`.

/** J / K: the first post of the next / previous run of another task's posts; the ends when there is none. */
export function nextTaskIndex(posts: Post[], cur: number, dir: 1 | -1): number {
  if (cur < 0) return 0;
  const taskOf = (i: number) => posts[i].taskId;
  let i = cur;
  while (i + dir >= 0 && i + dir < posts.length && taskOf(i + dir) === taskOf(cur)) i += dir;
  i += dir;
  if (i < 0 || i >= posts.length) return dir > 0 ? posts.length - 1 : 0;
  if (dir < 0) while (i > 0 && taskOf(i - 1) === taskOf(i)) i--;
  return i;
}

/** J / K in a thread, where every post is one task's: the next / previous post the user wrote, or null. */
export function nextUserIndex(posts: Post[], cur: number, dir: 1 | -1): number | null {
  let i = cur < 0 ? (dir > 0 ? 0 : posts.length - 1) : cur + dir;
  while (i >= 0 && i < posts.length && posts[i].kind !== 'user') i += dir;
  return i >= 0 && i < posts.length ? i : null;
}

/**
 * Ctrl+Shift+J / K: the next / previous task run's topmost post the user wrote, or null; a run's later
 * instructions and runs without one are passed over.
 */
export function nextMineIndex(posts: Post[], cur: number, dir: 1 | -1): number | null {
  const landing = (i: number) => {
    if (posts[i].kind !== 'user') return false;
    for (let j = i - 1; j >= 0 && posts[j].taskId === posts[i].taskId; j--) if (posts[j].kind === 'user') return false;
    return true;
  };
  let i = cur < 0 ? (dir > 0 ? 0 : posts.length - 1) : cur + dir;
  while (i >= 0 && i < posts.length && !landing(i)) i += dir;
  return i >= 0 && i < posts.length ? i : null;
}

export type DeckHandlers = {
  onKey: (event: KeyboardEvent) => void;
  onDocumentKey: (event: MessageEvent) => void;
};

/** Subscribe once per mount. Layout effects publish the latest committed selection. */
export function listenForDeckKeys(target:Window, handlers:{current:DeckHandlers|null}) {
  const key=(event:KeyboardEvent)=>handlers.current?.onKey(event);
  const message=(event:MessageEvent)=>handlers.current?.onDocumentKey(event);
  target.addEventListener('keydown',key);
  target.addEventListener('message',message);
  return ()=>{
    handlers.current=null;
    target.removeEventListener('keydown',key);
    target.removeEventListener('message',message);
  };
}
