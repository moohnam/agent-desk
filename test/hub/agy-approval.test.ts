import { AgyChildren } from '../../hub/src/runner/agy-children.ts';
import type { BackgroundTask } from '../../shared/protocol.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

for (const duringTurn of [false,true]) test(`agy native approvals remain one-shot and a failed strict mode blocks execution (active=${duringTurn})`, () => {
  const dir=mkdtempSync(join(tmpdir(),'desk-agy-approval-'));
  try {
    const cli=join(dir,'agy');
    writeFileSync(cli,`#!/usr/bin/env node
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
if(process.argv[2]==='models'){console.log('gemini-3.8-flash-medium');process.exit(0);}
const send=msg=>console.log(JSON.stringify({jsonrpc:'2.0',...msg}));
const ask=(id,sessionId,options)=>send({id,method:'session/request_permission',params:{
  sessionId,toolCall:{toolCallId:id,name:'run_command',rawInput:{CommandLine:id}},options}});
const selections={};
let prompt;
for await(const line of createInterface({input:process.stdin})){
  const r=JSON.parse(line);
  if(!r.method){
    selections[r.id]=r.result.outcome.optionId??r.result.outcome.outcome;
    if(Object.keys(selections).length===4){
      assert.deepEqual(selections,{first:'temporary',second:'no',foreign:'no',persistent:'cancelled'});
      send({id:prompt,result:{stopReason:'end_turn'}});
    }
    continue;
  }
  if(r.method==='session/set_mode' && r.params.modeId==='default'){
    send({id:r.id,error:{code:-32602,message:'mode rejected'}});
    continue;
  }
  if(r.method==='session/prompt'){
    assert.equal(prompt,undefined,'a failed strict mode switch must block the next prompt');
    prompt=r.id;
    const options=[{kind:'allow_always',optionId:'forever'},{kind:'allow_once',optionId:'temporary'},{kind:'reject_once',optionId:'no'}];
    ask('first','native',options);ask('second','native',options);ask('foreign','other',options);
    ask('persistent','native',[options[0]]);
    continue;
  }
  send({id:r.id,result:r.method==='initialize'?{protocolVersion:1}:r.method==='session/new'?{sessionId:'native'}:{}});
}
`,{mode:0o755});
    const adapter=new URL('../../hub/src/runner/agy.ts',import.meta.url).href;
    const driver=`
import assert from 'node:assert/strict';
import {startAgy} from ${JSON.stringify(adapter)};
const pending=new Map();
const duringTurn=${duringTurn};
await new Promise((done,fail)=>{
  const engine=startAgy({sessionId:'desk',cwd:process.cwd(),prompt:'test',permissionMode:'auto',emit(m){
    if(m.type==='approval_request'){
      pending.set(m.input.command,m.approvalId);
      if(pending.size===2){
        if(duringTurn) {
          engine.setMode('default').catch(()=>{});
          return;
        }
        engine.resolveApproval(pending.get('second'),false);
        engine.resolveApproval(pending.get('first'),true);
        engine.resolveApproval(pending.get('first'),true);
      }
    }
    if(m.type==='event' && m.event.kind==='status'){
      if(duringTurn && m.event.state==='interrupted'){engine.close();done();return;}
      if(m.event.state==='turn_done'){
        engine.setMode('default').catch(()=>{});
        engine.send('must wait for strict mode');
      } else if(m.event.state==='error'){
        engine.close();
        if(!duringTurn && /mode rejected|승인 모드/.test(m.event.detail.message))done();
        else fail(Error(m.event.detail.message));
      }
    }
  }});
});
assert.deepEqual([...pending.keys()],['first','second']);`;
    const result=spawnSync(process.execPath,['--input-type=module','-e',driver],{
      cwd:dir,env:{...process.env,AGY_BIN:cli},encoding:'utf8',timeout:8000
    });
    assert.equal(result.status,0,result.stderr||String(result.error));
  } finally {rmSync(dir,{recursive:true,force:true});}
});


test('a rejected repeat invalidates the last AGY acknowledgement until an explicit retry succeeds',()=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-agy-mode-'));
  try {
    const cli=join(dir,'agy');
    writeFileSync(cli,`#!/usr/bin/env node
import {createInterface} from 'node:readline';
import {existsSync,writeFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
if(process.argv[2]==='models'){console.log('gemini-3.8-flash-medium');process.exit(0);}
let changes=0, prompts=0;
for await(const line of createInterface({input:process.stdin})){
  const r=JSON.parse(line);
  let result={};
  if(r.method==='initialize') result={protocolVersion:1};
  if(r.method==='session/new') result={sessionId:'native'};
  if(r.method==='session/set_mode')changes++;
  if(r.method==='session/set_mode' && changes===1){
    writeFileSync('initial-mode','');
    while(!existsSync('retry-in-flight'))await wait(5);
  }
  if(r.method==='session/set_mode' && (changes===1 || changes===3)){
    console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,error:{code:-32602,message:'rejected'}}));
    continue;
  }
  if(r.method==='session/prompt'){
    if(++prompts===2 && !r.params.prompt[0].text.includes('after retry'))process.exit(1);
    result={stopReason:'end_turn'};
  }
  console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result}));
}
`,{mode:0o755});
    const runner=new URL('../../hub/src/runner/runner.ts',import.meta.url).href;
    const driver=`
import assert from 'node:assert/strict';
import {Runner} from ${JSON.stringify(runner)};
import {existsSync,writeFileSync} from 'node:fs';
const phases=[];
let turns=0, blocked=false;
await new Promise((done,fail)=>{
  const runner=new Runner('test',m=>{
    if(m.type!=='event'||m.event.kind!=='status')return;
    const {state,detail}=m.event;
    if(detail?.phase){phases.push(detail.phase);assert.equal(detail.mode,'auto');}
    if(state==='warning'){assert.match(detail.message,/#auto.*다시/);return;}
    if(state==='error'){
      assert.match(detail.message,/#auto/);blocked=true;
      queueMicrotask(()=>{runner.handle({type:'set_mode',sessionId:'s',permissionMode:'auto'});runner.handle({type:'send',sessionId:'s',text:'after retry'});});
    }
    if(state==='turn_done' && ++turns===1){
      runner.handle({type:'set_mode',sessionId:'s',permissionMode:'auto'});
      runner.handle({type:'send',sessionId:'s',text:'must be blocked'});
    }else if(state==='turn_done'){
      runner.handle({type:'close',sessionId:'s'});done();
    }
  });
  runner.handle({type:'start',sessionId:'s',engine:'agy',cwd:process.cwd(),prompt:'start',permissionMode:'auto'});
  const poll=setInterval(()=>{
    if(!existsSync('initial-mode'))return;
    clearInterval(poll);
    runner.handle({type:'set_mode',sessionId:'s',permissionMode:'auto'});
    writeFileSync('retry-in-flight','');
  },5);
});
assert.equal(blocked,true);assert.deepEqual(phases,['applied','failed','applied']);`;
    const result=spawnSync(process.execPath,['--input-type=module','-e',driver],{
      cwd:dir,env:{...process.env,AGY_BIN:cli},encoding:'utf8',timeout:8000
    });
    assert.equal(result.status,0,result.stderr||String(result.error));
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('a superseded live #ask failure preserves the newer #auto input and skips obsolete queued modes',()=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-agy-mode-race-'));
  try {
    const cli=join(dir,'agy');
    writeFileSync(cli,`#!/usr/bin/env node
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
if(process.argv[2]==='models'){console.log('gemini-3.8-flash-medium');process.exit(0);}
const emit=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m}));
const tool=name=>emit({method:'session/update',params:{sessionId:'native',update:{sessionUpdate:'tool_call',toolCallId:name,title:name,status:'completed'}}});
let prompt, modes=[];
for await(const line of createInterface({input:process.stdin})){
  const r=JSON.parse(line);
  let result={};
  if(r.method==='initialize')result={protocolVersion:1};
  if(r.method==='session/new')result={sessionId:'native'};
  if(r.method==='session/set_mode'){
    modes.push(r.params.modeId);
    if(r.params.modeId==='default'){
      tool('strict-in-flight');
      emit({id:r.id,error:{code:-32602,message:'old strict request rejected'}});
      continue;
    }
    if(prompt)emit({id:prompt,result:{stopReason:'end_turn'}});
  }
  if(r.method==='session/prompt'){
    if(!prompt){prompt=r.id;tool('first-prompt');continue;}
    assert.deepEqual(modes,['auto','default','auto']);
    assert.equal(r.params.prompt[0].text,'latest input');
    result={stopReason:'end_turn'};
  }
  emit({id:r.id,result});
}
`,{mode:0o755});
    const runner=new URL('../../hub/src/runner/runner.ts',import.meta.url).href;
    const driver=`
import assert from 'node:assert/strict';
import {Runner} from ${JSON.stringify(runner)};
let turns=0;
await new Promise((done,fail)=>{
  const runner=new Runner('test',m=>{
    if(m.type!=='event')return;
    const e=m.event;
    const mode=permissionMode=>runner.handle({type:'set_mode',sessionId:'s',permissionMode});
    if(e.kind==='tool' && e.name==='first-prompt')mode('default');
    if(e.kind==='tool' && e.name==='strict-in-flight'){
      mode('auto');mode('default');mode('auto');
      runner.handle({type:'send',sessionId:'s',text:'latest input'});
    }
    if(e.kind==='status'){
      if(['interrupted','warning','error'].includes(e.state)){runner.handle({type:'close',sessionId:'s'});fail(Error(JSON.stringify(e)));}
      if(e.state==='turn_done' && ++turns===2){runner.handle({type:'close',sessionId:'s'});done();}
    }
  },{receiptPath:process.cwd()+'/receipts.db'});
  runner.handle({type:'start',sessionId:'s',engine:'agy',cwd:process.cwd(),prompt:'first',permissionMode:'auto'});
});`;
    const result=spawnSync(process.execPath,['--input-type=module','-e',driver],{
      cwd:dir,env:{...process.env,AGY_BIN:cli},encoding:'utf8',timeout:8000
    });
    assert.equal(result.status,0,result.stderr||String(result.error));
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('agy keeps a spawned child active until the session records its idle notification',()=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-agy-child-'));
  const parent='00000000-0000-4000-8000-000000000001', child='00000000-0000-4000-8000-000000000002';
  const records=join(dir,parent,'.system_generated');
  let tasks:BackgroundTask[]=[];
  const monitor=new AgyChildren(value=>{tasks=value;},dir);
  try {
    for(const subdir of ['subagents','messages']) mkdirSync(join(records,subdir),{recursive:true});
    const update={name:'invoke_subagent',sessionUpdate:'tool_call',toolCallId:'spawn',rawInput:{Role:'worker'}};
    monitor.beforePrompt(parent);
    writeFileSync(join(records,'subagents',child+'.json'),JSON.stringify({conversationId:child,subagentDescriptor:{role:'worker'}}));
    monitor.observe(update);
    monitor.observe({...update,sessionUpdate:'tool_call_update',status:'completed'});
    assert.equal(tasks[0].state,'unknown');
    assert.equal(monitor.owns(child),true);
    writeFileSync(join(records,'messages',parent+'.json'),JSON.stringify({sender:'system',content:'Subagent '+child+' has gone idle. Done'}));
    assert.equal(monitor.owns(child),false);
    assert.deepEqual(tasks,[]);
  } finally {monitor.reset();rmSync(dir,{recursive:true,force:true});}
});

test('AGY restores only UUID-owned metadata and idle responses without assigning same-role spawn prompts',()=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-agy-details-'));
  const parent='00000000-0000-4000-8000-000000000001',child='00000000-0000-4000-8000-000000000002';
  const records=join(dir,parent,'.system_generated');const found:any[]=[],answers:any[]=[];
  const monitor=new AgyChildren(()=>{},dir,{discover:(c,existing)=>found.push([c,existing]),idle:(...args)=>answers.push(args)});
  try{
    for(const subdir of ['subagents','messages'])mkdirSync(join(records,subdir),{recursive:true});
    writeFileSync(join(records,'subagents',child+'.json'),JSON.stringify({conversationId:child,subagentDescriptor:{role:'worker'}}));
    writeFileSync(join(records,'messages',parent+'.json'),JSON.stringify({sender:'system',content:`Subagent ${child} has gone idle. This was the subagent's most recent response: recovered result`}));
    monitor.beforePrompt(parent);
    assert.equal(found.length,1);assert.equal(found[0][1],true);assert.equal(monitor.belongs(child),true);assert.equal(monitor.owns(child),false,'history does not assert currently running');
    assert.deepEqual(answers,[[child,parent+'.json','recovered result']]);
    assert.equal(monitor.belongs(parent),false);
    monitor.active(child);assert.equal(monitor.owns(child),true,'a resumed child restarts native idle monitoring');
    const next='00000000-0000-4000-8000-000000000003';
    writeFileSync(join(records,'messages',next+'.json'),JSON.stringify({sender:'system',content:`Subagent ${child} has gone idle. This was the subagent's most recent response: followup result`}));
    assert.equal(monitor.owns(child),false);assert.equal(answers.at(-1)![2],'followup result');
  }finally{monitor.reset();rmSync(dir,{recursive:true,force:true});}
});


test('AGY parent prompts recover new response-only completions once and release the idle watcher',t=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-agy-rescan-'));
  const parent='11111111-1111-4111-8111-111111111111',child='22222222-2222-4222-8222-222222222222';
  const records=join(dir,parent,'.system_generated'),answers:any[]=[],found:any[]=[],snapshots:BackgroundTask[][]=[];
  const clears=t.mock.method(globalThis,'clearInterval');
  const monitor=new AgyChildren(value=>snapshots.push(value),dir,{discover:(...args)=>found.push(args),idle:(...args)=>answers.push(args)});
  const idle=(file:string,text:string)=>writeFileSync(join(records,'messages',file+'.json'),JSON.stringify({sender:'system',content:`Subagent ${child} has gone idle. This was the subagent's most recent response: ${text}`}));
  try{
    for(const subdir of ['subagents','messages'])mkdirSync(join(records,subdir),{recursive:true});
    writeFileSync(join(records,'subagents',child+'.json'),JSON.stringify({conversationId:child}));
    monitor.beforePrompt(parent);monitor.observeUpdate(child,{sessionUpdate:'agent_message_chunk'});
    const before=clears.mock.callCount();
    idle('33333333-3333-4333-8333-333333333333','first');monitor.owns(child);
    assert.equal(answers.length,1);assert.ok(clears.mock.callCount()>before,'response-only idle also stops its timer');
    idle('44444444-4444-4444-8444-444444444444','second');monitor.beforePrompt(parent);
    assert.deepEqual(answers.map(a=>a[2]),['first','second']);
    const counts=[answers.length,found.length,snapshots.length];
    monitor.beforePrompt(parent);monitor.beforePrompt(parent);
    assert.deepEqual([answers.length,found.length,snapshots.length],counts,'unchanged files do not publish status or details again');
    monitor.observeUpdate(child,{sessionUpdate:'agent_message_chunk'});
    idle('55555555-5555-4555-8555-555555555555','third');monitor.beforePrompt(parent);
    assert.deepEqual(answers.map(a=>a[2]),['first','second','third'],'an active watcher does not suppress a parent-prompt rescan');
  }finally{monitor.reset();rmSync(dir,{recursive:true,force:true});}
});

for (const firstReply of ['original','steer']) for (const steerReason of ['end_turn','cancelled']) test(`AGY overlaps #now but keeps #later queued until both replies (${firstReply} first, steer ${steerReason})`, () => {
  const dir=mkdtempSync(join(tmpdir(),'desk-agy-steer-'));
  try {
    const cli=join(dir,'agy');
    writeFileSync(cli,`#!/usr/bin/env node
import assert from 'node:assert/strict';
import {createInterface} from 'node:readline';
import {existsSync, writeFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
if(process.argv[2]==='models'){console.log('gemini-3.8-flash-medium');process.exit(0);}
const reply=(id,result)=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
let original;
for await(const line of createInterface({input:process.stdin})){
  const r=JSON.parse(line);
  if(r.method!=='session/prompt'){
    reply(r.id,r.method==='initialize'?{protocolVersion:1}:r.method==='session/new'?{sessionId:'native'}:{});
    continue;
  }
  assert.equal(r.params.sessionId,'native');
  const text=r.params.prompt[0].text;
  if(original===undefined){assert.ok(text.endsWith('initial'));original=r.id;writeFileSync('active','');continue;}
  if(text==='steer'){
    const ids=${JSON.stringify(firstReply)}==='original'?[original,r.id]:[r.id,original];
    reply(ids[0],{stopReason:ids[0]===original?'end_turn':${JSON.stringify(steerReason)}});
    writeFileSync('partial','');
    while(!existsSync('finish'))await wait(5);
    reply(ids[1],{stopReason:ids[1]===original?'end_turn':${JSON.stringify(steerReason)}});
  }else{
    assert.equal(text,'later');
    reply(r.id,{stopReason:'end_turn'});
  }
}
`,{mode:0o755});
    const adapter=new URL('../../hub/src/runner/agy.ts',import.meta.url).href;
    const driver=`
import assert from 'node:assert/strict';
import {existsSync,writeFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {startAgy} from ${JSON.stringify(adapter)};
const endings=[]; let idle=0;
const engine=startAgy({sessionId:'desk',cwd:process.cwd(),prompt:'initial',permissionMode:'default',emit(m){
  if(m.type==='busy'&&!m.busy)idle++;
  if(m.type==='event'&&m.event.kind==='status'){
    if(m.event.state==='error')throw Error(m.event.detail.message);
    if(['interrupted','turn_done'].includes(m.event.state))endings.push(m.event.state);
  }
}});
try{
  if (${JSON.stringify(firstReply)}==='steer') while(!existsSync('active'))await wait(5);
  engine.send('steer',[],true);
  engine.send('later');
  while(!existsSync('partial'))await wait(5);
  await wait(40);
  assert.deepEqual([endings,idle],[[],0]);
  writeFileSync('finish','');
  while(!idle)await wait(5);
  assert.deepEqual([endings,idle],[[${JSON.stringify(steerReason)}==='cancelled'?'interrupted':'turn_done','turn_done'],1]);
}finally{engine.close();}
`;
    const result=spawnSync(process.execPath,['--input-type=module','-e',driver],{
      cwd:dir,env:{...process.env,AGY_BIN:cli},encoding:'utf8',timeout:8000,
    });
    assert.equal(result.status,0,result.stderr||String(result.error));
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('AGY starts a #now awaiting mode acknowledgement before the following ordinary input when its turn ends', () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-agy-mode-order-'));
  try {
    const cli = join(dir, 'agy');
    writeFileSync(cli, `#!/usr/bin/env node
import {createInterface} from 'node:readline';
import {writeFileSync} from 'node:fs';
if (process.argv[2] === 'models') { console.log('gemini-3.8-flash-medium'); process.exit(0); }
const reply = (id, result) => console.log(JSON.stringify({jsonrpc:'2.0', id, result}));
const received = [];
let original;
for await (const line of createInterface({input:process.stdin})) {
  const r = JSON.parse(line);
  if (r.method === 'session/prompt') {
    if (original === undefined) {
      original = r.id;
      writeFileSync('active', '');
    } else {
      received.push(r.params.prompt[0].text);
      reply(r.id, {stopReason:'end_turn'});
      if (received.length === 2) {
        writeFileSync('order', JSON.stringify(received));
        writeFileSync('received-both', '');
      }
    }
  } else if (r.method === 'session/set_mode' && r.params.modeId === 'auto') {
    reply(original, {stopReason:'end_turn'});
    reply(r.id, {});
  } else {
    reply(r.id, r.method === 'initialize' ? {protocolVersion:1} : r.method === 'session/new' ? {sessionId:'native'} : {});
  }
}
`, {mode:0o755});
    const adapter = new URL('../../hub/src/runner/agy.ts', import.meta.url).href;
    const driver = `
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {startAgy} from ${JSON.stringify(adapter)};
const boundaries = [];
const engine = startAgy({sessionId:'desk', cwd:process.cwd(), prompt:'original', permissionMode:'default', emit(m) {
  if (m.type === 'busy' && !m.busy) boundaries.push('idle');
  if (m.type === 'busy' && m.busy && m.inputEventId !== undefined) boundaries.push(m.inputEventId);
  if (m.type === 'event' && m.event.kind === 'status') {
    if (m.event.state === 'error') throw Error(m.event.detail.message);
    if (m.event.state === 'turn_done') boundaries.push('done');
  }
}});
try {
  while (!existsSync('active')) await wait(5);
  const changing = engine.setMode('auto');
  engine.send('steer', [], true, undefined, undefined, 222);
  engine.send('ordinary', [], false, undefined, undefined, 333);
  await changing;
  while (!existsSync('received-both')) await wait(5);
  assert.deepEqual(JSON.parse(readFileSync('order', 'utf8')), ['steer', 'ordinary']);
  while (boundaries.length < 6) await wait(5);
  assert.deepEqual(boundaries, ['done', 222, 'done', 333, 'done', 'idle']);
} finally { engine.close(); }
`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', driver], {
      cwd:dir, env:{...process.env, AGY_BIN:cli}, encoding:'utf8', timeout:8000,
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('AGY ACP maps only verified single-file requests and scoped commands to Desk rules', t => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-agy-rules-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const cli = join(dir, 'agy');
  writeFileSync(cli, `#!/usr/bin/env node
import {createInterface} from 'node:readline';
const send = msg => console.log(JSON.stringify({jsonrpc:'2.0', ...msg}));
const cwd=process.cwd(), file=cwd+'/agy';
const calls=[
  ['read_file',{Path:file,StartLine:1}],
  ['edit_file',{Path:file,Target:'a',Replacement:'b'}],
  ['write_file',{Path:cwd+'/new',Content:'hello',Overwrite:false}],
  ['run_command',{CommandLine:'git status',Cwd:cwd,BypassSandbox:false}],
  ['run_command',{CommandLine:'git status',Cwd:cwd,BypassSandbox:true}],
  ['run_command',{CommandLine:'git status'}],
  ['run_command',{CommandLine:'git status | cat',Cwd:cwd}],
  ['read_file',{Path:'relative'}],
  ['edit_file',{Path:file,TargetFile:cwd+'/other'}],
  ['write_file',{Path:cwd+'/link'}],
  ['read_file',{Path:cwd+'/missing'}],
  ['edit_file',{Path:cwd+'/new'}],
  ['read_file',{Path:cwd}],
  ['run_command',{CommandLine:'git status',Cwd:cwd+'/missing'}],
  ['run_command',{CommandLine:'git status',Cwd:cwd,additionalPermissions:{}}],
  ['write_file',{Path:cwd+'/dangling'}],
  ['read_file',{Path:cwd+'/link'}],
];
let prompt, count=0;
for await (const line of createInterface({input:process.stdin})) {
  const r=JSON.parse(line);
  if(!r.method) {
    if(r.result.outcome.optionId!=='no')process.exit(2);
    if(++count===calls.length)send({id:prompt,result:{stopReason:'end_turn'}});
  } else if(r.method==='session/prompt') {
    prompt=r.id;
    calls.forEach(([name,rawInput],i)=>send({id:'call'+i,method:'session/request_permission',
      params:{sessionId:'native',toolCall:{toolCallId:'tool'+i,name,rawInput},
        options:[{kind:'allow_once',optionId:'yes'},{kind:'reject_once',optionId:'no'}]}}));
  } else send({id:r.id,result:r.method==='initialize'?{protocolVersion:1}:r.method==='session/new'?{sessionId:'native'}:{}});
}
`, {mode:0o755});
  symlinkSync(cli,join(dir,'link'));
  symlinkSync(join(dir,'missing'),join(dir,'dangling'));
  const adapter=new URL('../../hub/src/runner/agy.ts',import.meta.url).href;
  const result=spawnSync(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import {startAgy} from ${JSON.stringify(adapter)};
    const requests=[];
    await new Promise((resolve,reject)=>{
      const engine=startAgy({sessionId:'desk',cwd:process.cwd(),prompt:'test',permissionMode:'auto',emit(m){
        if(m.type==='approval_request'){requests.push(m.permission);engine.resolveApproval(m.approvalId,false);}
        if(m.type==='event' && m.event.kind==='status' && ['turn_done','error'].includes(m.event.state)){
          engine.close(); if(m.event.state==='error')reject(Error(m.event.detail.message));else resolve();
        }
      }});
    });
    const cwd=process.cwd();
    assert.equal(requests.length,17);
    assert.deepEqual(requests.filter(q=>q.supported).map(q=>q.toolUseId),['tool0','tool1','tool2','tool3']);
    assert.deepEqual(requests.slice(0,3).map(q=>q.targets),[
      [{path:cwd+'/agy',action:'read'}],[{path:cwd+'/agy',action:'write'}],[{path:cwd+'/new',action:'write'}]]);
    assert.equal(requests[3].cwd,cwd);
    assert.equal(requests[4].reasonCode,'sandbox_bypass');
    assert.equal(requests[5].reasonCode,'unverified_cwd');
    assert.equal(requests[6].reasonCode,'command_syntax');
  `],{cwd:dir,env:{...process.env,AGY_BIN:cli},encoding:'utf8',timeout:10000});
  assert.equal(result.status,0,result.stderr||String(result.error));
});

for (const httpCap of [true, false]) test(`agy passes HTTP MCP servers only when ACP advertises http capability and reports request start (http=${httpCap})`, () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-agy-mcp-'));
  try {
    const cli = join(dir, 'agy');
    writeFileSync(cli, `#!/usr/bin/env node
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
if(process.argv[2]==='models'){console.log('gemini-3.8-flash-medium');process.exit(0);}
const send=msg=>console.log(JSON.stringify({jsonrpc:'2.0',...msg}));
for await(const line of createInterface({input:process.stdin})){
  const r=JSON.parse(line);
  if(r.method==='initialize') send({id:r.id,result:{protocolVersion:1,agentCapabilities:${httpCap ? '{mcpCapabilities:{http:true}}' : '{}'}}});
  else if(r.method==='session/new'){appendFileSync('seen.jsonl',JSON.stringify(r.params.mcpServers)+'\\n');send({id:r.id,result:{sessionId:'native-mcp'}});}
  else if(r.method==='session/prompt') send({id:r.id,result:{stopReason:'end_turn'}});
  else send({id:r.id,result:{}});
}
`, { mode: 0o755 });
    const adapter = new URL('../../hub/src/runner/agy.ts', import.meta.url).href;
    const driver = `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {startAgy} from ${JSON.stringify(adapter)};
const started=[];
let turns=0;
await new Promise((done,fail)=>{
  const engine=startAgy({
    sessionId:'desk',cwd:process.cwd(),prompt:'first',requestInputId:'req-1',permissionMode:'auto',
    mcp:{url:'http://127.0.0.1:17641/mcp',sessionCredential:'cred-1'},
    onRequestStarted:id=>started.push(id),
    emit(m){
      if(m.type==='event' && m.event.kind==='status' && m.event.state==='turn_done'){
        if(++turns===1) engine.send('second',undefined,false,undefined,'req-2');
        else { engine.close(); done(); }
      }
      if(m.type==='event' && m.event.kind==='status' && m.event.state==='error') fail(Error(m.event.detail.message));
    },
  });
});
assert.deepEqual(started,['req-1','req-2']);
const seen=JSON.parse(readFileSync('seen.jsonl','utf8').trim());
assert.deepEqual(seen,${httpCap ? `[{type:'http',name:'agent-desk-runtime',url:'http://127.0.0.1:17641/mcp',headers:[{name:'x-desk-session',value:'cred-1'}]}]` : '[]'});`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', driver], {
      cwd: dir, env: { ...process.env, AGY_BIN: cli }, encoding: 'utf8', timeout: 8000,
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('agy omits bound receipt without http MCP, skips onRequestStarted on rejected prompts, and scrubs MCP env vars', () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-agy-mcp-guard-'));
  try {
    const cli = join(dir, 'agy');
    writeFileSync(cli, `#!/usr/bin/env node
import {createInterface} from 'node:readline';
import {writeFileSync} from 'node:fs';
if(process.argv[2]==='models'){console.log('gemini-3.8-flash-medium');process.exit(0);}
writeFileSync('env.json', JSON.stringify({
  sess: process.env.AGENT_DESK_SESSION_CREDENTIAL ?? null,
  auth: process.env.AGENT_DESK_RUNNER_MCP_AUTH ?? null,
  conn: process.env.AGENT_DESK_CONNECTOR_MCP_AUTH ?? null,
}));
const send=msg=>console.log(JSON.stringify({jsonrpc:'2.0',...msg}));
for await(const line of createInterface({input:process.stdin})){
  const r=JSON.parse(line);
  if(r.method==='initialize') send({id:r.id,result:{protocolVersion:1,agentCapabilities:{mcpCapabilities:{http:false},mcp_capabilities:{http:true}}}});
  else if(r.method==='session/new') send({id:r.id,result:{sessionId:'native-guard'}});
  else if(r.method==='session/prompt') send({id:r.id,error:{code:-32603,message:'prompt rejected'}});
  else send({id:r.id,result:{}});
}
`, { mode: 0o755 });
    const runnerUrl = new URL('../../hub/src/runner/runner.ts', import.meta.url).href;
    const driver = `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {Runner} from ${JSON.stringify(runnerUrl)};
const receipts=[];
await new Promise((done,fail)=>{
  const runner=new Runner('test',m=>{
    if(m.type==='event' && m.event.kind==='status' && m.event.state==='request_receipt') receipts.push(m.event.detail.phase);
    if(m.type==='event' && m.event.kind==='status' && m.event.state==='error'){
      runner.handle({type:'close',sessionId:'s'});
      done();
    }
  },{mcp:{url:'http://127.0.0.1:17641/mcp'},receiptPath:join(process.cwd(),'receipts.db')});
  runner.handle({type:'start',sessionId:'s',engine:'agy',cwd:process.cwd(),prompt:'first',requestInputId:'req-reject',requestCredential:'cred',permissionMode:'auto'});
});
assert.deepEqual(receipts,['received'],'no bound receipt without http MCP and no started receipt on rejected prompt');
assert.deepEqual(JSON.parse(readFileSync('env.json','utf8')),{sess:null,auth:null,conn:null});`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', driver], {
      cwd: dir,
      env: {
        ...process.env,
        AGY_BIN: cli,
        AGENT_DESK_SESSION_CREDENTIAL: 'leak-sess',
        AGENT_DESK_RUNNER_MCP_AUTH: 'Bearer leak-auth',
        AGENT_DESK_CONNECTOR_MCP_AUTH: 'Bearer leak-conn',
      },
      encoding: 'utf8',
      timeout: 8000,
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
