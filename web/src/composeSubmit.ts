import { useSyncExternalStore } from 'react';
import { imeKey } from './keys.ts';

const key = 'agent-desk.enter-sends';
let enabled = false;
let memoryOnly = false;
try { enabled = localStorage.getItem(key) === 'on'; } catch { /* unavailable storage */ }
const listeners = new Set<() => void>();
function change(value: boolean) {
  if (enabled === value) return;
  enabled = value;
  listeners.forEach(listener => listener());
}
function storage(event: StorageEvent) {
  if (event.key === key || event.key === null) {
    memoryOnly = false;
    change(event.newValue === 'on');
  }
}
function subscribe(listener: () => void) {
  if (!listeners.size) {
    window.addEventListener('storage', storage);
    if (!memoryOnly) {
      try { enabled = localStorage.getItem(key) === 'on'; } catch { /* unavailable storage */ }
    }
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener('storage', storage);
  };
}
export const useEnterSends = () => useSyncExternalStore(subscribe, () => enabled);
export function setEnterSends(value: boolean) {
  try { localStorage.setItem(key, value ? 'on' : 'off'); memoryOnly = false; } catch { memoryOnly = true; }
  change(value);
}

/** Explicit send shortcuts work in every Vim mode; bare Enter belongs to Insert mode. */
export function composeEnterAction(event: KeyboardEvent, enterSends: boolean, insert: boolean, completion: boolean) {
  if (event.key !== 'Enter' || event.defaultPrevented || imeKey(event)) return;
  if (event.metaKey || event.ctrlKey) return 'send';
  if (!insert) return;
  // In the opt-in mode Shift+Enter always inserts a newline, including during completion.
  if (enterSends && (event.shiftKey || event.altKey)) return;
  if (completion) return 'complete';
  if (enterSends) return 'send';
}
