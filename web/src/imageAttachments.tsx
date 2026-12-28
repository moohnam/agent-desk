import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Images, X } from 'lucide-react';
import { PHONE, useMedia } from './media.ts';
import { AttachmentImageContext, type AttachmentImage } from './AttachmentImagePane.tsx';

function Thumbnail({src,name,image,onOpen,onError,fullscreen=false}: {src?: string; name: string; image?: AttachmentImage; onOpen?: () => void; onError?: () => void; fullscreen?: boolean}) {
  const [broken,setBroken] = useState(false);
  const openImage = useContext(AttachmentImageContext);
  const phone = useMedia(PHONE);
  if (!src || broken) return <span className="thumb"><span className="thumb-empty" aria-hidden="true" /></span>;
  return <button type="button" className="thumb" onClick={() => { if (image) { openImage(image,fullscreen || phone); onOpen?.(); } }} aria-label={`${name} 크게 보기`}>
    <img src={src} alt="" draggable={false} onError={() => {setBroken(true);onError?.();}} />
  </button>;
}

import { api, workspaceOperationId } from './api.ts';
import { getDraft, setSharedDraft, subscribeDraftChanges, useDraftSync } from './drafts.ts';
import { pathText } from './files.ts';
import { MAX_DRAFT_IMAGES, MAX_IMAGE_BYTES } from '../../shared/image-attachments.ts';

export interface ImageAttachment { id: string; name: string; status: 'uploading' | 'ready' | 'failed'; path?: string; error?: string }
const files = new Map<string, File>();
/** This tab's pasted bytes, shown before the upload finishes and kept after it. */
const previews = new Map<string, {draft:string;url:string}>();
/** How this tab's uploads ended. */
const finished = new Map<string, Partial<ImageAttachment>>();
subscribeDraftChanges(() => {
  if (!previews.size) return;
  const live = new Map<string, Map<string, ImageAttachment>>();
  for (const [id,preview] of previews) {
    if (!live.has(preview.draft)) live.set(preview.draft,new Map(draftImages(preview.draft).map(image => [image.id,image])));
    const image = live.get(preview.draft)!.get(id), ended = finished.get(id);
    // Another window saved the list as it was before the upload ended.
    if (image?.status === 'uploading' && ended) { update(preview.draft,id,ended); return; }
    if (image) continue;
    files.delete(id); finished.delete(id);
    URL.revokeObjectURL(preview.url);
    previews.delete(id);
  }
});
const active = new Set<string>();
const keyOf = (draft: string) => `images:${draft}`;
export function draftImages(draft: string): ImageAttachment[] {
  return getDraft<ImageAttachment[]>(keyOf(draft)) ?? [];
}
/** Saved at once: a list another window has not heard of would be written over by its own. */
function write(draft: string, images: ImageAttachment[]) {
  setSharedDraft(keyOf(draft), images, {now: true, empty: !images.length, taskId: draft.startsWith('reply:') ? draft.slice(6) : undefined});
}
function update(draft: string, id: string, change: Partial<ImageAttachment>) {
  if (change.status === 'uploading') finished.delete(id); else finished.set(id,change);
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
  const next = incoming.map(file => { const id = workspaceOperationId(); files.set(id,file); previews.set(id,{draft,url:URL.createObjectURL(file)}); return {id,name:file.name || '클립보드 이미지',status:'uploading' as const}; });
  // Publish synchronously, before a second paste or a submit shortcut can run.
  write(draft,[...previous,...next]);
  for (const item of next) void upload(draft,item.id);
}
/** Reserve the original draft before native file reads can yield to another input or thread. */
export function appendPendingImages(draft: string, incoming: {name:string;size:number;load:()=>Promise<File>}[]) {
  const previous = draftImages(draft);
  if (incoming.length + previous.length > MAX_DRAFT_IMAGES) throw new Error(`이미지는 초안마다 최대 ${MAX_DRAFT_IMAGES}개까지 첨부할 수 있습니다`);
  if (incoming.some(image => image.size > MAX_IMAGE_BYTES)) throw new Error('이미지는 파일마다 최대 20 MiB까지 첨부할 수 있습니다');
  const next = incoming.map(image => ({id:workspaceOperationId(),name:image.name,status:'uploading' as const}));
  next.forEach(image => active.add(image.id));
  write(draft,[...previous,...next]);
  incoming.forEach((image,index) => {
    const {id} = next[index];
    void (async () => {
      try {
        const file = await image.load();
        if (!draftImages(draft).some(item => item.id === id)) return;
        if (file.size > MAX_IMAGE_BYTES) throw new Error('이미지는 파일마다 최대 20 MiB까지 첨부할 수 있습니다');
        files.set(id,file);
        previews.set(id,{draft,url:URL.createObjectURL(file)});
        active.delete(id);
        await upload(draft,id);
      } catch (error) {
        update(draft,id,{status:'failed',error:error instanceof Error ? error.message : typeof error === 'string' ? error : '이미지를 읽지 못했습니다. 제거 후 다시 첨부해 주세요.'});
      } finally { active.delete(id); }
    })();
  });
}
export function removeImages(draft: string, ids: string[]) {
  write(draft,draftImages(draft).filter(item => !ids.includes(item.id)));
}
/** Another tab or a reload has only the saved path; the hub serves it back from its uploads dir. */
function thumbnail(image: ImageAttachment) {
  return previews.get(image.id)?.url ?? (image.path ? `/api/uploads?path=${encodeURIComponent(image.path)}` : undefined);
}
export function SentImages({paths,onError}: {paths: string[]; onError: () => void}) {
  if (!paths.length) return null;
  return <ul className="image-attachments sent" aria-label="첨부 이미지">
    {paths.map(path => { const name = path.split('/').at(-1) ?? path; return <li key={path} title={path}>
      <Thumbnail onError={onError} src={`/api/uploads?path=${encodeURIComponent(path)}`} name={name} image={{id:path,name,source:{kind:'upload',path}}} />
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
  const phone = useMedia(PHONE);
  const [open,setOpen] = useState(false);
  const [compact,setCompact] = useState(phone);
  const [position,setPosition] = useState({left:8,top:8,width:360,height:240});
  const [side,setSide] = useState<'left' | 'right'>('left');
  const trigger = useRef<HTMLButtonElement>(null), bubble = useRef<HTMLDivElement>(null);
  const previous = useRef(0), wasCompact = useRef(phone), id = useId();
  useLayoutEffect(() => {
    if (!images.length) { previous.current = 0; setOpen(false); return; }
    const place = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const viewport = window.visualViewport;
      const x = viewport?.offsetLeft ?? 0, y = viewport?.offsetTop ?? 0;
      const viewportWidth = viewport?.width ?? window.innerWidth, viewportHeight = viewport?.height ?? window.innerHeight;
      const composer = trigger.current?.closest('.thread-surface, .compose')?.getBoundingClientRect() ?? rect;
      const leftSpace = Math.max(0,composer.left-x-16), rightSpace = Math.max(0,x+viewportWidth-composer.right-16);
      const nextCompact = phone || Math.max(leftSpace,rightSpace) < 118;
      if (!wasCompact.current && nextCompact) setOpen(false);
      wasCompact.current = nextCompact;
      setCompact(nextCompact);
      if (!previous.current) setOpen(!nextCompact);
      previous.current = images.length;
      if (nextCompact) { setPosition({left:x,top:y,width:viewportWidth,height:viewportHeight}); return; }
      const left = leftSpace >= 118;
      const width = Math.min(360,left ? leftSpace : rightSpace), height = Math.min(240,viewportHeight-16);
      setSide(left ? 'left' : 'right');
      setPosition({left:left ? composer.left-8-width : composer.right+8,top:Math.max(y+8,Math.min(rect.bottom-height,y+viewportHeight-height-8)),width,height});
    };
    place();
    const observer = new ResizeObserver(place);
    if (trigger.current) observer.observe(trigger.current);
    const composer = trigger.current?.closest('.thread-surface, .compose');
    if (composer) observer.observe(composer);
    window.addEventListener('resize',place);
    window.addEventListener('scroll',place,true);
    window.visualViewport?.addEventListener('resize',place);
    window.visualViewport?.addEventListener('scroll',place);
    return () => { observer.disconnect(); window.removeEventListener('resize',place); window.removeEventListener('scroll',place,true); window.visualViewport?.removeEventListener('resize',place); window.visualViewport?.removeEventListener('scroll',place); };
  }, [images.length,phone]);
  useEffect(() => {
    if (!open || !images.length) return;
    const outside = (event: PointerEvent) => { if (compact) return; if (!bubble.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => {
      if (compact && event.key === 'Tab' && !document.querySelector('.attachment-image-pane')) {
        const controls = bubble.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
        const first = controls?.[0], last = controls?.[controls.length-1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
      if (event.key !== 'Escape' || compact && document.querySelector('.attachment-image-pane')) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (bubble.current?.contains(document.activeElement)) trigger.current?.focus();
      setOpen(false);
    };
    if (compact) bubble.current?.querySelector<HTMLButtonElement>('header button')?.focus();
    window.addEventListener('pointerdown',outside,true);
    window.addEventListener('keydown',escape,true);
    return () => { window.removeEventListener('pointerdown',outside,true); window.removeEventListener('keydown',escape,true); };
  }, [open,images.length,compact]);
  if (!images.length) return null;
  return <>
    <button ref={trigger} type="button" className="btn attachment-trigger" title="첨부 이미지 목록" aria-label={`첨부 이미지 ${images.length}개`} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(value => !value)}><Images aria-hidden="true" /></button>
    {open && createPortal(<div ref={bubble} id={id} className={`attachment-bubble ${compact ? 'compact' : `side-${side}`}`} role="dialog" aria-modal={compact || undefined} aria-label="첨부 이미지 목록" style={position}>
    <header><strong>첨부 이미지 {images.length}개</strong><button type="button" className="icon-btn" aria-label="첨부 이미지 목록 닫기" onClick={() => {setOpen(false);trigger.current?.focus();}}><X /></button></header>
    <ul className="image-attachments" aria-label="첨부 이미지" aria-live="polite">
    {images.map(image => {
      const status = image.status === 'uploading' ? (active.has(image.id) ? '올리는 중…' : '업로드 완료 대기 · 진행 중인 창을 닫았다면 제거 후 다시 붙여넣어 주세요') : image.status === 'failed' ? image.error ?? '업로드 실패' : '첨부 준비됨';
      const src = thumbnail(image);
      return <li key={image.id} className={image.status} title={`${image.name} · ${status}`}>
        <Thumbnail key={src} src={src} name={image.name} image={image.path ? {id:image.id,name:image.name,source:{kind:'upload',path:image.path}} : files.has(image.id) ? {id:image.id,name:image.name,source:{kind:'blob',blob:files.get(image.id)!}} : undefined} fullscreen={compact} onOpen={() => { if (!compact) setOpen(false); }} />
        <span className="name">{image.name}</span>
        <span className={image.status === 'failed' ? 'error' : 'muted'}>{status}</span>
        {image.status === 'failed' && files.has(image.id) && <button type="button" className="link retry" disabled={disabled} onClick={() => { onEdit?.(); void upload(draft,image.id); }}>다시 시도</button>}
        <button type="button" className="remove" disabled={disabled} onClick={() => { onEdit?.(); removeImages(draft,[image.id]); }} aria-label={`${image.name} 첨부 제거`}>×</button>
      </li>;
    })}
  </ul>
  </div>,document.body)}
  </>;
}
