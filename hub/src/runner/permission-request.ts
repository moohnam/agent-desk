import {lstatSync,realpathSync} from 'node:fs';
import {dirname,join,basename} from 'node:path';
import {commandDirectory,permissionRequest,simpleCommand,validPath,type PermissionRequest,type PermissionTarget} from '../../../shared/permissions.ts';
/** Resolve on the actual execution host. Missing files use a real existing parent. Never use the hub FS. */
function path(value:unknown):string|undefined{if(!validPath(value))return;try{const actual=realpathSync(value);return actual===value?actual:undefined}catch{try{const parent=realpathSync(dirname(value));return parent===dirname(value)?join(parent,basename(value)):undefined}catch{return;}}}
const agyFields = new Map([
  ['agy.run_command', ['CommandLine','Cwd','BypassSandbox','WaitMsBeforeAsync','NotificationTimeoutSeconds']],
  ['agy.read_file', ['Path','ByteOffset','StartLine','EndLine']],
  ['agy.write_file', ['Path','Content','Overwrite']],
  ['agy.edit_file', ['Path','Target','Replacement']],
]);

function checkedPath(value: unknown, kind: 'directory' | 'file' | 'create'): string | undefined {
  if (!validPath(value) || (value !== '/' && value.endsWith('/'))) return;
  try {
    const stat = lstatSync(value, {throwIfNoEntry:false});
    if (!stat) {
      if (kind !== 'create') return;
      const parent = dirname(value);
      return lstatSync(parent).isDirectory() && realpathSync(parent) === parent ? value : undefined;
    }
    if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) return;
    return realpathSync(value) === value ? value : undefined;
  } catch { return; }
}

export function agyPermission(call: Record<string,unknown>): PermissionRequest {
  const method = typeof call.name === 'string' ? 'agy.' + call.name : 'agy.unknown';
  const toolId = typeof call.toolCallId === 'string' ? call.toolCallId : undefined;
  const raw = call.rawInput;
  const fields = agyFields.get(method);
  const unsupported: PermissionRequest = {
    engine:'agy', version:1, method, supported:false, lifetime:'once', toolUseId:toolId,
    kind: !fields ? 'tool' : method === 'agy.run_command' ? 'command' : 'file',
    reasonCode:'unsupported_request', reason:'이 도구의 요청 범위를 확인할 수 없어 직접 승인이 필요합니다',
  };
  if (!fields || !raw || typeof raw !== 'object' || Array.isArray(raw) || call.args != null) return unsupported;
  const input = raw as Record<string,unknown>;
  const kind = method === 'agy.run_command' ? 'execute' : method === 'agy.read_file' ? 'read' : 'edit';
  if (call.kind !== undefined && call.kind !== 'other' && call.kind !== kind) return unsupported;
  const target = kind === 'execute' ? input.Cwd : input.Path;
  const sameLocation = (path:unknown) => kind === 'execute'
    ? commandDirectory(path) === commandDirectory(target)
    : path === target;
  if (call.locations != null && (!Array.isArray(call.locations) ||
      call.locations.some(location => typeof location?.path !== 'string' || !sameLocation(location.path)))) return unsupported;
  if (call.content != null && (!Array.isArray(call.content) ||
      call.content.some(item => item?.type === 'diff' && (kind !== 'edit' || item.path !== target)))) return unsupported;
  if (Object.keys(input).some(key => key !== 'toolSummary' && !fields.includes(key))) return unsupported;
  return normalizePermission('agy',method,method === 'agy.run_command'
    ? {command:input.CommandLine,cwd:input.Cwd,BypassSandbox:input.BypassSandbox}
    : {file_path:input.Path},toolId);
}

export function normalizePermission(engine:string,method:string,p:Record<string,any>,toolUseId?:string):PermissionRequest {
  const base={version:1 as const,engine,method,supported:false,kind:'command' as const,lifetime:'once' as const,...(toolUseId?{toolUseId}:{})};
  const no=(reason:string,kind:PermissionRequest['kind']='command',reasonCode='unsupported_request'):PermissionRequest=>({...base,kind,lifetime:kind==='turn'?'turn':'once',reason,reasonCode});
  const finish=(q:PermissionRequest)=>permissionRequest(q)??no('승인 요청의 필수 정보가 부족합니다',q.kind);
  // Codex 0.174 reserves `local` for its own executor; configured remote IDs cannot use it.
  const otherEnvironment=p.environmentId!=null&&!(engine==='codex'&&p.environmentId==='local');
  if(p.matchedAskRule||p.defaultToNo)return no('엔진이 직접 사용자 확인을 요구한 요청입니다','command','explicit_confirmation');
  if(engine==='agy' && agyFields.has(method) && method!=='agy.run_command'){
    const target=checkedPath(p.file_path,method==='agy.write_file'?'create':'file');
    if(!target)return no('실제 파일 경로를 확인할 수 없습니다','file','unverified_path');
    return finish({...base,supported:true,kind:'file',targets:[{path:target,action:method==='agy.read_file'?'read':'write'}]});
  }
  if(method==='codex.command'||method==='agy.run_command'||method==='claude.Bash'){
    if(p.blockedPath)return no('엔진이 제한된 경로 접근에 대한 별도 확인을 요구합니다','command','blocked_path');
    if(p.suppressAlwaysAllowRule)return no('엔진이 이 요청의 지속 허용 규칙 생성을 제한했습니다','command','persistent_rule_disabled');
    if(method==='codex.command'&&p.additionalPermissions!=null)return no('명령에 추가 권한이 포함되어 있어 직접 확인이 필요합니다','command','additional_permissions');
    if(p.networkApprovalContext)return no('명령 실행 외에 네트워크 권한을 함께 요구하므로 직접 확인이 필요합니다','command','network_permission');
    if(otherEnvironment)return no('러너의 로컬 실행 환경으로 확인되지 않아 작업 폴더 규칙으로 자동 판단하지 않습니다','command','execution_environment');
    if(p.kind&&p.kind!=='command')return no('명령 일회 실행과 다른 종류의 승인을 요구합니다','command','non_command_request');
    if(method==='agy.run_command' && p.BypassSandbox!==undefined && p.BypassSandbox!==false)
      return no('샌드박스 밖에서 실행하는 명령은 직접 확인해야 합니다','command','sandbox_bypass');
    const command=simpleCommand(p.command),cwd=checkedPath(commandDirectory(p.cwd),'directory');
    if(!command)return no('복합 명령·따옴표·치환 등은 자동 판정하지 않습니다','command','command_syntax');
    if(!cwd)return no('실제 작업 폴더의 절대 경로를 확인할 수 없습니다','command','unverified_cwd');
    return finish({...base,supported:true,command,cwd});
  }
  if(method==='codex.permissions'){
    // Only the installed app-server's explicit read/write profile. Unknown extensions ask a human.
    const v=p.permissions,fs=v?.fileSystem;
    if(otherEnvironment)return no('러너의 로컬 실행 환경으로 확인되지 않아 작업 폴더 규칙으로 자동 판단하지 않습니다','turn','execution_environment');
    if(!v||Object.keys(v).some(k=>!['network','fileSystem'].includes(k))||v.network!=null&&Object.keys(v.network).some(k=>k!=='enabled')||v.network?.enabled||!fs||Object.keys(fs).some(k=>!['read','write'].includes(k)))return no('권한 프로필 전체를 정확히 비교할 수 없습니다','turn');
    const targets:PermissionTarget[]=[];
    for(const action of ['read','write'] as const){const values=fs[action];if(values!=null&&!Array.isArray(values))return no('파일 권한 목록이 아닙니다','turn');for(const value of values??[]){const resolved=path(value);if(!resolved)return no('권한 대상 경로를 확인할 수 없습니다','turn');targets.push({path:resolved,action,tree:true});if(action==='write')targets.push({path:resolved,action:'read',tree:true},{path:resolved,action:'delete',tree:true});}}
    return finish({...base,kind:'turn',lifetime:'turn',supported:true,targets});
  }
  if(method==='codex.files'){
    if(p.grantRoot)return no('세션 범위 쓰기 승인은 일회 파일 규칙으로 허가하지 않습니다','file');
    const changes=p.changes;if(!Array.isArray(changes)||!changes.length)return no('전체 파일 변경 목록이 없습니다','file');
    const targets:PermissionTarget[]=[];
    for(const c of changes){const target=path(c.path),kind=c.kind?.type??c.kind;if(!target||!['add','update','delete'].includes(kind)||c.kind?.move_path||c.kind?.movePath)return no('파일 변경 전체 범위를 확인할 수 없습니다','file');targets.push({path:target,action:kind==='delete'?'delete':'write'});}
    return finish({...base,supported:true,kind:'file',targets});
  }
  if(engine==='claude'&&['Read','Write','Edit'].some(t=>method==='claude.'+t)){
    if(p.blockedPath||p.suppressAlwaysAllowRule)return no('엔진이 추가 승인 범위를 요구합니다','file');
    const target=path(p.file_path);if(!target)return no('파일의 절대 경로를 확인할 수 없습니다','file');
    return finish({...base,supported:true,kind:'file',targets:[{path:target,action:method==='claude.Read'?'read':'write'}]});
  }
  // A display MCP name is not a stable, verified connection identity. Never infer one from a title.
  return no('이 도구의 승인 범위 또는 연결 식별은 아직 자동 판정을 지원하지 않습니다','tool');
}
