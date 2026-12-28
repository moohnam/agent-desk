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

/** Requests without an answer for so long that their box was freed: they may have arrived. */
const unanswered = new Map<string, Set<Promise<unknown>>>();
function answered(key: string, which: Iterable<Promise<unknown>>) {
  const left = unanswered.get(key);
  if (!left) return;
  for (const done of which) left.delete(done);
  if (!left.size) unanswered.delete(key);
  tell();
}

/** One window of this browser at a time, where it can tell. Another one runs `elsewhere` instead, and does not wait. */
async function alone(key: string, work: () => Promise<void>, elsewhere: () => void) {
  const locks = globalThis.navigator?.locks;
  if (!locks) return work();
  let asked = false;
  try { await locks.request('agent-desk.send:' + key, { ifAvailable: true }, async lock => { asked = true; if (lock) await work(); else elsewhere(); }); }
  catch (error) { if (asked) throw error; await work(); }
}

/**
 * Like `sendOnce`, but the key is free again after `ms` without an answer. The request is not stopped:
 * `work`, which must not fail, still does what is left when the answer comes. `late` is told of the wait.
 * `work` gives true once the server took the text: then nothing sent before it is waited for any more.
 */
export const sendWithin = (key: string, ms: number, work: () => Promise<unknown>, late: (done: Promise<unknown>) => void, elsewhere = () => {}) => sendOnce(key, () => alone(key, async () => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const before = [...unanswered.get(key) ?? []], done = work();
  void done.then(taken => { if (taken === true) answered(key, before); });
  const waited = await Promise.race([done.then(() => false), new Promise<true>(resolve => { timer = setTimeout(() => resolve(true), ms); })]);
  clearTimeout(timer);
  if (waited) late(done);
}, elsewhere));
/** Until `done`, every box with the key can say that its text may have been sent already. */
export function markUnanswered(key: string, done: Promise<unknown>) {
  unanswered.set(key, (unanswered.get(key) ?? new Set()).add(done)); tell();
  void done.then(() => answered(key, [done]));
}
export const isUnanswered = (key: string) => unanswered.has(key);
export const useUnanswered = (key: string) => useSyncExternalStore(subscribe, () => isUnanswered(key), () => false);
