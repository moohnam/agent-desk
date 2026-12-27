import {createHash} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {canonicalInput,permissionRequest} from '../../../shared/permissions.ts';
import type {McpObserver} from './mcp-registration.ts';
import type {PermissionRequest} from '../../../shared/permissions.ts';
/** The public elicitation contract has no authenticated native-approval discriminator.
 * External MCP servers may forward codex_approval_kind, tool_name and tool_params too.
 * These fields are display hints only, never evidence for a Whitelist grant. */
export function codexToolPermission(p:Record<string,unknown>):PermissionRequest {
 const meta=p._meta;
 const resemblesApproval=!!meta&&typeof meta==='object'&&!Array.isArray(meta)
  &&(meta as Record<string,unknown>).codex_approval_kind==='mcp_tool_call';
 return {version:1,engine:'codex',method:'mcpServer/elicitation/request',kind:'tool',lifetime:'once',supported:false,
  reasonCode:resemblesApproval?'unverified_tool_approval':'user_input',
  reason:resemblesApproval?'실제 도구 실행 승인과 외부 서버의 확인 요청을 구분할 정보가 없어 직접 확인이 필요합니다':'사용자 정보 입력 요청은 규칙으로 대신 답하지 않습니다'};
}

const object=(v:unknown):v is Record<string,any>=>!!v&&typeof v==='object'&&!Array.isArray(v);
/** Codex fills an omitted environment_id with its reserved `local` executor in config/read. */
export const codexLocalEnvironment=(id:unknown)=>id==null||id==='local';
/** Codex offers to remember an approval itself; Desk never accepts that offer, so it is not a sensitive hint. */
const persistOffer=(v:unknown)=>{const known=(x:unknown)=>x==='session'||x==='always';return Array.isArray(v)?v.length>0&&v.every(known):known(v);};
/** Metadata is trusted by user policy, not claimed to be a cryptographic engine discriminator. */
export async function verifiedCodexToolPermission(p:Record<string,any>,context:{threadId:string;turnId:string;child?:boolean;cwd:string;items:Record<string,any>[];inventory:Record<string,any>[];observer:McpObserver;direct?:Map<string,{source:'user'|'project'|'desk';sourceId:string;target:unknown}>}):Promise<PermissionRequest>{
 const fallback=codexToolPermission(p),meta=p._meta,schema=p.requestedSchema;
 if(p.threadId!==context.threadId||p.turnId!==context.turnId||p.mode!=='form'||p.url||
   !object(meta)||meta.codex_approval_kind!=='mcp_tool_call'||typeof meta.tool_name!=='string'||
   'persist' in meta&&!persistOffer(meta.persist)||'tool_title' in meta&&typeof meta.tool_title!=='string'||
   Object.keys(meta).some(k=>!['codex_approval_kind','persist','tool_name','tool_title','tool_description','tool_params','tool_params_display'].includes(k))||
   !object(schema)||schema.type!=='object'||!object(schema.properties)||Object.keys(schema.properties).length||
   schema.required!==undefined&&(!Array.isArray(schema.required)||schema.required.length)||
   Object.keys(schema).some(k=>!['type','properties','required','additionalProperties'].includes(k)))return fallback;
 const candidates=context.items.filter(i=>i.server===p.serverName&&i.tool===meta.tool_name&&
   (i.environmentId??null)===(p.environmentId??null)&&i.status==='inProgress');
 if(candidates.length!==1)return {...fallback,reason:'현재 실행 중인 도구 요청을 하나로 확인할 수 없습니다'};
 const item=candidates[0],servers=context.inventory.filter(s=>s.name===p.serverName&&(s.environmentId??null)===(p.environmentId??null)&&(s.pluginId??null)===(item.pluginId??null));
 if(servers.length!==1)return {...fallback,reason:'현재 MCP 등록을 하나로 확인할 수 없습니다'};
 const server=servers[0];
 if(server.runtimeStatus!=='connected'||!object(server.tools)||!object(server.tools[item.tool]))return fallback;
 if(['agent-desk-runtime','agent-desk-connections'].includes(server.name) &&
   (server.pluginId!=null||context.direct?.get(server.name)?.source!=='desk'))return fallback;
 if(server.pluginId!=null&&(typeof server.pluginId!=='string'||!server.pluginId))return fallback;
 // All original arguments come from item/started, never the display-only tool_params.
 let input:unknown;try{input=JSON.parse(canonicalInput(item.arguments));}catch{return fallback;}
 const direct=server.pluginId?undefined:context.direct?.get(server.name);
 // Config registrations are thread-wide (null); Codex scopes plugin registrations to its own `local` executor.
 if(server.pluginId?!codexLocalEnvironment(server.environmentId):server.environmentId!=null)return {...fallback,reason:'다른 실행 환경이 등록한 MCP라 직접 확인이 필요합니다'};
 // Codex does not report which program a stdio plugin runs, so its consent could cover a different one.
 if(server.pluginId&&(typeof server.httpUrl!=='string'||!server.httpUrl))return {...fallback,reason:'플러그인이 실행하는 프로그램을 확인할 수 없어 직접 확인이 필요합니다'};
 const applied=direct&&object(direct.target)?direct.target:undefined;
 if(direct){
  const origin=(v:unknown)=>{if(v==null)return null;try{return new URL(String(v)).origin;}catch{return undefined;}};
  const expected=origin(applied?.url);
  const sameUrl=()=>{try{return new URL(server.httpUrl).href===new URL(applied!.url).href;}catch{return false;}};
  // A sub-agent role can override the session's servers, so only its reported URL proves the connection.
  if(expected===undefined||expected!==origin(server.httpOrigin)||(server.httpUrl!=null||context.child)&&!sameUrl())return {...fallback,reason:'적용한 MCP 주소와 실제 연결 주소가 일치하지 않습니다'};
 }
 if(!server.pluginId&&!direct)return {...fallback,reason:'실제 적용한 MCP 등록 출처를 확인할 수 없습니다'};
 const identity={engine:'codex',name:server.name,sourceId:server.pluginId??direct!.sourceId,source:server.pluginId?'plugin':direct!.source,
  // Codex runs these in the session directory, where the same command can start another program.
  ...(typeof applied?.command==='string'&&!(typeof applied.cwd==='string'&&isAbsolute(applied.cwd))?{cwd:context.cwd}:{})};
 const hash=(v:unknown)=>createHash('sha256').update(canonicalInput(v)).digest('hex');
 const key=hash(identity),fingerprint=hash({identity,target:direct?.target??{httpOrigin:server.httpOrigin??null,httpUrl:server.httpUrl}});
 try{
  let target:string|undefined;
  const details=direct?.target;
  if(object(details)&&typeof details.command==='string')target='실행 프로그램 '+details.command+' (실행 인자 원문 비공개)';
  else {const endpoint=object(details)?details.url:server.httpOrigin;if(typeof endpoint==='string'){try{target='HTTP '+new URL(endpoint).origin}catch{/* Unsupported description stays absent. */}}}
  if(target)target=target.replace(/[\x00-\x1f\x7f]/g,'').slice(0,300);
  const mcp=await context.observer.observe(key,{name:server.name,source:server.pluginId?'plugin':direct!.source,fingerprint,...(target?{target}:{})});
  return permissionRequest({version:1,engine:'codex',method:'mcpServer/elicitation/request',kind:'tool',lifetime:'once',supported:true,
    toolUseId:item.id,tool:item.tool,input,connection:'codex:mcp:'+mcp.key,mcp})??fallback;
 }catch{return {...fallback,reason:'MCP 등록이 변경됐거나 현재 연결을 확인할 수 없습니다'};}
}

/** Keep native permission policy intact while passing the exact direct registration to thread/start. */
export function codexDirectRegistrations(result:unknown){
 const direct=new Map<string,{source:'user'|'project'|'desk';sourceId:string;target:unknown}>();
 if(!object(result)||!object(result.config)||!object(result.config.mcp_servers)||!object(result.origins))return {direct,config:undefined};
 const clean=(v:any):any=>Array.isArray(v)?v.map(clean):object(v)?Object.fromEntries(Object.entries(v).filter(([,x])=>x!==null&&x!==undefined).map(([k,x])=>[k,clean(x)])):v;
 const servers=clean(result.config.mcp_servers);
 for(const [name,settings] of Object.entries(servers)){
  if(!object(settings)||!codexLocalEnvironment(settings.environment_id))continue;
  const field=typeof settings.command==='string'?'command':typeof settings.url==='string'?'url':undefined;
  if(!field)continue;
  const origin=result.origins[`mcp_servers.${name}.${field}`]?.name;
  if(!object(origin))continue;
  const source=origin.type==='user'?'user':origin.type==='project'?'project':undefined;
  if(!source||source==='project'&&typeof origin.file!=='string')continue;
  let endpoint=settings.url;
  if(field==='url'){try{endpoint=new URL(settings.url).href;}catch{continue;}}
  // Separate authentication settings are excluded; URL query changes still require confirmation.
  const target=field==='command'?{command:settings.command,args:settings.args??[],cwd:settings.cwd??null}:{url:endpoint};
  direct.set(name,{source,sourceId:source==='user'?'user':origin.file,target});
 }
 return {direct,config:{mcp_servers:servers}};
}
