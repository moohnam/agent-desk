import assert from 'node:assert/strict';
import {test} from 'node:test';
import {LmStudio,LmModels,type LmModel} from '../../hub/src/runner/lmstudio.ts';
function fixture(){
 const rows:LmModel[]=[{type:'llm',key:'a',loaded_instances:[{id:'instance-a',config:{context_length:32768}}]},
 {type:'llm',key:'b',loaded_instances:[]},{type:'embedding',key:'embed',loaded_instances:[{id:'embedding'}]}];
 const calls:string[]=[];let unloadFails=false,loadFails=false,ignoreUnload=false,abort=false;
 const fetcher:typeof fetch=async(url,opts)=>{
  const path=String(url).split('/api/v1/')[1],body=opts?.body?JSON.parse(String(opts.body)):{};
  calls.push(path+(body.model?':'+body.model:body.instance_id?':'+body.instance_id:''));
  if(path==='models')return Response.json({models:rows});
  if(path==='models/unload'){
   if(unloadFails)return new Response('unload failed',{status:500});
   if(!ignoreUnload)for(const m of rows)m.loaded_instances=m.loaded_instances.filter(i=>i.id!==body.instance_id);
   return Response.json({instance_id:body.instance_id});
  }
  if(loadFails)return new Response('not enough memory',{status:400});
  rows.find(m=>m.key===body.model)!.loaded_instances.push({id:'instance-'+body.model,config:{context_length:body.context_length}});
  return Response.json({instance_id:'instance-'+body.model,status:'loaded'});
 };
 return {rows,calls,api:new LmStudio({baseUrl:'http://localhost:1234/v1'},fetcher),manager:new LmModels(),
  failUnload:()=>{unloadFails=true;},failLoad:()=>{loadFails=true;},ignoreUnload:()=>{ignoreUnload=true;},cancel:()=>{abort=true;},cancelled:()=>abort};
}
test('switch unloads old instance, verifies absence, loads target and verifies exact context',async()=>{
 const f=fixture(),lease=await f.manager.acquire(f.api,'one','b',16384);
 assert.deepEqual(f.calls,['models','models/unload:instance-a','models','models/load:b','models']);
 assert.deepEqual(f.rows[0].loaded_instances,[]);assert.equal(f.rows[1].loaded_instances[0].config?.context_length,16384);
 assert.equal(f.rows[2].loaded_instances.length,1,'embedding models are untouched');lease.release();
 f.calls.length=0;const reuse=await f.manager.acquire(f.api,'two','b',16384);
 assert.deepEqual(f.calls,['models','models'],'same model/context is reused without unloading');reuse.release();
});
test('active model cannot be evicted by another Desk task; next turn may switch after release',async()=>{
 const f=fixture(),a=await f.manager.acquire(f.api,'a-task','a',32768);f.calls.length=0;
 await assert.rejects(f.manager.acquire(f.api,'b-task','b',32768),/다른 Desk/);assert.deepEqual(f.calls,[]);
 const a2=await f.manager.acquire(f.api,'a2-task','a',32768);a.release();
 await assert.rejects(f.manager.acquire(f.api,'b-task','b',32768),/다른 Desk/);a2.release();
 const b=await f.manager.acquire(f.api,'b-task','b',32768);assert.equal(b.instance,'instance-b');b.release();
});
test('unload failure or still-present instance never starts loading another model',async()=>{
 for(const condition of ['failure','still present']){
  const f=fixture();condition==='failure'?f.failUnload():f.ignoreUnload();
  await assert.rejects(f.manager.acquire(f.api,'one','b',32768));
  assert.equal(f.calls.some(c=>c.startsWith('models/load')),false);
 }
});
test('load failure surfaces without pretending the previous model remains loaded',async()=>{
 const f=fixture();f.failLoad();await assert.rejects(f.manager.acquire(f.api,'one','b',32768),/not enough memory/);
 assert.equal(f.rows[0].loaded_instances.length,0);assert.equal(f.rows[1].loaded_instances.length,0);
});
test('cancellation between unload and load skips new load; a later switch can recover',async()=>{
 const f=fixture();
 await assert.rejects(f.manager.acquire(f.api,'one','b',32768,f.cancelled,()=>f.cancel()),/중단/);
 assert.equal(f.calls.some(c=>c.startsWith('models/load')),false);
 const b=await f.manager.acquire(f.api,'two','b',32768);b.release();
});
test('simultaneous different selections serialize and only the first active owner wins',async()=>{
 const f=fixture();const result=await Promise.allSettled([f.manager.acquire(f.api,'one','b',32768),f.manager.acquire(f.api,'two','a',32768)]);
 assert.equal(result[0].status,'fulfilled');assert.equal(result[1].status,'rejected');
 assert.equal(f.calls.filter(c=>c.startsWith('models/load')).length,1);
 if(result[0].status==='fulfilled')result[0].value.release();
});
test('same model with another context reloads before use',async()=>{
 const f=fixture();const lease=await f.manager.acquire(f.api,'one','a',16384);
 assert.deepEqual(f.calls,['models','models/unload:instance-a','models','models/load:a','models']);lease.release();
});
test('reusing an already loaded model preserves other loaded LLMs without memory mutations',async()=>{
 const f=fixture();
 f.rows[1].loaded_instances.push({id:'external-b',config:{context_length:8192}});
 const before=structuredClone(f.rows);
 const lease=await f.manager.acquire(f.api,'one','a',32768);
 assert.equal(lease.instance,'instance-a');assert.deepEqual(f.rows,before);
 assert.deepEqual(f.calls,['models','models']);lease.release();
});
test('same-model conversations share a lease even when another LLM is loaded',async()=>{
 const f=fixture();
 const first=await f.manager.acquire(f.api,'one','a',32768);
 f.rows[1].loaded_instances.push({id:'external-b',config:{context_length:8192}});
 f.calls.length=0;
 const second=await f.manager.acquire(f.api,'two','a',32768);
 assert.equal(second.instance,first.instance);assert.deepEqual(f.calls,['models','models']);
 assert.equal(f.rows[1].loaded_instances[0].id,'external-b');
 first.release();
 await assert.rejects(f.manager.acquire(f.api,'three','b',8192),/다른 Desk/);
 await assert.rejects(f.manager.acquire(f.api,'three','a',16384),/다른 Desk/);
 second.release();
 const next=await f.manager.acquire(f.api,'three','b',8192);next.release();
 assert.equal(f.rows[0].loaded_instances[0].id,'instance-a','a remains loaded when b can be reused');
});
