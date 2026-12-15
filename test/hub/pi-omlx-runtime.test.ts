import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('Pi launches oMLX and switches models after a turn without memory-management requests',{timeout:20000},async()=>{
 const root=mkdtempSync(join(tmpdir(),'desk-omlx-runtime-')),trace=join(root,'trace');
 const oldHome=process.env.PI_CODING_AGENT_DIR,oldBin=process.env.PI_BIN,oldFetch=globalThis.fetch;
 const cli=join(root,'pi.mjs');
 writeFileSync(cli,`#!/usr/bin/env node
import {createInterface} from 'node:readline';
import {readFileSync,appendFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const args=process.argv,home=args[args.indexOf('--agent-dir')+1];
assert.equal(args[args.indexOf('--provider')+1],'omlx');
assert.deepEqual(Object.keys(JSON.parse(readFileSync(home+'/models.json')).providers),['omlx']);
const send=m=>console.log(JSON.stringify(m));
send({type:'extension_ui_request',method:'setStatus',statusKey:'agent-desk'});
for await(const line of createInterface({input:process.stdin})){
 const m=JSON.parse(line);appendFileSync(${JSON.stringify(trace)},JSON.stringify(m)+'\\n');
 const reply=data=>send({type:'response',id:m.id,success:true,data});
 if(m.type==='get_state')reply({sessionId:'fake',model:{id:'a'}});
 else if(m.type==='prompt'&&m.message==='/desk-refresh-models')reply({disposition:'handled'});
 else if(m.type==='prompt'){reply({disposition:'started'});send({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'OK'}]}});send({type:'agent_settled'});}
 else reply({});
}
`,{mode:0o755});
 process.env.PI_BIN=cli;process.env.PI_CODING_AGENT_DIR=root;
 writeFileSync(join(root,'models.json'),JSON.stringify({providers:{omlx:{baseUrl:'http://omlx-runtime.invalid/v1',models:['a','b'].map(id=>({id,contextWindow:4096,maxTokens:1024}))}}}));
 const requests:string[]=[];
 globalThis.fetch=async(url)=>{requests.push(String(url));assert.equal(String(url),'http://omlx-runtime.invalid/v1/models');return Response.json({data:[{id:'a'},{id:'b'}]});};
 const {startPi}=await import('../../hub/src/runner/pi.ts');
 let done=0,error='',answers=0;
 const engine=startPi({sessionId:'test',cwd:root,model:'model:pi:omlx/a',prompt:'first',permissionMode:'default',emit(m){
  if(m.type==='closed')error=m.error??'closed';
  if(m.type==='event'){if(m.event.kind==='assistant')answers++;if(m.event.kind==='status'&&m.event.state==='turn_done')done++;}
 }});
 const wait=async(n:number)=>{const end=Date.now()+10000;while(done<n){assert.equal(error,'');if(Date.now()>end)throw Error('turn timeout');await new Promise(r=>setTimeout(r,10));}};
 try{
  await wait(1);await engine.setModel!('model:pi:omlx/b');engine.send('second');await wait(2);
  const commands=readFileSync(trace,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(commands.filter(m=>m.type==='set_model').map(({provider,modelId})=>({provider,modelId})),[{provider:'omlx',modelId:'b'}]);
  assert.equal(answers,2);assert.equal(requests.length,1,'catalog cache reused on turns');
 }finally{
  engine.close();await new Promise(r=>setTimeout(r,100));globalThis.fetch=oldFetch;
  if(oldHome===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=oldHome;
  if(oldBin===undefined)delete process.env.PI_BIN;else process.env.PI_BIN=oldBin;
  rmSync(root,{recursive:true,force:true});
 }
});
