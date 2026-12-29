// The thread task's subagents and background commands (hub subagents.ts): loaded when a thread
// opens and kept current from the stream; how each is named and summed up; the chips under the post
// that started them. A subagent's conversation loads when its column shows (SubagentPanel.tsx).

import { ChevronRight } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Subagent } from '../../shared/api.ts';
import type { BackgroundTask } from '../../shared/protocol.ts';
import { api } from './api.ts';
import { mergeTaskEvents } from './posts.ts';
import type { HubEvent, HubMessage } from './types.ts';
import './subagent-panel.css';

export type { Subagent };
type SubagentMessage = Extract<HubMessage, { type: 'subagent' | 'subagent_event' }>;
type PanelUpdate = SubagentMessage | {type: 'bodies'; items: Subagent[]};
const listeners = new Set<(m: PanelUpdate) => void>();
/** useHub hands the stream's subagent messages here. */
export function reportSubagent(m: SubagentMessage) { listeners.forEach(fn => fn(m)); }
function onSubagent(fn: (m: PanelUpdate) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; }

/** A subagent's key within a task: engines number them per session. */
export const subagentKey = (s: Pick<Subagent, 'session_id' | 'id'>) => `${s.session_id}/${s.id}`;
export const isActive = (s: Subagent) => s.status === 'running';

/** The task's subagents, oldest first. `reload`: load again (after a reconnect), keeping what is shown meanwhile. */
export function useSubagents(taskId: string | null, reload = 0): Subagent[] {
  const [list, setList] = useState<Subagent[]>([]);
  useEffect(() => setList([]), [taskId]);
  useEffect(() => {
    if (!taskId) return;
    let live = true;
    const early: Subagent[] = [];
    let loaded = false;
    const apply = (prev: Subagent[], s: Subagent) => {
      const at = prev.findIndex(x => subagentKey(x) === subagentKey(s));
      if (at < 0) return [...prev, s];
      if (prev[at].updated_at > s.updated_at) return prev;
      const next = [...prev];
      next[at] = s;
      return next;
    };
    const off = onSubagent(m => {
      if (m.type === 'bodies') {
        const bodies = new Map(m.items.filter(s => s.task_id === taskId).map(s => [subagentKey(s), s]));
        if (bodies.size) setList(prev => prev.map(s => {
          const full = s.body_deferred && bodies.get(subagentKey(s));
          return full && full.updated_at >= s.updated_at ? full : s;
        }));
        return;
      }
      if (m.type !== 'subagent' || m.subagent.task_id !== taskId) return;
      if (loaded) setList(prev => apply(prev, m.subagent));
      else early.push(m.subagent);
    });
    api.subagents(taskId).then(items => {
      loaded = true;
      if (live) setList(prev => {
        const cached = new Map(prev.filter(s => s.task_id === taskId && !s.body_deferred).map(s => [subagentKey(s), s]));
        const snapshot = items.map(s => {
          const full = s.body_deferred && cached.get(subagentKey(s));
          return full && s.body_hash && full.body_hash === s.body_hash
            ? {...s, command: full.command, output: full.output, summary: full.summary, body_deferred: undefined} : s;
        });
        return early.reduce(apply, snapshot);
      });
    }, () => {
      loaded = true;
      if (live) setList(prev => early.reduce(apply, prev));
    });
    return () => { live = false; off(); };
  }, [taskId, reload]);
  return list;
}

/** Hydrate only cards requested by a visible column. Full rows stay with the thread's list. */
export function useSubagentBodies(visible: readonly Subagent[]) {
  const batch = [...new Map(visible.filter(s => s.body_deferred).map(s => [subagentKey(s), s])).values()].slice(0, 8);
  const key = JSON.stringify(batch.map(s => [s.task_id, s.session_id, s.id, s.updated_at, s.body_hash]));
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<{key: string; message: string}>();
  useEffect(() => {
    if (!batch.length) return;
    const controller = new AbortController();
    api.subagents(batch[0].task_id, batch, controller.signal).then(items => {
      if (controller.signal.aborted) return;
      const byKey = new Map(items.map(s => [subagentKey(s), s]));
      if (batch.some(s => {
        const full = byKey.get(subagentKey(s));
        return !full || full.body_deferred || full.updated_at < s.updated_at;
      })) throw new Error('최신 기록을 가져오지 못했습니다');
      listeners.forEach(fn => fn({type: 'bodies', items}));
      setFailure(undefined);
    }).catch(e => { if (!controller.signal.aborted) setFailure({key, message: String(e)}); });
    return () => controller.abort();
  }, [key, attempt]);
  return {error: failure?.key === key ? failure.message : undefined, retry: () => setAttempt(n => n + 1)};
}

const emptyEvents = { events: [] as HubEvent[], more: false, loading: true, initialized: false, error: undefined as string | undefined };

/**
 * A subagent's conversation as thread events, oldest first; `more`: older steps exist. Live steps
 * come cut like a thread's; `whole()` loads the newest page again with them whole.
 */
export function useSubagentEvents(s: Subagent | undefined, reload = 0, history?: {taskId:string; members:Subagent[]}) {
  const [state, setState] = useState(emptyEvents);
  const control = useRef<{ load: (older?: boolean) => Promise<void> } | undefined>(undefined);
  const saved=useRef<{task:string;oldest?:number;newest?:number;initialized:boolean;members:Set<string>;pending:Subagent[]}|undefined>(undefined);
  const membership = history?.members.map(subagentKey).sort().join('|');
  const key = history ? `${history.taskId}/history/${membership}` : s && `${s.task_id}/${subagentKey(s)}`;
  useEffect(() => {
    if (history && !history.members.length) {
      saved.current = undefined;
      control.current = undefined;
      setState({...emptyEvents, loading:false});
      return;
    }
    const prior=history && saved.current?.task===history.taskId?saved.current:undefined;
    const memberKeys=new Set(history?.members.map(subagentKey));
    const accepts=(event:HubEvent)=>!history || event.task_id===history.taskId && memberKeys.has(`${event.session_id}/${(event as HubEvent & {subagent_id:string}).subagent_id}`);
    setState(prev=>prior?{...prev,events:prev.events.filter(accepts),error:undefined}:emptyEvents);
    if (!s && !history) { control.current = undefined; return; }
    let live = true, busy = false, again = false, initialized = prior?.initialized??false;
    let oldest=prior?.oldest, newest=prior?.newest, repair=!!prior;
    const pending = prior && history ? [...prior.pending.filter(a=>memberKeys.has(subagentKey(a))),...history.members.filter(a=>!prior.members.has(subagentKey(a)))] : [];
    const save=()=>{if(history)saved.current={task:history.taskId,oldest,newest,initialized,members:memberKeys,pending:[...pending]};};
    save();
    const load = async (older = false) => {
      if (busy) { if (!older) again = true; return; }
      // A failed membership repair must finish before advancing the older cursor.
      older = older && !repair;
      busy = true;
      setState(prev => prev.loading && !prev.error ? prev : { ...prev, loading: true, error: undefined });
      try {
        let before = older ? oldest : undefined;
        const boundary = repair ? oldest : newest ?? (initialized ? 0 : undefined);
        let receivedNewest = newest;
        do {
          const page = history ? await api.subagentHistory(history.taskId, before) : await api.subagentEvents(s!, before);
          if (!live) return;
          const first = page.events[0]?.id;
          const last = page.events.at(-1)?.id;
          const ownsHistory = older || !initialized || newest === undefined || repair && (first === undefined || oldest === undefined || first <= oldest || !page.more);
          if (ownsHistory) oldest = first === undefined ? oldest : oldest === undefined ? first : Math.min(oldest,first);
          if (last != null) receivedNewest = Math.max(receivedNewest ?? last, last);
          setState(prev => ({ ...prev, initialized: true, events: mergeTaskEvents(prev.events, page.events.filter(accepts)),
            more: ownsHistory ? page.more : prev.more }));
          initialized = true;
          // Reconnect may span several pages. Fill down to the last server record, not a live SSE ID.
          if (older || boundary === undefined || !page.more || first === undefined || first <= boundary) break;
          if (before !== undefined && first >= before) throw new Error('기록 페이지 커서가 진행하지 않았습니다');
          before = first;
        } while (live);
        newest = receivedNewest;
        // A newly ended source may have IDs below the common read boundary. Its latest page
        // supplements the retained window without moving the shared paging cursor.
        while(pending.length){
          const target=pending[0];
          const page=await api.subagentEvents(target);
          if(!live)return;
          setState(prev=>({...prev,events:mergeTaskEvents(prev.events,page.events.filter(accepts)),more:prev.more||page.more}));
          pending.shift();
        }
        repair=false;save();
      } catch (e) { if (live) setState(prev => ({ ...prev, error: e instanceof Error ? e.message : String(e) })); }
      finally {
        busy = false;
        if(live)save();
        if (live) {
          setState(prev => ({ ...prev, loading: false }));
          if (again) { again = false; void load(); }
        }
      }
    };
    control.current = { load };
    const off = onSubagent(m => {
      if (m.type !== 'subagent_event') return;
      if (history ? m.event.task_id !== history.taskId || !history.members.some(a=>a.session_id===m.event.session_id&&a.id===m.event.subagent_id)
        : m.event.task_id !== s!.task_id || m.event.session_id !== s!.session_id || m.event.subagent_id !== s!.id) return;
      setState(prev => ({ ...prev, events: mergeTaskEvents(prev.events, [m.event as HubEvent]) }));
    });
    return () => { save();live = false; off(); control.current = undefined; };
  }, [key]);
  useEffect(() => { void control.current?.load(); }, [key, reload]);
  return { ...state, older: () => state.more ? control.current?.load(true) : undefined, whole: () => control.current?.load() };
}

const STATUS: Record<Subagent['status'], string> = {
  running: '실행 중', completed: '완료', failed: '실패', stopped: '중지됨', ended: '종료', unknown: '상태 미확인',
};
export const statusText = (s: Subagent) => STATUS[s.status];
/** The class for its colored dot. */
export const subagentTone = (s: Subagent) =>
  s.status === 'running' ? 'running' : s.status === 'failed' ? 'error' : s.status === 'completed' ? 'done' : 'stopped';

/** What it is: a subagent (and its type), or a background command. */
export function subagentKind(s: Subagent): string {
  if (s.type === 'local_bash' || s.type === 'shell') return '명령';
  return s.agent ?? (s.type === 'local_agent' || s.type === 'agent' ? '서브 에이전트' : s.type);
}
export const isCommand = (s: Subagent) => subagentKind(s) === '명령';
/**
 * A command known to run, or to have run, in the background: only these appear in the pane. A record
 * that only an engine's list made says nothing once it has ended: the list holds foreground commands too.
 */
export const isBackgroundCommand = (s: Subagent) => isCommand(s) && s.background !== false
  && (s.detailed && s.background === true || isActive(s) && s.backgroundEvidence === 'native');
export const isCurrentCommand = (s: Subagent) => isActive(s) && isBackgroundCommand(s);
/** Finished agents and background commands stay; other commands have no pane target. */
export const hasSubagentPaneTarget = (s: Subagent) => !isCommand(s) || isBackgroundCommand(s);
/** A runner snapshot also contains foreground guards and status placeholders. */
export const backgroundRunningCount = (items: BackgroundTask[] = []) => items.filter(s => s.type !== 'tool' && s.type !== 'status'
  && (!['shell', 'local_bash'].includes(s.type) || s.backgroundEvidence === 'native')).length;
export function subagentTitle(s: Subagent): string {
  const kind = subagentKind(s);
  return kind === '명령' ? `명령: ${s.description}` : s.description || kind;
}

/** "4분 12초": how long it ran, or has run so far. */
export function elapsed(s: Subagent, nowMs = Date.now()): string {
  const ms = s.usage?.durationMs ?? ((s.status === 'running' ? nowMs : Date.parse(s.updated_at)) - Date.parse(s.created_at));
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}초`;
  const min = Math.floor(sec / 60);
  return min < 60 ? `${min}분 ${sec % 60}초` : `${Math.floor(min / 60)}시간 ${min % 60}분`;
}

/** One line about it: kind · status · time · tool calls · tokens. */
export function subagentMeta(s: Subagent, nowMs = Date.now()): string {
  const t = s.usage?.tokens ?? 0;
  return [subagentKind(s), STATUS[s.status], elapsed(s, nowMs), s.usage?.toolUses ? `도구 ${s.usage.toolUses}회` : '',
    t ? `${t >= 1000 ? `${Math.round(t / 1000)}k` : t} 토큰` : ''].filter(Boolean).join(' · ');
}

/** Under the post whose tool call started them: each opens in the subagent pane. */
export function SubagentChips({ items, onOpen }: { items: Subagent[]; onOpen?: (s: Subagent) => void }) {
  return (
    <div className="sa-chips">
      {items.map(s => (
        <button key={subagentKey(s)} type="button" className={`sa-chip ${subagentTone(s)}`}
          title="서브 에이전트 창에서 이 항목 보기" onClick={(e) => { e.stopPropagation(); onOpen?.(s); }}>
          <span className="sa-dot" /><b>{subagentTitle(s)}</b>
          <span className="sa-meta">{subagentMeta(s)}</span>
          <span className="sa-open">창에서 보기<ChevronRight size={12} aria-hidden /></span>
        </button>
      ))}
    </div>
  );
}
