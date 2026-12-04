import { useEffect, useState, useSyncExternalStore } from 'react';
import { CopyButton } from './CopyButton.tsx';
import { messageLink } from './messageLinks.ts';
import { getSources, subscribeSources } from './federation.ts';

export function MessageLinkButtons({ taskId, eventId, onNotice }: { taskId: string; eventId: number; onNotice?: (message: string) => void }) {
  const sources = useSyncExternalStore(subscribeSources, getSources);
  const [links, setLinks] = useState<{ web: string; app: string }>();
  const [manual, setManual] = useState<string>();
  useEffect(() => {
    let alive = true;
    setLinks(undefined);
    void Promise.all([messageLink(taskId, eventId), messageLink(taskId, eventId, true)])
      .then(([web, app]) => { if (alive) setLinks({ web, app }); }).catch(() => {});
    return () => { alive = false; };
  }, [taskId, eventId, sources]);
  if (!links) return null;
  return <>
    <CopyButton text={links.web} label="메시지 웹 링크 복사" className="reference-button" onNotice={onNotice} onFailure={setManual} />
    <CopyButton text={links.app} label="메시지 앱 링크 복사" className="reference-button" onNotice={onNotice} onFailure={setManual} />
    {manual && <span role="dialog" aria-label="메시지 링크 직접 복사" onClick={event => event.stopPropagation()}>
      <label>링크를 선택해 복사하세요<input aria-label="복사할 메시지 링크" readOnly value={manual} autoFocus onFocus={event => event.currentTarget.select()} /></label>
      <button type="button" onClick={() => setManual(undefined)}>닫기</button>
    </span>}
  </>;
}
