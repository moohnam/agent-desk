import assert from 'node:assert/strict';
import {test} from 'node:test';
import {api} from '../../web/src/api.ts';
import {discoverSources} from '../../web/src/federation.ts';
import {SharedPending} from '../../web/src/workspace.ts';

const rule = {id:'one',scope:'thread',scopeId:'task',engines:'*',kind:'command',runnerId:'runner',target:'git status',match:'exact',cwd:'/work'};
const view = {revision:'one',items:[rule],taskId:'task',projectId:'project',runnerId:'runner',cwd:'/work'};
const input = {revision:'one',items:[]};
const message = /허용 규칙 응답을 확인하지 못했습니다/;

for (const write of [false,true]) test(`permission ${write?'PUT':'GET'} rejects malformed responses without retry`, async t => {
  let payload = '{}', calls = 0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return new Response(payload,{status:200});});
  const invalid = [null,{},[],{...view,revision:3},{...view,taskId:'other'},
    {...view,projectId:null},{...view,runnerId:1},{...view,cwd:[]},
    {...view,items:null},{...view,items:[null]},{...view,items:[{...rule,match:'connection'}]},
    {...view,items:[rule,rule]}, {...view,items:[{...rule,kind:'tool',connection:'mcp',input:{secret:'fixture'}}]}];
  for (const value of invalid) {
    payload = JSON.stringify(value);
    await assert.rejects(api.permissionRules('task',write?input:undefined),message);
  }
  payload = '{';
  await assert.rejects(api.permissionRules('task',write?input:undefined),message);
  assert.equal(calls,invalid.length+1);
  payload = JSON.stringify(view);
  assert.deepEqual(await api.permissionRules('task',write?input:undefined),view);
});

test('permission responses keep native shared identities, digests, and pending receipts', async t => {
  let payload:unknown = view, status=200, calls=0;
  t.mock.method(globalThis,'fetch',async(url:string|URL|Request)=>{
    if(String(url).startsWith('/api/workspaces?'))return Response.json([{id:'permission-peer',view_index:17,name:'peer'}]);
    calls++;return Response.json(payload,{status});
  });
  await discoverSources(true);
  const task='w:permission-peer:task';
  assert.deepEqual(await api.permissionRules(task),view);
  payload = {...view,taskId:task};
  await assert.rejects(api.permissionRules(task,input),message);
  assert.equal(calls,2);
  payload = {...view,items:[{...rule,kind:'tool',connection:'mcp',inputDigest:'hmac-sha256:'+'a'.repeat(64)}]};
  const result=await api.permissionRules(task);
  assert.equal(result.items[0].inputDigest,'hmac-sha256:'+'a'.repeat(64));
  assert.equal(Object.hasOwn(result.items[0],'input'),false);
  payload = {...view,runnerId:null,cwd:null,items:[]};
  assert.deepEqual(await api.permissionRules(task),payload);
  payload = {shared_pending:true,operation_id:'receipt'};status=202;
  await assert.rejects(api.permissionRules(task,input),e=>e instanceof SharedPending&&e.operationId==='receipt');
});
