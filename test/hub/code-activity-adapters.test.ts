import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// Exercise raw SDK/RPC events through production adapters, including output larger than clipResult.
for(const engine of ['claude','codex','agy'])test(`${engine}: creation evidence survives display clipping`,()=>{
 const root=mkdtempSync(join(tmpdir(),'desk-code-adapter-'));
 const url=new URL(`../../hub/src/runner/${engine}.ts`,import.meta.url).href;
 const output='x'.repeat(80000)+'\n[main abcdef123] created\n';
 try{
  let bootstrap='';
  if(engine==='claude')bootstrap=`
import {mock} from 'node:test';
let publish;
mock.module('@anthropic-ai/claude-agent-sdk',{namedExports:{query(input){
 void(async()=>{for await(const m of input.prompt){}})();
 let finish;return {supportedModels:async()=>[],applyFlagSettings:async()=>{},close(){finish?.({done:true});},[Symbol.asyncIterator](){return {next:()=>new Promise(resolve=>{finish=resolve;publish=value=>resolve({value,done:false});})};}};
}}});`;
  else {
   const cli=join(root,'cli');
   const codex=`const item={id:'call',type:'commandExecution',command:'git commit -m created',cwd:process.cwd()};
if(r.method==='turn/start'){
 write({method:'item/started',params:{threadId:'native',item}});
 write({method:'item/completed',params:{threadId:'native',item:{...item,status:'completed',exitCode:0,aggregatedOutput:output}}});
}`;
   const agy=`if(r.method==='session/prompt'){
const event=update=>write({jsonrpc:'2.0',method:'session/update',params:{sessionId:'native',update}});
event({sessionUpdate:'tool_call',toolCallId:'call',name:'run_command',rawInput:{CommandLine:'git commit -m created',Cwd:process.cwd()},status:'in_progress'});
event({sessionUpdate:'tool_call_update',toolCallId:'call',status:'completed',rawOutput:output});
}`;
   writeFileSync(cli,`#!/usr/bin/env node
import {createInterface} from 'node:readline';
const output=${JSON.stringify(output)},write=m=>console.log(JSON.stringify(m));
for await(const line of createInterface({input:process.stdin})){
 const r=JSON.parse(line);if(r.id==null||!r.method)continue;
 const result=r.method==='thread/start'?{thread:{id:'native'}}:r.method==='turn/start'?{turn:{id:'turn'}}:r.method==='session/new'?{sessionId:'native'}:r.method==='initialize'?{protocolVersion:1}:r.method.endsWith('/list')?{data:[],nextCursor:null}:{};
 write({jsonrpc:'2.0',id:r.id,result});
 ${engine==='codex'?codex:agy}
}
`,{mode:0o755});
  }
  const driver=`
import assert from 'node:assert/strict';
${bootstrap}
const {${engine==='claude'?'startClaude':engine==='codex'?'startCodex':'startAgy'}:start}=await import(${JSON.stringify(url)});
const messages=[],tick=()=>new Promise(r=>setTimeout(r,10));
const adapter=start({sessionId:'desk',cwd:process.cwd(),prompt:'fixture',permissionMode:'default',emit:m=>messages.push(m)});
try{
 ${engine==='claude'?`while(!publish)await tick();
 publish({type:'assistant',parent_tool_use_id:null,message:{content:[{type:'tool_use',id:'call',name:'Bash',input:{command:'git commit -m created'}}]}});await tick();
 publish({type:'user',parent_tool_use_id:null,message:{content:[{type:'tool_result',tool_use_id:'call',content:${JSON.stringify(output)}}]}});`:''}
 const end=Date.now()+5000;while(!messages.some(m=>m.event?.kind==='tool_result')){if(Date.now()>end)throw Error('adapter timeout');await tick();}
 const event=messages.find(m=>m.event?.kind==='tool_result').event;
 assert.deepEqual(event.codeEvidence,{commits:['abcdef123']});
 assert.ok(event.text.length<80000,'display output remains clipped');
 assert.equal(messages.find(m=>m.event?.kind==='tool').event.name,'Bash');
}finally{adapter.close();}
`;
  const result=spawnSync(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',driver],{cwd:engine==='claude'?new URL('../..',import.meta.url).pathname:root,env:{...process.env,CODEX_BIN:join(root,'cli'),AGY_BIN:join(root,'cli')},encoding:'utf8',timeout:8000});
  assert.equal(result.status,0,result.stderr||String(result.error));
 }finally{rmSync(root,{recursive:true,force:true});}
});
