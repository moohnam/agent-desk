import { useEffect, useRef, type ComponentProps } from 'react';
import { splitId } from './federation.ts';
import { api } from './api.ts';
import { documentHref, isCodeLink, isDocumentLink } from './documentLinks.ts';
import { archiveDocument } from './saveArchive.ts';
import { useFileMenu, type ExtraMenu } from './FileMenu.tsx';

/** A file's normal click stays in the desk when it can show the file; its auxiliary click uses an app. */
export function DocumentLink({ path, taskId, previewId, onPreview, extraMenu, unavailable, ...props }: ComponentProps<'a'> & {
  path: string; taskId: string; previewId?: string; onPreview: () => void; extraMenu?: ExtraMenu; unavailable?: string;
}) {
  const scope = `${taskId}\n${path}`, current = useRef(scope); current.current = scope;
  const archive: ExtraMenu | undefined = !isDocumentLink(path) || path.startsWith('/_code_snapshot/') ? undefined
    : hide => <button className="item" role="menuitem" onClick={() => {
      hide(true);
      // A Markdown link inherits the enclosing document’s preview ID, not the target’s.
      void archiveDocument(taskId,path).then(message => { if (current.current === scope) setNotice(message); },
        error => { if (current.current === scope) setNotice(error instanceof Error ? error.message : String(error)); });
    }}>보관</button>;
  const { open, reset, notice, setNotice, menu } = useFileMenu(extraMenu ?? archive);
  useEffect(() => { current.current = scope; reset(); return () => { if (current.current === scope) current.current = ''; }; }, [scope, previewId, reset]);
  const preview = isDocumentLink(path) || isCodeLink(path);
  return <>
    <a {...props} href={preview ? documentHref(taskId,path) : props.href} className="local-link"
      title={`${preview ? '파일 보기' : '앱으로 열기'}: ${path}${preview ? ' · 가운데 클릭: 앱으로 열기' : ''} · 우클릭: 파일 메뉴`}
      onClick={event => {
        // Control-click is a right click on macOS, and must not also open the file.
        if (event.ctrlKey && !preview) event.preventDefault();
        if (event.button !== 0 || event.ctrlKey || preview && (event.metaKey || event.shiftKey || event.altKey)) return;
        event.preventDefault();
        if (unavailable && !preview) setNotice(unavailable); else onPreview();
      }}
      onMouseDown={event => { if (event.button === 1) { event.preventDefault(); event.stopPropagation(); } }}
      onAuxClick={event => {
        if (event.button !== 1) return;
        event.preventDefault(); event.stopPropagation();
        if (unavailable) { setNotice(unavailable); return; }
        void api.open(path,taskId).then(() => {
          if (current.current === scope && splitId(taskId)[0]) setNotice('사본을 열었습니다. 수정해도 원본에 반영되지 않습니다.');
        }, (error:Error) => { if (current.current === scope) setNotice(error.message); });
      }}
      onContextMenu={event => open(event, {path, taskId, previewId, unavailable})} />
    {notice && <span className="muted small" role="status"> {notice}</span>}
    {menu}
  </>;
}
