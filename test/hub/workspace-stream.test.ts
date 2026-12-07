import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../hub/src/db.ts';
import { WorkspaceLinks } from '../../hub/src/workspace-links.ts';

const wait = async (check: () => boolean) => {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > deadline) throw Error('timeout');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};
test('upstream stream authenticates, rotates credentials, and releases requests on abort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-workspace-stream-'));
  const store = new Store(join(dir, 'hub.db')), links = new WorkspaceLinks(store);
  let token = 'a'.repeat(32), invalidHeaders = 0;
  const live = new Set<ServerResponse>();
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401); res.end('{}'); return; }
    if (req.url === '/v1/identity') { res.end(JSON.stringify({version: 1, workspace_id: 'peer'})); return; }
    if (req.headers['x-workspace-id'] !== 'peer') invalidHeaders++;
    if (req.url !== '/v1/stream') { res.writeHead(404); res.end('{}'); return; }
    live.add(res); res.on('close', () => live.delete(res));
    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.write(': ready\n\ndata: {"type":"runner","connected":true}\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const abort = new AbortController();
  try {
    const link = await links.attach({name: 'peer', url, token});
    let opened = 0, events = 0;
    const start = () => links.stream(link.id, abort.signal, () => opened++, () => events++).catch(() => {});
    const first = start();
    await wait(() => opened === 1 && events === 1);
    token = 'b'.repeat(32);
    await links.attach({name: 'peer', url, token}, link.id);
    await first;
    await wait(() => live.size === 0);
    const second = start();
    await wait(() => opened === 2 && events === 2);
    abort.abort(); await second;
    await wait(() => live.size === 0);
    assert.equal(invalidHeaders, 0);
  } finally {
    abort.abort(); await links.close();
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    store.database.close(); rmSync(dir, {recursive: true, force: true});
  }
});

test('gateway orders pending requests across peers by receipt and keeps that order after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-gateway-queue-'));
  const db = join(dir, 'hub.db');
  let store = new Store(db), links = new WorkspaceLinks(store);
  const servers: ReturnType<typeof createServer>[] = [];
  const abort = new AbortController();
  const ts = '2026-01-01T00:00:00Z';
  const approval = { id:'same', status:'pending', created_at:ts, queue_order:10 };
  const question = { id:'q', status:'pending', created_at:ts, queue_order:9 };
  const older={event_id:1,text:'first',ts:'2030-01-01',queue_order:11};
  const newer={event_id:2,text:'second',ts:'2000-01-01',queue_order:12};
  const tasks=[{id:'task',pending_ask:newer,pending_asks:[newer,older]}];
  const serve = async (peer: string) => {
    const server = createServer((req, res) => {
      if (req.url === '/v1/identity') res.end(JSON.stringify({version:1, workspace_id:peer}));
      else if (req.url === '/v1/stream') {
        res.writeHead(200, {'content-type':'text/event-stream'});
        res.write(': ready\n\ndata: ' + JSON.stringify({type:'approval', approval}) + '\n\n');
      } else res.end(JSON.stringify({projects:[], tasks, questions:[question], approvals:[approval]}));
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return links.attach({name:peer, url:'http://127.0.0.1:' + (server.address() as {port:number}).port, token:'a'.repeat(32)});
  };
  try {
    const first = await serve('peer-a'), second = await serve('peer-b');
    let firstOrder = 0;
    const stream = links.stream(first.id, abort.signal, () => {}, message => {
      if (message.type === 'approval') firstOrder = message.approval.queue_order!;
    }).catch(err => { if (!abort.signal.aborted) throw err; });
    await wait(() => firstOrder > 0);
    abort.abort(); await stream;
    const b = (await links.read(second.id,'/state')).body;
    const a = (await links.read(first.id,'/state')).body;
    const gateway = createServer((req,res) => {
      void links.proxy(second.id,'/stream',req,res).catch(() => res.destroy());
    });
    servers.push(gateway);
    await new Promise<void>(resolve => gateway.listen(0,'127.0.0.1',resolve));
    const raw = await fetch('http://127.0.0.1:' + (gateway.address() as {port:number}).port);
    const reader = raw.body!.getReader();
    let frames = '';
    try {
      while (!frames.includes('data:') || !frames.endsWith('\n\n')) {
        const chunk = await reader.read(); assert.equal(chunk.done,false);
        frames += new TextDecoder().decode(chunk.value);
      }
      assert.ok(frames.includes(': ready'));
      const payload = JSON.parse(frames.match(/data: ([^\n]+)/)![1]);
      assert.equal(payload.approval.queue_order,b.approvals[0].queue_order);
    } finally { await reader.cancel(); }

    assert.equal(a.approvals[0].queue_order,firstOrder);
    assert.ok(firstOrder < b.questions[0].queue_order);
    assert.ok(b.questions[0].queue_order < b.approvals[0].queue_order);
    assert.ok(b.approvals[0].queue_order < a.questions[0].queue_order);
    for(const state of [a,b]) {
      const [newer,older]=state.tasks[0].pending_asks;
      assert.ok(state.approvals[0].queue_order<older.queue_order);
      assert.ok(older.queue_order<newer.queue_order);
      assert.equal(state.tasks[0].pending_ask.queue_order,newer.queue_order);
    }
    await links.close(); store.database.close();
    store = new Store(db); links = new WorkspaceLinks(store);
    assert.deepEqual((await links.read(second.id,'/state')).body,b);
    assert.deepEqual((await links.read(first.id,'/state')).body,a);
  } finally {
    abort.abort(); await links.close(); store.database.close();
    for (const server of servers) {
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
    rmSync(dir,{recursive:true,force:true});
  }
});
