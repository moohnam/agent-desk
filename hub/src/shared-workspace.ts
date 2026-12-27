import { taskCodeView } from './code-view.ts';
import { MAX_PROMPT_TEMPLATES_BODY } from './prompt-templates.ts';
import { SshEnrollment } from './ssh-enrollment.ts';
import { SshAuthority } from './ssh-authority.ts';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { Hub } from './hub.ts';
import type { Store } from './db.ts';
import { HttpError, retryableStatus } from './errors.ts';
import { readBody } from './body.ts';
import { isNoteInput, localAuthorityRoute, workspaceApi, workspaceRoute, type WorkspaceResult } from './workspace-api.ts';
import type { WorkspaceOperation } from '../../shared/workspace.ts';
import { applySkillBundle, ensureSharedSkillTables, listPeerSkills, peerSkillManifest, peerSkillStore, removeAbsentSkills, restoreSkillBundle, syncSkillVersion, type SkillBundle, type SkillReference } from './shared-skill-sync.ts';
import type { HubMessage } from '../../shared/api.ts';
import { DocumentPermissionError, sendWorkspaceFile, workspaceDocumentPath } from './shared-files.ts';
import { isAbsolute } from 'node:path';
import { handleMcp } from './mcp.ts';
import { openLocation } from './open-location.ts';
import { remoteLocation } from '../../shared/remote.ts';
import { handleWorkspaceBroker } from './request-broker.ts';
import { ConnectorBroker, type ConnectorExecutionContext, type ConnectorCompletion } from './connector-broker.ts';
import { handleConnectorMcp } from './connector-mcp.ts';
import type { ConnectorGrant, ConnectorIdentity } from './connector-authority.ts';
import { validatePromptInput, connectorInputScopes } from '../../shared/connector-tags.ts';
import { connectorTagTools } from './connectors.ts';
import { usageQuery, workspaceUsage } from './runner/usage-probe.ts';

/** People this workspace is shared with see a reply once it is whole; until then only that one is being written. */
const wholeReply = <T>(event: T): T => {
  const { kind, payload } = event as { kind?: string; payload?: { streamId?: string; streamComplete?: true } };
  return kind === 'assistant' && payload?.streamId && !payload.streamComplete
    ? { ...event, payload: { ...payload, text: '답변을 작성하고 있습니다.' } } : event;
};
const wholeReplies = (body: unknown) => {
  if (Array.isArray(body)) return body.map(wholeReply);
  const page = body as { events?: unknown[]; moved?: unknown[] } | null;
  return Array.isArray(page?.events) ? { ...page, events: page.events.map(wholeReply) } : body;
};

export const connectorUserInput = (method: string, path: string) => method === 'POST'
  && (/^\/(compose(?:\/new)?|tasks)$/.test(path.split('?')[0]) || /^\/tasks\/[^/]+\/(messages|async-answers|reset|handoff|context-fork)$/.test(path.split('?')[0])
    || /^\/approvals\/[^/]+$/.test(path.split('?')[0]) || /^\/channels\/[^/]+\/messages$/.test(path.split('?')[0]));

export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+canonical(v)).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
}
export function operation(input: unknown): WorkspaceOperation {
  const v = input as WorkspaceOperation;
  if (!v || typeof v.id !== 'string' || !/^[a-zA-Z0-9-]{16,100}$/.test(v.id)
    || typeof v.method !== 'string' || v.method === 'GET' || typeof v.path !== 'string'
    || !workspaceRoute(v.method, v.path) || !v.body || typeof v.body !== 'object' || Array.isArray(v.body)) {
    throw new HttpError(400, '잘못된 공유 작업 명령입니다');
  }
  return { id: v.id, method: v.method, path: v.path, body: v.body };
}
export function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

class ConnectorPermissionError extends HttpError {
  readonly code = 'connector_permission';
  // v1 hubs retry connection-level 403s, so request-scope conflicts use 409.
  constructor(message: string) { super(409, message); }
}

/** One canonical workspace, many separately revocable hub credentials. */
export class SharedWorkspace {
  readonly id: string;
  private readonly enrollment: SshEnrollment;
  readonly ssh: SshAuthority;
  readonly connectorBroker?: ConnectorBroker;
  private db: DatabaseSync;
  private owner?: Hub;
  private localAuthority: boolean;
  private get hub() { if (!this.owner) throw new Error('작업공간 실행 프로세스가 필요합니다'); return this.owner; }
  private streams = new Map<ServerResponse, string>();
  private files = new Map<ServerResponse, string>();
  constructor(hub: Hub | undefined, store?: Store, opts: {localAuthority?:boolean} = {}) {
    this.owner = hub; this.db = (hub?.store ?? store!).database;
    this.localAuthority = opts.localAuthority === true;
    ensureSharedSkillTables(this.db);
    this.db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS workspace_peer (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS workspace_receipt (id TEXT PRIMARY KEY, peer_id TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL);`);
    this.id = (hub?.store ?? store!).workspaceId;
    this.ssh = new SshAuthority(this.db,this.id);
    this.enrollment = new SshEnrollment(this.db,this.ssh);
    this.db.exec(`CREATE TABLE IF NOT EXISTS workspace_runtime_peer (peer_id TEXT PRIMARY KEY)`);
    if (hub) {
      this.connectorBroker = new ConnectorBroker(this.db, this.id, {
        onIdle: sessionId => hub.connectorIdle(sessionId),
        shouldAuthorizePeer: peer => !!this.db.prepare('SELECT 1 FROM workspace_peer WHERE id=? AND revoked=0').get(peer),
      });
      hub.connectorBroker = this.connectorBroker;
    }
  }
  peers() { return this.db.prepare('SELECT id,name,revoked FROM workspace_peer').all(); }
  grant(name: string, runtime = false) {
    if(this.ssh.enabled&&!runtime)throw new HttpError(409,"SSH 공개키로 허브를 등록하세요");
    if (!name?.trim() || name.length > 100) throw new HttpError(400, '허브 이름이 필요합니다');
    const id = randomUUID(), token = randomBytes(32).toString('base64url');
    this.db.prepare('INSERT INTO workspace_peer(id,name,token_hash) VALUES (?,?,?)').run(id,name.trim(),digest(token));
    if(runtime)this.markRuntime(id);
    return { id, token, workspace_id: this.id };
  }
  adoptRuntime(id:string,token:string){
    const p=this.db.prepare("SELECT id FROM workspace_peer WHERE id=? AND name='agent-desk-runtime' AND token_hash=? AND revoked=0").get(id,digest(token));
    if(!p)throw new HttpError(401,'엔진 MCP 인증이 올바르지 않거나 취소되었습니다');
    this.markRuntime(id);
  }
  private markRuntime(id:string){this.db.prepare("INSERT OR IGNORE INTO workspace_runtime_peer VALUES(?)").run(id);}
  isRuntime(id:string){return !!this.db.prepare("SELECT 1 FROM workspace_runtime_peer WHERE peer_id=?").get(id);}
  revoke(id: string) {
    if(this.ssh.peers().some(p=>p.peerId===id&&p.admin))throw new HttpError(409,'관리자 키는 로컬 키 교체 명령으로 복구하세요');
    this.db.prepare('UPDATE workspace_peer SET revoked=1 WHERE id=?').run(id);
    this.ssh.invalidate(id);
    this.owner?.revokeInputPeer(id);
    for (const [res, peer] of this.streams) if (peer === id) res.end();
    for (const [res, peer] of this.files) if (peer === id) res.destroy();
  }
  authenticate(token: string | undefined, runtime = false) {
    if (!token || token.length > 256) throw new HttpError(401, '공유 작업공간 연결 토큰이 필요합니다');
    if(this.ssh.enabled) {
      try { return this.ssh.authenticate(token); } catch(error) {
        if(!runtime)throw error;
      }
    }
    const supplied = Buffer.from(digest(token));
    const peer = (this.db.prepare('SELECT id,token_hash FROM workspace_peer WHERE revoked=0').all() as {id:string;token_hash:string}[])
      .find(p=>timingSafeEqual(supplied,Buffer.from(p.token_hash)));
    if (!peer || (this.ssh.enabled && !this.isRuntime(peer.id))) throw new HttpError(401, '공유 작업공간 연결 권한이 없거나 취소되었습니다');
    return peer.id;
  }
  private author(peer:string) {
    if(!this.ssh.enabled||this.isRuntime(peer))return undefined;
    const {peerId,ownerId,ownerName,fingerprint}=this.ssh.identity(peer);
    return {peerId,ownerId,ownerName,fingerprint};
  }
  private assertPeer(peer:string) {
    if(!this.db.prepare('SELECT 1 FROM workspace_peer WHERE id=? AND revoked=0').get(peer))
      throw new HttpError(401,'공유 작업공간 연결 권한이 없거나 취소되었습니다');
  }
  execute(peer: string, input: unknown): WorkspaceResult {
    const op = operation(input);
    // Mention bindings are derived metadata. Replaying the same user operation must retain its
    // original receipt even when a newer gateway can supply bindings that were absent before.
    const {__desk_request_mentions: ignoredBindings, ...inputBody} = op.body;
    const hash = digest(canonical({...op,body:inputBody}));
    if (!this.localAuthority && localAuthorityRoute(op.method,op.path)) throw new HttpError(400,'공유 작업공간에서 지원하지 않는 요청입니다');
    this.assertPeer(peer);
    const prior = this.db.prepare('SELECT digest,result,peer_id FROM workspace_receipt WHERE id=?').get(op.id) as {digest:string;result:string;peer_id:string}|undefined;
    if (prior) {
      if (prior.peer_id!==peer) throw new HttpError(409,'다른 허브에서 이미 사용한 명령 ID입니다. 새 명령으로 다시 보내세요');
      if (prior.digest !== hash) throw new HttpError(409,'같은 명령 ID의 내용이 바뀌었습니다');
      const result=JSON.parse(prior.result);
      if (!retryableStatus(result.status)) return result;
    }
    const literalNote = isNoteInput(op.method, op.path, op.body, this.hub);
    if (!literalNote) validatePromptInput(op.method, op.path, op.body);
    if(!literalNote && op.body.__desk_skill_bundle!==undefined)
      applySkillBundle(this.db,this.hub.skills,peer,op.id,op.body.__desk_skill_bundle as SkillBundle);
    const snapshot=literalNote ? undefined : op.body.__desk_skill_ref
      ? restoreSkillBundle(this.hub.skills,peer,op.body.__desk_skill_ref as SkillReference)
      : op.body.__desk_skill_bundle as SkillBundle|undefined;
    if(!literalNote && op.body.__desk_skill_ref && !snapshot)
      return {status:409,body:{code:'skill_missing',error:'스킬 버전이 없거나 지문이 다릅니다. 준비 파일을 보내야 합니다'}};
    const grant = literalNote ? undefined : op.body.__desk_connector_grant as ConnectorGrant | null | undefined;
    const scopes=literalNote ? [] : connectorInputScopes(op.method,op.path,op.body);
    let identity=op.body.__desk_connector_identity as ConnectorIdentity|undefined;
    let connectorContext: ConnectorExecutionContext | null = null;
    if (grant != null && !grant.inputScoped) {
      if(scopes.length)throw new HttpError(409,'허브를 업데이트한 뒤 외부 조회 태그와 함께 다시 보내세요. 이전 자동 조회 권한은 사용하지 않습니다');
      if(!identity&&typeof grant.hubId==='string'&&Array.isArray(grant.connections))identity={hubId:grant.hubId,connections:grant.connections};
    } else if (grant != null) {
      if (!connectorUserInput(op.method, op.path) || grant.requestId !== op.id || grant.workspaceId !== this.id
        || typeof grant.hubId !== 'string' || typeof grant.capability !== 'string' || !Array.isArray(grant.connections)
        || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now())
        throw new ConnectorPermissionError('사용자 입력과 외부 연결 허가가 일치하지 않거나 만료되었습니다');
      if(grant.inputScoped!==true || !scopes.length || grant.connections.some(c=>!c || !['slack','jira'].includes(c.service)
        || !Array.isArray(c.tools) || !connectorTagTools(scopes,c.service).length || c.tools.some(tool=>!connectorTagTools(scopes,c.service).includes(tool))))
        throw new ConnectorPermissionError('입력 태그와 외부 조회 권한 범위가 일치하지 않습니다');
      connectorContext = { ...grant, sourcePeerId: peer };
    } else if(scopes.length)throw new HttpError(409,'외부 조회 태그의 권한이 전달되지 않았습니다. 원래 허브의 연결과 업데이트 상태를 확인해 주세요');
    return this.hub.atomic(() => {
      // Authentication may precede a slow request body. Check revocation again in
      // the transaction that accepts the operation, including receipt replays.
      this.assertPeer(peer);
      const held = this.db.prepare('SELECT digest,result,peer_id FROM workspace_receipt WHERE id=?').get(op.id) as {digest:string;result:string;peer_id:string}|undefined;
      if (held) {
        if(held.peer_id!==peer)throw new HttpError(409,'다른 허브에서 이미 사용한 명령 ID입니다. 새 명령으로 다시 보내세요');
        if (held.digest !== hash) throw new HttpError(409, '같은 명령 ID의 내용이 바뀌었습니다');
        const result=JSON.parse(held.result);
        if (!retryableStatus(result.status)) return result;
        this.db.prepare('DELETE FROM workspace_receipt WHERE id=?').run(op.id);
      }
      let result: WorkspaceResult;
      const url = new URL(op.path, 'http://workspace');
      // The registered gateway can durably accept a request before its due time while this authority is offline.
      const stamped = op.body.__desk_schedule_accepted_at;
      const acceptedAt = op.method === 'POST' && /^\/tasks\/[^/]+\/scheduled-replies$/.test(url.pathname)
        && typeof stamped === 'number' && Number.isSafeInteger(stamped) && stamped >= 0 ? stamped : undefined;
      // Legacy gateways cannot prove which project a delayed mention originally named.
      const inputBody = op.body.__desk_request_mentions === undefined ? {...op.body, __desk_request_mentions:[]} : op.body;
      const author=this.author(peer);
      try { result = this.hub.store.origins.with(author,()=>this.hub.atomic(()=>this.hub.withInputPeer(peer, ()=>this.hub.withConnectorIdentity(identity,()=>this.hub.withConnectorContext(connectorContext, ()=>this.hub.withInstructions(literalNote ? undefined : op.body.__desk_instructions, ()=>snapshot
        ? this.hub.withSkillSnapshot(snapshot,
          () => workspaceApi(this.hub,op.method,url,inputBody,acceptedAt))
        : workspaceApi(this.hub,op.method,url,inputBody,acceptedAt))))))); }
      catch (e) {
        if (!(e instanceof HttpError) || retryableStatus(e.status)) throw e;
        result = {status:e.status,body:{error:e.message}};
      }
      if (retryableStatus(result.status)) throw new HttpError(result.status, result.body?.error ?? '다시 시도해 주세요');
      this.db.prepare('INSERT INTO workspace_receipt VALUES (?,?,?,?,?)').run(op.id,peer,hash,JSON.stringify(result),new Date().toISOString());
      this.db.prepare('DELETE FROM shared_skill_prepare WHERE peer_id=? AND op_id=?').run(peer,op.id);
      return result;
    });
  }
  read(path: string, peer?: string) {
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.length > 10000) throw new HttpError(400,'잘못된 조회 경로입니다');
    const url = new URL(path,'http://workspace');
    if (!this.localAuthority && localAuthorityRoute('GET',url.pathname)) throw new HttpError(404,'공유 작업공간에서 지원하지 않는 조회입니다');
    if (this.localAuthority && url.pathname === '/open-target') {
      const href=url.searchParams.get('href');
      if(!href)throw new HttpError(400,'href is required');
      return openLocation(this.hub,url.searchParams.get('task_id')??undefined,href,url.searchParams.get('literal')==='1');
    }
    if (url.pathname === '/state') return {...this.hub.state(),client:{local:false}};
    if (url.pathname === '/skills') return peer&&!this.localAuthority?listPeerSkills(this.db,this.hub.skills,peer):this.hub.skills.list();
    if (peer && !this.localAuthority && url.pathname.startsWith('/skills/')) {
      const file=url.pathname.endsWith('/file');
      const name=decodeURIComponent(url.pathname.slice('/skills/'.length,file? -'/file'.length:undefined));
      const store=peerSkillStore(this.db,this.hub.skills,peer,name);
      return file
        ? store.readFile(name,url.searchParams.get('path')??'')
        : store.get(name);
    }
    if (url.pathname === '/channels' && !this.localAuthority) return [];
    if (url.pathname === '/runners') return this.hub.remotes.list();
    if (url.pathname === '/usage') throw new HttpError(409,'공유 러너의 사용량 조회는 지원하지 않습니다');
    const { body } = workspaceApi(this.hub,'GET',url);
    return this.localAuthority ? body : wholeReplies(body);
  }
  server() {
    const server = createServer(async(req,res)=>{
      try {
        // Only machine-to-machine requests; never cookie/local-IP authorization.
        if (req.headers.origin) throw new HttpError(403,'허브를 통해 연결하세요');
        const url = new URL(req.url ?? '/', 'http://workspace');
        if (url.pathname === '/v1/connector-mcp' && this.connectorBroker)
          return await handleConnectorMcp(this.connectorBroker, req, res);
        if (!this.localAuthority && req.method==='POST' && url.pathname.startsWith('/v1/ssh/enrollment/')) {
          const body = await readBody(req,32768) as any;
          if (!body || typeof body !== 'object') throw new HttpError(400,'연결 요청이 올바르지 않습니다');
          if (url.pathname==='/v1/ssh/enrollment/challenge') return json(res,200,this.enrollment.challenge(body));
          if (url.pathname==='/v1/ssh/enrollment/submit') return json(res,201,await this.enrollment.submit(body));
          if (url.pathname==='/v1/ssh/enrollment/status') return json(res,200,this.enrollment.state(body.id));
          throw new HttpError(404,'지원하지 않는 연결 요청입니다');
        }
        if (!this.localAuthority && req.method==='POST' && url.pathname==='/v1/ssh/challenge') {
          const b=await readBody(req,20000) as any;return json(res,200,this.ssh.challenge(b?.fingerprint,b?.workspaceId));
        }
        if (!this.localAuthority && req.method==='POST' && url.pathname==='/v1/ssh/session') {
          const b=await readBody(req,20000) as any;return json(res,200,await this.ssh.authenticateChallenge(b?.id,b?.signature));
        }
        const token=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
        const peer = this.authenticate(token,true);
        const assertAuthorized=()=>{if(this.authenticate(token,true)!==peer)throw new HttpError(401,'인증된 허브가 변경되었습니다');};
        if(this.ssh.enabled && this.isRuntime(peer) && url.pathname!=='/v1/mcp')throw new HttpError(403,'실행 엔진 전용 인증입니다');
        if (req.method === 'GET' && url.pathname === '/v1/identity') {
          const migrated=this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_import'").get()
            ? this.db.prepare("SELECT runner_id,address,fingerprint FROM remote_import WHERE activated_at IS NOT NULL LIMIT 1").get() as
              {runner_id:string;address:string;fingerprint:string}|undefined
            : undefined;
          const merges=this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_merge'").get()
            ? this.db.prepare('SELECT old_runner_id,target_runner_id,fingerprint FROM remote_merge WHERE activated_at IS NOT NULL').all()
            : [];
          return json(res,200,{version:1,workspace_id:this.id,projects:this.hub.store.listProjects().map(({id,name})=>({id,name})),capabilities:{project_rename:1,skill_snapshots:1,file_preview:1,file_permission:1,file_path:1,instructions:1,connectors:1,connector_tags:1,notes:1,note_cut:1,code_review_messages:1},...(migrated&&{migration:migrated}),merges});
        }
        if (req.headers['x-workspace-id'] !== this.id) return json(res,409,{code:'workspace_mismatch',error:'연결 대상 작업공간이 바뀌었습니다. 연결 설정을 확인하세요'});
        if (req.method==='GET' && url.pathname==='/v1/ssh/requests')
          return json(res,200,this.enrollment.list(peer));
        if (req.method==='POST' && url.pathname.startsWith('/v1/ssh/requests/')) {
          this.ssh.assertAdmin(peer);
          const input = await readBody(req,1024) as { approve?: unknown };
          if (typeof input?.approve !== 'boolean') throw new HttpError(400,'승인 또는 거절을 선택하세요');
          await this.enrollment.decide(peer,url.pathname.slice('/v1/ssh/requests/'.length),input.approve,assertAuthorized);
          return json(res,200,{ok:true});
        }
        if(url.pathname==='/v1/ssh/peers') {
          this.ssh.assertAdmin(peer);
          if(req.method==='GET')return json(res,200,this.ssh.peers());
          if(req.method==='POST')return json(res,201,await this.ssh.register(await readBody(req,20000) as any,peer,undefined,assertAuthorized));
        }
        if(req.method==='DELETE'&&url.pathname.startsWith('/v1/ssh/peers/')) {
          this.ssh.assertAdmin(peer);const target=url.pathname.slice('/v1/ssh/peers/'.length);
          if(this.ssh.identity(target).admin)throw new HttpError(409,'관리자 키는 로컬 복구 절차로 교체하세요');
          this.revoke(target);return json(res,200,{ok:true});
        }
        if(req.method==='POST'&&url.pathname==='/v1/code-view') {
          const body=await readBody(req,20000) as Record<string,unknown>;
          const result=await taskCodeView(this.hub,body,!this.localAuthority,JSON.stringify([peer,typeof body.openingOwner==='string'?body.openingOwner:'local']));
          assertAuthorized();return json(res,200,result);
        }
        if (req.method === 'GET' && url.pathname === '/v1/file-path') {
          const task = url.searchParams.get('task_id'), href = url.searchParams.get('href');
          if (!task || !href || href.length > 4096) throw new HttpError(400, '작업과 문서 경로가 필요합니다');
          if (this.localAuthority && remoteLocation(this.hub.taskCwdOf(task) ?? '')) throw new HttpError(409, '원격 작업공간 연결이 필요합니다');
          const path = await workspaceDocumentPath(this.hub, task, href, url.searchParams.get('approved_path') ?? undefined, !this.localAuthority);
          assertAuthorized();
          return json(res, 200, { path });
        }
        if(req.method==='GET'&&url.pathname.startsWith('/v1/receipts/')) {
          const receipt=this.db.prepare('SELECT result,digest FROM workspace_receipt WHERE id=? AND peer_id=?').get(url.pathname.slice('/v1/receipts/'.length),peer) as {result:string;digest:string}|undefined;
          const result=receipt && JSON.parse(receipt.result);
          return result && !retryableStatus(result.status)?json(res,200,{...result,requestDigest:receipt!.digest}):json(res,404,{code:'receipt_not_found',error:'처리 기록이 없습니다'});
        }
        if (url.pathname.startsWith('/v1/connectors/') && this.connectorBroker) {
          if (req.method === 'GET' && url.pathname === '/v1/connectors/poll') return json(res, 200, this.connectorBroker.poll(peer));
          if (req.method === 'POST') {
            const body = await readBody(req) as { callId?: string; completion?: ConnectorCompletion; callIds?: string[] };
            assertAuthorized();
            if (url.pathname === '/v1/connectors/complete' && typeof body?.callId === 'string' && body.completion)
              return json(res, 200, this.connectorBroker.complete(peer, body.callId, body.completion));
            if (url.pathname === '/v1/connectors/ack' && Array.isArray(body?.callIds)) {
              this.connectorBroker.ack(peer, body.callIds); return json(res, 200, { acknowledged: true });
            }
          }
          throw new HttpError(400, '잘못된 외부 조회 중계 요청입니다');
        }
        if (req.method === 'GET' && url.pathname === '/v1/skills/manifest')
          return json(res,200,{hashes:peerSkillManifest(this.db,this.hub.skills,peer)});
        if (req.method === 'POST' && url.pathname === '/v1/skills/sync') {
          const input=await readBody(req,8*1024*1024) as {bundle?:SkillBundle;names?:string[]};
          assertAuthorized();
          if (input?.bundle) syncSkillVersion(this.db,this.hub.skills,peer,input.bundle);
          else if (input?.names) removeAbsentSkills(this.db,this.hub.skills,peer,input.names);
          else throw new HttpError(400,'동기화할 스킬 내용 또는 명단이 없습니다');
          return json(res,200,{ok:true});
        }
        if (req.method === 'POST' && url.pathname === '/v1/skills/prepare') {
          const input=await readBody(req,8*1024*1024) as {op_id?:string;bundle?:SkillBundle};
          assertAuthorized();
          if(!input?.op_id||!input.bundle)throw new HttpError(400,'스킬 준비 명령 ID와 내용이 필요합니다');
          applySkillBundle(this.db,this.hub.skills,peer,input.op_id,input.bundle);
          return json(res,200,{ok:true});
        }
        if (req.method === 'POST' && url.pathname.startsWith('/v1/broker/')) {
          const action=url.pathname.slice('/v1/broker/'.length);
          if(!/^[a-z-]+$/.test(action))throw new HttpError(404,'지원하지 않는 broker 요청입니다');
          const body=await readBody(req);
          const result=this.hub.store.origins.with(this.author(peer),()=>this.hub.atomic(()=>{assertAuthorized();return handleWorkspaceBroker(this.hub,action,body as Record<string,unknown> ?? {},peer);}));
          return json(res,result.status,result.body);
        }
        if (url.pathname === '/v1/mcp') return await this.hub.store.origins.with(this.author(peer),()=>handleMcp(this.hub,req,res,()=>assertAuthorized(),!this.localAuthority));
        if (this.localAuthority && req.method === 'POST' && url.pathname.startsWith('/v1/runner-exchange/')) {
          const runnerId=decodeURIComponent(url.pathname.slice('/v1/runner-exchange/'.length));
          if (!this.hub.remotes.accepts(runnerId,req.headers['x-runner-token'])) throw new HttpError(401,'이 러너의 연결 토큰이 필요합니다');
          const body=await readBody(req);
          return json(res,200,this.hub.atomic(()=>{assertAuthorized();
            if(!this.hub.remotes.accepts(runnerId,req.headers['x-runner-token']))throw new HttpError(401,'이 러너의 연결 토큰이 필요합니다');
            return this.hub.remotes.exchange(runnerId,body as import('../../shared/remote.ts').RemoteExchange); }));
        }
        if (this.localAuthority && req.method === 'POST' && url.pathname.startsWith('/v1/channel-ingest/')) {
          const channelId=decodeURIComponent(url.pathname.slice('/v1/channel-ingest/'.length));
          if (!this.hub.channels.acceptsToken(channelId,req.headers['x-channel-token'] as string|undefined)) throw new HttpError(401,'이 채널의 입력 토큰이 필요합니다');
          const body=await readBody(req) as Record<string,unknown>;
          assertAuthorized();
          if(!this.hub.channels.acceptsToken(channelId,req.headers['x-channel-token'] as string|undefined))throw new HttpError(401,'이 채널의 연결 토큰이 필요합니다');
          return json(res,200,this.hub.channels.ingest(channelId,body?.entries===undefined?body:body.entries));
        }
        if (this.localAuthority && req.method === 'POST' && url.pathname.startsWith('/v1/channel-refresh/')) {
          const channelId=decodeURIComponent(url.pathname.slice('/v1/channel-refresh/'.length));
          return json(res,200,await this.hub.channels.refresh(channelId));
        }
        if (req.method === 'GET' && url.pathname === '/v1/file') {
          const approvedPath=url.searchParams.get('approved_path')??undefined;
          if(approvedPath!==undefined&&(!isAbsolute(approvedPath)||approvedPath.length>4096||/[\x00-\x1f]/.test(approvedPath)))throw new HttpError(400,'확인한 문서의 절대 경로가 필요합니다');
          this.files.set(res,peer);
          const ping=setInterval(()=>{
            try {this.authenticate(req.headers.authorization?.slice(7));}
            catch {res.destroy();}
          },5000);
          ping.unref();
          res.on('close',()=>{clearInterval(ping);this.files.delete(res);});
          return await sendWorkspaceFile(this.hub, url.searchParams.get('task_id') ?? '', url.searchParams.get('href') ?? '', res, url.searchParams.get('base') ?? undefined, approvedPath, !this.localAuthority);
        }
        if (req.method === 'GET' && url.pathname === '/v1/read') {
          const path = url.searchParams.get('path')!;
          if (path?.startsWith('/runner-usage') && /^\/runner-usage(?:\?|$)/.test(path)) {
            const result = await workspaceUsage(this.hub.remotes, this.localAuthority, usageQuery(new URL(path,'http://workspace').searchParams));
            assertAuthorized();
            return json(res,200,result);
          }
          return json(res,200,await this.read(path,peer));
        }
        if (req.method === 'POST' && url.pathname === '/v1/operation') {
          const body=await readBody(req,MAX_PROMPT_TEMPLATES_BODY,body => {
            const op = body as Partial<WorkspaceOperation> | null;
            return op?.method === 'PUT' && op.path === '/prompt-templates' ? MAX_PROMPT_TEMPLATES_BODY : 8 * 1024 * 1024;
          });
          assertAuthorized();
          const result = this.execute(peer,body);
          return json(res,result.status,result.body);
        }
        if (req.method === 'GET' && url.pathname === '/v1/stream') {
          res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});res.write(': connected\n\n');
          const write = (m:HubMessage)=>{
            if (!this.localAuthority && (m.type === 'event' || m.type === 'event_updated')) {
              const event = wholeReply(m.event);
              // The first one says a reply is being written; the next is the whole of it.
              if (event !== m.event && m.type === 'event_updated') return;
              m = {...m, event};
            }
            try {this.authenticate(req.headers.authorization?.slice(7));}catch{res.end();return;} if (res.writableLength > 1024*1024) res.destroy(); else res.write(`data: ${JSON.stringify(m)}\n\n`); };
          const ping = setInterval(()=>{
            try { this.authenticate(req.headers.authorization?.slice(7)); res.write(': ping\n\n'); }
            catch { res.end(); }
          },5000);
          this.streams.set(res,peer);this.hub.bus.on('message',write);
          res.on('close',()=>{clearInterval(ping);this.streams.delete(res);this.hub.bus.off('message',write);});
          return;
        }
        throw new HttpError(404,'지원하지 않는 공유 API입니다');
      } catch(e) { if (res.headersSent) { console.error(e); res.destroy(); } else json(res,e instanceof HttpError?e.status:500,{error:e instanceof HttpError?e.message:'공유 작업공간 처리에 실패했습니다',...(e instanceof DocumentPermissionError?{code:e.code,path:e.path}:e instanceof ConnectorPermissionError?{code:e.code}:{})}); }
    });
    server.on('listening', () => {
      const address = server.address();
      if (this.owner && address && typeof address !== 'string') this.owner.connectorMcpUrl = `http://127.0.0.1:${address.port}/v1/connector-mcp`;
    });
    const revokeTimer=setInterval(()=>{try {if(this.owner)for(const p of this.ssh.peers())if(p.revoked)this.owner.revokeInputPeer(p.peerId);}catch {console.error('취소된 허브의 실행 중단을 재시도합니다');}},1000);revokeTimer.unref();
    server.on('close',()=>{clearInterval(revokeTimer);for(const res of this.streams.keys())res.end();for(const res of this.files.keys())res.destroy();});
    return server;
  }
}
