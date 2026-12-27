import { ColumnHeader } from './ColumnHeader.tsx';
import { imeKey } from './keys.ts';
import { ArrowDown, Ellipsis, Folder } from 'lucide-react';
import { memo, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { PostView } from './PostView.tsx';
import { taskColor } from './task-colors.ts';
import type { Approval, ColumnDef, PlacedPost, Post, Project, Question, TaskView } from './types.ts';
import { visibleFeedGroups, columnTitle, filterLabel } from './layout.ts';
import { SharedBadge, StatusBadge, TerminalBadge } from './badges.tsx';
import { ResizeHandle } from './handles.tsx';
import { sharedSource, subscribeSources } from './federation.ts';
import { SHARED_READONLY, sharedProblem } from './sharedProjects.ts';

/** A deck column as drawn: its definition (none for the thread), its posts, and how they are placed. */
export interface DeckColumn { id: string; def?: ColumnDef; placed: PlacedPost[]; posts: Post[] }
export const EXTERNAL_NOTE = '터미널 세션입니다. 에이전트가 질문하면 여기서 답할 수 있습니다.';

/** Posts a feed column draws at first, and adds at a time near its bottom. */
// Crossing the viewport edge must not mount a whole page of off-screen bodies.
// Start with the same small window in every column; extend() fills a short viewport
// and scrolling/keyboard selection still reveals older posts on demand.
export const DRAWN = 8, DRAW_STEP = 8;
/** How near the bottom (px) a feed draws or loads more. */
export const EXTEND_PX = 600;
/** Keep network prefetch independent from the smaller render batches. */
const PREFETCH_POSTS = 120;
/** How long a feed stays at its top before it draws only its newest posts again. */
export const SHRINK_MS = 20_000;
/** What a feed column shows besides its posts: only the tasks, models and the rest its posts refer to. */
export interface ColumnCtx {
  tasks: Map<string, TaskView>; models: Map<string, string>; approvals: Map<string, Approval>; questions: Map<string, Question>;
  working: Set<number>; drafts: Set<number>;
}
export const sameMap = <K, V>(a: Map<K, V>, b: Map<K, V>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
export const sameSet = <T,>(a: Set<T>, b: Set<T>) => a.size === b.size && [...a].every((x) => b.has(x));
export function sameCtx(a: ColumnCtx, b: ColumnCtx): boolean {
  return sameMap(a.tasks, b.tasks) && sameMap(a.models, b.models) && sameMap(a.approvals, b.approvals)
    && sameMap(a.questions, b.questions) && sameSet(a.working, b.working) && sameSet(a.drafts, b.drafts);
}
export interface ColumnActions {
  press(colId: string): void;
  select(colId: string, postId: number): void;
  toggle(postId: number): void;
  allow(p: Post): void;
  deny(p: Post): void;
  openThread(taskId: string, from: string, post?: number): void;
  renaming(colId: string, on: boolean): void;
  rename(colId: string, title: string): void;
  menu(colId: string, r: DOMRect): void;
  scroll(colId: string, feed: HTMLElement): void;
  showNewest(colId: string): void;
  older(colId: string): void;
  resize(colId: string, px: number | null): void;
}

/**
 * A feed column. Memoized: it draws again only when its own posts, selection or context change, not
 * on every hub update or move to another column. `selected`: the selected post, given only while
 * the column is active. `head`: a header in place of the column's own (the search column's).
 */
export const FeedColumn = memo(function FeedColumn({ col, active, selected, width, ctx, projects, flash, expanded, tick, unseen, more,
  loading, total, pageCursor, pageGeneration, olderPage, renaming, empty, head, onError, act }: {
  col: DeckColumn; active: boolean; selected?: number; width: number; ctx: ColumnCtx; projects: Map<string, Project>;
  flash: number | null; expanded: Set<number>; tick: number; unseen: number; more: boolean; loading: boolean; total?: number;
  pageCursor?: string; pageGeneration?: object; olderPage?: ReadonlySet<string>;
  renaming: boolean; empty: ReactNode; head?: ReactNode; onError: (msg: string) => void; act: RefObject<ColumnActions>;
}) {
  const now = Date.now();
  const id = col.id;
  const placed = col.placed;
  const byTask = col.def?.byTask;
  // Only the newest posts are drawn: those down to `floor` (a post id), or the first DRAWN while it
  // is unset. Posts arriving above do not push drawn ones out. The rest stay loaded, drawn as the
  // feed nears its bottom or the selection goes there.
  const [floor, setFloor] = useState<number | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined');
  const [inView, setInView] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if ((seen && !byTask) || !sectionRef.current || typeof IntersectionObserver === 'undefined') return;
    // A floor set while hidden (a selection restored below the first posts) would hold the column short.
    const io = new IntersectionObserver((es) => {
      const visible = es.some(e => e.isIntersecting);
      if (byTask) setInView(visible);
      if (visible && !seen) { setSeen(true); setFloor(null); }
    });
    io.observe(sectionRef.current);
    return () => io.disconnect();
  }, [seen, byTask]);
  const base = floor == null ? Math.min(DRAWN, placed.length) : (() => {
    const k = placed.findIndex((x) => x.post.id === floor);
    return k < 0 ? placed.length : k + 1;
  })();
  const selectedAt = selected == null ? -1 : placed.findIndex((x) => x.post.id === selected);
  const count = Math.max(base, selectedAt + 1);
  // The selection moved past the drawn posts (j, G): they stay drawn when it comes back up.
  useEffect(() => { if (count > base) setFloor(placed[count - 1].post.id); }, [count > base]);
  const feedRef = useRef<HTMLDivElement>(null);
  const previousTop = useRef(0);
  const requestedCards = useRef<{ known: Set<string>; page?: ReadonlySet<string> } | undefined>(undefined);
  useEffect(() => { requestedCards.current = undefined; }, [pageGeneration, byTask, JSON.stringify(col.def?.filter)]);
  const autoPage = useRef<{ cursor: string; generation?: object } | undefined>(undefined);
  /** Near the bottom: draw more of the loaded posts, and load the next page before they run out. */
  const extend = (feed: HTMLElement, scrollingDown = false) => {
    if (!seen || (byTask && !inView)) return;
    if (feed.scrollHeight - feed.scrollTop - feed.clientHeight >= EXTEND_PX) return;
    // The DOM position changes before its scroll event is delivered. A response
    // or resize can render first; do not continue an older downward request then.
    if (feed.scrollTop < previousTop.current) requestedCards.current = undefined;
    const pending = requestedCards.current;
    if (pending && olderPage !== pending.page && olderPage && placed.some(item => olderPage.has(item.post.taskId) && !pending.known.has(item.post.taskId))) requestedCards.current = undefined;
    if (count < placed.length) {
      setFloor(placed[Math.min(count + DRAW_STEP, placed.length) - 1].post.id);
      if (byTask) return;
    }
    if (scrollingDown && byTask && !requestedCards.current && (total == null || placed.length < total))
      requestedCards.current = { known: new Set(placed.map(item => item.post.taskId)), page: olderPage };
    // Grouping can collapse a whole page to one card, leaving no way to scroll.
    // Fill that space, but do not prefetch merely because a full column is near its bottom.
    const underfilled = feed.clientHeight > 0 && feed.scrollHeight <= feed.clientHeight + 1;
    const fill = byTask && underfilled && (total == null || placed.length < total);
    const continuing = requestedCards.current != null;
    const prefetch = byTask ? scrollingDown || fill || continuing : placed.length - count <= PREFETCH_POSTS;
    if (more && !loading && prefetch) {
      if (byTask) {
        // A failed request leaves the page unchanged: allow an explicit retry,
        // rather than retrying on every loading-state or resize notification.
        if (!pageCursor || (!scrollingDown && autoPage.current?.cursor === pageCursor && autoPage.current.generation === pageGeneration)) return;
        autoPage.current = { cursor: pageCursor, generation: pageGeneration };
      }
      act.current.older(id);
    }
  };
  // Also after a render: a short column, or a page arriving while the feed sits at its bottom.
  useEffect(() => { if (feedRef.current) extend(feedRef.current); }, [placed, count, more, loading, width, expanded, seen, inView, byTask, total, pageCursor, pageGeneration, olderPage]);
  const extendRef = useRef(extend);
  extendRef.current = extend;
  useEffect(() => {
    const feed = feedRef.current;
    if (!byTask || !feed || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => extendRef.current(feed));
    observer.observe(feed);
    return () => observer.disconnect();
  }, [byTask]);
  // Back at the top for a while: draw only the newest posts again (the rest stay loaded).
  const shrink = useRef(0);
  useEffect(() => () => clearTimeout(shrink.current), []);
  const onScroll = (feed: HTMLElement) => {
    const top = Math.max(0, feed.scrollTop);
    const scrollingDown = top > previousTop.current;
    if (top < previousTop.current) requestedCards.current = undefined;
    previousTop.current = top;
    act.current.scroll(id, feed);
    clearTimeout(shrink.current);
    // Preserve the current window before extending it; the opposite order would
    // overwrite the larger window requested by extend() on the first scroll.
    if (top >= 40 && floor == null && count) setFloor(placed[count - 1].post.id);
    extend(feed, scrollingDown);
    if (top >= 40) return;
    if (floor != null) shrink.current = window.setTimeout(() => setFloor(null), SHRINK_MS);
  };
  const def = col.def;
  const filter = def?.filter;
  const single = !head && !def?.note && !def?.channelId && !def?.byTask && filter?.taskIds?.length === 1 &&
    !filter.projectIds?.length && !filter.kinds?.length && !filter.statuses?.length && !filter.query
    ? ctx.tasks.get(filter.taskIds[0]) : undefined;
  return (
    <section ref={sectionRef} data-col={id} className={`column${active ? ' focused' : ''}`} style={{ '--w': `${width}px` } as CSSProperties}
      onMouseDown={() => act.current.press(id)}>
      {head ?? (
        <ColumnHead single={single} onOpen={taskId => act.current.openThread(taskId, id)} def={col.def!} loaded={placed.length} selectedAt={selectedAt} total={total} projects={projects} tasks={ctx.tasks}
          renaming={renaming} onRenaming={(on) => act.current.renaming(id, on)}
          onRename={(title) => act.current.rename(id, title)} onMenu={(r) => act.current.menu(id, r)} />
      )}
      <div className="feed" ref={feedRef} onScroll={(e) => onScroll(e.currentTarget)}>
        {unseen ? (
          <div className="new-posts">
            <button onClick={() => act.current.showNewest(id)}>↑ 새 글 {unseen}개</button>
          </div>
        ) : null}
        {visibleFeedGroups(placed, count).map(({ key, posts: group }) => {
          const task = ctx.tasks.get(group[0].post.taskId);
          const pending = group.some(({ post }) => !post.resolution
            && (post.kind === 'approval' ? ctx.approvals.has(post.event.payload.approvalId)
              : post.kind === 'question' && ctx.questions.has(post.event.payload.questionId)));
          return (
            <div key={key} className={`group${pending ? ' has-approval' : ''}`}
              style={task ? { '--pc': taskColor(task.id) } as CSSProperties : undefined}>
              {task && task.id !== single?.id && <GroupContext task={task} now={now} onOpen={() => act.current.openThread(task.id, id)} />}
              {group.map(({ post: p, up, down }) => (
                <PostView key={p.id} post={p} task={ctx.tasks.get(p.taskId)} model={ctx.models.get(p.taskId)} up={up} down={down}
                  approval={p.kind === 'approval' ? ctx.approvals.get(p.event.payload.approvalId) : undefined}
                  question={p.kind === 'question' ? ctx.questions.get(p.event.payload.questionId) : undefined} onError={onError}
                  colId={id} selected={selected === p.id} flash={flash === p.id} expanded={expanded.has(p.id)}
                  working={ctx.working.has(p.id)} inThread={false} draft={ctx.drafts.has(p.id)}
                  onSelect={() => act.current.select(id, p.id)} onToggle={() => act.current.toggle(p.id)}
                  onAllow={() => act.current.allow(p)} onDeny={() => act.current.deny(p)}
                  onOpenThread={() => act.current.openThread(p.taskId, id, p.id)} />
              ))}
            </div>
          );
        })}
        {empty && <p className="empty">{empty}</p>}
        {(more || count < placed.length) && (
          <div className="older-posts">
            <button disabled={loading} onClick={() => (count < placed.length
              ? setFloor(placed[Math.min(count + DRAW_STEP, placed.length) - 1].post.id) : act.current.older(id))}>
              {loading ? '불러오는 중…' : <><ArrowDown /> 이전 글 더 보기</>}
            </button>
          </div>
        )}
      </div>
      <ResizeHandle width={width} onResize={(px) => act.current.resize(id, px)} />
    </section>
  );
});

export function GroupContext({ task, now, onOpen }: { task: TaskView; now: number; onOpen: () => void }) {
  return (
    <div className="ctx" title="스레드 열기 (Enter)" onClick={onOpen}>
      <span className="pdot" style={{ background: taskColor(task.id) }} />
      <span className="pname">{task.project_name}<span className="seq">#{task.seq}</span></span>
      {task.shared && <SharedBadge />}
      <span className="ttl">› {task.title}</span>
      {task.source === 'external' && <TerminalBadge />}
      <StatusBadge task={task} now={now} />
    </div>
  );
}

/** Replaces the reply box on a shared thread while it can only be read here. */
export function SharedNote({ task }: { task: TaskView }) {
  const source = useSyncExternalStore(subscribeSources, () => sharedSource(task.id));
  const problem = source && sharedProblem(source);
  return (
    <div className="reply-box external-note shared-note">
      <span>{SHARED_READONLY}</span>
      {problem && <span role="status">{problem}</span>}
      {task.shared?.failed && <span role="status">글을 불러오지 못했습니다. 자동으로 다시 시도합니다.</span>}
      {task.shared?.problem && <span role="status">마지막 요청이 실패한 이유: {task.shared.problem}</span>}
    </div>
  );
}

/** Replaces the reply box on a terminal task: the app can only answer its questions. */
export function ExternalNote({ pending, onAnswer }: { pending: boolean; onAnswer: () => void }) {
  return (
    <div className="reply-box external-note">
      <span>{EXTERNAL_NOTE}</span>
      {pending && <button className="link" title="질문에 답하기 (r)" onClick={onAnswer}>대기 중인 질문에 답하기 <kbd>r</kbd></button>}
    </div>
  );
}

const segments = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : undefined;

const ColumnName = memo(function ColumnName({ text }: { text: string }) {
  const chars = segments ? Array.from(segments.segment(text), part => part.segment) : Array.from(text);
  const cut = Math.max(Math.ceil(chars.length / 2), chars.length - 6);
  return <span className="col-name">
    <span>{chars.slice(0, cut).join('')}</span>
    <span>{chars.slice(cut).map((char, i) => <bdi key={i} style={{ order: -i }}>{char}</bdi>)}</span>
  </span>;
});

function ProjectFolder({ path }: { path: string }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      root.current?.querySelector('button')?.focus();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open]);
  return <div className="col-folder" ref={root}>
    <button type="button" title={path} aria-label={`프로젝트 경로: ${path}`} aria-expanded={open}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); }}
      onClick={() => setOpen(value => !value)}>
      <Folder aria-hidden="true" size={14} /><ColumnName text={path.split(/[\\/]/).filter(Boolean).at(-1) ?? path} />
    </button>
    {open && <code className="col-workdir" dir="ltr">{path}</code>}
  </div>;
}

/** `loaded`: the posts the column has loaded; `total`: all it has in the hub, when counted. */
export function ColumnHead({ single, onOpen, def, loaded, selectedAt, total, projects, tasks, renaming, onRenaming, onRename, onMenu }: {
  single?: TaskView; onOpen:(id:string)=>void;
  def: ColumnDef; loaded: number; selectedAt: number; total?: number; projects: Map<string, Project>; tasks: Map<string, TaskView>;
  renaming: boolean; onRenaming: (on: boolean) => void; onRename: (title: string) => void; onMenu: (r: DOMRect) => void;
}) {
  const label = filterLabel(def, projects, tasks);
  const f = def.filter;
  const project = f.projectIds?.length === 1 && !def.note && !f.taskIds?.length && !f.kinds?.length && !f.statuses?.length && !f.query
    ? projects.get(f.projectIds[0]) : undefined;
  const key = single && `${single.project_name}#${single.seq}`;
  const title = columnTitle(def, projects, tasks);
  const name = key && title.startsWith(key+' ') ? title.slice(key.length+1) : title;
  const unit = def.byTask ? '작업' : '글';
  const size = total == null ? undefined : Math.max(total, loaded);
  const count = `불러온 ${unit} ${loaded}개` + (size == null ? '' : ` / 전체 ${size}개`);
  const position = selectedAt >= 0 ? selectedAt + 1 : undefined;
  return (
    <ColumnHeader>
        {single && !renaming && <button className="task-key" style={{ '--tc':taskColor(single.id) } as CSSProperties} title={`${key} · ${single.title} · 스레드 열기 · ${count}`} onClick={()=>onOpen(single.id)}>
          <span>{single.project_name}</span><span className="seq">#{single.seq}</span>
        </button>}
        {renaming ? (
          <input className="input col-rename" defaultValue={title} aria-label="컬럼 이름" autoFocus
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              if (imeKey(e.nativeEvent)) return;
              if (e.key === 'Enter') e.currentTarget.blur();
              else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); e.currentTarget.value = title; e.currentTarget.blur(); }
            }}
            onBlur={(e) => { const t = e.currentTarget.value.trim(); if (t && t !== title) onRename(t); onRenaming(false); }} />
        ) : (
          <h2 title={`${title} (더블클릭: 이름 바꾸기)`} onDoubleClick={() => onRenaming(true)}><ColumnName text={name} /></h2>
        )}
        {single && <>
          {single.shared && <SharedBadge />}
          {single.source === 'external' && <TerminalBadge />}
          <StatusBadge task={single} now={Date.now()} iconOnly />
        </>}
        <span className="count" title={position ? `위에서 ${position}번째 · ${count}` : count}>
          {position?.toLocaleString()}<span className="of">{position && ' / '}{size?.toLocaleString() ?? '…'}</span>
        </span>
        {project?.shared && <SharedBadge />}
        {project && !project.shared && <ProjectFolder key={project.id} path={project.root_path} />}
        {!single && label && <span className="filter" title={label}>{label}</span>}
        <button className="icon-btn" title="컬럼 메뉴" aria-label="컬럼 메뉴" onClick={(e) => onMenu(e.currentTarget.getBoundingClientRect())}><Ellipsis /></button>
    </ColumnHeader>
  );
}
