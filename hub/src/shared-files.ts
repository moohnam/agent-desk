import { constants } from 'node:fs';
import { previewFormat } from '../../shared/file-preview.ts';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, open, opendir, realpath, rm, rmdir, unlink, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ServerResponse } from 'node:http';
import type { Hub } from './hub.ts';
import { isCodeFile } from '../../shared/code-view.ts';
import { registeredWorktrees, resolveRegisteredWorktree, storedCodeContext } from './code-context.ts';
import { remoteLocation } from '../../shared/remote.ts';
import { expandHome } from './paths.ts';
import { HttpError } from './errors.ts';
import { filePath, fileTarget, linkTarget, type LinkTarget } from './open.ts';

export const SHARED_FILE_LIMIT = 50 * 1024 * 1024;
const CACHE_LIMIT = 250 * 1024 * 1024;
const TTL = 24 * 60 * 60 * 1000;
const inside = (root: string, path: string) => { const rel = relative(root, path); return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../')); };

/** Claude stores project notes outside the checkout. Only that project's Markdown notes qualify. */
export async function isProjectMemoryFile(root: string, path: string, config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')) {
  if (!['.md', '.markdown'].includes(extname(path).toLowerCase())) return false;
  try {
    const directory = join(await realpath(config), 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
    // A redirected memory directory must not grant access to unrelated files.
    return inside(directory, path) && await realpath(directory) === directory;
  } catch { return false; }
}

/** A typed request to confirm one canonical document, never a directory. */
export class DocumentPermissionError extends HttpError {
  readonly code = 'document_permission_required';
  readonly path: string;
  constructor(path: string) { super(403, '프로젝트 밖의 문서입니다. 실제 파일 경로를 확인한 뒤 이 파일만 허용해 주세요.'); this.path = path; }
}
const isPreviewDocument = (path: string) => !!previewFormat(path);

/** Browser selections carry an absolute path and can use a checkout other than the saved code context. */
async function documentWorktree(root: string, document: string, path: string) {
  const available = await registeredWorktrees(root).catch(() => []);
  // With nested worktrees, each path belongs to the innermost registered checkout.
  available.sort((a, b) => b.path.length - a.path.length);
  const owner = (file: string) => available.find(tree => inside(tree.path, file));
  const session = owner(root), candidate = owner(document);
  if (!session || !candidate || candidate === session || owner(path) !== candidate) return;
  const checkout = await resolveRegisteredWorktree(root, candidate.path).catch(() => undefined);
  if (checkout && [document, path].every(file => inside(checkout, file) && !relative(checkout, file).split('/').includes('.git'))
    && (await lstat(document)).isFile()) return checkout;
}

/** Task files, temporary artifacts, task-scoped notes, or one explicitly approved document. */
async function workspaceFileLocation(hub: Hub, taskId: string, href: string, base?: string, approvedPath?: string, sharedRunner = false) {
  const requested = filePath(href, '/');
  const sourceCode = !base && !isPreviewDocument(requested) && isCodeFile(requested);
  let cwd = hub.cwdOf(taskId);
  const beforeSession = !cwd;
  if (beforeSession) {
    if (!isPreviewDocument(filePath(base ?? href, '/')) && !sourceCode) throw new HttpError(404, '파일의 작업을 찾을 수 없습니다');
    // An idle task or a note may not have started an engine. Its registered project still owns the document.
    const task = hub.store.getTask(taskId);
    if (task) cwd = hub.taskCwdOf(taskId) ?? hub.store.getProject(task.project_id)?.root_path;
    if (cwd && !sharedRunner && remoteLocation(cwd)) throw new HttpError(409, '원격 작업공간 연결이 필요합니다');
  }
  if (!cwd) throw new HttpError(404, '파일의 작업을 찾을 수 없습니다');
  if(sourceCode&&!sharedRunner&&remoteLocation(cwd))throw new HttpError(409,'원격 작업공간 연결이 필요합니다');
  let root = await realpath(expandHome(remoteLocation(cwd)?.path ?? cwd));
  if(sourceCode) {
    if(approvedPath!==undefined)throw new HttpError(403,'허용한 문서 한 파일만 볼 수 있습니다. 부속 파일은 포함하지 않습니다');
    const registered=storedCodeContext(hub,taskId).worktree;
    if(registered)root=await resolveRegisteredWorktree(root,registered);
  }
  const target = linkTarget(href, root);
  if (target.kind !== 'file') throw new HttpError(400, '파일 링크가 필요합니다');
  const path = await realpath(target.path), temp = await realpath(tmpdir());
  if (approvedPath !== undefined) {
    if (base || !isPreviewDocument(path) || !isPreviewDocument(target.path))
      throw new HttpError(403, '허용한 문서 한 파일만 볼 수 있습니다. 부속 파일은 포함하지 않습니다');
    if (typeof approvedPath !== 'string' || path !== approvedPath) throw new DocumentPermissionError(path);
  }
  if(sourceCode) {
    if(!isCodeFile(path)||!inside(root,path)||path.split('/').includes('.git'))
      throw new HttpError(403,'작업 폴더 안의 소스·설정 파일만 가져올 수 있습니다');
  }
  const document = base ? linkTarget(base, root) : undefined;
  if (document && document.kind !== 'file') throw new HttpError(400, '문서 경로가 필요합니다');
  const documentPath = document ? await realpath(document.path) : undefined;
  const inTaskScope = async (file: string) => inside(root, file) || inside(temp, file) || await isProjectMemoryFile(root, file);
  if (approvedPath === undefined && (!await inTaskScope(path) || (documentPath && !await inTaskScope(documentPath)))) {
    const preview = documentPath ?? path;
    const worktree = isPreviewDocument(preview) && isPreviewDocument(document?.path ?? target.path) && (sharedRunner || !remoteLocation(cwd))
      ? await documentWorktree(root, preview, path) : undefined;
    if (!worktree) {
      if (!base && isPreviewDocument(path) && isPreviewDocument(target.path)) throw new DocumentPermissionError(path);
      throw new HttpError(403, '프로젝트·임시 폴더 또는 해당 프로젝트의 Claude 메모리 문서만 가져올 수 있습니다');
    }
  }
  if (documentPath) {
    if (beforeSession && (!isPreviewDocument(documentPath) || !(await lstat(documentPath)).isFile()))
      throw new HttpError(403, '허용 범위 안의 실제 문서에 포함된 부속 파일만 볼 수 있습니다');
    const directory = dirname(documentPath);
    if (!inside(directory, path)) throw new HttpError(403, '문서 폴더 안의 부속 파일만 볼 수 있습니다');
  }
  return { path, target };
}

/**
 * Sends a stream as the rest of a response. The client may leave at any moment, which only ends its
 * request: nothing is opened for one already gone, and an open source is closed. Read errors still throw.
 * A client that takes nothing counts as gone; 0 waits for as long as it stays connected. `idleMs` is Node's
 * socket timeout, not an exact limit: with data left to send it has been seen to pass two or three times
 * over before the connection ends, so the default lets go after about 4 to 6 minutes.
 */
export async function sendStream(open: () => Readable | AsyncIterable<Uint8Array>, res: ServerResponse, idleMs = 120_000) {
  if (res.destroyed) return;
  if (idleMs) res.setTimeout(idleMs, () => res.destroy());
  try { await pipeline(open(), res); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error; }
}

/**
 * A file response whose body fails once its source sends nothing for `idleMs`. Only waiting on the source
 * counts: a receiver that is slow to take what already arrived does not make the source look stalled.
 */
export function idleLimited(response: Response, idleMs: number): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      const timer = setTimeout(() => {
        controller.error(new HttpError(504, '파일을 보내는 쪽이 응답하지 않아 전송을 중단했습니다'));
        void reader.cancel().catch(() => {});
      }, idleMs);
      try {
        const part = await reader.read();
        // After the limit the stream has already failed; its end or last piece no longer counts.
        if (controller.desiredSize === null) return;
        if (part.done) controller.close(); else controller.enqueue(part.value);
      } finally { clearTimeout(timer); }
    },
    cancel: reason => reader.cancel(reason),
  }, { highWaterMark: 0 }), { status: response.status, headers: response.headers });
}

/** Metadata only, with the same document boundary as preview reads; never return a temporary copy. */
export async function workspaceDocumentPath(hub: Hub, taskId: string, href: string, approvedPath?: string, sharedRunner = false) {
  const source=filePath(href, '/'), document=isPreviewDocument(source);
  if (!document&&!isCodeFile(source)) throw new HttpError(400, '문서 또는 소스·설정 파일 경로만 복사할 수 있습니다');
  const { path } = await workspaceFileLocation(hub, taskId, href, undefined, approvedPath, sharedRunner);
  if (!(document?isPreviewDocument(path):isCodeFile(path))) throw new HttpError(400, '문서 또는 소스·설정 파일 경로만 복사할 수 있습니다');
  if (!(await lstat(path)).isFile()) throw new HttpError(400, '일반 파일의 경로만 복사할 수 있습니다');
  return path;
}

export async function workspaceFile(hub: Hub, taskId: string, href: string, base?: string, approvedPath?: string, sharedRunner = false) {
  const { path, target } = await workspaceFileLocation(hub, taskId, href, base, approvedPath, sharedRunner);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (approvedPath !== undefined) {
      const current = await realpath(target.path);
      if (current !== approvedPath) throw new DocumentPermissionError(current);
      // Recheck after open: a renamed ancestor must not redirect the approved pathname.
      const canonical = await realpath(path), entry = await lstat(path);
      if (canonical !== approvedPath || entry.dev !== stat.dev || entry.ino !== stat.ino)
        throw new DocumentPermissionError(current);
    }
    if (!stat.isFile()) throw new HttpError(400, '일반 파일만 가져올 수 있습니다');
    if (stat.size > SHARED_FILE_LIMIT) throw new HttpError(413, '파일은 50 MB까지 가져올 수 있습니다');
    const identity = isPreviewDocument(target.path) ? createHash('sha256').update(taskId).update('\0').update(path).digest('hex') : undefined;
    return { file, stat, target, identity };
  } catch (error) { await file.close(); throw error; }
}

export async function sendWorkspaceFile(hub: Hub, taskId: string, href: string, res: ServerResponse, base?: string, approvedPath?: string, sharedRunner = false) {
  const { file, stat, target, identity } = await workspaceFile(hub, taskId, href, base, approvedPath, sharedRunner);
  try {
    res.writeHead(200, {
      'content-type': 'application/octet-stream', 'cache-control': 'no-store',
      'content-length': stat.size,
      'x-desk-filename': encodeURIComponent(basename(target.path)),
      ...(identity && { 'x-desk-document-identity': identity }),
      'x-desk-reveal': target.reveal || (stat.mode & 0o111) !== 0 ? '1' : '0',
    });
    if (stat.size === 0) res.end();
    else await sendStream(() => file.createReadStream({ autoClose: true, end: stat.size - 1 }), res, 0); // The hub reads on only as its own client does, and ends the request itself.
  } finally { await file.close().catch(() => {}); }
}

/** Private, bounded temporary copies. No shell interpolation and no persistent project artifacts. */
export class TemporaryFiles {
  private entries: { dir: string; path: string; size: number; at: number; identity?:string }[] = [];
  private reserved = { bytes: 0, files: 0 };
  private stopped = false;
  private current = new Set<Promise<LinkTarget>>();
  private expiring: Promise<void> = Promise.resolve();
  private allocating: Promise<void> = Promise.resolve();
  private readonly baseDir: string;
  private readonly options: { managed?: boolean; maxBytes?: number; maxFiles?: number };
  private timer = setInterval(() => { if (!this.current.size) void this.expire().catch(() => {}); }, 60_000);
  constructor(baseDir = tmpdir(), options: { managed?: boolean; maxBytes?: number; maxFiles?: number } = {}) {
    this.baseDir = baseDir; this.options = options; this.timer.unref();
  }
  private async identity(path:string) {
    const info=await lstat(path,{bigint:true});
    if(!info.isFile())throw Error('임시 파일이 바뀌었습니다.');
    return info.dev+':'+info.ino+':'+info.ctimeNs;
  }
  // Crash recovery must be able to verify the same file identity as manual cleanup.
  // An unknown directory or a changed file must never be removed recursively.
  private marker(dir:string,identity:string) {
    return join(dir,'.desk-'+createHash('sha256').update(identity).digest('hex'));
  }
  private async removeManaged(dir:string,path:string,expected?:string) {
    try {
      if(!(await lstat(dir)).isDirectory())throw Error('임시 폴더가 바뀌었습니다.');
      const identity=await this.identity(path);
      if(expected && identity!==expected)throw Error('임시 파일이 바뀌었습니다.');
      const marker=this.marker(dir,identity);
      if(!expected && !(await lstat(marker)).isFile())return;
      await unlink(path);
      await unlink(marker).catch(()=>{});
    } catch(error) {
      if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
    }
    await rmdir(dir).catch(()=>{});
  }
  private get prefix() { return this.options.managed ? 'agent-desk-preview-' : 'agent-desk-file-'; }
  usage() { return new Map(this.entries.map(e => [e.path, e.size])); }
  canReceive(size: number) {
    return this.entries.length + this.reserved.files < (this.options.maxFiles ?? 100)
      && this.entries.reduce((sum, e) => sum + e.size, size + this.reserved.bytes) <= (this.options.maxBytes ?? CACHE_LIMIT);
  }
  private expire(all = false) {
    const run = this.expiring.then(async () => {
      for (const entry of [...this.entries]) {
        if (all || (!this.options.managed && Date.now() - entry.at >= TTL)) {
          if(entry.identity)await this.removeManaged(entry.dir,entry.path,entry.identity).catch(()=>{});
          else await rm(entry.dir, { recursive: true, force: true });
          this.entries = this.entries.filter(e => e !== entry);
        } else if (this.options.managed) {
          // The document owner decides expiry. Keep live copies distinct from crash leftovers.
          const now = new Date();
          try { await utimes(entry.dir, now, now); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            this.entries = this.entries.filter(e => e !== entry);
          }
        }
      }
      // Recover old copies after a crash without touching another hub's fresh files.
      let directory;
      try { directory = await opendir(this.baseDir); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for await (const item of directory) {
        if (!item.name.startsWith(this.prefix) || !/^[A-Za-z0-9]{6}$/.test(item.name.slice(this.prefix.length))) continue;
        const path = join(this.baseDir, item.name);
        if (this.entries.some(e => e.dir === path)) continue;
        try {
          const stat = await lstat(path);
          if (stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0
            && Date.now() - stat.mtimeMs >= TTL) {
            if(this.options.managed)await this.removeManaged(path,join(path,'document'));
            else await rm(path, { recursive: true, force: true });
          }
        } catch { /* Another process may have removed or changed the entry. */ }
      }
    });
    this.expiring = run.catch(() => {});
    return run;
  }
  async receive(response: Response, makeRoom?: (size: number) => Promise<void>): Promise<LinkTarget> {
    if (this.current.size && !this.options.managed) throw new HttpError(429, '다른 파일을 가져오는 중입니다. 잠시 뒤 다시 눌러 주세요');
    const pending = this.receiveNow(response, makeRoom);
    this.current.add(pending);
    try { return await pending; }
    finally { this.current.delete(pending); }
  }
  private async receiveNow(response: Response, makeRoom?: (size: number) => Promise<void>): Promise<LinkTarget> {
    if (this.stopped) throw new HttpError(503, '허브가 종료 중입니다');
    let dir: string | undefined;
    let reservedSize: number | undefined;
    try {
      await this.expire();
      let name: string;
      // Preview snapshots are private bytes. Only OS-opened copies need a display filename.
      try { name = this.options.managed ? 'document' : decodeURIComponent(response.headers.get('x-desk-filename') ?? ''); }
      catch { throw new HttpError(502, '러너가 잘못된 파일 이름을 보냈습니다'); }
      if (!name || name === '.' || name === '..' || /[/\\\x00-\x1f\x7f]/.test(name) || name.length > 240) throw new HttpError(502, '러너가 잘못된 파일 이름을 보냈습니다');
      const raw = response.headers.get('content-length'), size = Number(raw);
      if (raw === null || !Number.isSafeInteger(size) || size < 0 || size > SHARED_FILE_LIMIT) throw new HttpError(413, '파일은 50 MB까지 가져올 수 있습니다');
      if (!response.body) throw new HttpError(502, '파일 본문이 없습니다');
      // Serialize eviction and reservation together. The slow transfer happens outside this queue.
      const allocate = this.allocating.then(async () => {
        await makeRoom?.(size);
        if (!this.canReceive(size)) throw new HttpError(413, '임시 파일 보관 한도에 도달했습니다');
        this.reserved.files++; this.reserved.bytes += size; reservedSize = size;
      });
      this.allocating = allocate.catch(() => {});
      await allocate;
      dir = await mkdtemp(join(this.baseDir, this.prefix));
      const path = join(dir, name), file = await open(path, 'wx', 0o600);
      let received = 0;
      try {
        await pipeline(Readable.fromWeb(response.body as never), new Transform({ transform(chunk, _encoding, done) {
          received += chunk.length;
          done(received > size ? new HttpError(502, '파일 크기가 달라졌습니다') : null, chunk);
        } }), file.createWriteStream({ autoClose: true }));
      } finally { await file.close().catch(() => {}); }
      if (received !== size) throw new HttpError(502, '파일을 끝까지 받지 못했습니다');
      if (this.stopped) throw new HttpError(503, '허브가 종료 중입니다');
      const target = fileTarget(path);
      if (target.kind === 'file' && response.headers.get('x-desk-reveal') === '1') target.reveal = true;
      const identity=this.options.managed?await this.identity(path):undefined;
      if(identity)await writeFile(this.marker(dir,identity),'',{flag:'wx',mode:0o600});
      this.entries.push({ dir, path, size, identity, at: Date.now() }); dir = undefined;
      return target;
    } finally {
      try { if (dir) await rm(dir, { recursive: true, force: true }); }
      finally {
        if (reservedSize !== undefined) { this.reserved.files--; this.reserved.bytes -= reservedSize; }
      }
    }
  }
  async discard(path: string) {
    const run = this.expiring.then(async () => {
      const entry = this.entries.find(e => e.path === path);
      if (!entry) return;
      if(entry.identity)await this.removeManaged(entry.dir,entry.path,entry.identity);
      else await rm(entry.dir, { recursive: true, force: true });
      this.entries = this.entries.filter(e => e !== entry);
    });
    this.expiring = run.catch(() => {});
    await run;
  }
  async close() { this.stopped = true; clearInterval(this.timer); await Promise.allSettled(this.current); await this.expire(true); }
}
