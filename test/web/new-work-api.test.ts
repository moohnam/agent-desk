import assert from 'node:assert/strict';
import {test} from 'node:test';
import {api} from '../../web/src/api.ts';
import {discoverSources,scopeId} from '../../web/src/federation.ts';

test('new-work requests never fall back to legacy compose when the server is outdated',async t=>{
 const calls:string[]=[];
 let reply={status:404,error:'no route for POST /compose/new'};
 t.mock.method(globalThis,'fetch',async(input:string|URL|Request)=>{
  const path=String(input);calls.push(path);
  if(path==='/api/compose')return Response.json({id:'existing'});
  return Response.json({error:reply.error},{status:reply.status});
 });
 for(const response of [{status:404,error:'no route for POST /compose/new'},{status:400,error:'잘못된 공유 작업 명령입니다'}]){
  reply=response;
  await assert.rejects(()=>api.compose('@demo 새 요청','',undefined,undefined,true),/허브와 대상 러너를 업데이트/);
 }
 assert.deepEqual(calls,['/api/compose/new','/api/compose/new']);
 reply={status:404,error:'@demo#9 작업이 없습니다'};
 await assert.rejects(()=>api.compose('@demo#9 요청','',undefined,undefined,true),/@demo#9 작업이 없습니다/);
 assert.equal((await api.compose('@demo 기존 API','')).id,'existing');
});

test('new-work responses retain the selected shared workspace identity',async t=>{
 const calls:string[]=[];const source='new-work-remote';
 t.mock.method(globalThis,'fetch',async(input:string|URL|Request)=>{
  const path=String(input);calls.push(path);
  if(path.startsWith('/api/workspaces?'))return Response.json([{id:source,view_index:19,name:source}]);
  return Response.json({id:'new',project_id:'p',queued:[]});
 });
 await discoverSources(true);
 const result=await api.compose('@demo 새 요청',source,undefined,undefined,true);
 assert.equal(calls.at(-1),`/api/workspaces/${source}/compose/new`);
 assert.equal(result.id,scopeId(source,'new'));assert.equal(result.project_id,scopeId(source,'p'));
});
