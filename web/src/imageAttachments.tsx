import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

function Thumbnail({src,name}: {src?: string; name: string}) {
  const [broken,setBroken] = useState(false);
  const [open,setOpen] = useState(false);
  if (!src || broken) return <span className="thumb"><span className="thumb-empty" aria-hidden="true" /></span>;
  // The name is printed beside it, so the image itself is decorative.
  return <>
    <button type="button" className="thumb" onClick={() => setOpen(true)} aria-label={`${name} 크게 보기`}>
      <img src={src} alt="" draggable={false} onError={() => setBroken(true)} />
    </button>
    {open && <ImagePreview src={src} name={name} onClose={() => setOpen(false)} />}
  </>;
}

function ImagePreview({src,name,onClose}: {src: string; name: string; onClose: () => void}) {
  const close = useRef<HTMLButtonElement>(null);
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    close.current?.focus();
    // Capture Esc before the thread view treats it as leaving the input.
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); latest.current(); } };
    window.addEventListener('keydown',key,true);
    return () => { window.removeEventListener('keydown',key,true); opener?.focus(); };
  }, []);
  return createPortal(<div className="image-preview" role="dialog" aria-modal="true" aria-label={name} onClick={onClose}>
    <figure onClick={event => event.stopPropagation()}>
      <img src={src} alt={name} />
      <figcaption><span>{name}</span><button ref={close} type="button" className="btn" onClick={onClose}>닫기 <kbd>Esc</kbd></button></figcaption>
    </figure>
  </div>, document.body);
}
import { api, workspaceOperationId } from './api.ts';
import { getDraft, setSharedDraft, useDraftSync } from './drafts.ts';
import { pathText } from './files.ts';
import { MAX_DRAFT_IMAGES, MAX_IMAGE_BYTES } from '../../shared/image-attachments.ts';

export interface ImageAttachment { id: string; name: string; status: 'uploading' | 'ready' | 'failed'; path?: string; error?: string }
const files = new Map<string, File>();
/** This tab's pasted bytes, shown before the upload finishes and kept after it. */
const previews = new Map<string, string>();
const active = new Set<string>();
const keyOf = (draft: string) => `images:${draft}`;
export function draftImages(draft: string): ImageAttachment[] {
  return getDraft<ImageAttachment[]>(keyOf(draft)) ?? [];
}
function write(draft: string, images: ImageAttachment[]) {
  setSharedDraft(keyOf(draft), images, {empty: !images.length, taskId: draft.startsWith('reply:') ? draft.slice(6) : undefined});
}
function update(draft: string, id: string, change: Partial<ImageAttachment>) {
  write(draft, draftImages(draft).map(item => item.id === id ? {...item, ...change} : item));
}
async function upload(draft: string, id: string) {
  const file = files.get(id);
  if (!file || active.has(id)) return;
  active.add(id); update(draft,id,{status:'uploading',error:undefined});
  try {
    const result = await api.upload(file, true);
    if (typeof result.path !== 'string' || !result.path.startsWith('/')) throw new Error('첨부 파일 경로를 확인하지 못했습니다');
    update(draft,id,{status:'ready',path:result.path}); files.delete(id);
  } catch (error) { update(draft,id,{status:'failed',error:error instanceof Error ? error.message : String(error)}); }
  finally { active.delete(id); }
}
export function appendImages(draft: string, incoming: File[]) {
  const previous = draftImages(draft);
  if (incoming.length + previous.length > MAX_DRAFT_IMAGES) throw new Error(`이미지는 초안마다 최대 ${MAX_DRAFT_IMAGES}개까지 첨부할 수 있습니다`);
  if (incoming.some(file => file.size > MAX_IMAGE_BYTES)) throw new Error('이미지는 파일마다 최대 20 MiB까지 첨부할 수 있습니다');
  const next = incoming.map(file => { const id = workspaceOperationId(); files.set(id,file); previews.set(id,URL.createObjectURL(file)); return {id,name:file.name || '클립보드 이미지',status:'uploading' as const}; });
  // Publish synchronously, before a second paste or a submit shortcut can run.
  write(draft,[...previous,...next]);
  for (const item of next) void upload(draft,item.id);
}
export function removeImages(draft: string, ids: string[]) {
  write(draft,draftImages(draft).filter(item => !ids.includes(item.id)));
  ids.forEach(id => { files.delete(id); const url = previews.get(id); if (url) URL.revokeObjectURL(url); previews.delete(id); });
}
/** Another tab or a reload has only the saved path; the hub serves it back from its uploads dir. */
function thumbnail(image: ImageAttachment) {
  return previews.get(image.id) ?? (image.path ? `/api/uploads?path=${encodeURIComponent(image.path)}` : undefined);
}
export function SentImages({paths}: {paths: string[]}) {
  if (!paths.length) return null;
  return <ul className="image-attachments sent" aria-label="첨부 이미지">
    {paths.map(path => { const name = path.split('/').at(-1) ?? path; return <li key={path} title={path}>
      <Thumbnail src={`/api/uploads?path=${encodeURIComponent(path)}`} name={name} />
    </li>; })}
  </ul>;
}
export function withImages(text: string, images: ImageAttachment[]) {
  return images.length ? `${text.trimEnd()}\n\n첨부 이미지: ${pathText(images.flatMap(image => image.path ? [image.path] : []))}` : text;
}
export function useImageAttachments(draft: string) {
  // The upload can belong to another tab. Absence from this tab's active set is not failure.
  const [images,setImages] = useState(() => draftImages(draft));
  useDraftSync<ImageAttachment[]>(keyOf(draft), value => setImages(value ?? []));
  return {images, blocked: images.some(item => item.status !== 'ready')};
}
export function ImageAttachments({draft,images,disabled=false,onEdit}: {draft:string;images:ImageAttachment[];disabled?:boolean;onEdit?:()=>void}) {
  if (!images.length) return null;
  return <ul className="image-attachments" aria-label="첨부 이미지" aria-live="polite">
    {images.map(image => {
      const status = image.status === 'uploading' ? (active.has(image.id) ? '올리는 중…' : '업로드 완료 대기 · 진행 중인 창을 닫았다면 제거 후 다시 붙여넣어 주세요') : image.status === 'failed' ? image.error ?? '업로드 실패' : '첨부 준비됨';
      const src = thumbnail(image);
      return <li key={image.id} className={image.status} title={`${image.name} · ${status}`}>
        <Thumbnail key={src} src={src} name={image.name} />
        <span className="name">{image.name}</span>
        <span className={image.status === 'failed' ? 'error' : 'muted'}>{status}</span>
        {image.status === 'failed' && files.has(image.id) && <button type="button" className="link retry" disabled={disabled} onClick={() => { onEdit?.(); void upload(draft,image.id); }}>다시 시도</button>}
        <button type="button" className="remove" disabled={disabled} onClick={() => { onEdit?.(); removeImages(draft,[image.id]); }} aria-label={`${image.name} 첨부 제거`}>×</button>
      </li>;
    })}
  </ul>;
}
