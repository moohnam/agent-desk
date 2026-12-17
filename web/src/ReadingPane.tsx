import type { ReactNode, RefObject } from 'react';

export function markReferenceScroll(feed: HTMLDivElement) {
  feed.toggleAttribute('data-scroll-middle', feed.scrollTop > 2 && feed.scrollHeight - feed.clientHeight - feed.scrollTop > 2);
}

export function ReadingPane({visible=true,label,className='',header,toolbar,children,feedRef}: {
  visible?: boolean; label: string; className?: string; header: ReactNode; toolbar?:ReactNode; children: ReactNode;
  feedRef?: RefObject<HTMLDivElement | null>;
}) {
  return <aside tabIndex={feedRef ? -1 : undefined} className={`thread-references ${className}${visible ? '' : ' reading-hidden'}`} aria-label={label} aria-hidden={!visible} inert={!visible}>
    <header className="reference-head">{header}</header>{toolbar}
    <div ref={feedRef} className="reference-feed" onScroll={event => markReferenceScroll(event.currentTarget)}>{children}</div>
  </aside>;
}
