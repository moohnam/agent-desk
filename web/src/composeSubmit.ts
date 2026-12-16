import { imeKey } from './keys.ts';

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
