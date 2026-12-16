import { useLayoutEffect, useRef, useState } from 'react';
import { useReadingClass } from './reading.ts';
import { ArrowUp, X } from 'lucide-react';

export function ThreadPrompt({ onJump }: { onJump: (id: number) => void }) {
  const reading = useReadingClass('chat');
  const anchor = useRef<HTMLDivElement>(null);
  const [prompt, setPrompt] = useState<{ row: HTMLElement; text: string } | null>(null);
  const dismissed = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const content = anchor.current!.parentElement!;
    const feed = content.parentElement!;
    const users = content.getElementsByClassName('post user');
    let frame = 0;
    function update() {
      frame = 0;
      const top = feed.getBoundingClientRect().top;
      let lo = 0, hi = users.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (users[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
        else hi = mid;
      }
      const row = users[lo - 1] as HTMLElement | undefined;
      if (row !== dismissed.current) dismissed.current = null;
      if (!row?.classList.contains('own-prompt') || row === dismissed.current || feed.clientHeight < 160 ||
          (users[lo] && users[lo].getBoundingClientRect().top < top + feed.clientHeight)) {
        setPrompt(null);
        return;
      }
      const text = row.querySelector<HTMLElement>('.body')?.innerText.trim().slice(0, 300) || '첨부 메시지';
      setPrompt(prev => prev?.row === row && prev.text === text ? prev : { row, text });
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(update);
    }
    const resize = new ResizeObserver(schedule);
    resize.observe(feed);
    resize.observe(content);
    const changes = new MutationObserver(schedule);
    changes.observe(content, { childList: true, subtree: true, characterData: true });
    feed.addEventListener('scroll', schedule);
    return () => {
      feed.removeEventListener('scroll', schedule);
      resize.disconnect();
      changes.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  return <div ref={anchor} className={`thread-prompt ${reading}`}>
    {prompt && <div>
      <button className="prompt-jump" title="원문으로 이동" onClick={() => {
        const feed = anchor.current!.closest<HTMLElement>('.thread-feed')!;
        if (!feed.contains(prompt.row)) return;
        feed.scrollTop += prompt.row.getBoundingClientRect().top - feed.getBoundingClientRect().top - 1;
        onJump(Number(prompt.row.dataset.post));
        feed.focus({ preventScroll: true });
      }}><ArrowUp size={15}/><span>{prompt.text}</span></button>
      <button aria-label="이 질문 숨기기" onClick={() => { dismissed.current = prompt.row; setPrompt(null); }}><X size={14}/></button>
    </div>}
  </div>;
}
