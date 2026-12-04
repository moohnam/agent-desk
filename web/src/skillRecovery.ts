import { getDraft, setDraft, draftsWithPrefix } from './drafts.ts';
const POINTER = 'agent-desk.skill-recovery';
const LEGACY = 'skill-save-recovery';
let current: string | undefined;
try { current = sessionStorage.getItem(POINTER) ?? undefined; } catch { /* in-memory recovery remains available */ }

/** Each pending operation has its own draft; the tab only remembers which one it is viewing. */
export function readSkillRecovery<T>(): {key: string; value: T} | undefined {
  const value = current ? getDraft<T>(current) : undefined;
  if (current && value) return {key: current, value};
  const pending = draftsWithPrefix<T>('skill-save-recovery:')[0];
  if (pending) {
    current = pending.key;
    try { sessionStorage.setItem(POINTER, current); } catch { /* in-memory pointer */ }
    return pending;
  }
  const legacy = getDraft<T>(LEGACY);
  if (legacy) {
    const key = writeSkillRecovery(legacy);
    setDraft(LEGACY, undefined, {empty: true});
    return {key, value: legacy};
  }
}
export function writeSkillRecovery<T>(value: T, key?: string): string {
  current = key ?? `skill-save-recovery:${crypto.randomUUID()}`;
  setDraft(current, value, {empty: false});
  try { sessionStorage.setItem(POINTER, current); } catch { /* retain it in this window */ }
  return current;
}
export function clearSkillRecovery(key?: string): void {
  if (!key) return;
  setDraft(key, undefined, {empty: true});
  if (current === key) {
    current = undefined;
    try { sessionStorage.removeItem(POINTER); } catch { /* no persistent pointer */ }
  }
}
