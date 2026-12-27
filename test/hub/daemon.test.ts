import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { connect, createServer, type Socket, type Server } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { PROTOCOL_VERSION, checkHubToRunner, checkRunnerToHub } from '../../shared/protocol.ts';
import { LocalOutputJournal } from '../../hub/src/runner/local-output-journal.ts';
import { RunnerClient } from '../../hub/src/runner/client.ts';
import { runnerToken } from '../../hub/src/runner/wire.ts';

// A real runner daemon on a spare port with its own token and pid files, so the handshake is tested
// as the hub meets it. No session is started: no engine runs.
const dir = mkdtempSync(join(tmpdir(), 'desk-daemon-'));
let port: number;
const tokenFile = join(dir, 'runner-token');
const pidFile = join(dir, 'pid');
let daemon: ChildProcess;
let occupiedPort: number;
let collisions = 0;

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return (server.address() as {port:number}).port;
}

async function unusedPort() {
  const reservation = createServer();
  const candidate = await listen(reservation);
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  return candidate;
}

function startDaemon(): Promise<boolean> {
  return new Promise((resolveReady, reject) => {
    let errors = '', output = '';
    daemon = spawn(process.execPath, [resolve(import.meta.dirname, '../../hub/src/runner/daemon.ts')], {
      env: { ...process.env, PI_CODING_AGENT_DIR: join(dir, 'pi'), AGENT_DESK_UPDATE_SOCKET: '', AGENT_DESK_DB: join(dir, 'desk.db'), RUNNER_HOST: '127.0.0.1', RUNNER_PORT: String(port), RUNNER_TOKEN_FILE: tokenFile, RUNNER_PID_FILE: pidFile },
      stdio: ['ignore','pipe','pipe'],
    });
    const timer = setTimeout(() => reject(new Error('daemon did not start: '+errors)), 5000);
    daemon.stderr!.on('data', chunk => { errors = (errors+chunk).slice(-2000); });
    daemon.stdout!.on('data', chunk => {
      output = (output+chunk).slice(-2000);
      if (!output.includes(`listening on 127.0.0.1:${port} (pid ${daemon.pid})`)) return;
      clearTimeout(timer);
      try {
        assert.equal(readFileSync(pidFile, 'utf8'), String(daemon.pid));
        assert.equal(daemon.exitCode, null);
        assert.equal(daemon.signalCode, null);
        resolveReady(true);
      } catch (error) { reject(error); }
    });
    daemon.once('error', error => { clearTimeout(timer); reject(error); });
    daemon.once('close', code => {
      clearTimeout(timer);
      if (code === 0 && errors.split('\n').includes(`runner: port ${port} in use, exiting`)) resolveReady(false);
      else reject(new Error(`daemon exited before readiness (${code}): ${errors}`));
    });
  });
}

before(async () => {
  const blocker = createServer(socket => socket.destroy());
  occupiedPort = await listen(blocker);
  port = occupiedPort;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await startDaemon()) return;
      collisions++;
      port = await unusedPort();
    }
    throw new Error('daemon could not acquire a port after 3 collisions');
  } finally {
    await new Promise<void>((resolve, reject) => blocker.close(error => error ? reject(error) : resolve()));
  }
});

after(async () => {
  if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
    const exited = once(daemon, 'exit');
    daemon.kill();
    const timer = setTimeout(() => daemon.kill('SIGKILL'), 2000);
    try { await exited; } finally { clearTimeout(timer); }
  }
  rmSync(dir, { recursive: true, force: true });
});

test('the fixture retries an occupied port and waits for its own daemon', () => {
  assert.ok(collisions >= 1);
  assert.notEqual(port, occupiedPort);
  assert.equal(readFileSync(pidFile, 'utf8'), String(daemon.pid));
  assert.equal(daemon.exitCode, null);
  assert.equal(daemon.signalCode, null);
});

/** A connection that sends `first` and collects what comes back until it closes or `ms` passes. */
function session(first: unknown) {
  const lines: any[] = [];
  let closed = false;
  const socket: Socket = connect(port, '127.0.0.1', () => socket.write(JSON.stringify(first) + '\n'));
  let buf = '';
  socket.setEncoding('utf8');
  socket.on('data', (d: string) => { buf += d; for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) lines.push(JSON.parse(buf.slice(0, i))); });
  socket.on('close', () => { closed = true; });
  socket.on('error', () => {});
  return { lines, socket, get closed() { return closed; }, wait: (ms = 300) => new Promise((r) => setTimeout(r, ms)) };
}

test('the token file is made readable by this user only', () => {
  assert.equal(runnerToken(tokenFile).length, 64);
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
});

test('a hub with the token gets the hello with the version and engines', async () => {
  const s = session({ type: 'auth', token: runnerToken(tokenFile), protocolVersion: PROTOCOL_VERSION });
  await s.wait();
  assert.equal(s.lines[0]?.type, 'hello');
  assert.equal(s.lines[0].protocolVersion, PROTOCOL_VERSION);
  assert.deepEqual(s.lines[0].capabilities.engines, ['claude', 'codex', 'agy', 'pi']);
  s.socket.destroy();
});

test('a connection without the token is dropped and leaves the hub connected', async () => {
  const hub = session({ type: 'auth', token: runnerToken(tokenFile), protocolVersion: PROTOCOL_VERSION });
  await hub.wait();
  const intruder = session({ type: 'start', sessionId: 's1', engine: 'claude', cwd: '/tmp', prompt: 'x', permissionMode: 'auto' });
  const wrong = session({ type: 'auth', token: 'x'.repeat(64), protocolVersion: PROTOCOL_VERSION });
  await hub.wait();
  assert.ok(intruder.closed && wrong.closed);
  assert.deepEqual(intruder.lines, []);
  assert.ok(!hub.closed, 'the hub keeps its connection');
  hub.socket.destroy();
});

test('a second hub with the token replaces the first', async () => {
  const auth = { type: 'auth', token: runnerToken(tokenFile), protocolVersion: PROTOCOL_VERSION };
  const first = session(auth);
  await first.wait();
  const second = session(auth);
  await second.wait();
  assert.ok(first.closed);
  assert.equal(second.lines[0]?.type, 'hello');
  second.socket.destroy();
});

test('malformed commands and runner messages are named, not passed on', () => {
  assert.equal(typeof checkHubToRunner({ type: 'start', sessionId: 's', engine: 'claude', cwd: 'rel', prompt: '', permissionMode: 'auto' }), 'string');
  assert.equal(typeof checkHubToRunner({ type: 'set_mode', sessionId: 's', permissionMode: 'yolo' }), 'string');
  assert.equal(typeof checkHubToRunner({ type: 'nope', sessionId: 's' }), 'string');
  assert.equal(typeof checkHubToRunner({ type: 'send', sessionId: 's', text: 'hi' }), 'object');
  assert.equal(typeof checkRunnerToHub({ type: 'busy', sessionId: 's', busy: 'yes' }), 'string');
  assert.equal(typeof checkRunnerToHub({ type: 'hello', runnerId: 'r', sessions: [], capabilities: {} }), 'string');
  assert.equal(typeof checkRunnerToHub({ type: 'event', sessionId: 's', event: { kind: 'assistant', text: 'hi' } }), 'object');
});

test('restart preserves journal identity but not the process identity for request retries', async t => {
  const auth={ type:'auth',token:runnerToken(tokenFile),protocolVersion:PROTOCOL_VERSION,confirmOutput:true };
  const before=session(auth);
  await before.wait();
  const previous=before.lines[0];
  before.socket.destroy();
  const exit=once(daemon,'exit');
  daemon.kill('SIGKILL');
  await exit;
  const file=pidFile+'.output.db';
  const journal=new LocalOutputJournal(file);
  assert.equal(journal.stream,previous.outputStream);
  journal.commit([{sequence:1,line:JSON.stringify({type:'event',sessionId:'test',event:{kind:'assistant',text:'saved'}})}],0);
  journal.close();
  port=await unusedPort();
  assert(await startDaemon());
  const old=session({...auth,confirmOutput:false});
  await old.wait();
  assert.equal(old.closed,true);
  assert.deepEqual(old.lines,[]);
  const delivered=Promise.withResolvers<void>();
  let processId:string|undefined;
  const client=new RunnerClient((message,receipt)=>{
    if(message.type==='hello')processId=message.outputStream;
    if(!receipt)return;
    try {
      assert.equal(receipt.stream,previous.outputStream);
      assert.equal(receipt.sequence,1);
      assert.ok(processId);
      assert.notEqual(processId,previous.processId);
      assert.notEqual(processId,receipt.stream);
      delivered.resolve();
    } catch(error) { delivered.reject(error); }
  },()=>{}, {spawnIfMissing:false,host:'127.0.0.1',port,token:()=>auth.token});
  t.after(()=>client.close());
  const timer=setTimeout(()=>delivered.reject(new Error('no output replay')),5000);
  try {await delivered.promise;}finally{clearTimeout(timer);}
  // The daemon is running and owns the journal. Opening LocalOutputJournal here would write to it
  // and compete for its lock; a read-only WAL connection neither takes that lock nor waits for it.
  const read=new DatabaseSync(file,{readOnly:true});
  try {
    const pending=read.prepare('SELECT 1 FROM pending LIMIT 1');
    const deadline=Date.now()+3000;
    while(pending.get()){
      assert(Date.now()<deadline,'ACK not persisted');
      await old.wait(30);
    }
  } finally { read.close(); }
});
