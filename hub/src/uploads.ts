import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, unlink } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { HttpError } from './errors.ts';

/** Largest file a device may upload; it streams to disk, so this bounds the disk, not memory. */
export const MAX_UPLOAD = 200 * 1024 * 1024;
const TOO_BIG = `파일이 너무 큽니다 (최대 ${MAX_UPLOAD / 1024 / 1024} MiB)`;
/** A file name safe on disk: no directories, control or path characters, at most 120 characters. */
function safeName(raw: string): string {
  const name = basename(raw.replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f/:]/g, '_').replace(/^\.+/, '').trim();
  return (name || 'file').slice(-120);
}

/** Writes `source` to `dir/YYYY-MM-DD/<random>-<name>`, at most MAX_UPLOAD bytes; returns the path. */
async function store(source: AsyncIterable<Uint8Array>, dir: string, rawName: string, onTooBig?: () => void): Promise<string> {
  const day = new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD, local time
  const folder = join(dir, day);
  await mkdir(folder, { recursive: true });
  const path = join(folder, `${randomBytes(4).toString('hex')}-${safeName(rawName)}`);
  let size = 0;
  try {
    await pipeline(source, async function* (chunks) {
      for await (const c of chunks) {
        size += (c as Uint8Array).length;
        if (size > MAX_UPLOAD) throw new HttpError(413, TOO_BIG);
        yield c;
      }
    }, createWriteStream(path, { flags: 'wx' }));
  } catch (err) {
    await unlink(path).catch(() => {});
    if (size > MAX_UPLOAD) onTooBig?.();
    throw err;
  }
  if (size === 0) {
    await unlink(path).catch(() => {});
    throw new HttpError(400, '빈 파일입니다');
  }
  return path;
}

/**
 * Saves a request body (the file's raw bytes) under the uploads dir and returns its path, for a
 * message to the agents. For devices without the files (a phone): files on the hub's machine are
 * passed by path as they are.
 */
export async function saveUpload(req: IncomingMessage, dir: string, rawName: string): Promise<string> {
  if (Number(req.headers['content-length']) > MAX_UPLOAD) throw new HttpError(413, TOO_BIG);
  try {
    return await store(req, dir, rawName, () => req.destroy());
  } catch (err) {
    throw err instanceof HttpError ? err : new HttpError(400, '업로드가 중간에 끊겼습니다');
  }
}
