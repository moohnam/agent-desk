import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { splitId } from './federation.ts';
import { api, ApiError } from './api.ts';
import { writeClipboardText } from './clipboard.ts';
import { isCodeLink, isDocumentLink } from './documentLinks.ts';
import { ContextMenu } from './ContextMenu.tsx';
import { pickFileApp } from './FileAppPicker.tsx';
import type { FileOpenOptions } from '../../shared/file-open.ts';

export type ExtraMenu = (close: (focus?: boolean) => void) => ReactNode;
export type FileTarget = {
  taskId: string; path: string; previewId?: string;
  /** `path` is a real absolute pathname (the code view), not a link to decode. */
  literal?: boolean;
  /** The view shows another version, so only the file as it is now can open; what to say about that. */
  current?: string;
  /** Why this view has no file to open. */
  unavailable?: string;
};

/** The right-click menu for a file. The target is fixed when the menu opens, whatever the view selects next. */
export function useFileMenu(extraMenu?: ExtraMenu) {
  const [menu, setMenu] = useState<{x:number; y:number; target:FileTarget; anchor:HTMLElement} | null>(null);
  const [notice, setNotice] = useState('');
  const open = useCallback((event: MouseEvent<HTMLElement>, target: FileTarget) => {
    event.preventDefault(); event.stopPropagation();
    const box = event.currentTarget.getBoundingClientRect();
    setNotice(''); setMenu({x:event.clientX || box.left, y:event.clientY || box.bottom, target, anchor:event.currentTarget});
  }, []);
  const close = (focus = false) => { setMenu(null); if (focus) menu?.anchor.focus(); };
  const reset = useCallback(() => { setMenu(null); setNotice(''); }, []);
  return { open, reset, notice, setNotice, menu: menu && createPortal(<PathMenu {...menu.target} x={menu.x} y={menu.y}
    extraMenu={extraMenu} onClose={close} onCopied={() => { setNotice('원본 경로를 복사했습니다.'); close(true); }} />, document.body) };
}

const validPath = (path: unknown): path is string => typeof path === 'string' && path.startsWith('/') && path.length <= 4096 && !/[\x00-\x1f]/.test(path);
/** Older routes drop such an ending as a line number, even from a real pathname. */
const lineLike = (path: string) => /(:\d+(:\d+)?(-\d+)?|#L\d+(-L?\d+)?)$/.test(path);
const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
type Resolved = { path?:string; canReveal?:boolean; canOpenCopy?:boolean; options?:FileOpenOptions };

async function resolveFile(href: string, { taskId, path, literal, previewId }: FileTarget, signal: AbortSignal): Promise<Resolved> {
  if (!splitId(taskId)[0]) try {
    const options = await api.fileOpenOptions(path, taskId, literal, signal);
    if (validPath(options?.path)) return { path: options.path, canReveal: true, options };
  } catch (error) {
    // Another device, a remote runner or an older hub: the link can still be copied or downloaded.
    if (!(error instanceof ApiError) || !([403, 409].includes(error.status) || error.status === 404 && /^(no route|HTTP 404)/.test(error.message))) throw error;
  }
  // These routes read a line suffix into every name, so they would answer for a neighbouring file.
  if (literal && lineLike(path)) throw new Error('이름이 줄 번호처럼 끝나는 파일은 이 연결에서 열 수 없습니다.');
  const value = await api.filePath(href, taskId, previewId, signal).catch(error => {
    // Only the formats whose pathname can be copied are limited; other files still download.
    if (error instanceof ApiError && error.status === 400 && !isDocumentLink(href) && !isCodeLink(href)) return {} as Resolved;
    throw error;
  });
  if (value.path !== undefined && !validPath(value.path)) throw new Error('원본 절대 경로를 확인하지 못했습니다');
  return value;
}

function PathMenu({extraMenu,x,y,onClose,onCopied,...target}:FileTarget&{extraMenu?:ExtraMenu;x:number;y:number;onClose:(focus?:boolean)=>void;onCopied:()=>void}) {
  const { path, taskId, previewId, literal, current, unavailable } = target;
  // Always the link itself: a resolved pathname would be decoded a second time.
  const href = literal ? encodePath(path) : path;
  const root = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null), manual = useRef<HTMLTextAreaElement>(null);
  const active = useRef(true);
  const [file,setFile] = useState<Resolved>();
  const [error,setError] = useState(''),[fallback,setFallback] = useState(false),[busy,setBusy] = useState(false);
  useEffect(() => {
    let alive = true; active.current = true; const controller = new AbortController();
    root.current?.focus();
    // Resolve on menu open, leaving the actual copy inside its own user gesture (Safari/WebView).
    if (!unavailable) void resolveFile(href,{taskId,path,literal,previewId},AbortSignal.any([controller.signal,AbortSignal.timeout(15_000)])).then(value => {
      if (alive) setFile(value);
    }, error => { if (alive) {
      const message = messageOf(error);
      setError(message === 'HTTP 404' || message.startsWith('no route') ? '원본 경로 복사를 사용하려면 허브와 러너를 업데이트해 주세요.'
        : literal && error instanceof ApiError && error.status === 404 ? '현재 작업 폴더에 이 파일이 없습니다.' : message);
    } });
    return () => { alive = false; active.current = false; controller.abort(); };
  },[href,path,taskId,previewId,literal,unavailable]);
  useEffect(() => { if (file && document.activeElement === root.current) button.current?.focus(); },[file]);
  useEffect(() => { if (fallback) { manual.current?.focus(); manual.current?.select(); } },[fallback]);
  const copy = async () => {
    if (!file?.path || !button.current) return;
    const copied = await writeClipboardText(file.path, button.current);
    if (!active.current) return;
    if (copied) onCopied(); else setFallback(true);
  };
  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true); setError('');
    try { await action(); if (active.current) onClose(true); }
    catch (error) { if (active.current) { setError(messageOf(error)); setBusy(false); } }
  };
  const download = async () => {
    const [source, task] = splitId(taskId);
    const query = new URLSearchParams({source, task_id:task, href, ...(previewId && {preview_id:previewId})});
    const response = await fetch('/api/file-download?' + query);
    if (!response.ok) throw new Error((await response.json()).error ?? '원본 다운로드에 실패했습니다.');
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url; link.download = file?.path?.split('/').at(-1) || decodeURIComponent(href.split('/').at(-1) ?? '') || 'document';
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };
  const native = Boolean((window as {__TAURI__?: unknown}).__TAURI__), shared = Boolean(splitId(taskId)[0]);
  const options = file?.options, primary = options?.primary, editor = options?.editor;
  const openCopy = shared && (file?.canOpenCopy ?? native);
  const prefix = current ? '현재 파일을 ' : '';
  const item = (label: string, action: () => void, note?: string, disabled = false) =>
    <button key={label} className="item" role="menuitem" disabled={disabled || busy} onClick={action}><span>{label}</span>{note && <small className="muted">{note}</small>}</button>;
  const openWith = (app: string) => () => { void run(() => api.openFileWith({href:path, taskId, literal, path:options!.path}, app)); };
  const pick = (purpose: 'open' | 'editor') => () => {
    onClose(true);
    pickFileApp({purpose, current:!!current, file:{href:path, taskId, literal, path:options!.path, ext:options!.ext}});
  };
  return <ContextMenu x={x} y={y} label="파일 링크" width={344} height={extraMenu ? 460 : 256} rootRef={root} navigation={!fallback} onClose={onClose}>
    {current && !unavailable && <p className="lbl">{current}</p>}
    <button ref={button} className="item" role="menuitem" disabled={!file?.path} onClick={()=>{void copy();}}>원본 파일 경로 복사</button>
    {options ? <>
      {item('Finder에서 보기', openWith('finder'))}
      {primary && <>{item(prefix + (primary.id || primary.name === 'Finder' ? `${primary.name}에서 열기` : `${primary.name}으로 열기`), openWith('primary'),
        primary.linked ? options.ext + ' 연결 앱' : primary.id ? 'macOS 기본 앱' : undefined, !!primary.problem)}
        {primary.problem && <p className="lbl" role="status">{primary.problem}</p>}</>}
      {options.editable && (!editor || editor.problem ? item(prefix ? '현재 파일을 열 편집기 선택…' : '편집기 선택…', pick('editor'), editor?.problem && `${editor.name} 사용 불가`)
        : editor.id !== primary?.id && item(`${prefix}편집기(${editor.name})에서 열기`, openWith('editor')))}
      {options.choosable && item(prefix + '다른 앱으로 열기…', pick('open'))}
    </> : file?.canReveal ? <>
      {item('Finder에서 보기', () => { void run(() => api.revealFile(href,taskId,previewId)); })}
      {/* An older hub or local authority reads a relative link in the task folder, not in the registered worktree shown here. */}
      {item(prefix + '기본 앱으로 열기', () => { void run(() => api.open(encodePath(file.path!),taskId)); },
        lineLike(file.path ?? '') ? '이름이 줄 번호처럼 끝나 열 수 없습니다' : undefined, !file.path || lineLike(file.path))}
    </> : unavailable ? item('앱으로 열기', () => {}, undefined, true) : <>
      {openCopy && item(prefix + '사본으로 열기', () => { void run(() => api.open(href,taskId)); }, '수정해도 원본에 반영되지 않음', !file)}
      {!(openCopy && native) && item('원본 파일 다운로드', () => { void run(download); }, undefined, !file)}
    </>}
    {unavailable && <p className="lbl" role="status">{unavailable}</p>}
    {!file && !error && !unavailable && <p className="lbl" role="status">원본 경로를 확인하는 중…</p>}
    {extraMenu && <><hr/>{extraMenu(onClose)}</>}
    {error && <p className="lbl" role="alert">{error}</p>}
    {fallback && <><p className="lbl">자동 복사를 사용할 수 없습니다. 선택된 경로를 직접 복사해 주세요.</p>
      <textarea ref={manual} value={file?.path} readOnly aria-label="원본 파일 경로" style={{width:'100%',boxSizing:'border-box'}} /></>}
  </ContextMenu>;
}
