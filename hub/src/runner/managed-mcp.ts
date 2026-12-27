import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalInput } from '../../../shared/permissions.ts';
import type { SharedWorkspace } from '../shared-workspace.ts';
import { DESK_TOOL_NAMES } from '../mcp.ts';

/** Only the engine child receives this workspace-scoped MCP connection. */
export interface RunnerMcp {
  url: string;
  sessionCredential?: string;
  workspaceId?: string;
  token?: string;
}

const SERVER = 'agent-desk-runtime';
const SESSION_ENV = 'AGENT_DESK_SESSION_CREDENTIAL';
const AUTH_ENV = 'AGENT_DESK_RUNNER_MCP_AUTH';
const CREDENTIAL_FILE = 'engine-mcp-credential.json';

/** A dedicated peer survives restarts; a revoked or altered credential fails closed. */
export function sharedRunnerMcp(workspace: SharedWorkspace, dir: string, port: number): RunnerMcp {
  const path = join(dir, CREDENTIAL_FILE);
  let credential: { workspaceId: string; peerId: string; token: string };
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid()))
      throw new Error('엔진 MCP 인증 파일 권한이 올바르지 않습니다');
    try { credential = JSON.parse(readFileSync(path, 'utf8')); }
    catch { throw new Error('엔진 MCP 인증 파일 형식이 잘못되었습니다'); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const peer = workspace.grant('agent-desk-runtime',true);
    credential = { workspaceId: peer.workspace_id, peerId: peer.id, token: peer.token };
    try { writeFileSync(path, JSON.stringify(credential), { mode: 0o600, flag: 'wx' }); }
    catch (writeError) { workspace.revoke(peer.id); throw writeError; }
  }
  if(credential?.workspaceId===workspace.id && typeof credential.peerId==='string' && typeof credential.token==='string') workspace.adoptRuntime(credential.peerId,credential.token);
  if (!credential || typeof credential.workspaceId !== 'string' || typeof credential.peerId !== 'string'
    || typeof credential.token !== 'string' || credential.workspaceId !== workspace.id
    || !/^[A-Za-z0-9_-]{32,256}$/.test(credential.token)
    || workspace.authenticate(credential.token,true) !== credential.peerId)
    throw new Error('엔진 MCP 인증이 현재 작업공간과 일치하지 않거나 취소되었습니다');
  return { url: `http://127.0.0.1:${port}/v1/mcp`, workspaceId: workspace.id, token: credential.token };
}

const CONNECTOR_SERVER = 'agent-desk-connections';
const CONNECTOR_AUTH_ENV = 'AGENT_DESK_CONNECTOR_MCP_AUTH';
const CONNECTOR_TOOLS = ['desk_connector_list', 'desk_connector_tools', 'desk_connector_read'];
type ConnectorMcp = {url:string;token:string};

/** Config flags contain endpoint and environment variable names, never bearer values. */
export function codexMcpProcess(mcp?: RunnerMcp, connector?: ConnectorMcp): { args: string[]; env: NodeJS.ProcessEnv; managedServers: Map<string,Record<string,unknown>> } {
  const args = ['app-server'];
  const managedServers = new Map<string,Record<string,unknown>>();
  const env = { ...process.env };
  delete env[SESSION_ENV]; delete env[AUTH_ENV]; delete env[CONNECTOR_AUTH_ENV];
  const add = (name:string, url:string, tools:readonly string[], auth?:{name:string;token:string;workspaceId?:string}) => {
    const key = `mcp_servers.${name}`;
    args.push('-c', `${key}.url=${JSON.stringify(url)}`, '-c', `${key}.enabled=true`,
      '-c', `${key}.enabled_tools=${JSON.stringify(tools)}`, '-c', `${key}.disabled_tools=[]`);
    const fields:Record<string,unknown>={url,enabled:true,enabled_tools:[...tools],disabled_tools:[]};
    managedServers.set(name,fields);
    const envHeaders:Record<string,string>={};
    const headers: string[] = [];
    if (name === SERVER && mcp?.sessionCredential) {
      env[SESSION_ENV] = mcp.sessionCredential;
      envHeaders['x-desk-session']=SESSION_ENV;
      headers.push(`"x-desk-session"=${JSON.stringify(SESSION_ENV)}`);
    }
    if (auth) {
      env[auth.name] = `Bearer ${auth.token}`;
      envHeaders.Authorization=auth.name;
      if(auth.workspaceId)fields.http_headers={'x-workspace-id':auth.workspaceId};
      headers.push(`Authorization=${JSON.stringify(auth.name)}`);
      if (auth.workspaceId) args.push('-c', `${key}.http_headers={"x-workspace-id"=${JSON.stringify(auth.workspaceId)}}`);
    }
    if(headers.length)fields.env_http_headers=envHeaders;
    if (headers.length) args.push('-c',`${key}.env_http_headers={${headers.join(',')}}`);
  };
  if (mcp) {
    if (mcp.token && !mcp.workspaceId) throw new Error('인증된 엔진 MCP에는 작업공간 ID가 필요합니다');
    add(SERVER,mcp.url,DESK_TOOL_NAMES,mcp.token ? {name:AUTH_ENV,token:mcp.token,workspaceId:mcp.workspaceId} : undefined);
  }
  if (connector) add(CONNECTOR_SERVER,connector.url,CONNECTOR_TOOLS,{name:CONNECTOR_AUTH_ENV,token:connector.token});
  return { args, env, managedServers };
}

/** Claude expands placeholders using only this engine child's environment. */
export function claudeMcpOptions(mcp?: RunnerMcp, connector?: ConnectorMcp) {
  if (mcp?.token && !mcp.workspaceId) throw new Error('인증된 엔진 MCP에는 작업공간 ID가 필요합니다');
  const mcpServers:Record<string,{type:'http';url:string;headers?:Record<string,string>}> = {};
  const env = {...process.env};
  delete env[SESSION_ENV]; delete env[AUTH_ENV]; delete env[CONNECTOR_AUTH_ENV];
  if (mcp) {
    mcpServers[SERVER] = {type:'http',url:mcp.url,...(mcp.token ? {headers:{
      Authorization:'${' + AUTH_ENV + '}', 'x-workspace-id':mcp.workspaceId!,
    }} : {})};
    if (mcp.sessionCredential) {
      env[SESSION_ENV] = mcp.sessionCredential;
      mcpServers[SERVER].headers = {...mcpServers[SERVER].headers,'x-desk-session':'${'+SESSION_ENV+'}'};
    }
    if (mcp.token) env[AUTH_ENV] = `Bearer ${mcp.token}`;
  }
  if (connector) {
    mcpServers[CONNECTOR_SERVER] = {type:'http',url:connector.url,headers:{Authorization:'${' + CONNECTOR_AUTH_ENV + '}'}};
    env[CONNECTOR_AUTH_ENV] = `Bearer ${connector.token}`;
  }
  return {mcpServers,env};
}

export interface AcpHttpMcpServer {
  type: 'http';
  name: string;
  url: string;
  headers: { name: string; value: string }[];
}

/** ACP session/new, session/resume, and session/fork HTTP MCP server definitions for agy. */
export function agyMcpServers(mcp?: RunnerMcp, connector?: ConnectorMcp): AcpHttpMcpServer[] {
  if (mcp?.token && !mcp.workspaceId) throw new Error('인증된 엔진 MCP에는 작업공간 ID가 필요합니다');
  const servers: AcpHttpMcpServer[] = [];
  if (mcp) {
    const headers: { name: string; value: string }[] = [];
    if (mcp.token) {
      headers.push({ name: 'Authorization', value: `Bearer ${mcp.token}` });
      headers.push({ name: 'x-workspace-id', value: mcp.workspaceId! });
    }
    if (mcp.sessionCredential) headers.push({ name: 'x-desk-session', value: mcp.sessionCredential });
    servers.push({ type: 'http', name: SERVER, url: mcp.url, headers });
  }
  if (connector) {
    servers.push({
      type: 'http', name: CONNECTOR_SERVER, url: connector.url,
      headers: [{ name: 'Authorization', value: `Bearer ${connector.token}` }],
    });
  }
  return servers;
}

/** Match the effective config to the exact connection injected into this engine process. */
export function codexDeskRegistrations(result: any, mcp?: RunnerMcp, connector?: ConnectorMcp) {
  const registrations = new Map<string, {source:'desk';sourceId:string;target:unknown;environmentId:string|null}>();
  const {managedServers:expected} = codexMcpProcess(mcp, connector);
  for(const [name, fields] of expected) {
    const actual=result?.config?.mcp_servers?.[name];
    if(!actual || (actual.environment_id!=null&&typeof actual.environment_id!=='string') || Object.entries(fields).some(([field,value])=>(actual[field]===undefined||canonicalInput(actual[field])!==canonicalInput(value))))continue;
    registrations.set(name,{source:'desk',sourceId:name,environmentId:actual.environment_id??null,target:{url:new URL(String(fields.url)).href,environmentId:actual.environment_id??null,
      ...(name===SERVER&&mcp?.workspaceId?{workspaceId:mcp.workspaceId}:{})}});
  }
  return registrations;
}
