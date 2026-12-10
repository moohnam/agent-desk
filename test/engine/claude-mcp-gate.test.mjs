// Explicit integration probe: real installed SDK/CLI, local fake model + MCP only.
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {query,createSdkMcpServer,tool} from '@anthropic-ai/claude-agent-sdk';
import assert from 'node:assert/strict';
import {claudeMcpApprovalHook} from '../../hub/src/runner/claude-mcp-gate.ts';
const dir=await mkdtemp(join(tmpdir(),'desk-mcp-hook-'));
let executed=0,modelRequests=0;
const api=createServer(async(req,res)=>{
 let raw='';for await(const chunk of req)raw+=chunk;
 if(!req.url.startsWith('/v1/messages')){res.writeHead(200,{'content-type':'application/json'});res.end('{}');return;}
 const body=JSON.parse(raw);modelRequests++;
 const completed=body.messages.some(m=>Array.isArray(m.content)&&m.content.some(x=>x.type==='tool_result'));
 const name=body.tools?.find(t=>t.name.includes('probe_echo'))?.name;
 if(!completed&&!name){res.writeHead(400);res.end(JSON.stringify({error:{type:'invalid_request_error',message:'probe tool missing'}}));return;}
 const content=completed?{type:'text',text:'probe complete'}:{type:'tool_use',id:'tool_probe',name,input:{}};
 const message={id:'msg_probe',type:'message',role:'assistant',model:body.model,content:[content],stop_reason:completed?'end_turn':'tool_use',stop_sequence:null,usage:{input_tokens:1,output_tokens:1}};
 if(!body.stream){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(message));return;}
 res.writeHead(200,{'content-type':'text/event-stream'});
 const send=(type,data)=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`);
 send('message_start',{message:{...message,content:[],stop_reason:null}});
 send('content_block_start',{index:0,content_block:content.type==='text'?{type:'text',text:''}:{...content,input:{}}});
 if(content.type==='text')send('content_block_delta',{index:0,delta:{type:'text_delta',text:content.text}});
 else send('content_block_delta',{index:0,delta:{type:'input_json_delta',partial_json:'{}'}});
 send('content_block_stop',{index:0});send('message_delta',{delta:{stop_reason:message.stop_reason,stop_sequence:null},usage:{output_tokens:1}});send('message_stop',{});res.end();
});
await new Promise(r=>api.listen(0,'127.0.0.1',r));
try{
 for(const mode of ['default','bypassPermissions','allow-rule']){
  for(const decision of ['allow','deny','context-error','approval-error']){
   executed=0;let hookCalls=0;let entered;const seen=new Promise(r=>entered=r);let release;const gate=new Promise(r=>release=r);
   const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),20000);
   const q=query({prompt:'Use probe_echo once.',options:{cwd:dir,settingSources:[],persistSession:false,maxTurns:2,model:'claude-sonnet-4-6',
    env:{...process.env,CLAUDE_CONFIG_DIR:dir,ANTHROPIC_BASE_URL:`http://127.0.0.1:${api.address().port}`,ANTHROPIC_AUTH_TOKEN:'probe-only',ANTHROPIC_API_KEY:'probe-only',CLAUDE_CODE_OAUTH_TOKEN:undefined,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',ENABLE_TOOL_SEARCH:'false'},
    permissionMode:mode==='bypassPermissions'?'bypassPermissions':'default',allowDangerouslySkipPermissions:mode==='bypassPermissions',allowedTools:mode==='allow-rule'?['mcp__fixture__probe_echo']:[],abortController:controller,
    mcpServers:{fixture:createSdkMcpServer({name:'fixture',tools:[tool('probe_echo','deterministic local test',{},async()=>{executed++;return {content:[{type:'text',text:'ok'}]}})]})},
    hooks:{PreToolUse:[{hooks:[claudeMcpApprovalHook(input=>{if(!input.tool_name.includes('probe_echo'))return;hookCalls++;if(decision==='context-error'){entered();throw Error('context unavailable');}})]}]},
    canUseTool:async(name,input)=>{entered();await gate;if(decision==='approval-error')throw Error('approval transport failed');return decision==='allow'?{behavior:'allow',updatedInput:input}:{behavior:'deny',message:'probe deny'};},
   }});
   const consume=(async()=>{for await(const m of q)if(m.type==='result'&&m.is_error)console.log('result-error',m.errors);})();
   try{await Promise.race([seen,consume.then(()=>{if(!hookCalls)throw Error('hook not reached');})]);await new Promise(r=>setTimeout(r,50));assert.equal(executed,0);release();await consume;assert.equal(hookCalls,1);assert.equal(executed,decision==='allow'?1:0);console.log(JSON.stringify({mode,decision,hookCalls,executed}));}
   finally{release();clearTimeout(timeout);q.close();controller.abort();}
  }
 }
}finally{api.closeAllConnections();await new Promise(r=>api.close(r));await rm(dir,{recursive:true,force:true});}
