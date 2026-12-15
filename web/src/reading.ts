import { schemes } from './readingColors.ts';
import { useSyncExternalStore } from 'react';

export const styles = { soft: '소프트', book: '문서형', dev: '개발자형', cards: '카드형', classic: '기존 스타일' };
export const linkedStyles = { same: '대화와 동일', ...styles };
export { schemes };
export const sizes = { small: '작게', normal: '기본', large: '크게' };
type Preferences = {
  chat: keyof typeof styles;
  document: keyof typeof linkedStyles;
  column: keyof typeof linkedStyles;
  scheme: keyof typeof schemes;
  size: keyof typeof sizes;
};
const prefix = 'agent-desk.reading.';
function read<K extends string>(field: keyof Preferences, choices: Record<K, string>, fallback: K): K {
  try {
    const value = localStorage.getItem(prefix + field);
    if (value && Object.hasOwn(choices, value)) return value as K;
  } catch {}
  return fallback;
}
function load(): Preferences {
  return {
    chat: read('chat', styles, 'classic'),
    document: read('document', linkedStyles, 'classic'),
    column: read('column', linkedStyles, 'classic'),
    scheme: read('scheme', schemes, 'default'),
    size: read('size', sizes, 'normal'),
  };
}
const temporary = new Set<keyof Preferences>();
let current = { prefs: load(), unsaved: [...temporary] };
const listeners = new Set<() => void>();
function update(next: Preferences) {
  current = { prefs: next, unsaved: [...temporary] };
  listeners.forEach(listener => listener());
}
if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key !== null && !event.key.startsWith(prefix)) return;
  const next = load();
  for (const field of temporary) {
    if (event.key === null || event.key === prefix + field) temporary.delete(field);
    else Object.assign(next, { [field]: current.prefs[field] });
  }
  update(next);
});
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function changeReading(field: keyof Preferences, value: string) {
  const choices = { chat: styles, document: linkedStyles, column: linkedStyles, scheme: schemes, size: sizes };
  if (!Object.hasOwn(choices[field], value)) return;
  try {
    localStorage.setItem(prefix + field, value);
    temporary.delete(field);
  } catch {
    temporary.add(field);
  }
  update({ ...current.prefs, [field]: value });
}
export const useReading = () => useSyncExternalStore(subscribe, () => current, () => current);
export function useReadingClass(target: 'chat' | 'document' | 'column' | false) {
  const snapshot = () => {
    if (!target) return '';
    const { prefs } = current;
    const style = prefs[target] === 'same' ? prefs.chat : prefs[target];
    const palette = prefs.scheme === 'default' ? '' : 'reading-palette reading-palette-' + prefs.scheme;
    // Keep the original feed density, even if a larger reading size is set.
    if (target === 'column' && prefs.column === 'classic') return palette;
    const suffix = ' reading-size-' + prefs.size + (palette ? ' ' + palette : '');
    if (style === 'classic') return 'reading-classic' + suffix;
    const scope = target === 'column' ? 'reading-chat reading-column' : 'reading-' + target;
    return scope + ' reading-' + style + suffix;
  };
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function usePaletteEnabled() {
  const enabled = () => current.prefs.scheme !== 'default';
  return useSyncExternalStore(subscribe, enabled, enabled);
}
