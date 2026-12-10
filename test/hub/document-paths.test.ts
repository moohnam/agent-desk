import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, realpath, rm, writeFile, symlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { Hub } from '../../hub/src/hub.ts';
import { Store } from '../../hub/src/db.ts';
import { filePath } from '../../hub/src/open.ts';
import { workspaceDocumentPath, workspaceFile, DocumentPermissionError } from '../../hub/src/shared-files.ts';
import { WorkspaceLinks } from '../../hub/src/workspace-links.ts';

const listen = (server: Server) => new Promise<string>(resolve => server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + (server.address() as {port:number}).port)));
const stop = (server: Server) => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });

test('source path normalization removes line references, resolves bases, and rejects other file hosts and URL schemes', () => {
  assert.equal(filePath('../report.md:12:3', '/work/docs'), '/work/report.md');
  assert.equal(filePath('file:///work/%ED%95%9C%20%EA%B8%80.md#L3-L5', undefined), '/work/한 글.md');
  assert.equal(filePath('file:///work/literal%2520.md', undefined), '/work/literal%20.md', 'decode exactly once');
  assert.equal(filePath('~/report.md#L2', '/ignored'), join(homedir(), 'report.md'));
  assert.throws(() => filePath('relative.md', undefined), /기준 폴더/);
  for (const href of ['https://example.com/report.md', 'ssh:host:/report.md', 'file://other-host/work/report.md'])
    assert.throws(() => filePath(href, '/work'), {status:400});
});

test('metadata resolves the source real path within existing document permissions without a size or content read', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'desk-document-path-'))), oldTemp = process.env.TMPDIR;
  const project = join(dir, 'project'), temporary = join(dir, 'temp'), outside = join(dir, 'outside');
  await Promise.all([mkdir(project), mkdir(temporary), mkdir(outside)]); process.env.TMPDIR = temporary;
  t.after(async () => { if (oldTemp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTemp; await rm(dir,{recursive:true,force:true}); });
  const source = join(project, '원본 문서.md'), external = join(outside, 'external.html');
  await Promise.all([writeFile(source, '# original'), writeFile(external, '<h1>outside</h1>'), mkdir(join(project,'directory.md'))]);
  await symlink(source, join(project, 'alias.md'));
  const hub = {store:{getTask:(id:string)=>id==='idle-task'?{project_id:'project'}:undefined,
    getProject:()=>({root_path:'user@runner:'+project})},cwdOf:(task:string)=>task === 'remote-task' ? 'user@runner:' + project : undefined,
    taskCwdOf:()=>undefined} as unknown as Hub;
  assert.equal(await workspaceDocumentPath(hub,'remote-task','alias.md:12'), source);
  await assert.rejects(workspaceDocumentPath(hub,'idle-task','alias.md:50'),{status:409});
  assert.equal(await workspaceDocumentPath(hub,'idle-task','alias.md:50',undefined,true),source);
  await assert.rejects(workspaceFile(hub,'idle-task',source,join(project,'directory.md'),undefined,true),{status:403});
  await assert.rejects(workspaceDocumentPath(hub,'idle-task',external,undefined,true),DocumentPermissionError);
  assert.equal(await workspaceDocumentPath(hub,'idle-task',external,external,true),external);
  assert.equal(await workspaceDocumentPath(hub,'remote-task',new URL('file://' + source).href), source);
  await assert.rejects(workspaceDocumentPath(hub,'missing-task','alias.md'), {status:404});
  await assert.rejects(workspaceDocumentPath(hub,'remote-task',external), DocumentPermissionError);
  assert.equal(await workspaceDocumentPath(hub,'remote-task',external,external), external);
  await assert.rejects(workspaceDocumentPath(hub,'remote-task',source,external), DocumentPermissionError);
  await assert.rejects(workspaceDocumentPath(hub,'remote-task','directory.md'), /일반 파일/);
  for (const href of ['missing.zip','image.bmp','https://example.com/report.md'])
    await assert.rejects(workspaceDocumentPath(hub,'remote-task',href), {status:400});
});

test('old runners never receive path requests and metadata reads do not enter the operation outbox', async () => {
  let supported = false, pathRequests = 0;
  const server = createServer((req,res) => {
    res.setHeader('content-type','application/json');
    if (req.url === '/v1/identity') return res.end(JSON.stringify({version:1,workspace_id:'workspace',capabilities:supported ? {file_path:1} : {}}));
    if (req.url?.startsWith('/v1/file-path?')) { pathRequests++; return res.end(JSON.stringify({path:'/remote/original.md'})); }
    res.statusCode = 404; res.end('{}');
  });
  const store = new Store(':memory:'), links = new WorkspaceLinks(store);
  try {
    const link = await links.attach({name:'remote',url:await listen(server),token:'x'.repeat(43)});
    await assert.rejects(links.documentPath(link.id,'task','relative.md'), /러너를 업데이트/);
    assert.equal(pathRequests,0); supported = true;
    assert.equal(await links.documentPath(link.id,'task','relative.md'), '/remote/original.md');
    assert.equal(pathRequests,1);
    assert.equal((store.database.prepare('SELECT count(*) n FROM workspace_delivery').get() as {n:number}).n,0);
  } finally { await links.close(); await stop(server); store.database.close(); }
});


test('idle non-Git tasks resolve and download code within the project while rejecting other files and escaping symlinks',async t=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'desk-code-path-'))),project=join(root,'project'),external=join(root,'external.ts');
 await mkdir(project);await writeFile(join(project,'source.ts'),'export const value = 1;\n');await writeFile(external,'outside');
 await symlink(external,join(project,'escape.ts'));await writeFile(join(project,'image.png'),'image');await mkdir(join(project,'.git'));await writeFile(join(project,'.git','secret.ts'),'secret');
 t.after(()=>rm(root,{recursive:true,force:true}));
 const hub={cwdOf:()=>undefined,taskCwdOf:()=>undefined,store:{getTask:()=>({project_id:'project'}),getProject:()=>({root_path:project}),setting:()=>null}} as unknown as Hub;
 assert.equal(await workspaceDocumentPath(hub,'idle','source.ts#L1'),join(project,'source.ts'));
 const read=await workspaceFile(hub,'idle','source.ts');try{assert.equal(await read.file.readFile('utf8'),'export const value = 1;\n');}finally{await read.file.close();}
 assert.equal(await workspaceDocumentPath(hub,'idle','image.png'),join(project,'image.png'));
 for(const href of ['image.bmp','escape.ts','.git/secret.ts',external])await assert.rejects(workspaceDocumentPath(hub,'idle',href));
 for(const href of ['escape.ts','.git/secret.ts',external])await assert.rejects(workspaceFile(hub,'idle',href),{status:403});
 const remote={...hub,store:{...hub.store,getProject:()=>({root_path:'user@runner:'+project})}} as unknown as Hub;
 await assert.rejects(workspaceDocumentPath(remote,'idle','source.ts'),{status:409});
 assert.equal(await workspaceDocumentPath(remote,'idle','source.ts',undefined,true),join(project,'source.ts'));
 const shared=await workspaceFile(remote,'idle','source.ts',undefined,undefined,true);try{assert.match(await shared.file.readFile('utf8'),/value = 1/);}finally{await shared.file.close();}
});


test('code metadata and file reads resolve relative links in the task registered worktree',async t=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'desk-code-worktree-path-'))),other=join(root,'worktree');
 t.after(()=>rm(root,{recursive:true,force:true}));
 const git=(...args:string[])=>execFileSync('git',['-C',root,...args],{stdio:'pipe'});
 git('init');await writeFile(join(root,'source.ts'),'session\n');git('add','.');git('-c','user.name=Test','-c','user.email=test@example.com','commit','-m','base');git('worktree','add','-b','other',other);
 await writeFile(join(other,'source.ts'),'registered\n');
 const hub={cwdOf:()=>root,store:{setting:()=>JSON.stringify({revision:'test',worktree:other})}} as unknown as Hub;
 assert.equal(await workspaceDocumentPath(hub,'task','source.ts:1'),join(other,'source.ts'));
 const file=await workspaceFile(hub,'task','source.ts');try{assert.equal(await file.file.readFile('utf8'),'registered\n');}finally{await file.file.close();}
 await assert.rejects(workspaceDocumentPath(hub,'task',join(root,'source.ts')),{status:403});
});

test('local and shared tasks preview documents and their assets in a registered sibling checkout', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'desk-preview-checkouts-')));
  const root = join(dir, 'project'), checkout = join(dir, 'checkout'), temp = join(dir, 'temp');
  const oldTemp = process.env.TMPDIR;
  t.after(async () => {
    if (oldTemp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTemp;
    await rm(dir, {recursive:true, force:true});
  });
  await Promise.all([mkdir(root), mkdir(temp)]);
  process.env.TMPDIR = temp;
  const git = (...args: string[]) => execFileSync('git', ['-C',root,...args], {stdio:'pipe'});
  git('init');
  git('-c','user.name=Test','-c','user.email=test@example.com','commit','--allow-empty','-m','base');
  git('worktree','add','--detach',checkout);
  const docs = join(checkout,'docs'), report = join(docs,'report.html'), asset = join(docs,'style.css');
  const outside = join(dir,'outside.html'), siblingAsset = join(checkout,'other.css');
  await mkdir(docs);
  await Promise.all([writeFile(report,'<link rel="stylesheet" href="style.css">'), writeFile(asset,'body {}'),
    writeFile(outside,'outside'), writeFile(siblingAsset,'secret')]);
  await symlink(outside, join(docs,'escape.html'));
  const nested = join(docs,'feature'), nestedAsset = join(nested,'theme.css');
  git('worktree','add','--detach',nested);
  await writeFile(nestedAsset,'body { color: blue }');
  for (const shared of [false,true]) {
    const hub = {cwdOf:()=>undefined, taskCwdOf:()=>undefined, store:{
      getTask:()=>({project_id:'project'}), getProject:()=>({root_path:shared ? 'user@runner:'+root : root}),
    }} as unknown as Hub;
    assert.equal(await workspaceDocumentPath(hub,'task',report,undefined,shared),report);
    for (const [href, base] of [[report,undefined],[asset,report]] as const) {
      const read = await workspaceFile(hub,'task',href,base,undefined,shared);
      try { assert.ok((await read.file.readFile()).length); } finally { await read.file.close(); }
    }
    await assert.rejects(workspaceFile(hub,'task',siblingAsset,report,undefined,shared),{status:403});
    await assert.rejects(workspaceFile(hub,'task',join(docs,'escape.html'),undefined,undefined,shared),DocumentPermissionError);
    await assert.rejects(workspaceFile(hub,'task',asset,outside,undefined,shared),{status:403});
    await assert.rejects(workspaceFile(hub,'task',nestedAsset,report,undefined,shared),{status:403});
  }
  const nestedSession = {cwdOf:()=>nested} as unknown as Hub;
  assert.equal(await workspaceDocumentPath(nestedSession,'task',report),report);
  const parentAsset = await workspaceFile(nestedSession,'task',asset,report);
  try { assert.equal(await parentAsset.file.readFile('utf8'),'body {}'); } finally { await parentAsset.file.close(); }
  await assert.rejects(workspaceFile(nestedSession,'task',nestedAsset,report),{status:403});
  await mkdir(join(checkout,'session'));
  await assert.rejects(workspaceDocumentPath({cwdOf:()=>join(checkout,'session')} as unknown as Hub,'task',report),DocumentPermissionError);
  const subdir = join(root,'task-dir'), neighbor = join(root,'neighbor.md');
  await mkdir(subdir);
  await writeFile(neighbor,'outside the task subdirectory');
  await assert.rejects(workspaceDocumentPath({cwdOf:()=>subdir} as unknown as Hub,'task',neighbor),DocumentPermissionError);
  // The directory can survive while its checkout is unregistered or replaced.
  git('worktree','remove','--force',nested);
  git('worktree','remove','--force',checkout);
  await mkdir(docs,{recursive:true});
  await writeFile(report,'different folder');
  const local = {cwdOf:()=>root} as unknown as Hub;
  await assert.rejects(workspaceDocumentPath(local,'task',report),DocumentPermissionError);
});
