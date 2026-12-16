import { useSyncExternalStore } from 'react';

function booleanSetting(key: string, fallback: boolean) {
  let enabled = fallback;
  const read = (value: string | null) => value === null ? fallback : value === 'on';
  let memoryOnly = false;
  try { enabled = read(localStorage.getItem(key)); } catch { /* unavailable storage */ }
  const listeners = new Set<() => void>();
  function change(value: boolean) {
    if (enabled === value) return;
    enabled = value;
    listeners.forEach(listener => listener());
  }
  function storage(event: StorageEvent) {
    if (event.key === key || event.key === null) {
      memoryOnly = false;
      change(read(event.newValue));
    }
  }
  function subscribe(listener: () => void) {
    if (!listeners.size) {
      window.addEventListener('storage', storage);
      if (!memoryOnly) {
        try { enabled = read(localStorage.getItem(key)); } catch { /* unavailable storage */ }
      }
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) window.removeEventListener('storage', storage);
    };
  }
  const useSetting = () => useSyncExternalStore(subscribe, () => enabled);
  function set(value: boolean) {
    try { localStorage.setItem(key, value ? 'on' : 'off'); memoryOnly = false; } catch { memoryOnly = true; }
    change(value);
  }
  return [useSetting, set] as const;
}

export const [useEnterSends, setEnterSends] = booleanSetting('agent-desk.enter-sends', false);
export const [useMarkdownAssist, setMarkdownAssist] = booleanSetting('agent-desk.markdown-assist', true);

export const [useThreadAutoScroll, setThreadAutoScroll] = booleanSetting('agent-desk.thread-auto-scroll', true);
