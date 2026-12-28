import { workspaceKey } from './workspace.ts';
import type { ThreadVisibility } from '../../shared/collaboration.ts';
import type { SharedChoice } from './sharedPlan.ts';
import { useEffect, useRef, useSyncExternalStore } from 'react';

/**
 * Unsent text, kept per box on this device (localStorage) so it survives switching threads,
 * closing the drawer and reloading. Keys: `drawer`, `reply:<taskId>`, `question:<questionId>`
 * (a terminal task's question), `ask:<approvalId>` (an engine's multiple-choice question).
 * A draft names its task; only reply drafts mark the task "작성 중". An unsent answer belongs to
 * a task that is already waiting (응답 대기), and marking it would move it on the status board.
 * Several windows on one device share the drafts: each writes only the keys it changed, and takes
 * the others' changes as they come (a draft sent in one window is gone from the rest too).
 */
export interface Draft<T = unknown> { taskId?: string; value: T; at: number; shared?: SharedStart }
/** What was chosen beside a new shared thread's text: one record with the text, so neither outlives the other. */
export interface SharedStart { audience?: Audience; /** Good only `for` that project or folder. Stored without the right to write. */ chosen?: { for: string; choice: SharedChoice } }
export interface Audience { visibility: ThreadVisibility; users: string[] }

const KEY = workspaceKey('agent-desk.drafts.v1');
const MAX_AGE = 30 * 24 * 60 * 60_000;
const SAVE_MS = 300;

const drafts = new Map<string, Draft>(load());
const listeners = new Set<() => void>();
const draftListeners = new Set<() => void>();
export function subscribeDraftChanges(listener: () => void) {
  draftListeners.add(listener);
  return () => { draftListeners.delete(listener); };
}
/** Per key, the boxes showing it, told when another window changes or drops it. */
const keyListeners = new Map<string, Set<(value: unknown, shared?: SharedStart) => void>>();
/** Keys this window changed since it last saved; only these are written. */
const dirty = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;

function parse(raw: string | null): [string, Draft][] {
  try {
    const old = Date.now() - MAX_AGE;
    return Object.entries(JSON.parse(raw ?? '{}') as Record<string, Draft>).filter(([, d]) => d && d.at > old);
  } catch { return []; }
}
function load(): [string, Draft][] {
  try { return parse(localStorage.getItem(KEY)); } catch { return []; }
}

/** Writes this window's changes over what is stored now, so other windows' drafts stay as they are. */
export function flushDrafts(): boolean {
  if (timer) { clearTimeout(timer); timer = null; }
  if (!dirty.size) return true;
  const stored = new Map(load());
  for (const k of dirty) {
    const d = drafts.get(k);
    if (d) stored.set(k, d); else stored.delete(k);
  }
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(stored)));
    dirty.clear();
    return true;
  } catch { return false; }
}
addEventListener('pagehide', flushDrafts);
addEventListener('desk-before-legacy-migration', (event) => { if (!flushDrafts()) event.preventDefault(); });

// Another window saved: take its drafts, except keys changed here and not saved yet.
addEventListener('storage', (e) => {
  if (e.key !== KEY && e.key !== null) return;
  const next = new Map(parse(e.newValue));
  const keys = new Set([...drafts.keys(), ...next.keys()]);
  for (const k of keys) {
    if (dirty.has(k)) continue;
    const was = drafts.get(k), now = next.get(k);
    if (same(was, now)) continue;
    if (now) drafts.set(k, now); else drafts.delete(k);
    keyListeners.get(k)?.forEach((l) => l(now?.value, now?.shared));
  }
  notify();
});

const same = (a?: Draft, b?: Draft) => JSON.stringify([a?.value, a?.shared]) === JSON.stringify([b?.value, b?.shared]);

let snapshot = taskSet();
function taskSet(): Set<string> {
  const written = (d: Draft) => (d.value as { text?: unknown } | null)?.text !== '';
  return new Set([...drafts].filter(([k, d]) => (k.startsWith('reply:') && written(d) || k.startsWith('images:reply:')) && d.taskId).map(([, d]) => d.taskId!));
}
/** Draft subscribers see every change; task subscribers only see changes to the task set. */
function notify() {
  draftListeners.forEach(listener => listener());
  const next = taskSet();
  if (next.size !== snapshot.size || [...next].some((t) => !snapshot.has(t))) {
    snapshot = next;
    listeners.forEach((l) => l());
  }
}
function changed(...keys: string[]) {
  keys.forEach((k) => dirty.add(k));
  notify();
  if (!timer) timer = setTimeout(flushDrafts, SAVE_MS);
}

export function getDraft<T>(key: string): T | undefined {
  return drafts.get(key)?.value as T | undefined;
}
export const getDraftShared = (key: string) => drafts.get(key)?.shared;

/** Pending recoveries remain discoverable after their original tab has closed. */
export function draftsWithPrefix<T>(prefix: string): {key: string; value: T; at: number}[] {
  return [...drafts].filter(([key]) => key.startsWith(prefix))
    .map(([key, draft]) => ({key, value: draft.value as T, at: draft.at}))
    .sort((a, b) => b.at - a.at);
}

/** Stores the box's value, or drops the draft when `empty` (nothing worth keeping). */
export function setDraft<T>(key: string, value: T, opts: { taskId?: string; empty: boolean; shared?: SharedStart }) {
  if (opts.empty) {
    if (!drafts.delete(key)) return;
  } else {
    const was = drafts.get(key), next: Draft = { taskId: opts.taskId, value, at: Date.now(), ...(opts.shared && { shared: opts.shared }) };
    // Unchanged (e.g. a box taking another window's value): nothing to write back.
    if (was && was.taskId === opts.taskId && same(was, next)) return;
    drafts.set(key, next);
  }
  changed(key);
}

/** Shares a question's partial answers between its feed and thread cards in the same window. */
export function setSharedDraft<T>(key: string, value: T, opts: { taskId?: string; empty: boolean }) {
  setDraft(key, value, opts);
  keyListeners.get(key)?.forEach(fn => fn(opts.empty ? undefined : value));
}

/** Drops drafts `keep` rejects: their task was deleted, or their question was answered elsewhere. */
export function pruneDrafts(keep: (key: string, d: Draft) => boolean) {
  const gone = [...drafts].filter(([k, d]) => !keep(k, d)).map(([k]) => k);
  gone.forEach((k) => drafts.delete(k));
  if (gone.length) changed(...gone);
}

/**
 * Keeps an open box in step with its draft when another window changes or sends it: `apply` gets
 * the new value, or undefined when the draft is gone.
 */
export function useDraftSync<T>(key: string, apply: (value: T | undefined, shared?: SharedStart) => void) {
  const fn = useRef(apply);
  fn.current = apply;
  useEffect(() => {
    const l = (v: unknown, shared?: SharedStart) => fn.current(v as T | undefined, shared);
    let set = keyListeners.get(key);
    if (!set) keyListeners.set(key, set = new Set());
    set.add(l);
    return () => { set.delete(l); if (!set.size) keyListeners.delete(key); };
  }, [key]);
}

/** Tasks with an unsent reply. */
export function useDraftTasks(): Set<string> {
  return useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => snapshot);
}
