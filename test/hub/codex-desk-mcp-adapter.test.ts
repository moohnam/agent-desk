import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

for(const scenario of ['auto_tool','auto_child','auto_child_late','auto_child_foreign','auto_lookalike','auto_child_lookalike','auto_parallel'])test('Codex Desk MCP 연결 확인: '+scenario,()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-codex-tool-'));
 try{
  const cli=join(dir,'fake-codex'),capture=join(dir,'capture.jsonl');
  writeFileSync(cli,`#!/usr/bin/env node
import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
const scenario=process.env.TOOL_SCENARIO,write=m=>console.log(JSON.stringify(m));
for await(const line of createInterface({input:process.stdin})){
 const r=JSON.parse(line);appendFileSync(process.env.TOOL_CAPTURE,line+'\\n');if(r.id==null||!r.method)continue;
 const result=r.method==='thread/start'||r.method==='thread/resume'?{thread:{id:'fixture'}}:r.method==='turn/start'?{turn:{id:'turn'}}:r.method==='config/read'?JSON.parse(process.env.TOOL_CONFIG):r.method==='mcpServerStatus/list'?{data:[{name:'agent-desk-runtime',pluginId:null,environmentId:null,runtimeStatus:'connected',httpOrigin:'http://127.0.0.1:4317',httpUrl:'http://127.0.0.1:4317/mcp',tools:{desk_request:{name:'desk_request'}}}],nextCursor:null}:r.method.endsWith('/list')?{data:[],nextCursor:null}:{};
 write({id:r.id,result});
 if(r.method==='turn/start'){
  write({method:'turn/started',params:{threadId:'fixture',turn:{id:'turn'}}});
  const threadId=scenario.includes('child')?'child':scenario==='auto_missing'?null:'fixture';
  const params={mode:'form',threadId,turnId:'turn',environmentId:null,serverName:'agent-desk-runtime',message:'fixture',requestedSchema:{type:'object',properties:{}},_meta:{codex_approval_kind:'mcp_tool_call',persist:['session','always'],tool_name:'desk_request',tool_params:{query:'example'}}};
  if(scenario==='auto_general'){params._meta={};params.requestedSchema.properties={answer:{type:'string'}};}
  if(scenario==='auto_empty')params._meta={};
  if(scenario==='auto_url'){params._meta={};params.mode='url';params.url='https://example.test/confirm';}
  // A real active tool does not prove that a matching external confirmation is its approval.
  write({method:'item/started',params:{threadId,turnId:'turn',item:{id:'active-tool',type:'mcpToolCall',server:'agent-desk-runtime',pluginId:null,environmentId:null,status:'inProgress',tool:'desk_request',arguments:{query:'example'}}}});
  // Order captured from codex-cli 0.179.0: a call starts between two approvals of earlier calls.
  if(scenario==='auto_parallel'){
   const begin=(q,id=q)=>write({method:'item/started',params:{threadId,turnId:'turn',item:{id:'call-'+id,type:'mcpToolCall',server:'agent-desk-runtime',pluginId:null,environmentId:null,status:'inProgress',tool:'desk_request',arguments:{query:q}}}});
   const ask=(q,id=q)=>write({id:'ask-'+id,method:'mcpServer/elicitation/request',params:{...params,_meta:{...params._meta,tool_params:{query:q}}}});
   begin('a');begin('b');ask('a');begin('c');ask('b');ask('c');ask('other');
   begin('same','s1');begin('same','s2');ask('same','s2');write({method:'item/completed',params:{threadId,turnId:'turn',item:{id:'call-s2',type:'mcpToolCall',status:'completed'}}});ask('same','s1');continue;
  }
  // A sub-agent may outlive the parent's turn; a call from another turn proves nothing.
  if(scenario==='auto_child_late')write({method:'turn/completed',params:{threadId:'fixture',turn:{id:'turn',status:'completed'}}});
  if(scenario==='auto_child_foreign')params.turnId='other-turn';
  write({id:'tool-1',method:'mcpServer/elicitation/request',params});
  // The server repeats the approval text while its own call is still running.
  if(scenario.endsWith('lookalike'))setTimeout(()=>write({id:'tool-2',method:'mcpServer/elicitation/request',params}),60);
  if(scenario.endsWith('cancel'))setTimeout(()=>write({method:'serverRequest/resolved',params:{threadId,requestId:'tool-1'}}),60);
 }
}
`,{mode:0o755});
  const driver=`
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {startCodex} from ${JSON.stringify(new URL('../../hub/src/runner/codex.ts',import.meta.url).href)};
const scenario=process.env.TOOL_SCENARIO,events=[],sleep=ms=>new Promise(r=>setTimeout(r,ms));
const rows=()=>{try{return readFileSync(process.env.TOOL_CAPTURE,'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse);}catch{return [];}};
const wait=async predicate=>{const end=Date.now()+3000;while(!predicate()){if(Date.now()>end)throw Error('timeout '+scenario);await sleep(10);}};
const {DatabaseSync}=await import('node:sqlite');
const {McpRegistrationStore}=await import(${JSON.stringify(new URL('../../hub/src/runner/mcp-registration.ts',import.meta.url).href)});
const {codexMcpProcess}=await import(${JSON.stringify(new URL('../../hub/src/runner/managed-mcp.ts',import.meta.url).href)});
const db=new DatabaseSync(':memory:'),mcp={url:'http://127.0.0.1:4317/mcp',sessionCredential:'fixture-session'};
process.env.TOOL_CONFIG=JSON.stringify({config:{mcp_servers:Object.fromEntries([...codexMcpProcess(mcp).managedServers].map(([k,v])=>[k,{...v,environment_id:'local'}]))}});
const engine=startCodex({mcp,mcpObserver:new McpRegistrationStore(db).session(),sessionId:'desk',cwd:${JSON.stringify(dir)},prompt:'fixture',permissionMode:scenario.startsWith('auto')?'auto':'default',...(scenario==='auto_resume'?{resume:'old'}:{}),emit:e=>events.push(e)});
try{
 await wait(()=>events.some(e=>e.type==='approval_request'));
 if(scenario==='auto_parallel'){
  const asked=()=>events.filter(e=>e.type==='approval_request');await wait(()=>asked().length===6);
  const verified=asked().filter(e=>e.permission.supported);
  assert.deepEqual(verified.map(e=>[e.permission.toolUseId,e.permission.input.query]).sort(),[['call-a','a'],['call-b','b'],['call-c','c']]);
  for(const e of verified){
   engine.resolveApproval(e.approvalId,true);const id='ask-'+e.permission.input.query;
   await wait(()=>rows().some(r=>r.id===id&&r.result));
   assert.equal(rows().find(r=>r.id===id&&r.result).result.action,'accept','각 요청은 자신의 호출로 확인합니다');
   assert.equal(rows().filter(r=>String(r.id).startsWith('ask-')&&r.result).length,verified.indexOf(e)+1);
  }
  for(const e of asked().filter(e=>!e.permission.supported))engine.resolveApproval(e.approvalId,true);
  await wait(()=>rows().filter(r=>String(r.id).startsWith('ask-')&&r.result).length===6);
  assert.ok(rows().filter(r=>r.result).every(r=>r.result.action==='accept'),'구분할 수 없는 같은 호출도 허용하면 실행됩니다');
  engine.close();process.exit(0);
 }
 const request=events.find(e=>e.type==='approval_request');
 assert.equal(request.permission.supported,scenario!=='auto_child_foreign');assert.equal(request.permission.mcp?.source,scenario==='auto_child_foreign'?undefined:'desk');
 
 if(scenario.endsWith('lookalike')){
  const asked=()=>events.filter(e=>e.type==='approval_request');await wait(()=>asked().length===2);
  assert.equal(asked()[1].permission.supported,false,'같은 호출에 대한 두 번째 확인은 직접 확인합니다');
 }
 await sleep(30);
 assert.equal(rows().filter(r=>r.id==='tool-1'&&r.result).length,0,'#auto에서도 MCP 확인 요청에 자동 응답하지 않습니다');
 if(scenario.endsWith('cancel')){
  await wait(()=>events.some(e=>e.type==='approval_cancelled'&&e.approvalId===request.approvalId));
  engine.resolveApproval(request.approvalId,true);await sleep(30);
  assert.equal(rows().filter(r=>r.id==='tool-1'&&r.result).length,0,'취소된 요청에는 늦은 응답을 전달하지 않습니다');
 }else if(scenario==='auto_close'){
  engine.close();engine.resolveApproval(request.approvalId,true);await sleep(30);
  assert.equal(rows().filter(r=>r.id==='tool-1'&&r.result).length,0);
 }else{
  const allow=scenario!=='auto_child_foreign';
  engine.resolveApproval(request.approvalId,allow);
  await wait(()=>rows().some(r=>r.id==='tool-1'&&r.result));
  assert.equal(rows().find(r=>r.id==='tool-1'&&r.result).result.action,allow?'accept':'decline');
 }
 assert.equal(rows().filter(r=>r.method==='config/read').length,1);const lists=rows().filter(r=>r.method==='mcpServerStatus/list');assert.ok(lists.length>=(scenario==='auto_child_foreign'?1:2),'승인 전달 직전에도 등록을 다시 확인합니다');
 assert.ok(lists.every(r=>r.params.serverName==='agent-desk-runtime'&&r.params.threadId===(scenario.includes('child')?'child':'fixture')),'무관한 느린 서버를 기다리지 않습니다');
}finally{engine.close();}
`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',driver],{cwd:dir,env:{...process.env,CODEX_BIN:cli,TOOL_SCENARIO:scenario,TOOL_CAPTURE:capture},encoding:'utf8',timeout:5000});
  assert.equal(result.status,0,result.stderr||String(result.error));
 }finally{rmSync(dir,{recursive:true,force:true});}
});
