/** A runner-attested registration, never a model/tool-supplied identity or URL. */
export interface McpRegistration {
  key: string;
  generation: number;
  fingerprint: string;
  name: string;
  target?: string;
  legacyConnection?:string;
  source: 'user' | 'project' | 'plugin' | 'desk';
}
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const digest=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
/** Return only the fields that may cross the runner/hub boundary. No config or credentials. */
export function mcpRegistration(value:unknown):McpRegistration|undefined {
  if(!object(value)||!digest(value.key)||!digest(value.fingerprint)||!Number.isSafeInteger(value.generation)||Number(value.generation)<1||
    typeof value.name!=='string'||!value.name||value.name.length>200||/[\x00-\x1f\x7f]/.test(value.name)||
    !['user','project','plugin','desk'].includes(String(value.source)))return;
  if(value.target!==undefined&&(typeof value.target!=='string'||value.target.length>300||/[\x00-\x1f\x7f]/.test(value.target)))return;
  if(value.legacyConnection!==undefined&&(typeof value.legacyConnection!=='string'||!/^claude:mcp:sha256:[a-f0-9]{64}$/.test(value.legacyConnection)))return;
  return {...(value.target?{target:value.target as string}:{}),...(value.legacyConnection?{legacyConnection:value.legacyConnection as string}:{}),key:value.key,generation:value.generation as number,fingerprint:value.fingerprint,name:value.name,source:value.source as McpRegistration['source']};
}

/** Why a request passed without its own click: the connection was already approved for #auto.
 * Codex names only the server on its cards, so the tool is recorded here. */
export interface McpConsentGrant {
  name:string;
  source:McpRegistration['source'];
  generation:number;
  tool?:string;
}
/** Codex and Claude name MCP tools mcp__server…; AGY sends one generic call. */
export const isMcpToolName=(name:string)=>name.startsWith('mcp__')||name==='call_mcp_tool';

/** Owner-hub review snapshot. Rule inputs are already private digests. */
export interface McpConnectionReview {
  registration:McpRegistration;
  rulesRevision:string;
  rules:import('./permissions.ts').PermissionRule[];
  state:'required'|'approved'|'stale'|'conflict';
}
export interface McpConsentConfirmation {
  registration:McpRegistration;
  rulesRevision:string;
}
