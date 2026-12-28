import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ReplyStream} from '../../hub/src/runner/reply-stream.ts';
import {personalModel} from '../../hub/src/collaboration/runner.ts';

type Reply={kind:string;text:string;streamId?:string;revision?:number;streamComplete?:true;questions?:unknown};

test('a reply shows soon, then a few times a second, and ends with the exact final text',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const said:Reply[]=[],reply=new ReplyStream(e=>said.push(e as Reply),true);
  reply.append('  ');t.mock.timers.tick(50);assert.equal(said.length,0,'blank text is not a reply yet');
  for(let i=0;i<100;i++){reply.append('가');t.mock.timers.tick(10);}
  assert.ok(said.length>=3&&said.length<=4,String(said.length));
  assert.ok(said[0].text.length<=8,'the first words do not wait for more');
  const shown=said.length;t.mock.timers.tick(5000);
  assert.equal(said.length,shown+1,'the last words show without another piece');
  assert.equal(said.at(-1)!.text,'  '+'가'.repeat(100));
  reply.finish('최종 글\n');
  assert.deepEqual(said.at(-1),{kind:'assistant',text:'최종 글\n',streamId:said[0].streamId,revision:shown+2,streamComplete:true});
  assert.deepEqual(said.map(e=>e.revision),said.map((_,i)=>i+1));
  t.mock.timers.tick(5000);assert.equal(said.length,shown+2,'nothing follows the end');
  reply.append('다음');reply.finish();
  assert.deepEqual(said.at(-1),{kind:'assistant',text:'다음'},'a reply over before it was shown is an ordinary one');
  reply.finish();assert.equal(said.length,shown+3);
});

test('a long reply is sent less often, and a restarted one takes the same place',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const said:Reply[]=[],reply=new ReplyStream(e=>said.push(e as Reply),true);
  reply.append('가'.repeat(40_000));t.mock.timers.tick(50);
  for(let i=0;i<100;i++){reply.append('나');t.mock.timers.tick(100);}
  assert.ok(said.length<=6,String(said.length));
  reply.restart();t.mock.timers.tick(5000);const before=said.length;
  reply.append('다시');t.mock.timers.tick(5000);
  assert.equal(said.length,before+1);
  assert.deepEqual([said.at(-1)!.text,said.at(-1)!.streamId],['다시',said[0].streamId]);
  const place=said[0].streamId;
  reply.restart();t.mock.timers.tick(5000);reply.finish();
  assert.deepEqual([said.at(-1)!.text,said.at(-1)!.streamId,said.at(-1)!.streamComplete],['다시',place,true],'nothing new came: what was shown is ended');
  reply.append('안 보인 글');reply.restart();reply.finish();
  assert.equal(said.length,before+2,'what was never shown is dropped');
  const whole:Reply[]=[],plain=new ReplyStream(e=>whole.push(e as Reply));
  plain.append('조각');t.mock.timers.tick(5000);plain.finish('전체');
  assert.deepEqual(whole,[{kind:'assistant',text:'전체'}]);
});

/** Runs an adapter in a process of its own and returns what it said, with each stream as its last state. */
function run(engine:'claude'|'codex'|'pi',cli:string,script:string,streaming=true){
  const root=mkdtempSync(join(tmpdir(),'desk-reply-'));
  try{
    writeFileSync(join(root,'cli'),'#!/usr/bin/env node\n'+cli,{mode:0o755});
    writeFileSync(join(root,'models.json'),JSON.stringify({providers:{lmstudio:{baseUrl:'http://fake.invalid/v1',models:[]}}}));
    const url=new URL(`../../hub/src/runner/${engine}.ts`,import.meta.url).href;
    const driver=`
import {mock} from 'node:test';import {setTimeout as wait} from 'node:timers/promises';
let publish;
if(${engine==='claude'})mock.module('@anthropic-ai/claude-agent-sdk',{namedExports:{query(input){
 const main=!!input.options.canUseTool;let finish;
 if(main){globalThis.partial=input.options.includePartialMessages;void(async()=>{for await(const m of input.prompt){}})();}
 return {supportedModels:async()=>[],applyFlagSettings:async()=>{},close(){finish?.({done:true});},[Symbol.asyncIterator](){return {next:()=>new Promise(resolve=>{
  finish=resolve;if(main)publish=value=>{publish=undefined;resolve(value);};})};}};}}});
globalThis.fetch=async()=>Response.json({models:[{type:'llm',key:'a',loaded_instances:[{id:'a',config:{context_length:32768}}]}]});
const {start${engine[0].toUpperCase()+engine.slice(1)}:start}=await import(${JSON.stringify(url)});
const messages=[];const until=async f=>{const end=Date.now()+6000;while(!f()){if(Date.now()>end)throw Error('timeout '+JSON.stringify(messages));await wait(5);}};
const said=()=>messages.filter(m=>m.event?.kind==='assistant').map(m=>m.event);
const ended=(n=1)=>until(()=>messages.filter(m=>['turn_done','error','interrupted'].includes(m.event?.state)).length>=n);
const sdk=async value=>{await until(()=>publish);publish({value,done:false});await wait(1);};
const engine=start({sessionId:'desk',cwd:process.cwd(),prompt:'fixture',permissionMode:'default',subagents:true,assistantStreaming:${streaming},emit:m=>messages.push(m)});
try{${script}}finally{engine.close();}
console.log('RESULT'+JSON.stringify({messages,partial:globalThis.partial??null}));process.exit(0);`;
    const result=spawnSync(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',driver],{cwd:engine==='claude'?new URL('../..',import.meta.url).pathname:root,
      env:{...process.env,CODEX_BIN:join(root,'cli'),PI_BIN:join(root,'cli'),PI_CODING_AGENT_DIR:root,AGENT_DESK_DB:join(root,'data','desk.db')},encoding:'utf8',timeout:12_000});
    assert.equal(result.status,0,result.stderr||String(result.error));
    const {messages,partial}=JSON.parse(/^RESULT(.*)$/m.exec(result.stdout)![1]) as {messages:any[];partial:boolean|null};
    const order:any[]=[],streams=new Map<string,Reply>();let updates=0;
    for(const m of messages)if(m.event&&['assistant','tool'].includes(m.event.kind)){
      const held=m.event.streamId&&streams.get(m.event.streamId);
      if(held){assert.equal(m.event.revision,held.revision!+1);updates++;Object.assign(held,m.event);continue;}
      const said={...m.event};order.push(said);if(said.streamId)streams.set(said.streamId,said);
    }
    assert.ok([...streams.values()].every(e=>e.streamComplete),'no reply is left being written');
    return {messages,partial,updates,order:order.map(e=>e.kind==='tool'?'<'+e.name+'>':e.text)};
  }finally{rmSync(root,{recursive:true,force:true});}
}

for(const streaming of [true,false])test(`Claude writes its own text only, around tools and subagents (streaming=${streaming})`,()=>{
  const {order,updates,messages,partial}=run('claude','',`
const part=(event,parent=null)=>sdk({type:'stream_event',parent_tool_use_id:parent,event});
const text=(t,parent)=>part({type:'content_block_delta',index:0,delta:{type:'text_delta',text:t}},parent);
const whole=(content,parent=null)=>sdk({type:'assistant',parent_tool_use_id:parent,message:{content}});
await part({type:'message_start',message:{}});await text('도구 ');await wait(80);await text('앞');await text('서브 조각','agent');await wait(450);
await part({type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'생각'}});
await whole([{type:'text',text:'도구 앞\\n'}]);
await whole([{type:'tool_use',id:'t',name:'Bash',input:{command:'x'}}]);
await whole([{type:'text',text:'서브 에이전트의 글'}],'agent');
await part({type:'message_start',message:{}});await text('끊긴 ');await wait(80);
await part({type:'message_start',message:{}});await text('다시 쓴 ');await wait(450);
await whole([{type:'text',text:'다시 쓴 답'}]);await whole([{type:'text',text:'둘째 문단'}]);
await sdk({type:'result',subtype:'success',num_turns:1});await ended();`,streaming);
  assert.deepEqual(order,['도구 앞\n','<Bash>','다시 쓴 답','둘째 문단']);
  assert.equal(partial,streaming||null,'asks for pieces only when they are shown');
  assert.equal(updates>0,streaming);
  assert.ok(!JSON.stringify(messages.filter(m=>m.type==='event')).includes('서브'));
  if(streaming)assert.deepEqual(messages.filter(m=>m.event?.kind==='assistant').map(m=>m.event.text),
    ['도구 ','도구 앞','도구 앞\n','끊긴 ','다시 쓴 ','다시 쓴 답','둘째 문단'],'every piece is the main text so far');
});

test('Claude ends what a broken request wrote before the tool its retry calls',()=>{
  const cli=`
const part=event=>sdk({type:'stream_event',parent_tool_use_id:null,event}),begin=()=>part({type:'message_start',message:{}});
const text=t=>part({type:'content_block_delta',index:0,delta:{type:'text_delta',text:t}});
const whole=(...content)=>sdk({type:'assistant',parent_tool_use_id:null,message:{content}});
const tool=async()=>{await whole({type:'tool_use',id:'t',name:'Bash',input:{command:'x'}});await sdk({type:'user',parent_tool_use_id:null,message:{content:[{type:'tool_result',tool_use_id:'t',content:'ok'}]}});};
const done=async()=>{await sdk({type:'result',subtype:'success',num_turns:1});await ended();};
await begin();await text('끊긴 글');await wait(80);`;
  const answer="await begin();await text('결과');await wait(80);await whole({type:'text',text:'결과입니다'});await done();";
  assert.deepEqual(run('claude','',cli+'await begin();await tool();'+answer).order,['끊긴 글','<Bash>','결과입니다']);
  assert.deepEqual(run('claude','',cli+'await tool();'+answer).order,['끊긴 글','<Bash>','결과입니다'],'also when the retry is not streamed');
  // run() checks that no reply is left open.
  assert.deepEqual(run('claude','',cli+'await begin();await tool();await done();').order,['끊긴 글','<Bash>']);
  assert.deepEqual(run('claude','',cli+'await begin();await done();').order,['끊긴 글']);
});

test('Claude ends what it was writing when the turn stops or the process dies',()=>{
  const part="await sdk({type:'stream_event',parent_tool_use_id:null,event:{type:'content_block_delta',delta:{type:'text_delta',text:'쓰다 만 글'}}});";
  for(const wait_ of ['','await wait(80);']){
    assert.deepEqual(run('claude','',part+wait_+"await sdk({type:'result',subtype:'error_during_execution',is_error:true,num_turns:1});await ended();").order,['쓰다 만 글']);
    assert.deepEqual(run('claude','',part+wait_+"await until(()=>publish);publish({done:true});await until(()=>messages.some(m=>m.type==='closed'));").order,['쓰다 만 글']);
  }
});

const codex=(turn:string)=>`import {createInterface} from 'node:readline';import {setTimeout as wait} from 'node:timers/promises';
const write=m=>console.log(JSON.stringify(m));const note=(method,params)=>write({method,params:{threadId:'native',turnId:'turn',...params}});
const delta=(itemId,delta,threadId='native')=>note('item/agentMessage/delta',{itemId,delta,threadId});
const start=item=>note('item/started',{item}),done=item=>note('item/completed',{item});
for await(const line of createInterface({input:process.stdin})){const r=JSON.parse(line);if(r.id==null||!r.method)continue;
 write({id:r.id,result:r.method==='thread/start'?{thread:{id:'native'}}:r.method==='turn/start'?{turn:{id:'turn'}}:r.method.endsWith('/list')?{data:[],nextCursor:null}:{}});
 if(r.method==='turn/start'){${turn}}}`;
const over="note('turn/completed',{turn:{id:'turn',status:'completed'}});";

for(const streaming of [true,false])test(`Codex writes each message in its place, and one cut off is written again there (streaming=${streaming})`,()=>{
  const {order,updates,messages}=run('codex',codex(`
start({type:'agentMessage',id:'a',text:''});delta('a','도구 ');delta('s','서브 조각','child');await wait(80);delta('a','앞');done({type:'agentMessage',id:'a',text:'도구 앞\\n'});
start({type:'commandExecution',id:'c',command:'x'});done({type:'commandExecution',id:'c',status:'completed',exitCode:0});
start({type:'agentMessage',id:'b',text:''});delta('b','끊긴 글');await wait(80);note('error',{willRetry:true,error:{message:'again'}});
start({type:'agentMessage',id:'d',text:''});delta('d','다시 ');await wait(450);done({type:'agentMessage',id:'d',text:'다시 쓴 답'});
start({type:'agentMessage',id:'q',text:'',delivery:'async'});delta('q','어느 쪽');await wait(80);
done({type:'agentMessage',id:'q',text:'어느 쪽으로 할까요?',delivery:'async',questions:[{title:'방향',options:['왼쪽']}]});${over}`),'await ended();',streaming);
  assert.deepEqual(order,['도구 앞\n','<Bash>','다시 쓴 답','어느 쪽으로 할까요?']);
  assert.equal(updates>0,streaming);
  if(streaming)assert.deepEqual(messages.filter(m=>m.event?.kind==='assistant').map(m=>m.event.text),
    ['도구 ','도구 앞\n','끊긴 글','다시 ','다시 쓴 답','어느 쪽으로 할까요?'],'every piece is the main text so far');
  const asked=messages.filter(m=>m.event?.kind==='assistant'&&m.event.text.startsWith('어느'));
  assert.deepEqual(asked.map(m=>[m.event.streamId,m.event.questions]),[[undefined,[{title:'방향',options:['왼쪽']}]]],'a question comes once and whole');
});

test('Codex ends what it was writing when the turn stops, the process dies or a retry says nothing',()=>{
  const part="delta('a','쓰다 만 글');await wait(80);";
  assert.deepEqual(run('codex',codex(part+"note('turn/completed',{turn:{id:'turn',status:'interrupted'}});"),'await ended();').order,['쓰다 만 글']);
  assert.deepEqual(run('codex',codex(part+'process.exit(1);'),"await until(()=>messages.some(m=>m.type==='closed'));").order,['쓰다 만 글']);
  assert.deepEqual(run('codex',codex(part+`note('error',{willRetry:true});done({type:'agentMessage',id:'b',text:'한 번에 온 답'});${over}`),'await ended();').order,['한 번에 온 답']);
  assert.deepEqual(run('codex',codex(part+`note('error',{willRetry:true});start({type:'commandExecution',id:'c',command:'x'});
delta('b','도구 뒤');done({type:'agentMessage',id:'b',text:'도구 뒤'});${over}`),'await ended();').order,['쓰다 만 글','<Bash>','도구 뒤']);
});

test('Codex asks in a new post after a reply that was cut off, and drops pieces of a turn that ended',()=>{
  const {messages,order}=run('codex',codex(`start({type:'agentMessage',id:'a',text:''});delta('a','끊긴 글');await wait(80);note('error',{willRetry:true});
start({type:'agentMessage',id:'q',text:'',delivery:'async'});done({type:'agentMessage',id:'q',text:'어느 쪽?',delivery:'async',questions:[{title:'방향',options:['왼쪽']}]});${over}
delta('late','늦은 조각');await wait(80);delta('late',' 더');`),'await ended();await wait(250);');
  assert.deepEqual(order,['끊긴 글','어느 쪽?']);
  assert.deepEqual(messages.filter(m=>m.event?.questions).map(m=>m.event),[{kind:'assistant',text:'어느 쪽?',questions:[{title:'방향',options:['왼쪽']}]}]);
});

const pi=(turn:string)=>`import {createInterface} from 'node:readline';import {setTimeout as wait} from 'node:timers/promises';
const send=m=>console.log(JSON.stringify(m));const delta=(delta,contentIndex=0,type='text_delta')=>send({type:'message_update',usage:{},assistantMessageEvent:{type,contentIndex,delta}});
const end=(...text)=>send({type:'message_end',message:{role:'assistant',content:text.map(text=>({type:'text',text}))}});
send({type:'extension_ui_request',method:'setStatus',statusKey:'agent-desk'});
for await(const line of createInterface({input:process.stdin})){const m=JSON.parse(line);
 send({type:'response',id:m.id,success:true,data:m.type==='get_state'?{sessionId:'fake',model:{id:'a'}}:m.message==='/desk-refresh-models'?{disposition:'handled'}:{}});
 if(m.type==='prompt'&&m.message==='fixture'){${turn}}}`;

test('Pi writes text blocks as they are joined in the end, and ends what is left',()=>{
  const {order,updates,messages}=run('pi',pi(`delta('생각',0,'thinking_delta');delta('첫 ',1);await wait(80);delta('글',1);delta('둘째',2);await wait(450);
end('첫 글','둘째');send({type:'tool_execution_start',toolCallId:'t',toolName:'bash',args:{command:'x'}});send({type:'tool_execution_end',toolCallId:'t',result:{content:[]}});
delta('쓰다 만 글');await wait(80);send({type:'agent_settled',aborted:true});`),'await ended();');
  assert.deepEqual(order,['첫 글\n둘째','<Bash>','쓰다 만 글']);
  assert.ok(updates>=2);
  assert.ok(messages.some(m=>m.event?.text==='첫 글\n둘째'&&!m.event.streamComplete),'what shows while writing is the final text so far');
  assert.deepEqual(run('pi',pi("delta('쓰다 만 글');await wait(80);process.exit(1);"),"await until(()=>messages.some(m=>m.type==='closed'));").order,['쓰다 만 글']);
});

test('a shared request gives its answer only once the model has ended, never what it is writing',async t=>{
  const root=mkdtempSync(join(tmpdir(),'desk-shared-reply-'));
  const saved={PATH:process.env.PATH,HOME:process.env.HOME,CODEX_HOME:process.env.CODEX_HOME,CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR};
  t.after(()=>{for(const [k,v] of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v;rmSync(root,{recursive:true,force:true});});
  const bin=join(root,'bin'),cwd=join(root,'shared','work');
  const {mkdirSync,existsSync,readFileSync}=await import('node:fs');
  for(const dir of [bin,cwd,join(root,'.codex')])mkdirSync(dir,{recursive:true});
  writeFileSync(join(root,'.codex','auth.json'),'{}');
  writeFileSync(join(bin,'codex'),`#!${process.execPath}
import {writeFileSync} from 'node:fs';import {setTimeout as wait} from 'node:timers/promises';
if(process.argv[2]==='debug'){console.log(JSON.stringify({models:[{slug:'m'}]}));process.exit(0);}
const say=m=>console.log(JSON.stringify(m));say({type:'thread.started',thread_id:'native'});say({type:'item.updated',item:{type:'agent_message',text:'검사 전 글'}});
writeFileSync(${JSON.stringify(join(root,'writing'))},JSON.stringify(process.argv.slice(2)));await wait(150);say({type:'item.completed',item:{type:'agent_message',text:'최종 답'}});
`,{mode:0o755});
  writeFileSync(join(bin,'claude'),`#!${process.execPath}
import {writeFileSync} from 'node:fs';import {setTimeout as wait} from 'node:timers/promises';
writeFileSync(${JSON.stringify(join(root,'writing'))},JSON.stringify(process.argv.slice(2)));await wait(150);
const result={type:'result',session_id:'native',result:'최종 답'};console.log(JSON.stringify(process.argv.includes('--verbose')?[result]:result));
`,{mode:0o755});
  writeFileSync(join(bin,'package.json'),'{"type":"module"}');
  Object.assign(process.env,{PATH:bin+':'+process.env.PATH,HOME:root});delete process.env.CODEX_HOME;delete process.env.CLAUDE_CONFIG_DIR;
  for(const engine of ['codex','claude'] as const){
    rmSync(join(root,'writing'),{force:true});
    let settled=false;
    const answer=personalModel(cwd)(engine,undefined,'질문',new AbortController().signal).finally(()=>{settled=true;});
    const end=Date.now()+8000;while(!existsSync(join(root,'writing'))&&!settled&&Date.now()<end)await new Promise(r=>setTimeout(r,5));
    assert.equal(settled,false,'nothing is given while it is being written');
    assert.deepEqual(await answer,{native:'native',output:'최종 답'});
    assert.ok(!/partial|stream-json/.test(readFileSync(join(root,'writing'),'utf8')),'and it is not asked for pieces');
  }
});
