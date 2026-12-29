import { PaneSizeButton } from './PaneSizeButton.tsx';
import { useReadingClass } from './reading.ts';
import { ReadingPane, markReferenceScroll } from './ReadingPane.tsx';
import { DocumentPreview } from './DocumentPreview.tsx';
import { documentLinkKey, openLink } from './documentLinks.ts';
import { ReferenceMoveButtons, ReferenceSection } from './ReferenceMoveButtons.tsx';
import { ReferenceSearch } from './ReferenceSearch.tsx';
import { Search, ChevronUp, ChevronDown, ArrowUpRight, Bookmark, PanelLeftClose, X } from 'lucide-react';
import { type RefObject, useImperativeHandle, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ENGINE_LABEL, engineOf } from '../../shared/compose.ts';
import { api } from './api.ts';
import { Markdown } from './Markdown.tsx';
import { CopyButton } from './CopyButton.tsx';
import { referenceEvents, referenceOrder, type ReferenceEntry } from './threadReferences.ts';
import { memberName, SHARED_LINKS, sharedPostSource, useSharedProject } from './sharedProjects.ts';
import type { HubEvent, TaskView } from './types.ts';

function ReferenceAuthor({event,task,onError}: {event: HubEvent; task: TaskView; onError: (message: string) => void}) {
  const p = event.payload;
  const project = useSharedProject(p.shared && task.project_id);
  const requester = p.shared && memberName(project, p.shared.author);
  const markdown = event.kind === 'assistant' || event.kind === 'update' || event.kind === 'user';
  return (
    <div className="reference-author">
      <b>{event.kind === 'user' ? requester ?? '나' : event.kind === 'assistant' || event.kind === 'update' ? [ENGINE_LABEL[engineOf(p.shared?.engine ?? task.engine)], requester].filter(Boolean).join(' · ') : event.kind === 'status' ? '알림' : '질문·승인'}</b>
      <time dateTime={event.ts}>{new Date(event.ts).toLocaleString('ko-KR')}</time>
      {markdown && typeof p.text === 'string' && p.text && <CopyButton text={p.text} label="메시지 Markdown 원문 복사" onNotice={onError} />}
    </div>
  );
}

/** A reading copy, without a second set of live approval/answer controls. */
const ReferenceCard = memo(function ReferenceCard({ event, task, onError }: {
  event: HubEvent; task: TaskView; onError: (message: string) => void;
}) {
  const reading = useReadingClass('document');
  const p = event.payload, project = useSharedProject(p.shared && task.project_id);
  const markdown = event.kind === 'assistant' || event.kind === 'update' || event.kind === 'user';
  const open = useMemo(() => openLink(task.id, onError), [task.id, onError]);
  return <>
    {markdown
      ? <div className={'body md ' + reading} data-selection-task={task.kind!=='note'&&(event.kind==='assistant'||p.shared&&event.kind==='user')?task.id:undefined}
          data-selection-event={p.shared?undefined:event.id} data-selection-source={p.shared&&sharedPostSource(event.kind,p.shared,project)}><Markdown sections text={String(p.text ?? '')} emoji={!p.request} mentions={event.kind === 'user'} linkPolicy={p.shared && SHARED_LINKS} taskId={task.id} onLocalLink={open} onNotice={onError} /></div>
      : event.kind === 'approval'
        ? <><strong>{p.toolName}</strong><pre>{JSON.stringify(p.input, null, 2)}</pre></>
        : <div className="body">{String(p.text ?? p.detail?.message ?? '')}</div>}
  </>;
});

/** Parse a long Markdown body only as its card approaches the reading viewport, then retain it. */
const ReferenceBody = memo(function ReferenceBody({ visible, searching, ...props }: { searching:boolean; visible: boolean; event: HubEvent; task: TaskView; onError: (message: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(typeof IntersectionObserver === 'undefined' && visible);
  useEffect(() => {
    if (ready || !visible || !ref.current) return;
    if (searching || typeof IntersectionObserver === 'undefined') { setReady(true); return; }
    let alive = true;
    const observer = new IntersectionObserver(entries => {
      if (alive && entries.some(entry => entry.isIntersecting)) { setReady(true); observer.disconnect(); }
    }, { root: ref.current.closest('.reference-feed'), rootMargin: '300px' });
    observer.observe(ref.current);
    return () => { alive = false; observer.disconnect(); };
  }, [ready, visible, searching]);
  return <div className="reference-body" ref={ref}>{ready ? <ReferenceCard {...props} /> : <p className="muted">본문을 준비하고 있습니다…</p>}</div>;
});

export const ThreadReferences = memo(ThreadReferencesInner, (a, b) => !a.visible && !b.visible && a.task.id === b.task.id && a.ids === b.ids && a.files === b.files && a.order === b.order && a.fileFocus === b.fileFocus);

function ThreadReferencesInner({ navigation, visible, expanded, onExpand, task, ids, files, order, fileFocus, events, reload, onMove, onResolveFile, onRemoveFile, onRemove, onClear, onClose, onReveal, onError }: {
  navigation: RefObject<((direction: -1 | 1) => void) | null>;
  expanded: boolean; onExpand?: () => void;
  visible: boolean; files?: string[]; onRemoveFile: (href:string)=>void;
  onMove: (entry: ReferenceEntry, direction: -1 | 1) => void;
  onResolveFile: (href: string, identity: string | undefined) => void;
  order?: ReferenceEntry[];
  fileFocus?: {href:string;revision:number};
  task: TaskView; ids: number[]; events: HubEvent[]; reload: number;
  onRemove: (id: number) => void; onClear: () => void; onClose: () => void;
  onReveal: (id: number) => void; onError: (message: string) => void;
}) {
  const [fetched, setFetched] = useState<HubEvent[]>([]);
  const [absent, setAbsent] = useState<Set<number>>(new Set());
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const feed = useRef<HTMLDivElement>(null);
  const [query,setQuery]=useState<string|null>(null);
  const searching=!!query?.trim();
  const openSearch=()=>{
    setQuery(q=>q??'');
    feed.current?.parentElement?.querySelector<HTMLInputElement>('.pin-find input')?.select();
  };
  const closeSearch=()=>{
    setQuery(null);
    feed.current?.parentElement?.focus({preventScroll:true});
  };
  useLayoutEffect(()=>{
    if(!visible){setQuery(null);return;}
    const pane=feed.current!.parentElement!;
    const key=(e:KeyboardEvent)=>{
      if(e.defaultPrevented||e.isComposing)return;
      if((e.ctrlKey||e.metaKey)&&!e.altKey&&!e.shiftKey&&e.code==='KeyF'){
        e.preventDefault();e.stopPropagation();openSearch();
      }else if(e.key==='Escape'&&pane.querySelector('.pin-find')){
        e.preventDefault();e.stopPropagation();closeSearch();
      }
    };
    pane.addEventListener('keydown',key);
    return ()=>pane.removeEventListener('keydown',key);
  },[visible]);
  useLayoutEffect(()=>{
    const pane=feed.current?.parentElement;
    if(expanded && pane && !pane.contains(document.activeElement))pane.focus({preventScroll:true});
  },[expanded]);
  // Short cards at the end can share a scroll position. Keep the exact target until the user scrolls.
  const cursor = useRef<{card: HTMLElement; top: number} | null>(null);
  const rememberFocus = useCallback(() => {
    const list = feed.current;
    const card = document.activeElement?.closest<HTMLElement>('.reference-card');
    if (list && card && list.contains(card) && card !== cursor.current?.card) {
      const bounds = card.getBoundingClientRect(), area = list.getBoundingClientRect();
      if (bounds.bottom > area.top && bounds.top < area.bottom) cursor.current = {card, top:list.scrollTop};
    }
  }, []);
  const step = useCallback((direction: -1 | 1) => {
    const list = feed.current;
    if (!list) return;
    const cards = Array.from(list.querySelectorAll<HTMLElement>(':scope > .reference-card'));
    rememberFocus();
    const last = cursor.current;
    let index = last && Math.abs(last.top - list.scrollTop) < 1 ? cards.indexOf(last.card) : -1;
    const top = list.getBoundingClientRect().top;
    if (index < 0) index = cards.findIndex(card => card.getBoundingClientRect().bottom > top);
    const target = cards[index + direction];
    if (!target) return;
    target.tabIndex = -1;
    target.focus({preventScroll:true});
    list.scrollTop += target.getBoundingClientRect().top - top - parseFloat(getComputedStyle(list).paddingTop);
    cursor.current = {card:target, top:list.scrollTop};
  }, [rememberFocus]);
  useImperativeHandle(navigation, () => step, [step]);
  useLayoutEffect(() => {
    const list = feed.current;
    if (!visible || !list) return;
    const remember = (e: PointerEvent) => {
      const card = (e.target as Element).closest<HTMLElement>('.reference-card');
      if (card) cursor.current = {card, top:list.scrollTop};
    };
    list.addEventListener('pointerdown', remember);
    return () => list.removeEventListener('pointerdown', remember);
  }, [visible]);
  const revealedFile = useRef<number | undefined>(undefined), previousIds = useRef<number[]>(ids);
  useLayoutEffect(() => {
    if (!visible) return;
    const openedFile = fileFocus && fileFocus.revision !== revealedFile.current;
    const pinned = ids.some(id => !previousIds.current.includes(id));
    if (openedFile || pinned) {
      // A newly opened card takes precedence over focus left inside the previous iframe.
      if (document.activeElement instanceof HTMLElement && feed.current?.contains(document.activeElement))
        document.activeElement.blur();
      cursor.current = null;
      feed.current?.scrollTo({ top: 0, behavior: 'instant' });
    }
    if (feed.current) markReferenceScroll(feed.current);
    revealedFile.current = fileFocus?.revision;
    previousIds.current = ids;
  }, [visible, fileFocus?.revision, ids]);
  const selected = ids.join(',');
  useEffect(() => {
    const keep = new Set(ids);
    setFetched(previous => { const next = previous.filter(e => keep.has(e.id)); return next.length === previous.length ? previous : next; });
    setAbsent(previous => {
      const next = new Set([...previous].filter(id => keep.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [selected]);
  const originals = useMemo(() => referenceEvents(task.id, ids, [...fetched, ...events]), [task.id, ids, fetched, events]);
  const needed = ids.filter(id => !originals.has(id) && !absent.has(id)).join(',');
  useEffect(() => {
    if (!needed) return;
    let alive = true;
    const controller = new AbortController();
    const requested = needed.split(',').map(Number);
    setError('');
    // The existing event lookup accepts at most 500 IDs per request.
    const batches = Array.from({ length: Math.ceil(requested.length / 500) }, (_, i) => requested.slice(i * 500, (i + 1) * 500));
    void Promise.all(batches.map(ids => api.events(task.id, { ids }, controller.signal))).then(pages => {
      if (!alive) return;
      const incoming = referenceEvents(task.id, requested, pages.flatMap(page => page.events));
      setFetched(previous => [...new Map([...previous.map(e => [e.id, e] as const), ...incoming]).values()]);
      setAbsent(previous => new Set([...previous, ...requested.filter(id => !incoming.has(id))]));
    }, (e: Error) => { if (alive) setError(e.message); });
    return () => { alive = false; controller.abort(); };
  }, [task.id, needed, reload, retry]);
  // A failed lookup or a missing original can be retried after reconnection or explicitly.
  useEffect(() => { setAbsent(previous => previous.size ? new Set() : previous); }, [reload, retry]);
  const entries = useMemo(() => referenceOrder({ ids, files, order }), [ids, files, order]);
  const moveFile = useCallback((href: string, direction: -1 | 1) => onMove({ kind: 'file', href }, direction), [onMove]);
  const focusedLink = fileFocus ? documentLinkKey(fileFocus.href) : undefined;
  return <ReadingPane className="pinned-pane" visible={visible} label="고정한 글" feedRef={feed}
    toolbar={query!==null&&<ReferenceSearch feed={feed} query={query} change={setQuery} close={closeSearch}/>} header={<>
      <div><h2><Bookmark /> 고정한 글·문서 <span>{entries.length}</span></h2><p title={`${task.project_name}#${task.seq}`}>{task.project_name}#{task.seq}</p></div>
      <button className="icon-btn" aria-label="고정창 검색" title="고정창 검색 (⌘F / Ctrl+F)" aria-keyshortcuts="Meta+F Control+F" onClick={openSearch}><Search/></button>
      {entries.length > 1 && <span className="reference-navigation" onPointerDown={rememberFocus}>
        <button className="icon-btn" aria-label="이전 고정 항목" aria-keyshortcuts="[" title="이전 고정 항목 ([)" onClick={()=>step(-1)}><ChevronUp/></button>
        <button className="icon-btn" aria-label="다음 고정 항목" aria-keyshortcuts="]" title="다음 고정 항목 (])" onClick={()=>step(1)}><ChevronDown/></button>
      </span>}
      {(ids.length > 0 || !!files?.length) && <button className="link" onClick={onClear}>모두 해제</button>}
      <PaneSizeButton name="고정창" expanded={expanded} onExpand={onExpand} />
      <button className="icon-btn" title="고정한 글 창 닫기 · 선택은 유지" aria-label="고정한 글 창 닫기" onClick={onClose}><PanelLeftClose /></button>
    </>}>
      {error && <p className="error" role="alert">글을 불러오지 못했습니다. <button className="link" onClick={() => setRetry(n => n + 1)}>다시 시도</button></p>}
      {ids.length === 0 && !files?.length && <p className="empty">스레드의 글에서 <Bookmark aria-label="고정" /> 버튼을 누르면 이곳에 차례로 쌓입니다.</p>}
      {entries.map((entry, index) => {
        const first = index === 0, last = index === entries.length - 1;
        if (entry.kind === 'file') return <DocumentPreview searching={searching} key={`file:${entry.href}`} taskId={task.id} href={entry.href} visible={visible}
          focusRevision={fileFocus && focusedLink === documentLinkKey(entry.href) ? fileFocus.revision : 0}
          first={first} last={last} onMove={moveFile} onResolve={onResolveFile} onRemove={onRemoveFile} onError={onError}/>;
        const id = entry.id;
        const original = originals.get(id);
        const actions = {first, last, onMove: (direction: -1 | 1) => onMove(entry, direction), onReveal: () => onReveal(id), onRemove: () => onRemove(id)};
        return <ReferenceSection className="reference-card" key={`event:${id}`} data-reference={id} visible={visible} actions={actions}>
        <div className="reference-tools"><span>{index + 1}</span>
          {original && <ReferenceAuthor event={original} task={task} onError={onError} />}
          <span className="spacer" />
          <ReferenceMoveButtons first={first} last={last} onMove={actions.onMove} />
          <button className="icon-btn" title="스레드에서 원문 보기" aria-label={`고정한 글 ${index + 1} 원문 보기`} onClick={actions.onReveal}><ArrowUpRight /></button>
          <button className="icon-btn" title="고정 해제" aria-label={`고정한 글 ${index + 1} 해제`} onClick={actions.onRemove}><X /></button>
        </div>
        {original ? <ReferenceBody searching={searching} visible={visible} event={original} task={task} onError={onError} />
          : <p className="empty">{absent.has(id) ? <>원문을 찾을 수 없습니다. <button className="link" onClick={() => setRetry(n => n + 1)}>다시 시도</button></> : error ? '불러오기를 다시 시도해 주세요.' : '원문을 불러오는 중…'}</p>}
      </ReferenceSection>; })}
  </ReadingPane>;
}
