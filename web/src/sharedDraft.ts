import { useSyncExternalStore } from 'react';
import type { LineReference } from '../../shared/collaboration.ts';
import { draftsWithPrefix, getDraft, setDraft, setSharedDraft, subscribeDraftChanges } from './drafts.ts';
import type { SharedChoice } from './sharedPlan.ts';

/**
 * A takeover being written, so that it never turns into an ordinary reply by itself.
 * Without what others asked for: that is read again, and not stored on this device. `sent`: it went out at least once.
 */
export interface Takeover { seq: number; choice: SharedChoice; sent?: true }
/**
 * The unsent reply to a shared thread. Whatever gives the text its meaning is one draft with it, so a reload,
 * another thread, another window or an answer that comes late keeps or drops all of it. `line` has none of the file.
 */
export interface SharedDraft { text: string; line?: LineReference; takeover?: Takeover; /** The line this text was about, let go because its file changed: the text does not go out without a word. */ dropped?: LineReference }
const NONE: SharedDraft = { text: '' }, PREFIX = 'reply:';
export const sharedDraftKey = (taskId: string) => PREFIX + taskId;
export const getSharedDraft = (taskId: string) => getDraft<SharedDraft>(sharedDraftKey(taskId)) ?? NONE;
export const useSharedDraft = (taskId: string) => useSyncExternalStore(subscribeDraftChanges, () => getSharedDraft(taskId));
function change(set: typeof setDraft, taskId: string, part: Partial<SharedDraft>) {
  const { text, line, takeover, dropped } = { ...getSharedDraft(taskId), ...part }, written = !!text.trim();
  // Another line, or a text begun anew, no longer misses the one that was dropped.
  set<SharedDraft>(sharedDraftKey(taskId), { text, ...(line && { line }), ...(takeover && { takeover }), ...(dropped && !line && written && { dropped }) },
    { taskId, empty: !written && !line && !takeover });
}
/** Every box and code view of the thread hears it. */
export const changeSharedDraft = (taskId: string, part: Partial<SharedDraft>) => change(setSharedDraft, taskId, part);
/** What a box shows already. */
export const keepSharedText = (taskId: string, text: string) => change(setDraft, taskId, { text });

/** The line picked in the code view goes with the thread's next request. */
export const getSharedLine = (taskId: string) => getSharedDraft(taskId).line;
export const setSharedLine = (taskId: string, line: LineReference | undefined) => { if (getSharedLine(taskId) !== line) changeSharedDraft(taskId, { line }); };
/** Its file is not as it was when the line was picked. */
export const dropSharedLine = (taskId: string, line: LineReference) => { if (getSharedLine(taskId) === line) changeSharedDraft(taskId, { line: undefined, dropped: line }); };
/** A line alone does not outlive the access to its thread. With a text it stays or goes as the text does. */
export function dropLoneLines(ended: (taskId: string) => boolean) {
  for (const { key, value } of draftsWithPrefix<SharedDraft>(PREFIX)) {
    const taskId = key.slice(PREFIX.length);
    if (value.line && !value.text.trim() && ended(taskId)) setSharedLine(taskId, undefined);
  }
}
