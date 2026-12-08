import { useEffect, useRef, useState } from 'react';
import { ContextMenu } from './ContextMenu.tsx';
import { writeClipboardText } from './clipboard.ts';
import { messageLink } from './messageLinks.ts';

/** The right-click menu of a message card: copies its web or app link. */
export function MessageLinkMenu({ x, y, taskId, eventId, onNotice, onClose }: {
  x: number; y: number; taskId: string; eventId: number; onNotice?: (message: string) => void; onClose: (focus?: boolean) => void;
}) {
  const root = useRef<HTMLDivElement>(null), first = useRef<HTMLButtonElement>(null), manualInput = useRef<HTMLInputElement>(null);
  const active = useRef(true);
  const [links, setLinks] = useState<{ web: string; app: string }>();
  const [error, setError] = useState(''), [manual, setManual] = useState<string>();
  useEffect(() => {
    let alive = true; active.current = true;
    // Resolve on menu open, leaving the actual copy inside its own user gesture (Safari/WebView).
    void Promise.all([messageLink(taskId, eventId), messageLink(taskId, eventId, true)])
      .then(([web, app]) => { if (alive) setLinks({ web, app }); })
      .catch(error => { if (alive) setError(error instanceof Error ? error.message : String(error)); });
    root.current?.focus();
    return () => { alive = false; active.current = false; };
  }, [taskId, eventId]);
  useEffect(() => { if (links && document.activeElement === root.current) first.current?.focus(); }, [links]);
  useEffect(() => { if (manual) { manualInput.current?.focus(); manualInput.current?.select(); } }, [manual]);
  const copy = async (value: string, button: HTMLButtonElement) => {
    const copied = await writeClipboardText(value, button);
    if (!active.current) return;
    if (copied) { onNotice?.('클립보드에 복사했습니다.'); onClose(); } else setManual(value);
  };
  return <ContextMenu x={x} y={y} label="메시지 링크" width={260} height={180} rootRef={root} navigation={!manual} onClose={onClose}>
    <button ref={first} className="item" role="menuitem" disabled={!links} onClick={event => { if (links) void copy(links.web, event.currentTarget); }}>메시지 웹 링크 복사</button>
    <button className="item" role="menuitem" disabled={!links} onClick={event => { if (links) void copy(links.app, event.currentTarget); }}>메시지 앱 링크 복사</button>
    {!links && !error && <p className="lbl" role="status">링크를 준비하는 중…</p>}
    {error && <p className="lbl" role="alert">{error}</p>}
    {manual && <>
      <p className="lbl">자동 복사를 사용할 수 없습니다. 선택된 링크를 직접 복사해 주세요.</p>
      <input ref={manualInput} aria-label="복사할 메시지 링크" readOnly value={manual} style={{ width: '100%', boxSizing: 'border-box' }} />
    </>}
  </ContextMenu>;
}
