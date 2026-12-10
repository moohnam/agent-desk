import {createHash} from 'node:crypto';
import {canonicalInput,permissionRequest,type PermissionRequest} from '../../../shared/permissions.ts';

interface ToolContext {
  toolName:string; input:Record<string,unknown>; toolUseId:string;
  mcpServer?:{name:string;source:string}; agentID?:string; contextVerified:boolean;
  blockedPath?:string; suppressAlwaysAllowRule?:boolean; matchedAskRule?:unknown; defaultToNo?:boolean;
  signal:AbortSignal;
}
interface ToolOptions { excludedUrls:string[]; timeoutMs?:number; observer?:import('./mcp-registration.ts').McpObserver; cwd?:string; sdkNames?:string[] }
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const sources=new Set(['user','project','local','dynamic','managed','enterprise','plugin','sdk']);
const deskServers=new Set(['agent-desk-runtime','agent-desk-connections']);

/** Query the live CLI inventory; never derive a connection identity from model-provided names. */
export async function claudeToolPermission(context:ToolContext,status:()=>Promise<unknown>,options:ToolOptions):Promise<PermissionRequest> {
  const base={version:1 as const,engine:'claude',method:'claude.'+context.toolName,kind:'tool' as const,lifetime:'once' as const,toolUseId:context.toolUseId};
  const no=(reasonCode:string,reason:string):PermissionRequest=>({...base,supported:false,reasonCode,reason});
  if(context.matchedAskRule||context.defaultToNo||context.suppressAlwaysAllowRule||context.blockedPath)
    return no('engine_requires_human','엔진이 추가 사용자 확인을 요구한 도구입니다');
  if(context.agentID||!context.contextVerified)return no('tool_context_unverified','실제 도구 호출 문맥을 확인할 수 없습니다');
  const provenance=context.mcpServer;
  if(!provenance||!sources.has(provenance.source)||!provenance.name)
    return no('tool_connection_unverified','엔진이 검증 가능한 MCP 출처를 제공하지 않았습니다');
  if(deskServers.has(provenance.name))return no('tool_desk_authority','데스크 질문과 외부 연결 권한은 별도 확인이 필요합니다');
  let input:unknown;
  try{input=JSON.parse(canonicalInput(context.input));}catch{return no('tool_input_invalid','도구 입력 전체를 정확히 비교할 수 없습니다');}
  let timer:ReturnType<typeof setTimeout>|undefined,abort:(()=>void)|undefined;
  let inventory:unknown;
  try {
    inventory=await Promise.race([
      Promise.resolve().then(()=>status()),
      new Promise<never>((_,reject)=>{
        abort=()=>reject(Error('cancelled'));
        if(context.signal.aborted){abort();return;}
        context.signal.addEventListener('abort',abort,{once:true});
        timer=setTimeout(()=>reject(Error('timeout')),options.timeoutMs??2000);
      }),
    ]);
  }catch{return no(context.signal.aborted?'tool_cancelled':'tool_inventory_unavailable','MCP 연결 상태를 확인하지 못했습니다');}
  finally{if(timer)clearTimeout(timer);if(abort)context.signal.removeEventListener('abort',abort);}
  if(context.signal.aborted)return no('tool_cancelled','취소된 도구 요청입니다');
  if(!Array.isArray(inventory))return no('tool_inventory_invalid','MCP 도구 목록 형식이 올바르지 않습니다');
  const named=inventory.filter(s=>object(s)&&s.name===provenance.name);
  if(named.length!==1)return no('tool_connection_ambiguous','MCP 연결을 하나로 식별할 수 없습니다');
  const server=named[0];
  if(server.status!=='connected'||server.source!==provenance.source||!Array.isArray(server.tools))
    return no('tool_connection_unverified','현재 연결과 도구 요청의 출처가 일치하지 않습니다');
  // Count across all registrations: sanitization/collision must never choose a different tool.
  const matches=inventory.flatMap(s=>object(s)&&Array.isArray(s.tools)?s.tools.filter(t=>object(t)&&typeof t.name==='string'&&context.toolName===`mcp__${s.name}__${t.name}`).map(t=>({server:s,tool:t})):[]);
  if(matches.length!==1||matches[0].server!==server)return no('tool_inventory_mismatch','요청한 도구를 실제 MCP 목록에서 정확히 식별할 수 없습니다');
  const config=server.config;
  if(!object(config)||!['http','sse'].includes(String(config.type))||typeof config.url!=='string')
    return no('tool_connection_unverified','HTTP 또는 SSE 주소로 연결을 확인할 수 있는 MCP만 지원합니다');
  let url:URL;
  try{url=new URL(config.url);}catch{return no('tool_connection_invalid','MCP 주소를 확인할 수 없습니다');}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||options.excludedUrls.some(u=>{try{return new URL(u).href===url.href;}catch{return true;}}))
    return no('tool_connection_excluded','이 MCP 연결은 일반 도구 규칙으로 승인할 수 없습니다');
  let fingerprint:string;
  // Whitelist identifies a connection, not its current external account or credentials.
  try{fingerprint=createHash('sha256').update(canonicalInput({name:server.name,source:server.source,transport:config.type,url:url.href})).digest('hex');}
  catch{return no('tool_connection_invalid','MCP 연결 설정을 정확히 비교할 수 없습니다');}
  // Only the endpoint digest leaves this process. Authentication is never read or hashed here.
  if(options.observer){
    if(provenance.source==='plugin')return no('tool_connection_unverified','플러그인 제공자의 등록 식별자를 확인할 수 없어 직접 승인이 필요합니다');
    const source=provenance.source==='user'||provenance.source==='sdk'&&options.sdkNames?.includes(provenance.name)?'user':['project','local'].includes(provenance.source)?'project':undefined;
    if(!source||source==='project'&&!options.cwd)return no('tool_connection_unverified','지속적으로 식별할 수 있는 등록 출처가 아닙니다');
    const key=createHash('sha256').update(canonicalInput({engine:'claude',source,sourceId:source==='project'?options.cwd:source,name:provenance.name})).digest('hex');
    try{
      const mcp=await options.observer.observe(key,{name:provenance.name,source,fingerprint:createHash('sha256').update(canonicalInput({name:server.name,source,transport:config.type,url:url.href})).digest('hex'),target:String(config.type).toUpperCase()+' '+url.origin,legacyConnection:'claude:mcp:sha256:'+fingerprint});
      return permissionRequest({...base,supported:true,connection:'claude:mcp:'+mcp.key,tool:matches[0].tool.name,input,mcp})??no('tool_input_invalid','도구 승인 정보를 검증하지 못했습니다');
    }catch{return no('tool_connection_unverified','MCP 등록이 변경되어 다시 확인해야 합니다');}
  }
  return permissionRequest({...base,supported:true,connection:'claude:mcp:sha256:'+fingerprint,tool:matches[0].tool.name,input})??no('tool_input_invalid','도구 승인 정보를 검증하지 못했습니다');
}
