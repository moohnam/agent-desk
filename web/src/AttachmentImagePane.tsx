import { createContext, useEffect, useRef, useState } from 'react';
import { Images, PanelLeftClose } from 'lucide-react';
import { ImagePreview } from './ImagePreview.tsx';
import { ReadingPane } from './ReadingPane.tsx';

export type AttachmentImage = {
  id: string; name: string;
  source: {kind:'blob';blob:Blob} | {kind:'upload';path:string};
};
export const AttachmentImageContext = createContext<(image: AttachmentImage, fullscreen?: boolean) => void>(() => {});

export function AttachmentImagePane({image,onClose,fullscreen}: {image:AttachmentImage;onClose:()=>void;fullscreen:boolean}) {
  const [url,setUrl] = useState('');
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!fullscreen) return;
    const opener = document.activeElement as HTMLElement | null;
    close.current?.focus();
    return () => { if (opener?.isConnected) opener.focus(); };
  }, [fullscreen]);
  useEffect(() => {
    const source = image.source;
    if (source.kind === 'upload') { setUrl(`/api/uploads?path=${encodeURIComponent(source.path)}`); return; }
    const objectUrl = URL.createObjectURL(source.blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [image]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (fullscreen && event.key === 'Tab') {
        const controls = close.current?.closest('aside')?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
        const first = controls?.[0], last = controls?.[controls.length-1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
      if (event.key !== 'Escape' || !fullscreen && document.querySelector('.attachment-bubble')) return;
      event.preventDefault(); event.stopImmediatePropagation(); onClose();
    };
    window.addEventListener('keydown',escape,true);
    return () => window.removeEventListener('keydown',escape,true);
  }, [onClose,fullscreen]);
  return <ReadingPane label="첨부 이미지 보기" className={`attachment-image-pane${fullscreen ? ' fullscreen' : ''}`} header={<>
    <div><h2><Images /> 첨부 이미지</h2><p>{image.name}</p></div>
    <button ref={close} type="button" className="icon-btn" aria-label={fullscreen ? "첨부 이미지 목록으로 돌아가기" : "첨부 이미지 보기 닫기"} onClick={onClose}><PanelLeftClose /></button>
  </>}>
    {url && <ImagePreview key={url} url={url} name={image.name} />}
  </ReadingPane>;
}
