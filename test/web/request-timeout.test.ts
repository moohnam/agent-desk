import { api } from '../../web/src/api.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RequestTimeout, requestWithTimeout } from '../../web/src/requestTimeout.ts';

test('stalled reads and writes abort once and distinguish an unknown write result', async () => {
  for (const method of ['GET','PUT']) {
    let signal: AbortSignal | undefined, sends=0, finish!: (value: string) => void;
    const result=requestWithTimeout(s=>{signal=s;sends++;return new Promise<string>(resolve=>{finish=resolve;});},undefined,method,10);
    await assert.rejects(result, e=>e instanceof RequestTimeout && e.uncertain===(method==='PUT'));
    assert.equal(signal?.aborted,true);assert.equal(sends,1);
    finish('late success');
    await assert.rejects(result,RequestTimeout);
  }
});

test('body reads share the deadline, cancellation never sends an already-cancelled request', async () => {
  const controller=new AbortController();controller.abort();let calls=0;
  await assert.rejects(requestWithTimeout(async()=>{calls++;return 'sent';},controller.signal),{name:'AbortError'});
  assert.equal(calls,0);
  let responseSignal:AbortSignal|undefined;
  await assert.rejects(requestWithTimeout(async signal=>{
    responseSignal=signal;
    const response=new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('{"partial":'));}}));
    return response.json();
  },undefined,'GET',10),RequestTimeout);
  assert.equal(responseSignal?.aborted,true);
});

test('success clears the timer and explicit cancellation retains its original reason', async () => {
  let signal:AbortSignal|undefined;
  assert.equal(await requestWithTimeout(async s=>{signal=s;return 42;},undefined,'GET',10),42);
  await new Promise(r=>setTimeout(r,25));assert.equal(signal?.aborted,false);
  const controller=new AbortController();
  const result=requestWithTimeout(()=>new Promise(()=>{}),controller.signal);
  const reason=new Error('screen closed');controller.abort(reason);
  await assert.rejects(result,e=>e===reason);
});


test('skill APIs bound a stalled response body without returning an empty successful save', async t => {
  const schedule=globalThis.setTimeout;
  t.mock.method(globalThis,'setTimeout',((fn: (...args:any[])=>void,ms?:number,...args:any[])=>schedule(fn,ms===15000?10:ms,...args)) as typeof setTimeout);
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return {ok:true,json:()=>new Promise(()=>{})} as unknown as Response;});
  await assert.rejects(api.writeSkillFile('example','SKILL.md','draft'),RequestTimeout);
  assert.equal(calls,1);
});

for(const stage of ['post','poll','body'])test(`account ${stage} stalls release the request without replaying a write`,async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
 const calls:{method?:string;signal?:AbortSignal|null}[]=[];let failure:unknown;
 t.mock.method(globalThis,'fetch',async(_input:RequestInfo|URL,init?:RequestInit)=>{
  calls.push({method:init?.method,signal:init?.signal});
  if(stage==='post'||init?.method==='GET')return stage==='body'?{ok:true,json:()=>new Promise(()=>{})} as unknown as Response:new Promise<Response>(()=>{});
  return Response.json({requestId:'profile-request'});
 });
 void api.taskAccountProfiles('task','select','11111111-1111-1111-1111-111111111111').catch(error=>{failure=error;});
 await new Promise(resolve=>setImmediate(resolve));t.mock.timers.tick(60000);await new Promise(resolve=>setImmediate(resolve));
 assert(failure instanceof RequestTimeout,'the request must release its waiting UI');
 assert.equal(calls.filter(c=>c.method==='POST').length,1,'an uncertain selection must not be replayed');
 assert.equal(calls.at(-1)?.signal?.aborted,true);
});


test('account workspace discovery has a deadline and cannot send a delayed write after cancellation',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:10000});
 let finish!:(value:Response)=>void,failure:unknown;const writes:string[]=[];
 t.mock.method(globalThis,'fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
  if(String(input).startsWith('/api/workspaces?'))return new Promise<Response>(resolve=>{finish=resolve;});
  writes.push(init?.method??'GET');return Response.json({});
 });
 void api.taskAccountProfiles('w:remote:task','select','11111111-1111-1111-1111-111111111111').catch(error=>{failure=error;});
 await new Promise(resolve=>setImmediate(resolve));t.mock.timers.tick(45001);await new Promise(resolve=>setImmediate(resolve));
 assert(failure instanceof RequestTimeout);assert.equal(failure.uncertain,true);
 finish(Response.json([{id:'remote',view_index:1,name:'remote',url:'http://fixture'}]));await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(writes,[],'discovery resolving after cancellation must not begin selection');
});
