import { useSyncExternalStore } from 'react';
import { getSharedDraft } from './sharedDraft.ts';
import type { SharedChoice, SharedPlan } from './sharedPlan.ts';

// What tags chose in each shared thread, kept on this device only. Earlier versions also kept a choice to write here; nothing reads it.
const KEY = 'agent-desk.sharedChoices.v1', KEEP = 300;
type Stored = SharedChoice & { at: number };
const NONE: SharedChoice = {};
let choices = load();
/** Threads whose choice could not be stored: it is good for this page, whatever is read again. */
const unsaved = new Set<string>();
const listeners = new Set<() => void>();

function load(): Map<string, Stored> {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return new Map(Object.entries(saved as Record<string, Stored>).filter(([, c]) => c && typeof c === 'object' && typeof c.at === 'number'));
  } catch { return new Map(); }
}
function read() {
  const next = load();
  for (const id of unsaved) { const kept = choices.get(id); if (kept) next.set(id, kept); }
  return next;
}
const tell = () => listeners.forEach(fn => fn());
addEventListener('storage', e => { if (e.key === KEY || e.key === null) { choices = read(); tell(); } });

export const getSharedChoice = (taskId: string): SharedChoice => choices.get(taskId) ?? NONE;
export function setSharedChoice(taskId: string, change: Partial<SharedChoice>) {
  // Another window may have changed other threads since.
  choices = read().set(taskId, { ...getSharedChoice(taskId), ...change, at: Date.now() });
  // An unsent text keeps what was chosen for it.
  if (choices.size > KEEP) choices = new Map([...choices].sort(([, a], [, b]) => b.at - a.at).filter(([id], i) => i < KEEP || getSharedDraft(id).text.trim()));
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(choices))); unsaved.clear(); } catch { unsaved.add(taskId); }
  tell();
}
/** A request went out: what its tags chose stays with the thread. */
export const keepSharedPlan = (taskId: string, { tagged, engine, model, effort }: SharedPlan) =>
  setSharedChoice(taskId, { ...(tagged && { engine, model, effort }), last: { engine, ...(model !== undefined && { model }) } });
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const useSharedChoice = (taskId: string) => useSyncExternalStore(subscribe, () => getSharedChoice(taskId));
