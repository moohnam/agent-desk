import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, realpath, stat, unlink } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { basename, join, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { HttpError } from './errors.ts';
import { MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS } from '../../shared/image-attachments.ts';
import { rasterMediaType } from './markdown-images.ts';

/** Largest file a device may upload; it streams to disk, so this bounds the disk, not memory. */
export const MAX_UPLOAD = 200 * 1024 * 1024;
const TOO_BIG = `파일이 너무 큽니다 (최대 ${MAX_UPLOAD / 1024 / 1024} MiB)`;
/** A file name safe on disk: no directories, control or path characters, at most 120 characters. */
function safeName(raw: string): string {
  const name = basename(raw.replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f/:]/g, '_').replace(/^\.+/, '').trim();
  return (name || 'file').slice(-120);
}

const inFlight=new Set<string>();
export const uploading=(path:string)=>inFlight.has(path);

/** Writes `source` to `dir/YYYY-MM-DD/<random>-<name>`, at most MAX_UPLOAD bytes; returns the path. */
async function store(source: AsyncIterable<Uint8Array>, dir: string, rawName: string, onTooBig?: () => void): Promise<string> {
  const day = new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD, local time
  const folder = join(dir, day);
  await mkdir(folder, { recursive: true });
  const path = join(folder, `${randomBytes(4).toString('hex')}-${safeName(rawName)}`);
  let size = 0;
  inFlight.add(path);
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
  } finally { inFlight.delete(path); }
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

/** Inspect raster headers without decoding an unbounded pixel buffer. */
export function imageDimensions(bytes: Buffer): {width: number; height: number; extension: string} {
  const type = rasterMediaType(bytes);
  let width = 0, height = 0, extension = '';
  if (type === 'image/png' && bytes.length >= 33 && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii',12,16) === 'IHDR') {
    width = bytes.readUInt32BE(16); height = bytes.readUInt32BE(20); extension = 'png';
    if (!bytes.subarray(-12).equals(Buffer.from('0000000049454e44ae426082','hex'))) width = 0;
  } else if (type === 'image/jpeg' && bytes.at(-2) === 255 && bytes.at(-1) === 217) {
    let offset = 2;
    while (offset + 4 <= bytes.length && bytes[offset] === 255) {
      while (bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      if (marker === 217 || marker === 218) break;
      if (marker === 1 || (marker >= 208 && marker <= 215)) continue;
      if (offset + 2 > bytes.length) break;
      const size = bytes.readUInt16BE(offset);
      if (size < 2 || offset + size > bytes.length) break;
      if ([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker) && size >= 8) {
        height = bytes.readUInt16BE(offset+3); width = bytes.readUInt16BE(offset+5); extension = 'jpg'; break;
      }
      offset += size;
    }
  } else if (type === 'image/webp' && bytes.length >= 30 && bytes.readUInt32LE(4) + 8 === bytes.length) {
    const format = bytes.toString('ascii',12,16);
    if (format === 'VP8X') { width = 1 + bytes.readUIntLE(24,3); height = 1 + bytes.readUIntLE(27,3); }
    else if (format === 'VP8 ' && bytes.subarray(23,26).equals(Buffer.from([157,1,42]))) {
      width = bytes.readUInt16LE(26) & 16383; height = bytes.readUInt16LE(28) & 16383;
    } else if (format === 'VP8L' && bytes[20] === 47) {
      const bits = bytes.readUInt32LE(21); width = (bits & 16383) + 1; height = ((bits >>> 14) & 16383) + 1;
    }
    extension = 'webp';
  }
  if (!width || !height) throw new HttpError(415, 'PNG, JPEG, WebP 이미지 파일을 붙여넣어 주세요');
  if (width * height > MAX_IMAGE_PIXELS || width > 32768 || height > 32768)
    throw new HttpError(413, '이미지 해상도가 너무 큽니다 (최대 3,200만 픽셀)');
  return {width, height, extension};
}

export async function saveImageUpload(req: IncomingMessage, dir: string): Promise<string> {
  if (Number(req.headers['content-length']) > MAX_IMAGE_BYTES) throw new HttpError(413, '이미지는 최대 20 MiB까지 첨부할 수 있습니다');
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_IMAGE_BYTES) throw new HttpError(413, '이미지는 최대 20 MiB까지 첨부할 수 있습니다');
    chunks.push(Buffer.from(chunk));
  }
  const bytes = Buffer.concat(chunks), image = imageDimensions(bytes);
  return store((async function* () { yield bytes; })(), dir, `clipboard.${image.extension}`);
}

/** Reads back a pasted image for its composer thumbnail; only raster files inside the uploads dir. */
export async function readImageUpload(dir: string, path: string): Promise<{bytes: Buffer; type: string}> {
  const [root, file] = await Promise.all([realpath(dir), realpath(path)]).catch(() => { throw new HttpError(404, '첨부 이미지를 찾지 못했습니다'); });
  if (!file.startsWith(root + sep)) throw new HttpError(403, '업로드한 이미지만 볼 수 있습니다');
  const missing = () => { throw new HttpError(404, '첨부 이미지를 찾지 못했습니다'); };
  const info = await stat(file).catch(missing);
  if (!info.isFile()) missing();
  if (info.size > MAX_IMAGE_BYTES) throw new HttpError(413, '이미지가 너무 큽니다');
  const bytes = await readFile(file).catch(missing), type = rasterMediaType(bytes);
  if (!type) throw new HttpError(415, '이미지 파일이 아닙니다');
  return {bytes, type};
}
