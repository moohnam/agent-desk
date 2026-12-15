import {mcpRegistration,type McpRegistration} from './mcp-consent.ts';
/** Desk rules describe grants, never engine-native configuration. */
export type PermissionKind = 'command' | 'file' | 'tool' | 'turn';
export type PermissionAction = 'read' | 'write' | 'delete';
export interface PermissionTarget { path: string; action: PermissionAction; tree?: boolean }
export interface PermissionRequest {
  version: 1; engine: string; method: string; supported: boolean; reason?: string; reasonCode?: string;
  kind: PermissionKind; lifetime: 'once' | 'turn'; cwd?: string; command?: string[];
  targets?: PermissionTarget[]; connection?: string; tool?: string; input?: unknown; inputDigest?: string;
  toolUseId?: string;
  /** Only an adapter with a verified pre-execution gate may attach this evidence. */
  mcp?: McpRegistration;
}
export interface PermissionRule {
  id: string; scope: 'thread' | 'project' | 'hub'; scopeId: string;
  engines: '*' | string[]; kind: PermissionKind; runnerId: string;
  target: string; match: 'exact' | 'arguments' | 'prefix' | 'tree' | 'inputs' | 'connection';
  cwd?: string; action?: PermissionAction; connection?: string; input?: unknown; inputDigest?: string;
}
export interface PermissionRules { revision: string; items: PermissionRule[] }
export interface PermissionView extends PermissionRules { taskId: string; projectId: string; runnerId: string | null; cwd: string | null }
export interface PermissionProof { rules: PermissionRule[]; revision: string; at: string }
/** Even unused tool inputs must not enter a durable transport queue. */
export function permissionRulesContainInput(value:unknown):boolean {
  if(!value||typeof value!=='object'||!Array.isArray((value as PermissionRules).items))return false;
  return (value as PermissionRules).items.some(rule=>!!rule&&typeof rule==='object'&&rule.kind==='tool'&&Object.hasOwn(rule,'input'));
}
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
/** A deliberately small simple-command grammar. Shell operators, quoting and expansion ask a human. */
export function simpleCommand(value:unknown):string[]|undefined {
  if(typeof value!=='string'||value.length>8192||!value.trim()||!/^[a-zA-Z0-9_./:@%+,=\- \t]+$/.test(value))return;
  const args=value.trim().split(/[ \t]+/);
  if(args[0].includes('=')||args.some(a=>a==='..'))return;
  return args;
}
export function canonicalInput(value:unknown):string {
  let count=0;
  const visit=(v:unknown,depth:number):unknown=>{
    if(++count>10000||depth>24)throw Error('입력이 너무 복잡합니다');
    if(v===null||typeof v==='boolean'||typeof v==='string'||typeof v==='number'&&Number.isFinite(v))return v;
    if(Array.isArray(v))return v.map(x=>visit(x,depth+1));
    if(record(v))return Object.fromEntries(Object.keys(v).sort().map(k=>[k,visit(v[k],depth+1)]));
    throw Error('JSON 입력이 필요합니다');
  };
  const result=JSON.stringify(visit(value,0));if(result.length>65536)throw Error('입력이 너무 큽니다');return result;
}
export function validPath(p:unknown):p is string {return typeof p==='string'&&p.startsWith('/')&&p.length<4096&&!p.includes('\0')&&!p.includes('\\')&&!p.split('/').some(x=>x==='.'||x==='..')&&!p.includes('//');}
export function commandDirectory(value:unknown):string|undefined {
  if (!validPath(value)) return;
  return value !== '/' && value.endsWith('/') ? value.slice(0,-1) : value;
}
export function underPath(path:string,root:string){return path===root||path.startsWith(root==='/'?'/':root.replace(/\/$/,'')+'/');}
export function validInputDigest(value:unknown):value is string {return typeof value==='string'&&/^hmac-sha256:[a-f0-9]{64}$/.test(value);}
export function permissionRequest(value:unknown):PermissionRequest|undefined {
  if(!record(value)||value.version!==1||typeof value.engine!=='string'||typeof value.method!=='string'||typeof value.supported!=='boolean'||!['command','file','tool','turn'].includes(String(value.kind))||!['once','turn'].includes(String(value.lifetime)))return;
  if(value.reason!==undefined&&typeof value.reason!=='string')return;
  if(value.reasonCode!==undefined&&(typeof value.reasonCode!=='string'||!/^[a-z_]{1,64}$/.test(value.reasonCode)))return;
  if(value.toolUseId!==undefined&&typeof value.toolUseId!=='string')return;
  if(value.mcp!==undefined&&(!['claude','codex'].includes(value.engine)||!value.supported||value.kind!=='tool'||value.lifetime!=='once'||!mcpRegistration(value.mcp)))return;
  if(!value.supported)return value as unknown as PermissionRequest;
  if(value.kind==='command'){
    if(value.lifetime!=='once'||!validPath(value.cwd)||!Array.isArray(value.command)||!value.command.length||value.command.length>256||value.command.some(a=>typeof a!=='string'||a.length>8192))return;
  }else if(value.kind==='file'||value.kind==='turn'){
    if(value.lifetime!==(value.kind==='turn'?'turn':'once')||!Array.isArray(value.targets)||!value.targets.length||value.targets.length>256||value.targets.some(t=>!record(t)||!validPath(t.path)||!['read','write','delete'].includes(String(t.action))||t.tree!==undefined&&typeof t.tree!=='boolean'))return;
  }else if(value.lifetime!=='once'||typeof value.connection!=='string'||!value.connection||typeof value.tool!=='string'||!value.tool)return;
  try{if(value.kind==='tool'){if(Object.hasOwn(value,'input'))canonicalInput(value.input);else if(!validInputDigest(value.inputDigest))return;}}catch{return;}
  return {...value,...(value.mcp?{mcp:mcpRegistration(value.mcp)}:{})} as unknown as PermissionRequest;
}
export function validateRule(value:unknown):PermissionRule {
  if(!record(value))throw Error('규칙이 필요합니다');
  const r=value as unknown as PermissionRule;
  if(typeof r.id!=='string'||!/^[\w-]{1,80}$/.test(r.id)||!['thread','project','hub'].includes(r.scope)||typeof r.scopeId!=='string'||!r.scopeId||r.scopeId.length>200||typeof r.runnerId!=='string'||!r.runnerId||r.runnerId.length>200||!['command','file','tool','turn'].includes(r.kind)||typeof r.target!=='string'||!r.target||r.target.length>8192)throw Error('규칙 형식이 잘못되었습니다');
  if(r.engines!=='*'&&(!Array.isArray(r.engines)||!r.engines.length||r.engines.some(e=>!['claude','codex','agy'].includes(e))))throw Error('적용 엔진을 선택하세요');
  if(r.kind==='command'&&(!simpleCommand(r.target)||!validPath(r.cwd)||!['exact','arguments','prefix'].includes(r.match)))throw Error('단순 명령과 절대 작업 폴더가 필요합니다');
  if(['file','turn'].includes(r.kind)&&(!validPath(r.target)||!['exact','tree'].includes(r.match)||!['read','write','delete'].includes(r.action!)))throw Error('파일 경로와 행위를 확인하세요');
  if(r.kind==='tool') {if(typeof r.connection!=='string'||!r.connection||!['exact','inputs','connection'].includes(r.match))throw Error('연결과 도구를 확인하세요');if(r.match==='exact'){if(Object.hasOwn(r,'input'))canonicalInput(r.input);else if(!validInputDigest(r.inputDigest))throw Error('새 입력을 지정하세요');}}
  // Strip unknown fields; callers cannot smuggle additional grant types into the store.
  return {id:r.id,scope:r.scope,scopeId:r.scopeId,engines:r.engines==='*'?'*':[...new Set(r.engines)].sort(),kind:r.kind,runnerId:r.runnerId,target:r.target,match:r.match,...(r.kind==='command'?{cwd:commandDirectory(r.cwd)}:{}),...(['file','turn'].includes(r.kind)?{action:r.action}:{}),...(r.kind==='tool'?{connection:r.connection,...(r.match==='exact'?(Object.hasOwn(r,'input')?{input:r.input}:{inputDigest:r.inputDigest}):{})}:{})};
}
export function matchingRules(request:unknown,rules:PermissionRule[],context:{engine:string;runnerId:string;taskId:string;projectId:string}):PermissionRule[] {
  const q=permissionRequest(request);if(!q?.supported||q.engine!==context.engine)return [];
  const eligible=rules.filter(r=>r.runnerId===context.runnerId&&r.kind===q.kind&&(r.engines==='*'||r.engines.includes(q.engine))&&(r.scope==='hub'&&r.scopeId==='hub'||r.scope==='thread'&&r.scopeId===context.taskId||r.scope==='project'&&r.scopeId===context.projectId));
  if(q.kind==='command')return eligible.filter(r=>{const pattern=simpleCommand(r.target);return commandDirectory(r.cwd)===commandDirectory(q.cwd)&&!!pattern&&pattern.every((a,i)=>q.command![i]===a)&&(r.match!=='exact'||q.command!.length===pattern.length)});
  if(q.kind==='tool')return eligible.filter(r=>r.connection===q.connection&&(r.match==='connection'||r.target===q.tool&&(r.match==='inputs'||validInputDigest(q.inputDigest)&&r.inputDigest===q.inputDigest)));
  const matches=new Map<string,PermissionRule>();
  for(const t of q.targets!){const hit=eligible.filter(r=>r.action===t.action&&(r.match==='tree'?underPath(t.path,r.target):!t.tree&&r.target===t.path));if(!hit.length)return [];hit.forEach(r=>matches.set(r.id,r));}
  return [...matches.values()];
}
