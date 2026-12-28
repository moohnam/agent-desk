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

/** Texts sent without an answer for so long that their box was freed: they may have arrived. */
const unanswered = new Map<string, Promise<unknown>>();

/**
 * Like `sendOnce`, but the key is free again after `ms` without an answer. The request is not stopped:
 * `work`, which must not fail, still does what is left when the answer comes. `late` is told of the wait.
 */
export const sendWithin = (key: string, ms: number, work: () => Promise<void>, late: (done: Promise<void>) => void) => sendOnce(key, async () => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  unanswered.delete(key);
  const done = work();
  const waited = await Promise.race([done, new Promise<true>(resolve => { timer = setTimeout(() => resolve(true), ms); })]);
  clearTimeout(timer);
  if (waited) late(done);
});
/** Until `done`, every box with the key can say that its text may have been sent already. */
export function markUnanswered(key: string, done: Promise<void>) {
  unanswered.set(key, done); tell();
  void done.then(() => { if (unanswered.get(key) === done) { unanswered.delete(key); tell(); } });
}
export const useUnanswered = (key: string) => useSyncExternalStore(subscribe, () => unanswered.has(key), () => false);
