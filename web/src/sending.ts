import { useCallback, useSyncExternalStore } from 'react';

// What is being sent now, by draft key: a box closed and opened again while its text goes out still knows.
const active = new Set<string>();
const listeners = new Set<() => void>();
const tell = () => listeners.forEach(fn => fn());
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

export const isSending = (key: string) => active.has(key);

/** Runs `work` unless something is already being sent for this key; then it does nothing. However it ends, the key is free again. */
export async function sendOnce<T>(key: string, work: () => Promise<T>): Promise<T | undefined> {
  if (active.has(key)) return;
  active.add(key); tell();
  try { return await work(); }
  finally { active.delete(key); tell(); }
}

/** `busy` in every box of this window with the same key. */
export function useSending(key: string) {
  const busy = useSyncExternalStore(subscribe, () => active.has(key), () => false);
  return { busy, send: useCallback(<T,>(work: () => Promise<T>) => sendOnce(key, work), [key]) };
}
