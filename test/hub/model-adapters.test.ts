import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {test} from 'node:test';

const moduleUrl=(path:string)=>pathToFileURL(resolve(import.meta.dirname,'../../',path)).href;

test('AGY adapter pins a running model across metadata refresh and serializes variant effort changes before send',()=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-agy-models-'));
  try {
    const cli=join(dir,'fake-agy'),capture=join(dir,'capture.jsonl');
    writeFileSync(cli,`#!/usr/bin/env node
import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
if(process.argv[2]==='models'){console.log('gemini-4-hydrogen-medium\\tHydrogen M\\ngemini-4-hydrogen-xhigh\\tHydrogen XH');process.exit(0);}
appendFileSync(process.env.MODEL_CAPTURE,JSON.stringify({args:process.argv.slice(2)})+'\\n');
for await(const line of createInterface({input:process.stdin})){
  appendFileSync(process.env.MODEL_CAPTURE,line+'\\n');
  const r=JSON.parse(line);
  const result=r.method==='initialize'?{protocolVersion:1,agentCapabilities:{loadSession:true}}:
    r.method==='session/new'?{sessionId:'fixture-acp'}:r.method==='session/prompt'?{stopReason:'end_turn'}:{};
  console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result}));
}
`,{mode:0o755});
    const driver=`
import {startAgy} from ${JSON.stringify(moduleUrl('hub/src/runner/agy.ts'))};
import {runnerModelCatalogs,agyCatalog} from ${JSON.stringify(moduleUrl('hub/src/runner/model-catalog.ts'))};
let engine;
await new Promise((done,fail)=>{
  let turns=0;
  const timer=setTimeout(()=>{engine.close();fail(Error('timeout'));},4000);
  engine=startAgy({sessionId:'fixture',cwd:${JSON.stringify(dir)},prompt:'first',permissionMode:'default',model:'variants:agy:gemini-4-hydrogen',emit(message){
    if(message.type==='event'&&message.event.kind==='status'){
      if(message.event.state==='error'){clearTimeout(timer);engine.close();fail(Error(JSON.stringify(message.event)));}
      if(message.event.state==='turn_done'){
        const count=++turns;
        void(async()=>{
          if(count===1){
            await runnerModelCatalogs.read('agy',true,async()=>agyCatalog('gemini-4-hydrogen-medium\\tH4 M\\ngemini-4-hydrogen-xhigh\\tH4 XH\\ngemini-5-hydrogen-medium\\tH5 M\\ngemini-5-hydrogen-xhigh\\tH5 XH'));
            engine.send('second after refresh');
          }else if(count===2){
            const changing=engine.setModel(undefined,'xhigh');
            engine.send('third after effort change');
            await changing;
          }else{clearTimeout(timer);engine.close();done();}
        })().catch(error=>{clearTimeout(timer);engine.close();fail(error);});
      }
    }
  }});
});`;
    const result=spawnSync(process.execPath,['--input-type=module','-e',driver],{cwd:dir,env:{...process.env,AGY_BIN:cli,MODEL_CAPTURE:capture},encoding:'utf8',timeout:6000});
    assert.equal(result.status,0,result.stderr||String(result.error));
    const starts=readFileSync(capture,'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.method==='session/set_model').map(row=>row.params.modelId);
    assert.deepEqual(starts,['gemini-4-hydrogen-medium','gemini-4-hydrogen-xhigh']);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('Codex adapter keeps a family version across refreshed catalog and effort-only changes',()=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-codex-models-'));
  try {
    const cli=join(dir,'fake-codex'),capture=join(dir,'capture.jsonl');
    writeFileSync(cli,`#!/usr/bin/env node
import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
const write=message=>console.log(JSON.stringify(message));
for await(const line of createInterface({input:process.stdin})){
  const request=JSON.parse(line);appendFileSync(process.env.MODEL_CAPTURE,line+'\\n');if(request.id==null)continue;
  const result=request.method==='model/list'?{data:[{id:'gpt-6-sol',supportedReasoningEfforts:[{reasoningEffort:'high'},{reasoningEffort:'xhigh'}]}],nextCursor:null}
    :request.method.startsWith('thread/')?{thread:{id:'fixture'},model:'gpt-6-sol'}:request.method==='turn/start'?{turn:{id:'turn'}}:{};
  write({id:request.id,result});
  if(request.method==='turn/start')setTimeout(()=>write({method:'turn/completed',params:{threadId:'fixture',turn:{id:'turn',status:'completed'}}}),5);
}
`,{mode:0o755});
    const driver=`
import assert from 'node:assert/strict';
import {startCodex} from ${JSON.stringify(moduleUrl('hub/src/runner/codex.ts'))};
import {runnerModelCatalogs,codexCatalog} from ${JSON.stringify(moduleUrl('hub/src/runner/model-catalog.ts'))};
let engine; const confirmed=[];
await new Promise((done,fail)=>{
  let turns=0;const timer=setTimeout(()=>{engine.close();fail(Error('timeout'));},4000);
  engine=startCodex({sessionId:'fixture',cwd:${JSON.stringify(dir)},prompt:'first',requestInputId:'original',onRequestStarted:id=>confirmed.push(id),permissionMode:'default',model:'sol',effort:'high',emit(message){
    if(message.type==='closed'&&message.error){clearTimeout(timer);fail(Error(message.error));}
    if(message.type==='event'&&message.event.kind==='status'&&message.event.state==='turn_done'){
      void(async()=>{
        if(++turns===1){
          assert.deepEqual(confirmed,['original']);
          await runnerModelCatalogs.read('codex',true,async()=>codexCatalog(['gpt-6-sol','gpt-6.1-sol'].map(id=>({id,supportedReasoningEfforts:[{reasoningEffort:'high'},{reasoningEffort:'xhigh'}]}))));
          engine.send('second',[],false,undefined,'followup');
        }else if(turns===2){const changing=engine.setModel(undefined,'xhigh');engine.send('third');await changing;}
        else{assert.deepEqual(confirmed,['original','followup']);clearTimeout(timer);engine.close();done();}
      })().catch(error=>{clearTimeout(timer);engine.close();fail(error);});
    }
  }});
});`;
    const result=spawnSync(process.execPath,['--input-type=module','-e',driver],{cwd:dir,env:{...process.env,CODEX_BIN:cli,MODEL_CAPTURE:capture},encoding:'utf8',timeout:6000});
    assert.equal(result.status,0,result.stderr||String(result.error));
    const turns=readFileSync(capture,'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.method==='turn/start');
    assert.deepEqual(turns.map(row=>[row.params.model,row.params.effort]),[['gpt-6-sol','high'],['gpt-6-sol','high'],['gpt-6-sol','xhigh']]);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('Claude validates before delivering the first prompt and queued follow-up, and passes the canonical model ID',()=>{
  const driver=`
import assert from 'node:assert/strict';
import {mock} from 'node:test';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const captured=[], uuids=[], confirmed=[], usageLimits=[];let resolveModels,options,publish;
mock.module('@anthropic-ai/claude-agent-sdk',{namedExports:{query(input){
  if(input.options.model) options=input.options;
  let finishEvents;
  void(async()=>{for await(const message of input.prompt){captured.push(message.message.content);uuids.push(message.uuid);}})();
  return {
    supportedModels:()=>new Promise(resolve=>{resolveModels=resolve;}),
    applyFlagSettings:async()=>{},setModel:async()=>{},setPermissionMode:async()=>{},interrupt:async()=>{},
    close(){finishEvents?.({done:true});},
    [Symbol.asyncIterator](){return {next:()=>new Promise(resolve=>{finishEvents=resolve;if(input.options.model) publish=value=>resolve({value,done:false});})};},
  };
}}});
const {startClaude}=await import(${JSON.stringify(moduleUrl('hub/src/runner/claude.ts'))});
const engine=startClaude({sessionId:'fixture',cwd:'/private/tmp',prompt:'first',permissionMode:'default',model:'model:claude:claude-fable-5-1',requestInputId:'first-id',onRequestStarted:id=>confirmed.push(id),onUsageLimit:until=>usageLimits.push(until),emit(){}});
engine.send('follow-up',[],false,undefined,'second-id');await tick();assert.deepEqual(captured,[]);
resolveModels([{value:'fable',resolvedModel:'claude-fable-5-1',displayName:'Fable',supportedEffortLevels:['high']}]);
await tick();await tick();assert.deepEqual(captured,['first','follow-up']);assert.equal(options.model,'claude-fable-5-1');
assert.deepEqual(uuids,['first-id','second-id']);assert.deepEqual(confirmed,[]);
publish({type:'assistant',parent_tool_use_id:'subtask',message:{content:[]},user_message_uuid:'unrelated'});await tick();
publish({type:'assistant',parent_tool_use_id:null,message:{content:[]},user_message_uuid:'second-id'});await tick();
assert.deepEqual(confirmed,['second-id']);
const now=Math.floor(Date.now()/1000);
for (const reset of [0, now-60, now]) {
  publish({type:'rate_limit_event',rate_limit_info:{status:'rejected',rateLimitType:'five_hour',resetsAt:reset}});await tick();
}
assert.deepEqual(usageLimits,[]);
engine.close();`;
  const result=spawnSync(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',driver],{cwd:resolve(import.meta.dirname,'../..'),env:{...process.env},encoding:'utf8',timeout:6000});
  assert.equal(result.status,0,result.stderr||String(result.error));
});


test('Claude reports the effort Claude Code applies when none was chosen',()=>{
  const driver=`
import assert from 'node:assert/strict';
import {mock} from 'node:test';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const events=[];let publish,settings=0;
mock.module('@anthropic-ai/claude-agent-sdk',{namedExports:{query(input){
  const session=!Array.isArray(input.options.tools);
  let finishEvents;
  void(async()=>{for await(const _ of input.prompt);})();
  return {
    supportedModels:async()=>[{value:'default',resolvedModel:'claude-opus-5-5',displayName:'Opus',supportedEffortLevels:['low','medium','high']},{value:'sonnet',resolvedModel:'claude-sonnet-5-5',displayName:'Sonnet',supportedEffortLevels:['low','medium','high']}],
    getSettings:async()=>{settings++;return {applied:{model:'claude-opus-5-5',effort:settings>1?'high':'medium'}};},
    applyFlagSettings:async()=>{},setModel:async()=>{},setPermissionMode:async()=>{},interrupt:async()=>{},
    close(){finishEvents?.({done:true});},
    [Symbol.asyncIterator](){return {next:()=>new Promise(resolve=>{finishEvents=resolve;if(session) publish=value=>resolve({value,done:false});})};},
  };
}}});
const {startClaude}=await import(${JSON.stringify(moduleUrl('hub/src/runner/claude.ts'))});
const engine=startClaude({sessionId:'fixture',cwd:'/private/tmp',prompt:'first',permissionMode:'default',emit(m){if(m.type==='event')events.push(m.event);}});
for(let i=0;i<5;i++)await tick();
publish({type:'system',subtype:'init',model:'claude-opus-5-5',cwd:'/private/tmp',session_id:'engine'});await tick();
const started=events.find(e=>e.state==='started');
assert.equal(started.detail.reasoning_effort,'medium');
await engine.setModel('sonnet');for(let i=0;i<3;i++)await tick();
publish({type:'system',subtype:'init',model:'claude-sonnet-5-5',cwd:'/private/tmp',session_id:'engine'});await tick();
assert.equal(events.find(e=>e.state==='model_changed').detail.reasoning_effort,'high');
engine.close();`;
  const result=spawnSync(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',driver],{cwd:resolve(import.meta.dirname,'../..'),env:{...process.env},encoding:'utf8',timeout:6000});
  assert.equal(result.status,0,result.stderr||String(result.error));
});

for (const action of ['interrupt','close']) test(`AGY same-tick start then ${action} cancels the deferred initial prompt before any CLI execution`,()=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-agy-cancel-'));
  try {
    const cli=join(dir,'fake-agy'),capture=join(dir,'capture');
    writeFileSync(cli,`#!/usr/bin/env node
import {appendFileSync} from 'node:fs';appendFileSync(process.env.MODEL_CAPTURE,'unexpected CLI call\\n');
`,{mode:0o755});
    const driver=`
import assert from 'node:assert/strict';
import {startAgy} from ${JSON.stringify(moduleUrl('hub/src/runner/agy.ts'))};
const messages=[];
const engine=startAgy({sessionId:'fixture',cwd:${JSON.stringify(dir)},prompt:'must be cancelled',permissionMode:'default',emit:message=>messages.push(message)});
${action==='interrupt' ? 'await engine.interrupt();' : 'engine.close();'}
await new Promise(resolve=>setImmediate(resolve));
${action==='interrupt' ? "assert.ok(messages.some(m=>m.type==='event'&&m.event.kind==='status'&&m.event.state==='interrupted'));assert.ok(messages.some(m=>m.type==='busy'&&!m.busy));engine.close();" : ''}
`;
    const result=spawnSync(process.execPath,['--input-type=module','-e',driver],{cwd:dir,env:{...process.env,AGY_BIN:cli,MODEL_CAPTURE:capture},encoding:'utf8',timeout:4000});
    assert.equal(result.status,0,result.stderr||String(result.error));assert.equal(existsSync(capture),false,'cancelled initial input must not query models or start a CLI turn');
  } finally {rmSync(dir,{recursive:true,force:true});}
});
