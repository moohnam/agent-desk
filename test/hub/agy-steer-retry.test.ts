import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgyAcpError, unacceptedAgyPrompt } from '../../hub/src/runner/agy-acp.ts';

const explicit = {code:-32600, message:'Turn already finished; additional prompt was not accepted'};
const adapter = new URL('../../hub/src/runner/agy.ts', import.meta.url).href;

function fixture(body: string, driver: string) {
  const dir = mkdtempSync(join(tmpdir(), 'desk-agy-retry-'));
  try {
    const cli = join(dir, 'agy');
    writeFileSync(cli, `#!/usr/bin/env node
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
if (process.argv[2] === 'models') { console.log('gemini-3.8-flash-medium'); process.exit(0); }
const send = value => console.log(JSON.stringify({jsonrpc:'2.0', ...value}));
const reply = (id, result = {stopReason:'end_turn'}) => send({id, result});
const marker = name => send({method:'session/update', params:{sessionId:'native', update:{sessionUpdate:'tool_call', toolCallId:name, name, status:'completed'}}});
let original, rejected = [];
for await (const line of createInterface({input:process.stdin})) {
  const r = JSON.parse(line);
  if (r.method !== 'session/prompt') {
    reply(r.id, r.method === 'initialize' ? {protocolVersion:1} : r.method === 'session/new' ? {sessionId:'native'} : {});
    continue;
  }
  const text = r.params.prompt[0].text;
  appendFileSync('received', JSON.stringify(text) + '\\n');
  if (!original) { original = r.id; marker('active'); continue; }
  ${body}
}
`, {mode:0o755});
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {startAgy} from ${JSON.stringify(adapter)};
const events = [], started = [], warnings = [];
let active = false, idle = false;
const engine = startAgy({sessionId:'desk', cwd:process.cwd(), prompt:'initial', permissionMode:'default', emit(m) {
  if (m.type === 'busy' && !m.busy) idle = true;
  if (m.type === 'busy' && m.busy && m.inputEventId !== undefined) started.push(m.inputEventId);
  if (m.type === 'event') {
    events.push(m.event);
    if (m.event.kind === 'tool' && m.event.name === 'active') active = true;
    if (m.event.kind === 'status' && m.event.state === 'warning') warnings.push(m.event.detail.message);
  }
}});
const received = () => readFileSync('received', 'utf8').trim().split('\\n').map(line => JSON.parse(line));
try {
  while (!active) await wait(5);
  ${driver}
} finally { engine.close(); }
`], {cwd:dir, env:{...process.env, AGY_BIN:cli}, encoding:'utf8', timeout:8000});
    assert.equal(result.status, 0, result.stderr || String(result.error));
  } finally { rmSync(dir, {recursive:true, force:true}); }
}

test('AGY distinguishes explicit non-acceptance from unknown delivery outcomes', () => {
  assert.equal(unacceptedAgyPrompt(new AgyAcpError(explicit)), true);
  const data = {reason:'not-accepted'};
  const error = new AgyAcpError({...explicit, data});
  assert.equal(error.code, -32600);
  assert.equal(error.data, data);
  for (const error of [
    new Error(explicit.message),
    new AgyAcpError({...explicit, code:-32603}),
    new AgyAcpError({code:-32600, message:'Turn already finished'}),
    new AgyAcpError({code:-32600, message:'additional prompt may not have been accepted'}),
    new Error('agy 연결이 종료되었습니다'),
  ]) assert.equal(unacceptedAgyPrompt(error), false);
});

for (const originalFirst of [true, false]) test(`AGY preserves rejected #now inputs once in input order (original reply first=${originalFirst})`, () => {
  fixture(`
  if (text.startsWith('steer-') && rejected.length < 2) {
    rejected.push(r.id);
    if (rejected.length === 2) {
      if (${originalFirst}) reply(original);
      for (const id of [...rejected].reverse()) send({id, error:${JSON.stringify(explicit)}});
      if (!${originalFirst}) reply(original);
    }
    continue;
  }
  reply(r.id);
`, `
  engine.send('steer-one', [], true, undefined, undefined, 1);
  engine.send('ordinary-between', [], false, undefined, undefined, 2);
  engine.send('steer-two', [], true, undefined, undefined, 3);
  engine.send('ordinary-last', [], false, undefined, undefined, 4);
  while (!idle) await wait(5);
  assert.deepEqual(received().slice(1), ['steer-one', 'steer-two', 'steer-one', 'ordinary-between', 'steer-two', 'ordinary-last']);
  assert.deepEqual(started, [1, 2, 3, 4]);
  assert.equal(warnings.length, 2);
  assert.equal(events.filter(e => e.kind === 'status' && e.state === 'turn_done').length, 5);
  assert.equal(events.some(e => e.kind === 'status' && e.state === 'error'), false);
`);
});

for (const error of [
  {code:-32603, message:'generic server error'},
  {code:-32600, message:'Turn already finished'},
  {...explicit, code:-32603},
]) test(`AGY never replays ambiguous or general steering errors (${error.message}, ${error.code})`, () => {
  fixture(`
  if (text === 'steer') { send({id:r.id, error:${JSON.stringify(error)}}); reply(original); }
  else reply(r.id);
`, `
  engine.send('steer', [], true);
  engine.send('ordinary');
  while (!idle) await wait(5);
  assert.deepEqual(received().slice(1), ['steer', 'ordinary']);
  assert.equal(warnings.length, 1);
`);
});

test('AGY never replays a steering input after connection loss', () => {
  fixture(`if (text === 'steer') process.exit(1);`, `
  engine.send('steer', [], true);
  while (!idle) await wait(5);
  await wait(30);
  assert.deepEqual(received().slice(1), ['steer']);
  assert.equal(events.some(e => e.kind === 'status' && e.state === 'error'), true);
`);
});

test('interrupt drops explicitly rejected and ordinary inputs waiting for the original reply', () => {
  fixture(`
  if (text === 'steer') send({id:r.id, error:${JSON.stringify(explicit)}});
  else reply(r.id);
`, `
  engine.send('steer', [], true);
  engine.send('ordinary');
  while (!warnings.length) await wait(5);
  await engine.interrupt();
  await wait(30);
  assert.deepEqual(received().slice(1), ['steer']);
  assert.equal(events.filter(e => e.kind === 'status' && e.state === 'interrupted').length, 1);
  assert.equal(events.some(e => e.kind === 'status' && e.state === 'turn_done'), false);
`);
});
