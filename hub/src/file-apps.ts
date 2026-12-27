import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname } from 'node:path';
import type { FileApp, FileAppList, FileOpenOptions, SavedFileApp } from '../../shared/file-open.ts';
import { isCodeFile } from '../../shared/code-view.ts';
import { previewFormat } from '../../shared/file-preview.ts';
import { HttpError } from './errors.ts';
import type { openTarget } from './open.ts';
import type { FileLocation } from './open-location.ts';

/** `shell`: the app's Info.plist declares that it runs some document type. */
export type InstalledApp = FileApp & { path: string; shell: boolean };
export type AppQuery = { timeout?: number; file?: string; ids?: string[]; candidates?: boolean; all?: boolean };
export type AppQueryResult = {
  system: InstalledApp | null; byId: Record<string, InstalledApp | null>;
  candidates: InstalledApp[]; all: InstalledApp[]; directories: string[];
};

// Runs in osascript with a fixed text; the request is one JSON argument, never part of the script.
const SCRIPT = `function run(argv) {
  ObjC.import('AppKit');
  const input = JSON.parse(argv[0]), workspace = $.NSWorkspace.sharedWorkspace, files = $.NSFileManager.defaultManager;
  const app = path => {
    const bundle = $.NSBundle.bundleWithPath(path);
    if (bundle.isNil() || bundle.bundleIdentifier.isNil()) return null;
    const info = ObjC.deepUnwrap(bundle.infoDictionary) || {}, types = info.CFBundleDocumentTypes;
    return {id: bundle.bundleIdentifier.js, name: files.displayNameAtPath(path).js.replace(/\\.app$/, ''), path,
      shell: Array.isArray(types) && types.some(type => type && type.CFBundleTypeRole === 'Shell')};
  };
  const at = url => url.isNil() ? null : app(url.path.js);
  const result = {system: null, byId: {}, candidates: [], all: [], directories: []};
  const file = input.file && $.NSURL.fileURLWithPath(input.file);
  if (file) result.system = at(workspace.URLForApplicationToOpenURL(file));
  for (const id of input.ids || []) result.byId[id] = at(workspace.URLForApplicationWithBundleIdentifier(id));
  if (file && input.candidates) {
    const urls = workspace.URLsForApplicationsToOpenURL(file);
    for (let index = 0; index < urls.count; index++) result.candidates.push(at(urls.objectAtIndex(index)));
  }
  const scan = (directory, nested) => {
    result.directories.push(directory);
    for (const name of ObjC.deepUnwrap(files.contentsOfDirectoryAtPathError(directory, null)) || []) {
      if (name.startsWith('.')) continue;
      const path = directory + '/' + name, folder = Ref();
      if (name.endsWith('.app')) result.all.push(app(path));
      else if (nested && files.fileExistsAtPathIsDirectory(path, folder) && folder[0]) scan(path, false);
    }
  };
  if (input.all) for (const directory of input.all) scan(directory, true);
  return JSON.stringify(result);
}`;
const FOLDERS = ['/Applications', '/System/Applications', `${homedir()}/Applications`];

export function queryMacApps(query: AppQuery): Promise<AppQueryResult> {
  const input = JSON.stringify({ ...query, all: query.all ? FOLDERS : undefined });
  return new Promise((ok, fail) => execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SCRIPT, input],
    { timeout: query.timeout ?? 10_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      try { if (error) throw error; ok(JSON.parse(stdout)); }
      catch (cause) { console.error('앱 목록 조회 실패:', cause); fail(new HttpError(500, '이 Mac의 앱 목록을 확인하지 못했습니다')); }
    }));
}

/** Scripts the default app may open as before, but which must not be handed to an app that runs them. */
const SCRIPTS = new Set(['.fish', '.csh', '.tcsh', '.ksh', '.pl', '.py', '.pyw', '.pyc', '.rb', '.php', '.lua', '.js', '.mjs', '.cjs', '.exs', '.r', '.tcl', '.awk']);
const runnable = (location: FileLocation) => location.reveal || SCRIPTS.has(extname(location.path).toLowerCase());
/** Script sources that no other format list calls text. */
const EDITABLE = new Set(['.command', '.tool', '.applescript', '.fish', '.csh', '.tcsh', '.ksh', '.pl', '.tcl', '.awk']);
/** Apps known to run what they open without declaring a Shell role. */
const RUNNERS = new Set(['com.apple.terminal', 'com.googlecode.iterm2', 'com.mitchellh.ghostty', 'net.kovidgoyal.kitty',
  'com.github.wez.wezterm', 'org.alacritty', 'io.alacritty', 'dev.warp.warp-stable', 'co.zeit.hyper', 'org.tabby',
  'org.python.pythonlauncher', 'com.apple.javalauncher', 'com.apple.jarlauncher', 'com.apple.installer',
  'com.apple.automator.runner', 'com.apple.finder']);
const runs = (app: InstalledApp) => app.shell || RUNNERS.has(app.id.toLowerCase());
const APP_ID = /^[A-Za-z0-9._-]{1,255}$/;
const installed = (app: InstalledApp | null): app is InstalledApp => !!app && APP_ID.test(app.id) && !app.path.includes('/.')
  && ['/Applications/', '/System/', `${homedir()}/Applications/`].some(folder => app.path.startsWith(folder));
const view = ({ id, name }: FileApp): FileApp => ({ id, name });
/** Several copies can share an ID; macOS picks which one opens, so list each ID once. */
const unique = (apps: (InstalledApp | null)[]) => [...new Map(apps.filter(installed).reverse().map(app => [app.id, app])).values()].reverse();
const extensionOf = (path: string) => { const ext = extname(path).toLowerCase(); return ext.length > 1 && ext.length <= 64 ? ext : ''; };

type Saved = { editor: FileApp | null; extensions: Record<string, FileApp> };
const savedApp = (value: unknown): value is FileApp => !!value && typeof value === 'object'
  && APP_ID.test(String((value as FileApp).id)) && typeof (value as FileApp).name === 'string';

/** The apps this Mac's user opens files with: looked up, launched and remembered by the hub. */
export class FileApps {
  private readonly path: string;
  private readonly query: typeof queryMacApps;
  private readonly launch: typeof openTarget;
  private installedApps?: { key: string; apps: InstalledApp[] };
  constructor(path: string, launch: typeof openTarget, query: typeof queryMacApps = queryMacApps) {
    this.path = path; this.launch = launch; this.query = query;
  }

  private read(): Saved {
    let text: string;
    try { text = readFileSync(this.path, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { editor: null, extensions: {} }; throw error; }
    try {
      const value = JSON.parse(text) as Partial<Saved> | null;
      if (!value || typeof value !== 'object') throw new Error('not an object');
      return { editor: savedApp(value.editor) ? view(value.editor) : null,
        extensions: Object.fromEntries(Object.entries(value.extensions ?? {}).filter(([, app]) => savedApp(app)).map(([ext, app]) => [ext, view(app)])) };
    } catch {
      // Keep the unreadable file for the user; the next choice starts a new one.
      renameSync(this.path, this.path + '.corrupt');
      console.error(`파일 열기 앱 설정을 읽을 수 없어 ${this.path}.corrupt로 옮겼습니다`);
      return { editor: null, extensions: {} };
    }
  }
  /** Synchronous from read to rename, so windows saving at once only replace their own entry. */
  private update(change: (saved: Saved) => void) {
    const saved = this.read(), temporary = `${this.path}.${randomUUID()}.tmp`;
    change(saved);
    mkdirSync(dirname(this.path), { recursive: true });
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, ...saved }, null, 1) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(temporary, this.path);
    } finally { rmSync(temporary, { force: true }); }
  }
  editor(): FileApp | null { return this.read().editor; }
  setEditor(app: FileApp) { this.update(saved => { saved.editor = view(app); }); }
  link(ext: string, app: FileApp | null) {
    this.update(saved => { if (app) saved.extensions[ext] = view(app); else delete saved.extensions[ext]; });
  }
  linked(location: FileLocation): FileApp | undefined {
    const ext = extensionOf(location.path), { extensions } = this.read();
    return location.regular && ext && Object.hasOwn(extensions, ext) ? extensions[ext] : undefined;
  }

  /** Why an app cannot open this file, checked again on every launch. */
  private problem(app: InstalledApp | null | undefined, name: string, location?: FileLocation): string | undefined {
    if (!installed(app ?? null)) return `${name} 앱을 찾을 수 없습니다. 다른 앱을 선택해 주세요.`;
    if (location?.finderOnly) return '이 파일은 Finder에서만 볼 수 있습니다.';
    if (location && !location.regular) return '폴더는 앱을 선택해 열 수 없습니다.';
    if (location && runnable(location) && runs(app!)) return `실행될 수 있는 파일이라 ${name} 앱으로 열 수 없습니다. 편집기를 선택해 주세요.`;
  }
  async find(id: unknown, location?: FileLocation, name?: string): Promise<InstalledApp> {
    if (typeof id !== 'string' || !APP_ID.test(id)) throw new HttpError(400, '앱을 선택해 주세요');
    const app = (await this.query({ ids: [id] })).byId[id], problem = this.problem(app, app?.name ?? name ?? id, location);
    if (problem) throw new HttpError(409, problem);
    return app!;
  }

  async options(location: FileLocation): Promise<FileOpenOptions> {
    const saved = this.read(), link = this.linked(location), choosable = location.regular && !location.finderOnly;
    const editable = choosable && (isCodeFile(location.path) || !extname(location.path) || EDITABLE.has(extensionOf(location.path))
      || ['html', 'markdown', 'text', 'table'].includes(previewFormat(location.path)?.kind ?? ''));
    // Without the lookup the default app still opens; a linked app is checked again when it does.
    const found = choosable ? await this.query({ timeout: 2500, file: location.path, ids: [link?.id, saved.editor?.id].filter(id => id !== undefined) }).catch(() => undefined) : undefined;
    const describe = (app: FileApp): SavedFileApp => {
      const current = found?.byId[app.id], problem = found && this.problem(current, app.name, location);
      return { ...view(current ?? app), ...(problem && { problem }) };
    };
    return { path: location.path, ext: choosable ? extensionOf(location.path) : '', choosable, editable,
      primary: link ? { ...describe(link), linked: true }
        : location.reveal ? null : { id: found?.system?.id ?? '', name: location.regular ? found?.system?.name ?? 'macOS 기본 앱' : extname(location.path) ? 'macOS 기본 앱' : 'Finder', linked: false },
      editor: editable && saved.editor ? describe(saved.editor) : null };
  }

  /** The app list survives until an app folder changes; reading every bundle takes about a second. */
  private async allApps(): Promise<InstalledApp[]> {
    const keyOf = (directories: string[]) => JSON.stringify(directories.map(directory => {
      try { return [directory, statSync(directory).mtimeMs]; } catch { return [directory, 0]; }
    }));
    if (this.installedApps && keyOf(JSON.parse(this.installedApps.key).map(([directory]: [string]) => directory)) === this.installedApps.key) return this.installedApps.apps;
    const { all, directories } = await this.query({ all: true });
    const apps = unique(all).sort((a, b) => a.name.localeCompare(b.name, 'ko'));
    this.installedApps = { key: keyOf(directories), apps };
    return apps;
  }
  async list(location?: FileLocation): Promise<FileAppList> {
    if (location && (!location.regular || location.finderOnly)) throw new HttpError(409, '이 파일은 앱을 선택해 열 수 없습니다.');
    const [all, found] = await Promise.all([this.allApps(), location && this.query({ file: location.path, candidates: true })]);
    const usable = (apps: InstalledApp[]) => apps.filter(app => !location || !runnable(location) || !runs(app)).map(view);
    return { system: location && !location.reveal && found?.system ? view(found.system) : null,
      recommended: usable(unique(found?.candidates ?? [])), apps: usable(all),
      linked: (location && this.linked(location)) ?? null, editor: this.read().editor };
  }

  /** `primary` is what the first menu item and a middle click use. */
  async open(location: FileLocation, choice: unknown, remember?: unknown): Promise<{ saved: boolean }> {
    if (remember !== undefined && remember !== 'extension' && remember !== 'editor') throw new HttpError(400, '저장할 연결 방식을 확인해 주세요');
    const ext = extensionOf(location.path), saved = this.read();
    if (remember === 'extension' && !ext) throw new HttpError(400, '확장자가 없는 파일은 앱을 기억할 수 없습니다');
    if (remember === 'editor' && ['system', 'primary', 'finder', 'editor'].includes(String(choice))) throw new HttpError(400, '편집기로 쓸 앱을 선택해 주세요');
    const target = { kind: 'file' as const, path: location.path, reveal: location.reveal };
    const link = choice === 'primary' ? this.linked(location) : undefined;
    if (choice === 'finder') { await this.launch({ ...target, reveal: true }); return { saved: true }; }
    let app: InstalledApp | undefined;
    if (choice === 'system' || (choice === 'primary' && !link)) await this.launch(target);
    else {
      if (choice === 'editor' && !saved.editor) throw new HttpError(409, '편집기를 먼저 선택해 주세요');
      const known = choice === 'editor' ? saved.editor! : link;
      app = await this.find(known?.id ?? choice, location, known?.name);
      await this.launch({ ...target, reveal: false }, app.path);
    }
    if (!remember) return { saved: true };
    try {
      if (remember === 'editor') this.setEditor(app!); else this.link(ext, app ?? null);
      return { saved: true };
    } catch (error) { console.error('파일 열기 앱 저장 실패:', error); return { saved: false }; }
  }
}
