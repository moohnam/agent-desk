import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {piCatalog,selectPiModel,availablePiProvider} from '../../hub/src/runner/pi-models.ts';
import {piTool} from '../../hub/src/runner/pi.ts';
import {parseCompose,modelReference} from '../../shared/compose.ts';
import {checkModelCatalogs,catalogModelTags} from '../../shared/model-catalog.ts';

test('pi uses exact LM Studio catalog IDs and never switches to another provider',()=>{
 const p={models:[{id:'small',name:'Small',reasoning:false},{id:'large',reasoning:true},{id:'small'},{id:'bad;command'}]};
 const rows=piCatalog(p);
 assert.deepEqual(rows.map(x=>x.id),['lmstudio/small','lmstudio/large']);
 assert.deepEqual(rows[0].efforts,[]);assert.equal(rows[0].isDefault,true);
 assert.equal(selectPiModel(p,'model:pi:lmstudio/large').id,'large');
 assert.throws(()=>selectPiModel(p,'model:claude:large'));
 assert.throws(()=>selectPiModel(p,'model:pi:lmstudio/missing'));
 assert.equal(modelReference('model:pi:lmstudio/small')?.engine,'pi');
 assert.equal(parseCompose('#pi hello',[]).engine,'pi');
 const now=new Date().toISOString();assert.equal(checkModelCatalogs({pi:{engine:'pi',models:rows,checkedAt:now,updatedAt:now}}),true);
 assert.deepEqual(catalogModelTags([{pi:{engine:'pi',models:rows,checkedAt:now,updatedAt:now}}]),{});
 assert.equal(piTool('bash',{command:'echo ok'}).name,'Bash');
});

for(const behavior of ['normal','error','handled','interrupt','close','steer','interrupt-resend','reuse','refresh','refresh-interrupt'] as const)test(`pi RPC lifecycle, approval and isolated config (${behavior})`,()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-pi-test-'));
 try{
  writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{lmstudio:{baseUrl:'http://127.0.0.1:1234/v1',api:'openai-completions',models:[{id:'small',reasoning:false},{id:'large',reasoning:true}]}}}));
  const cli=join(dir,'pi');
  writeFileSync(cli,`#!/usr/bin/env node
import {createInterface} from 'node:readline';import assert from 'node:assert/strict';import {readFileSync,statSync} from 'node:fs';import {join} from 'node:path';
const args=process.argv.slice(2),home=args[args.indexOf('--agent-dir')+1];
assert.ok(args.includes('--no-approve'));assert.ok(args.includes('--no-extensions'));
assert.notEqual(home,process.env.TEST_HOME);
assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(home,'models.json'))).providers),['lmstudio']);
const send=m=>console.log(JSON.stringify(m));let prompts=0,approvals=0,turn,queued=false,cleared=false,currentModel='small',registry=[],settled=false,refreshes=0,modelChanges=0,firstMtime;
process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),300));
const response=(m,data={})=>send({type:'response',id:m.id,success:true,data});
send({type:'extension_ui_request',method:'setStatus',statusKey:'agent-desk'});
for await(const line of createInterface({input:process.stdin})){
 const m=JSON.parse(line);
 if(m.type==='get_state'){response(m,{sessionId:'native-pi',model:{id:'small'}});continue;}
 if(m.type==='set_model'){modelChanges++;assert.ok(registry.includes(m.modelId));currentModel=m.modelId;response(m);continue;}
 if(m.type==='set_thinking_level'){response(m);continue;}
 if(m.type==='prompt'&&m.message==='/desk-refresh-models'){if(process.env.TEST_CASE==='refresh-interrupt')send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'refresh boundary'}]}});refreshes++;registry=JSON.parse(readFileSync(join(home,'models.json'))).providers.lmstudio.models.map(m=>m.id);response(m,{disposition:'handled'});continue;}
 if(m.type==='prompt'){
  prompts++;turn=m;assert.equal(currentModel,prompts===1||['reuse','refresh','refresh-interrupt'].includes(process.env.TEST_CASE)?'small':'large');
  if(process.env.TEST_CASE==='reuse'){const stamp=statSync(join(home,'models.json'),{bigint:true}).mtimeNs;if(prompts===1)firstMtime=stamp;else assert.equal(stamp,firstMtime);assert.equal(refreshes,0);}
  if(['refresh','refresh-interrupt'].includes(process.env.TEST_CASE)&&prompts===2){assert.equal(refreshes,1);assert.equal(modelChanges,1,'same ID must reselect its refreshed model object');}
  if(process.env.TEST_CASE==='handled'){response(m,{disposition:'handled'});continue;}
  if(process.env.TEST_CASE==='interrupt-resend'&&prompts===1)setTimeout(()=>response(m,{disposition:'started'}),100);
  else response(m,{disposition:'started'});
  if(process.env.TEST_CASE==='interrupt-resend'&&prompts===2)assert.equal(settled,true,'new prompt must wait for the aborted native turn');
  send({type:'message_start',message:{role:'user',content:[{type:'text',text:m.message}]}});
  send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'중간 설명'}]}});
  if(process.env.TEST_CASE==='error'){send({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'model unavailable',content:[]}});send({type:'agent_settled'});continue;}
  if(['reuse','refresh','refresh-interrupt'].includes(process.env.TEST_CASE)){send({type:'agent_settled'});continue;}
  if(process.env.TEST_CASE==='interrupt-resend'){if(prompts===2)setTimeout(()=>send({type:'agent_settled'}),30);continue;}
  if(['interrupt','close','steer'].includes(process.env.TEST_CASE))continue;
  send({type:'extension_ui_request',method:'confirm',title:'agent-desk:bash',message:JSON.stringify({command:'echo safe'}),id:'ask'+prompts});continue;
 }
 if(m.type==='extension_ui_response'){
  approvals++;assert.equal(approvals,prompts,'approval is consumed once');assert.equal(m.confirmed,prompts===1);
  send({type:'tool_execution_start',toolCallId:'tool'+prompts,toolName:'bash',args:{command:'echo safe'}});
  send({type:'tool_execution_end',toolCallId:'tool'+prompts,isError:!m.confirmed,result:{content:[{type:'text',text:m.confirmed?'safe':'denied'}]}});
  send({type:'agent_end'});send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'최종 답변'}]}});send({type:'agent_settled'});continue;
 }
 if(m.type==='steer'){if(process.env.TEST_CASE==='steer'){response(m,{disposition:'queued'});send({type:'agent_settled'});continue;}queued=true;response(m,{disposition:'queued'});continue;}
 if(m.type==='clear_queue'){cleared=true;queued=false;response(m);continue;}
 if(m.type==='abort'){assert.equal(cleared,true);assert.equal(queued,false);response(m);if(process.env.TEST_CASE==='interrupt-resend')setTimeout(()=>{settled=true;send({type:'agent_settled',aborted:true});},250);else send({type:'agent_settled',aborted:true});continue;}
}
`,{mode:0o755});
  const driver=`import assert from 'node:assert/strict';import {startPi} from ${JSON.stringify(new URL('../../hub/src/runner/pi.ts',import.meta.url).href)};
import {createServer} from 'node:http';import {writeFileSync} from 'node:fs';
import {LmStudio,lmModels} from ${JSON.stringify(new URL('../../hub/src/runner/lmstudio.ts',import.meta.url).href)};
let loaded='small',largeAvailable=false,lists=0;
const server=createServer(async(req,res)=>{
 let body='';for await(const chunk of req)body+=chunk;const value=body?JSON.parse(body):{};
 res.setHeader('Content-Type','application/json');
 if(req.url==='/api/v1/models')lists++;
 if(req.url==='/api/v1/models')res.end(JSON.stringify({models:(largeAvailable?['small','large']:['small']).map(key=>({type:'llm',key,loaded_instances:loaded===key?[{id:key,config:{context_length:32768}}]:[]}))}));
 else if(req.url==='/api/v1/models/unload'){loaded='';res.end('{}');}
 else{loaded=value.model;res.end(JSON.stringify({status:'loaded',instance_id:loaded}));}
});await new Promise(r=>server.listen(0,'127.0.0.1',r));
writeFileSync(process.env.TEST_HOME+'/models.json',JSON.stringify({providers:{lmstudio:{baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',models:[{id:'small',reasoning:${JSON.stringify(behavior)}==='steer'},{id:'large',reasoning:true}]}}}));
const events=[],started=[];let turns=0,engine;
await new Promise((resolve,reject)=>{
 const timeout=setTimeout(()=>{engine.close();reject(Error('timeout'));},5000);
 const done=()=>{clearTimeout(timeout);engine.close();resolve();};
 engine=startPi({sessionId:'s',cwd:process.cwd(),prompt:'first',requestInputId:'request-1',onRequestStarted:id=>started.push(id),permissionMode:'default',emit(m){
  events.push(m);if(m.type==='closed'){clearTimeout(timeout);reject(Error(m.error));}
  if(m.type==='approval_request'){
    if(turns===0){largeAvailable=true;void engine.setModel('model:pi:lmstudio/large','high').then(()=>{engine.send('second',undefined,true,undefined,'request-2');engine.resolveApproval(m.approvalId,true);});}
    else engine.resolveApproval(m.approvalId,false);
  }
  if(${JSON.stringify(behavior)}==='refresh-interrupt'&&m.type==='event'&&m.event.text==='refresh boundary'){void engine.interrupt().then(()=>engine.send('third',undefined,false,undefined,'request-3'));}
  if(${JSON.stringify(behavior)}==='steer'&&m.type==='event'&&m.event.kind==='assistant')engine.send('steer immediately',undefined,true);
  if(${JSON.stringify(behavior)}==='interrupt-resend'&&m.type==='event'&&m.event.kind==='assistant'&&started.length===1){
    void engine.interrupt().then(async()=>{largeAvailable=true;await engine.setModel('model:pi:lmstudio/large');engine.send('second',undefined,false,undefined,'request-2');});
  }
  if(${JSON.stringify(behavior)}==='interrupt'&&m.type==='event'&&m.event.kind==='assistant'){
    engine.send('cancel this steering',undefined,true);setTimeout(()=>void engine.interrupt(),20);
  }
  if(${JSON.stringify(behavior)}==='close'&&m.type==='event'&&m.event.kind==='assistant'){
    engine.close();
    largeAvailable=true;const api=new LmStudio({baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'});
    void (async()=>{
      await assert.rejects(lmModels.acquire(api,'other','large',32768),/다른 Desk/);
      await new Promise(r=>setTimeout(r,500));
      const lease=await lmModels.acquire(api,'other','large',32768);lease.release();done();
    })().catch(reject);
  }
  if(m.type==='busy'&&!m.busy&&turns>=(${JSON.stringify(behavior)}==='refresh-interrupt'?3:${JSON.stringify(behavior)}==='normal'||${JSON.stringify(behavior)}==='interrupt-resend'||${JSON.stringify(behavior)}==='reuse'||${JSON.stringify(behavior)}==='refresh'?2:1))done();
  if(m.type==='event'&&m.event.kind==='status'&&['turn_done','interrupted'].includes(m.event.state)){
   turns++;if(['reuse','refresh','refresh-interrupt'].includes(${JSON.stringify(behavior)})&&turns===1){
     if(['refresh','refresh-interrupt'].includes(${JSON.stringify(behavior)}))writeFileSync(process.env.TEST_HOME+'/models.json',JSON.stringify({providers:{lmstudio:{baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',models:[{id:'small',maxTokens:2048}]}}}));
     engine.send('second',undefined,false,undefined,'request-2');
   }
   if(!(${JSON.stringify(behavior)}==='normal'&&turns===1||${JSON.stringify(behavior)}==='interrupt-resend'&&turns===1||${JSON.stringify(behavior)}==='reuse'&&turns===1||${JSON.stringify(behavior)}==='refresh'&&turns===1||${JSON.stringify(behavior)}==='refresh-interrupt'&&turns<3))done();
  }
  if(${JSON.stringify(behavior)}==='error'&&m.type==='event'&&m.event.kind==='status'&&m.event.state==='error'&&m.event.detail?.subtype==='failed')done();
 }});
});
if(${JSON.stringify(behavior)}==='normal'){
 assert.equal(turns,2);assert.deepEqual(started,['request-1','request-2']);
 assert.equal(events.filter(m=>m.type==='event'&&m.event.kind==='assistant').length,4);
 assert.equal(events.filter(m=>m.type==='event'&&m.event.kind==='tool_result'&&m.event.isError).length,1);
}
if(${JSON.stringify(behavior)}==='interrupt-resend'){assert.equal(turns,2);assert.deepEqual(started,['request-1','request-2']);assert.equal(events.filter(m=>m.type==='event'&&m.event.state==='interrupted').length,1);}
if(${JSON.stringify(behavior)}==='reuse'){assert.equal(turns,2);assert.equal(lists,5,'one catalog hydration plus two lease checks per turn');}
if(${JSON.stringify(behavior)}==='refresh'){assert.equal(turns,2);assert.equal(lists,6);}
if(${JSON.stringify(behavior)}==='refresh-interrupt'){assert.equal(turns,3);assert.deepEqual(started,['request-1','request-3']);}
server.closeAllConnections();await new Promise(r=>server.close(r));
if(${JSON.stringify(behavior)}==='error')assert.equal(events.some(m=>m.type==='event'&&m.event.state==='turn_done'),false);
`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',driver],{cwd:dir,encoding:'utf8',timeout:10000,env:{...process.env,PI_BIN:cli,PI_CODING_AGENT_DIR:dir,TEST_HOME:dir,TEST_CASE:behavior}});
  assert.equal(result.status,0,result.stdout+result.stderr);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('Desk extension blocks rejected writes, permits reads and announces readiness before work',async()=>{
 const {default:extension}=await import('../../hub/src/runner/pi-extension.ts');
 let refreshCommand:any;const callbacks:Record<string,Function>={};extension({registerCommand:(_name:string,command:any)=>refreshCommand=command,on:(name:string,fn:Function)=>callbacks[name]=fn});
 let refreshed=false;await refreshCommand.handler('',{modelRegistry:{refresh:async()=>{refreshed=true;}}});assert.equal(refreshed,true);
 await assert.rejects(refreshCommand.handler('',{modelRegistry:{refresh:async()=>{throw Error('registry failure');}}}),/registry failure/);
 const requests:unknown[]=[];
 const ui={setStatus:(...args:unknown[])=>requests.push(args),confirm:async(...args:unknown[])=>{requests.push(args);return false;}};
 await callbacks.session_start({}, {ui});assert.deepEqual(requests,[['agent-desk','approvals']]);
 assert.equal(await callbacks.tool_call({toolName:'read',input:{path:'a'}},{ui}),undefined);
 assert.equal(requests.length,1);
 assert.deepEqual(await callbacks.tool_call({toolName:'write',input:{path:'a',content:'x'}},{ui}),{block:true,reason:'데스크에서 거절했습니다'});
 assert.equal(requests.length,2);
});


test('new LM Studio models receive a valid API regardless of list order and preserve explicit configuration',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-pi-catalog-'));
 const oldHome=process.env.PI_CODING_AGENT_DIR,oldFetch=globalThis.fetch;
 try {
  process.env.PI_CODING_AGENT_DIR=dir;
  for(const providerApi of [undefined,'openai-responses'])for(const keys of [['large','small'],['small','large']]){
   writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{lmstudio:{baseUrl:'http://127.0.0.1:1/v1',api:providerApi,models:[{id:'small',api:'openai-completions'}]}}}));
   globalThis.fetch=async()=>Response.json({models:keys.map(key=>({type:'llm',key,loaded_instances:[]})).concat([{type:'embedding',key:'embedding',loaded_instances:[]}])});
   const provider=await availablePiProvider(true);
   assert.deepEqual(provider.models.map((m:any)=>m.id),keys);
   const effectiveApi=(id:string)=>provider.models.find((m:any)=>m.id===id).api??provider.api;
   assert.equal(effectiveApi('small'),'openai-completions');
   assert.equal(effectiveApi('large'),providerApi??'openai-completions');
  }
 }finally{
  globalThis.fetch=oldFetch;
  if(oldHome===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=oldHome;
  rmSync(dir,{recursive:true,force:true});
 }
});

test('Pi provider cache shares reads, refreshes explicitly, and notices config changes',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-pi-cache-')),oldHome=process.env.PI_CODING_AGENT_DIR,oldFetch=globalThis.fetch;
 let reads=0,keys=['qwen3-8b@q4_k_m','qwen3-8b@q8_0'];
 try{
  process.env.PI_CODING_AGENT_DIR=dir;
  const write=(contextWindow:number)=>writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{lmstudio:{baseUrl:'http://cache.invalid/v1',models:[{id:keys[0],contextWindow}]}}}));
  write(8192);
  globalThis.fetch=async()=>{reads++;return Response.json({models:keys.map(key=>({type:'llm',key,loaded_instances:[]}))});};
  const [one,two]=await Promise.all([availablePiProvider(),availablePiProvider()]);
  assert.equal(reads,1);assert.equal(one,two);assert.equal(await availablePiProvider(),one);assert.equal(reads,1);
  const catalog=piCatalog(one);assert.equal(catalog.length,2);
  assert.equal(selectPiModel(one,'model:pi:lmstudio/qwen3-8b@q4_k_m').id,keys[0]);
  const stamp=new Date().toISOString();assert.equal(checkModelCatalogs({pi:{engine:'pi',models:catalog,checkedAt:stamp,updatedAt:stamp}}),true);
  assert.equal(modelReference('model:pi:lmstudio/a;echo'),null);
  keys=[...keys,'new-model'];await availablePiProvider(true);assert.equal(reads,2);
  assert.equal((await availablePiProvider()).models.length,3);assert.equal(reads,2);
  write(4096);assert.equal((await availablePiProvider()).models[0].contextWindow,4096);assert.equal(reads,3);
 }finally{globalThis.fetch=oldFetch;if(oldHome===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=oldHome;rmSync(dir,{recursive:true,force:true});}
});
