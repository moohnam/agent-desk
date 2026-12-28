import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {request,type Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after,test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Access} from '../../hub/src/access.ts';
import {createHttpServer} from '../../hub/src/http.ts';
import {SharedRuntime} from '../../hub/src/runner/shared-runtime.ts';
import type {StartOptions} from '../../hub/src/runner/engine.ts';

const root=mkdtempSync(join(tmpdir(),'claude-start-'));
after(()=>rmSync(root,{recursive:true,force:true}));
mkdirSync(join(root,'data'));

/** Runs the real adapter over a stand-in SDK; `script` ends by setting `result`. */
function run(script:string){
  const url=(path:string)=>JSON.stringify(new URL(`../../hub/src/runner/${path}`,import.meta.url).href);
  const driver=`
import {mock} from 'node:test';import {setTimeout as wait} from 'node:timers/promises';
const real=Date.now;let skew=0;Date.now=()=>real()+skew;
const models=[{value:'claude-fable-5-1',displayName:'Fable'}];let reads=0,list=async()=>models,mcp=[];
const delivered=[],messages=[];let publish;
mock.module('@anthropic-ai/claude-agent-sdk',{namedExports:{query(input){
 const main=!!input.options.canUseTool;let finish;
 if(main)void(async()=>{for await(const m of input.prompt)delivered.push(m);})();
 return {supportedModels:()=>{reads++;return list();},initializationResult:async()=>({}),mcpServerStatus:async()=>mcp,applyFlagSettings:async()=>{},
  close(){finish?.({done:true});},[Symbol.asyncIterator](){return {next:()=>new Promise(resolve=>{finish=resolve;if(main)publish=value=>resolve({value,done:false});})};}};}}});
const {startClaude}=await import(${url('claude.ts')});
const {runnerModelCatalogs}=await import(${url('model-catalog.ts')});
const until=async f=>{const end=real()+5000;while(!f()){if(real()>end)throw Error('timeout '+JSON.stringify(messages));await wait(5);}};
const start=model=>startClaude({sessionId:'desk',cwd:process.cwd(),prompt:'fixture',permissionMode:'default',...(model&&{model}),emit:m=>messages.push(m)});
let result;${script}
console.log('RESULT'+JSON.stringify(result));process.exit(0);`;
  const done=spawnSync(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',driver],{cwd:new URL('../..',import.meta.url).pathname,
    env:{...process.env,ANTHROPIC_API_KEY:'fixture',RUNNER_LOG:join(root,'data','runner.log'),AGENT_DESK_DB:join(root,'data','desk.db')},encoding:'utf8',timeout:15_000});
  assert.equal(done.status,0,done.stderr||String(done.error));
  return JSON.parse(/^RESULT(.*)$/m.exec(done.stdout)![1]);
}

test('the first input never waits for the model list to be refreshed',()=>{
  assert.deepEqual(run(`
await runnerModelCatalogs.read('claude');
skew=3_600_000;list=()=>new Promise(()=>{});
start('model:claude:claude-fable-5-1');await until(()=>delivered.length===1);
start();await until(()=>delivered.length===2);
result={reads};`),{reads:2},'one refresh was under way meanwhile');
});

test('MCP server names stay on the runner: other desks and phones get numbers',async()=>{
  const event=run(`
mcp=[{name:'claude.ai SECRET-MCP',status:'connected'}];
start();await until(()=>delivered.length===1);await wait(20);
publish({type:'system',subtype:'init',session_id:'s',model:'m',cwd:'/',mcp_servers:[...mcp,{name:'SECRET-LATE',status:'pending'}]});
await until(()=>messages.some(m=>m.event?.state==='started'));
result=messages.find(m=>m.event?.state==='started').event;`);
  const {startup}=event.detail;
  assert.deepEqual(Object.keys(startup),['initMs','promptMs','requestMs','mcpCount','mcpMaxMs'],'every step was timed');
  assert.equal(startup.mcpCount,2);
  assert.match(readFileSync(join(root,'data','mcp-startup.log'),'utf8'),/"claude\.ai SECRET-MCP":\d+,"SECRET-LATE":null/);

  const starts:StartOptions[]=[],project=join(root,'project');mkdirSync(project);
  const runtime=new SharedRuntime(join(root,'runner'),'shared@worker',{start:o=>{starts.push(o);return {send(){},resolveApproval(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},close(){}};}});
  const access=new Access(join(root,'access-token'),4317,undefined,['desk.test']);
  const servers:Server[]=[],stream=new AbortController();
  const listen=async(server:Server)=>{servers.push(server);await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));return (server.address() as {port:number}).port;};
  try{
    const {workspace}=runtime,peer=workspace.grant('peer'),origin=`http://127.0.0.1:${await listen(workspace.server())}`;
    const task=workspace.execute(peer.id,{id:randomUUID(),method:'POST',path:'/compose',body:{text:`@file:shared@worker:${project} #claude 시작`}}).body;
    for(const end=Date.now()+5000;!starts.length&&Date.now()<end;){runtime.exchange();await delay(10);}
    const headers={authorization:`Bearer ${peer.token}`,'x-workspace-id':workspace.id};let streamed='';
    const live=await fetch(origin+'/v1/stream',{headers,signal:stream.signal});
    void(async()=>{try{for await(const chunk of live.body! as any)streamed+=new TextDecoder().decode(chunk);}catch{}})();
    starts[0].emit({type:'event',sessionId:starts[0].sessionId,event});runtime.exchange();
    for(const end=Date.now()+5000;!streamed.includes('requestMs')&&Date.now()<end;)await delay(10);
    const read=(path:string)=>fetch(`${origin}/v1/read?path=${encodeURIComponent(path)}`,{headers}).then(r=>r.text());
    const port=await listen(createHttpServer(runtime.hub,access,join(root,'uploads')));
    const cookie=access.addDevice('Phone','127.0.0.1').map(value=>value.split(';')[0]).join('; ');
    const phone=await new Promise<string>((resolve,reject)=>request({port,host:'127.0.0.1',path:`/api/tasks/${task.id}/events`,headers:{host:'desk.test',cookie}},response=>{
      let body='';response.on('data',chunk=>body+=chunk).on('end',()=>resolve(body));}).on('error',reject).end());
    for(const [where,body] of Object.entries({stream:streamed,events:await read(`/tasks/${task.id}/events`),phone})){
      assert.match(body,/"mcpCount":2/,where);assert.doesNotMatch(body,/SECRET/,where);
    }
    assert.doesNotMatch(await read('/feed'),/SECRET/);
  }finally{stream.abort();for(const server of servers){server.closeAllConnections();await new Promise(r=>server.close(r));}runtime.close();}
});
