import { useEffect, useReducer, useRef } from 'react';

const selecting = (post: number) => {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed) return false;
  return [selection.anchorNode, selection.focusNode].some(node =>
    (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>('[data-post]')?.dataset.post === String(post));
};

/** The text of a reply being written, held still while some of it is selected: drawing new text would drop the selection. */
export function useSteadyText(text: string, post: number, written: boolean): string {
  const shown = useRef(text);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  if (shown.current !== text && !(written && selecting(post))) shown.current = text;
  const held = shown.current !== text;
  useEffect(() => {
    if (!held) return;
    const release = () => { if (!selecting(post)) redraw(); };
    document.addEventListener('selectionchange', release);
    // It may have ended before this ran.
    release();
    return () => document.removeEventListener('selectionchange', release);
  }, [held, post]);
  return shown.current;
}
