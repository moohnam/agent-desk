import type {McpRegistration} from '../../shared/mcp-consent.ts';
import type {PermissionRule} from '../../shared/permissions.ts';
import {ENGINE_LABEL} from '../../shared/compose.ts';

export interface McpConnection { registration:McpRegistration; state:string }
/** Connections of the thread's current runner and engine. `complete` is false while they may lag behind the rules. */
export interface McpConnectionList { runnerId:string|null; engine:string|null|undefined; items:McpConnection[]; complete:boolean }

export const MCP_SOURCE_LABEL:Record<McpRegistration['source'],string>={user:'사용자 설정',project:'프로젝트 설정',plugin:'플러그인',desk:'Agent Desk'};
/** The runner puts the engine in front of every verified identifier; anything else stays unknown. */
export const connectionEngine=(connection:string|undefined)=>/^(claude|codex):mcp:/.exec(connection??'')?.[1] as 'claude'|'codex'|undefined;

export function connectionSummary(registration:McpRegistration,items:McpConnection[]):string {
  const twin=items.some(item=>item.registration.key!==registration.key&&item.registration.name===registration.name);
  return [MCP_SOURCE_LABEL[registration.source],registration.target,twin&&`식별자 …${registration.key.slice(-6)}`].filter(Boolean).join(' · ');
}

/** Name a tool rule's connection without claiming that another runner's or engine's rule is unused. */
export function ruleConnectionLabel(rule:PermissionRule,list:McpConnectionList):string {
  const engine=connectionEngine(rule.connection),label=engine&&ENGINE_LABEL[engine];
  if(list.runnerId&&rule.runnerId!==list.runnerId)return ['다른 러너의 연결',label].filter(Boolean).join(' · ');
  if(!engine)return '엔진을 알 수 없는 연결';
  if(list.engine&&engine!==list.engine)return `${label}의 연결`;
  const found=list.items.find(({registration:r})=>rule.connection===`${engine}:mcp:${r.key}`)?.registration;
  if(found){
    const twin=list.items.some(item=>item.registration.key!==found.key&&item.registration.name===found.name);
    return [found.name,twin&&connectionSummary(found,list.items),label].filter(Boolean).join(' · ');
  }
  // Several folders can share the earlier identifier; approving one of them moves the rule to it.
  const earlier=list.items.find(({registration:r})=>rule.connection===r.legacyConnection)?.registration;
  if(earlier)return `${earlier.name} · ${label} · 연결을 승인하면 적용`;
  return list.complete&&list.runnerId&&list.engine?`등록 기록이 없는 연결 · ${label}`:`${label} 연결`;
}
