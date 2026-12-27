import { isMessageEvent } from '../../shared/message-links.ts';
import { subagentPreviews } from '../../shared/api.ts';
import { SUBAGENT_PAGE_SIZE } from './subagents.ts';
import { readPromptTemplates, savePromptTemplates } from './prompt-templates.ts';
// Shared by the local HTTP API and the runner-owned workspace. Synchronous so the
// result receipt and all engine commands can commit in one SQLite transaction.
import type { Hub } from './hub.ts';
import { HttpError } from './errors.ts';
import { feedEvent } from './db.ts';
import { parseFeedParams, type FeedFilter, type MessageReceipt, type NoteContext } from '../../shared/api.ts';
import { parseCompose, parseNoteCompose } from '../../shared/compose.ts';
export interface WorkspaceResult { status: number; body: any }
const reply = (status: number, body: unknown): WorkspaceResult => ({ status, body });
/** Question answers from a request body: string values keyed by question text, else none. */
function answersOf(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out = Object.fromEntries(Object.entries(v).filter(([, a]) => typeof a === 'string'));
  return Object.keys(out).length ? out : undefined;
}

/** A positive integer query parameter at most `max`, else `fallback` when absent; anything else is a 400. */
function intParam(url: URL, name: string, fallback: number | undefined, max = Number.MAX_SAFE_INTEGER): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new HttpError(400, `${name}는 1 이상 ${max} 이하의 정수여야 합니다`);
  return n;
}

/** A feed column's filter from `/feed` parameters: comma lists of tasks, projects, statuses, kinds; `q` a search. */
function feedFilter(url: URL): FeedFilter {
  return parseFeedParams((name) => url.searchParams.get(name));
}

function noteContext(raw: unknown): { note_context?: NoteContext } {
  if (raw === undefined) return {};
  if (!Array.isArray(raw) || raw.length > 20 || raw.some(note => !note || typeof note.title !== 'string' || !note.title.trim()
      || typeof note.text !== 'string' || !note.text.trim()))
    throw new HttpError(400, '메모 자료는 제목과 본문을 갖춘 게시글 최대 20개까지 첨부할 수 있습니다');
  const notes: NoteContext = raw.map(({ title, text }) => ({ title, text }));
  if (Buffer.byteLength(JSON.stringify(notes)) > 256 * 1024)
    throw new HttpError(400, '첨부한 메모 자료가 너무 큽니다 (최대 256 KiB)');
  return notes.length ? { note_context: notes } : {};
}

function noteEventId(input: string): number {
  const id = Number(input);
  if (!/^\d+$/.test(input) || !Number.isSafeInteger(id) || id < 1) throw new HttpError(400, '메모 게시글 ID가 잘못되었습니다');
  return id;
}

export const NOTE_CUT_ROUTE = 'POST /tasks/:id/notes/:id/cut';

// workspace: shared peers too; authority: personal workspace only;
// machine: personal workspace and a local HTTP client. Every route declares its scope.
const scopes = {
  'GET /tasks/:id/permission-rules': 'workspace',
  'GET /tasks/:id/mcp-consents': 'workspace',
  'POST /tasks/:id/mcp-consents': 'workspace',
  'PUT /tasks/:id/permission-rules': 'workspace',
  'GET /prompt-templates': 'workspace',
  'PUT /prompt-templates': 'workspace',
  'GET /settings': 'workspace',
  'GET /models': 'workspace',
  'POST /path-completions': 'workspace',
  'GET /path-completions/:id': 'workspace',
  'POST /account-profiles': 'workspace',
  'GET /account-profiles/:id': 'workspace',
  'POST /tasks/:id/account-profiles': 'workspace',
  'PUT /settings': 'workspace',
  'POST /projects': 'workspace',
  'PATCH /projects/:id': 'workspace',
  'POST /tasks': 'workspace',
  'POST /compose': 'workspace',
  'GET /feed': 'workspace',
  'GET /feed/:id': 'workspace',
  'GET /tasks/:id/events': 'workspace',
  'GET /tasks/:id/subagents': 'workspace',
  'GET /tasks/:id/subagents/history': 'workspace',
  'GET /tasks/:id/subagents/:id/events': 'workspace',
  'PATCH /tasks/:id': 'workspace',
  'POST /tasks/:id/move': 'workspace',
  'POST /tasks/:id/messages': 'workspace',
  'POST /tasks/:id/async-answers': 'workspace',
  'POST /tasks/:id/scheduled-replies': 'workspace',
  'PATCH /tasks/:id/notes/:id': 'workspace',
  'DELETE /tasks/:id/notes/:id': 'workspace',
  [NOTE_CUT_ROUTE]: 'workspace',
  'DELETE /tasks/:id/queue/:id': 'workspace',
  'POST /tasks/:id/queue/:id/send': 'workspace',
  'PUT /tasks/:id/queue/:id': 'workspace',
  'POST /tasks/:id/handoff': 'workspace',
  'POST /tasks/:id/reset': 'workspace',
  'POST /tasks/:id/context-fork': 'workspace',
  'DELETE /tasks/:id': 'workspace',
  'DELETE /projects/:id': 'workspace',
  'POST /tasks/:id/interrupt': 'workspace',
  'POST /tasks/:id/close': 'workspace',
  'POST /approvals/:id': 'workspace',
  'GET /tasks/:id/request-grants': 'workspace',
  'POST /tasks/:id/request-grants': 'workspace',
  'PATCH /tasks/:id/request-grants/:id': 'workspace',
  'DELETE /tasks/:id/request-grants/:id': 'workspace',
  'GET /approvals/:id/mcp-consent': 'workspace',
  'POST /approvals/:id/mcp-consent': 'workspace',
  'POST /questions/:id': 'workspace',
  'GET /runners': 'workspace',
  'POST /runners': 'machine',
  'POST /runners/:id/token': 'machine',
  'GET /channels': 'workspace',
  'POST /channels': 'authority',
  'PATCH /channels/:id': 'authority',
  'DELETE /channels/:id': 'authority',
  'POST /channels/:id/token': 'authority',
  'GET /channels/:id/entries': 'authority',
  'POST /channels/:id/read': 'authority',
  'POST /channels/:id/messages': 'authority',
  'GET /skills': 'workspace',
  'POST /skills': 'authority',
  'GET /skills/:id': 'authority',
  'DELETE /skills/:id': 'authority',
  'GET /skills/:id/file': 'authority',
  'PUT /skills/:id/file': 'authority',
  'DELETE /skills/:id/file': 'authority',
} as const satisfies Record<string,'machine'|'authority'|'workspace'>;
const routes = (Object.keys(scopes) as (keyof typeof scopes)[]).map(route=>{
  const [method,path]=route.split(' ');
  return {route,method,pattern:new RegExp('^'+path.replaceAll(':id','[^/]+')+'$')} as const;
});
export function workspaceRoute(method:string,pathname:string):keyof typeof scopes|undefined {
  if (!pathname.startsWith('/') || pathname.startsWith('//')) return undefined;
  const url=new URL(pathname,'http://workspace');
  if(url.origin!=='http://workspace')return undefined;
  // Same scope, checks and note handling as /compose; only the choice of an existing task differs.
  const path=url.pathname==='/compose/new'?'/compose':url.pathname;
  return routes.find(r=>r.method===method && r.pattern.test(path))?.route;
}
export function localAuthorityRoute(method:string,pathname:string) {
  const route=workspaceRoute(method,pathname);
  return !!route && scopes[route]!=='workspace';
}
export function machineRoute(route:keyof typeof scopes) {
  return scopes[route]==='machine';
}
/** Note writes do not participate in connector, skill snapshot or instruction selection. */
export function isNoteInput(method: string, path: string, body: Record<string, unknown>, hub?: Hub): boolean {
  const route = workspaceRoute(method, path);
  if (route === 'PATCH /tasks/:id/notes/:id' || route === 'DELETE /tasks/:id/notes/:id' || route === NOTE_CUT_ROUTE) return true;
  if (typeof body.text !== 'string') return false;
  if (route === 'POST /compose') return body.note_only === true || !!parseNoteCompose(body.text) || !!hub?.noteReplyTarget(body.text);
  return route === 'POST /tasks/:id/messages' && (body.note_only === true || hub?.store.getTask(path.split('/')[2])?.kind === 'note');
}
function inputContext(body: Record<string, any>) {
  const bindings = body.__desk_request_mentions;
  if (bindings !== undefined && (!Array.isArray(bindings) || bindings.length > 100 || bindings.some(b => !b
      || typeof b.name !== 'string' || typeof b.workspace_id !== 'string' || typeof b.project_id !== 'string')))
    throw new HttpError(400, '사용자 멘션의 대상 정보가 잘못되었습니다');
  return { ...noteContext(body.note_context), ...(bindings !== undefined ? {request_mentions: bindings} : {}) };
}

/** Existing-session controls must work even if the defaults file or a new runner feature is unavailable. */
export function needsDefaultInstructions(method: string, path: string, body: Record<string, unknown>): boolean {
  const route = workspaceRoute(method, path);
  if (route === 'POST /tasks' || route === 'POST /channels/:id/messages') return true;
  if (route !== 'POST /compose' && route !== 'POST /tasks/:id/messages') return false;
  if (typeof body.text !== 'string' || isNoteInput(method, path, body)) return false;
  const composed = parseCompose(body.text, [], route === 'POST /compose');
  if (composed.delivery === 'new' || composed.delivery === 'fork') return true;
  // A project-only mention or channel can create its first conversation; the remote store decides.
  return route === 'POST /compose' && !composed.mention?.no;
}
export function workspaceApi(hub: Hub, method: string, url: URL, body: Record<string, any> = {}, scheduleAcceptedAt?: number, approvalActor?:string): WorkspaceResult {
  const parts = ['api', ...url.pathname.split('/').filter(Boolean)];
  const id = parts[2];
  const route = workspaceRoute(method, url.pathname);
  const required = route === 'POST /compose' || route === 'POST /tasks/:id/messages' || route === 'POST /tasks/:id/async-answers' || route === 'POST /tasks/:id/scheduled-replies' || route === 'POST /tasks/:id/reset' || route === 'POST /tasks/:id/context-fork' || route === 'PATCH /tasks/:id/notes/:id' ? ['text']
    : route === 'PATCH /projects/:id' ? ['name'] : route === 'POST /projects' ? ['name','root_path'] : route === 'POST /tasks' ? ['project_id','prompt']
    : route === 'POST /questions/:id' ? ['answer'] : [];
  if (required.some(key=>typeof body[key] !== 'string')) throw new HttpError(400,'필수 입력은 문자열이어야 합니다');
  if (body.title !== undefined && typeof body.title !== 'string') throw new HttpError(400,'제목은 문자열이어야 합니다');
  if (route === 'POST /approvals/:id' && (typeof body.allow !== 'boolean' || (body.message !== undefined && typeof body.message !== 'string'))) throw new HttpError(400,'승인 응답 형식이 잘못되었습니다');
  if (body.permission_mode !== undefined && !['auto','default'].includes(body.permission_mode)) throw new HttpError(400,'승인 모드가 잘못되었습니다');
  switch (route) {
        case 'GET /tasks/:id/mcp-consents':return reply(200,hub.mcpConnections(id));
        case 'POST /tasks/:id/mcp-consents':return reply(200,hub.revokeMcpConnection(id,body.key,body.generation));
        case 'GET /tasks/:id/permission-rules':return reply(200,hub.permissionRules(id));
        case 'PUT /tasks/:id/permission-rules':{if(body.approvalId!==undefined&&typeof body.approvalId!=='string')throw new HttpError(400,'승인 ID가 잘못되었습니다');return reply(200,hub.savePermissionRules(id,body.rules,body.approvalId,body.mcpReview));}
        case 'GET /path-completions/:id':return reply(200,hub.remotes.pathResult(id));
        case 'POST /path-completions':{
          if(typeof body.directory!=='string'||typeof body.prefix!=='string'||typeof body.directoriesOnly!=='boolean'||(body.runnerId!==undefined&&typeof body.runnerId!=='string'))throw new HttpError(400,'경로 조회 형식이 잘못되었습니다');
          return reply(202,hub.remotes.pathOperation(body.directory,body.prefix,body.directoriesOnly,body.runnerId??hub.connectorRuntimeId));
        }
        case 'GET /account-profiles/:id':return reply(200,hub.remotes.profileResult(id));
        case 'POST /account-profiles':{
          if(typeof body.runner!=='string'||body.request?.action==='select'||body.request?.session!==undefined)throw new HttpError(400,'러너 계정 관리 요청이 잘못되었습니다');
          const runner=body.runner==='local'?(hub.connectorRuntimeId??'local'):body.runner;
          return reply(202,hub.remotes.profileOperation(runner,body.request,hub.servingPeer));
        }
        case 'POST /tasks/:id/account-profiles':{
          const session=hub.store.latestSession(id);
          if(!session||session.source!=='app')throw new HttpError(409,'AD에서 실행한 세션을 선택하세요');
          if(session.engine!=='claude')throw new HttpError(409,'계정 프로필 기능은 추후 지원 예정입니다');
          if(!['list','select'].includes(body.action))throw new HttpError(400,'계정 선택 요청이 잘못되었습니다');
          return reply(202,hub.remotes.profileOperation(session.runner_id,{action:body.action,id:body.id,session:session.id},hub.servingPeer));
        }
        case 'GET /models':
          return reply(200, hub.refreshModelCatalogs(url.searchParams.get('refresh') === '1'));
        case 'GET /prompt-templates': return reply(200,readPromptTemplates(hub.store));
        case 'PUT /prompt-templates': return reply(200,savePromptTemplates(hub.store,body));
        case 'GET /settings':
          return reply(200, hub.settings());
        case 'PUT /settings':
          return reply(200, hub.setSettings(body));
        case 'POST /projects': {
          const b = body;
          return reply(201, hub.createProject(b.name, b.root_path));
        }
        case 'PATCH /projects/:id':
          return reply(200, hub.renameProject(id, body.name));
        case 'POST /tasks': {
          const b = body;
          return reply(201, hub.createTask(b.project_id, b.title, b.prompt, b.permission_mode, undefined, false, inputContext(b)));
        }
        case 'POST /compose': {
          const b = body;
          return reply(201, hub.compose(b.text, inputContext(b), b.note_only === true, url.pathname === '/compose/new'));
        }
        case 'GET /feed': {
          // A column's events (feedFilter); tool payloads come cut (feedEvent).
          const ts = url.searchParams.get('before_ts');
          if (ts !== null && (ts.length > 40 || !Number.isFinite(Date.parse(ts)))) throw new HttpError(400,'before_ts 형식이 잘못되었습니다');
          const cursorId = url.searchParams.get('cursor_id');
          if (cursorId !== null && (!Number.isSafeInteger(Number(cursorId)) || Number(cursorId) < 0)) throw new HttpError(400,'cursor_id 형식이 잘못되었습니다');
          return reply(200, hub.store.listFeed(intParam(url, 'limit', 1000, 5000)!, intParam(url, 'before', undefined), feedFilter(url),
            ts ? {ts,id:cursorId === null ? Number.MAX_SAFE_INTEGER : Number(cursorId),
              editedOrder: url.searchParams.get('edited_order') === '1'} : undefined).map(feedEvent));
        }
        case 'GET /feed/:id': {
          // `/feed/count`: how many posts the column has in all, for its "loaded / total".
          if (id !== 'count') throw new HttpError(404, `no route for ${route}`);
          return reply(200, hub.store.countFeed(feedFilter(url)));
        }
        case 'GET /tasks/:id/events': {
          // `since`: a thread opened at an older post loads from that post on. `before`: the page of
          // history before a client's oldest event; `more`: still older events exist. `ids`: just
          // those events, whole (live events come cut, like the feed's).
          if (url.searchParams.has('around')) {
            const targetId = Number(url.searchParams.get('around'));
            // Thrown, not returned: the shared and split-local readers keep only a returned body, never its status.
            if (!Number.isSafeInteger(targetId) || targetId < 1) throw new HttpError(400, '잘못된 메시지 식별자입니다');
            const task = hub.store.getTask(id);
            const target = hub.store.eventsByIds(id, [targetId])[0];
            if (!task || task.kind === 'note' || !target || !isMessageEvent(target))
              throw new HttpError(404, '메시지가 없거나 링크로 열 수 없는 카드입니다');
            const older = hub.store.listEvents(id, 100, undefined, targetId);
            const newer = hub.store.eventsAfter(id, targetId, 101);
            return reply(200, { events: [...older, target, ...newer.slice(0, 100)],
              more: hub.store.hasEventsBefore(id, older[0]?.id ?? targetId), newer: newer.length > 100 });
          }
          const ids = url.searchParams.get('ids');
          if (ids) {
            const list = ids.split(',').map(Number).filter(Number.isInteger).slice(0, 500);
            return reply(200, { events: hub.store.eventsByIds(id, list), more: false });
          }
          const after = intParam(url, 'after', undefined);
          if (after !== undefined) {
            const events = hub.store.eventsAfter(id, after, 501);
            return reply(200, { events: events.slice(0, 500), more: events.length > 500, incremental: true });
          }
          const before = intParam(url, 'before', undefined);
          const events = hub.store.listEvents(id, 500, intParam(url, 'since', undefined), before);
          const more = events.length > 0 && hub.store.hasEventsBefore(id, events[0].id);
          const moved = more && before === undefined && hub.store.getTask(id)?.kind === 'note'
            ? hub.store.movedNotes(id, events[0].id, events.reduce((oldest, e) => {
              const ts = e.edited_at ?? e.ts;
              return ts < oldest ? ts : oldest;
            }, events[0].edited_at ?? events[0].ts))
            : [];
          return reply(200, { events, more, ...(moved.length ? { moved } : {}) });
        }
        case 'GET /tasks/:id/subagents': {
          if (url.searchParams.has('bodies')) {
            let keys: unknown;
            try { keys = JSON.parse(url.searchParams.get('bodies')!); } catch { /* invalid below */ }
            if (!Array.isArray(keys) || keys.length > 16 || !keys.every(k => Array.isArray(k) && k.length === 2
              && k.every(v => typeof v === 'string' && v.length > 0)))
              throw new HttpError(400, '요청할 서브 에이전트 목록이 잘못되었습니다');
            return reply(200, hub.subagents.bodies(id, keys as [string, string][]));
          }
          const rows = hub.subagents.list(id);
          return reply(200, url.searchParams.get('view') === 'preview' ? subagentPreviews(rows) : rows);
        }
        case 'GET /tasks/:id/subagents/history':
          return reply(200, hub.subagents.history(id, SUBAGENT_PAGE_SIZE, intParam(url, 'before', undefined)));
        case 'GET /tasks/:id/subagents/:id/events': {
          // A subagent's steps, newest page first like a thread's; `session` names its session.
          const session = url.searchParams.get('session');
          if (!session) throw new HttpError(400, 'session이 필요합니다');
          let subagent: string;
          try { subagent = decodeURIComponent(parts[4]); } catch { throw new HttpError(400, '서브 에이전트 ID가 잘못되었습니다'); }
          return reply(200, hub.subagents.events(id, session, subagent, SUBAGENT_PAGE_SIZE, intParam(url, 'before', undefined)));
        }
        case 'PATCH /tasks/:id':
          return reply(200, hub.renameTask(id, body.title));
        case 'POST /tasks/:id/move':
          return reply(200, hub.moveTask(id, body.project_id));
        case 'POST /tasks/:id/messages': {
          const b = body;
          const receipt: MessageReceipt = {};
          const task_id = hub.sendMessage(id, b.text, false, receipt, inputContext(b), {
            noteOnly: b.note_only === true, codeReview: b.code_review === true,
          });
          return reply(202, { ok: true, task_id, ...receipt });
        }
        case 'POST /tasks/:id/async-answers':
          return reply(202, hub.answerAsyncQuestion(id, body.event_id, body.text));
        case 'POST /tasks/:id/scheduled-replies':
          return reply(202, hub.scheduleReply(id, body.text, body.scheduled_at, scheduleAcceptedAt, body.session_id, inputContext(body).request_mentions));
        case 'PATCH /tasks/:id/notes/:id':
          return reply(200, hub.updateNote(id, noteEventId(parts[4]), body.text));
        case NOTE_CUT_ROUTE:
          if (!Number.isSafeInteger(body.revision) || body.revision < 0)
            throw new HttpError(400, '복사한 메모 글의 버전이 필요합니다');
          hub.deleteNote(id, noteEventId(parts[4]), body.revision);
          return reply(200, { ok: true });
        case 'DELETE /tasks/:id/notes/:id':
          hub.deleteNote(id, noteEventId(parts[4]));
          return reply(200, { ok: true });
        case 'DELETE /tasks/:id/queue/:id':
          hub.cancelQueued(id, parts[4]);
          return reply(200, { ok: true });
        case 'POST /tasks/:id/queue/:id/send':
          hub.sendQueuedNow(id, parts[4]);
          return reply(202, { ok: true });
        case 'PUT /tasks/:id/queue/:id': {
          const b = body;
          if (typeof b.paused==='boolean') hub.pauseSeries(id,parts[4],b.paused);
          else hub.moveQueued(id, parts[4], Number(b.index));
          return reply(200, { ok: true });
        }
        case 'POST /tasks/:id/handoff': {
          const b = body;
          return reply(202, hub.requestHandoff(id, {
            picked: Array.isArray(b.picked) ? b.picked.map(Number) : [],
            feedback: typeof b.feedback === 'string' ? b.feedback : undefined,
            current: typeof b.current === 'string' ? b.current : undefined,
          }));
        }
        case 'POST /tasks/:id/context-fork':
          return reply(202, hub.forkContext(id, body.text));
        case 'POST /tasks/:id/reset': {
          const b = body;
          return reply(202, hub.resetContext(id, typeof b.text === 'string' ? b.text : ''));
        }
        case 'DELETE /tasks/:id':
          hub.deleteTask(id);
          return reply(200, { ok: true });
        case 'DELETE /projects/:id':
          hub.deleteProject(id);
          return reply(200, { ok: true });
        case 'POST /tasks/:id/interrupt':
          hub.interrupt(id);
          return reply(202, { ok: true });
        case 'POST /tasks/:id/close':
          hub.closeSession(id);
          return reply(202, { ok: true });
        case 'GET /tasks/:id/request-grants':return reply(200,{grants:hub.requests.listGrants(id)});
        case 'POST /tasks/:id/request-grants':
          hub.requests.createGrant(id,body.task_id,body.expires,approvalActor);
          return reply(200,{ok:true});
        case 'PATCH /tasks/:id/request-grants/:id':
          hub.requests.extendGrant(id,parts[4],body.expected,body.expires,approvalActor);
          return reply(200,{ok:true});
        case 'DELETE /tasks/:id/request-grants/:id':hub.requests.revokeGrant(id,parts[4]);return reply(200,{ok:true});
        case 'GET /approvals/:id/mcp-consent':return reply(200,hub.mcpConnectionReview(id));
        case 'POST /approvals/:id/mcp-consent':{hub.approveMcpConnection(id,{registration:body.registration,rulesRevision:body.rulesRevision});return reply(200,{ok:true});}
        case 'POST /approvals/:id': {
          const b = body;
          const grant = b.requestGrantMinutes===undefined && b.requestGrantExpiresAt===undefined ? undefined
            : {minutes:b.requestGrantMinutes,expiresAt:b.requestGrantExpiresAt,actor:approvalActor};
          hub.resolveApproval(id, b.allow === true, b.message, answersOf(b.answers), false, grant);
          return reply(200, { ok: true });
        }
        case 'POST /questions/:id': {
          const b = body;
          hub.external.answerQuestion(id, b.answer);
          return reply(200, { ok: true });
        }
        case 'GET /runners': return reply(200, hub.remotes.list());
        case 'POST /runners': return reply(201, hub.remotes.register(body.address));
        case 'POST /runners/:id/token': return reply(200, hub.remotes.rotate(id));
        case 'GET /channels': return reply(200, hub.channels.list());
        case 'POST /channels': return reply(201, hub.channels.create(body as any));
        case 'PATCH /channels/:id': return reply(200, hub.channels.update(id, body));
        case 'DELETE /channels/:id': hub.channels.remove(id); return reply(200, {ok:true});
        case 'POST /channels/:id/token': return reply(200, hub.channels.rotateToken(id));
        case 'GET /channels/:id/entries': return reply(200, hub.channels.entries(id,
          intParam(url,'limit',60,200), intParam(url,'before',undefined), url.searchParams.get('q') ?? ''));
        case 'POST /channels/:id/read': return reply(200, hub.channels.read(id,body.through_id));
        case 'POST /channels/:id/messages': return reply(200, hub.sendChannelMessage(id,body as any,inputContext(body).request_mentions));
        case 'GET /skills': return reply(200, hub.skills.list());
        case 'POST /skills': return reply(201, body.content !== undefined ? hub.skills.createFromContent(body.content) : hub.skills.create(String(body.name ?? ''),body.description ?? ''));
        case 'GET /skills/:id': return reply(200, hub.skills.get(id));
        case 'DELETE /skills/:id': hub.skills.remove(id); return reply(200, {ok:true});
        case 'GET /skills/:id/file': return reply(200, hub.skills.readFile(id,url.searchParams.get('path') ?? '', true));
        case 'PUT /skills/:id/file': return reply(200, hub.skills.writeFile(id,url.searchParams.get('path') ?? '',body.content,body.executable,body.expected_revision));
        case 'DELETE /skills/:id/file': return reply(200, hub.skills.deleteFile(id,url.searchParams.get('path') ?? '',body.expected_revision));

    default: throw new HttpError(404, '공유 작업공간에서 지원하지 않는 요청입니다');
  }
}
