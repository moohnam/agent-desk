import { useSyncExternalStore } from 'react';

export type EditorHeightKind = 'reply' | 'compose' | 'note-edit' | 'handoff';
type Heights = { remember: boolean; rows: Partial<Record<EditorHeightKind, number>> };
const KEY = 'agent-desk.editor-height';
const kinds: EditorHeightKind[] = ['reply', 'compose', 'note-edit', 'handoff'];
function decode(value: string | null): Heights {
  try {
    const stored = JSON.parse(value ?? 'null');
    return { remember: stored?.remember === true, rows: Object.fromEntries(kinds.flatMap(kind => {
      const rows = stored?.remember === true ? stored.rows?.[kind] : undefined;
      return Number.isInteger(rows) && rows >= 2 && rows <= 200 ? [[kind, rows]] : [];
    })) };
  } catch { return { remember: false, rows: {} }; }
}
let state = decode(null);
let memoryOnly = false;
try { state = decode(localStorage.getItem(KEY)); } catch { /* unavailable storage */ }
const listeners = new Set<() => void>();
const lastAdjusted = new Map<EditorHeightKind, string>();
const openEditors = new Map<string, { kind: EditorHeightKind; rows: number | undefined }>();
export function trackEditorHeight(id: string, kind: EditorHeightKind, rows: number | undefined) {
  openEditors.set(id, { kind, rows });
  return () => { openEditors.delete(id); };
}
function publish(next: Heights) { state = next; listeners.forEach(listener => listener()); }
function storage(event: StorageEvent) {
  if (event.key !== KEY && event.key !== null) return;
  memoryOnly = false;
  lastAdjusted.clear();
  publish(decode(event.newValue));
}
function subscribe(listener: () => void) {
  if (!listeners.size) {
    window.addEventListener('storage', storage);
    if (!memoryOnly) {
      try { state = decode(localStorage.getItem(KEY)); } catch { /* unavailable storage */ }
    }
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener('storage', storage);
  };
}
function save(next: Heights) {
  try { localStorage.setItem(KEY, JSON.stringify(next)); memoryOnly = false; }
  catch { memoryOnly = true; }
  publish(next);
}
export const useEditorHeight = () => useSyncExternalStore(subscribe, () => state);
export function setRememberEditorHeight(remember: boolean) {
  if (remember === state.remember) return;
  const rows: Heights['rows'] = {};
  if (remember) {
    for (const [id, editor] of openEditors) {
      const latest = lastAdjusted.get(editor.kind);
      if (latest && openEditors.get(latest)?.kind === editor.kind && latest !== id) continue;
      if (editor.rows !== undefined) rows[editor.kind] = editor.rows;
    }
  }
  lastAdjusted.clear();
  save({ remember, rows });
}
export function saveEditorHeight(id: string, kind: EditorHeightKind, rows: number | undefined) {
  lastAdjusted.set(kind, id);
  if (!state.remember) return;
  if (state.rows[kind] === rows) return;
  const heights = { ...state.rows };
  if (rows === undefined) delete heights[kind];
  else heights[kind] = rows;
  save({ ...state, rows: heights });
}
