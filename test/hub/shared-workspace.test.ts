import { DocumentPreviews } from '../../hub/src/document-previews.ts';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, truncateSync, symlinkSync, existsSync, statSync, utimesSync, realpathSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { SharedRuntime } from '../../hub/src/runner/shared-runtime.ts';
import { Store } from '../../hub/src/db.ts';
import { Hub } from '../../hub/src/hub.ts';
import { SkillStore } from '../../hub/src/skills.ts';
import { Access } from '../../hub/src/access.ts';
import { createHttpServer } from '../../hub/src/http.ts';
import { WorkspaceLinks } from '../../hub/src/workspace-links.ts';
import { SharedWorkspace } from '../../hub/src/shared-workspace.ts';
import { ENGINES } from '../../shared/compose.ts';
import type { StartOptions } from '../../hub/src/runner/engine.ts';
import type { HttpError } from '../../hub/src/errors.ts';
import { TemporaryFiles } from '../../hub/src/shared-files.ts';
import type { LinkTarget } from '../../hub/src/open.ts';
import { freePort } from './free-port.ts';

const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
// Without a port it picks one that nothing else takes while a test has it closed.
const listen=async(server:Server,port?:number)=>{port??=await freePort();return new Promise<string>(r=>server.listen(port,'127.0.0.1',()=>r(`http://127.0.0.1:${(server.address() as {port:number}).port}`)));};
const stop=(server:Server)=>new Promise<void>(r=>{server.closeAllConnections();server.close(()=>r());});
const wait=async(check:()=>boolean|Promise<boolean>)=>{const end=Date.now()+9000;while(!await check()){if(Date.now()>end)throw Error('wait timeout');await delay(30);}};

test('shared usage ignores superseded account replies after sign-out and newer readings', async () => {
  const responses:ServerResponse[]=[];
  const server=createServer((_req,res)=>responses.push(res));
  const origin=await listen(server),store=new Store(':memory:'),links=new WorkspaceLinks(store);
  store.database.prepare('INSERT INTO workspace_link(id,name,url,workspace_id,token) VALUES(?,?,?,?,?)').run('usage-race','usage',origin,'remote','test');
  const profileId='11111111-1111-1111-1111-111111111111';
  const query={runner:'runner',engine:'claude' as const,refresh:false,profileId};
  const value=(usedPercent:number)=>({engine:'claude',plan:null,fetchedAt:new Date().toISOString(),windows:[{label:'5시간',usedPercent,resetsAt:null}]});
  const reply=(index:number,body:unknown)=>responses[index].writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));
  try {
    const older=links.runnerUsage('usage-race',query);await wait(()=>responses.length===1);
    const newer=links.runnerUsage('usage-race',query);await wait(()=>responses.length===2);
    reply(1,{status:'error',profileId,auth:'signed-out'});
    assert.equal((await newer).auth,'signed-out');
    reply(0,{status:'ready',profileId,value:value(40)});
    assert.equal((await older).value,undefined,'late success cannot return the signed-out account meter');
    const offline=links.runnerUsage('usage-race',query);await wait(()=>responses.length===3);responses[2].destroy();
    assert.equal((await offline).value,undefined,'late success cannot restore the offline cache');

    const oldLogout=links.runnerUsage('usage-race',query);await wait(()=>responses.length===4);
    const fresh=links.runnerUsage('usage-race',query);await wait(()=>responses.length===5);
    const otherProfile='22222222-2222-2222-2222-222222222222';
    const other=links.runnerUsage('usage-race',{...query,profileId:otherProfile});await wait(()=>responses.length===6);
    reply(4,{status:'ready',profileId,value:value(70)});
    assert.equal((await fresh).value?.windows[0].usedPercent,70);
    reply(3,{status:'error',profileId,auth:'signed-out'});
    assert.equal((await oldLogout).value?.windows[0].usedPercent,70,'old logout cannot erase a newer reading');
    reply(5,{status:'ready',profileId:otherProfile,value:value(20)});
    assert.equal((await other).value?.windows[0].usedPercent,20,'another profile has an independent request order');
    const cached=links.runnerUsage('usage-race',query);await wait(()=>responses.length===7);responses[6].destroy();
    assert.equal((await cached).value?.windows[0].usedPercent,70);
  } finally { await links.close();store.database.close();await stop(server); }
});

test('the settings usage endpoint routes shared readings and keeps the last result while unreachable', async () => {
  const f = fixture();
  const authority = f.runtime.workspace.server();
  const origin = await listen(authority);
  const peer = f.runtime.workspace.grant('meter-test');
  const store = new Store(':memory:');
  const hub = new Hub(store, { skills: new SkillStore(join(f.dir, 'usage-skills')),
    runner: () => ({ connected: false, id: null, engines: new Set(), has: () => false, handle: () => { throw Error('unexpected local probe'); } }) });
  const links = new WorkspaceLinks(store);
  const server = createHttpServer(hub, new Access(join(f.dir, 'usage-token'), 4317), join(f.dir, 'usage-uploads'), { workspaces: links });
  try {
    const link = await links.attach({ name: '연결한 러너', url: origin, token: peer.token });
    const gateway = await listen(server);
    const endpoint = gateway + '/api/runner-usage';
    const read = (url: string) => fetch(url).then(res => res.json()) as Promise<any>;
    assert.deepEqual(await read(endpoint), [{ id: 'local', label: '이 Mac' }, { id: 'default', label: '연결한 러너', source: link.id }]);
    assert.equal((await fetch(origin + '/v1/read?path=/runner-usage')).status, 401);
    assert.equal((await fetch(gateway + '/api/workspaces/' + link.id + '/runner-usage?runner=default&engine=codex')).status, 404);
    const remoteId = f.runtime.hub.remotes.list()[0].id;
    const input = { version: 1 as const, journalId: f.runtime.journal.id, commandAck: 0,
      events: [], more: false, sessions: [], engines: ['codex'], usageReports: [] };
    const url = endpoint + '?' + new URLSearchParams({ runner: 'default', source: link.id, engine: 'codex' });
    assert.equal((await fetch(url, { headers: { origin: 'https://unrelated.example' } })).status, 403);
    const targets = await read(endpoint + '?' + new URLSearchParams({source:link.id}));
    assert.ok(targets.some((target: any) => target.runnerId === remoteId && target.source === link.id));
    const usage = read(url);
    let requestId: string | undefined;
    await wait(() => {
      requestId = f.runtime.hub.atomic(() => f.runtime.hub.remotes.exchange(remoteId, input)).usageRequests?.[0]?.requestId;
      return !!requestId;
    });
    const value = { engine: 'codex' as const, plan: 'test', fetchedAt: new Date().toISOString(),
      windows: [{ label: '주간', usedPercent: 17, resetsAt: null }] };
    f.runtime.hub.atomic(() => f.runtime.hub.remotes.exchange(remoteId, { ...input, usageReports: [{ requestId: requestId!, value }] }));
    assert.deepEqual(await usage, { status: 'ready', value });
    assert.deepEqual(await read(endpoint + '?' + new URLSearchParams({runner:remoteId,source:link.id,engine:'codex'})), {status:'ready',value});
    assert.equal((await read(endpoint + '?' + new URLSearchParams({runner:'not-a-runner',source:link.id,engine:'codex'}))).value,undefined);
    assert.deepEqual(await read(endpoint + '?runner=local&engine=codex'), { status: 'offline' });
    const profileId='11111111-1111-1111-1111-111111111111';
    const profileUrl=endpoint+'?'+new URLSearchParams({runner:remoteId,source:link.id,engine:'claude',profile:profileId});
    const profileInput={...input,engines:['codex','claude']};
    f.runtime.hub.atomic(()=>f.runtime.hub.remotes.exchange(remoteId,profileInput));
    const profileReading=read(profileUrl);
    let profileRequest:import('../../shared/runner-usage.ts').UsageRequest|undefined;
    await wait(()=>{profileRequest=f.runtime.hub.atomic(()=>f.runtime.hub.remotes.exchange(remoteId,profileInput)).usageRequests?.find(r=>r.profileId===profileId);return !!profileRequest;});
    const profileValue={...value,engine:'claude' as const};
    f.runtime.hub.atomic(()=>f.runtime.hub.remotes.exchange(remoteId,{...profileInput,usageReports:[{requestId:profileRequest!.requestId,profileId,value:profileValue}]}));
    assert.deepEqual(await profileReading,{status:'ready',profileId,value:profileValue});
    await stop(authority);
    assert.deepEqual(await read(profileUrl),{status:'offline',profileId,value:profileValue});
    assert.equal((await read(profileUrl.replace(profileId,'22222222-2222-2222-2222-222222222222'))).value,undefined);
    assert.deepEqual(await read(url), { status: 'offline', value });
    assert.equal((await fetch(endpoint + '?runner=default&engine=other&source=' + link.id)).status, 400);
    const delayed = Promise.withResolvers<ServerResponse>();
    let reads = 0;
    authority.removeAllListeners('request');
    authority.on('request', (_req, res) => {
      if (++reads === 1) delayed.resolve(res);
      else if (reads === 2) {
        res.writeHead(401, { 'content-type': 'text/html' });
        res.end('<p>Unauthorized</p>');
      } else res.destroy();
    });
    await listen(authority, Number(new URL(origin).port));
    const old = read(url);
    const delayedResponse = await delayed.promise;
    assert.equal((await read(url)).status, 'error');
    delayedResponse.writeHead(200, { 'content-type': 'application/json' });
    delayedResponse.end(JSON.stringify({ status: 'ready', value }));
    assert.deepEqual(await old, { status: 'offline' });
    assert.deepEqual(await read(url), { status: 'offline' });
  } finally {
    if (authority.listening) await stop(authority);
    if (server.listening) await stop(server);
    await links.close(); hub.dispose(); store.database.close(); f.close();
  }
});

test('shared file links stream from the task runner to a private local copy and preserve reveal rules',async()=>{
 const f=fixture(),runner=f.runtime.workspace.server();let gateway:Server|undefined;
 const runnerUrl=await listen(runner),peer=f.runtime.workspace.grant('file-test');
 const store=new Store(join(f.dir,'gateway.db'));
 const hub=new Hub(store,{skills:new SkillStore(join(f.dir,'skills')),runner:()=>({connected:true,id:'gateway',engines:new Set(),has:()=>false,handle:()=>{throw Error('unexpected gateway execution');}})});
 const opened:LinkTarget[]=[];let failOpen=false;
 const link=new WorkspaceLinks(store);
 const headers={authorization:`Bearer ${peer.token}`,'x-workspace-id':f.runtime.workspace.id};
 try {
  const workspace=await link.attach({name:'runner',url:runnerUrl,token:peer.token});
  const task=f.runtime.workspace.execute(peer.id,{id:randomUUID(),method:'POST',path:'/compose',body:{text:`@file:shared@worker:${f.project} #claude open test`}}).body;
  assert.ok(task.id);
  writeFileSync(join(f.project,'report.html'),'<h1>shared report</h1>');
  writeFileSync(join(f.project,'run.sh'),'#!/bin/sh\n');
  writeFileSync(join(f.project,'exact.bin'),'');truncateSync(join(f.project,'exact.bin'),50*1024*1024);
  writeFileSync(join(f.project,'too-large.bin'),'');truncateSync(join(f.project,'too-large.bin'),50*1024*1024+1);
  symlinkSync('/etc/hosts',join(f.project,'outside'));
  gateway=createHttpServer(hub,new Access(join(f.dir,'access-token'),4317),join(f.dir,'uploads'),{openTarget:async target=>{opened.push(target);if(failOpen)throw Error('default app failed');}});
  const gatewayUrl=await listen(gateway);
  const open=async(href:string)=>{
   const response=await fetch(`${gatewayUrl}/api/workspaces/${workspace.id}/open`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({task_id:task.id,href})});
   return {status:response.status,body:await response.json() as any};
  };
  assert.equal((await fetch(`${runnerUrl}/v1/file?task_id=${task.id}&href=report.html`)).status,401);
  assert.equal((await fetch(`${runnerUrl}/v1/file?task_id=${task.id}&href=report.html`,{headers:{...headers,'x-workspace-id':'wrong'}})).status,409);
  assert.equal((await fetch(`${runnerUrl}/v1/file?task_id=other&href=report.html`,{headers})).status,404);
  const ordinary=await open('report.html:12');assert.equal(ordinary.status,200,JSON.stringify(ordinary.body));
  assert.equal(ordinary.body.kind,'file');assert.equal(ordinary.body.reveal,false);
  assert.equal(readFileSync(ordinary.body.path,'utf8'),'<h1>shared report</h1>');
  assert.notEqual(ordinary.body.path,join(f.project,'report.html'));
  assert.equal(opened.length,1);
  const absolute=await open(join(f.project,'report.html')+'#L2');assert.equal(absolute.status,200);
  const fileUrl=await open(new URL('file://'+join(f.project,'report.html')).href);assert.equal(fileUrl.status,200);
  const executable=await open('run.sh');assert.equal(executable.status,200);assert.equal(executable.body.reveal,true);
  const exact=await open('exact.bin');assert.equal(exact.status,200);assert.equal(statSync(exact.body.path).size,50*1024*1024);
  assert.equal((await open('too-large.bin')).status,413);
  assert.equal((await open('outside')).status,403);
  assert.equal((await open('.')).status,400);
  assert.equal((await open('missing.txt')).status,404);
  assert.equal((await open('https://example.com')).status,400);
  assert.equal(opened.length,5);
  failOpen=true;
  assert.equal((await open('report.html')).status,500);
  const failedTarget=opened.at(-1)!;assert.equal(failedTarget.kind,'file');
  if(failedTarget.kind==='file')assert.ok(!existsSync(failedTarget.path));
 } finally {await link.close();if(gateway)await stop(gateway);hub.remotes.close();store.database.close();await stop(runner);f.close();}
});

test('document previews serve isolated cached HTML and Markdown with bounded relative resources and revocable access',async()=>{
 const f=fixture(),runner=f.runtime.workspace.server(),runnerUrl=await listen(runner);
 const store=new Store(join(f.dir,'preview-gateway.db')),links=new WorkspaceLinks(store);
 const hub=new Hub(store,{skills:new SkillStore(join(f.dir,'preview-skills')),runner:()=>({connected:true,id:'gateway',engines:new Set(),has:()=>false,handle:()=>{throw Error('unexpected execution');}})});
 const access=new Access(join(f.dir,'preview-access-token'),4317);
 let osOpens=0;
 const server=createHttpServer(hub,access,join(f.dir,'uploads'),{workspaces:links,openTarget:async()=>{osOpens++;}});
 const url=await listen(server);
 try {
  const peer=f.runtime.workspace.grant('preview');const source=await links.attach({name:'runner',url:runnerUrl,token:peer.token});
  const task=f.runtime.workspace.execute(peer.id,{id:randomUUID(),method:'POST',path:'/compose',body:{text:`@preview:shared@worker:${f.project} #claude view`}}).body;
  mkdirSync(join(f.project,'docs'));mkdirSync(join(f.project,'docs','assets'));
  writeFileSync(join(f.project,'docs','index.html'),'<link rel="stylesheet" href="assets/style.css"><script src="assets/app.js"></script><h1>preview</h1>');
  writeFileSync(join(f.project,'docs','note.md'),'# Markdown\n\n**굵게**');
  writeFileSync(join(f.project,'docs','assets','style.css'),'h1{color:red}');writeFileSync(join(f.project,'docs','assets','app.js'),'window.ready=true;');
  writeFileSync(join(f.project,'secret.js'),'secret');symlinkSync(join(f.project,'secret.js'),join(f.project,'docs','escape.js'));
  const withoutSession=f.runtime.hub.store.createTask({id:randomUUID(),project_id:task.project_id,
    title:'실행 전 문서',status:'idle',checkpoint_md:null,created_by:'user',created_at:new Date().toISOString(),updated_at:new Date().toISOString()});
  assert.equal(f.runtime.hub.cwdOf(withoutSession.id),undefined);
  const prepare=async(href:string,refresh=false,headers:Record<string,string>={},taskId=task.id)=>{
   const r=await fetch(url+'/api/preview',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({source:source.id,task_id:taskId,href,refresh})});
   return {status:r.status,body:await r.json() as any};
  };
  const unopened=await prepare('docs/note.md:50',false,{},withoutSession.id);
  assert.equal(unopened.status,200,JSON.stringify(unopened.body));
  assert.equal(unopened.body.text,'# Markdown\n\n**굵게**');
  const unopenedHtml=await prepare('docs/index.html',false,{},withoutSession.id);
  assert.equal(unopenedHtml.status,200);
  const unopenedBase=unopenedHtml.body.url.replace(/[^/]*$/,'');
  assert.equal((await fetch(url+unopenedBase+'assets/style.css')).status,200);
  assert.equal((await fetch(url+unopenedBase+'escape.js')).status,403);
  const html=await prepare('docs/index.html');assert.equal(html.status,200,JSON.stringify(html.body));
  assert.equal((await fetch(url+'/')).headers.get('x-frame-options'),'DENY');
  assert.equal((await fetch(url+'/mermaid-renderer.html')).headers.get('x-frame-options'),'SAMEORIGIN');
  symlinkSync('/etc/hosts',join(f.project,'docs','outside.md'));
  const denied=await prepare('docs/outside.md');assert.equal(denied.status,403);
  assert.equal((await prepare('docs/outside.md',false,{},withoutSession.id)).status,403);
  assert.equal(html.body.kind,'html');assert.ok(!html.body.text);
  const content=await fetch(url+html.body.url);assert.equal(content.status,200);
  assert.match(content.headers.get('content-security-policy')!,/^sandbox allow-scripts;/);
  assert.match(content.headers.get('content-security-policy')!,/script-src 'nonce-[^']+'/);
  assert.ok(!content.headers.get('content-security-policy')!.includes('allow-same-origin'));
  assert.equal(content.headers.get('referrer-policy'),'no-referrer');
  const staticHtml=await content.text();assert.match(staticHtml,/<h1>preview<\/h1>/);assert.doesNotMatch(staticHtml,/assets\/app\.js|<script src=/i);assert.match(staticHtml,/<script nonce="[^"]+">/);assert.match(staticHtml,/desk-document-selection/);
  const activate=(body:unknown,headers:Record<string,string>={})=>fetch(url+'/api/preview/interactive',{
   method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body),
  });
  const activation={id:html.body.url.split('/')[2],version:html.body.scriptVersion};
  assert.equal((await activate(activation,{origin:'null'})).status,403);
  assert.equal((await activate({id:activation.id})).status,400);
  const activeResponse=await activate(activation);assert.equal(activeResponse.status,200);
  const active=await activeResponse.json() as {url:string};assert.notEqual(active.url,html.body.url);
  const scripted=await fetch(url+active.url);
  assert.match(scripted.headers.get('content-security-policy')!,/^sandbox allow-scripts;/);
  assert.match(scripted.headers.get('content-security-policy')!,/script-src 'unsafe-inline';/);
  assert.match(await scripted.text(),/<script src="assets\/app.js">/);
  assert.equal((await fetch(url+'/api/preview/input',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,404);
  await fetch(url+'/api/preview',{method:'DELETE',headers:{'content-type':'application/json'},body:JSON.stringify({id:active.url.split('/')[2]})});
  assert.equal((await fetch(url+active.url)).status,404);
  assert.equal((await fetch(url+html.body.url)).status,200,'turning JS off keeps the static capability');
  const base=html.body.url.replace(/[^/]*$/,'');
  const resources=await Promise.all(['assets/style.css','assets/app.js','assets/style.css'].map(p=>fetch(url+base+p)));
  assert.deepEqual(resources.map(r=>r.status),[200,200,200]);
  assert.equal((await fetch(url+base+'escape.js')).status,403);
  assert.equal((await fetch(url+base+'%252e%252e/secret.js')).status,403);
  assert.equal((await fetch(url+base+'.env')).status,403);
  const md=await prepare('docs/note.md');assert.equal(md.body.text,'# Markdown\n\n**굵게**');
  writeFileSync(join(f.project,'docs','note.md'),'changed');
  assert.equal((await prepare('docs/note.md')).body.text,md.body.text,'cache remains stable until explicit refresh');
  assert.equal((await prepare('docs/note.md',true)).body.text,'changed');
  assert.equal((await prepare('secret.js')).status,400);
  // Real device credentials create the grant; subsequent opaque-frame resource requests need no cookies.
  access.isLocal=()=>false;access.hostAllowed=()=>true;
  assert.equal((await prepare('docs/note.md')).status,401);
  assert.equal((await fetch(url+'/api/diagram',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({source:'flowchart LR\nA-->B'})})).status,401);

  const cookie=access.addDevice('phone','test')[0].split(';')[0];
  const device=access.view().devices[0];
  const remote=await prepare('docs/index.html',false,{cookie});assert.equal(remote.status,200);
  for(const path of ['/api/open',`/api/workspaces/${source.id}/open`]) {
   const response=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json',cookie},body:JSON.stringify({task_id:task.id,href:'docs/index.html'})});
   assert.equal(response.status,403,'a remote browser cannot open the hub OS');
  }
  assert.equal(osOpens,0);
  const download=url+'/api/file-download?'+new URLSearchParams({source:source.id,task_id:task.id,href:'docs/index.html'});
  assert.equal((await fetch(download)).status,401);
  const attachment=await fetch(download,{headers:{cookie}});
  assert.equal(attachment.status,200);
  assert.match(attachment.headers.get('content-disposition')??'',/^attachment;/);
  assert.equal(await attachment.text(),readFileSync(join(f.project,'docs','index.html'),'utf8'));
  const sourcePath=await fetch(url+`/api/workspaces/${source.id}/file-path?`+new URLSearchParams({task_id:task.id,href:'docs/note.md:12'}),{headers:{cookie}});
  assert.equal(sourcePath.status,200);assert.deepEqual(await sourcePath.json(),{path:realpathSync(join(f.project,'docs','note.md'))});
  // The source file menu uses the same real runner endpoints even before an engine starts.
  writeFileSync(join(f.project,'source.ts'),'export const source = true;\n');
  writeFileSync(join(f.project,'image.png'),'not code');
  writeFileSync(join(f.dir,'outside.ts'),'outside');symlinkSync(join(f.dir,'outside.ts'),join(f.project,'escape.ts'));
  for(const taskId of [task.id,withoutSession.id]) {
   const query=new URLSearchParams({task_id:taskId,href:'source.ts#L1'});
   const codePath=await fetch(url+`/api/workspaces/${source.id}/file-path?`+query,{headers:{cookie}});
   assert.equal(codePath.status,200);assert.deepEqual(await codePath.json(),{path:realpathSync(join(f.project,'source.ts'))});
   query.set('source',source.id);
   const codeDownload=await fetch(url+'/api/file-download?'+query,{headers:{cookie}});
   assert.equal(codeDownload.status,200);assert.match(codeDownload.headers.get('content-disposition')??'',/source.ts/);
   assert.equal(await codeDownload.text(),'export const source = true;\n');
   for(const href of ['image.png','unsupported.bmp','escape.ts']) {
    const rejected=await fetch(url+`/api/workspaces/${source.id}/file-path?`+new URLSearchParams({task_id:taskId,href}),{headers:{cookie}});
    assert.equal(rejected.status,href==='image.png'?200:href==='unsupported.bmp'?400:403);
   }
  }
  assert.equal((await fetch(url+remote.body.url,{headers:{origin:'null'}})).status,200);
  const renew=()=>fetch(url+'/api/preview',{method:'PUT',headers:{'content-type':'application/json',cookie},body:JSON.stringify({id:remote.body.url.split('/')[2]})});
  assert.equal((await renew()).status,200);
  assert.equal((await fetch(url+'/api/preview',{method:'PUT',headers:{'content-type':'application/json',cookie},body:JSON.stringify({id:'expired'})})).status,409);
  access.removeDevice(device.id);
  assert.equal((await fetch(url+remote.body.url)).status,404);
 } finally {await stop(server);await links.close();hub.remotes.close();store.database.close();await stop(runner);f.close();}
});

test('temporary receiver rejects hostile names, oversized and cut off streams, then removes partial copies',async()=>{
 const files=new TemporaryFiles();
 let savedPath:string|undefined;
 try {
  const response=(name:string,length:number,body:Uint8Array)=>new Response(Buffer.from(body),{headers:{'x-desk-filename':name,'content-length':String(length)}});
  await assert.rejects(files.receive(response('..%2Fescape',1,new Uint8Array([1]))),/파일 이름/);
  await assert.rejects(files.receive(response('%ZZ',1,new Uint8Array([1]))),/파일 이름/);
  await assert.rejects(files.receive(response('large.bin',50*1024*1024+1,new Uint8Array([1]))),/50 MB/);
  await assert.rejects(files.receive(response('short.bin',2,new Uint8Array([1]))),/끝까지/);
  await assert.rejects(files.receive(response('long.bin',1,new Uint8Array([1,2]))),/크기가/);
  const good=await files.receive(response('safe.txt',2,new Uint8Array([3,4])));
  assert.equal(good.kind,'file');
  if(good.kind==='file'){
   savedPath=good.path;assert.deepEqual(readFileSync(good.path),Buffer.from([3,4]));
   await files.discard(join(tmpdir(),'not-owned.txt'));assert.ok(existsSync(good.path));
   await files.discard(good.path);assert.ok(!existsSync(good.path));
  }
 } finally {await files.close();}
 assert.ok(savedPath && !existsSync(savedPath));
});

test('temporary receiver reaps only its own expired directories after a restart',async()=>{
 const base=mkdtempSync(join(tmpdir(),'desk-file-recovery-'));
 const old=join(base,'agent-desk-file-ABC123'),fresh=join(base,'agent-desk-file-DEF456');
 const unrelated=join(base,'other-file-ABC123'),symlink=join(base,'agent-desk-file-GHI789');
 mkdirSync(old,0o700);mkdirSync(fresh,0o700);mkdirSync(unrelated,0o700);
 writeFileSync(join(old,'old.txt'),'old');writeFileSync(join(fresh,'new.txt'),'new');
 symlinkSync(unrelated,symlink);
 const expired=new Date(Date.now()-25*60*60*1000);utimesSync(old,expired,expired);
 const files=new TemporaryFiles(base);
 try {
  const response=new Response(Buffer.from('x'),{headers:{'x-desk-filename':'trigger.txt','content-length':'1'}});
  await files.receive(response);
  assert.ok(!existsSync(old));assert.ok(existsSync(fresh));assert.ok(existsSync(unrelated));assert.ok(existsSync(symlink));
 } finally {await files.close();rmSync(base,{recursive:true,force:true});}
});

test('shared file request times out on headers and honors cancellation',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-file-timeout-'));
 const server=createServer((req,res)=>{
  if(req.url==='/v1/identity'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({version:1,workspace_id:'timeout-workspace'}));return;}
  // Never send response headers; the caller must stop waiting on its own.
  void res;
 });
 const url=await listen(server),store=new Store(join(dir,'gateway.db')),links=new WorkspaceLinks(store);
 try {
  const link=await links.attach({name:'stalled runner',url,token:'x'.repeat(32)});
  const canceled=new AbortController();canceled.abort();
  await assert.rejects(links.fetchFile(link.id,'task','file.txt',canceled.signal),(e:any)=>e.status===499);
  const started=Date.now();
  await assert.rejects(links.fetchFile(link.id,'task','file.txt'),(e:any)=>e.status===504);
  assert.ok(Date.now()-started>=2500);
 } finally {await links.close();store.database.close();await stop(server);rmSync(dir,{recursive:true,force:true});}
});

/** A gateway whose linked runner answers file requests with `send`. */
async function fileRunner(t:TestContext,send:(res:ServerResponse)=>void,receiverIdleMs?:number) {
 const dir=mkdtempSync(join(tmpdir(),'desk-file-idle-'));
 const source=createServer((req,res)=>{
  if(req.url==='/v1/identity'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({version:1,workspace_id:'idle-workspace',capabilities:{file_preview:1}}));return;}
  if(req.url?.startsWith('/v1/file?'))send(res);else res.writeHead(404).end();
 });
 const sourceUrl=await listen(source),store=new Store(join(dir,'gateway.db')),links=new WorkspaceLinks(store);
 const hub=new Hub(store,{skills:new SkillStore(join(dir,'skills')),runner:()=>({connected:false,id:null,engines:new Set(),has:()=>false,handle:()=>{}})});
 const access=new Access(join(dir,'token'),4317);
 const server=createHttpServer(hub,access,join(dir,'uploads'),{workspaces:links,receiverIdleMs}),url=await listen(server);
 t.after(async()=>{await stop(server);await links.close();hub.dispose();store.database.close();await stop(source);rmSync(dir,{recursive:true,force:true});});
 const link=await links.attach({name:'runner',url:sourceUrl,token:'x'.repeat(32)});
 links.fileIdleMs=150;
 return {links,access,url,id:link.id,download:url+'/api/file-download?'+new URLSearchParams({source:link.id,task_id:'t',href:'big.pdf'})};
}
const fileHead=(res:ServerResponse,size:number)=>res.writeHead(200,{'content-type':'application/octet-stream','content-length':size,'x-desk-filename':'big.pdf','x-desk-reveal':'0'});

test('a file that keeps arriving is received whole, however long it takes',async t=>{
 const f=await fileRunner(t,res=>{
  fileHead(res,10);let sent=0;const timer=setInterval(()=>{if(++sent===10){clearInterval(timer);res.end('x');}else res.write('x');},50);res.on('close',()=>clearInterval(timer));
 });
 const started=Date.now();
 const [downloaded,previewed,opened]=await Promise.all([fetch(f.download).then(r=>r.text()),
  f.links.previewFile(f.id,'t','big.pdf',undefined,r=>r.text()),f.links.fetchFile(f.id,'t','big.pdf')]);
 assert.deepEqual([downloaded,previewed,readFileSync((opened as {path:string}).path,'utf8')],Array(3).fill('x'.repeat(10)));
 assert.ok(Date.now()-started>3*150);
});

test('a file whose source stops sending ends with an error, and its connection closes',async t=>{
 let open=0;
 const f=await fileRunner(t,res=>{open++;res.on('close',()=>open--);fileHead(res,10);res.write('x');}),errors=t.mock.method(console,'error',()=>{});
 const stopped=(e:any)=>e.status===504;
 await Promise.all([assert.rejects(f.links.previewFile(f.id,'t','big.pdf',undefined,r=>r.text()),stopped),assert.rejects(f.links.fetchFile(f.id,'t','big.pdf'),stopped),
  assert.rejects(fetch(f.download).then(r=>r.text()))]);
 await wait(()=>open===0&&errors.mock.callCount()===1);
 assert.equal((errors.mock.calls[0].arguments[0] as HttpError).status,504,'a download cut short is logged');
});

test('a slow browser does not make the source look stopped, but one that takes nothing is let go',async t=>{
 const size=20_000_000;let open=0;
 const send=(res:ServerResponse)=>{open++;res.on('close',()=>open--);fileHead(res,size);res.end(Buffer.alloc(size,1));};
 const pause=async(url:string,ms:number)=>{
  const client=request(url,{agent:false});client.end();const [response]=await once(client,'response') as [IncomingMessage];
  let received=0;response.on('data',(chunk:Buffer)=>{received+=chunk.length;});await once(response,'data');response.pause();
  const closed=new Promise<number>(resolve=>{response.on('error',()=>{});response.once('close',()=>resolve(received));});
  await delay(ms);const during=open;response.resume();return {during,received:await closed};
 };
 const patient=await fileRunner(t,send,5000);
 assert.deepEqual(await pause(patient.download,600),{during:1,received:size});
 const strict=await fileRunner(t,send,300);
 const left=await pause(strict.download,1500);
 assert.equal(left.during,0,'its source is let go while it is still connected');assert.ok(left.received<size);
});

/** Requests from a phone the desk has let in, until `remove` takes that back. */
function phone(f:Awaited<ReturnType<typeof fileRunner>>) {
 f.access.isLocal=()=>false;f.access.hostAllowed=()=>true;
 const headers={cookie:f.access.addDevice('phone','test')[0].split(';')[0],'content-type':'application/json'};
 return {headers,remove:()=>f.access.removeDevice(f.access.view().devices[0].id),
  preview:(href:string,signal?:AbortSignal)=>fetch(f.url+'/api/preview',{method:'POST',headers,signal,body:JSON.stringify({source:f.id,task_id:'t',href})})};
}

test('removing a device ends the download that still waits for its source',async t=>{
 const asked=Promise.withResolvers<ServerResponse>(),f=await fileRunner(t,asked.resolve),device=phone(f);
 const download=fetch(f.download,{headers:device.headers}).then(r=>r.text()),ended=assert.rejects(download);
 const source=await asked.promise,released=once(source,'close');device.remove();
 fileHead(source,4);source.end('file');
 await Promise.all([ended,released]);
});

test('removing a device ends both its long download and its stream of shared state',async t=>{
 const f=await fileRunner(t,res=>{fileHead(res,1000);const timer=setInterval(()=>res.write('x'),20);res.on('close',()=>clearInterval(timer));}),device=phone(f);
 const [state,download]=await Promise.all(['/api/streams?shared=1',f.download.slice(f.url.length)].map(async path=>{
  const response=await fetch(f.url+path,{headers:device.headers}),reader=response.body!.getReader();
  assert.equal(response.status,200);await reader.read();return reader;
 }));
 const ended=[state,download].map(reader=>assert.rejects(async()=>{while(!(await reader.read()).done);}));
 await delay(200);device.remove();
 await Promise.all(ended);
 assert.equal((await fetch(f.url+'/api/streams?shared=1',{headers:device.headers})).ok,false);
});

test('removing a device ends the preview file it is receiving',async t=>{
 const size=30_000_000,f=await fileRunner(t,res=>{fileHead(res,size);res.end(Buffer.alloc(size,1));}),device=phone(f);
 const {url}=await (await device.preview('big.pdf')).json() as {url:string};
 const reader=(await fetch(f.url+url)).body!.getReader();await reader.read();
 device.remove();
 await assert.rejects(async()=>{while(!(await reader.read()).done);});
});

test('closing the only screen that waits for a slow document lets the next one from its runner through',async t=>{
 let asked=0,open=0;const slow=Promise.withResolvers<void>();
 const f=await fileRunner(t,res=>{
  if(asked++){fileHead(res,4);res.end('next');return;}
  open++;fileHead(res,1000);const timer=setInterval(()=>res.write('x'),20);res.on('close',()=>{open--;clearInterval(timer);});slow.resolve();
 }),device=phone(f),errors=t.mock.method(console,'error',()=>{});
 const closing=new AbortController(),closed=assert.rejects(device.preview('slow.pdf',closing.signal));
 await slow.promise;const next=device.preview('next.pdf');await delay(100);
 assert.equal(asked,1,'one file at a time from a runner');
 closing.abort();await closed;
 assert.equal((await next).status,200);await wait(()=>open===0);
 assert.equal(errors.mock.callCount(),0,'closing a screen is not an error');
});

// Exercise each engine's hub/journal contract without a model call. CLI protocols are tested separately.
test('offline deletion intent survives a gateway restart and finishes on reconnect', async () => {
  const f=fixture(),authority=f.runtime.workspace.server();
  const runnerUrl=await listen(authority),port=Number(new URL(runnerUrl).port);
  const store=new Store(join(f.dir,'removals.db'));
  let links=new WorkspaceLinks(store);
  const hub=new Hub(store,{skills:new SkillStore(join(f.dir,'gateway-skills')),
    runner:()=>({connected:false,id:null,engines:new Set(),has:()=>false,handle:()=>{}})});
  const server=createHttpServer(hub,new Access(join(f.dir,'token'),4317),join(f.dir,'uploads'),{workspaces:links});
  try {
    const task=f.runtime.hub.external.attachExternal({title:'delete me',summary:'test',cwd:f.project});
    const peer=f.runtime.workspace.grant('gateway');
    const link=await links.attach({name:'remote',url:runnerUrl,token:peer.token});
    const gateway=await listen(server);
    await stop(authority);
    const id=randomUUID();
    const response=await fetch(`${gateway}/api/workspaces/${link.id}/tasks/${task.id}`,{
      method:'DELETE',headers:{'x-desk-operation-id':id}});
    assert.equal(response.status,202);
    assert.equal((await response.json() as any).operation_id,id);
    const read=await fetch(gateway+'/api/removals');
    assert.equal(read.headers.get('cache-control'),'no-store');
    assert.deepEqual(await read.json(),[{id,taskId:`w:${link.id}:${task.id}`,status:null}]);
    const unchanged=await fetch(gateway+'/api/removals',{headers:{'if-none-match':read.headers.get('etag')!}});
    assert.equal(unchanged.status,304,'unchanged deletion intent needs no response body');
    assert.ok(f.runtime.hub.store.getTask(task.id),'runner has not received the deletion yet');
    await links.close();
    links=new WorkspaceLinks(store);
    assert.equal(links.removals()[0].status,null,'durable intent survives a new gateway instance');
    assert.equal(links.removals(link.id)[0].taskId,task.id,'local authority uses unscoped IDs');
    const version=links.removalRevision;
    await listen(authority,port);await links.flush(link.id);
    assert.notEqual(links.removalRevision,version);
    assert.equal(f.runtime.hub.store.getTask(task.id),undefined);
    assert.ok(links.removals()[0].status!<400);
    links.enqueue(link.id,{id:randomUUID(),method:'DELETE',path:'/tasks/unrelated/queue/message',body:{}});
    assert.equal(links.removals().length,1,'queue deletion does not hide the task');
  } finally {
    await stop(server);await links.close();hub.dispose();store.database.close();
    await stop(authority);f.close();
  }
});

function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'desk-workspace-'));const project=join(dir,'project');mkdirSync(project);
 const starts:StartOptions[]=[],sends:string[]=[],approved:string[]=[];let interrupts=0;
 const runtime=new SharedRuntime(join(dir,'runner'),'shared@worker',{start:o=>{starts.push(o);o.emit({type:'engine_session',sessionId:o.sessionId,engineSessionId:'fixture'});o.emit({type:'busy',sessionId:o.sessionId,busy:true});return {
  send:text=>{sends.push(text);o.emit({type:'busy',sessionId:o.sessionId,busy:true});},resolveApproval:id=>{approved.push(id);},interrupt:async()=>{interrupts++;},setMode:async()=>{},setModel:async()=>{},close:()=>{},
 };}});
 const finish=(text:string)=>{const o=starts.at(-1)!;o.emit({type:'event',sessionId:o.sessionId,event:{kind:'assistant',text}});o.emit({type:'busy',sessionId:o.sessionId,busy:false});runtime.exchange();};
 return {dir,project,runtime,starts,sends,approved,finish,interrupts:()=>interrupts,close:()=>{runtime.close();rmSync(dir,{recursive:true,force:true});}};
}

test('shared task moves require authority, replay once and preserve the original runner context', async () => {
 const f=fixture(),authority=f.runtime.workspace.server(),url=await listen(authority);
 const peer=f.runtime.workspace.grant('moving-hub'),other=f.runtime.workspace.grant('other-hub');
 const execute=(method:string,path:string,body:Record<string,unknown>)=>f.runtime.workspace.execute(peer.id,{id:randomUUID(),method,path,body});
 try {
  const task=execute('POST','/compose',{text:`@original:shared@worker:${f.project} #claude first`}).body;
  f.runtime.exchange();
  execute('POST',`/tasks/${task.id}/messages`,{text:'#later queued'});
  const destination=execute('POST','/projects',{name:'destination',root_path:`shared@worker:${f.dir}/elsewhere`}).body;
  const session=f.runtime.hub.store.latestSession(task.id)!,queued=f.runtime.hub.store.queued();
  const op={id:randomUUID(),method:'POST',path:`/tasks/${task.id}/move`,body:{project_id:destination.id}};
  const post=(token?:string)=>fetch(url+'/v1/operation',{method:'POST',headers:{'content-type':'application/json',
   'x-workspace-id':f.runtime.workspace.id,...(token?{authorization:`Bearer ${token}`}:{})},body:JSON.stringify(op)});
  assert.equal((await post()).status,401);
  const response=await post(peer.token);
  assert.equal(response.status,200);
  const moved=await response.json() as any;
  assert.equal(moved.project_id,destination.id);
  assert.equal(moved.cwd,`shared@worker:${f.project}`);
  assert.deepEqual(await (await post(peer.token)).json(),moved);
  assert.deepEqual(f.runtime.hub.store.latestSession(task.id),session);
  assert.deepEqual(f.runtime.hub.store.queued(),queued);
  assert.equal(f.starts.length,1);
  assert.throws(()=>f.runtime.workspace.execute(other.id,op),{status:409});
  f.finish('first done');f.runtime.exchange();
  assert.deepEqual(f.sends,['queued']);
  assert.equal(f.starts[0].cwd,f.project);
  f.runtime.workspace.revoke(peer.id);
  assert.equal((await post(peer.token)).status,401);
 }finally{await stop(authority);f.close();}
});

test('shared runtime waits for its MCP listener before dispatching queued starts',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-runtime-ready-'));
 const starts:StartOptions[]=[];
 const runtime=new SharedRuntime(dir,'shared@worker',{autoStart:false,start:o=>{starts.push(o);return {
  send:()=>{},resolveApproval:()=>{},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},close:()=>{},
 };}});
 const server=runtime.workspace.server();
 try{
  runtime.hub.compose(`@ready:shared@worker:${dir} #codex begin`);
  assert.equal(starts.length,0);
  await listen(server);
  runtime.start();
  assert.equal(starts.length,1);
 }finally{await stop(server);runtime.close();rmSync(dir,{recursive:true,force:true});}
});

// Pi targets local LM Studio; HTTP shared runners do not advertise this engine.
for (const engine of ENGINES.filter(e=>e!=='pi')) test(`${engine}: two ordinary hub APIs share history, commands, approvals, offline input and restart`,async()=>{
 const f=fixture(),authority=f.runtime.workspace.server();const runnerUrl=await listen(authority);const port=Number(new URL(runnerUrl).port);
 const gateways:{store:Store;hub:Hub;server:Server;url:string;id:string;dir:string}[]=[];
 const make=async(name:string,existing?:string)=>{
  const dir=existing??join(f.dir,name);const store=new Store(join(dir,'hub.db'));
  const hub=new Hub(store,{skills:new SkillStore(join(dir,'skills')),runner:()=>({connected:true,id:name,engines:new Set(),has:()=>false,handle:()=>{throw Error('must never execute in gateway');}})});
  const server=createHttpServer(hub,new Access(join(dir,'access-token'),4317),join(dir,'uploads'));const url=await listen(server);
  let id:string;
  if(existing){const list=await fetch(url+'/api/workspaces').then(r=>r.json()) as any[];id=list[0].id;}
  else {const credential=f.runtime.workspace.grant(name);const response=await fetch(url+'/api/workspaces',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name,url:runnerUrl,token:credential.token})});assert.equal(response.status,201);id=((await response.json()) as any).id;}
  const gateway={dir,store,hub,server,url,id};gateways.push(gateway);return gateway;
 };
 const api=async(g:Awaited<ReturnType<typeof make>>,path:string,method='GET',body?:unknown,opId=randomUUID())=>{
  const r=await fetch(`${g.url}/api/workspaces/${g.id}${path}`,{method,headers:{'content-type':'application/json','x-desk-operation-id':opId},body:body?JSON.stringify(body):undefined});return {status:r.status,body:await r.json() as any};
 };
 const closeGateway=async(g:typeof gateways[number])=>{await stop(g.server);await delay(40);g.hub.remotes.close();g.store.database.close();gateways.splice(gateways.indexOf(g),1);};
 let streamController:AbortController|undefined;
 try {
  const a=await make('a');let b=await make('b');
  assert.equal((await api(a,'/compose','POST',{text:'@bad:worker:relative #claude invalid'})).status,400);
  const task=(await api(a,'/compose','POST',{text:`@test:shared@worker:${f.project} #${engine} #ask initial`})).body;
  assert.ok(task.id);assert.equal(task.engine,engine);await wait(()=>f.starts.length===1);
  assert.deepEqual([...f.runtime.hub.remotes.list()[0].engines].sort(),[...f.runtime.agent.runner.capabilities.engines].sort());
  assert.equal(f.runtime.hub.store.latestSession(task.id)!.engine,engine);
  assert.equal((await api(b,'/state')).body.tasks[0].id,task.id);
  assert.deepEqual((await api(a,'/state')).body.projects,(await api(b,'/state')).body.projects);
  assert.equal(a.store.listTasks().length,0);assert.equal(b.store.listTasks().length,0);
  streamController=new AbortController();const stream=await fetch(`${b.url}/api/workspaces/${b.id}/stream`,{signal:streamController.signal});assert.equal(stream.status,200);
  let seen='';const reading=(async()=>{try{for await(const chunk of stream.body! as any)seen+=new TextDecoder().decode(chunk);}catch{}})();
  const first=randomUUID();await api(a,`/tasks/${task.id}/messages`,'POST',{text:'a-message'},first);
  await api(b,`/tasks/${task.id}/messages`,'POST',{text:'b-message'});
  assert.equal((await api(b,`/tasks/${task.id}/messages`,'POST',{text:'a-message'},first)).status,409);
  assert.equal((await api(a,'/state')).body.tasks[0].queued.length,2);
  assert.equal((await api(a,`/tasks/${task.id}/messages`,'POST',{text:'changed'},first)).status,409);
  f.finish('first');await wait(()=>f.sends.length===1);f.finish('second');await wait(()=>f.sends.length===2);f.finish('third');
  assert.deepEqual(f.sends,['a-message','b-message']);
  await wait(()=>seen.includes('b-message'));streamController.abort();await reading;
  assert.deepEqual((await api(a,`/tasks/${task.id}/events`)).body,(await api(b,`/tasks/${task.id}/events`)).body);
  f.starts[0].emit({type:'approval_request',sessionId:f.starts[0].sessionId,approvalId:'one-approval',toolName:'Bash',input:{command:'true'}});f.runtime.exchange();
  const race=await Promise.all([api(a,'/approvals/one-approval','POST',{allow:true}),api(b,'/approvals/one-approval','POST',{allow:false})]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,404]);await wait(()=>f.approved.length===1);
  await api(b,`/tasks/${task.id}/interrupt`,'POST');await wait(()=>f.interrupts()===1);
  const originalB=b.dir;await closeGateway(b);f.finish('while-b-absent');b=await make('b',originalB);
  assert.ok((await api(b,`/tasks/${task.id}/events`)).body.events.some((e:any)=>e.payload.text==='while-b-absent'));
  await stop(authority);
  const offlineId=randomUUID();const pending=await api(b,`/tasks/${task.id}/messages`,'POST',{text:'offline-message'},offlineId);
  assert.equal(pending.status,202);assert.equal(pending.body.shared_pending,true);
  assert.equal((await api(b,'/deliveries')).body.filter((r:any)=>r.status===null).length,1);
  await closeGateway(b);b=await make('b',originalB);await listen(authority,port);
  await wait(()=>f.sends.includes('offline-message'));assert.equal(f.sends.filter(x=>x==='offline-message').length,1);
  assert.equal(f.starts.length,1);
  assert.equal((await api(b,`/delivery/${offlineId}`)).body.status,202);
  const list=await fetch(b.url+'/api/workspaces').then(r=>r.json()) as any[];assert.ok(!JSON.stringify(list).includes('token'));
  assert.equal((await api(a,'/access')).status,404);assert.equal((await api(a,'/skills','POST',{name:'x'})).status,400);
  const implicit=(await api(a,'/compose','POST',{text:`@implicit:${f.project} #${engine} runner-local-path`}));
  assert.equal(implicit.status,201);assert.equal(implicit.body.runner_id,task.runner_id);
  await wait(()=>f.starts.some(o=>o.prompt==='runner-local-path'));assert.equal(f.starts.find(o=>o.prompt==='runner-local-path')!.cwd,f.project);
  const home=await api(a,'/compose','POST',{text:`@home:~/ #${engine} runner-home-path`});assert.equal(home.status,201);
  await wait(()=>f.starts.some(o=>o.prompt==='runner-home-path'));assert.equal(f.starts.find(o=>o.prompt==='runner-home-path')!.cwd,homedir());
 }finally{streamController?.abort();for(const g of [...gateways])await closeGateway(g);await stop(authority);f.close();}
});

test('gateway input captures unique stable mention identities and rejects client-supplied bindings', async () => {
  const store=new Store(':memory:'),links=new WorkspaceLinks(store);
  try {
    store.database.prepare('INSERT INTO workspace_link VALUES(?,?,?,?,?)').run('origin','origin','http://localhost/','origin-workspace','hidden');
    store.database.prepare('INSERT INTO workspace_link VALUES(?,?,?,?,?)').run('target','target','http://localhost/','target-workspace','hidden');
    store.database.prepare('INSERT INTO workspace_project_names VALUES(?,?)').run('target',JSON.stringify([{id:'stable-project',name:'target'}]));
    const id=randomUUID();
    links.enqueue('origin',{id,method:'POST',path:'/tasks/asker/messages',body:{text:'@target#1에 물어보세요'}});
    const payload=JSON.parse((store.database.prepare('SELECT payload FROM workspace_delivery WHERE id=?').get(id) as {payload:string}).payload);
    assert.deepEqual(payload.body.__desk_request_mentions,[{name:'target',workspace_id:'target-workspace',project_id:'stable-project'}]);
    assert.throws(()=>links.enqueue('origin',{id:randomUUID(),method:'POST',path:'/compose',body:{text:'@target 물어봐',__desk_request_mentions:payload.body.__desk_request_mentions}}),{status:400});
  }finally{await links.close();store.database.close();}
});

test('project owner lookup uses the persisted cache without probing an offline workspace on each mention', async () => {
  const store = new Store(':memory:'), links = new WorkspaceLinks(store);
  let reads = 0;
  try {
    store.database.prepare('INSERT INTO workspace_link VALUES(?,?,?,?,?)').run('remote', 'remote', 'http://localhost/', 'workspace', 'hidden');
    store.database.prepare('INSERT INTO workspace_project_names VALUES(?,?)').run('remote', JSON.stringify([{id:'project',name:'current'}]));
    (links as any).request = async () => { reads++; throw Error('offline'); };
    for (let n=0;n<5;n++) assert.equal(await links.projectOwner('current'),'remote');
    assert.equal(await links.projectOwner('old-name'),undefined);
    assert.equal(reads,0);
    store.database.prepare('INSERT INTO workspace_link VALUES(?,?,?,?,?)').run('local-authority', 'local', 'http://localhost/', 'local-workspace', 'hidden');
    store.database.prepare('INSERT INTO workspace_project_names VALUES(?,?)').run('local-authority', JSON.stringify([{id:'local-project',name:'current'}]));
    await assert.rejects(links.projectOwner('current'), {status:409});
    assert.equal(reads,0,'ambiguous cached names do not silently select a source');
  } finally { await links.close(); store.database.close(); }
});

for (const entry of ['read', 'proxy'] as const) {
  for (const update of ['rename', 'sse'] as const) {
    test(`a delayed ${entry} state cannot roll back project routing after ${update}`, async () => {
      const store = new Store(':memory:'), links = new WorkspaceLinks(store);
      let current = {id:'project', name:'old'};
      const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const authority = createServer(async (req,res) => {
        const reply = (body:unknown) => res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify(body));
        if (req.url === '/v1/identity') {reply({version:1,workspace_id:'workspace',projects:[current],capabilities:{project_rename:1}});return;}
        if (req.url?.startsWith('/v1/read?')) {
          const snapshot = {...current}; started.resolve(); await release.promise; reply({projects:[snapshot]});return;
        }
        if (req.url === '/v1/operation') {
          current = {...current, name:'new'};reply(current);return;
        }
        res.writeHead(404).end();
      });
      const url = await listen(authority);
      let gateway:Server|undefined;
      try {
        const link = await links.attach({name:'runner', url, token:'a'.repeat(32)});
        let pending:Promise<unknown>;
        if (entry === 'read') pending = links.read(link.id, '/state');
        else {
          gateway = createServer((req,res) => {void links.proxy(link.id, '/state', req,res).catch(e => res.destroy(e));});
          pending = listen(gateway).then(base => fetch(base).then(reply => reply.json()));
        }
        await started.promise;
        if (update === 'rename') {
          links.enqueue(link.id, {id:randomUUID(), method:'PATCH', path:'/projects/project', body:{name:'new'}});
          await links.flush(link.id);
        } else (links as any).rememberProjectMessage(link.id, {type:'project', project:{...current,name:'new'}});
        assert.equal(await links.projectOwner('new'), link.id);
        release.resolve();await pending;
        assert.equal(await links.projectOwner('new'), link.id);
        assert.equal(await links.projectOwner('old'), undefined);
      } finally {release.resolve();await links.close();store.database.close();if (gateway) await stop(gateway);await stop(authority);}
    });
  }
}

test('a successful old project receipt refreshes current names instead of replaying stale metadata', async () => {
  const store = new Store(':memory:'), links = new WorkspaceLinks(store);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let current = {id:'project', name:'before'};
  const authority = createServer(async (req,res) => {
    const reply = (body:unknown) => res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));
    if (req.url === '/v1/identity') {reply({version:1,workspace_id:'workspace',projects:[current],capabilities:{project_rename:1}});return;}
    if (req.url === '/v1/operation') {started.resolve();await release.promise;reply({...current,name:'old-receipt'});return;}
    res.writeHead(404).end();
  });
  try {
    const link = await links.attach({name:'runner',url:await listen(authority),token:'a'.repeat(32)});
    links.enqueue(link.id,{id:randomUUID(),method:'PATCH',path:'/projects/project',body:{name:'old-receipt'}});
    const pending = links.flush(link.id);await started.promise;
    current = {...current,name:'latest'};
    (links as any).rememberProjectMessage(link.id,{type:'project',project:current});
    release.resolve();await pending;
    assert.equal(await links.projectOwner('latest'),link.id);
    assert.equal(await links.projectOwner('old-receipt'),undefined);
  } finally {release.resolve();await links.close();store.database.close();await stop(authority);}
});

test('a gateway persists project renames, replays receipts, and returns duplicate name failures', async () => {
  const f = fixture(), authority = f.runtime.workspace.server(), url = await listen(authority);
  const store = new Store(join(f.dir, 'rename-gateway.db')), links = new WorkspaceLinks(store);
  try {
    const peer = f.runtime.workspace.grant('rename');
    const link = await links.attach({ name: 'runner', url, token: peer.token });
    const project = f.runtime.hub.createProject('before', f.project);
    f.runtime.hub.createProject('taken', f.project);
    const op = { id: randomUUID(), method: 'PATCH', path: `/projects/${project.id}`, body: { name: 'after' } };
    links.enqueue(link.id, op); await links.flush(link.id);
    assert.equal((store.database.prepare('SELECT status FROM workspace_delivery WHERE id=?').get(op.id) as {status:number}).status, 200);
    assert.equal(f.runtime.hub.store.getProject(project.id)?.name, 'after');
    f.runtime.hub.renameProject(project.id, 'newer');
    assert.equal(f.runtime.workspace.execute(peer.id, op).body.name, 'after');
    assert.equal(f.runtime.hub.store.getProject(project.id)?.name, 'newer', 'receipt replay cannot apply the older name again');
    const refused = { ...op, id: randomUUID(), body: { name: 'TAKEN' } };
    links.enqueue(link.id, refused); await links.flush(link.id);
    const refusal = links.deliveries(link.id).find(row => row.id === refused.id)!;
    assert.equal(refusal.status, 409);
    assert.match(refusal.error, /이미 사용/);
    const reopened = new Store(join(f.dir, 'runner', 'workspace.db'));
    try { assert.equal(reopened.getProject(project.id)?.name, 'newer'); } finally { reopened.database.close(); }
  } finally { await links.close(); store.database.close(); await stop(authority); f.close(); }
});

test('a workspace gateway delivers note operations without reading connector or skill tags in their contents', async () => {
  const f = fixture(), authority = f.runtime.workspace.server(), url = await listen(authority);
  const store = new Store(join(f.dir, 'notes-gateway.db'));
  const links = new WorkspaceLinks(store, new SkillStore(join(f.dir, 'notes-skills')));
  try {
    const peer = f.runtime.workspace.grant('notes');
    const link = await links.attach({ name: 'runner', url, token: peer.token });
    f.runtime.hub.createProject('web', f.project);
    async function deliver(method: string, path: string, body: Record<string, unknown>, id = randomUUID()) {
      links.enqueue(link.id, { id, method, path, body });
      await links.flush(link.id);
      const row = store.database.prepare('SELECT status, result FROM workspace_delivery WHERE id=?').get(id) as { status: number; result: string };
      return { status: row.status, body: JSON.parse(row.result) };
    }
    const created = await deliver('POST', '/compose', { text: '@web #note #slack #skill 제목' });
    assert.equal(created.status, 201);
    assert.equal(created.body.kind, 'note');
    const task = `/tasks/${created.body.id}`;
    const id = randomUUID();
    const body = { text: '#slack #skill #new 본문', note_only: true };
    assert.equal((await deliver('POST', `${task}/messages`, body, id)).status, 202);
    assert.equal((await deliver('POST', `${task}/messages`, body, id)).status, 202);
    const events = f.runtime.hub.store.listEvents(created.body.id);
    assert.deepEqual(events.map(e => e.payload), [{ text: body.text, revision: 0 }]);
    const post = `${task}/notes/${events[0].id}`;
    const updated = await deliver('PATCH', post, { text: '#jira #new 수정' });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.body.payload, { text: '#jira #new 수정', revision: 1 });
    assert.equal((await deliver('POST', `${post}/cut`, { revision: 0 })).status, 409);
    assert.deepEqual(f.runtime.hub.store.listEvents(created.body.id).map(e => e.payload), [updated.body.payload]);
    assert.equal((await deliver('POST', `${post}/cut`, { revision: 1 })).status, 200);
    assert.equal(f.runtime.hub.store.listEvents(created.body.id).length, 0);
    assert.equal(f.starts.length, 0);
  } finally {
    await links.close(); store.database.close(); await stop(authority); f.close();
  }
});

test('a rolled-back workspace preserves receipts and rejects only new unsupported note and code writes', async () => {
  const store = new Store(':memory:'), links = new WorkspaceLinks(store);
  const committed = randomUUID(), missing = randomUUID(), unavailable = randomUUID(), following = randomUUID();
  const result = { status: 201, body: { id: 'saved-note', kind: 'note' } };
  const requests: string[] = [];
  let receiptEndpoint = false;
  let supportsNotes = false;
  try {
    store.database.prepare('INSERT INTO workspace_link VALUES(?,?,?,?,?)').run('test', 'test', 'http://localhost/', 'workspace', 'hidden');
    (links as any).request = async (_link: unknown, path: string) => {
      requests.push(path);
      if (path === '/v1/identity') return { status: 200, body: { capabilities: supportsNotes ? { notes: 1 } : {} } };
      if (path === `/v1/receipts/${committed}`) return { status: 200, body: result };
      if (path === `/v1/receipts/${missing}`) return { status: 404, body: {} };
      if (path === `/v1/receipts/${unavailable}`) return { status: 404, body: receiptEndpoint ? {code:'receipt_not_found'} : {error:'지원하지 않는 공유 API입니다'} };
      if (receiptEndpoint && path.startsWith('/v1/receipts/')) return { status: 404, body: { code: 'receipt_not_found' } };
      if (path === '/v1/operation') return {status:201,body:{id:'following'}};
      return { status: 503, body: {} };
    };
    for (const id of [committed, missing, unavailable]) {
      links.enqueue('test', { id, method: 'POST', path: '/compose', body: { text: '@web #note memo' } });
    }
    const attempt=store.database.prepare('UPDATE workspace_delivery_attempt SET attempts=?,unsent_attempts=? WHERE id=?');
    attempt.run(1,null,committed);
    attempt.run(2,1,unavailable); // A rolled-back gateway attempted the write without marking it unsent.
    links.enqueue('test',{id:following,method:'POST',path:'/compose',body:{text:'일반 대화'}});
    await links.flush('test');
    const deliveries = new Map(links.deliveries('test').map(row => [row.id, row]));
    const saved = store.database.prepare('SELECT status, payload, result FROM workspace_delivery WHERE id=?').get(committed) as
      { status: number; payload: string; result: string };
    assert.equal(saved.status, 201);
    assert.deepEqual(JSON.parse(saved.result), result.body);
    assert.deepEqual(JSON.parse(saved.payload), { id: committed, method: 'POST', path: '/compose' });
    assert.equal(deliveries.get(missing)?.status, 409);
    assert.equal(deliveries.get(unavailable)?.status, null);
    assert.equal(deliveries.get(following)?.status, null);
    assert.equal(requests.includes('/v1/operation'), false);
    receiptEndpoint = true;
    await links.flush('test');
    assert.equal(links.deliveries('test').find(row=>row.id===unavailable)?.status,409);
    assert.equal(requests.filter(path=>path==='/v1/operation').length,1);
    supportsNotes = true;
    const cutId = randomUUID();
    links.enqueue('test', { id: cutId, method: 'POST', path: '/tasks/saved-note/notes/1/cut', body: { revision: 0 } });
    await links.flush('test');
    const cut = store.database.prepare('SELECT status, result FROM workspace_delivery WHERE id=?').get(cutId) as
      { status: number; result: string };
    assert.equal(cut.status, 409);
    assert.equal(JSON.parse(cut.result).feature, 'note_cut');
    const reviewId = randomUUID();
    links.enqueue('test',{id:reviewId,method:'POST',path:'/tasks/t1/messages',body:{text:'코드 검토',code_review:true}});
    await links.flush('test');
    const review = store.database.prepare('SELECT status, result FROM workspace_delivery WHERE id=?').get(reviewId) as
      { status: number; result: string };
    assert.equal(review.status,409);
    assert.equal(JSON.parse(review.result).feature,'code_review_messages');
    const renameId = randomUUID();
    links.enqueue('test', { id: renameId, method: 'PATCH', path: '/projects/project', body: { name: 'after' } });
    await links.flush('test');
    const rename = links.deliveries('test').find(row => row.id === renameId)!;
    assert.equal(rename.status, 409);
    assert.match(rename.error, /프로젝트 이름 변경.*지원하지 않습니다.*업데이트/);
    assert.equal(requests.filter(path=>path==='/v1/operation').length,1);
  } finally {
    await links.close(); store.database.close();
  }
});

test('a committed command with a lost response retries once; permissions and workspace identity are scoped',async()=>{
 const f=fixture();const authority=f.runtime.workspace.server();const url=await listen(authority);
 const peer=f.runtime.workspace.grant('hub');const store=new Store(join(f.dir,'gateway.db'));let links=new WorkspaceLinks(store);
 try{
  const link=await links.attach({name:'runner',url,token:peer.token});
  const id=randomUUID();const op={id,method:'POST',path:'/compose',body:{text:`@one:shared@worker:${f.project} #claude once`}};
  // Process the operation as if the response was lost before the gateway could record it.
  f.runtime.workspace.execute(peer.id,op);
  links.enqueue(link.id,op);await links.flush(link.id);f.runtime.exchange();assert.equal(f.starts.length,1);
  assert.equal(f.runtime.hub.store.listTasks().length,1);
  assert.ok(!(store.database.prepare('SELECT payload FROM workspace_delivery WHERE id=?').get(id) as {payload:string}).payload.includes('once'));
  await links.close();links=new WorkspaceLinks(store);links.enqueue(link.id,op);await links.flush(link.id);assert.equal(f.runtime.hub.store.listTasks().length,1);
  assert.throws(()=>links.enqueue(link.id,{...op,body:{text:'different'}}),/내용/);
  assert.equal((await fetch(url+'/v1/read?path=/state')).status,401);
  assert.equal((await fetch(url+'/v1/read?path=/state',{headers:{authorization:`Bearer ${peer.token}`,'x-workspace-id':'wrong'}})).status,409);
  assert.equal((await fetch(url+'/v1/read?path=/state',{headers:{authorization:`Bearer ${peer.token}`,'x-workspace-id':f.runtime.workspace.id,origin:'http://evil'}})).status,403);
  const admin=new Store(join(f.dir,'runner','workspace.db'));new SharedWorkspace(undefined,admin).revoke(peer.id);admin.database.close();
  assert.equal((await fetch(url+'/v1/identity',{headers:{authorization:`Bearer ${peer.token}`}})).status,401);
  links.enqueue(link.id,{...op,id:randomUUID(),body:{text:'@one next'}});await links.flush(link.id);assert.equal(links.list()[0].pending,1);
  assert.throws(()=>links.remove(link.id),/미전달/);
 }finally{await links.close();store.database.close();await stop(authority);f.close();}
});

test('invalid queued input is rejected without blocking later input; only one runtime owns a workspace',async()=>{
 const f=fixture(),server=f.runtime.workspace.server();const url=await listen(server);
 const store=new Store(join(f.dir,'gateway.db')),links=new WorkspaceLinks(store);
 try{
  assert.throws(()=>new SharedRuntime(join(f.dir,'runner'),'shared@worker'),/이미 실행/);
  const peer=f.runtime.workspace.grant('hub'),link=await links.attach({name:'runner',url,token:peer.token});
  const rejected=randomUUID();links.enqueue(link.id,{id:rejected,method:'POST',path:'/compose',body:{text:123}});
  links.enqueue(link.id,{id:randomUUID(),method:'POST',path:'/compose',body:{text:`@ok:shared@worker:${f.project} #claude valid`}});
  await links.flush(link.id);f.runtime.exchange();
  assert.equal(links.deliveries(link.id).find(r=>r.id===rejected)!.status,400);
  assert.equal(f.starts.length,1);assert.equal(links.list()[0].pending,0);
  const failed=randomUUID();links.enqueue(link.id,{id:failed,method:'POST',path:'/compose',body:{text:'@missing retained-failed-input'}});await links.flush(link.id);
  assert.equal(links.deliveries(link.id).find(r=>r.id===failed)!.text,'@missing retained-failed-input');
  const credential=f.runtime.workspace.grant('stream');
  const stream=await fetch(url+'/v1/stream',{headers:{authorization:`Bearer ${credential.token}`,'x-workspace-id':f.runtime.workspace.id}});
  const reader=stream.body!.getReader();await reader.read();f.runtime.workspace.revoke(credential.id);
  assert.equal((await reader.read()).done,true);
 }finally{await links.close();store.database.close();await stop(server);f.close();}
});

test('a shared workspace shows a reply being written to its own desk and to other desks alike',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-peer-reply-'));
 const store=new Store(join(dir,'hub.db'));let say!:(m:any)=>void;
 const hub=new Hub(store,{skills:new SkillStore(join(dir,'skills')),runner:onMessage=>{say=onMessage;return {connected:true,id:'local',engines:new Set(['codex']),has:()=>true,handle(){}} as any;}});
 const task=hub.compose(`@test:${dir} #codex 시작`),sessionId=store.latestSession(task.id)!.id;
 const event=(revision:number,text:string,more={})=>say({type:'event',sessionId,event:{kind:'assistant',streamId:'66666666-6666-4666-8666-666666666666',revision,text,...more}});
 const servers:Server[]=[],stops:AbortController[]=[];
 try{
  const open=async(localAuthority:boolean)=>{
   const workspace=new SharedWorkspace(hub,undefined,{localAuthority}),server=workspace.server(),url=await listen(server);servers.push(server);
   const headers={authorization:`Bearer ${workspace.grant(localAuthority?'own':'peer').token}`,'x-workspace-id':workspace.id};
   const stop=new AbortController();stops.push(stop);
   const view={seen:'',read:async(path:string)=>JSON.stringify(await fetch(`${url}/v1/read?path=${encodeURIComponent(path)}`,{headers}).then(r=>r.json())),
    tool:async(name:string,args:unknown)=>JSON.stringify(await fetch(url+'/v1/mcp',{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}).then(r=>r.json()))};
   const stream=await fetch(url+'/v1/stream',{headers,signal:stop.signal});
   void(async()=>{try{for await(const chunk of stream.body! as any)view.seen+=new TextDecoder().decode(chunk);}catch{}})();
   return view;
  };
  const own=await open(true),peer=await open(false);
  event(1,'쓰는 중 하나');event(2,'쓰는 중 하나 둘');
  await wait(()=>own.seen.includes('쓰는 중 하나 둘')&&peer.seen.includes('쓰는 중 하나 둘'));
  const id=store.listEvents(task.id).find(e=>e.kind==='assistant')!.id;
  for(const path of [`/tasks/${task.id}/events`,`/tasks/${task.id}/events?ids=${id}`,'/feed']){
   for(const view of [own,peer])assert.match(await view.read(path),/쓰는 중 하나 둘/);
  }
  for(const [name,args] of [['desk_search_messages',{query:'쓰는 중'}],['desk_read_message',{task_id:task.id,event_id:id}]] as const){
   for(const view of [own,peer]){const text=await view.tool(name,args);assert.match(text,/쓰는 중 하나 둘/);assert.match(text,/incomplete.{1,4}:true/);}
  }
  event(3,'완성한 답',{streamComplete:true});
  await wait(()=>peer.seen.includes('완성한 답'));
  assert.match(await peer.read(`/tasks/${task.id}/events`),/완성한 답/);
  const whole=await peer.tool('desk_read_message',{task_id:task.id,event_id:id});assert.match(whole,/완성한 답/);assert.doesNotMatch(whole,/incomplete/);
 }finally{for(const s of stops)s.abort();for(const s of servers)await stop(s);hub.dispose();store.database.close();rmSync(dir,{recursive:true,force:true});}
});

test('the shipped shared CLI starts without a model turn and accepts independently granted hub credentials',async()=>{
 const {spawn,execFile}=await import('node:child_process');const {promisify}=await import('node:util');const {readFileSync}=await import('node:fs');
 const run=promisify(execFile);const dir=mkdtempSync(join(tmpdir(),'desk-shared-cli-'));
 const port=await freePort();
 const script=new URL('../../hub/src/runner/shared.ts',import.meta.url).pathname;
 const env={...process.env,AGENT_DESK_UPDATE_SOCKET:'',AGENT_DESK_SHARED_DIR:dir,AGENT_DESK_SHARED_ADDRESS:'test@worker',AGENT_DESK_SHARED_PORT:String(port)};
 const processChild=spawn(process.execPath,[script],{env,stdio:['ignore','pipe','pipe']});let output='';processChild.stdout.on('data',b=>output+=b.toString());
 const exit=new Promise<void>(r=>processChild.once('exit',()=>r()));
 try{
  await wait(()=>output.includes('공유 러너:'));
  const tokens:string[]=[];
  for(const name of ['a','b']){
   const file=join(dir,name+'.token');const response=await run(process.execPath,[script,'grant',name,file],{env});
   tokens.push(readFileSync(file,'utf8').trim());assert.ok(!response.stdout.includes(tokens.at(-1)!));
  }
  const replies=await Promise.all(tokens.map(token=>fetch(`http://127.0.0.1:${port}/v1/identity`,{headers:{authorization:`Bearer ${token}`}}).then(r=>r.json() as Promise<any>)));
  assert.equal(replies[0].workspace_id,replies[1].workspace_id);
  const state=await fetch(`http://127.0.0.1:${port}/v1/read?path=/state`,{headers:{authorization:`Bearer ${tokens[0]}`,'x-workspace-id':replies[0].workspace_id}}).then(r=>r.json() as Promise<any>);
  assert.equal(state.tasks.length,0);assert.equal(state.runner.connected,true);
 }finally{processChild.kill('SIGTERM');await exit;rmSync(dir,{recursive:true,force:true});}
});

test('shared task creation defaults to auto and respects an explicit ask mode',()=>{
 const f=fixture();try{
  const peer=f.runtime.workspace.grant('api');
  const project=f.runtime.workspace.execute(peer.id,{id:randomUUID(),method:'POST',path:'/projects',body:{name:'standard',root_path:`shared@worker:${f.project}`}}).body;
  const auto=f.runtime.workspace.execute(peer.id,{id:randomUUID(),method:'POST',path:'/tasks',body:{project_id:project.id,prompt:'auto mode test'}});
  const ask=f.runtime.workspace.execute(peer.id,{id:randomUUID(),method:'POST',path:'/tasks',body:{project_id:project.id,prompt:'ask mode test',permission_mode:'default'}});
  assert.equal(auto.status,201);assert.equal(ask.status,201);
  f.runtime.exchange();assert.deepEqual(f.starts.map(start=>start.permissionMode),['auto','default']);
 }finally{f.close();}
});

test('a shared workspace restores a scheduled reply and executes it once without a connected gateway', (t) => {
 t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date('2026-11-18T07:40:00Z')});
 const f=fixture();
 let restarted:SharedRuntime|undefined;
 const resumed:StartOptions[]=[];
 try {
  const peer=f.runtime.workspace.grant('scheduling');
  const task=f.runtime.workspace.execute(peer.id,{id:randomUUID(),method:'POST',path:'/compose',body:{text:`@scheduled:shared@worker:${f.project} #codex initial`}}).body;
  f.runtime.exchange();f.finish('ready');
  const operation={id:randomUUID(),method:'POST',path:`/tasks/${task.id}/scheduled-replies`,
   body:{text:'continue',scheduled_at:new Date(Date.now()+2000).toISOString()}};
  const receipt=f.runtime.workspace.execute(peer.id,operation);
  assert.equal(receipt.status,202);
  assert.deepEqual(f.runtime.workspace.execute(peer.id,operation),receipt);
  f.runtime.close();
  t.mock.timers.tick(3000);
  restarted=new SharedRuntime(join(f.dir,'runner'),'shared@worker',{start:o=>{
   resumed.push(o);
   return {send:()=>{},close:()=>{},resolveApproval:()=>{},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{}};
  }});
  t.mock.timers.tick(1);restarted.exchange();
  assert.equal(resumed.length,1);
  assert.equal(resumed[0].resume,'fixture');assert.equal(resumed[0].prompt,'continue');
  assert.deepEqual(restarted.workspace.execute(peer.id,operation),receipt);
  t.mock.timers.tick(5000);restarted.exchange();
  assert.equal(resumed.length,1);
  assert.deepEqual(restarted.hub.store.scheduledReplies(task.id),[]);
 }finally{restarted?.close();f.close();}
});

test('a gateway forwards its scheduled reply after the due time without falling back to regular send', async (t) => {
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-18T07:40:00Z')});
 const f=fixture();
 const runner=f.runtime.workspace.server();
 const runnerUrl=await listen(runner);
 const store=new Store(':memory:');
 const links=new WorkspaceLinks(store);
 try {
  const peer=f.runtime.workspace.grant('delayed schedule');
  const link=await links.attach({name:'worker',url:runnerUrl,token:peer.token});
  const task=f.runtime.workspace.execute(peer.id,{id:randomUUID(),method:'POST',path:'/compose',body:{text:`@scheduled:shared@worker:${f.project} #codex initial`}}).body;
  f.runtime.exchange();f.finish('ready');
  const scheduled_at=new Date(Date.now()+2000).toISOString();
  const session_id=f.runtime.hub.store.latestSession(task.id)!.id;
  const op={id:randomUUID(),method:'POST',path:`/tasks/${task.id}/scheduled-replies`,body:{text:'continue',scheduled_at,session_id}};
  assert.throws(()=>links.enqueue(link.id,{ ...op,path:`/tasks/${task.id}/messages`,body:{text:'#now\n#later {+2m} continue'} }),/스레드 입력창에서 전송을 예약/);
  links.enqueue(link.id,op);
  assert.equal(f.runtime.hub.store.scheduledReplies(task.id).length,0);
  t.mock.timers.tick(3000);
  await links.flush(link.id);
  assert.equal(f.runtime.hub.store.scheduledReplies(task.id).length,1);
  // A new exchange uses the runner's current engine snapshot.
  t.mock.timers.tick(5000);f.runtime.exchange();
  assert.deepEqual(f.sends,['continue']);
  links.enqueue(link.id,op);await links.flush(link.id);
  f.runtime.exchange();
  assert.deepEqual(f.sends,['continue']);
  assert.throws(()=>links.enqueue(link.id,{...op,id:randomUUID()}),/시각이 지났습니다/);
 } finally {
  await links.close();store.database.close();await stop(runner);f.close();
 }
});

test('shutdown leaves an undispatched start for exactly one execution after runtime restart',()=>{
 const f=fixture();let restarted:SharedRuntime|undefined;let starts=0,closes=0;
 try{
  const peer=f.runtime.workspace.grant('shutdown');
  const op={id:randomUUID(),method:'POST',path:'/compose',body:{text:`@pending:shared@worker:${f.project} #claude restart safely`}};
  f.runtime.workspace.execute(peer.id,op);
  assert.equal(f.starts.length,0);
  f.runtime.close();f.runtime.exchange();f.runtime.close();
  assert.equal(f.starts.length,0);assert.equal(f.runtime.agent.runner.snapshot().length,0);
  restarted=new SharedRuntime(join(f.dir,'runner'),'shared@worker',{start:o=>{
   starts++;o.emit({type:'busy',sessionId:o.sessionId,busy:true});
   return {send:()=>{},close:()=>{closes++;},resolveApproval:()=>{},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{}};
  }});
  assert.equal(starts,1);
  restarted.workspace.execute(peer.id,op);restarted.exchange();assert.equal(starts,1);
  restarted.close();assert.equal(closes,1);assert.equal(restarted.agent.runner.snapshot().length,0);
 }finally{restarted?.close();f.close();}
});

// Pi targets local LM Studio; HTTP shared runners do not advertise this engine.
for (const engine of ENGINES.filter(e=>e!=='pi')) test(`${engine}: runtime restart reports interrupted turn and resumes queued input once in order`,()=>{
 const f=fixture();let restarted:SharedRuntime|undefined;
 const resumed:StartOptions[]=[],sent:string[]=[];
 try{
  const peer=f.runtime.workspace.grant('restart');
  const execute=(path:string,body:Record<string,unknown>)=>f.runtime.workspace.execute(peer.id,{id:randomUUID(),method:'POST',path,body});
  const task=execute('/compose',{text:`@restart:shared@worker:${f.project} #${engine} interrupted-current-turn`}).body;
  f.runtime.exchange();
  execute(`/tasks/${task.id}/messages`,{text:'queued-first'});
  execute(`/tasks/${task.id}/messages`,{text:'queued-second'});
  assert.deepEqual(f.runtime.hub.store.queued().map(q=>q.text),['queued-first','queued-second']);
  f.runtime.close();
  restarted=new SharedRuntime(join(f.dir,'runner'),'shared@worker',{start:o=>{
   resumed.push(o);o.emit({type:'busy',sessionId:o.sessionId,busy:true});
   return {send:text=>{sent.push(text);o.emit({type:'busy',sessionId:o.sessionId,busy:true});},close:()=>{},resolveApproval:()=>{},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{}};
  }});
  assert.equal(restarted.hub.store.latestSession(task.id)!.engine,engine);
  assert.equal(resumed.length,1);assert.equal(resumed[0].prompt,'queued-first');assert.equal(resumed[0].resume,'fixture');
  assert.deepEqual(restarted.hub.store.queued().map(q=>q.text),['queued-second']);
  const statuses=restarted.hub.store.listEvents(task.id).filter(e=>e.kind==='status').map(e=>e.payload as {state?:string;detail?:{reason?:string}});
  assert.ok(statuses.some(p=>p.state==='error'&&p.detail?.reason==='runner_shutdown'));
  assert.ok(!statuses.some(p=>p.state==='queue_dropped'));
  restarted.exchange();assert.equal(resumed.length,1);assert.deepEqual(sent,[]);
  resumed[0].emit({type:'busy',sessionId:resumed[0].sessionId,busy:false});restarted.exchange();
  assert.deepEqual(sent,['queued-second']);assert.equal(restarted.hub.store.queued().length,0);
  restarted.exchange();assert.equal(resumed.length,1);assert.deepEqual(sent,['queued-second']);
  assert.equal(f.starts.length,1);assert.equal(f.starts[0].prompt,'interrupted-current-turn');
 }finally{restarted?.close();f.close();}
});

test('failed runtime initialization releases its workspace lease for a corrected retry',()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-workspace-init-'));let runtime:SharedRuntime|undefined;
 try{
  assert.throws(()=>new SharedRuntime(dir,'invalid/address'),/호스트/);
  runtime=new SharedRuntime(dir,'shared@worker');
  assert.equal(runtime.hub.remotes.list()[0].address,'shared@worker');
 }finally{runtime?.close();rmSync(dir,{recursive:true,force:true});}
});

test('pending delivery limit counts UTF-8 bytes for Korean input',async()=>{
 const f=fixture(),server=f.runtime.workspace.server(),url=await listen(server);
 const store=new Store(join(f.dir,'gateway.db')),links=new WorkspaceLinks(store);
 try{
  const peer=f.runtime.workspace.grant('limit'),link=await links.attach({name:'runner',url,token:peer.token});
  const make=()=>({id:randomUUID(),method:'POST',path:'/compose',body:{text:'가'.repeat(21000)}});
  let accepted=0;
  while(accepted<1000) {try{links.enqueue(link.id,make());accepted++;}catch(e:any){assert.equal(e.status,429);break;}}
  const rejected=make();assert.throws(()=>links.enqueue(link.id,rejected),(e:any)=>e.status===429);
  const row=store.database.prepare('SELECT count(*) n,sum(length(CAST(payload AS BLOB))) bytes FROM workspace_delivery').get() as {n:number;bytes:number};
  assert.equal(row.n,accepted);assert.ok(accepted>500&&accepted<1000);assert.ok(row.bytes<=32*1024*1024);
  assert.ok(row.bytes+Buffer.byteLength(JSON.stringify(rejected))>32*1024*1024);
 }finally{await links.close();store.database.close();await stop(server);f.close();}
});

test('revoking a peer while its request body is arriving prevents the operation',async()=>{
 const f=fixture(),server=f.runtime.workspace.server(),url=await listen(server);
 try{
  const peer=f.runtime.workspace.grant('slow-body');
  const payload=JSON.stringify({id:randomUUID(),method:'POST',path:'/projects',body:{name:'revoked',root_path:`shared@worker:${f.project}`}});
  const received=new Promise<void>(resolve=>server.once('request',()=>resolve()));
  let req:ReturnType<typeof request>;
  const response=new Promise<{status:number;body:any}>((resolve,reject)=>{
   req=request(url+'/v1/operation',{method:'POST',headers:{authorization:`Bearer ${peer.token}`,'x-workspace-id':f.runtime.workspace.id,'content-type':'application/json'}},res=>{
    let body='';res.on('data',chunk=>body+=chunk);res.on('end',()=>resolve({status:res.statusCode!,body:JSON.parse(body)}));res.on('error',reject);
   });req.on('error',reject);req.write(payload.slice(0,20));
  });
  await received;f.runtime.workspace.revoke(peer.id);req!.end(payload.slice(20));
  assert.equal((await response).status,401);assert.equal(f.runtime.hub.store.listProjects().length,0);
  assert.equal(f.runtime.hub.store.database.prepare('SELECT count(*) n FROM workspace_receipt').get()!.n,0);
 }finally{await stop(server);f.close();}
});

test('workspace mismatch preserves queued input until recovery while business conflicts finish',async()=>{
 const f=fixture(),server=f.runtime.workspace.server(),url=await listen(server);
 const store=new Store(join(f.dir,'gateway.db')),links=new WorkspaceLinks(store);
 try{
  const peer=f.runtime.workspace.grant('identity'),link=await links.attach({name:'runner',url,token:peer.token});
  const original={id:randomUUID(),method:'POST',path:'/projects',body:{name:'original',root_path:`shared@worker:${f.project}`}};
  f.runtime.workspace.execute(peer.id,original);
  links.enqueue(link.id,{...original,body:{...original.body,name:'conflicting'}});
  links.enqueue(link.id,{...original,id:randomUUID(),body:{...original.body,name:'after recovery'}});
  store.database.prepare('UPDATE workspace_link SET workspace_id=? WHERE id=?').run('wrong',link.id);
  const response=await fetch(url+'/v1/read?path=/state',{headers:{authorization:`Bearer ${peer.token}`,'x-workspace-id':'wrong'}});
  assert.equal(response.status,409);assert.equal((await response.json() as any).code,'workspace_mismatch');
  await links.flush(link.id);assert.equal(links.list()[0].pending,2);assert.equal(f.runtime.hub.store.listProjects().length,1);
  store.database.prepare('UPDATE workspace_link SET workspace_id=? WHERE id=?').run(f.runtime.workspace.id,link.id);
  await links.flush(link.id);assert.equal(links.list()[0].pending,0);
  assert.equal(links.deliveries(link.id).find(d=>d.id===original.id)!.status,409);
  assert.equal(f.runtime.hub.store.listProjects().length,2);
 }finally{await links.close();store.database.close();await stop(server);f.close();}
});


test('workspace view indices survive restarts without consuming sequence numbers and are never reused',async()=>{
 const store=new Store(':memory:');let links=new WorkspaceLinks(store);
 try {
   store.database.prepare('INSERT INTO workspace_link VALUES(?,?,?,?,?)').run('a','a','http://localhost/','wa','secret');
   for(let i=0;i<10;i++){await links.close();links=new WorkspaceLinks(store);assert.equal(links.list()[0].view_index,1);}
   store.database.prepare('INSERT INTO workspace_link VALUES(?,?,?,?,?)').run('b','b','http://localhost/','wb','secret');
   await links.close();links=new WorkspaceLinks(store);assert.equal(links.list().find(l=>l.id==='b')!.view_index,2);
   links.remove('a');store.database.prepare('INSERT INTO workspace_link VALUES(?,?,?,?,?)').run('c','c','http://localhost/','wc','secret');
   await links.close();links=new WorkspaceLinks(store);assert.equal(links.list().find(l=>l.id==='c')!.view_index,3);
 }finally{await links.close();store.database.close();}
});


test('delivery drains requests accepted during an in-flight operation without the retry timer', async()=>{
 const f=fixture(),store=new Store(join(f.dir,'drain.db')),links=new WorkspaceLinks(store);
 let release:()=>void=()=>{};
 const barrier=new Promise<void>(resolve=>{release=resolve;});
 let entered:()=>void=()=>{};
 const started=new Promise<void>(resolve=>{entered=resolve;});
 const attempted:string[]=[];
 try {
  store.database.prepare('INSERT INTO workspace_link VALUES(?,?,?,?,?)').run('test','test','http://localhost/','workspace','hidden');
  (links as any).request=async(_link:unknown,_path:string,init:RequestInit)=>{
   const op=JSON.parse(init.body as string);attempted.push(op.id);
   if(attempted.length===1){entered();await barrier;}
   return {status:200,body:{ok:true}};
  };
  const first={id:randomUUID(),method:'POST',path:'/compose',body:{text:'first'}};
  const second={...first,id:randomUUID(),body:{text:'second'}};
  links.enqueue('test',first);const flushing=links.flush('test');await started;
  links.enqueue('test',second);const joined=links.flush('test');release();
  await Promise.all([flushing,joined]);
  assert.deepEqual(attempted,[first.id,second.id]);
  assert.equal(store.database.prepare('SELECT count(*) n FROM workspace_delivery WHERE status IS NULL').get()!.n,0);
  const stats=store.database.prepare('SELECT attempts,failure FROM workspace_delivery_attempt WHERE id=?').get(second.id)!;
  assert.equal(stats.attempts,1);assert.equal(stats.failure,null);
  const third={...first,id:randomUUID()};links.enqueue('test',third);
  (links as any).request=async()=>{throw new TypeError('sensitive details must not be stored');};
  await links.flush('test');
  assert.equal(store.database.prepare('SELECT failure FROM workspace_delivery_attempt WHERE id=?').get(third.id)!.failure,'TypeError');
 } finally {release();await links.close();store.database.close();f.close();}
});


test('a read that cannot reach its workspace answers 503 and logs one short line until it recovers',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-read-errors-')),store=new Store(':memory:'),links=new WorkspaceLinks(store);
  const hub=new Hub(store,{skills:new SkillStore(join(dir,'skills')),runner:()=>({connected:false,id:null,engines:new Set(),has:()=>false,handle:()=>{throw Error('unexpected');}})});
  let mode:'drop'|'files'|'cut'|'ok'|'invalid'|'hold'='drop';
  const operations:string[]=[];
  let held=0;
  const far=createServer(async(req,res)=>{
    if(req.url==='/v1/operation'){let raw='';for await(const part of req)raw+=part;operations.push(JSON.parse(raw).id);}
    if(mode==='drop'||mode==='files'&&req.url!=='/v1/identity')return void(req.socket as Socket).resetAndDestroy();
    if(mode==='hold')return void held++;
    res.writeHead(200,{'content-type':'application/json',...(mode==='cut'&&{'content-length':'100'})});
    if(mode==='cut'){res.write('{');return void setTimeout(()=>req.socket.destroy(),20);}
    res.end(mode==='invalid'?'not json':'{"tasks":[],"capabilities":{"file_path":1,"file_preview":1}}');
  });
  const server=createHttpServer(hub,new Access(join(dir,'token'),4317),join(dir,'uploads'),{workspaces:links});
  const logged:unknown[][]=[];
  t.mock.method(console,'error',(...args:unknown[])=>{logged.push(args);});
  try {
    store.database.prepare('INSERT INTO workspace_link(id,name,url,workspace_id,token) VALUES(?,?,?,?,?)').run('far','private-name',await listen(far),'remote','secret-token');
    const base=await listen(server)+'/api/workspaces/far';
    const get=async(path:string)=>{const res=await fetch(base+path);return [res.status,(await res.json()).error];};
    const lost=[503,'작업공간에 연결하지 못했습니다'];
    assert.deepEqual(await get('/state'),lost);
    assert.deepEqual(await get('/state'),lost);
    assert.equal(logged.length,1,'a workspace that stays away is logged once');
    assert.match(String(logged[0]),/^작업공간 연결 실패: far GET \/state [A-Z_]+$/);
    assert.deepEqual(await get('/tasks/private-task/events?q=private-search'),lost);
    assert.match(String(logged[1]),/^작업공간 연결 실패: far GET \/tasks\/:id\/events [A-Z_]+$/,'no IDs, search words, name or token');
    await assert.rejects(links.documentPath('far','private-task','private.md'),{status:503});
    await assert.rejects(links.previewFile('far','private-task','private.md',undefined,async()=>''),{status:503});
    await assert.rejects(links.trustedCall('far','/v1/code-view',{}),{status:503});
    await assert.rejects(links.trustedCall('far','/v1/broker/test',{}),TypeError,'other calls keep their own error handling');
    assert.deepEqual(logged.slice(2).map(args=>String(args[0]).split(' ')[4]),['identity','code-view']);

    logged.length=0;mode='files';
    for(let n=0;n<2;n++){
      await assert.rejects(links.documentPath('far','private-task','private.md'),{status:503});
      await assert.rejects(links.previewFile('far','private-task','private.md',undefined,async()=>''),{status:503});
    }
    assert.deepEqual(logged.map(args=>String(args[0]).split(' ')[4]),['file-path','file'],'a good identity reply does not repeat the line');

    logged.length=0;mode='ok';assert.equal((await get('/state'))[0],200);
    mode='cut';assert.deepEqual(await get('/state'),lost,'a reply cut short is a lost connection too');
    assert.equal(logged.length,1,'a new failure after a recovery is logged again');

    logged.length=0;mode='ok';assert.equal((await get('/state'))[0],200);
    mode='hold';
    const controller=new AbortController(),canceled=links.read('far','/state',undefined,controller.signal);
    await wait(()=>held===1);controller.abort();
    await assert.rejects(canceled,{name:'AbortError'});
    assert.equal(logged.length,0,'a canceled read is not a lost connection');
    await assert.rejects(links.read('far','/state',50),{status:503});
    assert.equal(String(logged[0]),'작업공간 연결 실패: far GET /state TIMEOUT');

    logged.length=0;mode='invalid';
    assert.equal((await get('/state'))[0],500);
    assert.ok(logged[0][0] instanceof SyntaxError,'an unexpected error keeps its stack');

    logged.length=0;mode='drop';
    const id=randomUUID();
    const send=()=>fetch(base+'/tasks/one/messages',{method:'POST',headers:{'content-type':'application/json','x-desk-operation-id':id},body:'{"text":"hi"}'});
    const pending=await send();
    assert.equal(pending.status,202);assert.equal((await pending.json()).shared_pending,true);
    mode='ok';await links.flush('far');
    assert.equal((await send()).status,200);
    assert.ok(operations.length>=2&&operations.every(sent=>sent===id),'the change is sent again under the same ID');
    assert.equal(logged.length,0);
  } finally {
    await links.close();await stop(server);await stop(far);hub.dispose();store.database.close();rmSync(dir,{recursive:true,force:true});
  }
});

test('code view reads on the owning shared runner through the authenticated gateway',async()=>{
 const f=fixture(),authority=f.runtime.workspace.server();const origin=await listen(authority);
 const peer=f.runtime.workspace.grant('code-test');
 const store=new Store(':memory:'),hub=new Hub(store,{skills:new SkillStore(join(f.dir,'code-skills')),
   runner:()=>({connected:false,id:null,engines:new Set(),has:()=>false,handle:()=>{throw Error('unexpected run');}})});
 const links=new WorkspaceLinks(store);
 const server=createHttpServer(hub,new Access(join(f.dir,'code-access'),4317),join(f.dir,'code-uploads'),{workspaces:links});
 try {
   execFileSync('git',['-C',f.project,'init'],{stdio:'pipe'});writeFileSync(join(f.project,'hello.ts'),'const greeting = "hello";\n');
   const link=await links.attach({name:'runner',url:origin,token:peer.token});
   const task=f.runtime.workspace.execute(peer.id,{id:randomUUID(),method:'POST',path:'/compose',body:{text:`@file:shared@worker:${f.project} #claude read code`}}).body;
   const gateway=await listen(server);
   const result=await fetch(gateway+'/api/code-view',{method:'POST',headers:{'content-type':'application/json'},
     body:JSON.stringify({source:link.id,task_id:task.id,path:'hello.ts'})});
   assert.equal(result.status,200);assert.match((await result.json() as any).diff,/const greeting/);
   writeFileSync(join(f.project,'LICENSE'),'remote workspace license');
   const browse = async (input:Record<string,unknown>) => {
     const response=await fetch(gateway+'/api/code-view',{method:'POST',headers:{'content-type':'application/json'},
       body:JSON.stringify({source:link.id,task_id:task.id,browseFiles:true,...input})});
     assert.equal(response.status,200);
     return await response.json() as import('../../shared/code-view.ts').CodeViewResult;
   };
   const listing=await browse({directory:''});
   assert.ok(listing.files.some(file=>file.path==='LICENSE'));
   assert.equal((await browse({path:'LICENSE'})).source,'remote workspace license');
   assert.equal((await fetch(origin+'/v1/code-view',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({task_id:task.id})})).status,401);
 }finally{await stop(server);await stop(authority);await links.close();hub.dispose();store.database.close();f.close();}
});

test('aborted interactive POST must revoke its unreturned script capability',{timeout:15_000},async t=>{
 const f=fixture(),runner=f.runtime.workspace.server(),runnerUrl=await listen(runner);
 const store=new Store(join(f.dir,'preview-gateway.db')),links=new WorkspaceLinks(store);
 const hub=new Hub(store,{skills:new SkillStore(join(f.dir,'preview-skills')),runner:()=>({connected:true,id:'gateway',engines:new Set(),has:()=>false,handle:()=>{throw Error('unexpected execution');}})});
 const access=new Access(join(f.dir,'preview-access-token'),4317);
 const server=createHttpServer(hub,access,join(f.dir,'uploads'),{workspaces:links});
 const url=await listen(server);
 try {
  const peer=f.runtime.workspace.grant('preview');const source=await links.attach({name:'runner',url:runnerUrl,token:peer.token});
  const task=f.runtime.workspace.execute(peer.id,{id:randomUUID(),method:'POST',path:'/compose',body:{text:`@preview:shared@worker:${f.project} #claude view`}}).body;
  writeFileSync(join(f.project,'report.html'),'<script>window.ran=true</script>');
  const initial=await fetch(url+'/api/preview',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({source:source.id,task_id:task.id,href:'report.html'})});
  assert.equal(initial.status,200);
  const html=await initial.json() as {url:string;scriptVersion:string};
  const activation={id:html.url.split('/')[2],version:html.scriptVersion};
  const originalInteractive=DocumentPreviews.prototype.interactive;
  const minted=Promise.withResolvers<{url:string}>();
  const finishActivation=Promise.withResolvers<void>();
  const returned=Promise.withResolvers<void>();
  t.mock.method(DocumentPreviews.prototype,'interactive',async function(this:DocumentPreviews,...args:Parameters<DocumentPreviews['interactive']>){
    const result=await originalInteractive.apply(this,args);
    minted.resolve(result);
    await finishActivation.promise;
    returned.resolve();
    return result;
  });
  const disconnected=Promise.withResolvers<void>();
  server.once('request',(_req,res)=>res.once('close',()=>disconnected.resolve()));
  const aborted=request(url+'/api/preview/interactive',{method:'POST',headers:{'content-type':'application/json'}});
  aborted.on('error',()=>{});
  aborted.end(JSON.stringify(activation));
  const leaked=await minted.promise;
  aborted.destroy();await disconnected.promise;
  finishActivation.resolve();await returned.promise;await new Promise<void>(resolve=>setImmediate(resolve));
  const stillLive=await fetch(url+leaked.url);
  assert.equal(stillLive.status,404,'an aborted activation must release the capability that the client never received');
 } finally {await stop(server);await links.close();hub.remotes.close();store.database.close();await stop(runner);f.close();}
});


test('transient shared operation responses remain pending and retry with the same identity', async () => {
  for (const status of [408,425,429]) {
    const store=new Store(':memory:'),links=new WorkspaceLinks(store);
    try {
      store.database.prepare('INSERT INTO workspace_link VALUES(?,?,?,?,?)').run('retry','retry','http://localhost/','workspace','token');
      let limited=true;const sent:string[]=[];
      (links as any).request=async (_link:unknown,path:string,init:any)=>{
        if(path==='/v1/identity')return {status:200,body:{capabilities:{}}};
        if(path==='/v1/operation'){sent.push(JSON.parse(init.body).id);return limited?{status,body:{error:'temporary'}}:{status:200,body:{ok:true}};}
        return {status:404,body:{code:'receipt_not_found'}};
      };
      const op={id:randomUUID(),method:'POST' as const,path:'/projects',body:{name:'retry',root_path:'/tmp'}};
      links.enqueue('retry',op);await links.flush('retry');
      assert.equal(links.deliveries('retry')[0].status,null);
      limited=false;await links.flush('retry');
      assert.deepEqual(sent,[op.id,op.id]);
      assert.deepEqual(links.deliveries('retry'),[]);
      assert.equal((store.database.prepare('SELECT status FROM workspace_delivery WHERE id=?').get(op.id) as {status:number}).status,200);
    } finally {await links.close();store.database.close();}
  }
});


test('transient legacy receipts never become a completed gateway operation', async () => {
  for (const status of [408,425,429]) {
    const store=new Store(':memory:'),links=new WorkspaceLinks(store);
    try {
      store.database.prepare('INSERT INTO workspace_link VALUES(?,?,?,?,?)').run('retry','retry','http://localhost/','workspace','token');
      (links as any).request=async (_link:unknown,path:string)=>path==='/v1/identity'
        ? {status:200,body:{capabilities:{}}} : {status:200,body:{status,body:{error:'old transient'}}};
      const op={id:randomUUID(),method:'POST' as const,path:'/tasks/task/messages',body:{text:'code',code_review:true}};
      links.enqueue('retry',op);await links.flush('retry');
      const result=store.database.prepare('SELECT status,result FROM workspace_delivery WHERE id=?').get(op.id) as {status:number;result:string};
      assert.equal(result.status,409);
      assert.equal(JSON.parse(result.result).code,'unsupported_feature');
    } finally {await links.close();store.database.close();}
  }
});

test('gateway and authority reject oversized or overnested new input before queueing',async()=>{
 const store=new Store(':memory:'),links=new WorkspaceLinks(store),f=fixture();
 try {
  store.database.prepare('INSERT INTO workspace_link VALUES(?,?,?,?,?)').run('origin','origin','http://localhost/','workspace','hidden');
  const peer=f.runtime.workspace.grant('limits');
  for(const path of ['/compose','/tasks','/tasks/x/messages','/tasks/x/async-answers','/tasks/x/scheduled-replies','/channels/x/messages'])
  for(const text of ['a'.repeat(65537),'\r\n'.repeat(32768)+'#auto','> '.repeat(33)+'#auto']) {
   const op={id:randomUUID(),method:'POST',path,body:{text,prompt:text,scheduled_at:Date.now()+60000}};
   assert.throws(()=>links.enqueue('origin',op),{status:400},path);
   assert.throws(()=>f.runtime.workspace.execute(peer.id,op),{status:400},path);
  }
  assert.equal((store.database.prepare('SELECT count(*) n FROM workspace_delivery').get() as any).n,0);
  assert.equal(f.starts.length,0);
 }finally{await links.close();store.database.close();f.close();}
});

test('legacy oversized delivery settles without blocking following work or replacing an existing receipt',async()=>{
 const f=fixture(),server=f.runtime.workspace.server(),url=await listen(server);
 const store=new Store(':memory:'),links=new WorkspaceLinks(store);
 try {
  const peer=f.runtime.workspace.grant('legacy-limit'),link=await links.attach({name:'runner',url,token:peer.token});
  for(const alreadyAccepted of [false,true]) {
   const op={id:randomUUID(),method:'POST',path:'/compose',body:{text:`@legacy:shared@worker:${f.project} #claude hello`}};
   const prior=alreadyAccepted?f.runtime.workspace.execute(peer.id,op):undefined;
   links.enqueue(link.id,op);
   const payload=JSON.parse((store.database.prepare('SELECT payload FROM workspace_delivery WHERE id=?').get(op.id) as any).payload);
   payload.body.text='a'.repeat(65537);
   store.database.prepare('UPDATE workspace_delivery SET payload=? WHERE id=?').run(JSON.stringify(payload),op.id);
   const following={id:randomUUID(),method:'POST',path:'/projects',body:{name:'after-'+op.id,root_path:f.project}};
   links.enqueue(link.id,following);await links.flush(link.id);
   const result=(id:string)=>store.database.prepare('SELECT status,result FROM workspace_delivery WHERE id=?').get(id) as {status:number;result:string};
   assert.equal(result(op.id).status,prior?.status??400);
   if(prior)assert.deepEqual(JSON.parse(result(op.id).result),prior.body);
   assert.equal(result(following.id).status,201);
  }
 }finally{await links.close();store.database.close();await stop(server);f.close();}
});

test('shared Whitelist GET PUT authenticates, rolls back incomplete grants, and replays atomic approval once',async()=>{
 const f=fixture(),authority=f.runtime.workspace.server(),url=await listen(authority);
 const peer=f.runtime.workspace.grant('whitelist-owner');
 const headers={'content-type':'application/json',authorization:`Bearer ${peer.token}`,'x-workspace-id':f.runtime.workspace.id};
 const execute=(method:string,path:string,body:Record<string,unknown>,id=randomUUID())=>fetch(url+'/v1/operation',{method:'POST',headers,body:JSON.stringify({id,method,path,body})});
 try{
  const created=await execute('POST','/compose',{text:`@whitelist:shared@worker:${f.project} #claude #ask initial`});assert.equal(created.status,201);
  const task=await created.json() as any;f.runtime.exchange();
  const path=`/tasks/${task.id}/permission-rules`,readUrl=url+'/v1/read?path='+encodeURIComponent(path);
  assert.equal((await fetch(readUrl)).status,401);
  assert.equal((await fetch(readUrl,{headers:{...headers,'x-workspace-id':'wrong'}})).status,409);
  const read=async()=>{const response=await fetch(readUrl,{headers});assert.equal(response.status,200);return await response.json() as any;};
  const initial=await read();assert.deepEqual(initial.items,[]);
  const rule={id:'shared-rule',scope:'thread',scopeId:task.id,engines:'*',kind:'command',runnerId:initial.runnerId,target:'git status',match:'exact',cwd:f.project};
  const start=f.starts[0];
  const ask=(id:string)=>{start.emit({type:'approval_request',sessionId:start.sessionId,approvalId:id,toolName:'Bash',input:{command:'git status'},permission:{version:1,engine:'claude',method:'claude.Bash',supported:true,kind:'command',lifetime:'once',cwd:f.project,command:['git','status']}});f.runtime.exchange();};
  ask('shared-request');ask('other-pending');
  const failed=await execute('PUT',path,{rules:{...initial,items:[{...rule,target:'git diff'}]},approvalId:'shared-request'});
  assert.equal(failed.status,400);assert.deepEqual((await read()).items,[]);f.runtime.exchange();assert.deepEqual(f.approved,[]);
  const operationId=randomUUID(),body={rules:{...initial,items:[rule]},approvalId:'shared-request'};
  const saved=await execute('PUT',path,body,operationId);assert.equal(saved.status,200);const result=await saved.json();
  f.runtime.exchange();assert.deepEqual(f.approved,['shared-request']);
  assert.equal(f.runtime.hub.store.getApproval('other-pending')?.status,'pending');
  assert.deepEqual(await (await execute('PUT',path,body,operationId)).json(),result);f.runtime.exchange();assert.deepEqual(f.approved,['shared-request']);
  const current=await read();assert.deepEqual(current.items,[rule]);
  assert.equal((await execute('PUT',path,{rules:{...initial,items:[]}})).status,409);
  const forbidden={...rule,id:'wrong-owner',scope:'thread',scopeId:'another-task'};
  assert.equal((await execute('PUT',path,{rules:{...current,items:[forbidden]}})).status,400);
  assert.deepEqual((await read()).items,[rule]);
  ask('later-request');f.runtime.exchange();assert.deepEqual(f.approved,['shared-request','later-request']);
 }finally{await stop(authority);f.close();}
});

test('shared raw tool input uses nonpersistent delivery and owner receipts across failure and restart',async()=>{
 const f=fixture(),authority=f.runtime.workspace.server(),url=await listen(authority);
 const peer=f.runtime.workspace.grant('private-input'),store=new Store(join(f.dir,'private-gateway.db'));let links=new WorkspaceLinks(store);
 const link=await links.attach({name:'private-input',url,token:peer.token});
 const gateway=createServer((req,res)=>{void links.proxy(link.id,req.url!,req,res).catch(error=>{res.writeHead(error.status??500,{'content-type':'application/json'}).end(JSON.stringify({error:error.message}));});});
 const gatewayUrl=await listen(gateway);
 try{
  const task=f.runtime.workspace.execute(peer.id,{id:randomUUID(),method:'POST',path:'/compose',body:{text:`@private:shared@worker:${f.project} #claude #ask original`}}).body;f.runtime.exchange();
  const path=`/tasks/${task.id}/permission-rules`,view=f.runtime.hub.permissionRules(task.id);
  const rule={id:'secret-rule',scope:'thread',scopeId:task.id,engines:'*',kind:'tool',runnerId:view.runnerId,target:'lookup',connection:'verified',match:'exact',input:{token:'never-persist-this-tool-input'}};
  const body={rules:{...view,items:[rule]}},id=randomUUID();
  const put=(body:unknown,operationId=id)=>fetch(gatewayUrl+path,{method:'PUT',headers:{'content-type':'application/json','x-desk-operation-id':operationId},body:JSON.stringify(body)});
  const assertPrivate=()=>{
   assert.equal((store.database.prepare('SELECT count(*) n FROM workspace_delivery').get() as any).n,0);
   for(const row of store.database.prepare('SELECT * FROM workspace_permission_direct').all())assert.equal(JSON.stringify(row).includes('never-persist'),false);
  };
  const original=(links as any).request.bind(links);let lost=true;
  (links as any).request=async(...args:any[])=>{const result=await original(...args);if(args[1]==='/v1/operation'&&lost){lost=false;throw Error('response lost after owner commit');}return result;};
  assert.equal((await put(body)).status,503);assertPrivate();
  const saved=f.runtime.hub.permissionRules(task.id);assert.equal(saved.items.length,1);assert.equal(saved.items[0].input,undefined);
  const ownerReceipt=f.runtime.hub.store.database.prepare('SELECT result FROM workspace_receipt WHERE id=?').get(id);assert.equal(JSON.stringify(ownerReceipt).includes('never-persist'),false);
  await links.close();links=new WorkspaceLinks(store);
  const replay=await put(body);assert.equal(replay.status,200);assert.deepEqual(await replay.json(),saved);assertPrivate();
  assert.equal((await put({rules:{...view,items:[{...rule,target:'different'}]}})).status,409);assertPrivate();
  const stale=await put(body,randomUUID());assert.equal(stale.status,409);assertPrivate();
  const invalid=await put({rules:{...saved,items:[{...rule,scopeId:'other-task'}]}},randomUUID());assert.equal(invalid.status,400);assertPrivate();
  const notReceived=randomUUID(),current=f.runtime.hub.permissionRules(task.id),newBody={rules:{...current,items:[{...rule,input:{token:'never-persist-retry'}}]}};
  const active=(links as any).request.bind(links);let offline=true;
  (links as any).request=(...args:any[])=>{if(offline)throw Error('offline before delivery');return active(...args);};
  assert.equal((await put(newBody,notReceived)).status,503);assertPrivate();offline=false;
  assert.equal((await put(newBody,notReceived)).status,200);assertPrivate();
  const digestOnly=f.runtime.hub.permissionRules(task.id);
  assert.equal((await put({rules:digestOnly},randomUUID())).status,200);
  assert.equal((store.database.prepare('SELECT count(*) n FROM workspace_delivery').get() as any).n,1,'digest-only writes keep existing durable delivery');
  assert.throws(()=>links.enqueue(link.id,{id:randomUUID(),method:'PUT',path,body}),/비영속/);
  const wider={rules:{...f.runtime.hub.permissionRules(task.id),items:[{...rule,match:'inputs'}]}};
  assert.equal((await put(wider,randomUUID())).status,200);
  assert.equal((store.database.prepare('SELECT count(*) n FROM workspace_delivery').get() as any).n,1,'unused broad-rule input also bypasses the queue');
  store.database.prepare('UPDATE workspace_link SET workspace_id=? WHERE id=?').run('wrong-owner',link.id);
  assert.equal((await put(wider,randomUUID())).status,409);
  store.database.prepare('UPDATE workspace_link SET workspace_id=? WHERE id=?').run(f.runtime.workspace.id,link.id);
  f.runtime.workspace.revoke(peer.id);assert.equal((await put(wider,randomUUID())).status,401);
  assert.equal(JSON.stringify(store.database.prepare('SELECT * FROM workspace_delivery').all()).includes('never-persist'),false);
  assert.equal(JSON.stringify(store.database.prepare('SELECT * FROM workspace_permission_direct').all()).includes('never-persist'),false);
 }finally{await stop(gateway);await links.close();store.database.close();await stop(authority);f.close();}
});

for (const delay of [4999,15000,145000]) test('shared repeat keeps its pause and cadence across restart, delay '+delay, t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date('2026-11-18T07:40:00Z')});
  const f=fixture();
  let restarted:SharedRuntime|undefined;
  const resumed:StartOptions[]=[];
  try {
    const peer=f.runtime.workspace.grant('repeat');
    const task=f.runtime.workspace.execute(peer.id,{id:randomUUID(),method:'POST',path:'/compose',
      body:{text:`@scheduled:shared@worker:${f.project} #codex initial`}}).body;
    f.runtime.exchange();f.finish('ready');
    const operation={id:randomUUID(),method:'POST',path:`/tasks/${task.id}/scheduled-replies`,
      body:{text:'check',scheduled_at:{at:new Date(Date.now()+60000).toISOString(),repeat:{every:'+1m',count:2}}}};
    const receipt=f.runtime.workspace.execute(peer.id,operation);
    assert.equal(receipt.status,202);
    const pause=(paused:boolean)=>({id:randomUUID(),method:'PUT',path:`/tasks/${task.id}/queue/${receipt.body.queued_id}`,body:{paused}});
    assert.equal(f.runtime.workspace.execute(peer.id,pause(true)).status,200);
    f.runtime.close();
    t.mock.timers.tick(90000);
    restarted=new SharedRuntime(join(f.dir,'runner'),'shared@worker',{start:o=>{
      resumed.push(o);
      return {send:()=>{},close:()=>{},resolveApproval:()=>{},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{}};
    }});
    assert.equal(restarted.hub.store.scheduledReplies(task.id)[0].repeat?.paused,true);
    assert.deepEqual(restarted.workspace.execute(peer.id,operation),receipt);
    assert.equal(restarted.workspace.execute(peer.id,pause(false)).status,200);
    t.mock.timers.tick(29999);restarted.exchange();
    assert.equal(resumed.length,0);
    t.mock.timers.tick(1+delay);restarted.exchange();
    assert.deepEqual(resumed.map(o=>o.prompt),['check']);
    const [series]=restarted.hub.store.scheduledReplies(task.id);
    assert.equal(series.repeat?.sent,1);
    assert.equal(series.scheduled_at,delay>=120000?'2026-11-18T07:45:00.000Z':'2026-11-18T07:43:00.000Z');
  } finally {restarted?.close();f.close();}
});

test('shared repeat now accepts a retried operation only once and preserves cadence',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:new Date('2026-11-18T07:40:00Z')});
  const f=fixture();
  try{
    const peer=f.runtime.workspace.grant('repeat');
    const task=f.runtime.workspace.execute(peer.id,{id:randomUUID(),method:'POST',path:'/compose',
      body:{text:`@scheduled:shared@worker:${f.project} #codex initial`}}).body;
    f.runtime.exchange();
    const op={id:randomUUID(),method:'POST',path:`/tasks/${task.id}/scheduled-replies`,
      body:{text:'inspect',scheduled_at:{at:'now',repeat:{every:'+1m',count:2}}}};
    const receipt=f.runtime.workspace.execute(peer.id,op);
    assert.equal(receipt.status,202);
    t.mock.timers.tick(3000);
    assert.deepEqual(f.runtime.workspace.execute(peer.id,op),receipt);
    const store=f.runtime.hub.store;
    assert.deepEqual(store.queued({taskId:task.id}).map(q=>q.text),['inspect']);
    assert.equal(store.scheduledReplies(task.id)[0].scheduled_at,'2026-11-18T07:41:00.000Z');
    assert.equal(store.scheduledReplies(task.id)[0].repeat?.sent,1);
  }finally{f.close();}
});
