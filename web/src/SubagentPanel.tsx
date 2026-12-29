import { PaneSizeButton } from './PaneSizeButton.tsx';
import { ThreadFeed, ThreadFrame, ThreadHeader } from './ThreadLayout.tsx';
// The subagent pane: in the place of the pinned posts and the code view, beside the thread. A column
// for each of the task's subagents with what it was told, said and did, like a thread, and one column
// of background commands, the running ones last. Finished agents share a chronological history column.

import { Bot, PanelLeftClose } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { ENGINE_LABEL, engineOf } from '../../shared/compose.ts';
import { elapsed, isActive, isBackgroundCommand, isCommand, statusText, subagentKey, subagentKind, subagentMeta, subagentTitle, subagentTone, useSubagentBodies, useSubagentEvents, type Subagent } from './subagents.tsx';
import { codexPromptNote, subagentHistoryPosts, subagentPosts, withSubagentAnswers } from './subagentHistory.ts';
import { api } from './api.ts';
import { buildPosts, mergeTaskEvents } from './posts.ts';
import { PostView } from './PostView.tsx';
import { Markdown } from './Markdown.tsx';
import { useNow } from './clock.ts';
import type { HubEvent, Post, TaskView } from './types.ts';

import { DEFAULT_WIDTH, MAX_WIDTH, MIN_WIDTH } from './columns.ts';
import { ResizeHandle } from './handles.tsx';
import { WIDTH_STEP } from './deckKeys.ts';
/** What Codex calls a background command it cannot name. */
const CODEX_UNNAMED = '백그라운드 명령';
/** The CLI's note to the parent agent that a handed-back report came as a message: nothing for a person to read. */
const isHandoffNotice = (summary: string) => summary.startsWith("This agent's report was delivered");

/** The key of the background commands' column. */
const COMMANDS = 'commands';
const HISTORY = 'history';

/**
 * What the deck's keys (deckKeys.ts) do in the pane: `h` from the thread enters its last column;
 * there h / l move between columns (l past the last one goes back to the thread), j / k / G / gg
 * between posts, o or Space opens a post's tool calls, < / > change the column's width.
 */
export interface SubagentPaneKeys { focused(): boolean; enter(): boolean; key(k: string): boolean }

interface ColumnHandle { step(dir: 1 | -1): void; edge(dir: 1 | -1): void; toggle(): void }

export function SubagentPanel({ task, subagents, reload, reveal, keys, projectColor, onClose, onError, expanded, onExpand }: {
  expanded?: boolean; onExpand?: () => void;
  task: TaskView; subagents: Subagent[]; reload: number;
  /** A subagent to show and focus (a chip was pressed); `n` tells a repeated press apart. */
  reveal?: { key: string; n: number };
  projectColor: string;
  keys: RefObject<SubagentPaneKeys | null>;
  onClose: () => void; onError: (message: string) => void;
}) {
  const agents = useMemo(() => subagents.filter(s => !isCommand(s) && isActive(s)), [subagents]);
  const history = useMemo(() => subagents.filter(s => !isCommand(s) && !isActive(s)), [subagents]);
  // The column opens at its end: the running commands, after those that ended in the order they did. While
  // it is open a card keeps its place, so one that ends shows its result where it is being read.
  const order = useRef({ task: task.id, keys: [] as string[] });
  const commands = useMemo(() => {
    const items = subagents.filter(isBackgroundCommand);
    const place = new Map(order.current.task === task.id ? order.current.keys.map((key, i) => [key, i]) : []);
    const seen = (s: Subagent) => place.has(subagentKey(s));
    const sorted = [...items.filter(seen).sort((a, b) => place.get(subagentKey(a))! - place.get(subagentKey(b))!),
      ...items.filter(s => !seen(s) && !isActive(s)).sort((a, b) => a.updated_at.localeCompare(b.updated_at)), ...items.filter(s => !seen(s) && isActive(s))];
    order.current = { task: task.id, keys: sorted.map(subagentKey) };
    return sorted;
  }, [subagents, task.id]);
  const byKey = useMemo(() => new Map(agents.map(s => [subagentKey(s), s])), [agents]);
  const columnOf = (key: string) => commands.some(s => subagentKey(s) === key) ? COMMANDS : history.some(s=>subagentKey(s)===key) ? HISTORY : key;
  const [historyFocus,setHistoryFocus]=useState<{key:string;n:number}>();
  const [commandFocus, setCommandFocus] = useState<{ key: string; n: number }>();
  // Active columns are automatic; finished records share one persistent history column.
  const all = useMemo(() => [HISTORY, ...(commands.length ? [COMMANDS] : []), ...agents.map(subagentKey)], [agents, commands]);
  const on = all;
  // The focused column by key, so a column coming in ahead of it does not move the focus.
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const focus = focusKey && on.includes(focusKey) ? on.indexOf(focusKey) : expanded && on.length ? 0 : null;
  const [widths, setWidths] = useState<Record<string, number>>({});
  const handles = useRef(new Map<string, ColumnHandle>());
  const colsRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLElement>(null);

  const setWidth = (key: string, width: number | null) => setWidths(prev => {
    const next = { ...prev };
    if (width == null) delete next[key];
    else next[key] = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, width));
    return next;
  });

  const scrollTo = (key: string) => requestAnimationFrame(() =>
    colsRef.current?.querySelector(`[data-column="${CSS.escape(key)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' }));
  const moveFocus = (key: string | null) => { setFocusKey(key); if (key) scrollTo(key); };
  const revealed = !!reveal && all.includes(columnOf(reveal.key));
  useEffect(() => {
    if (!reveal || !revealed) return;
    const column = columnOf(reveal.key);
    moveFocus(column);
    if (column === HISTORY) setHistoryFocus({key:reveal.key,n:reveal.n});
    if (column === COMMANDS) setCommandFocus({ key: reveal.key, n: reveal.n });
  }, [reveal?.n, revealed]);

  keys.current = {
    focused: () => focus != null,
    enter: () => { if (!on.length) return false; moveFocus(on[on.length - 1]); return true; },
    key: (k) => {
      if (focus == null) return false;
      const handle = handles.current.get(on[focus]);
      switch (k) {
        case 'h': case 'ArrowLeft': if (focus > 0) moveFocus(on[focus - 1]); return true;
        case 'l': case 'ArrowRight': moveFocus(on[focus + 1] ?? (expanded ? on[focus] : null)); return true;
        case 'j': case 'ArrowDown': handle?.step(1); return true;
        case 'k': case 'ArrowUp': handle?.step(-1); return true;
        case 'G': handle?.edge(1); return true;
        case 'gg': handle?.edge(-1); return true;
        case 'o': case ' ': handle?.toggle(); return true;
        case '<': case '>': {
          const width = widths[on[focus]] ?? colsRef.current?.querySelector<HTMLElement>(`[data-column="${CSS.escape(on[focus])}"]`)?.offsetWidth ?? MIN_WIDTH;
          setWidth(on[focus], width + (k === '>' ? WIDTH_STEP : -WIDTH_STEP));
          return true;
        }
        default: return false;
      }
    },
  };
  useEffect(() => () => { keys.current = null; }, []);
  // A click outside the pane hands the keys back to the thread.
  useEffect(() => {
    if (focus == null) return;
    const away = (e: PointerEvent) => { if (!paneRef.current?.contains(e.target as Node)) setFocusKey(null); };
    window.addEventListener('pointerdown', away);
    return () => window.removeEventListener('pointerdown', away);
  }, [focus]);

  const visibleCount = subagents.filter(s=>!isCommand(s)).length + commands.length;
  const running = agents.length + commands.filter(isActive).length;
  const setHandle = (key: string) => (h: ColumnHandle | null) => { if (h) handles.current.set(key, h); else handles.current.delete(key); };
  const engine = ENGINE_LABEL[engineOf(task.engine ?? 'claude')] ?? task.engine;

  return (
    <aside className="thread-references subagent-panel" aria-label="서브 에이전트·백그라운드" ref={paneRef} style={{'--pc':projectColor} as CSSProperties}>
      <header className="reference-head">
        <div><h2><Bot /> 서브 에이전트·백그라운드 <span>{running ? `실행 중 ${running} · ` : ''}{visibleCount}</span></h2><p>{task.project_name}#{task.seq}</p></div>
        <PaneSizeButton name="서브 에이전트 창" expanded={expanded} onExpand={onExpand} />
        <button className="icon-btn" title="서브 에이전트 창 닫기 (b)" aria-label="서브 에이전트 창 닫기" onClick={onClose}><PanelLeftClose /></button>
      </header>
      <div className="sa-cols" ref={colsRef}>
        {on.map((key, i) => key === HISTORY ? (
          <HistoryColumn key={key} reveal={historyFocus} task={task} agents={history} reload={reload} focused={focus===i} width={widths[key]} onResize={width => setWidth(key, width)}
            handle={setHandle(key)} onFocus={()=>setFocusKey(key)} onError={onError} />
        ) : key === COMMANDS ? (
          <CommandsColumn key={key} task={task} onError={onError} commands={commands} all={subagents} focused={focus === i} width={widths[key]} onResize={width => setWidth(key, width)} reveal={commandFocus}
            handle={setHandle(key)} onFocus={() => setFocusKey(key)} />
        ) : (
          <SubagentColumn key={key} s={byKey.get(key)!} reload={reload} task={task} engine={engine} focused={focus === i} width={widths[key]} onResize={width => setWidth(key, width)}
            handle={setHandle(key)} onFocus={() => setFocusKey(key)} onError={onError} />
        ))}
      </div>
    </aside>
  );
}

const HISTORY_CARD_BATCH = 8;

function HistoryColumn({task, agents, reveal, reload, focused, width = DEFAULT_WIDTH, onResize, handle, onFocus, onError}: {
  task:TaskView; agents:Subagent[]; reveal?:{key:string;n:number}; reload:number; focused:boolean; width?:number; onResize:(width:number|null)=>void;
  handle:(h:ColumnHandle|null)=>void; onFocus:()=>void; onError:(message:string)=>void;
}) {
  const {events,more,loading,initialized,error,older,whole}=useSubagentEvents(undefined,reload,{taskId:task.id,members:agents});
  const [extra,setExtra]=useState<{key:string;events:HubEvent[]}>();
  const complete = initialized && !loading && !error && !more || (extra?.events.length === 0 && extra.key);
  const rows=useMemo(()=>subagentHistoryPosts(agents,extra?.events.length ? mergeTaskEvents(events,extra.events) : events,complete,engineOf(task.engine ?? 'claude')==='codex'),[agents,events,extra,complete,task.engine]);
  const [selected,setSelected]=useState<string|null>(null);
  const [expanded,setExpanded]=useState<ReadonlySet<string>>(()=>new Set());
  // Keep visited cards mounted across membership changes and reconnects. An explicit jump only
  // adds its target; it must not materialize every summary between the newest card and the target.
  const [retained,setRetained]=useState<ReadonlySet<string>>(()=>new Set());
  const visible=useMemo(()=>rows.flatMap((row,index)=>index<HISTORY_CARD_BATCH||retained.has(row.key)?[{row,index}]:[]),[rows,retained]);
  const nextHidden=rows.findIndex((row,index)=>index>=HISTORY_CARD_BATCH&&!retained.has(row.key));
  const visibleAgents=useMemo(()=>[...new Map(visible.map(({row})=>[subagentKey(row.agent),row.agent])).values()],[visible]);
  const bodies=useSubagentBodies(visibleAgents);
  const feed=useRef<HTMLDivElement>(null);
  const anchor=useRef<{key:string;offset:number;top:number}|undefined>(undefined);
  const pendingScroll=useRef<string|undefined>(undefined);
  const fullyRead=useRef(false);
  const rememberPosition=()=>{
    const f=feed.current;if(!f)return;
    if(f.scrollTop<1){anchor.current=undefined;return;}
    const edge=f.getBoundingClientRect().top;
    const row=[...f.querySelectorAll<HTMLElement>('[data-history-key]')].find(e=>e.getBoundingClientRect().bottom>edge+1);
    if(row)anchor.current={key:row.dataset.historyKey!,offset:row.getBoundingClientRect().top-edge,top:f.scrollTop};
  };
  useLayoutEffect(()=>{
    // A newly populated history has no completed read range, even if the preceding
    // empty membership briefly retained loading=false from an earlier render.
    if(!agents.length||!initialized)fullyRead.current=false;
    const restoreReadRange=fullyRead.current;
    setRetained(prev=>{
      // If the reader had reached the known end, keep newly repaired sources in that read
      // range as well (their event IDs can predate the shared cursor). Initial pages still
      // start with a small prefix because no fully read range exists while they are loading.
      const added=(restoreReadRange?rows:rows.slice(0,HISTORY_CARD_BATCH)).filter(row=>!prev.has(row.key));
      return added.length?new Set([...prev,...added.map(row=>row.key)]):prev;
    });
    if(initialized&&!loading)fullyRead.current=rows.length>0&&nextHidden<0&&!more;
    const f=feed.current,a=anchor.current;
    if(f&&a){const row=f.querySelector<HTMLElement>(`[data-history-key="${CSS.escape(a.key)}"]`);f.scrollTop=row?f.scrollTop+row.getBoundingClientRect().top-f.getBoundingClientRect().top-a.offset:a.top;}
    const jump=pendingScroll.current;
    if(f&&jump){
      const row=f.querySelector<HTMLElement>(`[data-history-key="${CSS.escape(jump)}"]`);
      if(row){pendingScroll.current=undefined;row.scrollIntoView({block:'nearest'});}
    }
    rememberPosition();
  },[rows,retained,loading,more,initialized]);
  const show=(key:string)=>{
    setRetained(prev=>prev.has(key)?prev:new Set(prev).add(key));
    setSelected(key);pendingScroll.current=key;
    const row=feed.current?.querySelector<HTMLElement>(`[data-history-key="${CSS.escape(key)}"]`);
    if(row){pendingScroll.current=undefined;row.scrollIntoView({block:'nearest'});rememberPosition();}
  };
  const loadMore=(index=nextHidden)=>{
    if(index<0){void older();return;}
    setRetained(prev=>new Set([...prev,...rows.slice(index,index+HISTORY_CARD_BATCH).map(row=>row.key)]));
  };
  const toggle=(key:string)=>{setExpanded(prev=>{const next=new Set(prev);if(!next.delete(key))next.add(key);return next;});if(!rows.find(r=>r.key===key)?.compact)void whole();};
  const select=(index:number)=>{const row=rows[Math.max(0,Math.min(index,rows.length-1))];if(row)show(row.key);};
  const target = reveal && agents.find(a=>subagentKey(a)===reveal.key);
  useEffect(()=>{
    setExtra(undefined);
    if(!target || !reveal)return;
    let live=true;
    const statusKey=`${reveal.key}/status`;
    show(statusKey);
    setExpanded(prev=>new Set(prev).add(statusKey));
    if(target.detailed)void api.subagentEvents(target).then(page=>{if(live)setExtra({key:reveal.key,events:page.events});},e=>{if(live)onError(String(e));});
    return ()=>{live=false;};
  },[reveal?.n,task.id,!!target]);
  useLayoutEffect(()=>{
    if(!reveal||!target)return;
    const row=rows.find(r=>subagentKey(r.agent)===reveal.key&&!r.summary)??rows.find(r=>r.key===`${reveal.key}/status`);
    if(row)show(row.key);
  },[reveal?.n,extra]);
  // Compact status lines can be shorter than a viewport. Fill that space by measurement only;
  // scrolling or the button requests further batches after there is enough content to read.
  useLayoutEffect(()=>{
    const f=feed.current;if(!f||nextHidden<0)return;
    const fill=()=>{if(f.clientHeight&&f.scrollHeight<=f.clientHeight+160)loadMore();};
    fill();
    if(typeof ResizeObserver==='undefined')return;
    const observer=new ResizeObserver(fill);observer.observe(f);
    return ()=>observer.disconnect();
  },[rows,retained,width]);
  const current=rows.findIndex(r=>r.key===selected);
  handle({step:dir=>select(current<0?0:current+dir),edge:dir=>select(dir>0?rows.length-1:0),toggle:()=>{if(selected)toggle(selected);}});
  useEffect(()=>()=>handle(null),[]);
  return <ThreadFrame className="sa-col" focused={focused} width={width} data-column={HISTORY} aria-label="서브 에이전트 히스토리" onMouseDown={onFocus}>
    <ThreadHeader meta={<><span>{agents.length}개</span><span>최근 기록부터</span></>}><h2>서브 에이전트 히스토리</h2></ThreadHeader>
    <ThreadFeed className="sa-feed" ref={feed} data-history-unrendered={rows.length-visible.length} data-history-more={more} onScroll={e=>{
      rememberPosition();const f=e.currentTarget;
      if(nextHidden>=0){
        // A jump can leave a gap above its target. Only scrolling to the contiguous prefix's
        // edge expands that gap; arriving at a distant target never drains the entire index.
        const edge=f.getBoundingClientRect();
        const jumped=current>nextHidden&&selected?f.querySelector<HTMLElement>(`[data-history-key="${CSS.escape(selected)}"]`):null;
        const jumpVisible=jumped&&jumped.getBoundingClientRect().bottom>edge.top&&jumped.getBoundingClientRect().top<edge.bottom;
        const gap=f.querySelector<HTMLElement>('[data-history-gap]');
        if(!jumpVisible&&gap&&gap.getBoundingClientRect().top>=edge.top&&gap.getBoundingClientRect().top<edge.bottom+160)loadMore();
      }else if(f.scrollHeight-f.scrollTop-f.clientHeight<80)void older();
    }}>
      {!loading && !more && !rows.length && !error && <p className="empty">표시할 서브 에이전트 기록이 없습니다.</p>}
      {visible.map(({row,index},i)=>{
        const {key,agent,showStatus,compact}=row;
        return <div key={key}>
        {index>(visible[i-1]?.index??-1)+1&&<button className="link sa-older" data-history-gap onClick={()=>loadMore((visible[i-1]?.index??-1)+1)}>이전 기록 더 보기</button>}
        <div data-history-key={key} data-subagent={subagentKey(agent)}>
          {compact ? <>
            <button type="button" className={`sa-history-line${selected===key?' selected':''}`} aria-expanded={expanded.has(key)}
              onKeyDown={e=>{if(e.key==='Enter'||e.key===' ')e.stopPropagation();}}
              onClick={()=>{setSelected(key);toggle(key);}}>
              <strong title={subagentTitle(agent)}>{subagentTitle(agent)}</strong><span>{statusText(agent)}</span>
              <time dateTime={agent.updated_at} title={new Date(agent.updated_at).toLocaleString('ko-KR')}>{new Date(agent.updated_at).toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit'})}</time>
            </button>
            {expanded.has(key) && <p className="sa-note">{row.post.event.payload.text}</p>}
          </> : <PostView post={row.post} task={task} model={undefined} approval={undefined} colId="subagent-history"
            selected={selected===key} expanded={expanded.has(key)} working={false} flash={false}
            speaker={{name:subagentTitle(agent),avatar:'SA',tag:showStatus?statusText(agent):row.post.kind==='user'?'지시':'기록'}}
            onSelect={()=>setSelected(key)} onToggle={()=>toggle(key)} onAllow={()=>{}} onDeny={()=>{}} onError={onError}/>}
        </div>
      </div>})}
      {error && <p role="alert" className="sa-note">기록을 불러오지 못했습니다: {error}<button className="link" onClick={()=>void whole()}>다시 시도</button></p>}
      {bodies.error && <p role="alert" className="sa-note">종료 요약을 불러오지 못했습니다: {bodies.error}<button className="link" onClick={bodies.retry}>다시 시도</button></p>}
      {loading && <p className="sa-note">불러오는 중…</p>}
      {(nextHidden>=0||more) && <button className="link sa-older" data-history-gap={nextHidden>=0?'':undefined} disabled={nextHidden<0&&loading} onClick={()=>loadMore()}>이전 기록 더 보기</button>}
    </ThreadFeed>
    <ResizeHandle width={width} onResize={onResize} />
  </ThreadFrame>;
}

function useVisitedColumn(enabled: boolean) {
  const column = useRef<HTMLElement>(null);
  const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (seen || !enabled || !column.current) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setSeen(true);
    });
    observer.observe(column.current);
    return () => observer.disconnect();
  }, [seen, enabled]);
  return [column, seen] as const;
}

function SubagentColumn({ s, reload, task, engine, focused, width = DEFAULT_WIDTH, onResize, handle, onFocus, onError }: {
  s: Subagent; reload: number; task: TaskView; engine: string; focused: boolean; width?: number; onResize: (width: number | null) => void;
  handle: (h: ColumnHandle | null) => void; onFocus: () => void; onError: (message: string) => void;
}) {
  const now = useNow();
  const [column, seen] = useVisitedColumn(!!s.detailed);
  const { events, more, loading, error, older, whole } = useSubagentEvents(seen && s.detailed ? s : undefined, reload);
  const posts = useMemo(() => subagentPosts(withSubagentAnswers(events), s), [events, s]);
  // The answer to the latest instruction: a follow-up after it starts a run that answers anew.
  const answer = posts.findLast(p => p.event.payload.handback || p.kind === 'user');
  const handedBack = answer?.event.payload.handback ? answer : undefined;
  // A live answer comes cut like any tool input; it is read whole.
  useEffect(() => { if (handedBack?.event.payload.clipped) void whole(); }, [handedBack?.id, handedBack?.event.payload.clipped]);
  const [sel, setSel] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set());
  const feed = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const olderAnchor = useRef<{id:string; offset:number} | null>(null);
  const loadOlder = () => {
    const f = feed.current;
    if (!f || loading || !more) return;
    const edge = f.getBoundingClientRect().top;
    const row = [...f.querySelectorAll<HTMLElement>('[data-post]')].find(el => Number(el.dataset.post)>0 && el.getBoundingClientRect().bottom>edge);
    if (row) olderAnchor.current = {id:row.dataset.post!,offset:row.getBoundingClientRect().top-edge};
    void older();
  };
  const toggle = (post: Post) => {
    // Live steps come cut; opening them loads them whole.
    if (!expanded.has(post.id) && post.activity.some(e => e.payload?.clipped)) void whole();
    setExpanded(prev => { const next = new Set(prev); if (!next.delete(post.id)) next.add(post.id); return next; });
  };
  const select = (index: number) => {
    const post = posts[Math.max(0, Math.min(index, posts.length - 1))];
    if (!post) return;
    setSel(post.id);
    feed.current?.querySelector(`[data-post="${post.id}"]`)?.scrollIntoView({ block: 'nearest' });
  };
  const current = posts.findIndex(p => p.id === sel);
  handle({
    step: dir => select(current < 0 ? (dir > 0 ? 0 : posts.length - 1) : current + dir),
    edge: dir => select(dir > 0 ? posts.length - 1 : 0),
    toggle: () => { const post = posts[current]; if (post) toggle(post); },
  });
  useEffect(() => () => handle(null), []);
  // Follow its newest step while reading at the bottom, as the thread does.
  useLayoutEffect(() => {
    const f = feed.current;
    if (!f || (s.detailed && !seen)) return;
    const anchor = olderAnchor.current;
    if (anchor) {
      if (loading) return;
      olderAnchor.current = null;
      const row = f.querySelector(`[data-post="${anchor.id}"]`);
      if (row) { f.scrollTop += row.getBoundingClientRect().top - f.getBoundingClientRect().top - anchor.offset; return; }
    }
    if (atBottom.current) f.scrollTop = f.scrollHeight;
  }, [events.length, s.status, s.detailed, seen, loading]);

  const detailNote = s.detailNote ?? codexPromptNote(engineOf(task.engine ?? 'claude')==='codex',s,posts,seen && !loading && !more && !error);
  const firstPrompt = posts.find(p => p.kind === 'user')?.id;
  const speaker = (p: Post) => p.kind === 'user'
    ? { name: `${engine} → ${subagentKind(s) === '명령' ? '명령' : '서브 에이전트'}`, avatar: '↳', tag: p.id === firstPrompt ? '지시문' : '추가 지시' }
    : { name: subagentKind(s), avatar: 'SA', ...(p.event.payload.handback && { tag: `${engine}에게 보낸 답` }) };

  return (
    <ThreadFrame ref={column} className={`sa-col ${subagentTone(s)}`} focused={focused} width={width}
      aria-label={subagentTitle(s)} data-column={subagentKey(s)} onMouseDown={onFocus}>
      <ThreadHeader meta={<><span>{subagentMeta(s,now)}</span><span>글 {posts.length}개</span></>}>
        <h2 title={subagentTitle(s)}>{subagentTitle(s)}</h2>
      </ThreadHeader>
      <ThreadFeed className="sa-feed" ref={feed} onScroll={e => {
        const f = e.currentTarget;
        atBottom.current = f.scrollHeight - f.scrollTop - f.clientHeight < 40;
        if (f.scrollTop < 80) loadOlder();
      }}>
        {!s.detailed && <p className="sa-note">상태 목록만 수신한 항목입니다. 해당 실행의 상세 기록이 허브에 전달되지 않아 대화를 복구할 수 없습니다.</p>}
        {detailNote && <p className="sa-note">{detailNote}</p>}
        {more && <button className="link sa-older" disabled={loading} onClick={loadOlder}>이전 기록 더 보기</button>}
        {error && <p role="alert" className="sa-note">기록을 불러오지 못했습니다: {error}</p>}
        {s.detailed && loading && !events.length && <p className="sa-note">불러오는 중…</p>}
        {posts.map(p => (
          <PostView key={p.id} post={p} task={task} model={undefined} approval={undefined} colId={`subagent:${subagentKey(s)}`}
            selected={sel === p.id} expanded={expanded.has(p.id)} working={false} flash={false} speaker={speaker(p)}
            onSelect={() => setSel(p.id)} onToggle={() => toggle(p)} onAllow={() => {}} onDeny={() => {}} onError={onError} />
        ))}
        {isActive(s) ? (
          <div className="sa-working"><span className="sa-dot" />작업 중{s.lastTool ? ` · 마지막 도구 ${s.lastTool}` : ''}{s.summary ? ` · ${s.summary}` : ''}</div>
        ) : handedBack && s.status !== 'failed' ? <p className="sa-note">{statusText(s)} · {elapsed(s, now)} · 위 글이 {engine}에게 돌려준 답입니다.</p>
        : s.summary && !isHandoffNotice(s.summary) ? (
          <div className={`sa-result${s.status === 'failed' ? ' error' : ''}`}>
            <b>결과 · {statusText(s)}</b>
            <Markdown text={s.summary} taskId={task.id} onNotice={onError} />
          </div>
        ) : <p className="sa-note">{statusText(s)} · {elapsed(s, now)}</p>}
      </ThreadFeed>
      <ResizeHandle width={width} onResize={onResize} />
    </ThreadFrame>
  );
}

/** Background commands use a small latest window; older cards are mounted only on demand. */
function CommandsColumn({ task, onError, commands, all, focused, width = DEFAULT_WIDTH, onResize, reveal, handle, onFocus }: {
  task:TaskView; onError:(message:string)=>void; commands: Subagent[]; all: Subagent[]; focused: boolean; width?: number; onResize: (width: number | null) => void; reveal?: { key: string; n: number };
  handle: (h: ColumnHandle | null) => void; onFocus: () => void;
}) {
  const [column, seen] = useVisitedColumn(true);
  const showCommands = seen || focused || !!reveal;
  const keys = commands.map(subagentKey);
  const [range, setRange] = useState(() => ({ first: keys.at(-1) ?? '', last: null as string | null }));
  const previous = useRef(keys);
  const started = useRef(false);
  // Resolve removed boundaries against their neighbours in the previous snapshot.
  const locate = (key: string, dir: 1 | -1) => {
    const index = keys.indexOf(key);
    if (index >= 0) return index;
    const old = previous.current, at = old.indexOf(key);
    if (at >= 0) {
      for (let i = at + dir; i >= 0 && i < old.length; i += dir) {
        const next = keys.indexOf(old[i]); if (next >= 0) return next;
      }
      for (let i = at - dir; i >= 0 && i < old.length; i -= dir) {
        const next = keys.indexOf(old[i]); if (next >= 0) return next;
      }
    }
    return Math.max(0, keys.length - 1);
  };
  const first = started.current ? locate(range.first, 1) : Math.max(0, keys.length - 1);
  const last = Math.max(first, range.last === null ? keys.length - 1 : locate(range.last, -1));
  const visible = commands.slice(first, last + 1);
  const {error: bodyError, retry: retryBodies} = useSubagentBodies(showCommands ? visible : []);
  const [sel, setSel] = useState<string | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const feed = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const initialFill = useRef(true);
  const batch = useRef(4);
  const pendingSelect = useRef<string | null>(null);
  const anchor = useRef<{positions: {key: string; offset: number}[]; windowKeys: string[]; scrollTop: number} | null>(null);
  const scrollTop = useRef(0);
  const remember = () => {
    const f = feed.current;
    if (!f) return;
    const top = f.getBoundingClientRect().top;
    const rows = [...f.querySelectorAll<HTMLElement>('[data-command]')];
    // Find the first visible card without measuring every previously opened card.
    let low = 0, high = rows.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (rows[mid].getBoundingClientRect().bottom > top) high = mid;
      else low = mid + 1;
    }
    if (low === rows.length) { anchor.current = null; return; }
    const positions = [low, low + 1, low - 1, low + 2, low - 2].filter(i => i >= 0 && i < rows.length)
      .map(i => ({key: rows[i].dataset.command!, offset: rows[i].getBoundingClientRect().top - top}));
    anchor.current = {positions, windowKeys: rows.map(row => row.dataset.command!), scrollTop: f.scrollTop};
  };
  const restoreAnchor = () => {
    const f = feed.current, saved = anchor.current;
    if (!f || !saved) return false;
    for (const candidate of saved.positions) {
      const row = f.querySelector(`[data-command="${CSS.escape(candidate.key)}"]`);
      if (!row) continue;
      f.scrollTop += row.getBoundingClientRect().top - f.getBoundingClientRect().top - candidate.offset;
      return true;
    }
    // If a whole screen of neighbours ended, retain the old scroll position
    // while any previously mounted card survives. Only an exhausted window follows bottom.
    const remaining = new Set([...f.querySelectorAll<HTMLElement>('[data-command]')].map(row => row.dataset.command!));
    if (saved.windowKeys.some(key => remaining.has(key))) {
      f.scrollTop = saved.scrollTop;
      return true;
    }
    return false;
  };
  const fillViewport = useRef<() => void>(() => {});
  fillViewport.current = () => {
    const f = feed.current;
    if (!f || !showCommands || !f.clientHeight) return;
    const rows = f.querySelectorAll<HTMLElement>('[data-command]');
    const height = rows.length ? rows[rows.length - 1].getBoundingClientRect().bottom - rows[0].getBoundingClientRect().top : 0;
    const target = f.clientHeight + (initialFill.current ? 120 : 0);
    // A whole visible window can finish, or the viewport can grow. Refill only
    // the empty screen, one neighbour at a time, without walking all history.
    if (height < target && first > 0) {
      setRange({first: keys[first - 1], last: range.last === null ? null : keys[last]});
    } else if (height < target && last < keys.length - 1) {
      setRange({first: keys[first], last: last + 1 === keys.length - 1 ? null : keys[last + 1]});
    } else if (initialFill.current) {
      initialFill.current = false;
      batch.current = Math.max(2, visible.length);
    }
  };
  const extend = (dir: 1 | -1) => {
    initialFill.current = false;
    remember();
    setRange({first: keys[Math.max(0, first - (dir < 0 ? batch.current : 0))],
      last: dir > 0 ? (last + batch.current >= keys.length - 1 ? null : keys[last + batch.current]) : range.last});
  };
  const toggle = (key: string) => setOpen(prev => { const next = new Set(prev); if (!next.delete(key)) next.add(key); return next; });
  const select = (index: number) => {
    const at = Math.max(0, Math.min(index, commands.length - 1)), key = keys[at];
    if (!key) return;
    initialFill.current = false;
    pendingSelect.current = key;
    setSel(key);
    if (at < first || at > last) {
      // A distant chip/gg jumps to its neighbourhood without mounting the intervening history.
      const start = Math.max(0, Math.min(at - 1, keys.length - batch.current));
      const end = Math.min(keys.length - 1, start + batch.current - 1);
      setRange({first: keys[start], last: end === keys.length - 1 ? null : keys[end]});
    } else setRange(prev => ({...prev}));
  };
  const current = keys.indexOf(sel ?? '');
  handle({
    step: dir => select(current < 0 ? (dir > 0 ? 0 : commands.length - 1) : current + dir),
    edge: dir => select(dir > 0 ? commands.length - 1 : 0),
    toggle: () => { if (sel) toggle(sel); },
  });
  useEffect(() => () => handle(null), []);
  useEffect(() => { if (reveal && keys.includes(reveal.key)) select(keys.indexOf(reveal.key)); }, [reveal?.n]);
  useLayoutEffect(() => {
    const f = feed.current;
    if (!f || !showCommands) return;
    started.current = true;
    // Normalize surviving keys before forgetting the previous snapshot.
    if (range.first !== keys[first] || range.last !== null && range.last !== keys[last])
      setRange({first: keys[first], last: range.last === null ? null : keys[last]});
    previous.current = keys;
    fillViewport.current();
    if (pendingSelect.current) {
      f.querySelector(`[data-command="${CSS.escape(pendingSelect.current)}"]`)?.scrollIntoView({block: 'nearest'});
      pendingSelect.current = null;
    } else if (atBottom.current && range.last === null) {
      f.scrollTop = f.scrollHeight;
    } else if (!restoreAnchor() && anchor.current && range.last === null) {
      atBottom.current = true;
      f.scrollTop = f.scrollHeight;
    }
    scrollTop.current = f.scrollTop;
    remember();
  });
  // LongText adds its toggle after measuring overflow; body hydration and images can
  // likewise resize a card without rendering this column again.
  useLayoutEffect(() => {
    const f = feed.current;
    if (!f || !showCommands) return;
    const observer = new ResizeObserver(() => {
      fillViewport.current();
      if (atBottom.current && range.last === null) f.scrollTop = f.scrollHeight;
      else restoreAnchor();
      scrollTop.current = f.scrollTop;
      remember();
    });
    observer.observe(f);
    f.querySelectorAll('[data-command]').forEach(row => observer.observe(row));
    return () => observer.disconnect();
  }, [showCommands, range.first, range.last, visible.length]);
  const starter = (s: Subagent) => s.parentId ? all.find(x => x.session_id === s.session_id && x.id === s.parentId) : undefined;
  const running = commands.filter(isActive).length;

  return (
    <ThreadFrame ref={column} className={`sa-col ${running ? 'running' : 'done'}`} focused={focused} width={width}
      aria-label="백그라운드 작업" data-column={COMMANDS} onMouseDown={onFocus}>
      <ThreadHeader meta={<><span>{commands.length}개 · 표시 {showCommands ? visible.length : 0}개</span><span>실행 중 {running}</span></>}><h2>백그라운드 작업</h2></ThreadHeader>
      <ThreadFeed className="sa-feed" ref={feed} onScroll={e => {
        const f = e.currentTarget, before = scrollTop.current;
        scrollTop.current = f.scrollTop;
        atBottom.current = f.scrollHeight - f.scrollTop - f.clientHeight < 40;
        remember();
        if (f.scrollTop < before && f.scrollTop < 80 && first > 0) extend(-1);
        else if (f.scrollTop > before && atBottom.current && last < keys.length - 1) extend(1);
      }}>
        {bodyError && <p role="alert" className="sa-note">명령 본문을 불러오지 못했습니다: {bodyError} <button className="link" onClick={retryBodies}>다시 시도</button></p>}
        {showCommands && first > 0 && <button className="link sa-older" onClick={() => extend(-1)}>이전 명령 더 보기</button>}
        {showCommands && visible.map((s,i) => {
          const key=subagentKey(s), from=starter(s);
          return <CommandCard key={key} command={s} task={task} index={first+i} from={from && subagentTitle(from)}
            selected={sel===key} expanded={open.has(key)} onSelect={()=>setSel(key)} onToggle={()=>toggle(key)} onError={onError}/>;
        })}
        {showCommands && last < keys.length - 1 && <>
          <button className="link sa-older" onClick={() => extend(1)}>이후 명령 더 보기</button>
          <button className="link sa-older" onClick={() => select(keys.length - 1)}>최신 명령 보기</button>
        </>}
      </ThreadFeed>
      <ResizeHandle width={width} onResize={onResize} />
    </ThreadFrame>
  );
}

function CommandCard({command:s,task,index,from,selected,expanded,onSelect,onToggle,onError}: {
  command:Subagent;task:TaskView;index:number;from?:string;selected:boolean;expanded:boolean;
  onSelect:()=>void;onToggle:()=>void;onError:(message:string)=>void;
}) {
  const key=subagentKey(s);
  const post=useMemo(()=>{
    const command=s.command ?? (s.type==='shell' && s.description!==CODEX_UNNAMED?s.description:undefined);
    const active=isActive(s), output=s.output;
    const fence='`'.repeat(Math.max(3,...[...(output??'').matchAll(/`+/g)].map(m=>m[0].length+1)));
    const shown=s.body_deferred?'불러오는 중…'
      :output?`${active?'현재 출력':'출력 끝부분'}:\n\n${fence}\n${output}\n${fence}`
      :!s.detailed?'이 실행의 출력은 기록되지 않습니다.':active?'아직 받은 출력이 없습니다.':'저장된 출력이 없습니다.';
    const text=[s.description,s.summary,s.detailNote,shown].filter(Boolean).join('\n\n');
    const event:HubEvent={id:-(index+1),task_id:task.id,session_id:s.session_id,ts:s.created_at,kind:'assistant',payload:{text}};
    const post=buildPosts([event])[0];
    if(command)post.activity.push({...event,kind:'tool',payload:{toolUseId:key,name:'Bash',input:{command}}});
    return post;
  },[s,task.id,index,key]);
  return <div data-command={key} className="sa-command">
    <PostView post={post} task={task} model={undefined} approval={undefined} colId="subagent-commands"
      selected={selected} expanded={expanded} working={isActive(s)} flash={false}
      speaker={{name:'백그라운드 작업',avatar:'BG',tag:from?`${from} · ${statusText(s)}`:statusText(s)}}
      onSelect={onSelect} onToggle={onToggle} onAllow={()=>{}} onDeny={()=>{}} onError={onError}/>
  </div>;
}
