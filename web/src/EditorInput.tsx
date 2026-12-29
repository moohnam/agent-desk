import { useMarkdownAssist } from './booleanSetting.ts';
import { markdownBreak, markdownKey, markdownSelection } from './markdownEdit.ts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useEditorMode } from './editorMode.ts';
import { holdsImeEscape, imeKey, releaseImeEscape, startEscapeStroke } from './keys.ts';
import { breakLine, indentationKey, indentTextarea } from './editorIndent.ts';
import { replaceFieldText } from './emacsKeys.ts';

const webkit = typeof navigator !== 'undefined' && /AppleWebKit/.test(navigator.userAgent) &&
  !/(?:Chrome|Chromium|Edg)\//.test(navigator.userAgent);

export type DeskInput = HTMLTextAreaElement | {
  element: HTMLElement;
  selectionStart: number;
  selectionEnd: number;
  focus(): void;
  setSelectionRange(start: number, end: number): void;
  replaceRange(from: number, to: number, text: string): void;
};

export const deskInputSelector = 'textarea, [data-desk-input]';
export const inputElement = (input: DeskInput | null) => input && ('element' in input ? input.element : input);
export const editorText = (text: string) => text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;

/** Makes the edit as typing would, so it can be undone, and leaves the caret by the same letters and in the editor. */
export function editInput(input: DeskInput, { from, to, insert }: { from: number; to: number; insert: string }) {
  const element = inputElement(input)!;
  // Letters still being composed are taken first; Safari leaves the editor focused when a button is pressed.
  if (document.activeElement === element) element.blur();
  input.focus();
  const move = (at: number) => at >= to ? at + insert.length - (to - from) : Math.min(at, from + insert.length);
  const start = move(input.selectionStart), end = move(input.selectionEnd);
  if ('replaceRange' in input) { input.replaceRange(from, to, insert); input.setSelectionRange(start, end); }
  else replaceFieldText(input, from, to, insert, { start, end });
}

export interface EditorProps {
  inputRef: RefObject<DeskInput | null>;
  id: string;
  rows: number;
  value: string;
  label?: string;
  placeholder?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  onChange(value: string, caret: number): void;
  onSelect?(caret: number): void;
  onFocus?(): void;
  onBlur?(): void;
  onMode?(insert: boolean): void;
  onKey?(event: KeyboardEvent, context: { insert: boolean; leave: boolean }): void;
}

type VimInput = typeof import('./VimInput.tsx').VimInput;
let loadedVim: VimInput | undefined;
let loading: Promise<VimInput> | undefined;
const loadVim = () => loading ??= import('./VimInput.tsx').then(module => loadedVim = module.VimInput).catch(error => {
  loading = undefined;
  throw error;
});

export function EditorInput(props: EditorProps) {
  const { inputRef, onMode } = props;
  const markdown = useMarkdownAssist();
  const vim = useEditorMode() === 'vim';
  const [Loaded, setLoaded] = useState(() => vim ? loadedVim : undefined);
  const [failed, setFailed] = useState(false);
  const [composing, setComposing] = useState(false);
  const composingNow = useRef(false);
  const compositionEnd = useRef(-Infinity);
  const [startInInsert, setStartInInsert] = useState(true);
  const escapeArmed = useRef(false);
  const imeEscapeDown = useRef<number>(undefined);
  const tabFocus = useRef(false);
  const native = useRef<HTMLTextAreaElement>(null);
  const handoff = useRef<{ focused: boolean; start: number; end: number }>(undefined);
  const attach = useCallback((element: HTMLTextAreaElement | null) => {
    if (element) {
      native.current = element;
      inputRef.current = element;
    } else {
      const input = native.current;
      const target = handoff.current;
      if (input && target) {
        target.focused = input === document.activeElement;
        target.start = input.selectionStart;
        target.end = input.selectionEnd;
      }
      if (inputRef.current === input) inputRef.current = null;
      native.current = null;
    }
  }, [inputRef]);
  useEffect(() => {
    if (!vim) { setLoaded(undefined); setFailed(false); setStartInInsert(true); escapeArmed.current = false; imeEscapeDown.current = undefined; handoff.current = undefined; return; }
    if (composing || Loaded) return;
    let active = true;
    void loadVim().then(component => {
      if (!active || composingNow.current) return;
      const input = native.current;
      handoff.current = input ? { focused: input === document.activeElement, start: input.selectionStart, end: input.selectionEnd } : undefined;
      setLoaded(() => component);
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [vim, composing, Loaded]);
  const showVim = vim && !!Loaded;
  const pending = vim && !failed;
  const readOnly = pending && !startInInsert && !composing;
  useEffect(() => { if (!showVim) onMode?.(!readOnly); }, [showVim, readOnly, onMode]);
  // An IME Enter can confirm a candidate without inserting a newline.
  // Only handle an actual browser line break that the keydown path left alone.
  useLayoutEffect(() => {
    const input = native.current;
    if (showVim || !input || !markdown) return;
    const lineBreak = (event: InputEvent) => {
      if (!event.cancelable || event.defaultPrevented || input.readOnly || input.disabled ||
          !['insertLineBreak','insertParagraph'].includes(event.inputType) ||
          input.selectionStart !== input.selectionEnd) return;
      const edit = markdownBreak(input.value, input.selectionStart);
      if (!edit) return;
      event.preventDefault();
      if (composingNow.current) { input.blur(); input.focus({preventScroll:true}); }
      replaceFieldText(input, edit.from, edit.to, edit.insert, edit);
    };
    input.addEventListener('beforeinput', lineBreak);
    return () => input.removeEventListener('beforeinput', lineBreak);
  }, [markdown, showVim]);
  if (showVim) return <Loaded {...props} handoff={handoff.current} startInInsert={startInInsert}
    startEscapeArmed={escapeArmed.current} startImeEscapeDown={imeEscapeDown.current} />;

  return <>
    <textarea id={props.id} className="input" ref={attach} rows={props.rows} value={props.value} aria-label={props.label}
      placeholder={props.placeholder} disabled={props.disabled} readOnly={readOnly} autoFocus={props.autoFocus}
      aria-description="Tab 들여쓰기, Shift+Tab 내어쓰기. Ctrl+M 뒤 Tab으로 초점 이동."
      onChange={e => { if (!readOnly) props.onChange(e.target.value, e.target.selectionStart); }}
      onSelect={e => props.onSelect?.(e.currentTarget.selectionStart)}
      onFocus={props.onFocus} onBlur={() => {
        escapeArmed.current = false; imeEscapeDown.current = undefined; tabFocus.current = false; props.onBlur?.();
      }}
      onPointerDown={() => { escapeArmed.current = false; }}
      onCompositionStart={() => { composingNow.current = true; setComposing(true); }}
      onCompositionEnd={e => {
        composingNow.current = false; setComposing(false);
        if (e.nativeEvent.isTrusted) compositionEnd.current = performance.now();
      }}
      onKeyUp={e => { imeEscapeDown.current = releaseImeEscape(imeEscapeDown.current, e.nativeEvent); }}
      onKeyDown={e => {
        const escape = e.key === 'Escape' || (e.code === 'Escape' && imeKey(e.nativeEvent));
        if (pending && escape && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
          const plain = !imeKey(e.nativeEvent) && !composingNow.current;
          if (!e.repeat && !holdsImeEscape(imeEscapeDown.current, e.nativeEvent)) {
            if (!startInInsert && escapeArmed.current && plain) e.currentTarget.blur();
            else {
              imeEscapeDown.current = startEscapeStroke(e.nativeEvent);
              escapeArmed.current = true;
              setStartInInsert(false);
            }
          }
          if (plain) e.preventDefault();
          e.stopPropagation();
          return;
        }
        imeEscapeDown.current = undefined;
        escapeArmed.current = false;
        if (!composingNow.current && !imeKey(e.nativeEvent) && e.ctrlKey && e.code === 'KeyM' &&
          !e.shiftKey && !e.altKey && !e.metaKey && !e.defaultPrevented) {
          tabFocus.current = true;
          e.preventDefault();
          return;
        }
        if (tabFocus.current && e.key === 'Tab') { tabFocus.current = false; return; }
        if (!['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) tabFocus.current = false;
        if (composingNow.current) return;
        // WebKit can emit an unmarked Enter immediately after a trusted IME commit.
        // Match VimInput's guard without delaying ordinary keys or Chromium input.
        if (e.key === 'Enter' && webkit && performance.now() - compositionEnd.current < 100) {
          e.stopPropagation();
          return;
        }
        props.onKey?.(e.nativeEvent, { insert: !readOnly, leave: !pending });
        if (readOnly) return;
        const input = e.currentTarget;
        const key = indentationKey(e.nativeEvent);
        if (markdown && (key === 'newline' || markdownKey(e.nativeEvent))) {
          const { value, selectionStart: start, selectionEnd: end } = input;
          const edit = key === 'newline'
            ? (start === end ? markdownBreak(value, start) : undefined)
            : markdownSelection(value, start, end, e.key);
          if (edit) {
            e.preventDefault();
            replaceFieldText(input, edit.from, edit.to, edit.insert, edit);
            return;
          }
        }
        if (!key) return;
        if (key === 'newline') {
          const { from, to, insert } = breakLine(input.value, input.selectionStart, input.selectionEnd);
          if (insert === '\n') return; // Use native editing for a plain newline.
          e.preventDefault();
          replaceFieldText(input, from, to, insert);
          return;
        }
        e.preventDefault();
        const edit = indentTextarea(key, input.value, input.selectionStart, input.selectionEnd);
        if (edit) replaceFieldText(input, edit.from, edit.to, edit.insert, edit);
      }} />
    {vim && <div className="editor-mode muted small" role="status">{failed ? 'Vim 편집기를 불러오지 못했습니다. 기본 입력창을 사용 중입니다.' : 'Vim 편집기를 불러오는 중입니다.'}</div>}
  </>;
}
