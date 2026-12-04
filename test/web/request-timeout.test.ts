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
