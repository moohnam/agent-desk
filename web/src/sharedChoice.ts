import { useSyncExternalStore } from 'react';
import { getSharedDraft } from './sharedDraft.ts';
import type { SharedChoice } from './sharedPlan.ts';

// What was chosen beside the send button of each shared thread, kept on this device only.
const KEY = 'agent-desk.sharedChoices.v1', KEEP = 300;
type Stored = SharedChoice & { at: number };
const NONE: SharedChoice = {};
let choices = load();
const listeners = new Set<() => void>();

function load(): Map<string, Stored> {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return new Map(Object.entries(saved as Record<string, Stored>).filter(([, c]) => c && typeof c === 'object' && typeof c.at === 'number'));
  } catch { return new Map(); }
}
const tell = () => listeners.forEach(fn => fn());
addEventListener('storage', e => { if (e.key === KEY || e.key === null) { choices = load(); tell(); } });

export const getSharedChoice = (taskId: string): SharedChoice => choices.get(taskId) ?? NONE;
export function setSharedChoice(taskId: string, change: Partial<SharedChoice>) {
  // Another window may have changed other threads since.
  choices = load().set(taskId, { ...getSharedChoice(taskId), ...change, at: Date.now() });
  // An unsent text keeps what was chosen for it.
  if (choices.size > KEEP) choices = new Map([...choices].sort(([, a], [, b]) => b.at - a.at).filter(([id], i) => i < KEEP || getSharedDraft(id).text.trim()));
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(choices))); } catch { /* kept for this page */ }
  tell();
}
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const useSharedChoice = (taskId: string) => useSyncExternalStore(subscribe, () => getSharedChoice(taskId));
