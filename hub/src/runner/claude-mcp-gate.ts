import type {HookCallback,PreToolUseHookInput} from '@anthropic-ai/claude-agent-sdk';

/** Keep the hook synchronous: SDK hook failures/timeouts otherwise fall through to native
 * auto/allow rules. Actual waiting belongs to canUseTool, reached via explicit `ask`.
 * Enable this only together with the owner hub's MCP consent path. */
export function claudeMcpApprovalHook(record:(input:PreToolUseHookInput)=>void,managedServers:ReadonlySet<string>=new Set()):HookCallback {
  return async input=>{
    if(input.hook_event_name!=='PreToolUse')return {};
    const mcp=!!input.mcp_server||input.tool_name.startsWith('mcp__');
    const managed=input.mcp_server&&managedServers.has(input.mcp_server.name);
    try {record(input);}
    catch {
      if(mcp&&!managed)return {hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'MCP 요청 문맥을 확인하지 못해 실행하지 않았습니다'}};
      return {};
    }
    // Desk's existing question/connector policy is handled separately, not by connection consent.
    if(!mcp||managed)return {};
    return {hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'ask',permissionDecisionReason:'Desk에서 MCP 연결과 실행 허가를 확인합니다'}};
  };
}
