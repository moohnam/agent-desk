import {tmpdir} from 'node:os';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';

test('Pi failure must not record an undelivered queued input as sent',async()=>{
 const root=mkdtempSync(join(tmpdir(),'desk-pi-queue-'));
 process.env.TMPDIR=root;process.env.PI_CODING_AGENT_DIR=root;
 process.env.AGENT_DESK_DB=join(root,'data','desk.db');
 process.env.AGENT_DESK_INSTRUCTIONS_FILE=join(root,'instructions.md');
 const cli=join(root,'fake-pi.mjs'),gate=join(root,'fail'),received=join(root,'received');
 process.env.PI_BIN=cli;
 writeFileSync(join(root,'models.json'),JSON.stringify({providers:{lmstudio:{baseUrl:'http://fake.invalid/v1',models:[]}}}));
 const oldFetch=globalThis.fetch;
 globalThis.fetch=async()=>Response.json({models:[{type:'llm',key:'a',loaded_instances:[{id:'a',config:{context_length:32768}}]}]});
 writeFileSync(cli,`#!/usr/bin/env node
import {createInterface} from 'node:readline';import {appendFileSync,existsSync} from 'node:fs';
const send=m=>console.log(JSON.stringify(m));let failed=false;
setInterval(()=>{if(!failed&&existsSync(${JSON.stringify(gate)})){failed=true;send({type:'extension_error',error:'fake extension failure'});}},10);
send({type:'extension_ui_request',method:'setStatus',statusKey:'agent-desk'});
for await(const line of createInterface({input:process.stdin})){
 const m=JSON.parse(line);const reply=data=>send({type:'response',id:m.id,success:true,data});
 if(m.type==='get_state')reply({sessionId:'fake',model:{id:'a'}});
 else if(m.type==='prompt'&&m.message==='/desk-refresh-models')reply({disposition:'handled'});
 else if(m.type==='prompt'){appendFileSync(${JSON.stringify(received)},m.message+'\\n');reply({disposition:'started'});}
 else reply({});
}
`,{mode:0o755});
 const {Hub}=await import('../../hub/src/hub.ts');
 const {Store}=await import('../../hub/src/db.ts');
 const {SkillStore}=await import('../../hub/src/skills.ts');
 const {Runner}=await import('../../hub/src/runner/runner.ts');
 let core:any,onMessage:any;const commands:any[]=[];
 const hub=new Hub(new Store(':memory:'),{skills:new SkillStore(join(root,'skills')),runner:(message,connection)=>{
  onMessage=message;
  core=new Runner('fake',m=>message(m),{receiptPath:':memory:'});
  return {connected:true,id:'fake',engines:new Set(['pi']),has:(id:string)=>core.snapshot().some((s:any)=>s.sessionId===id),handle:(cmd:any)=>{commands.push(cmd);core.handle(cmd);}};
 }});
 const now=new Date().toISOString();
 onMessage({type:'hello',runnerId:'fake',host:'test',sessions:[],capabilities:{engines:['pi'],close:true,modelCatalogs:{pi:{engine:'pi',updatedAt:now,checkedAt:now,models:[{id:'lmstudio/a',label:'a',efforts:[]}]}}}});
 const waitFor=async(f:()=>boolean)=>{const until=Date.now()+15000;while(!f()){if(Date.now()>until)throw Error('timeout');await new Promise(r=>setTimeout(r,10));}};
 try{
  hub.store.setSetting('pi_model','model:pi:lmstudio/a');
  const task=hub.compose(`@repro:${root} #pi first`);
  await waitFor(()=>existsSync(received));
  hub.sendMessage(task.id,'second');
  assert.equal(hub.store.queued().length,1);
  writeFileSync(gate,'fail');
  await waitFor(()=>hub.store.listEvents(task.id).some((e:any)=>e.payload.state==='error'));
  const events=hub.store.listEvents(task.id);
  const sent=events.some((e:any)=>e.kind==='user'&&e.payload.text==='second'&&e.payload.delivery==='later');
  const dropped=events.some((e:any)=>e.payload.state==='queue_dropped');
  assert.equal(sent,false,'undelivered second input must not be recorded as sent');
  assert.equal(dropped,true,'the user must see that the queued input was not delivered');
  assert.equal(hub.store.getTask(task.id)?.status,'error');
  assert.equal(readFileSync(received,'utf8').trim(),'first');
 }finally{
  hub.dispose();hub.store.database.close();
  await new Promise(r=>setTimeout(r,100));
  globalThis.fetch=oldFetch;rmSync(root,{recursive:true,force:true});
 }
});
