import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { request, type Server } from 'node:http';
import { once } from 'node:events';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Access } from '../../hub/src/access.ts';
import { Store } from '../../hub/src/db.ts';
import { Hub } from '../../hub/src/hub.ts';
import { createHttpServer } from '../../hub/src/http.ts';
import { SharedWorkspace } from '../../hub/src/shared-workspace.ts';
import { SkillStore } from '../../hub/src/skills.ts';
import { WorkspaceLinks } from '../../hub/src/workspace-links.ts';
import type { LinkTarget } from '../../hub/src/open.ts';
import { HttpError } from '../../hub/src/errors.ts';
import type { AppQuery, AppQueryResult, InstalledApp } from '../../hub/src/file-apps.ts';

const mac = process.platform === 'darwin';
const app = (id: string, name: string, path = `/Applications/${name}.app`, shell = false): InstalledApp => ({id, name, path, shell});
const zed = app('dev.zed.Zed', 'Zed'), reader = app('test.reader', 'Reader'), terminal = app('test.shell', 'Shelly', undefined, true);
const kitty = app('net.kovidgoyal.kitty', 'kitty');
const installedApps = new Map([zed, reader, terminal, kitty].map(item => [item.id, item]));
/** Stands in for NSWorkspace; nothing in these tests launches or looks up a real app. */
const fakeApps = (query: AppQuery): AppQueryResult => ({
  system: query.file ? reader : null,
  byId: Object.fromEntries((query.ids ?? []).map(id => [id, installedApps.get(id) ?? null])),
  candidates: query.candidates ? [app('test.reader', 'Reader', '/Applications/.Reader-backup.app'), reader, app('test.reader', 'Old Reader'), zed, terminal, app('test.build', 'Build', '/tmp/Build.app'), null as never] : [],
  all: query.all ? [...installedApps.values()] : [], directories: query.all ? ['/Applications'] : [],
});

const listen = (server: Server) => new Promise<string>((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as {port: number}).port}`));
});
const stop = (server: Server) => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });

/** A single hub, or a gateway whose tasks live in a separate local authority process. */
async function fixture(t: TestContext, split: boolean) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'desk-file-open-')));
  const project = join(dir, 'project'), outside = join(dir, 'outside'), worktree = join(dir, 'wt'), other = join(dir, 'other-wt');
  mkdirSync(project); mkdirSync(outside);
  const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args], {encoding: 'utf8', stdio: 'pipe'});
  git('init'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com');
  for (const name of ['code.ts', 'package.json', 'note.md']) writeFileSync(join(project, name), name);
  git('add', '.'); git('commit', '-m', 'first');
  git('worktree', 'add', worktree, '-b', 'wt'); git('worktree', 'add', other, '-b', 'other');
  const make = (name: string) => {
    const store = new Store(join(dir, name, 'desk.db'));
    const hub = new Hub(store, {skills: new SkillStore(join(dir, name, 'skills')),
      runner: () => ({connected: true, id: 'fixture', engines: new Set(['claude']), has: () => true, handle: () => {}})});
    return {store, hub};
  };
  const owner = make('owner'), gateway = split ? make('gateway') : owner;
  const taskId = owner.hub.compose(`@open:${project} #claude fixture`).id;
  const links = new WorkspaceLinks(gateway.store);
  const opened: {target: LinkTarget; app?: string}[] = [];
  const queries: AppQuery[] = [], state = {failOpen: false};
  let authority: Server | undefined, localAuthorityId: string | undefined;
  if (split) {
    const workspace = new SharedWorkspace(owner.hub, undefined, {localAuthority: true});
    const peer = workspace.grant('gateway');
    authority = workspace.server();
    localAuthorityId = await links.configureLocal(await listen(authority), peer.token);
  }
  const access = new Access(join(dir, 'access-token'), 4317);
  const uploads = join(dir, 'data', 'uploads');
  mkdirSync(uploads, {recursive: true});
  const server = createHttpServer(gateway.hub, access, uploads, {workspaces: links, localAuthorityId,
    queryApps: async query => { queries.push(query); return fakeApps(query); },
    openTarget: async (target: LinkTarget, app?: string) => {
      if (state.failOpen) throw new HttpError(500, '열지 못했습니다');
      opened.push({target, ...(app && {app})});
    }});
  const url = await listen(server);
  t.after(async () => {
    await stop(server); await links.close(); if (authority) await stop(authority);
    for (const side of new Set([owner, gateway])) { side.hub.dispose(); side.store.database.close(); }
    rmSync(dir, {recursive: true, force: true});
  });
  const request = async (path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(url + '/api' + path, {method, headers: {'content-type': 'application/json'},
      ...(body === undefined ? {} : {body: JSON.stringify(body)})});
    return {status: response.status, body: await response.json() as any};
  };
  return {dir, project, outside, worktree, other, authority, taskId, opened, request, url, access, git, owner, uploads, queries, state, links,
    settings: join(dir, 'data', 'file-open-apps.json'),
    options: (href: string, literal = false) => request('/file-open-options?' + new URLSearchParams({href, task_id: taskId, ...(literal && {literal: '1'})})),
    openWith: (href: string, path: string, app: string, extra: object = {}) => request('/file-open-with', 'POST', {href, task_id: taskId, expected_path: path, app, ...extra}),
    register: (path: string | null) => owner.store.setSetting('code_context:' + taskId, JSON.stringify({revision: 'r', worktree: path})),
    open: (href: string) => request('/open', 'POST', {href, task_id: taskId})};
}

for (const split of [false, true]) {
  const mode = split ? 'split authority' : 'single hub';
  test(`${mode}: a middle click opens the same worktree file that the preview shows`, async t => {
    const f = await fixture(t, split);
    f.register(f.worktree);
    writeFileSync(join(f.worktree, 'only-wt.ts'), 'new');
    for (const name of ['code.ts', 'only-wt.ts', 'package.json']) {
      const result = await f.open(name);
      assert.equal(result.status, 200, `${name}: ${JSON.stringify(result.body)}`);
      assert.deepEqual(f.opened.at(-1)!.target, {kind: 'file', path: join(f.worktree, name), reveal: false});
    }
    assert.equal((await f.open('../project/code.ts')).status, 200, 'a parent path starts at the same folder');
    // Documents preview from the session folder, so their opener keeps that folder too.
    await f.open('note.md');
    assert.equal((f.opened.at(-1)!.target as {path: string}).path, join(f.project, 'note.md'));
  });
}

for (const split of [false, true]) {
  const mode = split ? 'split authority' : 'single hub';
  test(`${mode}: opening keeps every file and format it had, inside the project or not`, async t => {
    const f = await fixture(t, split);
    // Previews allow the temporary folder, which would otherwise contain this whole fixture.
    const temporary = join(f.dir, 'temporary'), old = process.env.TMPDIR;
    mkdirSync(temporary); process.env.TMPDIR = temporary;
    t.after(() => { if (old === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = old; });
    for (const name of ['guide.md', 'tool.ts', 'sheet.xlsx', 'LICENSE']) {
      const path = join(f.outside, name);
      writeFileSync(path, 'x');
      const result = await f.open(path);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.deepEqual(f.opened.at(-1), {target: {kind: 'file', path, reveal: false}});
      const preview = await f.request('/file-path?' + new URLSearchParams({task_id: f.taskId, href: path}));
      assert.notEqual(preview.status, 200, 'preview and download limits stay as they were');
    }
    assert.equal((await f.open(f.outside)).status, 200, 'a folder opens in Finder');
    assert.equal((await f.open('akb://doc/1')).status, 200);
    assert.deepEqual(f.opened.at(-1)!.target, {kind: 'url', url: 'akb://doc/1'});
    assert.equal((await f.open('missing.ts')).status, 404);
  });

  test(`${mode}: the menu opens exactly the file it showed`, {skip: !mac}, async t => {
    const f = await fixture(t, split);
    f.register(f.worktree);
    writeFileSync(join(f.worktree, 'only-wt.ts'), 'new');
    const shown = await f.options('only-wt.ts:12');
    assert.equal(shown.status, 200, JSON.stringify(shown.body));
    assert.equal(shown.body.path, join(f.worktree, 'only-wt.ts'));
    assert.equal((await f.openWith('only-wt.ts:12', shown.body.path, 'finder')).status, 200);
    assert.deepEqual(f.opened.at(-1), {target: {kind: 'file', path: shown.body.path, reveal: true}});

    // Names that URL decoding or the line suffix rule would turn into a neighbour.
    for (const [name, neighbour] of [['a%20b.md', 'a b.md'], ['note:12', 'note'], ['한글 #1 50%.md', '한글']]) {
      writeFileSync(join(f.project, name), 'wanted'); writeFileSync(join(f.project, neighbour), 'neighbour');
      const href = encodeURIComponent(name), path = join(f.project, name);
      if (name !== 'note:12') {
        const options = await f.options(href);
        assert.equal(options.body.path, path, JSON.stringify(options.body));
        assert.equal((await f.openWith(href, path, 'primary')).status, 200);
        assert.equal((f.opened.at(-1)!.target as {path: string}).path, path);
      }
      assert.equal((await f.options(path, true)).body.path, path, 'the code view sends real names');
      assert.equal((await f.openWith(path, path, zed.id, {literal: true})).status, 200);
      assert.deepEqual(f.opened.at(-1), {target: {kind: 'file', path, reveal: false}, app: zed.path});
    }
    const elsewhere = join(f.other, 'code.ts');
    assert.equal((await f.options(elsewhere, true)).body.path, elsewhere, 'a worktree picked in the code view');
    assert.equal((await f.options('code.ts', true)).status, 400);

    const before = f.opened.length, path = (await f.options('code.ts')).body.path;
    f.register(f.other);
    assert.equal((await f.openWith('code.ts', path, zed.id, {remember: 'extension'})).status, 409);
    assert.equal(f.opened.length, before);
    assert.equal(existsSync(f.settings), false);
  });

  test(`${mode}: a link through a symlink cannot hide a runnable file`, {skip: !mac}, async t => {
    const f = await fixture(t, split);
    writeFileSync(join(f.project, 'run.command'), '#!/bin/sh'); symlinkSync(join(f.project, 'run.command'), join(f.project, 'plain.txt'));
    assert.equal((await f.open('plain.txt')).status, 200);
    assert.deepEqual(f.opened.at(-1)!.target, {kind: 'file', path: join(f.project, 'run.command'), reveal: true});
    symlinkSync(join(f.project, 'code.ts'), join(f.project, 'moving.ts'));
    const path = (await f.options('moving.ts')).body.path;
    unlinkSync(join(f.project, 'moving.ts')); symlinkSync(join(f.project, 'note.md'), join(f.project, 'moving.ts'));
    assert.equal((await f.openWith('moving.ts', path, 'primary')).status, 409);
  });
}

test('an app is remembered per extension only after it opened, and a middle click follows it', {skip: !mac}, async t => {
  const f = await fixture(t, false), path = join(f.project, 'code.ts');
  let options = (await f.options('code.ts')).body;
  assert.deepEqual(options, {path, ext: '.ts', choosable: true, editable: true, primary: {id: reader.id, name: 'Reader', linked: false}, editor: null});

  assert.deepEqual((await f.openWith('code.ts', path, zed.id)).body, {ok: true, saved: true});
  assert.equal(existsSync(f.settings), false, 'a single use is not remembered');
  f.state.failOpen = true;
  assert.equal((await f.openWith('code.ts', path, zed.id, {remember: 'extension'})).status, 500);
  assert.equal(existsSync(f.settings), false, 'a failed launch is not remembered');
  f.state.failOpen = false;
  assert.equal((await f.openWith('code.ts', path, zed.id, {remember: 'extension'})).status, 200);

  writeFileSync(join(f.project, 'UPPER.TS'), 'x');
  await f.open('UPPER.TS');
  assert.equal(f.opened.at(-1)!.app, zed.path, 'case does not matter');
  await f.open('note.md');
  assert.equal(f.opened.at(-1)!.app, undefined, 'other extensions keep the default');
  options = (await f.options('code.ts')).body;
  assert.deepEqual(options.primary, {id: zed.id, name: 'Zed', linked: true});

  // Choosing the default for good is the same as removing the link.
  assert.equal((await f.openWith('code.ts', path, 'system', {remember: 'extension'})).status, 200);
  assert.equal((await f.options('code.ts')).body.primary.linked, false);

  // Two windows saving at once keep both entries.
  await Promise.all([f.openWith('code.ts', path, zed.id, {remember: 'extension'}),
    f.openWith('note.md', join(f.project, 'note.md'), reader.id, {remember: 'extension'}),
    f.openWith('package.json', join(f.project, 'package.json'), zed.id, {remember: 'editor'})]);
  const saved = JSON.parse(readFileSync(f.settings, 'utf8'));
  assert.deepEqual(saved, {version: 1, editor: {id: zed.id, name: 'Zed'}, extensions: {'.ts': {id: zed.id, name: 'Zed'}, '.md': {id: reader.id, name: 'Reader'}}});
  assert.equal((await f.openWith('note.md', join(f.project, 'note.md'), 'editor')).status, 200);
  assert.equal(f.opened.at(-1)!.app, zed.path);

  // A removed app is reported, never replaced by another one.
  installedApps.delete(zed.id);
  try {
    const count = f.opened.length, denied = await f.open('code.ts');
    assert.equal(denied.status, 409); assert.match(denied.body.error, /Zed 앱을 찾을 수 없습니다/);
    assert.equal(f.opened.length, count);
    assert.match((await f.options('code.ts')).body.primary.problem, /찾을 수 없습니다/);
  } finally { installedApps.set(zed.id, zed); }
  assert.equal((await f.request('/file-open-apps', 'PATCH', {ext: '.ts', app: null})).status, 200);
  assert.equal((await f.options('code.ts')).body.primary.linked, false);
  assert.equal((await f.options('note.md')).body.primary.linked, true);
});

test('files without an extension, unknown apps and unreadable settings', {skip: !mac}, async t => {
  const f = await fixture(t, false);
  for (const name of ['LICENSE', '.env']) {
    const path = join(f.project, name); writeFileSync(path, 'x');
    const options = (await f.options(name)).body;
    assert.equal(options.ext, ''); assert.equal(options.editable, true);
    assert.equal((await f.openWith(name, path, zed.id, {remember: 'extension'})).status, 400);
    assert.equal((await f.openWith(name, path, zed.id)).status, 200);
  }
  const path = join(f.project, 'code.ts'), count = f.opened.length;
  for (const [id, status] of [['no.such.app', 409], ['/Applications/Zed.app', 400], ['-a Zed', 400], ['test.build', 409]] as const)
    assert.equal((await f.openWith('code.ts', path, id)).status, status, id);
  assert.equal((await f.request('/file-open-with', 'POST', {task_id: f.taskId, href: 'code.ts', app: zed.id})).status, 400);
  assert.equal(f.opened.length, count);
  writeFileSync(f.settings, '{broken');
  assert.equal((await f.open('code.ts')).status, 200);
  assert.equal(readFileSync(f.settings + '.corrupt', 'utf8'), '{broken');
  assert.equal((await f.request('/file-open-apps', 'PATCH', {editor: zed.id})).status, 200);
  assert.equal((await f.options('code.ts')).body.editor.id, zed.id);
  // The app opened, so report only that it was not remembered.
  rmSync(f.settings); mkdirSync(f.settings);
  assert.equal((await f.open('code.ts')).status, 500, 'an unreadable setting is not silently ignored');
});

test('a launch that cannot be remembered says so', {skip: !mac}, async t => {
  const f = await fixture(t, false), path = join(f.project, 'code.ts'), data = join(f.dir, 'data');
  chmodSync(data, 0o500);
  try { assert.deepEqual((await f.openWith('code.ts', path, zed.id, {remember: 'extension'})).body, {ok: true, saved: false}); }
  finally { chmodSync(data, 0o700); }
  assert.equal(f.opened.at(-1)!.app, zed.path);
});

test('runnable files open only in apps that do not run them', {skip: !mac}, async t => {
  const f = await fixture(t, false);
  writeFileSync(join(f.project, 'run.sh'), '#!/bin/sh'); writeFileSync(join(f.project, 'exec.ts'), 'x'); chmodSync(join(f.project, 'exec.ts'), 0o755);
  for (const name of ['run.sh', 'exec.ts']) {
    const path = join(f.project, name), count = f.opened.length;
    assert.equal((await f.options(name)).body.primary, null, 'without a link there is no app to name');
    for (const id of [terminal.id, kitty.id]) assert.equal((await f.openWith(name, path, id, {remember: 'extension'})).status, 409, id);
    assert.equal(f.opened.length, count);
    const list = (await f.request('/file-open-apps?' + new URLSearchParams({task_id: f.taskId, href: name}))).body;
    assert.equal(list.system, null);
    for (const apps of [list.recommended, list.apps]) assert.ok(!apps.some((item: {id: string}) => [terminal.id, kitty.id].includes(item.id)));
    await f.open(name);
    assert.deepEqual(f.opened.at(-1), {target: {kind: 'file', path, reveal: true}});
  }
  // Scripts that keep their default app still cannot be handed to one that runs them.
  writeFileSync(join(f.project, 'task.fish'), 'x');
  assert.equal((await f.options('task.fish')).body.primary.name, 'Reader');
  assert.equal((await f.openWith('task.fish', join(f.project, 'task.fish'), kitty.id)).status, 409);
  writeFileSync(join(f.project, 'job.command'), 'x');
  assert.equal((await f.options('job.command')).body.editable, true);
  // A link made for ordinary files is checked again for a runnable one.
  assert.equal((await f.openWith('code.ts', join(f.project, 'code.ts'), terminal.id, {remember: 'extension'})).status, 200);
  assert.equal((await f.open('exec.ts')).status, 409);
  assert.match((await f.options('exec.ts')).body.primary.problem, /실행될 수 있는 파일/);
  assert.equal((await f.openWith('run.sh', join(f.project, 'run.sh'), zed.id, {remember: 'extension'})).status, 200);
  await f.open('run.sh');
  assert.deepEqual(f.opened.at(-1), {target: {kind: 'file', path: join(f.project, 'run.sh'), reveal: false}, app: zed.path});
  writeFileSync(join(f.project, 'setup.dmg'), 'x');
  assert.equal((await f.options('setup.dmg')).body.choosable, false);
  assert.equal((await f.openWith('setup.dmg', join(f.project, 'setup.dmg'), zed.id)).status, 409);
});

test('the app list hides backups and copies, and is read again only when an app folder changes', {skip: !mac}, async t => {
  const f = await fixture(t, false), list = () => f.request('/file-open-apps?' + new URLSearchParams({task_id: f.taskId, href: 'code.ts'}));
  const first = (await list()).body;
  assert.deepEqual(first.recommended, [reader, zed, terminal].map(({id, name}) => ({id, name})));
  assert.deepEqual(first.system, {id: reader.id, name: 'Reader'});
  await list();
  assert.equal(f.queries.filter(query => query.all).length, 1);
});

test('only this Mac may choose apps, and only for its own files', {skip: !mac}, async t => {
  const f = await fixture(t, false);
  const denied = await fetch(f.url + '/api/file-open-options?' + new URLSearchParams({task_id: f.taskId, href: 'code.ts'}), {headers: {origin: 'https://other.example'}});
  assert.equal(denied.status, 403);
  f.owner.store.createProject({id: 'remote-project', name: 'remote', root_path: `ws20:${f.project}`, created_at: new Date().toISOString()});
  const remote = f.owner.store.createTask({...f.owner.store.getTask(f.taskId)!, id: 'remote-task', project_id: 'remote-project'});
  assert.equal((await f.request('/file-open-options?' + new URLSearchParams({task_id: remote.id, href: 'code.ts'}))).status, 409);
  assert.equal((await f.request('/open', 'POST', {task_id: remote.id, href: 'code.ts'})).status, 409);
  f.access.isLocal = () => false; f.access.hostAllowed = () => true;
  const cookie = f.access.addDevice('phone', 'test')[0].split(';')[0];
  for (const [path, method] of [['options?href=code.ts&task_id=' + f.taskId, 'GET'], ['apps', 'GET'], ['apps', 'PATCH'], ['with', 'POST']] as const)
    assert.equal((await fetch(f.url + '/api/file-open-' + path, {method, headers: {cookie, 'content-type': 'application/json'}, ...(method !== 'GET' && {body: '{}'})})).status, 403);
  assert.equal(f.opened.length, 0);
});

test('a parent path is read from the registered worktree, not taken for an absolute one', async t => {
  const f = await fixture(t, false);
  mkdirSync(join(f.project, 'hub')); writeFileSync(join(f.project, 'hub', 'x.ts'), 'x');
  f.git('add', '.'); f.git('commit', '-m', 'hub');
  // The task works in a subfolder; `../code.ts` leaves it, and the registered checkout has its own copy above.
  const project = f.owner.store.listProjects()[0];
  f.owner.store.database.prepare('UPDATE project SET root_path=? WHERE id=?').run(join(f.project, 'hub'), project.id);
  const session = f.owner.store.latestSession(f.taskId)!;
  f.owner.store.database.prepare('UPDATE session SET cwd=? WHERE id=?').run(join(f.project, 'hub'), session.id);
  f.register(f.worktree);
  const result = await f.open('../code.ts');
  assert.equal(result.status, 404, 'the checkout has no such file, and another branch must not stand in');
  assert.equal(f.opened.length, 0);
});

test('a registered worktree that disappeared is reported, not replaced by the task folder', async t => {
  const f = await fixture(t, false);
  f.register(f.worktree); f.git('worktree', 'remove', '--force', f.worktree);
  for (const name of ['code.ts', 'package.json']) {
    assert.equal((await f.open(name)).status, 410);
    if (mac) assert.equal((await f.options(name)).status, 410);
  }
  assert.equal(f.opened.length, 0);
});

test('an older local authority leaves the previous menu in place', {skip: !mac}, async t => {
  const f = await fixture(t, true), read = f.links.read.bind(f.links);
  f.links.read = async (id, path, ...rest) => {
    if (!path.startsWith('/open-target')) return read(id, path, ...rest);
    // Knows neither worktrees nor literal names, and does not mark its answer.
    const href = new URLSearchParams(path.split('?')[1]).get('href')!;
    return href === '/' || href === 'code.ts' ? {status: 200, body: {kind: 'file', path: href === '/' ? '/' : join(f.project, href), reveal: false}} : {status: 404, body: {error: '파일이 없습니다'}};
  };
  assert.equal((await f.options('code.ts')).status, 409);
  assert.equal((await f.options(join(f.project, 'a%20b.ts'), true)).status, 409, 'not a missing file');
  assert.equal((await f.open('code.ts')).status, 200);
});

test('a shared file without a preview still opens as a copy from the menu', {skip: !mac}, async t => {
  const f = await fixture(t, false), project = join(f.dir, 'shared'); mkdirSync(project);
  const store = new Store(join(f.dir, 'peer', 'desk.db'));
  const hub = new Hub(store, {skills: new SkillStore(join(f.dir, 'peer', 'skills')), runner: () => ({connected: true, id: 'peer', engines: new Set(['claude']), has: () => true, handle: () => {}})});
  const workspace = new SharedWorkspace(hub), runner = workspace.server(), task = hub.compose(`@peer:${project} #claude fixture`).id;
  const source = await f.links.attach({name: 'peer', url: await listen(runner), token: workspace.grant('desk').token});
  t.after(async () => { await stop(runner); hub.dispose(); store.database.close(); });
  const base = `/workspaces/${source.id}`;
  for (const [name, neighbour] of [['sheet.xlsx', ''], ['LICENSE', ''], ['a%20b.md', 'a b.md']]) {
    writeFileSync(join(project, name), 'wanted'); if (neighbour) writeFileSync(join(project, neighbour), 'neighbour');
    const href = encodeURIComponent(name), shown = await f.request(`${base}/file-path?` + new URLSearchParams({task_id: task, href}));
    assert.deepEqual(shown, {status: 200, body: {...(neighbour && {path: join(project, name)}), canOpenCopy: true}});
    assert.equal((await f.request(`${base}/open`, 'POST', {task_id: task, href})).status, 200);
    const copy = (f.opened.at(-1)!.target as {path: string}).path;
    assert.notEqual(copy, join(project, name)); assert.equal(readFileSync(copy, 'utf8'), 'wanted');
  }
  // The format is judged before the file is looked up, so a missing one is reported when it is opened.
  const before = f.opened.length;
  assert.equal((await f.request(`${base}/open`, 'POST', {task_id: task, href: 'missing.xlsx'})).status, 404);
  assert.equal(f.opened.length, before);
});

for (const split of [false, true]) test(`cancelling a file download ends only that request (${split ? 'local authority' : 'single hub'})`, async t => {
  const f = await fixture(t, split);
  // Larger than the socket buffers, so the hub is still sending when the browser leaves.
  writeFileSync(join(f.project, 'big.pdf'), Buffer.alloc(30_000_000, 1));
  const errors = t.mock.method(console, 'error', () => {});
  const url = f.url + '/api/file-download?' + new URLSearchParams({task_id: f.taskId, href: 'big.pdf'});
  for (let n = 0; n < 5; n++) {
    const client = request(url, {agent: false});
    client.on('error', () => {}); client.end();
    const [response] = await once(client, 'response');
    assert.equal(response.statusCode, 200);
    response.on('error', () => {}); await once(response, 'data'); client.destroy();
  }
  // A second reply on the broken response used to reject unhandled, which ends the hub process.
  await new Promise(resolve => setTimeout(resolve, 200));
  const whole = await fetch(url);
  assert.equal((await whole.arrayBuffer()).byteLength, 30_000_000);
  assert.deepEqual(errors.mock.calls.map(call => String(call.arguments[0])), [], 'leaving is not an error');
});

test('a download whose source fails midway is cut short and logged, and the hub goes on', async t => {
  const f = await fixture(t, true);
  writeFileSync(join(f.project, 'big.pdf'), Buffer.alloc(30_000_000, 1));
  const errors = t.mock.method(console, 'error', () => {});
  const url = f.url + '/api/file-download?' + new URLSearchParams({task_id: f.taskId, href: 'big.pdf'});
  const response = await fetch(url), reader = response.body!.getReader();
  assert.equal(response.status, 200); await reader.read();
  f.authority!.closeAllConnections();
  await assert.rejects(async () => { while (!(await reader.read()).done); }, 'the browser learns that the file is incomplete');
  for (let n = 0; n < 100 && !errors.mock.callCount(); n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(errors.mock.callCount(), 1);
  assert.equal((await fetch(url)).status, 200);
});

test('a request with an unreadable address is refused', async t => {
  const f = await fixture(t, false), socket = connect(Number(new URL(f.url).port), '127.0.0.1');
  socket.write('GET // HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
  let reply = ''; socket.on('data', chunk => { reply += chunk; }); await once(socket, 'close');
  assert.match(reply, /^HTTP\/1\.1 400 /);
  assert.equal((await fetch(f.url + '/api/state')).status, 200);
});

test('removing a device ends the download it is receiving', async t => {
  const f = await fixture(t, false);
  writeFileSync(join(f.project, 'big.pdf'), Buffer.alloc(30_000_000, 1));
  f.access.isLocal = () => false; f.access.hostAllowed = () => true;
  const cookie = f.access.addDevice('phone', 'test')[0].split(';')[0];
  const response = await fetch(f.url + '/api/file-download?' + new URLSearchParams({task_id: f.taskId, href: 'big.pdf'}), {headers: {cookie}});
  const reader = response.body!.getReader();
  assert.equal(response.status, 200); await reader.read();
  f.access.removeDevice(f.access.view().devices[0].id);
  await assert.rejects(async () => { while (!(await reader.read()).done); });
  assert.deepEqual(f.access.view().devices, []);
});
