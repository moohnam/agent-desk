import { machineRoute } from './workspace-api.ts';
import { libraryApi } from './library-api.ts';
import { httpPermissions } from './http-policy.ts';
import {createLibrary} from './library.ts';
import {CollaborationLinks} from './collaboration/links.ts';
import {RunnerModels} from './collaboration/execution.ts';
import { listGithubPrs, githubAccounts, switchGithubAccount, githubLoginState, startGithubLogin, githubPrDiff, githubPrRender } from './github-cli.ts';
import { messageReceipt } from './message-receipt.ts';
import { taskCodeView } from './code-view.ts';
import { MAX_PROMPT_TEMPLATES_BODY } from './prompt-templates.ts';
import { agentPublicKeys } from './ssh-signature.ts';
import { multiplexStream } from './stream-mux.ts';
import { InstructionStore } from './instruction-store.ts';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { dirname, extname, isAbsolute, join, normalize } from 'node:path';
import { Connectors, type ConnectorService } from './connectors.ts';
import { ConnectorAuthority, executeConnectorJob } from './connector-authority.ts';
import { connectorInputScopes } from '../../shared/connector-tags.ts';
import { SharedWorkspace, connectorUserInput } from './shared-workspace.ts';
import { handleConnectorMcp } from './connector-mcp.ts';
import { DocumentPreviews, requestSignal, type PreviewReader } from './document-previews.ts';
import { DiagramBrowser } from './diagram-browser.ts';
import { loadMarkdownImage } from './markdown-images.ts';
import { DiagramCache } from './diagram-cache.ts';
import { DocumentPermissionError, SHARED_FILE_LIMIT, sendStream, workspaceFile, workspaceDocumentPath } from './shared-files.ts';
import { deviceName, ipOf, type Access } from './access.ts';
import { readBody, sameOrigin } from './body.ts';
import type { HubMessage } from '../../shared/api.ts';
import { config } from './config.ts';
import { HttpError } from './errors.ts';
import type { Hub } from './hub.ts';
import { handleMcp, readMcpBody } from './mcp.ts';
import { linkTarget, localOrigin, openTarget, type LinkTarget } from './open.ts';
import { FileApps, type queryMacApps } from './file-apps.ts';
import { openLocation, type FileLocation, type OpenLocation } from './open-location.ts';
import { readImageUpload, saveUpload, saveImageUpload } from './uploads.ts';
import { readEngineUsage, readUsage } from './usage.ts';
import { remoteLocation, sshAddressKey, type RemoteRunnerView } from '../../shared/remote.ts';
import { isNoteInput, workspaceApi, workspaceRoute } from './workspace-api.ts';
import { WorkspaceLinks } from './workspace-links.ts';
import type { SharedWorkspaceView } from '../../shared/workspace.ts';
import { handleBrokerMcp } from './request-broker.ts';
import { ENGINES, parseCompose, parseNoteCompose, type EngineName } from '../../shared/compose.ts';
import { UpdateService } from './update-service.ts';
import { usageQuery, workspaceUsage } from './runner/usage-probe.ts';

const WEB_DIST = config.webDist;
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};

/** Serves the built web UI, falling back to index.html for client-side routes. */
async function serveStatic(pathname: string, res: ServerResponse) {
  const file = normalize(join(WEB_DIST, pathname));
  const target = file.startsWith(WEB_DIST) && extname(file) ? file : join(WEB_DIST, 'index.html');
  try {
    const body = await readFile(target);
    res.writeHead(200, { 'content-type': MIME[extname(target)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    send(res, 404, { error: 'web UI not built: run `npm --workspace web run build`, or use the Vite dev server' });
  }
}

async function readJson(req: IncomingMessage, limit?:number): Promise<Record<string, any>> {
  const b = await readBody(req,limit);
  if (b === undefined) return {};
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'JSON 객체가 필요합니다');
  return b as Record<string, any>;
}

/** The page's own path for a redirect: one leading slash, so `//host` can't send it to another site. */
const here = (url: URL) => `/${url.pathname.replace(/^\/+/, '')}${url.search}`;

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

/**
 * What a device without a token sees: it can ask this Mac to let it in, then waits for the answer.
 * The code shows on both screens, so the Mac's user knows which request is this one.
 */
const REQUEST_PAGE = (name: string) => `<!doctype html><html lang="ko"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Agent Desk</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:30em;margin:18vh auto;padding:0 20px}
h1{font-size:20px}input,button{font:inherit;padding:6px 10px}input{width:100%;box-sizing:border-box;margin:4px 0 10px}
.code{font-size:32px;letter-spacing:6px;font-weight:600}.muted{color:#666;font-size:14px}</style>
<body><h1>이 기기는 아직 데스크에 연결되지 않았습니다</h1>
<div id="ask"><p>Mac에 접속 요청을 보내고, Mac의 Agent Desk 화면에서 <b>허용</b>을 누르면 연결됩니다.</p>
<label>이 기기 이름<input id="name" maxlength="60" value="${name.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)}"></label>
<button id="send">접속 요청 보내기</button></div>
<div id="wait" hidden><p>Mac에서 아래 코드가 적힌 요청을 허용해 주세요.</p><p class="code" id="code"></p>
<p class="muted">이 창을 열어 두세요. 10분 안에 답이 없으면 다시 요청해야 합니다.</p></div>
<p id="msg"></p>
<p class="muted">또는 Mac에서 Agent Desk 상단의 <b>다른 기기 연결</b> 창에 있는 QR 코드를 스캔해도 됩니다.</p>
<script>
const $ = (id) => document.getElementById(id);
const post = (path, body) => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
$('send').onclick = async () => {
  $('msg').textContent = '';
  const r = await post('/access/request', { name: $('name').value });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { $('msg').textContent = j.error || '요청하지 못했습니다'; return; }
  $('ask').hidden = true; $('wait').hidden = false; $('code').textContent = j.code;
  const poll = async () => {
    const s = await post('/access/status', { id: j.id, secret: j.secret }).then((x) => x.json()).catch(() => ({ status: 'pending' }));
    if (s.status === 'allowed') { location.reload(); return; }
    if (s.status === 'pending') { setTimeout(poll, 2000); return; }
    $('wait').hidden = true; $('ask').hidden = false;
    $('msg').textContent = s.status === 'denied' ? 'Mac에서 거절했습니다.' : '요청이 만료되었습니다. 다시 보내 주세요.';
  };
  setTimeout(poll, 2000);
};
</script></body></html>`;

/** `uploadsDir`: where files sent from other devices (a phone) are saved. */
export function createHttpServer(hub: Hub, access: Access, uploadsDir: string, options: { libraryPath?:string; openTarget?: typeof openTarget; queryApps?: typeof queryMacApps; workspaces?: WorkspaceLinks; collaboration?: CollaborationLinks; localAuthorityId?: string; connectors?: Connectors; instructions?: InstructionStore; updates?: UpdateService; receiverIdleMs?: number } = {}) {
  const workspaces = options.workspaces ?? new WorkspaceLinks(hub.store,hub.skills);
  const collaboration=options.collaboration??new CollaborationLinks(hub.store.database,join(dirname(uploadsDir),'collaboration'),hub.skills);
  hub.sharedTurnBlockers=()=>collaboration.blockers();
  const instructions = options.instructions ?? new InstructionStore(join(dirname(uploadsDir), 'instructions.md'));
  const updates = options.updates ?? new UpdateService();
  hub.defaultInstructions = () => instructions.read().text;
  workspaces.instructions = hub.defaultInstructions;
  const localAuthorityId = options.localAuthorityId;
  // 'gateway' brings back the earlier way: this process runs the CLIs itself, with their own logins.
  const sharedOnRunner = () => hub.store.setting('shared_execution') !== 'gateway';
  // Requests wait for the lists, so the whole answer has a time limit.
  collaboration.models=new RunnerModels(localAuthorityId
    ?{info:()=>workspaces.sharedModel(localAuthorityId,{action:'info'},AbortSignal.timeout(10_000)),call:(call,signal)=>workspaces.sharedModel(localAuthorityId,call,signal)}
    :{info:()=>hub.sharedModels.info(),call:(call,signal)=>hub.sharedModels.call(call,signal)},sharedOnRunner);
  void collaboration.models.fresh();
  const addingServers = new Set<string>();
  function checkServerConflict(key: string) {
    if (addingServers.has(key) || collaboration.list().some(server => sshAddressKey(server.address) === key))
      throw new HttpError(409, '이 주소는 공유 서버로 등록했거나 등록 중입니다');
  }
  async function addServer(body: Record<string, unknown>) {
    if (typeof body.address !== 'string') throw new HttpError(400, 'SSH 주소를 입력하세요');
    const key = sshAddressKey(body.address);
    if (body.action === 'joinRequest' && collaboration.list().some(link => link.workspace === body.workspace))
      return collaboration.join(body);
    checkServerConflict(key);
    addingServers.add(key);
    try {
      const conflict = new HttpError(409, '이 주소는 원격 러너로 등록했거나 등록 중입니다');
      let runners: RemoteRunnerView[];
      if (localAuthorityId) {
        // A proxied registration can still be queued after the HTTP request returns 202.
        if (workspaces.pendingRunner(localAuthorityId, key)) throw conflict;
        const reply = await workspaces.read(localAuthorityId, '/runners').catch(() => undefined);
        if (reply?.status !== 200 || !Array.isArray(reply.body))
          throw new HttpError(503, '원격 러너 목록을 확인할 수 없습니다');
        runners = reply.body;
      } else runners = hub.remotes.list();
      if (runners.some(runner => sshAddressKey(runner.address) === key)) throw conflict;
      return body.action === 'joinRequest' ? await collaboration.join(body) : await collaboration.add(body);
    } finally { addingServers.delete(key); }
  }
  const fileApps = new FileApps(join(dirname(uploadsDir), 'file-open-apps.json'), options.openTarget ?? openTarget, options.queryApps);
  /** One answer to "which local file is this", from whichever process owns the tasks. */
  const locate = async (href: string, taskId: string | undefined, literal = false): Promise<OpenLocation | LinkTarget> => {
    if (!localAuthorityId) return openLocation(hub, taskId, href, literal);
    const response = await workspaces.read(localAuthorityId, '/open-target?' + new URLSearchParams({ href, ...(taskId !== undefined && { task_id: taskId }), ...(literal && { literal: '1' }) }));
    if (response.status !== 200) throw new HttpError(response.status, response.body?.error ?? '링크를 열지 못했습니다');
    return response.body;
  };
  const located = (target: OpenLocation | LinkTarget): target is FileLocation => 'resolved' in target && target.resolved === true;
  const connectors = options.connectors ?? new Connectors({ directory: join(dirname(uploadsDir), 'connectors'),
    slackClientFile: config.connectors.slackClientFile });
  const connectorAuthority = new ConnectorAuthority(workspaces.database, connectors);
  hub.connectorQueriesPending = () => connectorAuthority.busy;
  workspaces.connectorAuthority = connectorAuthority;
  const directWorkspace = !localAuthorityId ? new SharedWorkspace(hub, undefined, { localAuthority: true }) : undefined;
  let directPeer: string | undefined;
  if (directWorkspace) {
    hub.store.database.exec('CREATE TABLE IF NOT EXISTS connector_local_source (id INTEGER PRIMARY KEY CHECK(id=1),peer_id TEXT NOT NULL)');
    const saved = hub.store.database.prepare('SELECT peer_id FROM connector_local_source WHERE id=1').get() as { peer_id: string } | undefined;
    if (saved) {
      if (!hub.store.database.prepare('SELECT 1 FROM workspace_peer WHERE id=? AND revoked=0').get(saved.peer_id))
        throw new HttpError(503, '로컬 외부 연결 출처 권한이 없어 허브 설정 복구가 필요합니다');
      directPeer = saved.peer_id;
    } else {
      directPeer = directWorkspace.grant('local-connector-source').id;
      hub.store.database.prepare('INSERT INTO connector_local_source VALUES (1,?)').run(directPeer);
    }
  }
  hub.ownPeer = directPeer;
  let directTimer: ReturnType<typeof setInterval> | undefined;
  let directPoll: Promise<void> | undefined;
  let closingConnectors = false;
  const pollDirect = () => {
    if (!directWorkspace?.connectorBroker || !directPeer || directPoll || closingConnectors) return;
    const broker = directWorkspace.connectorBroker, peer = directPeer;
    directPoll = (async () => {
      for (const job of broker.poll(peer)) {
        const completion = await executeConnectorJob(connectorAuthority, job);
        if (closingConnectors || job.expiresAt <= Date.now()) break;
        try { broker.complete(peer, job.callId, completion); broker.ack(peer, [job.callId]); }
        catch { /* Cancelled or superseded calls cannot return their results. */ }
      }
    })().catch(() => { /* Closed or revoked local authority fails its callers closed. */ }).finally(() => { directPoll = undefined; });
  };
  const diagramBrowser=new DiagramBrowser(WEB_DIST,config.diagramBrowser);
  let fetchingImages = 0;
  const diagrams=new DiagramCache((source,signal)=>diagramBrowser.render(source,signal));
  const readPreview: PreviewReader = async(source,task,href,base,receive,approvedPath,signal)=>{
    if(source || localAuthorityId)return workspaces.previewFile(source||localAuthorityId!,task,href,base,receive,approvedPath,signal);
    const {file,stat,target,identity}=await workspaceFile(hub,task,href,base,approvedPath);
    try {return await receive(new Response(await file.readFile(),{headers:{'content-length':String(stat.size),'x-desk-filename':encodeURIComponent(target.path.split('/').at(-1)!),...(identity&&{'x-desk-document-identity':identity})}}));}
    finally {await file.close();}
  };
  const previews = new DocumentPreviews(readPreview);
  let library:ReturnType<typeof createLibrary>|undefined;
  const getLibrary=()=>library??=createLibrary(hub.store,options.libraryPath??':memory:',localAuthorityId,uploadsDir,previews,workspaces);
  access.onChange = () => hub.bus.emit('message', { type: 'access', ...access.view() } satisfies HubMessage);
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (!URL.canParse(req.url ?? '/', 'http://localhost')) return send(res, 400, { error: '잘못된 요청 주소입니다' });
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/v1/connector-mcp' && directWorkspace?.connectorBroker)
      return await handleConnectorMcp(directWorkspace.connectorBroker, req, res);
    const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
    const route = `${req.method} /${parts.slice(1).map((p, i) => (i % 2 === 1 ? ':id' : p)).join('/')}`;
    const id = parts[2];
    /** Cuts this response off when the device's access is removed. */
    const endWithAccess = (device: string) => { if (!res.destroyed) res.once('close', access.connect(device, ipOf(req), () => res.destroy())); };

    // Runner credentials authorize this exchange only, never the desk UI, MCP or management API.
    if (req.method === 'POST' && parts.length === 4 && parts[0] === 'api' && parts[1] === 'runners' && parts[3] === 'exchange') {
      try {
        if (!sameOrigin(req)) throw new HttpError(403, '다른 사이트에서 보낸 요청은 받지 않습니다');
        const token = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
        const input = await readJson(req);
        if (localAuthorityId) {
          const reply=await workspaces.trustedCall(localAuthorityId,`/v1/runner-exchange/${encodeURIComponent(id)}`,input,{'x-runner-token':token??''});
          return send(res,reply.status,reply.body);
        }
        if (!hub.remotes.accepts(id, token)) throw new HttpError(401, '이 러너의 연결 토큰이 필요합니다');
        return send(res, 200, hub.atomic(() => hub.remotes.exchange(id, input as any)));
      } catch (error) {
        return send(res, error instanceof HttpError ? error.status : 500, { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Another device must name this Mac by an address it has (no rebound foreign domain).
    if (!access.isLocal(req) && !access.hostAllowed(req)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('이 주소로는 데스크에 접속할 수 없습니다. Mac의 IP 주소나 이름.local로 여세요 (다른 이름은 AGENT_DESK_HOSTS에 추가).');
    }

    if (req.method === 'GET' && url.pathname === '/__desk_ready' && access.isLocal(req)) {
      res.writeHead(204, { 'x-agent-desk-ready': '1', 'cache-control': 'no-store' });
      return res.end();
    }

    // Only an authenticated prepare call grants this narrow read capability. Sandboxed frames
    // have an opaque origin and cannot rely on device cookies. Revocation is checked per file.
    if (parts[0] === '_preview') {
      try {
        if(req.method!=='GET'||parts.length<3)throw new HttpError(404,'문서가 없습니다');
        if(!/^[a-zA-Z0-9.:[\]-]+$/.test(req.headers.host??''))throw new HttpError(400,'잘못된 호스트입니다');
        await previews.serve(parts[1],parts.slice(2).join('/'),res,`http://${req.headers.host}`,owner=>{
          if(owner?.startsWith('device/'))endWithAccess(owner.slice('device/'.length));
        });
      } catch(error) {
        if(!res.headersSent)send(res,error instanceof HttpError?error.status:500,{error:error instanceof Error?error.message:'문서를 읽지 못했습니다'});
        else { console.error(error); res.destroy(); }
      }
      return;
    }

    // Producers can only write their own push channel. Even loopback/admin callers need its token;
    // this exception never grants a producer access to any other hub route.
    if (req.method === 'POST' && parts.length === 4 && parts[0] === 'api' && parts[1] === 'channels' && parts[3] === 'entries') {
      try {
        if (!sameOrigin(req)) throw new HttpError(403, '다른 사이트에서 보낸 요청은 받지 않습니다');
        const token = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
        const b = await readJson(req);
        if (localAuthorityId) {
          const reply=await workspaces.trustedCall(localAuthorityId,`/v1/channel-ingest/${encodeURIComponent(id)}`,b,{'x-channel-token':token??''});
          return send(res,reply.status,reply.body);
        }
        if (!hub.channels.acceptsToken(id, token)) throw new HttpError(401, '이 채널의 입력 토큰이 필요합니다');
        return send(res, 200, hub.channels.ingest(id, b.entries === undefined ? b : b.entries));
      } catch (error) {
        return send(res, error instanceof HttpError ? error.status : 500, { error: error instanceof Error ? error.message : String(error) });
      }
    }


    if (access.matches(url.searchParams.get('token'))) {
      url.searchParams.delete('token');
      const cookies = access.isLocal(req) ? [] : access.addDevice(deviceName(req.headers['user-agent']), ipOf(req));
      res.writeHead(302, { 'set-cookie': cookies, location: here(url) });
      return res.end();
    }
    // A device without a token asks this Mac to let it in, and comes back for the answer.
    if (req.method === 'POST' && (url.pathname === '/access/request' || url.pathname === '/access/status')) {
      try {
        if (!sameOrigin(req)) throw new HttpError(403, '다른 사이트에서 보낸 요청은 받지 않습니다');
        const b = await readJson(req);
        if (url.pathname === '/access/status') {
          const { status, cookies } = access.status(b.id, b.secret);
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ...(cookies && { 'set-cookie': cookies }) });
          return res.end(JSON.stringify({ status }));
        }
        const made = access.request(b.name, req);
        if (!made) throw new HttpError(429, '기다리는 접속 요청이 너무 많습니다. 잠시 뒤 다시 보내 주세요.');
        return send(res, 200, made);
      } catch (error) {
        return send(res, error instanceof HttpError ? error.status : 500, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    const client = access.identify(req);
    if (!client) {
      if (parts[0] === 'api' || url.pathname === '/mcp') return send(res, 401, { error: '접속 토큰이 필요합니다' });
      res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(REQUEST_PAGE(deviceName(req.headers['user-agent'])));
    }
    // A browser still on the shared token: a token of its own on its next page load.
    // Only a real navigation: a prefetch or a link preview would leave a device nobody uses.
    if (client.kind === 'shared' && client.via === 'cookie' && req.method === 'GET' && parts[0] !== 'api'
      && req.headers['sec-fetch-mode'] === 'navigate' && !req.headers['sec-purpose'] && !req.headers.purpose) {
      res.writeHead(302, { 'set-cookie': access.addDevice(deviceName(req.headers['user-agent']), ipOf(req)), location: here(url) });
      return res.end();
    }
    const local = client.kind === 'local';
    const permissions = httpPermissions(local, access.isLocal(req), req.headers.origin);
    const clientPrincipal = client.kind === 'device' ? `device/${client.device.id}` : client.kind;

    try {
      if (parts[0] === 'api' && parts[1] === 'connectors') {
        // Deliberately local-owner only until device ownership and task grants are implemented.
        permissions.require('connectors');
        const callback = req.method === 'GET' && parts.length === 4 && parts[3] === 'callback';
        if (!callback && !sameOrigin(req)) throw new HttpError(403, '다른 사이트에서 보낸 요청은 받지 않습니다');
        res.setHeader('cache-control', 'no-store');
        res.setHeader('referrer-policy', 'no-referrer');
        if (req.method === 'GET' && parts.length === 2) return send(res, 200, connectors.list());
        if (id !== 'slack' && id !== 'jira') throw new HttpError(404, '지원하지 않는 외부 서비스입니다');
        const service: ConnectorService = id;
        if (callback) {
          await connectors.finish(service, url.searchParams.get('state') ?? '', url.searchParams.get('code') ?? '', url.searchParams.has('error'));
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('Agent Desk에 연결했습니다. 이 창을 닫아도 됩니다.');
        }
        if (req.method === 'POST' && parts.length === 4 && parts[3] === 'connect') {
          await readJson(req);
          return send(res, 200, await connectors.begin(service, `http://${req.headers.host}`));
        }
        if (req.method === 'DELETE' && parts.length === 3) return send(res, 200, connectors.disconnect(service));
        if (req.method === 'GET' && parts.length === 4 && parts[3] === 'tools') return send(res, 200, await connectors.tools(service));
        if (req.method === 'POST' && parts.length === 4 && parts[3] === 'read') {
          const input = await readJson(req);
          if (typeof input.tool !== 'string' || !input.arguments || typeof input.arguments !== 'object' || Array.isArray(input.arguments))
            throw new HttpError(400, '읽기 도구 이름과 arguments 객체가 필요합니다');
          return send(res, 200, await connectors.read(service, input.tool, input.arguments));
        }
        throw new HttpError(404, '외부 연결 요청을 찾을 수 없습니다');
      }
      if ((parts[0] === 'api' || url.pathname === '/mcp') && !sameOrigin(req)) throw new HttpError(403, '다른 사이트에서 보낸 요청은 받지 않습니다');
      if(parts[0]==='api'&&['library','library-storage'].includes(parts[1])){
        return await libraryApi(req,res,url,permissions,getLibrary,{readJson,send});
      }
      if(parts[0]==='api'&&parts[1]==='collaboration'){
        permissions.require('personal');
        res.setHeader('cache-control','no-store');
        if(req.method==='GET'&&parts.length===2)return send(res,200,collaboration.list());
        const execution=parts.length===3&&parts[2]==='execution';
        if(req.method==='GET'&&execution)return send(res,200,{execution:sharedOnRunner()?'runner':'gateway'});
        if(req.method!=='POST'||!req.headers['content-type']?.startsWith('application/json'))throw new HttpError(405,'JSON 요청이 필요합니다');
        const body=await readJson(req);
        if(parts.length===2)return send(res,200,await addServer(body));
        if(execution){
          if(body.execution!=='runner'&&body.execution!=='gateway')throw new HttpError(400,'실행 방식은 runner나 gateway여야 합니다');
          // Changing it while one runs would leave that one split between two ways.
          if(collaboration.running)throw new HttpError(409,'실행 중인 공유 요청이 있습니다. 끝난 뒤 다시 시도하세요.');
          hub.store.setSetting('shared_execution',body.execution);
          return send(res,200,{execution:body.execution});
        }
        if(parts.length===3)return send(res,200,await collaboration.dispatch(parts[2],body)??null);
        throw new HttpError(404,'워크스페이스 서버를 찾을 수 없습니다');
      }
      const sharedWorkspace = parts[0] === 'api' && parts[1] === 'workspaces' && parts.length > 2 ? collaboration.workspace(id) : undefined;
      if (sharedWorkspace) {
        permissions.require('personal');
        res.setHeader('cache-control', 'no-store');
        const target = new URL(url);
        target.pathname = '/' + parts.slice(3).join('/');
        const reply = req.method === 'GET' ? sharedWorkspace.api('GET', target)
          : await sharedWorkspace.act(req.method ?? '', target, await readJson(req), req.headers['x-desk-operation-id']);
        return send(res, reply.status, reply.body);
      }
      // `shared=1` only says the page can show shared threads; who may see them is decided here.
      const showShared = url.searchParams.get('shared') === '1' && permissions.allows('personal');
      if (parts[0] === 'api' && parts[1] === 'github') {
        permissions.require('github');
        res.setHeader('cache-control','no-store');
        if (req.method === 'GET' && url.pathname === '/api/github/accounts') return send(res,200,await githubAccounts());
        if (req.method === 'GET' && url.pathname === '/api/github/login') return send(res,200,githubLoginState());
        if (req.method === 'POST') {
          if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415,'JSON 요청이 필요합니다.');
          const input = await readJson(req);
          if (url.pathname === '/api/github/switch') return send(res,200,await switchGithubAccount(input.login));
          if (url.pathname === '/api/github/login') return send(res,202,startGithubLogin());
          if (url.pathname === '/api/github/prs') return send(res,200,await listGithubPrs(input.repo));
          if(url.pathname==='/api/github/render'){
            if(typeof input.task_id!=='string'||typeof input.source!=='string')throw new HttpError(400,'작업을 선택해 주세요');
            const file=await githubPrRender(input.id,input.path,input.login);
            const href=await previews.snapshot(input.source,input.task_id,file.name,file.bytes,()=>client.kind==='local',clientPrincipal,async asset=>(await githubPrRender(input.id,input.path,input.login,asset)).bytes);
            return send(res,200,{href});
          }
          if (url.pathname === '/api/github/diff') return send(res,200,await githubPrDiff(input.url,input.login,input.repositories));
        }
        throw new HttpError(404,'GitHub 요청을 찾을 수 없습니다.');
      }
      if (url.pathname === '/api/updates' || url.pathname.startsWith('/api/updates/')) {
        res.setHeader('cache-control', 'no-store');
        if (req.method === 'GET' && url.pathname === '/api/updates') return send(res, 200, await updates.view(url.searchParams.get('refresh') === '1'));
        if (req.method !== 'POST') throw new HttpError(405, '지원하지 않는 업데이트 요청입니다');
        permissions.require('updates');
        if (url.pathname === '/api/updates/check') return send(res, 202, await updates.check());
        const body = await readJson(req);
        if (url.pathname === '/api/updates/approve') return send(res, 202, await updates.approve(body.commit, body.mode));
        if (url.pathname === '/api/updates/cancel') return send(res, 200, await updates.cancel(body.commit));
        throw new HttpError(404, '업데이트 요청을 찾을 수 없습니다');
      }
      if(parts[0]==='api'&&url.pathname.endsWith('/prompt-templates'))res.setHeader('cache-control','no-store');
      if (url.pathname === '/api/instructions') {
        res.setHeader('cache-control', 'no-store');
        if (req.method === 'GET') return send(res, 200, { ...instructions.read(), editable: permissions.allows('instructions') });
        if (req.method === 'PUT') {
          permissions.require('instructions');
          const body = await readJson(req);
          return send(res, 200, { ...instructions.save(body.text, body.revision), editable: true });
        }
        throw new HttpError(405, '지원하지 않는 기본 지침 요청입니다');
      }
      if (url.pathname === '/mcp') {
        const personal=permissions.allows('personal')?()=>{
          const lib=getLibrary();lib.authorize(req.headers['x-desk-session']);return lib;
        }:undefined;
        if(!localAuthorityId)return await handleMcp(hub,req,res,undefined,false,personal);
        const body=await readMcpBody(req);
        if(await handleBrokerMcp(workspaces,localAuthorityId,body,req,res,personal))return;
        return await workspaces.proxyMcp(localAuthorityId,req,res,body);
      }
      if (parts[0] !== 'api') {
        // Preview scripts must not navigate their frame into the privileged app.
        // The existing Mermaid fallback deliberately uses a same-origin frame.
        const diagramFrame=url.pathname==='/mermaid-renderer.html';
        res.setHeader('content-security-policy', `frame-ancestors ${diagramFrame?"'self'":"'none'"}`);
        res.setHeader('x-frame-options', diagramFrame?'SAMEORIGIN':'DENY');
        return await serveStatic(url.pathname, res);
      }
      if(req.method==='POST'&&url.pathname==='/api/diagram') {
        const controller=new AbortController();const abort=()=>controller.abort();res.once('close',abort);
        try {
          const body=await readJson(req);
          if(typeof body.source!=='string')throw new HttpError(400,'도표 원문이 필요합니다');
          if(res.destroyed)return;
          const result=await diagrams.render(body.source,await diagramBrowser.version(),controller.signal);
          if(!res.destroyed){res.setHeader('cache-control','no-store');return send(res,200,result);}
          return;
        }catch(error){
          // An offscreen or closed card cancels its request. There is no client left to answer.
          if(!res.destroyed&&!controller.signal.aborted)throw error;
        }finally{res.off('close',abort);}
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/markdown-image') {
        if (!sameOrigin(req) || req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403,'다른 사이트에서 보낸 요청은 받지 않습니다');
        const timeout = setTimeout(() => req.destroy(), 5000);
        const body = await readBody(req, 8192).finally(() => clearTimeout(timeout)) as { url?: unknown } | undefined;
        if (res.destroyed) return;
        if (!access.identify(req)) throw new HttpError(401,'접속 권한이 만료되었습니다.');
        if (fetchingImages >= 4) throw new HttpError(429,'이미지를 불러오는 중입니다. 잠시 뒤 다시 시도하세요.');
        const controller = new AbortController();
        const abort = () => controller.abort();
        res.once('close', abort);
        fetchingImages++;
        try {
          const image = await loadMarkdownImage(body?.url, controller.signal);
          if (res.destroyed) return;
          if (!access.identify(req)) throw new HttpError(401,'접속 권한이 만료되었습니다.');
          res.writeHead(200, { 'content-type': image.type, 'content-length': image.bytes.length, 'cache-control': 'no-store',
            'x-content-type-options': 'nosniff', 'content-security-policy': "sandbox; default-src 'none'" });
          res.end(image.bytes);
        } catch (error) {
          if (!res.destroyed) throw error;
        } finally {
          fetchingImages--;
          res.off('close', abort);
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/preview/interactive') {
        if (!sameOrigin(req) || req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, '다른 사이트에서 보낸 요청은 받지 않습니다');
        const body = await readBody(req,4096) as Record<string, unknown> | undefined;
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, '문서 요청 형식이 잘못되었습니다.');
        if (typeof body.id!=='string'||typeof body.version!=='string'||!/^[a-f0-9]{64}$/.test(body.version))
          throw new HttpError(400,'확인한 문서 버전이 필요합니다.');
        const document=await previews.interactive(body.id,body.version,clientPrincipal,requestSignal(res));
        if(res.destroyed){await previews.release(document.url.split('/')[2]);return;}
        res.setHeader('cache-control','no-store');
        return send(res,200,document);
      }
      if((req.method==='DELETE'||req.method==='PUT')&&url.pathname==='/api/preview') {
        const b=await readJson(req);
        if(typeof b.id!=='string')throw new HttpError(400,'문서 ID가 필요합니다');
        if(req.method==='PUT'){
          try{previews.renew(b.id);}
          catch(error){if(error instanceof HttpError&&error.status===404)return send(res,409,{error:error.message});throw error;}
        }else await previews.release(b.id);
        return send(res,200,{ok:true});
      }
      if (req.method === 'POST' && url.pathname === '/api/code-view') {
        res.setHeader('cache-control','no-store');
        const b=await readJson(req);
        if(typeof b.source!=='string'||typeof b.task_id!=='string'||!b.task_id)throw new HttpError(400,'작업공간과 작업 ID가 필요합니다');
        const source=b.source||workspaces.legacyOwner('task',b.task_id)||localAuthorityId;
        if(source){const result=await workspaces.trustedCall(source,'/v1/code-view',{...b,openingOwner:clientPrincipal});return send(res,result.status,result.body);}
        return send(res,200,await taskCodeView(hub,b,false,clientPrincipal));
      }
      if(req.method==='POST'&&url.pathname==='/api/code-render') {
        const b=await readJson(req);
        if(typeof b.source!=='string'||typeof b.task_id!=='string'||!b.task_id)throw new HttpError(400,'작업공간과 작업 ID가 필요합니다');
        const source=b.source||workspaces.legacyOwner('task',b.task_id)||localAuthorityId;
        let result:import('../../shared/code-view.ts').CodeViewResult;
        if(source){
          const response=await workspaces.trustedCall(source,'/v1/code-view',{...b,renderFile:true,openingOwner:clientPrincipal});
          if(response.status!==200)return send(res,response.status,response.body);
          result=response.body as typeof result;
        }else result=await taskCodeView(hub,{...b,renderFile:true},false,clientPrincipal);
        if(!result.rendered)throw new HttpError(409,'허브와 러너를 업데이트한 뒤 다시 렌더링해 주세요');
        if(b.expectedCommit!==result.commit||b.expectedBase!==result.baseId||b.expectedTarget!==result.targetId||(!result.commit&&!result.baseId&&b.expectedHead!==result.head))
          throw new HttpError(409,'코드 비교 기준이 바뀌었습니다. 코드뷰를 새로고침해 주세요');
        const token=access.token;
        const allowed=()=> (client.kind==='local'||client.kind==='device'&&access.view().devices.some(d=>d.id===client.device.id)||client.kind==='shared'&&access.matches(token))&&(!source||workspaces.list().some(w=>w.id===source));
        const href=await previews.snapshot(b.source,b.task_id,result.rendered.name,Buffer.from(result.rendered.base64,'base64'),allowed,clientPrincipal,async renderAsset=>{
          let asset:import('../../shared/code-view.ts').CodeViewResult;
          if(source){const response=await workspaces.trustedCall(source,'/v1/code-view',{task_id:b.task_id,renderResource:result.rendered!.resource,renderAsset,openingOwner:clientPrincipal});if(response.status!==200)throw new HttpError(response.status,'부속 파일을 읽지 못했습니다');asset=response.body as typeof asset;}
          else asset=await taskCodeView(hub,{task_id:b.task_id,renderResource:result.rendered!.resource,renderAsset},false,clientPrincipal);
          if(!asset.rendered||asset.rendered.revision!==result.rendered!.revision)throw new HttpError(409,'문서의 비교 기준이 바뀌었습니다');
          return Buffer.from(asset.rendered.base64,'base64');
        });
        return send(res,200,{href});
      }
      if(req.method==='POST'&&url.pathname==='/api/preview/text') {
        const b=await readJson(req);
        if(typeof b.id!=='string'||typeof b.before!=='number')throw new HttpError(400,'텍스트 미리보기와 위치가 필요합니다');
        return send(res,200,await previews.textPage(b.id,b.before,clientPrincipal));
      }
      if (req.method === 'POST' && url.pathname === '/api/preview') {
        const b=await readJson(req);
        if(typeof b.task_id!=='string'||!b.task_id||typeof b.href!=='string'||b.href.length>4096||typeof b.source!=='string')throw new HttpError(400,'작업과 파일 링크가 필요합니다');
        if(b.approved_path!==undefined&&(typeof b.approved_path!=='string'||!isAbsolute(b.approved_path)||b.approved_path.length>4096||/[\x00-\x1f]/.test(b.approved_path)))throw new HttpError(400,'확인한 문서의 절대 경로가 필요합니다');
        const source=b.source||workspaces.legacyOwner('task',b.task_id)||'';
        if(!source&&!localAuthorityId&&remoteLocation(hub.taskCwdOf(b.task_id)??''))throw new HttpError(409,'원격 작업공간 연결이 필요합니다');
        const token=access.token;
        const allowed=()=> (client.kind==='local'||client.kind==='device'&&access.view().devices.some(d=>d.id===client.device.id)||client.kind==='shared'&&access.matches(token))
          && (!source||workspaces.list().some(w=>w.id===source));
        const document=await previews.prepare(b.href.startsWith('/_code_snapshot/')?b.source:source,b.task_id,b.href,b.refresh===true,allowed,b.approved_path,clientPrincipal,requestSignal(res));
        if(res.destroyed){await previews.release(document.url.split('/')[2]);return;}
        return send(res,200,document);
      }
      if (req.method === 'GET' && url.pathname === '/api/file-download') {
        const task = url.searchParams.get('task_id'), href = url.searchParams.get('href');
        if (!task || !href || href.length > 4096) throw new HttpError(400, '작업과 파일 링크가 필요합니다');
        const source = url.searchParams.get('source') || workspaces.legacyOwner('task', task) || '';
        if (!source && !localAuthorityId && remoteLocation(hub.taskCwdOf(task) ?? '')) throw new HttpError(409, '원격 작업공간 연결이 필요합니다');
        const approved = previews.approvedPath(url.searchParams.get('preview_id'), source, task, href);
        // Before waiting for the source, so removing the device meanwhile ends the download too.
        if (client.kind === 'device') endWithAccess(client.device.id);
        await readPreview(source, task, href, undefined, async response => {
          const name = response.headers.get('x-desk-filename') ?? 'document';
          const length = response.headers.get('content-length');
          if (length === null || !/^\d+$/.test(length) || Number(length) > SHARED_FILE_LIMIT || !response.body)
            throw new HttpError(502, '원본 파일 크기를 확인하지 못했습니다.');
          let received = 0;
          const reader=response.body.getReader();
          async function* chunks() {
            try {
              while (true) {
                const part=await reader.read();
                if (part.done) break;
                received += part.value.length;
                if (received>Number(length)) throw new Error('파일 크기가 변경되었습니다.');
                yield part.value;
              }
              if (received!==Number(length)) throw new Error('파일 전송이 중단되었습니다.');
            } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
          }
          res.writeHead(200, {'content-type':'application/octet-stream','cache-control':'no-store',
            'content-disposition':"attachment; filename*=UTF-8''" + encodeURIComponent(decodeURIComponent(name)).replace(/'/g,'%27'),
            'x-content-type-options':'nosniff','content-length':length});
          await sendStream(chunks, res, options.receiverIdleMs);
          return '';
        }, approved);
        return;
      }
      if (['/api/file-open-options', '/api/file-open-apps', '/api/file-open-editor', '/api/file-open-with'].includes(url.pathname)) {
        permissions.require('reveal');
        if (process.platform !== 'darwin') throw new HttpError(403, '앱 선택은 허브가 macOS에서 실행 중일 때만 사용할 수 있습니다.');
        const query = url.searchParams, route = `${req.method} ${url.pathname.slice('/api/file-open-'.length)}`;
        const locateFile = async (task: unknown, href: unknown, literal: boolean) => {
          if (typeof task !== 'string' || !task || typeof href !== 'string' || !href || href.length > 4096) throw new HttpError(400, '작업과 파일 경로가 필요합니다');
          if (workspaces.legacyOwner('task', task)) throw new HttpError(403, '다른 기기에 있는 파일입니다.');
          const outdated = () => new HttpError(409, '앱을 선택하려면 로컬 러너를 업데이트해 주세요');
          const target = await locate(href, task, literal).catch(async error => {
            // An older local authority reads some links differently, so its "not found" proves nothing.
            const root = localAuthorityId && await locate('/', undefined, true).catch(() => undefined);
            throw root && !located(root) ? outdated() : error;
          });
          if (target.kind === 'url') throw new HttpError(400, '파일 링크가 필요합니다');
          if (!located(target)) throw outdated();
          return target;
        };
        if (route === 'GET options') return send(res, 200, await fileApps.options(await locateFile(query.get('task_id'), query.get('href'), query.get('literal') === '1')));
        if (route === 'GET apps') return send(res, 200, await fileApps.list(query.has('href') ? await locateFile(query.get('task_id'), query.get('href'), query.get('literal') === '1') : undefined));
        if (route === 'GET editor') return send(res, 200, { editor: fileApps.editor() });
        if (route === 'PATCH apps') {
          const b = await readJson(req);
          if ('editor' in b) fileApps.setEditor(await fileApps.find(b.editor));
          else if (typeof b.ext === 'string' && /^\.[^/]{1,63}$/.test(b.ext) && b.app === null) fileApps.link(b.ext, null);
          else throw new HttpError(400, '변경할 앱 연결을 확인해 주세요');
          return send(res, 200, { ok: true });
        }
        if (route === 'POST with') {
          const b = await readJson(req);
          const target = await locateFile(b.task_id, b.href, b.literal === true);
          // For comparison only: the menu showed this file, and the link may lead elsewhere by now.
          if (typeof b.expected_path !== 'string') throw new HttpError(400, '확인한 파일 경로가 필요합니다');
          if (b.expected_path !== target.path) throw new HttpError(409, '파일 위치가 바뀌었습니다. 메뉴를 다시 열어 확인해 주세요.');
          return send(res, 200, { ok: true, ...await fileApps.open(target, b.app, b.remember) });
        }
        throw new HttpError(404, `no route for ${req.method} ${url.pathname}`);
      }
      const reveal = req.method === 'POST' && (url.pathname === '/api/file-reveal' || /^\/api\/workspaces\/[^/]+\/file-reveal$/.test(url.pathname));
      if (reveal || req.method === 'GET' && (url.pathname === '/api/file-path' || /^\/api\/workspaces\/[^/]+\/file-path$/.test(url.pathname))) {
        const input = reveal ? await readJson(req) : {
          task_id: url.searchParams.get('task_id'), href: url.searchParams.get('href'), preview_id: url.searchParams.get('preview_id'),
        };
        const { task_id: task, href, preview_id: previewId } = input;
        if (typeof task !== 'string' || !task || typeof href !== 'string' || !href || href.length > 4096) throw new HttpError(400, '작업과 문서 경로가 필요합니다');
        const source = parts[1] === 'workspaces' ? id : workspaces.legacyOwner('task', task) ?? '';
        let canReveal = process.platform === 'darwin' && local && !source && localOrigin(req.headers.origin);
        if (reveal && !canReveal) throw new HttpError(403, 'Finder에서는 이 Mac의 파일만 볼 수 있습니다.');
        const approved = previews.approvedPath(typeof previewId === 'string' ? previewId : null, source, task, href);
        if (!source && !localAuthorityId && remoteLocation(hub.taskCwdOf(task) ?? '')) throw new HttpError(409, '원격 작업공간 연결이 필요합니다');
        // A shared file opens here only as a temporary copy (POST /workspaces/:id/open), whatever its format.
        const canOpenCopy = process.platform === 'darwin' && parts[1] === 'workspaces' && permissions.allows('reveal');
        const path = source || localAuthorityId ? await workspaces.documentPath(source || localAuthorityId!, task, href, approved).catch(error => {
          if (!reveal && canOpenCopy && error instanceof HttpError && error.status === 400) return undefined;
          throw error;
        }) : await workspaceDocumentPath(hub, task, href, approved);
        if (path === undefined) return send(res, 200, { canOpenCopy });
        if (canReveal && localAuthorityId) {
          // The split local authority also knows whether an old task belongs to a legacy remote runner.
          const target = await workspaces.read(localAuthorityId, '/open-target?' + new URLSearchParams({href,task_id:task})).catch(() => undefined);
          canReveal = target?.status === 200 && target.body?.kind === 'file';
        }
        if (!reveal) return send(res, 200, { path, ...(canReveal && { canReveal }), ...(canOpenCopy && { canOpenCopy }) });
        if (!canReveal) throw new HttpError(403, 'Finder에서는 이 Mac의 파일만 볼 수 있습니다.');
        await (options.openTarget ?? openTarget)({ kind: 'file', path, reveal: true });
        return send(res, 200, { ok: true });
      }
      if(req.method==='GET'&&url.pathname==='/api/streams') {
        const token=access.token;
        if(showShared)res.once('close',collaboration.watch());
        const shared=()=>showShared?collaboration.workspaces().filter(({workspace})=>workspace.live)
          .map(({link})=>({id:link.id,linkId:link.id,view_index:workspaces.viewIndex(link.id),optional:true})):[];
        if(client.kind==='device')endWithAccess(client.device.id);
        multiplexStream(res,{
          allowed:()=>client.kind==='local'||client.kind==='device'&&access.view().devices.some(d=>d.id===client.device.id)||client.kind==='shared'&&access.matches(token),
          sources:()=>[...workspaces.list().map(link=>({id:link.id===localAuthorityId?'':link.id,linkId:link.id,view_index:link.id===localAuthorityId?0:link.view_index})),...shared()],
          stream:(id,signal,opened,receive)=>collaboration.workspace(id)?.stream(signal,opened,receive)??workspaces.stream(id,signal,opened,message=>{if(message.type!=='access')receive(message);}),
          ...(!localAuthorityId?{local:(receive:(message:HubMessage)=>void)=>{
            const handler=(message:HubMessage)=>{if(message.type!=='access')receive(message);};
            hub.bus.on('message',handler);return()=>{hub.bus.off('message',handler);};
          }}:{}),
          access:receive=>{
            const handler=(message:HubMessage)=>{if(local&&message.type==='access')receive(message);};
            hub.bus.on('message',handler);return()=>{hub.bus.off('message',handler);};
          },
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/removals') {
        res.setHeader('cache-control','no-store');
        const etag=`"${workspaces.removalRevision}"`;
        res.setHeader('etag',etag);
        if (req.headers['if-none-match'] === etag) { res.writeHead(304);res.end();return; }
        return send(res,200,workspaces.removals(localAuthorityId));
      }
      if (parts[1] === 'message-sources' && parts.length === 2 && req.method === 'GET') {
        const links = workspaces.list();
        const localId = directWorkspace?.id ?? links.find(link => link.id === localAuthorityId)?.workspace_id;
        return send(res, 200, [ ...(localId ? [{ sourceId: '', workspaceId: localId }] : []),
          ...links.filter(link => link.id !== localAuthorityId).map(link => ({ sourceId: link.id, workspaceId: link.workspace_id })) ]);
      }
      if (parts[1] === 'workspaces') {
        if (parts.length === 2 && req.method === 'GET') {
          const links: SharedWorkspaceView[] = workspaces.list().filter(link=>link.id!==localAuthorityId);
          if (showShared) {
            res.setHeader('cache-control','no-store');
            links.push(...collaboration.workspaces().map(({link,workspace})=>({id:link.id,name:link.address,url:'',workspace_id:link.workspace,
              pending:0,view_index:workspaces.viewIndex(link.id),shared:workspace.info})));
          }
          return send(res,200,links);
        }
        if (parts.length === 3 && ['ssh-keys','ssh-requests','ssh-outgoing'].includes(id)) {
          permissions.require('ssh');
          if (req.method==='GET' && id==='ssh-keys') return send(res,200,await agentPublicKeys());
          if (req.method==='GET' && id==='ssh-requests') return send(res,200,await workspaces.incomingSshRequests());
          if (req.method==='GET' && id==='ssh-outgoing') return send(res,200,workspaces.outgoingSshRequests());
          if (req.method==='POST' && id==='ssh-outgoing') return send(res,202,await workspaces.startSshRequest(await readJson(req)));
          throw new HttpError(405,'지원하지 않는 연결 요청입니다');
        }
        if (parts.length===5 && parts[3]==='ssh-requests' && req.method==='POST') {
          if (id===localAuthorityId) throw new HttpError(403,'허브 머신에서만 승인할 수 있습니다');
          permissions.require('sshApprove');
          const body=await readJson(req) as {approve?:unknown};
          if (typeof body?.approve!=='boolean') throw new HttpError(400,'승인 또는 거절을 선택하세요');
          const result=await workspaces.decideSshRequest(id,parts[4],body.approve);
          if (!('status' in result)) throw new HttpError(502,'허브 관리 응답이 잘못되었습니다');
          return send(res,result.status,result.body);
        }
        if (parts.length === 2 && req.method === 'POST') {
          permissions.require('attach');
          return send(res,201,await workspaces.attach(await readJson(req)));
        }
        if (parts.length === 3 && req.method === 'PUT') {
          permissions.require('editLink');
          if (id === localAuthorityId) throw new HttpError(403,'로컬 작업공간 연결은 서버 설정에서 관리합니다');
          return send(res,200,await workspaces.attach(await readJson(req),id));
        }
        if (parts.length === 3 && req.method === 'DELETE') {
          permissions.require('detach');
          if (id === localAuthorityId) throw new HttpError(403,'로컬 작업공간 연결은 서버 설정에서 관리합니다');
          workspaces.remove(id);return send(res,200,{ok:true});
        }
        if ((parts.length === 4 || parts.length === 5) && parts[3] === 'ssh-peers') {
          permissions.require('peer');
          if (id === localAuthorityId) throw new HttpError(403,'로컬 작업공간에는 공유 허브를 등록할 수 없습니다');
          if (!(parts.length===4 && (req.method==='GET'||req.method==='POST') || parts.length===5 && req.method==='DELETE')) throw new HttpError(405,'지원하지 않는 요청입니다');
          const result=await workspaces.manageSsh(id,req.method!,req.method==='POST'?await readJson(req):undefined,parts[4]);
          if (!('status' in result)) throw new HttpError(502,'허브 관리 응답이 잘못되었습니다');
          return send(res,result.status,result.body);
        }
        if (parts.length >= 4) {
          if (id === localAuthorityId) throw new HttpError(404,'이 연결은 기본 작업공간입니다');
          const path='/'+parts.slice(3).join('/')+url.search;
          if (parts.length === 4 && parts[3] === 'runner-usage')
            throw new HttpError(404, '공유 러너 사용량은 데스크의 사용량 조회에서 확인하세요');
          if (req.method === 'POST' && path === '/open') {
            permissions.require('reveal');
            const b = await readJson(req);
            if (typeof b.href !== 'string' || !b.href || typeof b.task_id !== 'string' || !b.task_id) throw new HttpError(400, '파일 링크와 작업 ID가 필요합니다');
            const controller = new AbortController();
            res.once('close', () => controller.abort());
            const target = /^(akb|lectern):/i.test(b.href) ? linkTarget(b.href, undefined) : await workspaces.fetchFile(id, b.task_id, b.href, controller.signal);
            if (controller.signal.aborted) { await workspaces.discardFile(target); return; }
            try { await (options.openTarget ?? openTarget)(target); }
            catch(error) { await workspaces.discardFile(target); throw error; }
            return send(res, 200, { ok: true, ...target });
          }
          const leave = client.kind === 'device' ? access.connect(client.device.id,ipOf(req),()=>res.destroy()) : ()=>{};
          res.on('close',leave);
          return await workspaces.proxy(id,path,req,res);
        }
        throw new HttpError(404,'공유 작업공간 요청을 찾을 수 없습니다');
      }
      const workspaceUrl = new URL(url); workspaceUrl.pathname = url.pathname.slice(4);
      const matched = workspaceRoute(req.method ?? '', workspaceUrl.pathname);
      if (matched) {
        if (!local && machineRoute(matched))
          throw new HttpError(403, '러너 관리는 허브 머신에서만 할 수 있습니다');
        const registration = matched === 'POST /runners' ? await readJson(req) : undefined;
        if (typeof registration?.address === 'string') checkServerConflict(sshAddressKey(registration.address));
        if (localAuthorityId) {
          let owner:string|undefined;
          const kind=parts[1]==='projects'?'project':parts[1]==='tasks'?'task':parts[1]==='approvals'?'approval':parts[1]==='questions'?'question':undefined;
          if(kind&&id)owner=workspaces.legacyOwner(kind,id);
          let body:Record<string,any>|undefined = registration;
          if(req.method!=='GET'&&req.method!=='HEAD'&&['/projects','/tasks','/compose','/compose/new'].includes(workspaceUrl.pathname)){
            body=await readJson(req);
            if(workspaceUrl.pathname==='/tasks'&&typeof body.project_id==='string')owner=workspaces.legacyOwner('project',body.project_id)??owner;
            if(workspaceUrl.pathname==='/projects'&&typeof body.root_path==='string'){
              const location=remoteLocation(body.root_path);
              if(location)owner=workspaces.remoteOwner(location.address)??owner;
            }
            if((workspaceUrl.pathname==='/compose'||workspaceUrl.pathname==='/compose/new')&&typeof body.text==='string'&&req.headers['x-desk-workspace']!=='local'){
              const mention=(parseNoteCompose(body.text)??parseCompose(body.text)).mention;
              const path=mention?.path;
              const location=path&&remoteLocation(path);
              if(location)owner=workspaces.remoteOwner(location.address)??owner;
              else if(mention)owner=await workspaces.projectOwner(mention.name)??owner;
            }
          }
          return await workspaces.proxy(owner??localAuthorityId,workspaceUrl.pathname+url.search,req,res,undefined,body);
        }
        const body = req.method === 'GET' ? {} : registration ?? await readJson(req,route === 'PUT /prompt-templates' ? MAX_PROMPT_TEMPLATES_BODY : undefined);
        const directApi = () => workspaceApi(hub,req.method!,workspaceUrl,body,undefined,clientPrincipal);
        const perform = () => {
          if (!directWorkspace || !directPeer) return directApi();
          if (route === 'POST /tasks/:id/scheduled-replies') {
            const requestId = req.headers['x-desk-operation-id'];
            return directWorkspace.execute(directPeer, {
              id: typeof requestId === 'string' ? requestId : randomUUID(), method: req.method, path: workspaceUrl.pathname,
              body: { text: body.text, scheduled_at: body.scheduled_at, session_id: body.session_id },
            });
          }
          return hub.withInputPeer(directPeer, () => hub.atomic(() => {
            if (route === 'PUT /tasks/:id/permission-rules'||route==='POST /approvals/:id/mcp-consent'||route==='GET /approvals/:id/mcp-consent')
              return hub.withConnectorIdentity(connectorAuthority.identity(),()=>directApi());
            if (!connectorUserInput(req.method!, workspaceUrl.pathname) || isNoteInput(req.method!, workspaceUrl.pathname, body, hub))
              return directApi();
            const scopes=connectorInputScopes(req.method!,workspaceUrl.pathname,body);
            const grant = scopes.length ? connectorAuthority.issue({ workspaceId: directWorkspace.id, requestId: randomUUID(),scopes }) : undefined;
            const result = hub.withConnectorIdentity(connectorAuthority.identity(),()=>hub.withConnectorContext(grant ? { ...grant, sourcePeerId: directPeer } : null,
              () => directApi()));
            if (grant && result.status >= 400) connectorAuthority.revoke(grant.capability);
            return result;
          }));
        };
        const operationId=req.headers['x-desk-operation-id'];
        const result=(route==='POST /tasks/:id/messages'||route==='POST /tasks/:id/async-answers'||route==='POST /tasks/:id/context-fork'||route==='POST /approvals/:id/mcp-consent')&&typeof operationId==='string'&&directPeer
          ?messageReceipt(hub,directPeer,operationId,workspaceUrl.pathname,body,perform):perform();
        return send(res, result.status, result.body);
      }
      if (localAuthorityId && req.method === 'GET' && url.pathname === '/api/state') {
        const remote=await workspaces.read(localAuthorityId,'/state').catch(()=>{throw new HttpError(503,'로컬 작업공간 연결이 끊겼습니다');});
        return send(res,remote.status,remote.status===200?{...remote.body,client:{local},...(local&&{access:access.view()})}:remote.body);
      }
      if (localAuthorityId && req.method === 'POST' && route === 'POST /channels/:id/refresh') {
        const reply=await workspaces.trustedCall(localAuthorityId,`/v1/channel-refresh/${encodeURIComponent(id)}`,{});
        return send(res,reply.status,reply.body);
      }
      if (localAuthorityId && req.method === 'GET' && url.pathname === '/api/stream') {
        let opened=false;
        const pending:HubMessage[]=[];
        const onAccess=(message:HubMessage)=>{
          if(!local || message.type!=='access' || res.destroyed)return;
          if(!opened){pending.push(message);return;}
          res.write(`data: ${JSON.stringify(message)}\n\n`);
        };
        const leave=client.kind==='device'?access.connect(client.device.id,ipOf(req),()=>res.end()):()=>{};
        hub.bus.on('message',onAccess);
        res.on('close',()=>{hub.bus.off('message',onAccess);leave();});
        return await workspaces.proxy(localAuthorityId,'/stream',req,res,()=>{
          opened=true;
          for(const message of pending)onAccess(message);
          pending.length=0;
        });
      }
      switch (route) {
        case 'POST /channels/:id/refresh':
          return send(res, 200, await hub.channels.refresh(id));
        case 'GET /state':
          return send(res, 200, { ...hub.state(), client: { local }, ...(local && { access: access.view() }) });
        case 'GET /access': {
          permissions.require('readAccess');
          const urls = access.urls();
          return send(res, 200, { urls: await Promise.all(urls.map(async (u) => ({ url: u, qr: await access.qrSvg(u) }))), ...access.view() });
        }
        case 'POST /access-requests/:id': {
          permissions.require('approveAccess');
          if (!access.answer(id, (await readJson(req)).allow === true)) {
            // Its card goes from every screen of this Mac.
            access.onChange();
            throw new HttpError(404, '이미 처리했거나 만료된 요청입니다. 그 기기에서 다시 요청해 주세요.');
          }
          return send(res, 200, access.view());
        }
        case 'POST /access-token': {
          permissions.require('token');
          access.rotateToken();
          return send(res, 200, { ok: true });
        }
        case 'PATCH /devices/:id': {
          permissions.require('device');
          if (!access.renameDevice(id, (await readJson(req)).name)) throw new HttpError(404, '없는 기기입니다');
          return send(res, 200, access.view());
        }
        case 'DELETE /devices/:id': {
          permissions.require('removeDevice');
          if (!access.removeDevice(id)) throw new HttpError(404, '없는 기기입니다');
          return send(res, 200, access.view());
        }
        case 'GET /stream': {
          res.writeHead(200, {
            'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive',
          });
          res.write(': connected\n\n');
          // Who asks to connect and from where is for this Mac's pages only.
          const onMessage = (m: HubMessage) => { if (local || m.type !== 'access') res.write(`data: ${JSON.stringify(m)}\n\n`); };
          const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
          hub.bus.on('message', onMessage);
          // A device's open pages, counted for the Mac's device list and closed when it is cut off.
          const leave = client.kind === 'device' ? access.connect(client.device.id, ipOf(req), () => res.end()) : () => {};
          req.on('close', () => { clearInterval(ping); hub.bus.off('message', onMessage); leave(); });
          return;
        }
        case 'GET /runner-usage': {
          if (!sameOrigin(req) || req.headers['sec-fetch-site'] === 'cross-site')
            throw new HttpError(403, '다른 사이트에서 보낸 요청은 받지 않습니다');
          res.setHeader('cache-control', 'no-store');
          const controller = new AbortController();
          res.on('close', () => controller.abort());
          const query = usageQuery(url.searchParams);
          const source = url.searchParams.get('source');
          const sendUsage = (result: unknown) => {
            if (res.destroyed) return;
            if (!access.identify(req)) throw new HttpError(401, '접속 권한이 만료되었습니다');
            send(res, 200, result);
          };
          if (client.kind === 'device') res.on('close', access.connect(client.device.id, ipOf(req), () => res.destroy()));
          if (!query) {
            if (source !== null) {
              if (source === localAuthorityId) throw new HttpError(404, '등록되지 않은 공유 러너입니다');
              return sendUsage((await workspaces.runnerUsageTargets(source, controller.signal)).map(target => ({ ...target, source })));
            }
            const localTargets = localAuthorityId
              ? await workspaces.runnerUsageTargets(localAuthorityId, controller.signal)
              : hub.remotes.usageTargets(true);
            const sharedTargets = workspaces.list().filter(link => link.id !== localAuthorityId)
              .map(link => ({ id: 'default', label: link.name, source: link.id }));
            return sendUsage([...(localTargets.length ? localTargets : [{ id: 'local', label: '이 Mac' }]), ...sharedTargets]);
          }
          if (source !== null) {
            if (source === localAuthorityId) throw new HttpError(404, '등록되지 않은 공유 러너입니다');
            return sendUsage(await workspaces.runnerUsage(source, query, controller.signal));
          }
          return sendUsage(localAuthorityId
            ? await workspaces.runnerUsage(localAuthorityId, query, controller.signal)
            : await workspaceUsage(hub.remotes, true, query));
        }
        case 'GET /usage':
          // `refresh=1`: read again now instead of reusing the last minute's reading.
          // `engine`: that engine only, so a client can show each as it arrives.
          {
            const refresh = url.searchParams.get('refresh') === '1';
            const engine = url.searchParams.get('engine');
            if (!engine) return send(res, 200, await readUsage(refresh));
            if (!(ENGINES as string[]).includes(engine)) throw new HttpError(400, `알 수 없는 엔진입니다: ${engine}`);
            return send(res, 200, await readEngineUsage(engine as EngineName, refresh));
          }
        case 'POST /uploads': {
          if (!/^application\/octet-stream\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'application/octet-stream 본문만 받습니다');
          const name = url.searchParams.get('name') ?? '';
          return send(res, 201, { path: url.searchParams.get('image') === '1' ? await saveImageUpload(req, uploadsDir) : await saveUpload(req, uploadsDir, name) });
        }
        case 'GET /uploads': {
          const image = await readImageUpload(uploadsDir, url.searchParams.get('path') ?? '');
          res.writeHead(200, { 'content-type': image.type, 'content-length': image.bytes.length, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' });
          return void res.end(image.bytes);
        }
        case 'POST /open': {
          permissions.require('open');
          if (!localOrigin(req.headers.origin)) throw new HttpError(403, 'forbidden');
          const b = await readJson(req);
          if (typeof b.href !== 'string' || !b.href) throw new HttpError(400, 'href is required');
          if (typeof b.task_id === 'string' && !/^(akb|lectern):/i.test(b.href) && workspaces.legacyOwner('task', b.task_id)) throw new HttpError(409, '다른 기기에 있는 파일입니다. 해당 기기에서 열어 주세요');
          const location = await locate(b.href, typeof b.task_id === 'string' ? b.task_id : undefined);
          const target: LinkTarget = location.kind === 'url' ? location : { kind: 'file', path: location.path, reveal: location.reveal };
          if (process.platform === 'darwin' && located(location) && fileApps.linked(location)) await fileApps.open(location, 'primary');
          else await (options.openTarget ?? openTarget)(target);
          return send(res, 200, { ok: true, ...target });
        }
        default:
          throw new HttpError(404, `no route for ${route}`);
      }
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500 || res.headersSent) console.error(err);
      // A file already being sent cannot turn into an error reply; cut it short instead.
      if (res.headersSent) return void res.destroy();
      send(res, status, { error: err instanceof Error ? err.message : String(err), ...(err instanceof DocumentPermissionError?{code:err.code,path:err.path}:{}) });
    }
  };
  // A request that fails in an unforeseen way ends alone; unhandled, it would end the hub for everyone.
  const server = createServer((req, res) => void handle(req, res).catch(error => {
    console.error(error);
    if (res.headersSent) res.destroy(); else send(res, 500, { error: '요청을 처리하지 못했습니다' });
  }));
  server.on('listening', () => {
    if(!localAuthorityId)hub.channels.start();
    const address = server.address();
    if (directWorkspace && address && typeof address !== 'string') {
      const ipv6 = address.address === '::1';
      const origin = `http://${ipv6 ? '[::1]' : '127.0.0.1'}:${address.port}`;
      hub.ipv6DeskMcpUrl = ipv6 ? `${origin}/mcp` : undefined;
      hub.connectorMcpUrl = `${origin}/v1/connector-mcp`;
      directTimer = setInterval(pollDirect, 100); directTimer.unref();
    }
  });
  server.on('close', () => { library?.close(); collaboration.close(); updates.close(); closingConnectors = true; clearInterval(directTimer); directWorkspace?.connectorBroker?.close(); connectorAuthority.close(); connectors.close(); hub.channels.stop(); diagrams.close(); void diagramBrowser.close(); void previews.close(); void workspaces.close(); });
  return server;
}
