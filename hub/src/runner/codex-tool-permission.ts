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
