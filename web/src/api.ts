import type { SharedFolderInput, SharedMessageInput, SharedThreadInput } from '../../shared/collaboration.ts';
import { validateRule, permissionRulesContainInput, type PermissionView } from '../../shared/permissions.ts';
import type { FileApp, FileAppList, FileOpenOptions } from '../../shared/file-open.ts';
import { RequestTimeout, requestWithTimeout } from './requestTimeout.ts';
import { feedParams, type FeedFilter } from '../../shared/api.ts';
import type { AccessView, ChannelMessageInput, MessageReceipt, NoteContext, Subagent } from '../../shared/api.ts';
import type { UpdateView } from '../../shared/update.ts';
import type { Channel, ChannelEntryPage, ChannelInput, ChannelTokenReceipt, DeskState, EngineUsage, HubEvent, HubMessage, Project, Settings, Skill, TaskView } from './types.ts';
import { workspaceId, SharedPending } from './workspace.ts';
import { composeSource, compareEvents, discoverSources, endedSources, eventSourceIndex, getSources, mapEvent, mapState, mapSubagent, mapTask, nativeEventId, readable, scopeId, type Source, sourceBase, sourceConnected, sourceFilter, sourceIndex, splitId } from './federation.ts';
import { noteRevision, onNoteChange, reportNoteChange } from './noteEvents.ts';

const noteWrites = new Set<number>();
async function writeNotePost<T>(eventId: number, write: () => Promise<T>): Promise<T> {
  if (noteWrites.has(eventId)) throw new Error('이 메모 글을 처리 중입니다. 잠시 뒤 다시 시도해 주세요.');
  noteWrites.add(eventId);
  try { return await write(); }
  finally { noteWrites.delete(eventId); }
}

// getRandomValues works on phones using an HTTP LAN address.
export const workspaceOperationId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

export class CodeSendRejected extends Error {}

/** `state`: only for a request sent again that was cancelled since. */
export interface SharedReceipt { task_id: string; seq: number; state?: 'cancelled'; notice?: string; /** The server already had this request. */ existing?: true }
export class ApiError extends Error {
  readonly status: number;
  /** An earlier try of the same request got no answer, so it may have arrived. */
  readonly retried: boolean;
  constructor(status: number, message: string, retried = false) {
    super(message);
    this.status = status;
    this.retried = retried;
  }
}

function permissionView(value: unknown, taskId: string): PermissionView {
  const invalid = () => new Error('허용 규칙 응답을 확인하지 못했습니다. 입력을 유지한 채 다시 확인해 주세요');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const view = value as Record<string, unknown>;
  if (typeof view.revision !== 'string' || !view.revision || !Array.isArray(view.items) ||
      view.taskId !== taskId || typeof view.projectId !== 'string' || !view.projectId ||
      !(view.runnerId === null || typeof view.runnerId === 'string' && !!view.runnerId) ||
      !(view.cwd === null || typeof view.cwd === 'string') || permissionRulesContainInput(view)) throw invalid();
  try {
    const items = view.items.map(validateRule);
    if (new Set(items.map(rule => rule.id)).size !== items.length) throw invalid();
    return { revision: view.revision, items, taskId, projectId: view.projectId,
      runnerId: view.runnerId as string | null, cwd: view.cwd as string | null };
  } catch { throw invalid(); }
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, target?:string, operationId?: string, explicitLocal = false): Promise<T> {
  let source=target??'';
  const url=new URL(path,'http://desk');
  const route=url.pathname;
  url.pathname=url.pathname.split('/').map(part=>{
    const [owner,id]=splitId(decodeURIComponent(part));
    if(owner){if(source&&source!==owner)throw new Error('서로 다른 작업공간의 요청입니다');source=owner;}
    return encodeURIComponent(id);
  }).join('/');
  let input=body as Record<string,unknown>|undefined;
  if(input) {
    input={...input};
    for(const key of ['project_id','task_id']) if(typeof input[key]==='string') {
      const [owner,id]=splitId(input[key] as string);
      if(owner){if(source&&source!==owner)throw new Error('서로 다른 작업공간의 요청입니다');source=owner;input[key]=id;}
    }
    if(Array.isArray(input.picked))input.picked=input.picked.map(id=>nativeEventId(Number(id)));
  }
  if(source) {
    await discoverSources();
    sourceIndex(source);
    for(const key of ['before','since','after','around','ids']) {
      const value=url.searchParams.get(key);if(value)url.searchParams.set(key,value.split(',').map(v=>String(nativeEventId(Number(v)))).join(','));
    }
  }
  if(source&&route.startsWith('/channels/'))throw new Error('채널 대화는 같은 허브의 프로젝트를 선택하세요');
  path=url.pathname+url.search;
  const scheduling = method === 'POST' && route.endsWith('/scheduled-replies');
  const codeReview = method === 'POST' && route.endsWith('/messages') && input?.code_review === true;
  const contextFork = method === 'POST' && route.endsWith('/context-fork');
  const requestId = operationId ?? (source && method !== 'GET' && route !== '/open' ? workspaceOperationId() : undefined);
  const init:RequestInit = {
    method,
    headers: { ...(input ? { 'content-type': 'application/json' } : {}), ...(requestId ? {'x-desk-operation-id':requestId} : {}), ...(explicitLocal ? {'x-desk-workspace':'local'} : {}) },
    body: input ? JSON.stringify(input) : undefined,
    signal,
  };
  const account = /^\/(?:account-profiles(?:\/|$)|tasks\/[^/]+\/account-profiles$)/.test(route);
  const bounded = account || /^\/(?:skills|runners|channels)(?:\/|$)/.test(route) || route === '/settings';
  // Longer than the hub itself waits for another one, first for its receipt and then for the save.
  const limit = method === 'PUT' && route.endsWith('/permission-rules') ? 45_000 : undefined;
  const read = async (requestSignal?: AbortSignal) => {
    const res = await fetch(`${sourceBase(source)}${path}`, {...init, signal: requestSignal});
    const data = await res.json().catch(error => { if (requestSignal?.aborted) throw requestSignal.reason; return {}; });
    if (scheduling && res.ok && data?.shared_pending !== true &&
        (typeof data?.task_id !== 'string' || typeof data?.queued_id !== 'string'))
      throw new Error('예약 접수 결과를 확인하지 못했습니다. 입력을 그대로 두고 다시 시도해 주세요');
    if ((codeReview || contextFork) && res.ok && data?.shared_pending !== true && (typeof data?.task_id !== 'string' || !data.task_id))
      throw new Error(contextFork ? '포크 결과를 확인하지 못했습니다. 같은 요청으로 다시 확인해 주세요' : '코드 전송 결과를 확인하지 못했습니다. 다시 시도해 주세요');
    return { res, data };
  };
  const send = () => bounded || limit ? requestWithTimeout(read, signal, method, limit) : read(signal);
  let retried = false;
  const { res, data } = await send().catch(e=>{if(requestId&&!account&&!signal?.aborted&&!(e instanceof RequestTimeout)){retried=true;return send();}throw e;});
  if (!res.ok) {
    if (route === '/compose/new' && ((res.status === 404 && (typeof data.error !== 'string' || data.error.startsWith('no route') || data.error === '공유 작업공간에서 지원하지 않는 요청입니다')) || (res.status === 400 && data.error === '잘못된 공유 작업 명령입니다')))
      throw new ApiError(res.status, '새 작업을 보내려면 허브와 대상 러너를 업데이트해 주세요. 입력은 전송하지 않았습니다.');
    if (codeReview && res.status >= 400 && res.status < 500 && ![408,425,429].includes(res.status) && typeof data.error === 'string')
      throw new CodeSendRejected(data.error);
    throw new ApiError(res.status, data.error ?? `HTTP ${res.status}`, retried);
  }
  if ((method === 'GET' || method === 'PUT') && /^\/tasks\/[^/]+\/permission-rules$/.test(route) && data?.shared_pending !== true)
    return permissionView(data, decodeURIComponent(url.pathname.split('/')[2])) as T;
  if (data.shared_pending) throw new SharedPending(data.operation_id);
  if(source && method==='POST' && /^\/tasks\/[^/]+\/move$/.test(route))
    return mapTask(source,sourceIndex(source),data) as T;
  if(!source)return data as T;
  const index=sourceIndex(source);
  if(route==='/compose'||route==='/compose/new'||route==='/tasks'&&method==='POST'&&!data.task_id||method==='PATCH'&&/^\/tasks\/[^/]+$/.test(route))return mapTask(source,index,data) as T;
  if(route==='/projects'&&method==='POST'||method==='PATCH'&&/^\/projects\/[^/]+$/.test(route))return {...data,id:scopeId(source,data.id)} as T;
  if(method==='PATCH'&&/^\/tasks\/[^/]+\/notes\/\d+$/.test(route))return mapEvent(source,index,data) as T;
  if(route.endsWith('/events') || /^\/tasks\/[^/]+\/subagents\/history$/.test(route)) {
    if(Array.isArray(data))return data.map(e=>mapEvent(source,index,e)) as T;
    const mapped = (e: HubEvent) => mapEvent(source, index, e);
    return {...data,events:data.events.map(mapped), ...(Array.isArray(data.moved) && { moved: data.moved.map(mapped) }) } as T;
  }
  if(data.task_id)data.task_id=scopeId(source,data.task_id);
  if(data.queued_id)data.queued_id=scopeId(source,data.queued_id);
  return data as T;
}

/** A feed column's filter as the hub applies it (see feedQuery in useHub.ts); `members` stays on the client. */
export interface FeedQuery extends FeedFilter { members?: string[] }

const feedSearch = (q: FeedQuery) => new URLSearchParams(feedParams(q));
const snapshots=new Map<string,DeskState>();
class LocalUnavailable extends Error {}
const removedProjects=new Set<string>();
/** Keep the last remote snapshot current so a disconnect cannot erase SSE-only tasks/answers. */
const refreshing=new Map<string,Set<HubMessage[]>>();
function applyMessage(s:DeskState,m:HubMessage) {
  if(m.type==='project') {
    s.projects=[...s.projects.filter(p=>p.id!==m.project.id),m.project];
    s.tasks=s.tasks.map(t=>t.project_id===m.project.id?{...t,project_name:m.project.name}:t);
  }
  if(m.type==='task')s.tasks=[...s.tasks.filter(t=>t.id!==m.task.id),m.task];
  if(m.type==='approval')s.approvals=[...s.approvals.filter(a=>a.id!==m.approval.id),...(m.approval.status==='pending'?[m.approval]:[])];
  if(m.type==='question')s.questions=[...s.questions.filter(q=>q.id!==m.question.id),...(m.question.status==='pending'?[m.question]:[])];
  if(m.type==='removed'||m.type==='access_revoked'){
    s.tasks=s.tasks.filter(t=>!m.taskIds.includes(t.id));s.projects=s.projects.filter(p=>!m.projectIds.includes(p.id));
    s.approvals=s.approvals.filter(a=>!m.taskIds.includes(a.task_id));s.questions=s.questions.filter(q=>!m.taskIds.includes(q.task_id));
  }
}
function remember(source:string,m:HubMessage) {
  if(!['project','task','approval','question','removed','access_revoked'].includes(m.type))return;
  if(m.type==='project')projects=[...projects.filter(p=>p.id!==m.project.id),m.project];
  const s=snapshots.get(source);if(s)applyMessage(s,m);
  // Unlike a deleted project, one whose access ended may come back.
  if(m.type==='access_revoked')projects=projects.filter(p=>!m.projectIds.includes(p.id));
  if(m.type==='removed'){
    for(const id of m.projectIds)removedProjects.add(id);
    projects=projects.filter(p=>!removedProjects.has(p.id));
  }
  for(const updates of refreshing.get(source)??[])updates.push(m);
}
let projects:Project[]=[];
/** Publish each workspace as it arrives; pending/offline workspaces retain their last snapshot. */
async function state(onProgress?: (value: DeskState) => void, scope?: string): Promise<DeskState> {
  if (scope === undefined) await discoverSources();
  const sources: Pick<Source,'id'|'view_index'|'shared'|'connected'>[] = [{ id: '', view_index: 0 }, ...getSources()].filter(source => scope === undefined || source.id === scope);
  const available = new Set<string>();
  const unavailable = new Set<string>();
  const values = new Map(sources.flatMap(source => {
    const held = snapshots.get(source.id);
    return held ? [[source.id, held] as const] : [];
  }));
  let failed = false;
  const combined = (): DeskState => {
    const local = values.get('') ?? { projects: [], tasks: [], approvals: [], questions: [], channels: [], runner: { connected: false } };
    const current = sources.filter(source => !source.id || getSources().some(s => s.id === source.id));
    // A read from before the server refused this member shows nothing any more.
    const all = current.flatMap(source => !endedSources().has(source.id) ? values.get(source.id) ?? [] : []);
    const fetchedProjects = all.flatMap(s => s.projects).filter(p => !removedProjects.has(p.id));
    projects = scope === undefined ? fetchedProjects
      : [...projects.filter(p => splitId(p.id)[0] !== scope), ...fetchedProjects];
    return { ...local, projects: fetchedProjects, tasks: all.flatMap(s => s.tasks), approvals: all.flatMap(s => s.approvals),
      questions: all.flatMap(s => s.questions), availableSources: current.filter(s => available.has(s.id)).map(s => s.id),
      unavailableSources: current.filter(s => unavailable.has(s.id)).map(s => s.id) };
  };
  await Promise.all(sources.map(async source => {
    const updates: HubMessage[] = [];
    let active = refreshing.get(source.id);
    if (!active) refreshing.set(source.id, active = new Set());
    active.add(updates);
    try {
      if (scope === undefined && !readable(source) && source.shared?.state !== 'denied') throw new LocalUnavailable();
      let response: Response;
      try { response = await fetch(sourceBase(source.id) + '/state'); }
      catch { throw new LocalUnavailable(); }
      const data = await response.json().catch(() => ({}));
      const refused = !!source.shared && response.status === 403;
      if (!response.ok && !refused) {
        if (!source.id && response.status < 500) { failed = true; throw new Error(data.error ?? `HTTP ${response.status}`); }
        throw new LocalUnavailable();
      }
      // The server refused this member: nothing it showed before may stay.
      const value = refused ? { projects: [], tasks: [], approvals: [], questions: [], runner: { connected: false } } : source.id ? mapState(source.id, source.view_index, data) : data as DeskState;
      for (const update of updates) applyMessage(value, update);
      values.set(source.id, value); snapshots.set(source.id, value); available.add(source.id);
      if (source.id && !source.shared) sourceConnected(source.id, true);
    } catch (error) {
      if (failed) throw error;
      unavailable.add(source.id);
      if (source.id && !source.shared) sourceConnected(source.id, false);
      const held = snapshots.get(source.id);
      if (held) values.set(source.id, { ...held, runner: { connected: false }, tasks: held.tasks.map(t => ({ ...t, runner_connected: false })) });
    } finally {
      active.delete(updates);
      if (!active.size) refreshing.delete(source.id);
    }
    if (!failed && available.size + unavailable.size < sources.length) onProgress?.(combined());
  }));
  for (const id of snapshots.keys()) if (id && !getSources().some(s => s.id === id)) snapshots.delete(id);
  return combined();
}
export interface FeedPage { events: HubEvent[]; complete: boolean; incompleteSources?: string[] }
async function feeds(limit:number,before:HubEvent|undefined,q:FeedQuery,signal?:AbortSignal,onProgress?: (page: FeedPage) => void,scope?: string) {
  if (scope === undefined) await discoverSources();
  signal?.throwIfAborted();
  const all: Pick<Source,'id'|'view_index'|'shared'|'connected'>[]=[{id:'',view_index:0},...getSources()].filter(source => scope === undefined || source.id === scope);
  const pages = new Map<string, FeedPage>();
  let failed = false;
  const combined = (): FeedPage => ({ events: [...pages.values()].flatMap(page => page.events).sort(compareEvents).slice(-limit),
    complete: pages.size === all.length && [...pages.values()].every(page => page.complete),
    ...([...pages].some(([,page]) => !page.complete) && { incompleteSources: [...pages].filter(([,page]) => !page.complete).map(([id]) => id) }) });
  await Promise.all(all.map(async source=>{
    const filter=sourceFilter(source.id,q);
    // A shared server never holds back the others. What it misses here is read when its stream opens.
    if(!filter || scope===undefined&&!readable(source)) { pages.set(source.id, {events:[],complete:true}); return; }
    const p=feedSearch(filter);p.set('limit',String(limit));
    // A stable timestamp + source index + native ID cursor prevents cross-store gaps/ties.
    p.set('before_ts',before?.edited_at??before?.ts??'9999-12-31T23:59:59.999Z');
    p.set('edited_order','1');
    const index=before?eventSourceIndex(before.id):0;
    p.set('cursor_id',String(!before||source.view_index<index?Number.MAX_SAFE_INTEGER:source.view_index>index?0:nativeEventId(before.id)));
    let page: FeedPage;
    try {
      const r=await fetch(sourceBase(source.id)+'/feed?'+p,{signal});
      if(!r.ok){if(!source.id&&!before&&r.status>=500)page={events:[],complete:false};else throw Error('글을 불러오지 못했습니다');}
      else page={events:(await r.json() as HubEvent[]).map(e=>mapEvent(source.id,source.view_index,e)),complete:true};
    }catch(e){
      if(source.shared&&scope===undefined&&!signal?.aborted){pages.set(source.id,{events:[],complete:true});return;}
      if(before||signal?.aborted||(!source.id&&!(e instanceof TypeError))){failed=true;throw e;}
      page={events:[],complete:false};
    }
    pages.set(source.id,page);
    if(!failed&&!signal?.aborted)onProgress?.(combined());
  }));
  signal?.throwIfAborted();
  return combined();
}
export interface FeedTotal { posts: number; tasks: number }
function sumCounts(counts: Iterable<FeedTotal>): FeedTotal {
  let posts = 0, tasks = 0;
  for (const count of counts) { posts += count.posts; tasks += count.tasks; }
  return { posts, tasks };
}
async function feedCount(q:FeedQuery,signal?:AbortSignal,scope?:string,details=false): Promise<FeedTotal & { bySource?: Map<string, FeedTotal> }> {
  if (scope === undefined) await discoverSources();
  const counts=await Promise.all([{id:''} as Pick<Source,'id'|'shared'|'connected'>,...getSources()].filter(source => scope === undefined || scope === source.id).map(async source=>{
    const empty = [source.id, {posts:0,tasks:0}] as const;
    const filter=sourceFilter(source.id,q);if(!filter||scope===undefined&&!readable(source))return empty;
    let r:Response;
    try {r=await fetch(sourceBase(source.id)+'/feed/count?'+feedSearch(filter),{signal});}
    catch(error){
      if (source.shared && scope === undefined && !signal?.aborted) return empty;
      if (details && scope === undefined && !signal?.aborted) return;
      if (!source.id && scope === undefined && !signal?.aborted) return empty;
      throw error;
    }
    if(!r.ok){
      if (source.shared && scope===undefined) return empty;
      if (scope===undefined && r.status>=500) {
        if (details) return;
        if (!source.id) return empty;
      }
      throw Error('글 수를 불러오지 못했습니다');
    }
    return [source.id, await r.json() as FeedTotal] as const;
  }));
  const bySource=new Map(counts.filter(count=>count!==undefined));
  return { ...sumCounts(bySource.values()), ...(details && {bySource}) };
}

/** Events per feed page: a full page means older ones may exist. */
export const FEED_PAGE = 1000;

async function accountRequest(path:string,body:unknown,source='') {
  const input=body as {action?:string;request?:{action?:string}};
  return requestWithTimeout(async signal=>{
    const {requestId}=await call<{requestId:string}>('POST',path,body,signal,source);
    if(typeof requestId!=='string')throw new Error('계정 기능을 사용하려면 허브와 러너를 업데이트하세요');
    while(!signal.aborted){
      const result=await call<import('../../shared/account-profiles.ts').ProfileReport & {pending?:boolean}>('GET',`/account-profiles/${encodeURIComponent(requestId)}`,undefined,signal,source);
      if(!result.pending){if(result.error)throw new Error(result.error);if(!result.view)throw new Error('계정 응답을 확인하지 못했습니다');return result;}
      await new Promise(resolve=>setTimeout(resolve,300));
    }
    throw signal.reason;
  },undefined,(input.action??input.request?.action)==='list'?'GET':'POST',45000);
}

const fileQuery = (href: string, taskId: string, literal?: boolean) =>
  new URLSearchParams({ href, task_id: splitId(taskId)[1], ...(literal && { literal: '1' }) });

export const api = {
  mcpConnections:(taskId:string,revoke?:{key:string;generation:number},signal?:AbortSignal)=>call<{registration:import('../../shared/mcp-consent.ts').McpRegistration;state:string}[]>(revoke?'POST':'GET',`/tasks/${taskId}/mcp-consents`,revoke,signal),
  mcpConnectionReview:(approvalId:string,signal?:AbortSignal)=>call<import('../../shared/mcp-consent.ts').McpConnectionReview>('GET',`/approvals/${approvalId}/mcp-consent`,undefined,signal),
  approveMcpConnection:(approvalId:string,review:import('../../shared/mcp-consent.ts').McpConsentConfirmation,operationId:string)=>call<{ok:true}>('POST',`/approvals/${approvalId}/mcp-consent`,review,undefined,undefined,operationId),
  completePath:(directory:string,prefix:string,directoriesOnly:boolean,source:string,runnerId:string|undefined,signal:AbortSignal)=>requestWithTimeout(async bounded=>{
    const {requestId}=await call<{requestId:string}>('POST','/path-completions',{directory,prefix,directoriesOnly,runnerId},bounded,source);
    if(typeof requestId!=='string')throw Error('경로 자동완성을 사용하려면 허브와 러너를 업데이트하세요');
    while(!bounded.aborted){
      const result=await call<import('../../shared/path-completion.ts').PathReport & {pending?:boolean}>('GET',`/path-completions/${encodeURIComponent(requestId)}`,undefined,bounded,source);
      if(!result.pending){if(result.error)throw Error(result.error);return result;}
      await new Promise(resolve=>setTimeout(resolve,150));
    }
    throw bounded.reason;
  },signal,'GET',12000),
  accountProfiles:(runner:string,request:import('../../shared/account-profiles.ts').ProfileAction)=>accountRequest('/account-profiles',{runner,request}),
  taskAccountProfiles:(task:string,action:'list'|'select',id?:string)=>accountRequest(`/tasks/${encodeURIComponent(task)}/account-profiles`,{action,id},splitId(task)[0]),
  permissionRules: (taskId:string,rules?:import('../../shared/permissions.ts').PermissionRules,approvalId?:string,signal?:AbortSignal,operationId?:string,mcpReview?:import('../../shared/mcp-consent.ts').McpConsentConfirmation)=>{
    if(approvalId&&splitId(approvalId)[0]!==splitId(taskId)[0])return Promise.reject(new Error('서로 다른 작업공간의 승인입니다'));
    return call<import('../../shared/permissions.ts').PermissionView>(rules?'PUT':'GET',`/tasks/${taskId}/permission-rules`,rules?{rules,...(mcpReview?{mcpReview}:{}),...(approvalId?{approvalId:splitId(approvalId)[1]}:{})}:undefined,signal,undefined,operationId);
  },
  promptTemplates: (source='',input?:import('../../shared/prompt-templates.ts').PromptTemplates,signal?:AbortSignal,operationId?:string)=>call<import('../../shared/prompt-templates.ts').PromptTemplates>(input?'PUT':'GET','/prompt-templates',input,signal,source,operationId),
  renderCode: (taskId:string,input:Record<string,unknown>,signal?:AbortSignal)=>{
    const [source,task_id]=splitId(taskId);
    return call<{href:string}>('POST','/code-render',{source,task_id,...input},signal,'');
  },
  codeView: (taskId: string, path?: string, signal?: AbortSignal, kind?: 'tracked' | 'untracked', commit?: string, comparison?: {openingContext?:boolean;retryOpening?:boolean;openingChoice?:string;openingHandle?:string;renewOpening?:boolean;releaseOpening?:boolean;base?:string;target?:string;worktree?:string|null;refreshMetadata?:boolean;directory?:string;browseFiles?:boolean;metadataOnly?:boolean;firstPreview?:boolean;href?:string;sourceView?:boolean}) => {
    const [source, task_id] = splitId(taskId);
    return call<import('../../shared/code-view.ts').CodeViewResult>('POST', '/code-view', {source,task_id,path,kind,commit,...comparison}, signal, '');
  },
  remember,
  updates: (signal?: AbortSignal, refreshLatest = false) => call<UpdateView>('GET', refreshLatest ? '/updates?refresh=1' : '/updates', undefined, signal),
  checkUpdates: (signal?: AbortSignal) => call<UpdateView>('POST', '/updates/check', {}, signal),
  approveUpdate: (commit: string, mode: 'immediate' | 'when-idle', signal?: AbortSignal) => call<UpdateView>('POST', '/updates/approve', { commit, mode }, signal),
  cancelUpdate: (commit: string, signal?: AbortSignal) => call<UpdateView>('POST', '/updates/cancel', { commit }, signal),
  runners: () => call<import('../../shared/remote.ts').RemoteRunnerView[]>('GET', '/runners'),
  rotateRunner: (id: string) => call<{runner: import('../../shared/remote.ts').RemoteRunnerView; token: string}>('POST', `/runners/${encodeURIComponent(id)}/token`),
  registerRunner: (address: string) => call<{runner: import('../../shared/remote.ts').RemoteRunnerView; token: string}>('POST', '/runners', {address}),
  channels: () => call<Channel[]>('GET', '/channels'),
  createChannel: (input: ChannelInput) => call<ChannelTokenReceipt>('POST', '/channels', input),
  updateChannel: (id: string, input: Partial<Pick<ChannelInput, 'name' | 'feed_url' | 'enabled'>>) => call<Channel>('PATCH', `/channels/${encodeURIComponent(id)}`, input),
  deleteChannel: (id: string) => call('DELETE', `/channels/${encodeURIComponent(id)}`),
  rotateChannelToken: (id: string) => call<ChannelTokenReceipt>('POST', `/channels/${encodeURIComponent(id)}/token`),
  refreshChannel: (id: string) => call<Channel>('POST', `/channels/${encodeURIComponent(id)}/refresh`),
  readChannel: (id: string, through_id: number) => call<Channel>('POST', `/channels/${encodeURIComponent(id)}/read`, { through_id }),
  sendChannel: (id: string, input: ChannelMessageInput) => call<{ task: TaskView } & MessageReceipt>('POST', `/channels/${encodeURIComponent(id)}/messages`, input),
  channelEntries: (id: string, at: { before?: number; q?: string } = {}) => {
    const query = new URLSearchParams({ limit: '100' });
    if (at.before != null) query.set('before', String(at.before));
    if (at.q?.trim()) query.set('q', at.q.trim());
    return call<ChannelEntryPage>('GET', `/channels/${encodeURIComponent(id)}/entries?${query}`);
  },
  state,
  /**
   * The newest `limit` events, oldest first; `before`: those before that event id; `q`: only those a
   * column shows. Tool calls and results come cut (`clipped`); a task's own events are whole.
   */
  feed: (limit = FEED_PAGE, before?: HubEvent, q: FeedQuery = {}, signal?: AbortSignal) => feeds(limit,before,q,signal).then(page=>page.events),
  feedPage: (limit = FEED_PAGE, before?: HubEvent, q: FeedQuery = {}, signal?: AbortSignal, onProgress?: (page: FeedPage) => void, scope?: string) => feeds(limit,before,q,signal,onProgress,scope),
  feedCount,
  /** The task's subagents and background commands, oldest first. */
  subagents: async (taskId: string, bodies?: readonly Subagent[], signal?: AbortSignal) => {
    const query = bodies
      ? new URLSearchParams({ bodies: JSON.stringify(bodies.map(s => [splitId(s.session_id)[1], s.id])) })
      : new URLSearchParams({ view: 'preview' });
    const list = await call<Subagent[]>('GET', `/tasks/${taskId}/subagents?${query}`, undefined, signal);
    const [source] = splitId(taskId);
    return source ? list.map(s => mapSubagent(source, s)) : list;
  },
  /** Non-running agents' detailed history across the task's sessions, oldest id first. */
  subagentHistory: (taskId: string, before?: number) => {
    const q = new URLSearchParams();
    if (before != null) q.set('before', String(before));
    return call<{ events: HubEvent[]; more: boolean }>('GET', `/tasks/${taskId}/subagents/history?${q}`);
  },
  /** A page of a subagent's conversation (events with `subagent_id`), oldest first; `before` pages back. */
  subagentEvents: (s: Subagent, before?: number) => {
    const q = new URLSearchParams({ session: splitId(s.session_id)[1] });
    if (before) q.set('before', String(before));
    return call<{ events: HubEvent[]; more: boolean }>('GET', `/tasks/${s.task_id}/subagents/${encodeURIComponent(s.id)}/events?${q}`);
  },
  /**
   * A page of a task's history, oldest first: its newest events (below `before`, when given), and
   * every event from `since` on. `more`: older events exist before the page.
   */
  events: (taskId: string, at: { since?: number; before?: number; after?: number; around?: number; bounded?: boolean; ids?: number[] } = {}, signal?: AbortSignal) => {
    const q = new URLSearchParams();
    if (at.ids?.length) q.set('ids', at.ids.join(','));
    if (at.around) q.set('around', String(at.around));
    if (at.since) q.set('since', String(at.since));
    if (at.before) q.set('before', String(at.before));
    if (at.after) { q.set('after', String(at.after)); if (!at.bounded) q.set('since', String(at.after)); }
    const qs = q.toString();
    const edits = new Map<number, HubEvent>();
    const offNotes = onNoteChange(change => {
      if (change.type === 'event_updated' && change.event.task_id === taskId) edits.set(change.event.id, change.event);
    });
    // A hub not yet restarted answers with the bare array (newest 500, no paging).
    return call<{ events: HubEvent[]; more: boolean; incremental?: true; newer?: boolean; moved?: HubEvent[] } | HubEvent[]>('GET', `/tasks/${taskId}/events${qs ? `?${qs}` : ''}`, undefined, signal)
      .then((r) => {
        const page = Array.isArray(r) ? { events: r, more: false } : r;
        if (!edits.size) return page;
        const latest = (event: HubEvent) => {
          const edited = edits.get(event.id);
          return edited && (noteRevision(edited) ?? 0) > (noteRevision(event) ?? 0) ? edited : event;
        };
        return { ...page, events: page.events.map(latest), ...(page.moved && { moved: page.moved.map(latest) }) };
      }).finally(offNotes);
  },
  /** Saves a file on the hub's machine (for a device without it); returns the saved path. */
  upload: async (file: File, image = false) => {
    if (workspaceId) throw new Error('공유 러너에 파일을 먼저 옮긴 뒤 원격 경로를 입력하세요');
    const res = await fetch(`/api/uploads?name=${encodeURIComponent(file.name)}${image ? '&image=1' : ''}`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file, ...(image ? {signal: AbortSignal.timeout(120_000)} : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data as { path: string };
  },
  renameProject: (id: string, name: string) => call<Project>('PATCH', `/projects/${id}`, { name }),
  createProject: (name: string, root_path: string) => call<Project>('POST', '/projects', { name, root_path }),
  compose: (text: string, source?: string, noteContext?: NoteContext, noteOnly?: boolean, newTask?: boolean) =>
    call<TaskView>('POST', newTask ? '/compose/new' : '/compose', { text, note_context: noteContext, note_only: noteOnly }, undefined, composeSource(text, projects, source), undefined, source === ''),
  createTask: (project_id: string, title: string, prompt: string) =>
    call<TaskView>('POST', '/tasks', { project_id, title, prompt }),
  /** Returns the task that got the message: a new one for #new or #fork. */
  answerAsync: (taskId: string, eventId: number, text: string) => call<{ task_id: string; pending?: boolean; approvalId?: string } & MessageReceipt>('POST', `/tasks/${taskId}/async-answers`, { event_id: nativeEventId(eventId), text }),
  send: (taskId: string, text: string) => call<{ task_id: string } & MessageReceipt>('POST', `/tasks/${taskId}/messages`, { text }),
  sendCode: (taskId: string, text: string, operationId: string) => call<{ task_id: string } & MessageReceipt>('POST', `/tasks/${taskId}/messages`, { text, code_review: true },undefined,undefined,operationId),
  scheduleReply: (taskId: string, text: string, at: import('../../shared/scheduled-reply.ts').ScheduleTime, operationId: string, sessionId?: string) =>
    call<{ task_id: string; queued_id: string }>('POST', `/tasks/${taskId}/scheduled-replies`, { text, scheduled_at: at, session_id: sessionId }, undefined, undefined, operationId),
  writeNote: (taskId: string, text: string) => call('POST', `/tasks/${taskId}/messages`, { text, note_only: true }),
  editNote: (taskId: string, eventId: number, text: string) =>
    writeNotePost(eventId, async () => {
      const event = await call<HubEvent>('PATCH', `/tasks/${taskId}/notes/${nativeEventId(eventId)}`, { text });
      reportNoteChange({ type: 'event_updated', event });
    }),
  cutNote: (taskId: string, eventId: number, revision: number, copy: () => Promise<boolean>) =>
    writeNotePost(eventId, async () => {
      if (!await copy()) return false;
      await call<{ ok: true }>('POST', `/tasks/${taskId}/notes/${nativeEventId(eventId)}/cut`, { revision });
      reportNoteChange({ type: 'event_removed', task_id: taskId, event_id: eventId });
      return true;
    }),
  renameTask: (taskId: string, title: string) => call<TaskView>('PATCH', `/tasks/${taskId}`, { title }),
  moveTask: (taskId: string, projectId: string) => {
    if (splitId(taskId)[0] !== splitId(projectId)[0]) throw new Error('같은 작업공간의 프로젝트로만 이동할 수 있습니다');
    return call<TaskView>('POST', `/tasks/${taskId}/move`, { project_id: projectId });
  },
  cancelQueued: (taskId: string, queuedId: string) => call('DELETE', `/tasks/${taskId}/queue/${queuedId}`),
  /** Sends a waiting message at once: into the running turn, like #now. */
  sendQueuedNow: (taskId: string, queuedId: string) => call('POST', `/tasks/${taskId}/queue/${queuedId}/send`),
  /** Moves a waiting message to `index` (0 = sent first). */
  pauseSeries: (taskId:string, queuedId:string, paused:boolean) => call('PUT', `/tasks/${taskId}/queue/${queuedId}`, {paused}),
  moveQueued: (taskId: string, queuedId: string, index: number) => call('PUT', `/tasks/${taskId}/queue/${queuedId}`, { index }),
  /** Asks the task's agent for a handoff summary of the conversation (컨텍스트 재구성), or to revise `current`. */
  requestHandoff: (taskId: string, a: { picked?: number[]; feedback?: string; current?: string }) =>
    call<{ queued: boolean }>('POST', `/tasks/${taskId}/handoff`, a),
  /** Continues the task in a fresh engine session whose first message is `text`, after the running turn. */
  resetContext: (taskId: string, text: string) => call<{ queued: boolean }>('POST', `/tasks/${taskId}/reset`, { text }),
  /** Starts a separate thread from the handoff text without replacing the source session. */
  forkContext: (taskId: string, text: string, operationId: string) => call<{ task_id: string }>('POST', `/tasks/${taskId}/context-fork`, { text }, undefined, undefined, operationId),
  interrupt: (taskId: string) => call('POST', `/tasks/${taskId}/interrupt`),
  /** Sends to a shared thread. The same `operationId` never makes a second request. */
  sendShared: (taskId: string, input: SharedMessageInput & { shown_write: boolean }, operationId: string, signal?: AbortSignal) =>
    call<SharedReceipt>('POST', `/tasks/${taskId}/messages`, { ...input }, signal, undefined, operationId),
  startShared: (input: SharedThreadInput & { shown_write: boolean }, operationId: string, signal?: AbortSignal) =>
    call<SharedReceipt>('POST', '/tasks', { ...input }, signal, undefined, operationId),
  startSharedFolder: (source: string, input: SharedFolderInput & { shown_write: boolean }, operationId: string, signal?: AbortSignal) =>
    call<SharedReceipt>('POST', '/tasks', { ...input }, signal, source, operationId),
  /** Stops exactly this request of a shared thread; naming its `author` lets an owner stop another's. */
  interruptShared: (taskId: string, seq: number, author?: string) =>
    call<{ ok: true; stopped: boolean }>('POST', `/tasks/${taskId}/interrupt`, { seq, author }),
  /** Ends the task's engine process; the next reply resumes the conversation. */
  closeSession: (taskId: string) => call('POST', `/tasks/${taskId}/close`),
  /** Deletes a task for good, or a project with all its tasks; open sessions are closed first. */
  deleteTask: (taskId: string) => call('DELETE', `/tasks/${taskId}`),
  deleteProject: (projectId: string) => call('DELETE', `/projects/${projectId}`),
  /** `answers`: picks for an agent's multiple-choice question, keyed by question text. */
  requestGrants: async (taskId:string, signal?:AbortSignal) => {
    const result=await call<{grants:import('../../shared/api.ts').AgentRequestGrant[]}>('GET', `/tasks/${taskId}/request-grants`, undefined, signal);
    if(!Array.isArray(result?.grants))throw new Error('작업공간에서 전송 권한 목록을 확인할 수 없습니다.');
    return result;
  },
  createRequestGrant: async (taskId:string, target:string, expires:number) => {
    if(splitId(taskId)[0]!==splitId(target)[0])throw new Error('같은 작업공간에서 선택하세요');
    const result=await call<{ok:true}>('POST', `/tasks/${taskId}/request-grants`, {task_id:target,expires});
    if(result?.ok!==true)throw new Error('등록 결과를 확인할 수 없습니다. 목록을 새로고침해 주세요.');
  },
  extendRequestGrant: async (taskId:string, grantId:string, expected:number, expires:number) => {
    const result=await call<{ok:true}>('PATCH', `/tasks/${taskId}/request-grants/${encodeURIComponent(grantId)}`, {expected,expires});
    if(result?.ok!==true)throw new Error('연장 결과를 확인할 수 없습니다. 목록을 새로고침해 주세요.');
  },
  revokeRequestGrant: async (taskId:string, grantId:string) => {
    const result=await call<{ok:true}>('DELETE', `/tasks/${taskId}/request-grants/${encodeURIComponent(grantId)}`);
    if(result?.ok!==true)throw new Error('철회 결과를 확인할 수 없습니다. 목록을 새로고침해 주세요.');
  },
  allowRequestGrant: (approvalId:string, requestGrantMinutes:number, requestGrantExpiresAt:number) =>
    call('POST', `/approvals/${approvalId}`, {allow:true, requestGrantMinutes, requestGrantExpiresAt}),
  resolve: (approvalId: string, allow: boolean, message?: string, answers?: Record<string, string>) =>
    call('POST', `/approvals/${approvalId}`, { allow, message, answers }),
  answer: (questionId: string, answer: string) => call('POST', `/questions/${questionId}`, { answer }),
  /** Opens a link from a reply in its local app (via the hub, which may run `open`). */
  open: (href: string, taskId?: string) => call<{ ok: true }>('POST', '/open', { href, task_id: taskId }),
  filePath: (href: string, taskId: string, previewId?: string, signal?: AbortSignal) => {
    const [source, task] = splitId(taskId);
    return call<{path?:string;canReveal?:boolean;canOpenCopy?:boolean}>('GET', '/file-path?' + new URLSearchParams({ href, task_id: task, ...(previewId ? {preview_id:previewId} : {}) }), undefined, signal, source);
  },
  revealFile: (href: string, taskId: string, previewId?: string) =>
    call<{ok:true}>('POST', '/file-reveal', { href, task_id: taskId, preview_id: previewId }),
  /** Apps on the hub's Mac; these fail elsewhere, for other machines' files and on older hubs. */
  fileOpenOptions: (href: string, taskId: string, literal?: boolean, signal?: AbortSignal) =>
    call<FileOpenOptions>('GET', '/file-open-options?' + fileQuery(href, taskId, literal), undefined, signal),
  fileApps: (file?: {href: string; taskId: string; literal?: boolean}, signal?: AbortSignal) =>
    call<FileAppList>('GET', '/file-open-apps' + (file ? '?' + fileQuery(file.href, file.taskId, file.literal) : ''), undefined, signal),
  openFileWith: (file: {href: string; taskId: string; literal?: boolean; path: string}, app: string, remember?: 'extension' | 'editor') =>
    call<{ok: true; saved: boolean}>('POST', '/file-open-with', { href: file.href, task_id: file.taskId, literal: file.literal, expected_path: file.path, app, remember }),
  fileEditor: () => call<{editor: FileApp | null}>('GET', '/file-open-editor'),
  setFileEditor: (editor: string) => call<{ok: true}>('PATCH', '/file-open-apps', { editor }),
  unlinkFileApp: (ext: string) => call<{ok: true}>('PATCH', '/file-open-apps', { ext, app: null }),
  /** Addresses (with QR codes) other devices open the desk at; only on the hub's own machine. */
  access: () => call<{ urls: { url: string; qr: string }[] } & AccessView>('GET', '/access'),
  answerAccess: (id: string, allow: boolean) => call<AccessView>('POST', `/access-requests/${id}`, { allow }),
  renameDevice: (id: string, name: string) => call<AccessView>('PATCH', `/devices/${id}`, { name }),
  removeDevice: (id: string) => call<AccessView>('DELETE', `/devices/${id}`),
  rotateAccessToken: () => call<{ ok: true }>('POST', '/access-token'),
  modelCatalogs: (source='',refresh=false,signal?:AbortSignal) => call<import('../../shared/model-catalog.ts').RunnerModelCatalog[]>('GET', `/models${refresh ? '?refresh=1' : ''}`,undefined,signal,source),
  settings: (source='') => call<Settings>('GET', '/settings',undefined,undefined,source),
  /** Each engine's plan limits: used share and reset time per window. `refresh`: skip the hub's one-minute cache. */
  usage: (engine: string, refresh = false) => call<EngineUsage>('GET', `/usage?engine=${engine}${refresh ? '&refresh=1' : ''}`),
  /** Only the engines and keys given change; null clears one. */
  saveSettings: (s: { [E in keyof Settings]?: Partial<Settings[E]> }, signal?: AbortSignal) => call<Settings>('PUT', '/settings', s, signal),
  skills: (source='') => call<Skill[]>('GET', '/skills',undefined,undefined,source),
  createSkillFromContent: (content: string) => call<Skill & {file_revision?: string}>('POST', '/skills', { content }),
  createSkill: (name: string, description: string) => call<Skill>('POST', '/skills', { name, description }),
  deleteSkill: (name: string) => call('DELETE', `/skills/${name}`),
  readSkillFile: (name: string, path: string) =>
    call<{ path: string; content: string; executable: boolean; revision?: string }>('GET', `/skills/${name}/file?path=${encodeURIComponent(path)}`),
  writeSkillFile: (name: string, path: string, content: string, expected_revision?: string | null) =>
    call<Skill & {file_revision?: string}>('PUT', `/skills/${name}/file?path=${encodeURIComponent(path)}`, { content, expected_revision }),
  deleteSkillFile: (name: string, path: string, expected_revision?: string) =>
    call<Skill>('DELETE', `/skills/${name}/file?path=${encodeURIComponent(path)}`, {expected_revision}),
};
