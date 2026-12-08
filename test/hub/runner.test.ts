import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkHubToRunner, checkRunnerToHub, type EngineAdapter, type HubToRunner, type RunnerToHub } from '../../shared/protocol.ts';
import { Runner } from '../../hub/src/runner/runner.ts';

type Start = NonNullable<ConstructorParameters<typeof Runner>[2]>['start'];

const start = (sessionId: string, engine = 'claude'): HubToRunner =>
  ({ type: 'start', sessionId, engine: engine as 'claude', cwd: '/tmp', prompt: 'hi', permissionMode: 'default' });

/** A runner whose sessions run `adapter`; `emit` is what the adapter can send. */
function setup(adapter: Partial<EngineAdapter> = {}, idleMs = 60_000) {
  const out: RunnerToHub[] = [];
  let emit!: Parameters<NonNullable<Start>>[0]['emit'];
  const fake: Start = (o) => {
    emit = o.emit;
    return {
      send() {}, interrupt: async () => {}, setMode: async () => {}, setModel: async () => {}, resolveApproval() {}, close() {},
      ...adapter,
    };
  };
  const runner = new Runner('test', (m) => out.push(m), { idleMs, start: fake });
  return { runner, out, emit: (m: RunnerToHub) => emit(m) };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test('runner advertises safe AGY forks for hub compatibility checks', () => {
  assert.equal(setup().runner.capabilities.agyFork,true);
});

test('an engine the runner does not know closes the session instead of running another engine', () => {
  const out: RunnerToHub[] = [];
  const runner = new Runner('test', (m) => out.push(m));
  runner.handle(start('s1', 'gemini'));
  assert.equal(out.length, 1);
  assert.equal(out[0].type, 'closed');
  assert.match((out[0] as { error?: string }).error ?? '', /gemini/);
  assert.deepEqual(runner.snapshot(), []);
});

test('an adapter that throws on start closes its session', () => {
  const out: RunnerToHub[] = [];
  const runner = new Runner('test', (m) => out.push(m), { start: () => { throw new Error('boom'); } });
  runner.handle(start('s1'));
  assert.deepEqual(out, [{ type: 'closed', sessionId: 's1', busy: false, error: 'boom' }]);
  assert.deepEqual(runner.snapshot(), []);
});

test('the runner passes only its managed MCP connection into engine start options', () => {
  const mcp = { url: 'http://127.0.0.1:4321/v1/mcp', workspaceId: 'fixture', token: 'fixture-token' };
  let received: unknown;
  const runner = new Runner('test', () => {}, { mcp, start: options => {
    received = options.mcp;
    return { send() {}, interrupt: async () => {}, setMode: async () => {}, setModel: async () => {}, resolveApproval() {}, close() {} };
  } });
  runner.handle(start('mcp-session'));
  assert.equal(received, mcp);
});

test('a rejected interrupt becomes a warning on the session, not an unhandled rejection', async () => {
  const { runner, out } = setup({ interrupt: () => Promise.reject(new Error('turn ended')) });
  runner.handle(start('s1'));
  runner.handle({ type: 'interrupt', sessionId: 's1' });
  await tick();
  assert.deepEqual(out, [{
    type: 'event', sessionId: 's1', event: { kind: 'status', state: 'warning', detail: { message: '중단 실패: turn ended' } },
  }]);
});

test('approvals are tracked for a reconnecting hub until answered', () => {
  const answered: string[] = [];
  const { runner, emit } = setup({ resolveApproval: (id) => { answered.push(id); } });
  runner.handle(start('s1'));
  emit({ type: 'busy', sessionId: 's1', busy: true });
  emit({ type: 'approval_request', sessionId: 's1', approvalId: 'a1', toolName: 'Bash', input: { command: 'ls' } });
  assert.deepEqual(runner.snapshot(), [{
    sessionId: 's1', busy: true, approvals: [{ approvalId: 'a1', toolName: 'Bash', input: { command: 'ls' } }],
  }]);
  runner.handle({ type: 'approval_result', sessionId: 's1', approvalId: 'a1', allow: true });
  assert.deepEqual(answered, ['a1']);
  assert.deepEqual(runner.snapshot()[0].approvals, []);
});

test('an idle session is closed after the idle time; a busy one is not', async () => {
  const { runner, out, emit } = setup({}, 20);
  runner.handle(start('idle'));
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(out, [{ type: 'closed', sessionId: 'idle', busy: false, reason: 'idle' }]);

  out.length = 0;
  runner.handle(start('busy'));
  emit({ type: 'busy', sessionId: 'busy', busy: true });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(out.filter((m) => m.type === 'closed'), []);
});

test('closed reports whether the session ended mid-turn', () => {
  const { runner, out, emit } = setup();
  runner.handle(start('s1'));
  emit({ type: 'busy', sessionId: 's1', busy: true });
  emit({ type: 'closed', sessionId: 's1' });
  assert.deepEqual(out.at(-1), { type: 'closed', sessionId: 's1', busy: true });
  assert.deepEqual(runner.snapshot(), []);
});

test('a replaced session\'s later messages are dropped', () => {
  const emits: ((m: RunnerToHub) => void)[] = [];
  const out: RunnerToHub[] = [];
  const runner = new Runner('test', (m) => out.push(m), { start: (o) => {
    emits.push(o.emit);
    return { send() {}, interrupt: async () => {}, setMode: async () => {}, setModel: async () => {}, resolveApproval() {}, close() {} };
  } });
  runner.handle(start('s1'));
  runner.handle(start('s1'));
  emits[0]({ type: 'busy', sessionId: 's1', busy: true });
  assert.deepEqual(out, []);
  emits[1]({ type: 'busy', sessionId: 's1', busy: true });
  assert.deepEqual(out, [{ type: 'busy', sessionId: 's1', busy: true }]);
});

for (const engine of ['claude','codex','agy']) test(`${engine}: model changes finish before the following send; a failed change blocks old-model execution`,async()=>{
  const delivered:string[]=[];
  let finish!:()=>void,fail!:(error:Error)=>void;
  const {runner,out}=setup({send:text=>{delivered.push(text);},setModel:()=>new Promise<void>((resolve,reject)=>{finish=resolve;fail=reject;})});
  runner.handle(start('s',engine));
  runner.handle({type:'set_model',sessionId:'s',effort:'high'});
  runner.handle({type:'send',sessionId:'s',text:'after success'});
  await tick();assert.deepEqual(delivered,[]);
  finish();await tick();assert.deepEqual(delivered,['after success']);
  runner.handle({type:'set_model',sessionId:'s',effort:'max'});
  runner.handle({type:'send',sessionId:'s',text:'must not use old model'});
  await tick();fail(new Error('model disappeared'));await tick();
  assert.deepEqual(delivered,['after success']);
  assert.ok(out.some(m=>m.type==='event'&&m.event.kind==='status'&&m.event.state==='error'));
  runner.handle({type:'set_model',sessionId:'s',effort:'medium'});
  runner.handle({type:'send',sessionId:'s',text:'after recovery'});
  await tick();finish();await tick();assert.deepEqual(delivered,['after success','after recovery']);
  runner.shutdown();
});

test('a model gate never sends delayed input into a closed or replacement adapter',async()=>{
  let finish!:()=>void;
  const delivered:string[]=[];
  const {runner}=setup({send:text=>{delivered.push(text);},setModel:()=>new Promise<void>(resolve=>{finish=resolve;})});
  runner.handle(start('s'));
  runner.handle({type:'set_model',sessionId:'s',effort:'high'});
  runner.handle({type:'send',sessionId:'s',text:'stale'});
  await tick();runner.handle({type:'close',sessionId:'s'});runner.handle(start('s'));
  finish();await tick();assert.deepEqual(delivered,[]);runner.shutdown();
});

for (const engine of ['claude','codex','agy']) test(`${engine}: interrupt cancels gate-waiting input before a delayed model change resolves`,async()=>{
  let finish!:()=>void;const called:string[]=[];
  const {runner}=setup({send:text=>{called.push(text);},interrupt:async()=>{called.push('interrupt');},setModel:()=>new Promise<void>(resolve=>{finish=resolve;})});
  runner.handle(start('s',engine));runner.handle({type:'set_model',sessionId:'s',effort:'high'});
  runner.handle({type:'send',sessionId:'s',text:'cancelled'});await tick();
  runner.handle({type:'interrupt',sessionId:'s'});finish();await tick();
  assert.deepEqual(called,['interrupt']);runner.handle({type:'send',sessionId:'s',text:'fresh input'});
  assert.deepEqual(called,['interrupt','fresh input']);runner.shutdown();
});

test('gate-waiting input stays busy through adapter busy:false and cannot be lost to idle eviction',async()=>{
  let finish!:()=>void;const delivered:string[]=[];
  const {runner,emit,out}=setup({send:text=>{delivered.push(text);},setModel:()=>new Promise<void>(resolve=>{finish=resolve;})},15);
  runner.handle(start('s'));runner.handle({type:'set_model',sessionId:'s',effort:'high'});
  runner.handle({type:'send',sessionId:'s',text:'wait for model'});await tick();
  emit({type:'busy',sessionId:'s',busy:false});
  assert.equal(runner.snapshot()[0]?.busy,true);
  assert.deepEqual(out.at(-1),{type:'busy',sessionId:'s',busy:true});
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(runner.snapshot().length,1,'pending input protects the idle timer');
  finish();await tick();assert.deepEqual(delivered,['wait for model']);runner.shutdown();
});

test('a runner receipt survives restart without starting the same follow-up twice', async () => {
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {join}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const dir=mkdtempSync(join(tmpdir(),'desk-resume-receipt-'));
  const events:RunnerToHub[]=[];
  let starts=0;
  const makeRunner=()=>new Runner('receipt-test',m=>events.push(m),{receiptPath:join(dir,'receipt.db'),start:o=>{
    starts++;
    o.emit({type:'busy',sessionId:o.sessionId,busy:true});
    assert.equal(events.filter(m=>m.type==='event' && m.event.kind==='status' && m.event.detail?.phase==='started').length,0);
    o.onRequestStarted!(o.requestInputId!);
    return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){}};
  }});
  const cmd={...start('session'),requestInputId:'aaaa-bbbb-cccc-dddd'} as HubToRunner;
  let runner=makeRunner();
  try {
    runner.handle(cmd); runner.shutdown();
    runner=makeRunner();
    runner.handle({type:'request_probe',sessionId:'session',requestInputId:'aaaa-bbbb-cccc-dddd'});
    runner.handle(cmd);
    assert.equal(starts,1);
    const phases=events.flatMap(m=>m.type==='event' && m.event.kind==='status' && m.event.state==='request_receipt' ? [m.event.detail?.phase]:[]);
    assert.deepEqual(phases,['received','started','started','started']);
  } finally {runner.shutdown();rmSync(dir,{recursive:true,force:true});}
});

test('remote agents omit Pi engines and catalogs and reject Pi starts',async()=>{
 const {runnerModelCatalogs}=await import('../../hub/src/runner/model-catalog.ts');
 const {RemoteAgent}=await import('../../hub/src/runner/remote-agent.ts');
 const {RemoteJournal}=await import('../../hub/src/runner/remote-journal.ts');
 const snapshot=runnerModelCatalogs.snapshot;
 const stamp=new Date().toISOString();
 runnerModelCatalogs.snapshot=()=>({pi:{engine:'pi',checkedAt:stamp,updatedAt:stamp,models:[]}});
 const journal=new RemoteJournal(':memory:');let starts=0;
 const remote=new RemoteAgent(journal,'remote','/tmp/unused-pi-test',()=>{starts++;throw Error('must not start');});
 try{
  const local=new Runner('local',()=>{},{receiptPath:':memory:'});
  assert.ok(local.capabilities.engines.includes('pi'));assert.ok(local.capabilities.modelCatalogs?.pi);
  assert.equal(remote.runner.capabilities.engines.includes('pi'),false);
  assert.equal(remote.runner.capabilities.modelCatalogs?.pi,undefined);
  remote.runner.handle(start('pi-remote','pi'));
  assert.equal(starts,0);assert.deepEqual(remote.runner.snapshot(),[]);
  const result=journal.events().map(e=>e.value);
  assert.equal(result.length,1);assert.equal(result[0].type,'closed');
  assert.match((result[0] as {error?:string}).error??'',/로컬 러너/);
 }finally{runnerModelCatalogs.snapshot=snapshot;remote.runner.shutdown();journal.close();}
});


test('turn input correlation survives command validation, adapter delivery and runner output', () => {
  let delivered: number | undefined;
  const {runner,out,emit}=setup({send(_text,_skills,_steer,_home,_request,inputEventId){delivered=inputEventId;}});
  runner.handle(start('turn-boundary'));
  const command={type:'send' as const,sessionId:'turn-boundary',text:'next',steer:true,inputEventId:42};
  assert.equal(typeof checkHubToRunner(command),'object');
  runner.handle(command);
  assert.equal(delivered,42);
  emit({type:'busy',sessionId:'turn-boundary',busy:true,inputEventId:42});
  assert.deepEqual(out.at(-1),{type:'busy',sessionId:'turn-boundary',busy:true,inputEventId:42});
  assert.equal(typeof checkRunnerToHub(out.at(-1)),'object');
  for(const inputEventId of [0,-1,1.5,'42',null]) {
    assert.equal(typeof checkHubToRunner({...command,inputEventId}),'string');
    assert.deepEqual(checkRunnerToHub({type:'busy',sessionId:'turn-boundary',busy:true,inputEventId}),{type:'busy',sessionId:'turn-boundary',busy:true});
  }
  assert.deepEqual(checkRunnerToHub({type:'busy',sessionId:'turn-boundary',busy:false,inputEventId:42}),{type:'busy',sessionId:'turn-boundary',busy:false});
  runner.handle({type:'close',sessionId:'turn-boundary'});
});

test('assistant snapshot streaming requires explicit start negotiation and validates its identity/revision pair', () => {
  const received: (boolean | undefined)[] = [];
  const runner = new Runner('test', () => {}, {start: options => {
    received.push(options.assistantStreaming);
    return {send(){}, interrupt:async()=>{}, setMode:async()=>{}, setModel:async()=>{}, resolveApproval(){}, close(){}};
  }});
  runner.handle(start('legacy'));
  runner.handle({...start('stream'), assistantStreaming:true} as HubToRunner);
  assert.deepEqual(received, [undefined, true]);
  runner.handle({type:'close', sessionId:'legacy'});
  runner.handle({type:'close', sessionId:'stream'});
  const streamId='44444444-4444-4444-8444-444444444444';
  const event={kind:'assistant', text:'누적 응답', streamId, revision:1};
  assert.equal(typeof checkRunnerToHub({type:'event', sessionId:'s', event}), 'object');
  assert.equal(typeof checkRunnerToHub({type:'event', sessionId:'s', event:{...event, streamComplete:true}}), 'object');
  assert.equal(typeof checkRunnerToHub({type:'event', sessionId:'s', event:{...event, streamComplete:false}}), 'string');
  assert.equal(typeof checkRunnerToHub({type:'event', sessionId:'s', event:{kind:'assistant', text:'bad', streamComplete:true}}), 'string');
  for (const invalid of [{...event, streamId:'bad'}, {...event, revision:0}, {...event, revision:1.5}, {...event, revision:undefined}, {...event, streamId:undefined}]) {
    assert.equal(typeof checkRunnerToHub({type:'event', sessionId:'s', event:invalid}), 'string');
  }
  assert.equal(typeof checkHubToRunner({...start('bad'), assistantStreaming:'yes'}), 'string');
});
