import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const adapter = new URL('../../hub/src/runner/agy.ts',import.meta.url).href;
const current = 'gemini-3.8-pro-medium';

function run(options: Record<string,unknown>, driver: string, native = '') {
  const dir = mkdtempSync(join(tmpdir(),'desk-agy-model-fork-'));
  try {
    const cli = join(dir,'agy');
    writeFileSync(cli,`#!/usr/bin/env node
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const log=${JSON.stringify(join(dir,'calls'))};
if(process.argv[2]==='models'){
  appendFileSync(log,JSON.stringify({method:'models'})+'\\n');
  console.log('gemini-3.8-flash-medium\\ngemini-3.8-pro-medium\\ngemini-3.8-pro-high\\ngemini-4.0-pro-high');
  process.exit(0);
}
const reply=(id,result)=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
for await(const line of createInterface({input:process.stdin})){
  const r=JSON.parse(line);appendFileSync(log,JSON.stringify(r)+'\\n');
  let result={};
  if(r.method==='initialize')result={protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{},fork:{}}}};
  if(r.method==='session/new')result={sessionId:'new-native',models:{currentModelId:${JSON.stringify(current)}}};
  if(r.method==='session/resume')result={models:{currentModelId:${JSON.stringify(current)}}};
  if(r.method==='session/fork')result={sessionId:'child-native'};
  if(r.method==='session/prompt')result={stopReason:'end_turn'};
  ${native}
  reply(r.id,result);
}
`,{mode:0o755});
    const result=spawnSync(process.execPath,['--input-type=module','-e',`
import assert from 'node:assert/strict';
import {startAgy} from ${JSON.stringify(adapter)};
const messages=[];
let engine;
await new Promise((done,fail)=>{
  engine=startAgy({sessionId:'desk',cwd:process.cwd(),prompt:'first',permissionMode:'default',...${JSON.stringify(options)},emit(m){
    messages.push(m);
    ${driver}
  }});
});
engine.close();
`],{cwd:dir,env:{...process.env,AGY_BIN:cli},encoding:'utf8',timeout:8000});
    assert.equal(result.status,0,result.stderr||String(result.error));
    return readFileSync(join(dir,'calls'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  } finally {rmSync(dir,{recursive:true,force:true});}
}

const finish = `if(m.type==='event'&&m.event.kind==='status'){
  if(m.event.state==='error'){engine.close();fail(Error(m.event.detail.message));}
  if(m.event.state==='turn_done')done();
}`;

for(const resume of [undefined,'original-native']) test(`AGY preserves the engine-selected model without reading the catalog (resume=${resume})`,()=>{
  const calls=run({resume},finish);
  assert.equal(calls.some(c=>c.method==='models'||c.method==='session/set_model'),false);
  assert.equal(calls.find(c=>c.method==='session/prompt').params.sessionId,resume??'new-native');
});

test('AGY applies an initial effort-only request to the actual default model revision',()=>{
  const calls=run({effort:'high'},finish);
  assert.deepEqual(calls.filter(c=>c.method==='session/set_model').map(c=>c.params.modelId),['gemini-3.8-pro-high']);
  assert.ok(calls.findIndex(c=>c.method==='session/new')<calls.findIndex(c=>c.method==='models'));
});

test('AGY effort changes preserve the native default family and revision across process restarts',()=>{
  const calls=run({},`if(m.type==='event'&&m.event.kind==='status'){
    if(m.event.state==='error'){engine.close();fail(Error(m.event.detail.message));}
    if(m.event.state==='turn_done'){
      if(messages.filter(x=>x.type==='event'&&x.event.kind==='status'&&x.event.state==='turn_done').length===1){
        engine.setModel(undefined,'high').then(()=>engine.send('second'),fail);
      }else done();
    }
  }`);
  assert.deepEqual(calls.filter(c=>c.method==='session/set_model').map(c=>c.params.modelId),['gemini-3.8-pro-high']);
  assert.equal(calls.find(c=>c.method==='session/resume').params.sessionId,'new-native');
});

test('AGY blocks effort-only requests when ACP does not identify the current model',()=>{
  const calls=run({effort:'high'},`if(m.type==='event'&&m.event.kind==='status'&&m.event.state==='error'){
    assert.match(m.event.detail.message,/현재 모델/);done();
  }`,`if(r.method==='session/new')result={sessionId:'new-native'};`);
  assert.equal(calls.some(c=>c.method==='models'||c.method==='session/set_model'||c.method==='session/prompt'),false);
});

test('AGY rejects an unsupported effort without switching to another default model revision',()=>{
  const calls=run({effort:'ultra'},`if(m.type==='event'&&m.event.kind==='status'&&m.event.state==='error'){
    assert.match(m.event.detail.message,/ultra effort를 지원하지/);done();
  }`);
  assert.equal(calls.some(c=>c.method==='session/set_model'||c.method==='session/prompt'),false);
});

test('AGY forks once, resumes only its child, and retains that child after a model change',()=>{
  const calls=run({resume:'original-native',fork:true},`if(m.type==='event'&&m.event.kind==='status'){
    if(m.event.state==='error'){engine.close();fail(Error(m.event.detail.message));}
    if(m.event.state==='turn_done'){
      if(messages.filter(x=>x.type==='event'&&x.event.kind==='status'&&x.event.state==='turn_done').length===1){
        engine.setModel('flash').then(()=>engine.send('second'),fail);
      }else {
        assert.deepEqual(messages.filter(x=>x.type==='engine_session').map(x=>x.engineSessionId),['child-native']);
        done();
      }
    }
  }`);
  assert.deepEqual(calls.filter(c=>c.method==='session/fork').map(c=>c.params.sessionId),['original-native']);
  assert.deepEqual(calls.filter(c=>c.method==='session/resume').map(c=>c.params.sessionId),['child-native']);
  assert.deepEqual(calls.filter(c=>c.method==='session/prompt').map(c=>c.params.sessionId),['child-native','child-native']);
  assert.equal(calls.some(c=>c.method==='session/new'),false);
  assert.equal(calls.find(c=>c.method==='session/set_model').params.modelId,'gemini-3.8-flash-medium');
  const firstPrompt=calls.findIndex(c=>c.method==='session/prompt');
  assert.equal(calls.slice(0,firstPrompt).some(c=>c.method==='models'||c.method==='session/set_model'),false);
});

for(const failure of ['unsupported','same-id','missing-source']) test(`AGY fails fork safely without starting or modifying the source (${failure})`,()=>{
  const calls=run({resume:failure==='missing-source'?undefined:'original-native',fork:true},`
    if(m.type==='event'&&m.event.kind==='status'&&m.event.state==='error'){
      assert.match(m.event.detail.message,${failure==='unsupported'?'/session\\/fork/':failure==='same-id'?'/자식 세션 ID/':'/원본 세션 ID/'});done();
    }
  `,failure==='unsupported'?`if(r.method==='initialize')result={protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}};`
    :failure==='same-id'?`if(r.method==='session/fork')result={sessionId:'original-native'};`: '');
  assert.equal(calls.some(c=>['session/new','session/resume','session/set_model','session/prompt'].includes(c.method)),false);
});

test('a CLI with fork alone can use its new child immediately',()=>{
  const calls=run({resume:'original-native',fork:true},finish,
    `if(r.method==='initialize')result={protocolVersion:1,agentCapabilities:{sessionCapabilities:{fork:{}}}};`);
  assert.equal(calls.find(c=>c.method==='session/prompt').params.sessionId,'child-native');
  assert.ok(!calls.some(c=>['session/load','session/resume','session/new'].includes(c.method)));
});

test('a different effort resolving to the running model keeps its existing process',()=>{
  const calls=run({model:'flash'},`if(m.type==='event' && m.event.kind==='status'){
    if(m.event.state==='error')fail(Error(m.event.detail.message));
    if(m.event.state==='turn_done'){
      if(messages.filter(x=>x.event?.state==='turn_done').length===1)
        engine.setModel('flash','high').then(()=>engine.send('second'),fail);
      else done();
    }
  }`);
  assert.equal(calls.filter(c=>c.method==='session/prompt').length,2);
  assert.equal(calls.filter(c=>c.method==='initialize').length,1);
});

test('AGY accepts reused message IDs from a replacement process',()=>{
  const calls=run({},`if(m.event?.state==='error')fail(Error(m.event.detail.message));
    if(m.event?.state==='turn_done'){
      if(messages.filter(x=>x.event?.state==='turn_done').length===1)
        engine.setModel('flash').then(()=>engine.send('second'),fail);
      else {
        assert.deepEqual(messages.filter(x=>x.event?.kind==='assistant').map(x=>x.event.text),['first output','second output']);
        done();
      }
    }`,`if(r.method==='session/prompt')console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',
      params:{sessionId:r.params.sessionId,update:{sessionUpdate:'agent_message_chunk',messageId:'same-id',
        content:{type:'text',text:r.params.prompt[0].text==='second'?'second output':'first output'}}}}));`);
  assert.equal(calls.filter(c=>c.method==='initialize').length,2);
});
