import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hub } from '../../hub/src/hub.ts';
import { Store } from '../../hub/src/db.ts';
import { SkillStore } from '../../hub/src/skills.ts';
import { SharedWorkspace } from '../../hub/src/shared-workspace.ts';
import { WorkspaceLinks } from '../../hub/src/workspace-links.ts';
import { Access } from '../../hub/src/access.ts';
import { createHttpServer } from '../../hub/src/http.ts';
import type { LinkTarget } from '../../hub/src/open.ts';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { DocumentPermissionError, workspaceFile } from '../../hub/src/shared-files.ts';
import { DocumentPreviews } from '../../hub/src/document-previews.ts';

// Put every fixture in the system temp directory, then narrow the tested temporary-file allowance.
test('outside document approval matches one canonical file and never grants its neighbors or redirected target', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'desk-document-permission-')));
  const project = join(dir, 'project'), temporary = join(dir, 'temporary'), outside = join(dir, 'outside');
  const oldTemp = process.env.TMPDIR;
  t.after(async () => { if (oldTemp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTemp; await rm(dir, {recursive: true, force: true}); });
  await Promise.all([mkdir(project), mkdir(temporary), mkdir(outside)]);
  process.env.TMPDIR = temporary;
  const hub = {store:{getTask:()=>undefined},cwdOf: (task: string) => task === 'task' ? project : undefined} as unknown as Hub;
  const first = join(outside, 'first.html'), second = join(outside, 'second.md'), secret = join(outside, 'secret.bin');
  await Promise.all([writeFile(first, '<h1>first</h1>'), writeFile(second, '# second'), writeFile(secret, 'fixture only')]);
  const alias = join(project, 'link.html'); await symlink(first, alias);
  const permission = (path: string) => (error: unknown) => error instanceof DocumentPermissionError && error.status === 403 && error.code === 'document_permission_required' && error.path === path;
  await assert.rejects(workspaceFile(hub, 'task', alias), permission(first));
  const ready = await workspaceFile(hub, 'task', alias, undefined, first);
  try { assert.equal(await ready.file.readFile('utf8'), '<h1>first</h1>'); } finally { await ready.file.close(); }
  await assert.rejects(workspaceFile(hub, 'missing-task', alias, undefined, first), {status: 404});
  await assert.rejects(workspaceFile(hub, 'task', second, undefined, first), permission(second));
  await assert.rejects(workspaceFile(hub, 'task', first, undefined, outside), permission(first));
  await assert.rejects(workspaceFile(hub, 'task', first, alias, first), /부속 파일/);
  await assert.rejects(workspaceFile(hub, 'task', secret, undefined, secret), error => !(error instanceof DocumentPermissionError) && (error as {status: number}).status === 403);
  await unlink(alias); await symlink(second, alias);
  await assert.rejects(workspaceFile(hub, 'task', alias, undefined, first), permission(second));
  const changed = await workspaceFile(hub, 'task', alias, undefined, second);
  try { assert.equal(await changed.file.readFile('utf8'), '# second'); } finally { await changed.file.close(); }
  await unlink(alias); await symlink(secret, alias);
  await assert.rejects(workspaceFile(hub, 'task', alias), error => !(error instanceof DocumentPermissionError) && (error as {status: number}).status === 403);
});

test('approved preview cache stays separate, revalidates each prepare and blocks all relative assets', async () => {
  let canonical = '/outside/report.html';
  const calls: {source: string; task: string; approved: string | undefined}[] = [];
  const cache = new DocumentPreviews(async (source, task, _href, _base, receive, approved) => {
    calls.push({source, task, approved});
    if (approved !== canonical) throw new DocumentPermissionError(canonical);
    return receive(new Response('ok', {headers: {'content-length': '2', 'x-desk-filename': 'report.html'}}));
  });
  const open = (source = 'runner-a', task = 'task-a', approved?: string) => cache.prepare(source, task, '/project/link.html', false, () => true, approved);
  try {
    await assert.rejects(open(), DocumentPermissionError);
    const approved = await open('runner-a', 'task-a', canonical);
    await assert.rejects(open(), DocumentPermissionError);
    await assert.rejects(open('runner-b'), DocumentPermissionError);
    await assert.rejects(open('runner-a', 'task-b'), DocumentPermissionError);
    const before = calls.length;
    await assert.rejects(cache.serve(approved.url.split('/')[2], 'style.css', {once() {}} as unknown as ServerResponse, 'http://localhost'), /부속 파일/);
    await assert.rejects(cache.serve(approved.url.split('/')[2], 'neighbor.html', {once() {}} as unknown as ServerResponse, 'http://localhost'), /부속 파일/);
    assert.equal(calls.length, before, 'assets must be rejected before any source read');
    canonical = '/outside/changed.html';
    await assert.rejects(open('runner-a', 'task-a', '/outside/report.html'), error => error instanceof DocumentPermissionError && error.path === canonical);
    const replacement = await open('runner-a', 'task-a', canonical); assert.equal(replacement.kind, 'html');
    await assert.rejects(open('runner-a', 'task-a', '../relative.html'), {status: 400});
  } finally { await cache.close(); }
});

const listen = (server: Server) => new Promise<string>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as {port: number}).port}`)); });
const stop = (server: Server) => new Promise<void>(resolve => {server.closeAllConnections(); server.close(() => resolve());});

test('local and remote HTTP previews require explicit canonical approval and keep ordinary downloads restricted', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'desk-document-http-')));
  const project = join(dir, 'project'), temporary = join(dir, 'temporary'), outside = join(dir, 'outside');
  await Promise.all([mkdir(project), mkdir(temporary), mkdir(outside)]);
  const oldTemp = process.env.TMPDIR; process.env.TMPDIR = temporary;
  t.after(async () => {if (oldTemp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTemp; await rm(dir, {recursive: true, force: true});});
  const make = (name: string) => {
    const store = new Store(join(dir, name, 'desk.db'));
    const hub = new Hub(store, {skills: new SkillStore(join(dir, name, 'skills')), runner: () => ({connected: true, id: 'fixture', engines: new Set(['claude']), has: () => true, handle: () => {}})});
    return {store, hub, task: hub.compose(`@document:${project} #claude fixture`)};
  };
  const local = make('local'), remote = make('remote');
  const authority = new SharedWorkspace(remote.hub), peer = authority.grant('preview'), runner = authority.server();
  const links = new WorkspaceLinks(local.store);
  const access = new Access(join(dir, 'access-token'), 4317), opened: LinkTarget[] = [];
  const gateway = createHttpServer(local.hub, access, join(dir, 'uploads'), {workspaces: links, openTarget: async target => { opened.push(target); }});
  try {
    const runnerUrl = await listen(runner), url = await listen(gateway);
    const source = await links.attach({name: 'fixture', url: runnerUrl, token: peer.token});
    const headers = {authorization: `Bearer ${peer.token}`, 'x-workspace-id': authority.id};
    const identity = await fetch(runnerUrl + '/v1/identity', {headers}).then(r => r.json()) as any;
    assert.equal(identity.capabilities.file_permission, 1);
    assert.equal(identity.capabilities.file_path, 1);
    const pathRequest = '/v1/file-path?' + new URLSearchParams({task_id:remote.task.id,href:'report.html'});
    assert.equal((await fetch(runnerUrl + pathRequest)).status,401);
    assert.equal((await fetch(runnerUrl + pathRequest,{headers:{...headers,'x-workspace-id':'wrong'}})).status,409);
    const git=(...args:string[])=>execFileSync('git',['-C',project,...args],{encoding:'utf8'}).trim();
    git('init');git('config','user.name','Test');git('config','user.email','test@example.com');
    await writeFile(join(project,'page.html'),'<link rel="stylesheet" href="style.css"><h1>old</h1>');
    await writeFile(join(project,'style.css'),'h1{color:red}');git('add','.');git('commit','-m','old');
    await writeFile(join(project,'page.html'),'<link rel="stylesheet" href="style.css"><h1>selected</h1>');
    await writeFile(join(project,'style.css'),'h1{color:blue}');git('commit','-am','selected');
    const commit=git('rev-parse','HEAD');
    await writeFile(join(project,'page.html'),'<h1>working</h1>');await writeFile(join(project,'style.css'),'h1{color:green}');
    const api=async(route:string,input:object)=>{
      const response=await fetch(url+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
      const body=await response.json() as any;assert.equal(response.status,200,JSON.stringify(body));return body;
    };
    for(const [owner,task] of [['',local.task.id],[source.id,remote.task.id]]){
      const view=await api('/api/code-view',{source:owner,task_id:task,commit});
      git('commit','--allow-empty','-m','unrelated later commit');
      const rendered=await api('/api/code-render',{source:owner,task_id:task,path:'page.html',commit,expectedCommit:commit,expectedHead:view.head});
      const preview=await api('/api/preview',{source:owner,task_id:task,href:rendered.href});
      const html=await fetch(url+preview.url).then(r=>r.text());assert.match(html,/>selected</);assert.doesNotMatch(html,/>working</);
      assert.equal(await fetch(url+preview.url.replace(/[^/]*$/,'style.css')).then(r=>r.text()),'h1{color:blue}');
    }
    const first = join(outside, 'first.html'), second = join(outside, 'second.html'), alias = join(project, 'report.html');
    await Promise.all([writeFile(first, '<h1>first fixture</h1>'), writeFile(second, '<h1>second fixture</h1>'), writeFile(join(outside, 'style.css'), 'h1{}')]);
    const post = async (input: Record<string, unknown>) => {
      const response = await fetch(url + '/api/preview', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(input)});
      return {status: response.status, body: await response.json() as any};
    };
    for (const [owner, task] of [['', local.task.id], [source.id, remote.task.id]]) {
      await unlink(alias).catch(() => {}); await symlink(first, alias);
      const input = {source: owner, task_id: task, href: alias};
      const denied = await post(input); assert.equal(denied.status, 403); assert.equal(denied.body.code, 'document_permission_required'); assert.equal(denied.body.path, first);
      for (const approved_path of ['relative.html', '/bad\0path.html', '/' + 'a'.repeat(4096), null]) assert.equal((await post({...input, approved_path})).status, 400);
      const allowed = await post({...input, approved_path: first}); assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
      const metadata = async (href: string, previewId?: string, taskId = task) => {
        const response = await fetch(url + (owner ? `/api/workspaces/${owner}` : '/api') + '/file-path?' + new URLSearchParams({task_id:taskId,href,...(previewId ? {preview_id:previewId} : {})}));
        return {status:response.status,body:await response.json() as any};
      };
      const reveal = (href: string, previewId?: string, requestHeaders: Record<string, string> = {}) => fetch(
        url + (owner ? `/api/workspaces/${owner}` : '/api') + '/file-reveal',
        {method: 'POST', headers: {'content-type': 'application/json', ...requestHeaders}, body: JSON.stringify({ task_id: task, href, preview_id: previewId })},
      );
      const grant = allowed.body.url.split('/')[2];
      assert.equal((await metadata(alias)).status,403,'outside metadata needs the existing document grant');
      const localFinder = !owner && process.platform === 'darwin';
      assert.deepEqual(await metadata(alias,grant),{status:200,body:{path:first,...(localFinder ? {canReveal:true} : process.platform === 'darwin' && {canOpenCopy:true})}},'return the source, with Finder capability only for local Mac files');
      assert.equal((await reveal(alias)).status,403,'Finder respects document approval');
      assert.equal((await reveal(alias,grant,{origin:'https://other.example'})).status,403);
      assert.equal((await reveal(alias,grant)).status,localFinder ? 200 : 403);
      if (localFinder) assert.deepEqual(opened,[{kind:'file',path:first,reveal:true}]);
      assert.equal((await metadata(second,grant)).status,403,'one grant cannot authorize a sibling document');
      assert.notEqual((await metadata(alias,grant,'wrong-task')).status,200);
      assert.match(await fetch(url + allowed.body.url).then(r => r.text()), /<body><h1>first fixture<\/h1><\/body>/);
      assert.equal((await fetch(url + allowed.body.url.replace(/[^/]*$/, 'style.css'))).status, 403);
      assert.equal((await post(input)).status, 403, 'an approved cache must not satisfy an unapproved request');
      await unlink(alias); await symlink(second, alias);
      assert.equal((await metadata(alias,grant)).status,403,'a redirected source cannot reuse the old grant');
      assert.equal((await reveal(alias,grant)).status,403,'a redirected source cannot be revealed');
      const changed = await post({...input, approved_path: first}); assert.equal(changed.status, 403); assert.equal(changed.body.path, second);
      const replacement = await post({...input, approved_path: second}); assert.equal(replacement.status, 200);
      assert.match(await fetch(url + replacement.body.url).then(r => r.text()), /<body><h1>second fixture<\/h1><\/body>/);
      for(const extension of ['txt','log','json','jsonl','yaml','yml','toml']) {
        const path=join(outside,`source.${extension}`),text=`원문 ${extension}\n{invalid source}\n`;
        await writeFile(path,text);
        const textInput={source:owner,task_id:task,href:path};
        assert.equal((await post(textInput)).status,403,`${owner||'local'} ${extension} requires the same outside-file approval`);
        const textPreview=await post({...textInput,approved_path:path});
        assert.equal(textPreview.status,200);assert.equal(textPreview.body.kind,'text');assert.equal(textPreview.body.page.text,text);
        assert.equal(textPreview.body.page.firstLine,1);assert.equal(textPreview.body.page.totalLines,2);
        const continued=await fetch(url+'/api/preview/text',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:textPreview.body.url.split('/')[2],before:0})});
        assert.equal(continued.status,200);
      }

    }
    for(const name of ['report.pdf','image.png','photo.jpg','photo.jpeg','scan.webp']) {
      const path=join(outside,name),bytes=Buffer.from([0,255,1,128,10]);await writeFile(path,bytes);
      for(const [owner,task] of [['',local.task.id],[source.id,remote.task.id]]) {
        const input={source:owner,task_id:task,href:path};
        const denied=await post(input);assert.equal(denied.status,403);assert.equal(denied.body.path,path);
        const ready=await post({...input,approved_path:path});assert.equal(ready.status,200,JSON.stringify(ready.body));
        assert.equal(ready.body.kind,name.endsWith('.pdf')?'pdf':'image');assert.equal(ready.body.scriptVersion,undefined);
        const received=await (await fetch(url+ready.body.url)).arrayBuffer();
        assert.deepEqual(Buffer.from(new Uint8Array(received)),bytes);
        assert.equal((await fetch(url+ready.body.url.replace(/[^/]*$/,'neighbor.png'))).status,403);
      }
    }
    access.isLocal = () => false;
    access.hostAllowed = () => true;
    const cookie = access.addDevice('phone','test')[0].split(';')[0];
    const fromPhone = await fetch(url + '/api/file-reveal', {method:'POST',headers:{'content-type':'application/json',cookie},body:JSON.stringify({task_id:local.task.id,href:alias})});
    assert.equal(fromPhone.status,403);
    assert.equal(opened.length,process.platform === 'darwin' ? 1 : 0);
    await assert.rejects(links.fetchFile(source.id, remote.task.id, alias), {status: 403});
    const invalid = await fetch(runnerUrl + '/v1/file?' + new URLSearchParams({task_id: remote.task.id, href: alias, approved_path: 'relative.html'}), {headers});
    assert.equal(invalid.status, 400);
    const asset = await fetch(runnerUrl + '/v1/file?' + new URLSearchParams({task_id: remote.task.id, href: alias, base: alias, approved_path: second}), {headers});
    assert.equal(asset.status, 403);
  } finally {
    await stop(gateway); await links.close(); await stop(runner);
    local.hub.dispose(); local.store.database.close(); remote.hub.dispose(); remote.store.database.close();
  }
});

test('remote permission responses stay bounded and old runners cannot receive approval overrides', async () => {
  const store = new Store(':memory:'), links = new WorkspaceLinks(store);
  let capability = false, mode = 'typed', fileCalls = 0;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/identity') return res.end(JSON.stringify({version: 1, workspace_id: 'fixture', capabilities: {file_preview: 1, ...(capability ? {file_permission: 1} : {})}}));
    fileCalls++; res.statusCode = 403;
    res.end(mode === 'oversized' ? JSON.stringify({code: 'document_permission_required', path: '/outside/report.html', padding: 'x'.repeat(20 * 1024)})
      : mode === 'relative' ? JSON.stringify({code: 'document_permission_required', path: '../secret.html'})
      : mode === 'malformed' ? '{invalid-json'
      : mode === 'generic' ? JSON.stringify({error: 'private-runner-details'})
      : JSON.stringify({code: 'document_permission_required', path: '/outside/report.html', error: 'private-runner-details'}));
  });
  try {
    const url = await listen(server), source = await links.attach({name: 'fake', url, token: 'a'.repeat(32)});
    await assert.rejects(links.previewFile(source.id, 'task', 'report.html', undefined, async () => '', '/outside/report.html'), /러너를 업데이트/);
    assert.equal(fileCalls, 0);
    capability = true;
    await assert.rejects(links.previewFile(source.id, 'task', 'report.html', undefined, async () => ''), error => error instanceof DocumentPermissionError && error.path === '/outside/report.html' && !error.message.includes('private-runner-details'));
    for (mode of ['oversized', 'relative', 'malformed', 'generic']) {
      await assert.rejects(links.previewFile(source.id, 'task', 'report.html', undefined, async () => ''), error => !(error instanceof DocumentPermissionError) && (error as {status: number}).status === 403 && !(error as Error).message.includes('private-runner-details'));
    }
  } finally {await links.close(); await stop(server); store.database.close();}
});
