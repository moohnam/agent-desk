/** Explicitly loaded in an isolated Pi agent directory. No model runs before this handshake. */
export const PI_APPROVAL='agent-desk:';
export default function deskApprovals(pi:any) {
  pi.registerCommand('desk-refresh-models',{description:'Refresh isolated Desk models',handler:async (_args:string,ctx:any)=>{await ctx.modelRegistry.refresh();}});
  pi.on('session_start',async (_event:unknown,ctx:any)=>ctx.ui.setStatus('agent-desk','approvals'));
  pi.on('tool_call',async (event:any,ctx:any)=>{
    if(['read','grep','find','ls'].includes(event.toolName))return;
    const ok=await ctx.ui.confirm(PI_APPROVAL+event.toolName,JSON.stringify(event.input??{}));
    return ok?undefined:{block:true,reason:'데스크에서 거절했습니다'};
  });
}
