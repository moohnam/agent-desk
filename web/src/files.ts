import { useEffect, useRef, useState, type RefObject } from 'react';
import { inputElement, type DeskInput } from './EditorInput.tsx';
import { api } from './api.ts';

declare global {
  interface Window { __AGENT_DESK_APP__?: boolean }
  interface WindowEventMap {
    'desk-drag': CustomEvent<{ over: boolean }>;
    'desk-drop': CustomEvent<DeskDrop>;
  }
}

/**
 * Whether the page runs in the desktop app (desktop/), which hands files dropped on its window over
 * by path ('desk-drop'). A browser can't see a dropped file's path, so there files are uploaded.
 */
export function useDeskApp(): boolean {
  const [app, setApp] = useState(() => window.__AGENT_DESK_APP__ === true);
  useEffect(() => {
    const on = () => setApp(true);
    window.addEventListener('desk-app', on);
    return () => window.removeEventListener('desk-app', on);
  }, []);
  return app;
}

/** A drop on the app window: files by path, or what a drag from a web page carried. */
interface DeskDrop { paths: string[]; images?: {id:string;path:string;name:string;size:number;type:string}[]; url?: string | null; html?: string | null }

function webAddress(url: string | null | undefined, src: string | null | undefined): string | null {
  for (const candidate of [src, ...(url?.split(/\r?\n/) ?? [])]) {
    if (!candidate?.trim() || candidate.trimStart().startsWith('#')) continue;
    try {
      const address = new URL(candidate.trim());
      if ((address.protocol === 'https:' || address.protocol === 'http:') && !address.username && !address.password) return address.href;
    } catch { /* A browser can include non-URL entries in its drag data. */ }
  }
  return null;
}

/** Paths as message text: in backticks, so Markdown leaves them alone and spaces stay inside. */
const isSupportedImage = (file: File) => ['image/png','image/jpeg','image/webp'].includes(file.type) || !file.type && /\.(png|jpe?g|webp)$/i.test(file.name);

export const pathText = (paths: string[]) => paths.map((p) => (p.includes('`') ? `"${p}"` : `\`${p}\``)).join(' ');

// The field a drop goes into: the one focused last, else the first one shown.
let lastFocused: HTMLElement | null = null;
document.addEventListener('focusin', (e) => {
  if (e.target instanceof HTMLElement && e.target.matches('textarea, [data-desk-input]') && e.target.closest('.cmp-field')) lastFocused = e.target;
});
const dropTarget = () => (lastFocused?.isConnected ? lastFocused : document.querySelector<HTMLElement>('.cmp-field textarea, .cmp-field [data-desk-input]'));

export const REMOTE_FILES = '파일을 공유 러너에 먼저 옮긴 뒤 원격 경로를 입력하세요';
export const SHARED_FILES = '공유 요청에는 이 기기의 파일이나 이미지를 첨부할 수 없습니다';

/**
 * `remote`: why files of this device cannot be used here.
 * Files for a compose field: paths dropped on the app window, and files dropped on the field or
 * picked in a browser. Image handlers own attachment drafts; other files insert paths at the caret.
 */
export function useFileDrop(inputRef: RefObject<DeskInput | null>, value: string, onChange: (v: string) => void, remote: string | false = false, images: {
  onImages?: (files: File[]) => void;
  onPendingImages?: (files: {name:string;size:number;load:()=>Promise<File>}[]) => void;
  onUploadingChange?: (count: number) => void;
} = {}) {
  const [over, setOver] = useState(false);
  const [uploading, setUploading] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  const pendingUploads = useRef(0);
  const latest = useRef({ value, onChange, remote, ...images });
  latest.current = { value, onChange, remote, ...images };
  useEffect(() => {
    mounted.current = true;
    latest.current.onUploadingChange?.(pendingUploads.current);
    return () => { mounted.current = false; latest.current.onUploadingChange?.(0); };
  }, []);
  const changeUploading = (count: number) => {
    pendingUploads.current += count;
    if (mounted.current) {
      setUploading(pendingUploads.current);
      latest.current.onUploadingChange?.(pendingUploads.current);
    }
  };

  const insert = (paths: string[], raw?: string) => {
    const ta = inputRef.current;
    if (!mounted.current || !ta || (!paths.length && !raw)) return;
    const { value, onChange } = latest.current;
    const element = inputElement(ta);
    const focused = element === document.activeElement || lastFocused === element;
    const at = focused ? ta.selectionStart : value.length;
    const end = focused ? ta.selectionEnd : value.length;
    const before = value.slice(0, at), after = value.slice(end);
    const text = `${before && !/\s$/.test(before) ? ' ' : ''}${raw ?? pathText(paths)}${/^\s/.test(after) ? '' : ' '}`;
    // Uploads can complete in one React batch; the next insert needs the updated text and caret.
    const next = before + text + after;
    latest.current.value = next;
    if ('replaceRange' in ta) {
      ta.replaceRange(at, end, text);
      ta.focus();
    } else {
      const pos = at + text.length;
      ta.value = next;
      ta.setSelectionRange(pos, pos);
      onChange(next);
      requestAnimationFrame(() => { if (inputRef.current === ta) { ta.focus(); ta.setSelectionRange(pos, pos); } });
    }
  };

  useEffect(() => {
    const drag = (e: CustomEvent<{ over: boolean }>) => setOver(e.detail.over && dropTarget() === inputElement(inputRef.current));
    const drop = (e: CustomEvent<DeskDrop>) => {
      setOver(false);
      if (dropTarget() !== inputElement(inputRef.current)) return;
      const {remote,onPendingImages} = latest.current;
      if (remote && (e.detail.paths.length || e.detail.images?.length)) {
        setError(remote === REMOTE_FILES ? '이 기기의 파일 경로는 공유 러너에서 사용할 수 없습니다. 파일을 공유 러너에 먼저 옮긴 뒤 원격 경로를 입력하세요.' : remote);
        return;
      }
      const images = onPendingImages ? e.detail.images ?? [] : [];
      if (images.length) {
        setError(null);
        try {
          onPendingImages!(images.map(image => ({name:image.name,size:image.size,load:async () => {
            const invoke = (window as Window & {__TAURI__?:{core?:{invoke?:<T>(command:string,args:Record<string,unknown>)=>Promise<T>}}}).__TAURI__?.core?.invoke;
            if (!invoke) throw new Error('앱에서 첨부 이미지를 읽을 수 없습니다');
            const bytes = await invoke<ArrayBuffer | number[]>('desk_take_dropped_image',{id:image.id});
            return new File([Array.isArray(bytes) ? Uint8Array.from(bytes) : bytes],image.name,{type:image.type});
          }})));
        } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
      }
      const imagePaths = new Set(images.map(image => image.path));
      if (e.detail.paths.length || images.length) insert(e.detail.paths.filter(path => !imagePaths.has(path)));
      else fromWeb(e.detail.url, e.detail.html);
    };
    window.addEventListener('desk-drag', drag);
    window.addEventListener('desk-drop', drop);
    return () => { window.removeEventListener('desk-drag', drag); window.removeEventListener('desk-drop', drop); };
  }, [inputRef,remote]);

  /** Images join the attachment draft; other files upload and insert their saved paths. */
  const upload = async (files: File[]) => {
    if (!files.length) return;
    const {remote,onImages} = latest.current;
    if(remote){setError(remote);return;}
    setError(null);
    if (onImages) {
      const images = files.filter(file => isSupportedImage(file));
      if (images.length) {
        try { onImages(images); }
        catch (error) { setError(error instanceof Error ? error.message : String(error)); }
        files = files.filter(file => !isSupportedImage(file));
      }
    }
    if (!files.length) return;
    changeUploading(files.length);
    try {
      const paths: string[] = [];
      for (const file of files) {
        try { paths.push((await api.upload(file)).path); }
        catch (e) { if (mounted.current) setError(`${file.name}: ${e instanceof Error ? e.message : String(e)}`); }
      }
      if (!mounted.current) return;
      if (latest.current.remote) { setError(latest.current.remote); return; }
      insert(paths);
    } finally {
      changeUploading(-files.length);
    }
  };
  function fromWeb(url: string | null | undefined, html: string | null | undefined, files: File[] = []) {
    let img: Element | null = null;
    if (html) {
      // Keep dragged elements inert while reading the image address.
      const template = document.createElement('template');
      template.innerHTML = html;
      img = template.content.querySelector('img');
    }
    const address = webAddress(url, img?.getAttribute('src'));
    if (address) {
      setError(null);
      insert([], address);
    } else if (files.length) {
      void upload(files);
    } else if (url || img) {
      setError('웹 주소를 가져올 수 없습니다. 이미지를 파일로 저장한 뒤 첨부하세요.');
    } else {
      return false;
    }
    return true;
  }

  return { over, uploading, error, upload, fromWeb, setOver };
}
