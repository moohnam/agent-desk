import {tmpdir} from 'node:os';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// No real Pi or LM Studio: both endpoints are owned by this test.
test('closing during set_model retains the lease until the child exits', async () => {
 const root=mkdtempSync(join(tmpdir(),'desk-pi-lease-'));
 process.env.TMPDIR=root;
 process.env.PI_CODING_AGENT_DIR=root;
 const cli=join(root,'fake-pi.mjs'), marker=join(root,'model-request'), pidFile=join(root,'pid'), exitGate=join(root,'exit');
 writeFileSync(cli,`#!/usr/bin/env node
import {createInterface} from 'node:readline';
import {writeFileSync,existsSync} from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
process.on('SIGTERM',()=>{const timer=setInterval(()=>{if(existsSync(${JSON.stringify(exitGate)})){clearInterval(timer);process.exit(0);}},10);});
const send=m=>console.log(JSON.stringify(m));
send({type:'extension_ui_request',method:'setStatus',statusKey:'agent-desk'});
for await(const line of createInterface({input:process.stdin})) {
 const m=JSON.parse(line);
 const reply=data=>send({type:'response',id:m.id,success:true,data});
 if(m.type==='get_state')reply({sessionId:'fake',model:{id:'a'}});
 else if(m.type==='set_model')writeFileSync(${JSON.stringify(marker)},'waiting');
 else if(m.type==='prompt'&&m.message==='/desk-refresh-models')reply({disposition:'handled'});
 else if(m.type==='prompt'){reply({disposition:'started'});send({type:'agent_settled'});}
 else reply({});
}
`,{mode:0o755});
 process.env.PI_BIN=cli;
 let loaded='a';const changes:string[]=[];
 const server=createServer(async(req,res)=>{
  let body='';for await(const c of req)body+=c;
  const value=body?JSON.parse(body):{};
  res.setHeader('Content-Type','application/json');
  if(req.url==='/api/v1/models')res.end(JSON.stringify({models:['a','b','c'].map(key=>({type:'llm',key,loaded_instances:loaded===key?[{id:key,config:{context_length:32768}}]:[]}))}));
  else if(req.url==='/api/v1/models/unload'){changes.push('unload:'+value.instance_id);loaded='';res.end('{}');}
  else if(req.url==='/api/v1/models/load'){changes.push('load:'+value.model);loaded=value.model;res.end(JSON.stringify({status:'loaded',instance_id:loaded}));}
  else {res.statusCode=404;res.end('{}');}
 });
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 const port=(server.address() as any).port;assert.notEqual(port,4317);
 const baseUrl=`http://127.0.0.1:${port}/v1`;
 writeFileSync(join(root,'models.json'),JSON.stringify({providers:{lmstudio:{baseUrl,models:[]}}}));
 const {startPi}=await import('../../hub/src/runner/pi.ts');
 const {LmStudio,lmModels}=await import('../../hub/src/runner/lmstudio.ts');
 let done!:()=>void,fail!:(error:Error)=>void;const first=new Promise<void>((resolve,reject)=>{done=resolve;fail=reject;});
 const engine=startPi({sessionId:'s',cwd:root,prompt:'first',model:'model:pi:lmstudio/a',permissionMode:'default',emit(m){if(m.type==='closed')fail(new Error(m.error));if(m.type==='event'&&m.event.kind==='status'&&m.event.state==='turn_done')done();}});
 const waitFor=async(f:()=>boolean)=>{const until=Date.now()+15000;while(!f()){if(Date.now()>until)throw Error('timeout');await new Promise(r=>setTimeout(r,10));}};
 try {
  await Promise.race([first,new Promise((_,rej)=>setTimeout(()=>rej(Error('first turn timeout')),15000).unref())]);
  await engine.setModel!('model:pi:lmstudio/b');engine.send('second');
  await waitFor(()=>existsSync(marker));
  const pid=Number(readFileSync(pidFile,'utf8'));
  engine.close();await new Promise(r=>setTimeout(r,50));
  let alive=true;try{process.kill(pid,0);}catch{alive=false;}
  let otherAllowed=false;
  try{const other=await lmModels.acquire(new LmStudio({baseUrl}),'other','c',32768);otherAllowed=true;other.release();}catch{}
  assert.equal(alive,true);
  assert.equal(otherAllowed,false,'model b must remain protected until the fake Pi exits');
  assert.deepEqual(changes,['unload:a','load:b']);
  writeFileSync(exitGate,'exit');
  await waitFor(()=>{try{process.kill(pid,0);return false;}catch{return true;}});
  const afterExit=await lmModels.acquire(new LmStudio({baseUrl}),'after-exit','c',32768);afterExit.release();
 } finally {
  writeFileSync(exitGate,'exit');engine.close();await new Promise(r=>setTimeout(r,100));
  server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));
  rmSync(root,{recursive:true,force:true});
 }
});
