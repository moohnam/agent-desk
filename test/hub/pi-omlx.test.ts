import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {availablePiProvider,piCatalog,readPiCatalog,selectPiModel,piProviderForModel,piRegistry} from '../../hub/src/runner/pi-models.ts';
import {localModelHeaders} from '../../hub/src/runner/lmstudio.ts';

test('local model discovery resolves Pi environment templates and escaped literals without executing commands',()=>{
 const old=process.env.DESK_PI_AUTH_TEST;
 process.env.DESK_PI_AUTH_TEST='test-$literal-token';
 try{
  for(const reference of ['$DESK_PI_AUTH_TEST','${DESK_PI_AUTH_TEST}']){
   assert.equal(localModelHeaders({apiKey:reference},'pi').Authorization,'Bearer test-$literal-token');
   assert.equal(localModelHeaders({headers:{Authorization:`Bearer ${reference}`}},'pi').Authorization,'Bearer test-$literal-token');
  }
  assert.equal(localModelHeaders({apiKey:'$$DESK_PI_AUTH_TEST'},'pi').Authorization,'Bearer $DESK_PI_AUTH_TEST');
  assert.equal(localModelHeaders({apiKey:'$!literal'},'pi').Authorization,'Bearer !literal');
  assert.equal(localModelHeaders({apiKey:'DESK_PI_AUTH_TEST'},'pi').Authorization,'Bearer DESK_PI_AUTH_TEST');
  assert.equal(localModelHeaders({apiKey:'DESK_PI_AUTH_TEST'},'legacy').Authorization,'Bearer test-$literal-token');
  assert.equal(localModelHeaders({headers:{X:'${invalid-name}'}},'pi').X,'${invalid-name}');
  assert.throws(()=>localModelHeaders({apiKey:'!echo secret'},'pi'),/명령형/);
  delete process.env.DESK_PI_AUTH_TEST;
  assert.throws(()=>localModelHeaders({apiKey:'$DESK_PI_AUTH_TEST'},'pi'),/환경 변수/);
 }finally{if(old===undefined)delete process.env.DESK_PI_AUTH_TEST;else process.env.DESK_PI_AUTH_TEST=old;}
});

test('oMLX discovers configured models without LM Studio lifecycle APIs and preserves capabilities',async()=>{
 const home=mkdtempSync(join(tmpdir(),'desk-omlx-')),oldHome=process.env.PI_CODING_AGENT_DIR,oldFetch=globalThis.fetch;
 process.env.PI_CODING_AGENT_DIR=home;
 const config={baseUrl:'http://omlx.invalid/v1',apiKey:'test-key',models:[{id:'org/model',contextWindow:65536,maxTokens:16384,reasoning:true,input:['text','image']},{id:'missing',contextWindow:4096,maxTokens:1024}]};
 writeFileSync(join(home,'models.json'),JSON.stringify({providers:{omlx:config,lmstudio:{baseUrl:'http://offline.invalid/v1',models:[]}}}));
 let reads=0;
 globalThis.fetch=async(url,init)=>{
  if(String(url).startsWith('http://offline.invalid'))throw Error('offline');
  assert.equal(String(url),'http://omlx.invalid/v1/models');assert.equal(init?.method??'GET','GET');
  assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer test-key');reads++;
  return Response.json({data:[{id:'org/model'},{id:'unknown-embedding'}]});
 };
 try{
  const [p,q]=await Promise.all([availablePiProvider(),availablePiProvider()]);
  assert.equal(p,q);assert.equal(reads,1);
  assert.deepEqual(piCatalog(p).map(m=>m.id),['omlx/org/model']);
  assert.deepEqual(p.models[0].input,['text','image']);assert.equal(p.models[0].contextWindow,65536);
  assert.equal(selectPiModel(p,'model:pi:omlx/org/model').id,'org/model');
  assert.equal(piProviderForModel('model:pi:omlx/org/model'),'omlx');
  assert.equal(piProviderForModel('model:pi:lmstudio/org/model'),'lmstudio');
  const registry=JSON.parse(piRegistry(p));
  assert.deepEqual(Object.keys(registry.providers),['omlx']);
  assert.equal(registry.providers.omlx.deskProvider,undefined);
  assert.throws(()=>selectPiModel(p,'model:pi:lmstudio/org/model'));
  assert.deepEqual((await readPiCatalog()).map(m=>m.id),['omlx/org/model']);
  await availablePiProvider();assert.equal(reads,2,'catalog refresh is reused');
  globalThis.fetch=async()=>Response.json({data:[{id:'org/model'}]},{status:503});
  await assert.rejects(availablePiProvider(true),/503/);
 }finally{globalThis.fetch=oldFetch;if(oldHome===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=oldHome;rmSync(home,{recursive:true,force:true});}
});

test('oMLX rejects malformed discovery and missing context instead of guessing capabilities',async()=>{
 const home=mkdtempSync(join(tmpdir(),'desk-omlx-invalid-')),oldHome=process.env.PI_CODING_AGENT_DIR,oldFetch=globalThis.fetch;
 process.env.PI_CODING_AGENT_DIR=home;
 const write=(model:any)=>writeFileSync(join(home,'models.json'),JSON.stringify({providers:{omlx:{baseUrl:'http://invalid-omlx.invalid/v1',models:[model]}}}));
 try{
  write({id:'a'});globalThis.fetch=async()=>Response.json({data:[{id:'a'}]});
  await assert.rejects(availablePiProvider(true),/contextWindow/);
  write({id:'a',contextWindow:1024,maxTokens:2048});await assert.rejects(availablePiProvider(true),/contextWindow/);
  write({id:'a',contextWindow:4096,maxTokens:1024});globalThis.fetch=async()=>Response.json({data:[null]});
  await assert.rejects(availablePiProvider(true),/형식/);
  globalThis.fetch=async()=>Response.json({data:[]});assert.deepEqual(await readPiCatalog(),[]);
 }finally{globalThis.fetch=oldFetch;if(oldHome===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=oldHome;rmSync(home,{recursive:true,force:true});}
});

test('an unresponsive legacy server does not hide working oMLX past the catalog deadline',{timeout:15000},async()=>{
 const home=mkdtempSync(join(tmpdir(),'desk-omlx-timeout-')),oldHome=process.env.PI_CODING_AGENT_DIR,oldFetch=globalThis.fetch;
 process.env.PI_CODING_AGENT_DIR=home;
 writeFileSync(join(home,'models.json'),JSON.stringify({providers:{
  omlx:{baseUrl:'http://working.invalid/v1',models:[{id:'a',contextWindow:4096,maxTokens:1024}]},
  lmstudio:{baseUrl:'http://hung.invalid/v1',models:[]}
 }}));
 globalThis.fetch=async(url,init)=>{
  if(String(url).startsWith('http://working.invalid'))return Response.json({data:[{id:'a'}]});
  return new Promise<Response>((_,reject)=>init!.signal!.addEventListener('abort',()=>reject(init!.signal!.reason),{once:true}));
 };
 // AbortSignal's timer is unref'ed; emulate a live socket while waiting.
 const keepAlive=setInterval(()=>{},1000);
 try{assert.deepEqual((await readPiCatalog()).map(m=>m.id),['omlx/a']);}
 finally{clearInterval(keepAlive);globalThis.fetch=oldFetch;if(oldHome===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=oldHome;rmSync(home,{recursive:true,force:true});}
});
