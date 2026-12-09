import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

for(const scenario of ['ask_tool','auto_tool','auto_general','auto_empty','auto_child','auto_cancel','auto_child_cancel','auto_close','auto_url','auto_resume','auto_missing'])test('Codex MCP 수동 확인: '+scenario,()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-codex-tool-'));
 try{
  const cli=join(dir,'fake-codex'),capture=join(dir,'capture.jsonl');
  writeFileSync(cli,`#!/usr/bin/env node
import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
const scenario=process.env.TOOL_SCENARIO,write=m=>console.log(JSON.stringify(m));
for await(const line of createInterface({input:process.stdin})){
 const r=JSON.parse(line);appendFileSync(process.env.TOOL_CAPTURE,line+'\\n');if(r.id==null||!r.method)continue;
 const result=r.method==='thread/start'||r.method==='thread/resume'?{thread:{id:'fixture'}}:r.method==='turn/start'?{turn:{id:'turn'}}:r.method.endsWith('/list')?{data:[],nextCursor:null}:{};
 write({id:r.id,result});
 if(r.method==='turn/start'){
  const threadId=scenario.includes('child')?'child':scenario==='auto_missing'?null:'fixture';
  const params={mode:'form',threadId,environmentId:null,serverName:'search',message:'fixture',requestedSchema:{type:'object',properties:{}},_meta:{codex_approval_kind:'mcp_tool_call',tool_name:'lookup',tool_params:{query:'example'}}};
  if(scenario==='auto_general'){params._meta={};params.requestedSchema.properties={answer:{type:'string'}};}
  if(scenario==='auto_empty')params._meta={};
  if(scenario==='auto_url'){params._meta={};params.mode='url';params.url='https://example.test/confirm';}
  // A real active tool does not prove that a matching external confirmation is its approval.
  write({method:'item/started',params:{threadId,item:{id:'active-tool',type:'mcpToolCall',server:'search',tool:'lookup',arguments:{query:'example'}}}});
  write({id:'tool-1',method:'mcpServer/elicitation/request',params});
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
const engine=startCodex({sessionId:'desk',cwd:${JSON.stringify(dir)},prompt:'fixture',permissionMode:scenario.startsWith('auto')?'auto':'default',...(scenario==='auto_resume'?{resume:'old'}:{}),emit:e=>events.push(e)});
try{
 await wait(()=>events.some(e=>e.type==='approval_request'));
 const request=events.find(e=>e.type==='approval_request');
 assert.equal(request.permission.supported,false);
 assert.equal(request.permission.reasonCode,['auto_general','auto_empty','auto_url'].includes(scenario)?'user_input':'unverified_tool_approval');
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
  const allow=scenario==='ask_tool'||scenario==='auto_tool';
  engine.resolveApproval(request.approvalId,allow);
  await wait(()=>rows().some(r=>r.id==='tool-1'&&r.result));
  assert.equal(rows().find(r=>r.id==='tool-1'&&r.result).result.action,allow?'accept':'decline');
 }
 assert.equal(rows().filter(r=>r.method==='config/read'||r.method==='mcpServer/list').length,0,'지원하지 않는 MCP 승인을 위해 설정·인증을 조회하지 않습니다');
}finally{engine.close();}
`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',driver],{cwd:dir,env:{...process.env,CODEX_BIN:cli,TOOL_SCENARIO:scenario,TOOL_CAPTURE:capture},encoding:'utf8',timeout:5000});
  assert.equal(result.status,0,result.stderr||String(result.error));
 }finally{rmSync(dir,{recursive:true,force:true});}
});
