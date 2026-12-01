import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Access } from '../../hub/src/access.ts';
import { Store } from '../../hub/src/db.ts';
import { createHttpServer } from '../../hub/src/http.ts';
import { Hub } from '../../hub/src/hub.ts';
import { SkillStore } from '../../hub/src/skills.ts';

test('attachment upload accepts file bytes and refuses requests to download a URL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-upload-'));
  const db = new Store(':memory:');
  const hub = new Hub(db, { skills: new SkillStore(join(dir, 'skills')),
    runner: () => ({ connected: true, id: 'fixture', engines: new Set(), has: () => false, handle: () => {} }) });
  const server = createHttpServer(hub, new Access(join(dir, 'access-token'), 4317), join(dir, 'uploads'));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/uploads?name=photo.png`;
    const address = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://example.invalid/photo.png' }) });
    assert.equal(address.status, 415);
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const file = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bytes });
    assert.equal(file.status, 201);
    const { path } = await file.json() as { path: string };
    assert.match(path, /-photo\.png$/);
    assert.deepEqual(readFileSync(path), Buffer.from(bytes));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    hub.dispose();
    db.database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
