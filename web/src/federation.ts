import { parseCompose } from '../../shared/compose.ts';
import type { DeskState, HubEvent, HubMessage, TaskView } from './types.ts';
import type { FeedFilter } from '../../shared/api.ts';
import type { SharedWorkspaceView } from '../../shared/workspace.ts';
import { EVENT_BLOCK, legacyIds, legacySourceId as resolveLegacySourceId, migrateLegacyStorage } from './legacyMigration.ts';

// Persisted, never reused source indices keep existing local event IDs/preferences intact.
export { EVENT_BLOCK } from './legacyMigration.ts';
export const scopeId = (source: string, id: string) => source ? `w:${source}:${id}` : id;
export function splitId(id: string): [string, string] {
  const m = /^w:([a-zA-Z0-9-]+):(.+)$/s.exec(id);
  return m ? [m[1], m[2]] : ['', id];
}
export const sourceBase = (source: string) => source ? `/api/workspaces/${encodeURIComponent(source)}` : '/api';
export function eventId(index: number, id: number) {
  const result = index * EVENT_BLOCK + id;
  if (!Number.isSafeInteger(result) || index < 0 || id < 1 || id >= EVENT_BLOCK) throw new Error('글 식별자 범위를 초과했습니다');
  return result;
}
const mapQuestionBoundary = (index: number, id: number) => id === 0 ? eventId(index,1) - 1 : eventId(index,id);
export const nativeEventId = (id: number) => id % EVENT_BLOCK;
export const eventSourceIndex = (id: number) => Math.floor(id / EVENT_BLOCK);
export function compareEvents(a: Pick<HubEvent,'ts'|'id'|'edited_at'>, b: Pick<HubEvent,'ts'|'id'|'edited_at'>) {
  return (a.edited_at ?? a.ts).localeCompare(b.edited_at ?? b.ts) || a.id - b.id;
}
export function mapEvent(source: string, index: number, e: HubEvent): HubEvent {
  if (!source) return e;
  const payload = e.payload && {...e.payload};
  if (payload) {
    for (const k of ['approvalId','questionId','requestId']) if (typeof payload[k] === 'string') payload[k] = scopeId(source,payload[k]);
    if (typeof payload.async_question_id === 'number') payload.async_question_id = eventId(index,payload.async_question_id);
    if (typeof payload.async_question_watermark === 'number') payload.async_question_watermark = mapQuestionBoundary(index,payload.async_question_watermark);
    if (typeof payload.answers === 'string') payload.answers = scopeId(source,payload.answers);
  }
  return {...e,id:eventId(index,e.id),task_id:scopeId(source,e.task_id),session_id:scopeId(source,e.session_id),payload,
    ...(e.resolution && {resolution:mapEvent(source,index,e.resolution)})};
}
export function mapTask(source: string, index: number, t: TaskView): TaskView {
  if (!source) return t;
  return {...t,id:scopeId(source,t.id),project_id:scopeId(source,t.project_id),runner_id:t.runner_id && scopeId(source,t.runner_id),
    last_event:t.last_event && mapEvent(source,index,t.last_event),pending_ask:t.pending_ask && {...t.pending_ask,event_id:eventId(index,t.pending_ask.event_id)},
    last_user_message_id:t.last_user_message_id == null ? t.last_user_message_id : eventId(index,t.last_user_message_id),
    last_turn_input_id:t.last_turn_input_id == null ? t.last_turn_input_id : eventId(index,t.last_turn_input_id),
    pending_asks:t.pending_asks?.map(q=>({...q,event_id:eventId(index,q.event_id)})),
    queued:t.queued.map(q=>({...q,id:scopeId(source,q.id),
      ...(q.async_question_id != null && {async_question_id:eventId(index,q.async_question_id)}),
      ...(q.async_question_ids && {async_question_ids:q.async_question_ids.map(id=>eventId(index,id))}),
      ...(q.async_question_watermark != null && {async_question_watermark:mapQuestionBoundary(index,q.async_question_watermark)})}))};
}
export function mapSubagent<T extends {task_id:string;session_id:string}>(source:string,s:T):T {
  return {...s,task_id:scopeId(source,s.task_id),session_id:scopeId(source,s.session_id)};
}
function mapRequest<T extends {id:string;task_id:string;session_id:string}>(source:string,r:T):T {
  return {...r,id:scopeId(source,r.id),task_id:scopeId(source,r.task_id),session_id:scopeId(source,r.session_id)};
}
export function mapState(source:string,index:number,s:DeskState):DeskState {
  if (!source) return s;
  return {...s,projects:s.projects.map(p=>({...p,id:scopeId(source,p.id)})),tasks:s.tasks.map(t=>mapTask(source,index,t)),
    approvals:s.approvals.map(a=>mapRequest(source,a)),questions:s.questions.map(q=>mapRequest(source,q))};
}
export function mapMessage(source:string,index:number,m:HubMessage):HubMessage|null {
  if (!source) return m;
  switch(m.type) {
    case 'event': return {...m,event:mapEvent(source,index,m.event)};
    case 'event_updated': return {...m,event:mapEvent(source,index,m.event)};
    case 'event_removed': return {...m,task_id:scopeId(source,m.task_id),event_id:eventId(index,m.event_id)};
    case 'project': return {...m,project:{...m.project,id:scopeId(source,m.project.id)}};
    case 'task': return {...m,task:mapTask(source,index,m.task)};
    case 'subagent': return {...m,subagent:mapSubagent(source,m.subagent)};
    case 'subagent_event': return {...m,event:mapEvent(source,index,m.event as HubEvent) as typeof m.event};
    case 'approval': return {...m,approval:mapRequest(source,m.approval)};
    case 'question': return {...m,question:mapRequest(source,m.question)};
    case 'runners': return {...m,runners:m.runners.map(r=>({...r,id:scopeId(source,r.id)}))};
    case 'access_revoked':
    case 'removed': return {...m,taskIds:m.taskIds.map(id=>scopeId(source,id)),projectIds:m.projectIds.map(id=>scopeId(source,id))};
    default: return null; // Access and local-runner state belong to the gateway only.
  }
}
export function sourceFilter(source:string,q:FeedFilter):FeedFilter|null {
  const out={...q};
  for (const k of ['taskIds','projectIds'] as const) if(q[k]) {
    out[k]=q[k].filter(id=>splitId(id)[0]===source).map(id=>splitId(id)[1]);
    if (!out[k]!.length) return null;
  }
  return out;
}
export interface Source extends SharedWorkspaceView { connected?:boolean }
let sources:Source[]=[];
/** The workspaces where the desk itself runs work; shared servers only add to what is read. */
let peers:Source[]=[];
/** Shared servers this device was disconnected from or refused by: nothing written for them can be sent any more. */
let ended:ReadonlySet<string>=new Set();
const SHARED_KEY='agent-desk.sharedSources';
export const legacyTaskId=(id:string)=>{const ids=legacyIds(sources);return ids.scoped(id,ids.tasks);};
export const legacySourceId=(id:string)=>resolveLegacySourceId(id,sources);
const listeners=new Set<()=>void>();
export const getSources=()=>sources;
export const getPeers=()=>peers;
export const endedSources=()=>ended;
export const sharedSource=(id:string)=>{const [source]=splitId(id);return source?sources.find(s=>s.id===source&&s.shared):undefined;};
/**
 * Whose request this is, by where its thread lives and never by what it says: an agent writes its own input.
 * `unknown`: that workspace is not listed, or no longer; until it is, neither kind can be decided.
 */
export function requestOrigin(taskId:string):'own'|'shared'|'unknown' {
  const [source]=splitId(taskId);
  if(!source)return 'own';
  const found=ended.has(source)?undefined:sources.find(s=>s.id===source);
  return !found?'unknown':found.shared?'shared':'own';
}
export const UNKNOWN_ORIGIN='어느 작업공간의 요청인지 확인하지 못했습니다. 연결 상태를 확인해 주세요.';
/** What stands for a thread that is not here. Access to a shared one may come back, so it is not called deleted. */
export function missingTaskName(id:string,shared=false) {
  const [source]=splitId(id),server=sharedSource(id);
  if(server?.shared?.state==='loading')return '공유 스레드 확인 중';
  return shared||server||ended.has(source)?'볼 수 없는 공유 스레드':'삭제된 작업';
}
/** A shared server answers only once everything readable is there. */
export const readable=(s:Pick<Source,'shared'|'connected'>)=>!s.shared||s.connected===true||s.shared.state==='ready';
export const subscribeSources=(fn:()=>void)=>{listeners.add(fn);return()=>{listeners.delete(fn);};};
function publish(next:Source[]) { if(JSON.stringify(next)!==JSON.stringify(sources)){sources=next;peers=next.filter(s=>!s.shared);listeners.forEach(f=>f());} }
export const sourceIndex=(source:string)=>{
  if(!source)return 0;
  const index=sources.find(s=>s.id===source)?.view_index;
  if(!index)throw new Error('공유 작업공간 연결을 확인하지 못했습니다');
  return index;
};
export function sourceConnected(source:string,connected:boolean) {
  publish(sources.map(s=>s.id===source?{...s,connected,...(s.shared&&connected&&{shared:{...s.shared,state:'ready' as const,connected}})}:s));
}
/** The time of the last check moves constantly while connected and says nothing then. */
function steady(shared:Source['shared']) {
  return shared&&{state:shared.state,connected:shared.connected,checked_at:shared.connected?null:shared.checked_at};
}
/** Remembers which servers were shared, so one that is gone after a reload is noticed too. */
function endMissing(next:Source[]) {
  const live=next.filter(s=>s.shared&&s.shared.state!=='denied').map(s=>s.id);
  let known:string[]=[];
  const stored=typeof localStorage!=='undefined';
  if(stored)try{const saved=JSON.parse(localStorage.getItem(SHARED_KEY)??'[]');if(Array.isArray(saved))known=saved.filter(id=>typeof id==='string');}catch{/* unreadable: start over */}
  const gone=[...new Set([...ended,...known,...sources.filter(s=>s.shared).map(s=>s.id)])].filter(id=>!live.includes(id));
  if(gone.length!==ended.size||gone.some(id=>!ended.has(id))){ended=new Set(gone);queueMicrotask(()=>listeners.forEach(f=>f()));}
  if(stored&&(known.length!==live.length||known.some(id=>!live.includes(id))))try{localStorage.setItem(SHARED_KEY,JSON.stringify(live));}catch{/* private mode or full storage */}
}
let discovering:Promise<void>|undefined;
let discoveredAt=0;
export async function discoverSources(force=false) {
  if(discovering)return discovering;
  if(!force && Date.now()-discoveredAt<3000)return;
  discovering=(async()=>{
    const r=await fetch('/api/workspaces?shared=1');if(!r.ok)throw new Error('공유 러너 목록을 불러오지 못했습니다');
    const next=await r.json() as Source[];
    if(typeof localStorage!=='undefined'&&next.some(s=>s.legacy_project_ids?.length||s.legacy_task_ids?.length
      ||s.legacy_approval_ids?.length||s.legacy_question_ids?.length||s.legacy_runner_ids?.length)) {
      if(typeof window!=='undefined'&&!window.dispatchEvent(new Event('desk-before-legacy-migration',{cancelable:true})))
        throw new Error('저장 중인 초안을 보존하려고 작업공간 전환을 기다립니다');
      if(migrateLegacyStorage(localStorage,next) && typeof window!=='undefined')window.dispatchEvent(new Event('desk-legacy-migrated'));
    }
    endMissing(next);
    publish(next.map(s=>({...s,...(s.shared&&{shared:steady(s.shared)}),connected:sources.find(p=>p.id===s.id)?.connected})));
    discoveredAt=Date.now();
  })().finally(()=>{discovering=undefined;});
  return discovering;
}
export function composeSource(text:string,projects:DeskState['projects'],chosen?:string):string {
  // Posts of a shared server are for others too: only its own request form sends there.
  const own=(id:string)=>{if(sources.some(s=>s.id===id&&s.shared))throw new Error('공유 프로젝트에 보낼 내용과 권한을 다시 확인해 주세요');return id;};
  if(chosen!==undefined)return own(chosen);
  const name=parseCompose(text).mention?.name.toLowerCase();
  const matches=projects.filter(p=>p.name.toLowerCase()===name);
  const candidates=[...new Set(matches.map(p=>splitId(p.id)[0]))];
  if(candidates.length>1)throw new Error('같은 이름의 프로젝트가 여러 작업공간에 있습니다. 새 지시의 실행 대상을 선택하세요');
  return own(candidates[0]??'');
}
