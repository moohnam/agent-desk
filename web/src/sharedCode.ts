import { useSyncExternalStore } from 'react';
import type { LineReference } from '../../shared/collaboration.ts';

// Files of a shared project: read from its server only, never from this computer.

/** What the code view opens for a shared thread. `revision`: the file as it was when the line was named. */
export interface SharedCodeRequest { shared: true; id: number; taskId: string; path?: string; line?: number; revision?: string; controller?: undefined }
let sequence = 0;
export const sharedCodeRequest = (taskId: string, at?: LineReference): SharedCodeRequest => ({ shared: true, id: ++sequence, taskId, ...at });

const OPEN = 'desk-shared-code';
/** Shows a line that a post of this shared thread, or its reply box, names. */
export const openSharedCode = (taskId: string, at: LineReference) => window.dispatchEvent(new CustomEvent(OPEN, { detail: { taskId, at } }));
export function onSharedCode(open: (taskId: string, at: LineReference) => void) {
  const receive = (event: Event) => { const { taskId, at } = (event as CustomEvent<{ taskId: string; at: LineReference }>).detail; open(taskId, at); };
  window.addEventListener(OPEN, receive);
  return () => window.removeEventListener(OPEN, receive);
}

// The line picked in the code view of each shared thread goes with its next request. Kept for this page only.
const lines = new Map<string, LineReference>(), listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const getSharedLine = (taskId: string) => lines.get(taskId);
export const useSharedLine = (taskId: string) => useSyncExternalStore(subscribe, () => lines.get(taskId));
export function setSharedLine(taskId: string, line: LineReference | undefined) {
  if (line) lines.set(taskId, line); else if (!lines.delete(taskId)) return;
  listeners.forEach(fn => fn());
}
/** Nothing of a thread that can no longer be read stays picked. */
export function keepSharedLines(readable: { has(id: string): boolean }) {
  for (const id of [...lines.keys()]) if (!readable.has(id)) setSharedLine(id, undefined);
}
