import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('clipboard images validate real raster headers, resolution and streaming size before saving', async () => {
  const { imageDimensions, saveImageUpload } = await import('../../hub/src/uploads.ts');
  const { MAX_IMAGE_BYTES } = await import('../../shared/image-attachments.ts');
  const { Readable } = await import('node:stream');
  const { readdirSync } = await import('node:fs');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWZkAAAAASUVORK5CYII=', 'base64');
  assert.deepEqual(imageDimensions(png), {width:1,height:1,extension:'png'});
  assert.throws(() => imageDimensions(Buffer.from('<svg>fake.png</svg>')), /PNG/);
  assert.throws(() => imageDimensions(png.subarray(0,32)), /PNG/);
  const huge = Buffer.from(png); huge.writeUInt32BE(100_000,16);
  assert.throws(() => imageDimensions(huge), /해상도/);
  const dir = mkdtempSync(join(tmpdir(),'desk-image-'));
  const request = (chunks: Buffer[]) => Object.assign(Readable.from(chunks), {headers:{}}) as unknown as import('node:http').IncomingMessage;
  try {
    await assert.rejects(saveImageUpload(request([Buffer.alloc(MAX_IMAGE_BYTES),Buffer.alloc(1)]),dir), /20 MiB/);
    await assert.rejects(saveImageUpload(request([Buffer.from('not image')]),dir), /PNG/);
    assert.equal(readdirSync(dir).length,0);
    const path = await saveImageUpload(request([png.subarray(0,10),png.subarray(10)]),dir);
    assert.deepEqual(readFileSync(path),png);
    assert.match(path, /clipboard\.png$/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('pasted image thumbnails are served only from the uploads dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-upload-'));
  const db = new Store(':memory:');
  const hub = new Hub(db, { skills: new SkillStore(join(dir, 'skills')),
    runner: () => ({ connected: true, id: 'fixture', engines: new Set(), has: () => false, handle: () => {} }) });
  const server = createHttpServer(hub, new Access(join(dir, 'access-token'), 4317), join(dir, 'uploads'));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/uploads`;
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452','hex'), Buffer.from([0,0,0,1,0,0,0,1,8,6,0,0,0]), Buffer.alloc(4), Buffer.from('0000000049454e44ae426082','hex')]);
    const saved = await fetch(`${base}?image=1`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: png });
    assert.equal(saved.status, 201);
    const { path } = await saved.json() as { path: string };
    const preview = await fetch(`${base}?path=${encodeURIComponent(path)}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);
    const outside = join(dir, 'outside.png');
    writeFileSync(outside, png);
    assert.equal((await fetch(`${base}?path=${encodeURIComponent(outside)}`)).status, 403);
    assert.equal((await fetch(`${base}?path=${encodeURIComponent(join(dir, 'uploads', '..', 'outside.png'))}`)).status, 403);
    assert.equal((await fetch(`${base}?path=${encodeURIComponent(join(dir, 'uploads', 'missing.png'))}`)).status, 404);
    assert.equal((await fetch(`${base}?path=${encodeURIComponent(join(path, '..'))}`)).status, 404);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    hub.dispose();
    db.database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
