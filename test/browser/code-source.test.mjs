import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmod,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DocumentPreviews} from '../../hub/src/document-previews.ts';
import {taskCodeView} from '../../hub/src/code-view.ts';
import {workspaceDocumentPath,workspaceFile} from '../../hub/src/shared-files.ts';
import {createServer} from 'node:http';
import {extname,resolve,sep} from 'node:path';
import {test} from 'node:test';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

// A post shows its task's color once the task has arrived; before that its files cannot be opened.
const READY='.group[style*="--pc"] ';
const dist=resolve(import.meta.dirname,'../../web/dist');
async function fixture(deleted=false, browse=false, context, quoteSeparator){
 const project=await realpath(await mkdtemp(join(tmpdir(),'desk-code-menu-'))),sourceHref=project+'/a.ts#L350';
 const data=interactionData(2,'short');
 data.data[9][1].payload.text=`[소스 열기](${sourceHref}) · [상대 위치](a.ts:350:1) · [설정 열기](${project}/settings.json)`;
 const bareFiles=['a_b.ts','1.ts','.env','한글.ts','My%20File.ts'];
 data.data[9][1].payload.text+=' '+bareFiles.map(name=>`[행 링크](${name}:2)`).join(' ');
 const source=Array.from({length:400},(_,index)=>quoteSeparator && index>=346 && index<=352 ? ['','  ','  first','','    last','\t',''][index-346] : `const value${index+1} = ${index+1};`).join(quoteSeparator??'\n')+(quoteSeparator==='\r'?'\r\n':quoteSeparator??'\n');
 await writeFile(join(project,'a.ts'),source);await writeFile(join(project,'settings.json'),'{"enabled":true}\n');
 const hub={cwdOf:()=>undefined,taskCwdOf:()=>undefined,store:{getTask:()=>({project_id:'p'}),getProject:()=>({root_path:project}),setting:()=>null}};
 const previews=new DocumentPreviews(async(_source,task,href,base,receive,approved)=>{
  const {file,stat,target}=await workspaceFile(hub,task,href,base,approved);
  try{return await receive(new Response(await file.readFile(),{headers:{'content-length':String(stat.size),'x-desk-filename':encodeURIComponent(target.path.split('/').at(-1))}}));}
  finally{await file.close();}
 });
 const base={root:project,githubRepo:'example/repo',head:'a'.repeat(40),files:[{path:'a.ts',status:'modified',additions:1,deletions:1}],branches:[{ref:'refs/heads/feat/account-menu',id:'b'.repeat(40)},{ref:'refs/heads/main',id:'a'.repeat(40)}],worktrees:[],commits:[{id:'e765797'.padEnd(40,'0'),subject:'GitHub 계정 메뉴'}]};
 const diff=quoteSeparator?'@@ -1,2 +1,3 @@\n+foo\n hi\n \n@@ -20,2 +21,3 @@\n \n+bar\n bye\n':'@@ -1,2 +1,2 @@\n-const value1 = 0;\n+const value1 = 1;\n const value2 = 2;\n';
 const calls=[],downloads=[],opens=[],finder={on:false};let origin;
 const server=createServer(async(req,res)=>{
  try{
   const url=new URL(req.url,origin);
   if(url.pathname.startsWith('/_preview/')){const [, ,id,...path]=url.pathname.split('/');await previews.serve(id,path.join('/'),res,origin);return;}
   if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return}
   if(url.pathname.startsWith('/api/')){
    let input={};if(req.method!=='GET'){let raw='';for await(const chunk of req)raw+=chunk;input=raw?JSON.parse(raw):{}}
    let body=data(url);
    if(url.pathname==='/api/state')body={...body,tasks:body.tasks.map(task=>({...task,cwd:project})),projects:body.projects.map(p=>({...p,root_path:project}))};
    if(url.pathname==='/api/tasks/t9/events')body={events:data.data[9],more:false};
    if(url.pathname==='/api/code-view'){
     calls.push(input);assert.equal(typeof input.source,'string','runner source must survive source-view options');
     body=browse?await taskCodeView(hub,{...input,openingContext:undefined}):deleted&&input.href?{...base,path:'a.ts',files:[{path:'a.ts',status:'deleted'}],line:350,diff:'@@ -1,400 +0,0 @@\n'+Array.from({length:400},(_,i)=>'-removed row '+(i+1)).join('\n')} :input.href?.endsWith('settings.json')?{root:project,head:null,git:false,files:[{path:'settings.json',status:'unchanged'}],path:'settings.json',source:'{"enabled":true}\n'}
      :input.href||input.sourceView?{...base,path:'a.ts',source,line:350}
      :input.path?{...base,path:'a.ts',diff}:base;
    }
    if(url.pathname==='/api/code-view'&&context){
      const opening={version:1,revision:'1',handle:'test-handle',mode:context.mode,worktree:project,...(context.mode==='commit'?{commit:'e765797'.padEnd(40,'0')}:context.mode==='pr'?{pr:'https://github.com/example/repo/pull/7',prRepositories:['fork/repo']}:{})};
      body=context.mode==='pr'&&input.openingContext?{root:project,head:null,files:[],opening}:{...base,...(opening.commit?{commit:opening.commit}:{}),path:'a.ts',diff,...(input.openingContext?{opening}:{})};
      if(input.openingContext&&context.notice)body.opening.notice=context.notice;
      if(input.openingContext&&context.partial)body.opening.partial=true;
      if(input.openingContext&&context.reason)body.opening.reason=context.reason;
      if(input.openingContext&&context.evidence)body.opening.evidence=context.evidence;
    }
    if(context&&url.pathname==='/api/github/accounts')body={accounts:[{login:'test',active:true,valid:true}],environmentToken:false};
    if(context&&url.pathname==='/api/github/diff'){context.diffRequests??=[];context.diffRequests.push(input);}
    if(context&&url.pathname==='/api/github/diff')body={diff:'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n'+diff};
    if(context?.render&&url.pathname==='/api/github/diff')body={diff:'diff --git a/guide.md b/guide.md\nindex aaaaaaa..bbbbbbb 100644\n--- a/guide.md\n+++ b/guide.md\n@@ -1 +1 @@\n-old\n+selected\n',renderId:'version-1'};
    if(context?.render&&url.pathname==='/api/github/render'){
     context.renderRequest=input;body={href:await previews.snapshot(input.source,input.task_id,'guide.md',Buffer.from('# selected PR'),()=>true)};
    }
    if(url.pathname==='/api/code-render'){
     const value=await taskCodeView(hub,{...input,renderFile:true});
     body={href:await previews.snapshot(input.source,input.task_id,value.rendered.name,Buffer.from(value.rendered.base64,'base64'),()=>true)};
    }
    if(url.pathname==='/api/file-path')body={path:await workspaceDocumentPath(hub,url.searchParams.get('task_id'),url.searchParams.get('href')),...(finder.on&&{canReveal:true})};
    if(url.pathname==='/api/file-download'){
     const href=url.searchParams.get('href'),value=await workspaceFile(hub,url.searchParams.get('task_id'),href);downloads.push(href);
     try{res.writeHead(200,{'content-type':'application/octet-stream'});res.end(await value.file.readFile());}finally{await value.file.close();}return;
    }
    if(url.pathname==='/api/open')opens.push(input);
    if(url.pathname==='/api/preview'&&(browse||context?.render)){
     if(req.method==='POST')body=await previews.prepare(input.source,input.task_id,input.href,input.refresh===true,()=>true);
     if(req.method==='PUT'){previews.renew(input.id);body={ok:true};}
     if(req.method==='DELETE'){await previews.release(input.id);body={ok:true};}
    }else if(url.pathname==='/api/preview'&&req.method==='POST')body={kind:'markdown',name:'guide.md',url:'/_preview/guide/guide.md',text:'[문서 안 코드](a.ts#L350)'};
    if(url.pathname==='/api/prompt-templates')body={revision:'initial',items:[]};
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(body??{}));return;
   }
   const path=resolve(dist,'.'+(url.pathname==='/'?'/index.html':url.pathname));
   if(!path.startsWith(dist+sep))throw Error('path');
   res.writeHead(200,{'content-type':({'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css'})[extname(path)]??'application/octet-stream'});res.end(await readFile(path));
  }catch(error){
   if(res.headersSent){
    if(res.destroyed && (error.code==='ERR_STREAM_PREMATURE_CLOSE'||error.code==='ECONNRESET'))return;
    throw error;
   }
   res.writeHead(error.status??500,{'content-type':'application/json'});res.end(JSON.stringify({error:error.message}));
  }
 });
 await new Promise(done=>server.listen(0,'127.0.0.1',done));origin=`http://127.0.0.1:${server.address().port}`;
 return {origin,calls,downloads,opens,finder,sourceHref,project,close:async()=>{server.closeAllConnections();await new Promise(done=>server.close(done));await previews.close();await rm(project,{recursive:true,force:true})}};
}

test('code links reveal a source line, preserve quoting and switch back to diff; non-Git files open in the same panel',{timeout:30_000},async()=>{
 const f=await fixture();let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.evaluateOnNewDocument(()=>{const click=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){if(this.href.startsWith('blob:')){window.__sourceDownloaded=true;return;}return click.call(this);};});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector('[data-post]');
  await page.waitForSelector(READY+'a.local-link');
  await page.evaluate(()=>[...document.querySelectorAll('a.local-link')].find(link=>link.textContent==='소스 열기').click());
  await page.waitForSelector('[aria-label="파일 원문"] .linked-line');
  assert.equal(await page.$eval('.linked-line code',node=>node.textContent),'const value350 = 350;');
  await page.waitForFunction(()=>document.querySelector('[aria-label="파일 원문"]').scrollTop>0);
  await page.$eval('.linked-line .code-sign',node=>node.click());await page.waitForSelector('[aria-label="코드 전송 내용"]');
  const quote=await page.$eval('[aria-label="코드 전송 내용"]',node=>node.textContent);
  assert.match(quote,/현재 파일 원문/);assert.match(quote,/이후 350/);assert.match(quote,/const value350 = 350;/);
  const toggle='.code-actions .quote-source input';
  const aligned=()=>page.$eval('.code-actions',bar=>{
    const preview=bar.querySelector('summary').getBoundingClientRect(),source=bar.querySelector('.quote-source').getBoundingClientRect();
    return source.left>=preview.right && Math.abs(source.top-preview.top)<2 && source.right<=bar.getBoundingClientRect().right;
  });
  assert.ok(await aligned());
  await page.click('.code-actions summary');
  assert.ok(await aligned());
  await page.click('.code-actions summary');
  assert.equal(await page.$eval('.code-actions details',e=>e.open),false);
  assert.equal(await page.$eval(toggle,e=>e.checked),true);
  await page.click(toggle);
  assert.equal(await page.$eval('.code-actions details',e=>e.open),false);
  await page.click('[aria-label="선택 해제"]');
  await page.$eval('.linked-line .code-sign',node=>node.click());
  assert.equal(await page.$eval(toggle,e=>e.checked),false);
  assert.doesNotMatch(await page.$eval('.code-actions pre',e=>e.textContent),/현재 파일 원문/);
  await page.click(toggle);
  await page.click('[aria-label="선택 해제"]');await page.click('[aria-label="diff 보기"]');
  await page.waitForSelector('[aria-label="파일 diff"] .add');assert.match(await page.$eval('[aria-label="파일 diff"]',node=>node.textContent),/value1 = 1/);
  await page.click('[aria-label="파일 원문 보기"]');await page.waitForSelector('[aria-label="파일 원문"]');
  assert.ok(f.calls.some(input=>input.sourceView===true));
  await page.click('[aria-label="diff 보기"]');await page.waitForSelector('[aria-label="파일 diff"] .add');
  await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-code-open',{detail:{taskId:'t9',href}})),f.sourceHref);
  await page.waitForSelector('[aria-label="파일 원문"] .linked-line');
  await page.click('[aria-label="코드 창 닫기"]');
  await page.evaluate(()=>[...document.querySelectorAll('a.local-link')].find(link=>link.textContent==='설정 열기').click());
  await page.waitForSelector('[aria-label="파일 원문"]');assert.match(await page.$eval('[aria-label="파일 원문"]',node=>node.textContent),/enabled/);
  assert.match(await page.$eval('[aria-label="변경 기준"]',node=>node.textContent),/파일 링크/);
  await page.click('[aria-label="코드 창 닫기"]');
  await page.evaluate(()=>[...document.querySelectorAll('a.local-link')].find(link=>link.textContent==='소스 열기').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:100,clientY:100})));
  await page.waitForFunction(()=>[...document.querySelectorAll('[role=menuitem]')].filter(node=>!node.disabled).length===2);
  await page.evaluate(()=>[...document.querySelectorAll('[role=menuitem]')].find(node=>node.textContent==='원본 파일 다운로드').click());
  await page.waitForFunction(()=>window.__sourceDownloaded===true);assert.deepEqual(f.downloads,[f.sourceHref]);
  // An older hub without app choices still opens its own files; running in the app is not evidence of that.
  f.finder.on=true;
  await page.evaluate(()=>{window.__TAURI__={};[...document.querySelectorAll('a.local-link')].find(link=>link.textContent==='소스 열기').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:100,clientY:100}));});
  await page.waitForFunction(()=>[...document.querySelectorAll('[role=menuitem]')].some(node=>node.textContent==='기본 앱으로 열기'&&!node.disabled));
  await page.evaluate(()=>[...document.querySelectorAll('[role=menuitem]')].find(node=>node.textContent==='기본 앱으로 열기').click());
  await page.waitForFunction(()=>!document.querySelector('[role=menu]'));assert.equal(f.opens.at(-1).href,f.project+'/a.ts');f.finder.on=false;await page.evaluate(()=>delete window.__TAURI__);
  await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t9',href}})),f.project+'/guide.md');
  await page.waitForFunction(()=>[...document.querySelectorAll('.document-card a.local-link')].some(link=>link.textContent==='문서 안 코드'));
  await page.evaluate(()=>[...document.querySelectorAll('.document-card a.local-link')].find(link=>link.textContent==='문서 안 코드').click());
  await page.waitForSelector('[aria-label="파일 원문"] .linked-line');assert.equal(f.opens.length,1);
 }finally{await browser?.close();await f.close()}
});

for(const separator of ['\n','\r','\r\n'])test('quote trims blank lines around code without changing indentation or source positions '+JSON.stringify(separator),async()=>{
 const f=await fixture(false,false,undefined,separator);let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});
  await (await page.waitForSelector(READY+'a.local-link')).click();
  await page.waitForSelector('.linked-line .code-sign');
  const pick=(n,extend)=>page.$eval('[data-diff-row="'+(n-1)+'"] .code-sign',(button,shiftKey)=>button.dispatchEvent(new MouseEvent('click',{shiftKey,bubbles:true})),extend);
  await pick(353,false);
  assert.equal(await page.$eval('.quote-code',b=>b.disabled),true);
  await pick(347,true);
  const preview=()=>page.$eval('.code-actions pre',el=>el.textContent);
  assert.match(await preview(),/이후 349–351\n  first\n\n    last\n```$/);
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text;}}}));
  await page.click('[aria-label="선택한 줄 복사"]');
  assert.equal(await page.evaluate(()=>window.copied),['','  ','  first','','    last','\t',''].join(separator));
  await page.click('.quote-source input');
  assert.equal(await preview(),'```typescript\n  first\n\n    last\n```');
  await page.click('[aria-label="선택 해제"]');await page.click('[aria-label="diff 보기"]');
  await page.waitForSelector('[aria-label="파일 diff"] .add');
  await pick(4,false);await pick(6,true);
  assert.equal(await page.$eval('.quote-code',b=>b.disabled),true);
  assert.equal(await page.$eval('.send-code',b=>b.disabled),true);
  await pick(7,true);
  assert.equal(await preview(),'```diff\n+bar\n```');
  await pick(7,false);await pick(3,true);
  assert.equal(await preview(),'```diff\n hi\n \n@@ -20,2 +21,3 @@\n \n+bar\n```');
 }finally{await browser?.close();await f.close();}
});

test('quote preference follows other windows while closed after a failed storage write',async()=>{
 const f=await fixture();let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});
  await (await page.waitForSelector(READY+'a.local-link')).click();
  await page.waitForSelector('.linked-line .code-sign');
  await page.$eval('.linked-line .code-sign',node=>node.click());
  const toggle='.code-actions .quote-source input';
  await page.evaluate(()=>{const write=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){if(k==='agent-desk.quote-include-source')throw new DOMException('full','QuotaExceededError');return write.call(this,k,v)}});
  await page.click(toggle);
  await page.click('[aria-label="코드 창 닫기"]');
  await page.waitForSelector('.code-panel',{hidden:true});
  const other=await browser.newPage(); await other.goto(f.origin);
  await other.evaluate(()=>{localStorage.setItem('agent-desk.quote-include-source','off');localStorage.setItem('agent-desk.quote-include-source','on')});
  await page.bringToFront();
  await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-code-open',{detail:{taskId:'t9',href}})),f.sourceHref);
  await page.waitForSelector('.linked-line .code-sign');await page.$eval('.linked-line .code-sign',node=>node.click());await page.waitForSelector(toggle);
  assert.equal(await page.$eval(toggle,e=>e.checked),true);
 }finally{await browser?.close();await f.close()}
});

test('pinned posts and bare filename line links reveal the same source as the thread',async()=>{
 const f=await fixture();let browser;
 try {
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(6000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});
  const post='[data-post="20"]';
  await page.waitForSelector(READY+post+' a.local-link');
  await page.$eval(post,node=>node.click());
  const thread='.thread-content '+post;
  await page.waitForSelector(thread+' [aria-label="이 글 고정"]');
  await page.$eval(thread+' [aria-label="이 글 고정"]',node=>node.click());
  const links=await page.$$eval(thread+' a',els=>els.filter(link=>link.textContent==='행 링크').map(link=>new URL(link.href).searchParams.get('documentPath')));
  assert.deepEqual(links.map(path=>path&&decodeURIComponent(path)),['./a_b.ts:2','./1.ts:2','./.env:2','./한글.ts:2','./My File.ts:2']);
  const pinned='.reference-card[data-reference="20"]';
  await page.waitForSelector(pinned+' a.local-link');
  await page.$$eval(pinned+' a',links=>links.find(link=>link.textContent==='소스 열기').click());
  await page.waitForSelector('[aria-label="파일 원문"] .linked-line');
  assert.equal(f.calls.at(-1).href,f.sourceHref);
  await page.click('[aria-label="코드 창 닫기"]');
  await page.$$eval(thread+' a',links=>links.find(link=>link.textContent==='상대 위치').click());
  await page.waitForSelector('[aria-label="파일 원문"] .linked-line');
  assert.equal(f.calls.at(-1).href,'./a.ts:350:1');
  assert.equal(await page.$eval('.linked-line code',node=>node.textContent),'const value350 = 350;');
  assert.deepEqual(f.opens,[]);
 } finally {await browser?.close();await f.close();}
});

test('a link into a deleted file reveals and highlights the original line',async()=>{
 const f=await fixture(true);let browser;
 try {
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'a.local-link');
  await page.evaluate(()=>[...document.querySelectorAll('a.local-link')].find(el=>el.textContent==='소스 열기').click());
  await page.waitForFunction(()=>document.querySelector('.linked-line code')?.textContent.includes('removed row 350')&&document.querySelector('[aria-label="파일 diff"]').scrollTop>0);
 } finally {await browser?.close();await f.close();}
});

test('GitHub 계정 전환과 창 복귀는 열린 PR을 현재 계정으로 다시 조회한다',async()=>{
  const f=await fixture();
  let browser;
  try {
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
    const page=await browser.newPage();
    let active='personal';
    const reads=[];
    let loginReads=0;
    await page.setRequestInterception(true);
    page.on('request',req=>{
      const path=new URL(req.url()).pathname;
      if(!path.startsWith('/api/github/'))return void req.continue();
      const input=JSON.parse(req.postData()||'{}');
      if(path.endsWith('/switch'))active=input.login;
      const state={accounts:['personal','work'].map(login=>({login,active:login===active,valid:true})),environmentToken:false};
      let body=state;
      if(path.endsWith('/prs'))body={items:[{number:2,title:'GitHub 계정 메뉴'}]};
      if(path.endsWith('/login')) { loginReads++; body={pending:false}; }
      if(path.endsWith('/diff')) {
        reads.push(input.login);
        body={diff:'+'+input.login};
      }
      void req.respond({status:200,contentType:'application/json',body:JSON.stringify(body)});
    });
    await page.goto(f.origin,{waitUntil:'domcontentloaded'});
    await page.waitForSelector(READY+'a.local-link');
    await page.evaluate(()=>[...document.querySelectorAll('a.local-link')].find(link=>link.textContent==='소스 열기').click());
    await page.locator('[aria-label="변경 기준"]').click();
    const search=page.locator('[aria-label="비교 대상 검색"]');
    await page.waitForSelector('[data-source="pr"]');
    assert.deepEqual(await page.$$eval('.code-source-results small',nodes=>nodes.map(n=>n.textContent)),['작업 폴더','미커밋','PR','브랜치','커밋']);
    for(const [query,kind] of [['branch:acmn','branch'],['commit:e79','commit'],['PR: 계메','pr']]){
      await search.fill(query);
      await page.waitForFunction(k=>{const options=[...document.querySelectorAll('[data-source]')].filter(n=>n.closest('.code-source-results'));return options.length===1&&options[0].dataset.source===k;},{},kind);
    }
    await page.keyboard.press('Enter');
    const shows=user=>page.waitForFunction(u=>document.querySelector('[aria-label="PR 변경 내용"]')?.textContent==='+'+u,{},user);
    await shows('personal');
    assert.equal(loginReads,1);
    assert.equal(await page.$eval('[aria-label="코드 새로고침"]',b=>b.title),'현재 PR 변경 내용 다시 읽기');
    await page.locator('[aria-label="코드 뷰 더 보기"]').click();
    await page.locator('.code-github button::-p-text(@work)').click();
    await shows('work');
    active='personal';
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await shows('personal');
    assert.deepEqual(reads,['personal','work','personal']);
  }finally{await browser?.close();await f.close();}
});

test('늦게 도착한 PR 목록이 키보드로 선택한 커밋을 바꾸지 않는다',async()=>{
  const f=await fixture();
  let browser;
  try {
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
    const page=await browser.newPage();
    const request=Promise.withResolvers();
    await page.setRequestInterception(true);
    page.on('request',req=>{
      if(new URL(req.url()).pathname==='/api/github/prs')request.resolve(req);
      else void req.continue();
    });
    await page.goto(f.origin,{waitUntil:'domcontentloaded'});
    await page.locator(READY+'a.local-link::-p-text(소스 열기)').click();
    await page.locator('[aria-label="변경 기준"]').click();
    await page.waitForSelector('[data-source="branch"]');
    const count=await page.$$eval('.code-source-results button',items=>items.findIndex(item=>item.dataset.source==='commit')-items.findIndex(item=>item.classList.contains('on')));
    for(let i=0;i<count;i++)await page.keyboard.press('ArrowDown');
    const selection=()=>page.$eval('.code-source-results button.on',b=>b.dataset.source);
    assert.equal(await selection(),'commit');
    await (await request.promise).respond({status:200,contentType:'application/json',body:JSON.stringify({items:[{number:2,title:'PR'}]})});
    await page.waitForSelector('[data-source="pr"]');
    assert.equal(await selection(),'commit');
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>document.querySelector('[aria-label="변경 기준"]')?.textContent.includes('GitHub 계정 메뉴'));
  } finally {await browser?.close();await f.close();}
});

for(const failed of [false,true])test('계정 전환 '+(failed?'실패 후에도 현재 PR을 실제 계정으로 읽는다':'완료 시 현재 열린 PR을 새 계정으로 읽는다'),async()=>{
  const f=await fixture();
  let browser;
  try {
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
    const page=await browser.newPage();
    const switchRequest=Promise.withResolvers();
    let active='personal';
    const accounts=()=>({accounts:['personal','work'].map(login=>({login,active:login===active,valid:true})),environmentToken:false});
    await page.setRequestInterception(true);
    page.on('request',req=>{
      const path=new URL(req.url()).pathname;
      if(!path.startsWith('/api/github/'))return void req.continue();
      if(path.endsWith('/switch'))return switchRequest.resolve(req);
      const input=JSON.parse(req.postData()||'{}');
      const body=path.endsWith('/prs')?{items:[{number:17,title:'first'},{number:19,title:'second'}]}:
        path.endsWith('/login')?{pending:false}:path.endsWith('/diff')?{diff:input.login+' '+input.url.split('/').pop()}:accounts();
      void req.respond({status:200,contentType:'application/json',body:JSON.stringify(body)});
    });
    const pick=async n=>{
      await page.locator('[aria-label="변경 기준"]').click();
      await page.locator('[data-value="https://github.com/example/repo/pull/'+n+'"]').click();
    };
    const shows=text=>page.waitForFunction(v=>document.querySelector('[aria-label="PR 변경 내용"]')?.textContent===v,{},text);
    await page.goto(f.origin,{waitUntil:'domcontentloaded'});
    await page.locator(READY+'a.local-link::-p-text(소스 열기)').click();
    await pick(17);await shows('personal 17');
    await page.locator('[aria-label="코드 뷰 더 보기"]').click();
    await page.locator('.code-github button::-p-text(@work)').click();
    const request=await switchRequest.promise;
    await page.locator('[aria-label="코드 뷰 더 보기"]').click();
    await pick(19);await shows('personal 19');
    if(failed) {
      await request.respond({status:409,contentType:'application/json',body:JSON.stringify({error:'계정을 전환하지 못했습니다.'})});
      await page.waitForFunction(()=>[...document.querySelectorAll('[role="alert"]')].some(n=>n.textContent.includes('계정을 전환하지 못했습니다')));
      await shows('personal 19');
    } else {
      active='work';
      await request.respond({status:200,contentType:'application/json',body:JSON.stringify(accounts())});
      await shows('work 19');
    }
  } finally {await browser?.close();await f.close();}
});

test('만료된 계정을 다시 인증하면 메뉴를 닫아도 현재 PR과 열린 선택기를 갱신한다',async()=>{
  const f=await fixture();let browser;
  try {
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
    const page=await browser.newPage();page.setDefaultTimeout(6000);
    let valid=false,pending=false,starts=0,lists=0,failedPolls=0;
    const diffs=[];
    await page.setRequestInterception(true);
    page.on('request',req=>{
      const path=new URL(req.url()).pathname;
      if(!path.startsWith('/api/github/'))return void req.continue();
      const input=JSON.parse(req.postData()||'{}');
      let status=200,body={accounts:[{login:'work',active:true,valid}],environmentToken:false};
      if(path.endsWith('/login')) {
        if(req.method()==='POST'){starts++;pending=true;}
        if(req.method()==='GET'&&pending&&failedPolls===0){failedPolls++;status=503;body={error:'로그인 상태를 잠시 읽지 못했습니다.'};}
        else body={pending,...(pending?{code:'ABCD-1234'}:{})};
      }
      if(path.endsWith('/prs')) {
        lists++;
        status=valid?200:409;
        body=valid?{items:[{number:19,title:'인증 후 PR'}]}:{error:'GitHub 인증을 확인해 주세요.'};
      }
      if(path.endsWith('/diff')){diffs.push(input);body={diff:'+'+input.login+' '+input.url.split('/').pop()};}
      void req.respond({status,contentType:'application/json',body:JSON.stringify(body)});
    });
    await page.goto(f.origin,{waitUntil:'domcontentloaded'});
    await page.locator(READY+'a.local-link::-p-text(소스 열기)').click();
    await page.locator('[aria-label="변경 기준"]').click();
    await page.locator('[aria-label="비교 대상 검색"]').fill('https://github.com/example/repo/pull/17');
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>document.querySelector('[role="alert"]')?.textContent.includes('계정 메뉴에서 다시 인증'));
    assert.equal(starts,0);
    await page.locator('[aria-label="코드 뷰 더 보기"]').click();
    const expectOneError=selector=>page.waitForFunction(sel=>{
      const alerts=[...document.querySelectorAll('.code-panel [role="alert"]')];
      return alerts.length===1 && alerts[0].closest(sel) && alerts[0].textContent.includes('계정 메뉴에서 다시 인증');
    },{},selector);
    await expectOneError('.code-github');
    await page.click('[aria-label="코드 뷰 더 보기"]');
    await expectOneError('.code-pr-pane');
    await page.click('[aria-label="코드 뷰 더 보기"]');
    await page.locator('.code-github button::-p-text(@work · 다시 인증…)').click();
    await page.waitForFunction(()=>[...document.querySelectorAll('.code-github [role="status"]')].some(n=>n.textContent.includes('ABCD-1234')));
    await page.locator('[aria-label="코드 뷰 더 보기"]').click();
    await page.locator('[aria-label="변경 기준"]').click();
    await page.waitForFunction(()=>document.querySelector('.finder .muted')?.textContent.includes('GitHub'));
    const before=lists;
    valid=true;pending=false;
    await page.waitForSelector('[data-value="https://github.com/example/repo/pull/19"]');
    await page.waitForFunction(()=>document.querySelector('[aria-label="PR 변경 내용"]')?.textContent==='+work 17');
    assert.ok(lists>before);assert.equal(starts,1);assert.equal(failedPolls,1);assert.equal(diffs.at(-1).login,'work');
  } finally {await browser?.close();await f.close();}
});

test('만료된 계정 대신 다른 계정으로 로그인하면 복구 실패를 알리고 실제 계정으로 PR을 읽는다',async()=>{
  const f=await fixture();let browser;
  try {
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
    const page=await browser.newPage();page.setDefaultTimeout(6000);
    let pending=false,starts=0;
    const diffs=[];
    await page.setRequestInterception(true);
    page.on('request',req=>{
      const path=new URL(req.url()).pathname;
      if(!path.startsWith('/api/github/'))return void req.continue();
      const input=JSON.parse(req.postData()||'{}');
      let body={accounts:[{login:'personal',active:true,valid:true},{login:'work',active:false,valid:false}],environmentToken:false};
      if(path.endsWith('/login')) {
        if(req.method()==='POST'){starts++;pending=true;}
        body={pending,...(pending?{code:'ABCD-1234'}:{})};
      }
      if(path.endsWith('/prs'))body={items:[{number:17,title:'현재 PR'}]};
      if(path.endsWith('/diff')){diffs.push(input);body={diff:'+'+input.login+' '+input.url.split('/').pop()};}
      void req.respond({status:200,contentType:'application/json',body:JSON.stringify(body)});
    });
    await page.goto(f.origin,{waitUntil:'domcontentloaded'});
    await page.locator(READY+'a.local-link::-p-text(소스 열기)').click();
    await page.locator('[aria-label="변경 기준"]').click();
    await page.locator('[data-source="pr"]').click();
    await page.waitForSelector('[aria-label="PR 변경 내용"]');
    await page.locator('[aria-label="코드 뷰 더 보기"]').click();
    await page.locator('.code-github button::-p-text(@work · 다시 인증…)').click();
    await page.waitForFunction(()=>[...document.querySelectorAll('.code-github [role="status"]')].some(n=>n.textContent==='GitHub에서 @work 계정을 선택해 주세요.'));
    await page.locator('[aria-label="코드 뷰 더 보기"]').click();
    await page.locator('[aria-label="변경 기준"]').click();
    await page.locator('[aria-label="비교 대상 검색"]').fill('https://github.com/example/repo/pull/19');
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>document.querySelector('[aria-label="PR 변경 내용"]')?.textContent==='+personal 19');
    pending=false;
    const notices=()=>page.$$eval('[role="alert"]',nodes=>nodes.filter(n=>n.textContent.includes('@work 계정의 인증이 복구되지 않았습니다')).length);
    await page.waitForFunction(()=>[...document.querySelectorAll('[role="alert"]')].some(n=>n.textContent.includes('@work 계정의 인증이 복구되지 않았습니다')));
    await page.waitForFunction(()=>document.querySelector('[aria-label="PR 변경 내용"]')?.textContent==='+personal 19');
    assert.equal(await notices(),1);
    await page.locator('[aria-label="코드 뷰 더 보기"]').click();
    assert.equal(await notices(),1);
    assert.equal(starts,1);assert.ok(diffs.length>=3);assert.ok(diffs.every(input=>input.login==='personal'));assert.ok(diffs.at(-1).url.endsWith('/19'));
  } finally {await browser?.close();await f.close();}
});

test('다시 인증 실패 후 자동으로 로그인을 반복하지 않는다',async()=>{
  const f=await fixture();let browser;
  try {
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
    const page=await browser.newPage();page.setDefaultTimeout(6000);
    let starts=0;
    await page.setRequestInterception(true);
    page.on('request',req=>{
      const path=new URL(req.url()).pathname;
      if(!path.startsWith('/api/github/'))return void req.continue();
      let body={accounts:[{login:'work',active:true,valid:false}],environmentToken:false};
      if(path.endsWith('/login')) {
        if(req.method()==='POST'){starts++;body={pending:true};}
        else body={pending:false,failed:starts>0};
      }
      void req.respond({status:200,contentType:'application/json',body:JSON.stringify(body)});
    });
    await page.goto(f.origin,{waitUntil:'domcontentloaded'});
    await page.locator(READY+'a.local-link::-p-text(소스 열기)').click();
    await page.locator('[aria-label="코드 뷰 더 보기"]').click();
    await page.locator('.code-github button::-p-text(@work · 다시 인증…)').click();
    await page.waitForFunction(()=>document.querySelector('.code-github [role="alert"]')?.textContent.includes('다시 시도'));
    assert.equal(starts,1);
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(()=>!document.querySelector('.code-github button')?.disabled);
    assert.equal(starts,1);
    await page.locator('.code-github button::-p-text(@work · 다시 인증…)').click();
    await page.waitForFunction(()=>document.querySelector('.code-github [role="alert"]')?.textContent.includes('다시 시도'));
    assert.equal(starts,2);
  } finally {await browser?.close();await f.close();}
});

test('환경 토큰 인증은 다시 로그인 대신 허브 환경 변수 갱신을 안내한다',async()=>{
  const f=await fixture();let browser;
  try {
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
    const page=await browser.newPage();let starts=0;let showAccounts=true;
    await page.setRequestInterception(true);
    page.on('request',req=>{
      const path=new URL(req.url()).pathname;
      if(!path.startsWith('/api/github/'))return void req.continue();
      if(path.endsWith('/login')&&req.method()==='POST')starts++;
      const body=path.endsWith('/login')?{pending:false}:{accounts:showAccounts?[{login:'work',active:true,valid:false},{login:'other',active:false,valid:false}]:[],environmentToken:true};
      void req.respond({status:200,contentType:'application/json',body:JSON.stringify(body)});
    });
    await page.goto(f.origin,{waitUntil:'domcontentloaded'});
    await page.locator(READY+'a.local-link::-p-text(소스 열기)').click();
    await page.locator('[aria-label="코드 뷰 더 보기"]').click();
    await page.waitForFunction(()=>document.querySelector('.code-github section')?.textContent.includes('GH_TOKEN 또는 GITHUB_TOKEN을 갱신'));
    assert.deepEqual(await page.$$eval('.code-github button',buttons=>buttons.slice(0,2).map(b=>b.textContent)),['✓ @work · 허브 토큰 갱신 필요','@other · 인증 확인 필요']);
    assert.ok(await page.$$eval('.code-github button',buttons=>buttons.every(button=>button.disabled)));
    showAccounts=false;
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(()=>document.querySelector('.code-github section')?.textContent.includes('활성 계정을 확인할 수 없습니다. 허브 토큰 갱신이 필요합니다.'));
    assert.equal(starts,0);
  } finally {await browser?.close();await f.close();}
});

for(const focus of ['검색창','PR 버튼']) test(`목록에서 선택한 PR이 사라지면 다시 고를 때까지 Enter가 열지 않는다 (${focus})`,async()=>{
  const f=await fixture();let browser;
  try {
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
    const page=await browser.newPage();page.setDefaultTimeout(6000);
    let numbers=[17,18];
    await page.setRequestInterception(true);
    page.on('request',req=>{
      if(!new URL(req.url()).pathname.endsWith('/github/prs'))return void req.continue();
      void req.respond({status:200,contentType:'application/json',body:JSON.stringify({items:numbers.map(number=>({number,title:'비교'}))})});
    });
    await page.goto(f.origin,{waitUntil:'domcontentloaded'});
    await page.locator(READY+'a.local-link::-p-text(소스 열기)').click();
    await page.locator('[aria-label="변경 기준"]').click();
    await page.locator('[aria-label="비교 대상 검색"]').fill('pr:');
    await page.waitForSelector('.on[data-value$="/17"]');
    if(focus==='PR 버튼'){
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      assert.match(await page.evaluate(()=>document.activeElement.dataset.value),/\/18$/);
    }
    numbers=focus==='PR 버튼'?[17,19]:[18,19];
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await page.waitForSelector('.code-source-results [data-value$="/19"]');
    await page.waitForFunction(()=>document.querySelector('.finder [role="status"]')?.textContent.includes('다시 선택'));
    assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'비교 대상 검색');
    await page.keyboard.press('Enter');
    assert.equal(await page.$('.code-source-results .on'),null);
    assert.ok(await page.$('[aria-label="비교 대상 검색"]'));
    await page.keyboard.press('ArrowDown');
    await page.waitForSelector('.on[data-value$="/'+numbers[0]+'"]');
    await page.keyboard.press('ArrowDown');
    await page.waitForSelector('.on[data-value$="/19"]');
    assert.equal(await page.$('.finder [role="status"]'),null);
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>document.querySelector('[aria-label="변경 기준"]')?.textContent.includes('#19'));
  }finally{await browser?.close();await f.close();}
});

test('코드 창에서 Git 없는 작업 폴더의 하위 파일 원문을 연다', {timeout:30_000}, async()=>{
 const f=await fixture(false,true);let browser;
 try{
  await mkdir(join(f.project,'src'));
  await mkdir(join(f.project,'container','empty'),{recursive:true});
  await writeFile(join(f.project,'removed.ts'),'temporary');
  const imageName='그림?%2F#1.png';
  await writeFile(join(f.project,imageName),await readFile(join(dist,'favicon.png')));
  await writeFile(join(f.project,'보고서%20초안.md'),'literal percent filename');
  await writeFile(join(f.project,'보고서 초안.md'),'different document');
  await writeFile(join(f.project,'Dockerfile.dev#L2'),'FROM selected-image');
  await writeFile(join(f.project,'Dockerfile.dev'),'FROM other-image');
  await writeFile(join(f.project,'guide.md'),'[문서 안 코드](a.ts#L350)');
  await writeFile(join(f.project,'src','50% 예제.ts'),'export const example = 50;');
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.setContent('<p>LiteralPage</p>');
  await writeFile(join(f.project,'보고서#1.pdf'),await page.pdf());
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});
  await page.waitForSelector('[data-post="20"]');await page.$eval('[data-post="20"]',el=>el.click());
  await page.waitForSelector('button.code-view-toggle');await page.click('button.code-view-toggle');
  const nav='nav[aria-label="작업 폴더 파일"]';
  await page.waitForSelector(nav+' [title="src"]');
  await page.waitForFunction(()=>!document.querySelector('[aria-label="코드 worktree"]')); // No repository, no worktree to pick.
  assert.deepEqual(f.calls.map(input=>[input.browseFiles,input.metadataOnly,input.directory,input.path]),[[true,undefined,'',undefined],[undefined,true,undefined,undefined]]);
  await page.click(nav+' [title="container"]');
  await page.waitForFunction(()=>document.querySelector('.code-view')?.textContent.includes('하위 폴더를 선택해 주세요.'));
  await page.click(nav+' [title="container/empty"]');
  await page.waitForFunction(()=>document.querySelector('.code-view')?.textContent.includes('빈 폴더입니다.'));
  await page.click(nav+' button:first-child');
  await page.waitForSelector(nav+' [title="container/empty"]');
  await page.click(nav+' button:first-child');
  await page.waitForSelector(nav+' [title="removed.ts"]');
  await rm(join(f.project,'removed.ts'));
  await page.click(nav+' [title="removed.ts"]');
  await page.waitForSelector('.code-view > p[role="alert"]');
  await page.locator(nav+' [title="보고서#1.pdf"]').click();
  await page.waitForFunction(()=>document.querySelector('.code-view')?.textContent.includes('텍스트로 표시할 수 없는 파일입니다.'));
  await page.locator('[aria-label="파일 렌더링"]').click();
  await page.waitForFunction(()=>document.querySelector('.pdf-preview-page .textLayer')?.textContent.includes('LiteralPage'));
  assert.ok(await page.$eval('.pdf-preview-page canvas',canvas=>canvas.width>0 && canvas.height>0));
  assert.ok(!f.calls.some(input=>input.path==='보고서#1.pdf'));
  const reopenCode=async()=>{
    await page.locator('button.code-view-toggle').click();
    await page.waitForSelector(nav+' [title="settings.json"]');
  };
  await reopenCode();
  await page.click(nav+' [title="'+imageName+'"]');
  await page.locator('[aria-label="파일 렌더링"]').click();
  await page.waitForFunction(name=>[...document.querySelectorAll('.image-preview img')].some(img=>img.alt===name && img.naturalWidth>0),{},imageName);
  await reopenCode();
  await page.click(nav+' [title="보고서%20초안.md"]');
  await page.waitForFunction(()=>document.querySelector('[aria-label="파일 원문"]')?.textContent.includes('literal percent filename'));
  assert.ok(await page.$('.code-panel'));
  await page.locator('[aria-label="파일 렌더링"]').click();
  await page.waitForFunction(()=>[...document.querySelectorAll('.document-card')].some(card=>card.textContent.includes('literal percent filename')));
  await reopenCode();
  await page.click(nav+' [title="Dockerfile.dev#L2"]');
  await page.waitForFunction(()=>document.querySelector('[aria-label="파일 원문"] code')?.textContent==='FROM selected-image');
  await page.click(nav+' [title="src"]');
  await page.locator(nav+' [title="src/50% 예제.ts"]').click();
  await page.waitForFunction(()=>document.querySelector('[aria-label="파일 원문"] code')?.textContent==='export const example = 50;');
  await page.click(nav+' button:first-child');
  await page.waitForSelector(nav+' [title="settings.json"]');await page.click(nav+' [title="settings.json"]');
  await page.waitForFunction(()=>document.querySelector('[aria-label="파일 원문"] code')?.textContent==='{"enabled":true}');
  await rm(join(f.project,'src'),{recursive:true});
  await page.click(nav+' [title="src"]');await page.waitForSelector('.code-panel [role="alert"]');
  await writeFile(join(f.project,'new.ts'),'export const fresh = true;');
  await page.waitForSelector('[aria-label="코드 새로고침"]:enabled');
  await page.click('[aria-label="코드 새로고침"]');
  await page.waitForSelector(nav+' [title="new.ts"]');
  assert.equal(await page.$(nav+' [title="src"]'),null);
  const requestSource=async path=>{
    const response=await fetch(f.origin+'/api/code-view',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source:'',task_id:'t9',path,sourceView:true})});
    return response.status;
  };
  if(process.getuid?.()!==0){
    await chmod(join(f.project,'new.ts'),0);
    assert.equal(await requestSource('new.ts'),403);
  }
  await rm(join(f.project,'new.ts'));
  assert.equal(await requestSource('new.ts'),404);
  await page.click(nav+' [title="guide.md"]');
  await page.waitForFunction(()=>document.querySelector('[aria-label="파일 원문"]')?.textContent.includes('[문서 안 코드]'));
  await page.locator('[aria-label="파일 렌더링"]').click();
  await page.waitForSelector('.document-card a.local-link');
  assert.equal(f.calls.some(input=>input.path==='guide.md'),true);
  assert.equal(f.calls.some(input=>input.href),false);
 }finally{await browser?.close();await f.close();}
});

for (const dirty of [false, true]) test(`코드뷰에서 ${dirty ? '변경이 있는' : '깨끗한'} Git 작업 폴더의 원문을 보고 비교 후 돌아온다`, {timeout:30_000}, async()=>{
 const f=await fixture(false,true);
 let browser;
 try {
  const git=(...args)=>execFileSync('git',['-C',f.project,...args],{stdio:'pipe'});
  git('init','-q');
  await writeFile(join(f.project,'a.ts'),'export const changed = 0;\n');
  git('add','.');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm','baseline');
  if(dirty)await writeFile(join(f.project,'a.ts'),'export const changed = 1;\n');
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});
  await page.waitForSelector('[data-post="20"]');
  await page.$eval('[data-post="20"]',el=>el.click());
  await page.locator('[aria-label="코드뷰"]').click();
  const unchanged='nav[aria-label="작업 폴더 파일"] [title="settings.json"]';
  const readUnchanged=async()=>{
   await page.locator(unchanged).click();
   await page.waitForFunction(()=>document.querySelector('[aria-label="파일 원문"] code')?.textContent==='{"enabled":true}');
  };
  await readUnchanged();
  assert.ok(f.calls.every(input=>input.browseFiles===true||input.metadataOnly===true));
  await page.locator('[aria-label="변경 기준"]').click();
  await page.locator('[data-source="working"]').click();
  if(dirty){
   await page.waitForFunction(()=>document.querySelector('.code-line.add code')?.textContent==='export const changed = 1;');
   assert.equal(await page.$('nav[aria-label="변경 파일"] [title="settings.json"]'),null);
  } else {
   await page.waitForFunction(()=>document.querySelector('.code-panel')?.textContent.includes('미커밋 변경이 없습니다.'));
  }
  await page.locator('[aria-label="변경 기준"]').click();
  await page.locator('[data-source="files"]').click();
  await page.waitForSelector(unchanged+'[aria-pressed="true"]');
  await page.waitForFunction(()=>document.querySelector('[aria-label="파일 원문"] code')?.textContent==='{"enabled":true}');
  const metadataReads=()=>f.calls.filter(input=>input.metadataOnly).length;
  assert.equal(metadataReads(),1);
  // The text is on the screen before the refresh too, so only the answer tells that it was read again.
  const read=page.waitForResponse(r=>r.url().endsWith('/api/code-view')&&JSON.parse(r.request().postData()).metadataOnly);
  await page.click('[aria-label="코드 새로고침"]');await read;
  await page.waitForFunction(()=>document.querySelector('[aria-label="파일 원문"] code')?.textContent==='{"enabled":true}');
  assert.equal(metadataReads(),2,'an explicit refresh reads the choices again');
  await page.locator('[aria-label="변경 기준"]').click();
  await page.waitForSelector('[data-source="working"]');
  assert.equal(metadataReads(),2,'opening the picker reuses them');
 }finally{await browser?.close();await f.close();}
});

test('C++ 확장자는 파일 보기와 diff에서 똑같이 C++로 강조한다', {timeout:30_000}, async()=>{
 const f=await fixture(false,true);let browser;
 try {
  const git=(...args)=>execFileSync('git',['-C',f.project,...args],{stdio:'pipe'}),names=['cpp','hpp','cc','hh','cxx','hxx'].map(ext=>'box.'+ext);
  git('init','-q');
  for(const name of [...names,'plain.h'])await writeFile(join(f.project,name),'int before;\n');
  git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm','baseline');
  const source='namespace demo { class Box { virtual int size() const; }; }';
  for(const name of names)await writeFile(join(f.project,name),source+'\n');
  await writeFile(join(f.project,'plain.h'),'static int count;\n');
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector('[data-post="20"]');
  await page.$eval('[data-post="20"]',el=>el.click());await page.locator('[aria-label="코드뷰"]').click();
  const read=async(list,code,name,text)=>{
   await page.locator(`nav[aria-label="${list}"] [title="${name}"]`).click();
   await page.waitForFunction((code,name,text)=>document.querySelector('.code-file-head .code-path')?.title===name&&document.querySelector(code)?.textContent===text,{},code,name,text);
   return page.$$eval(`${code} :is(.hljs-keyword,.hljs-type)`,nodes=>nodes.map(node=>node.textContent));
  };
  const seen={};
  const collect=async(list,code)=>{
   for(const name of names)seen[list+' '+name]=await read(list,code,name,source);
   seen[list+' plain.h']=await read(list,code,'plain.h','static int count;');
  };
  await collect('작업 폴더 파일','[aria-label="파일 원문"] code');
  await page.locator('[aria-label="변경 기준"]').click();await page.locator('[data-source="working"]').click();
  await collect('변경 파일','.code-line.add code');
  const cpp=['namespace','class','virtual','int','const'];
  assert.deepEqual(seen,Object.fromEntries(['작업 폴더 파일','변경 파일'].flatMap(list=>[...names.map(name=>[list+' '+name,cpp]),[list+' plain.h',['static','int']]])));
 }finally{await browser?.close();await f.close();}
});

test('목록에서 고른 worktree가 사라져도 코드뷰에서 세션 작업 폴더로 돌아온다', {timeout:30_000}, async()=>{
 const f=await fixture(false,true);
 let browser;
 try{
  const git=(...args)=>execFileSync('git',['-C',f.project,...args],{stdio:'pipe'});
  const worktree=join(f.project,'feature');
  git('init','-q');
  git('add','.');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm','baseline');
  git('worktree','add','--detach',worktree,'HEAD');
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});
  await page.waitForSelector('[data-post="20"]');
  await page.$eval('[data-post="20"]',post=>post.click());
  await page.locator('button.code-view-toggle').click();
  await page.locator('[aria-label="변경 기준"]').click();
  await page.waitForSelector('[data-source="working"]');
  await page.keyboard.press('Escape');
  await page.locator('button[aria-label="코드 worktree"]').click();
  const option=await page.waitForSelector('[role="option"][data-value='+JSON.stringify(worktree)+']');
  git('worktree','remove',worktree);
  await option.click();
  await page.waitForFunction(()=>[...document.querySelectorAll('.code-panel [role="alert"]')].some(node=>node.textContent.includes('등록된 worktree만 선택')));
  await page.locator('button::-p-text(세션 작업 폴더 보기)').click();
  await page.locator('nav [title="settings.json"]').click();
  await page.waitForFunction(()=>document.querySelector('[aria-label="파일 원문"] code')?.textContent==='{"enabled":true}');
  assert.ok(f.calls.some(input=>input.browseFiles&&input.directory===''&&input.worktree===null));
 }finally{await browser?.close();await f.close();}
});

test('커밋 비교와 파일 탐색에서 origin 변경 및 삭제를 PR 선택지에 반영한다', {timeout:30_000}, async()=>{
 const f=await fixture(false,true);
 let browser;
 try {
  const git=(...args)=>execFileSync('git',['-C',f.project,...args],{stdio:'pipe'});
  git('init','-q');
  git('add','.');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm','baseline');
  git('remote','add','origin','https://github.com/example/old.git');
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.setViewport({width:1440,height:1000});
  let metadataRequest;
  let prListReads=0;
  await page.setRequestInterception(true);
  page.on('request',req=>{
   const path=new URL(req.url()).pathname;
   if(path==='/api/github/prs'){
    prListReads++;
    return void req.respond({status:200,contentType:'application/json',body:JSON.stringify({items:[{number:1,title:'PR'}]})});
   }
   if(metadataRequest && path==='/api/code-view' && JSON.parse(req.postData()).metadataOnly)return metadataRequest.resolve(req);
   void req.continue();
  });
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});
  await page.waitForSelector('[data-post="20"]');
  await page.$eval('[data-post="20"]',post=>post.click());
  await page.locator('button.code-view-toggle').click();
  const open=()=>page.locator('[aria-label="변경 기준"]').click();
  const refresh=()=>page.locator('[aria-label="코드 새로고침"]').click();
  const checkRefresh=async(stalePr,fail=false)=>{
   metadataRequest=Promise.withResolvers();
   const readsBeforeOpen=prListReads;
   await refresh();
   await open();
   const pending=await metadataRequest.promise;
   assert.ok(await page.$('[data-source="commit"]'));
   const search=await page.waitForSelector('[aria-label="비교 대상 검색"]');
   await search.type('pr:');
   await search.press('Enter');
   assert.equal(await page.$(stalePr),null);
   assert.ok(await page.$('[aria-label="비교 대상 검색"]'));
   assert.equal(prListReads,readsBeforeOpen);
   metadataRequest=undefined;
   if(fail)await pending.respond({status:503,contentType:'application/json',body:JSON.stringify({error:'Git 정보를 읽을 수 없습니다'})});
   else await pending.continue();
  };
  const oldPr='[data-value="https://github.com/example/old/pull/1"]';
  const newPr='[data-value="https://github.com/example/new/pull/1"]';
  await open();
  await page.waitForSelector(oldPr);
  await page.locator('[data-source="commit"]').click();
  await page.waitForSelector('nav[aria-label="변경 파일"] [title="a.ts"]');
  git('remote','set-url','origin','https://github.com/example/new.git');
  await checkRefresh(oldPr);
  await page.waitForSelector(newPr);
  await page.keyboard.press('Escape');
  await open();
  await page.locator('[data-source="files"]').click();
  await page.waitForSelector('nav[aria-label="작업 폴더 파일"] [title="a.ts"]');
  git('remote','remove','origin');
  await checkRefresh(newPr);
  await page.waitForFunction(()=>document.querySelector('.finder')?.textContent.includes('PR은 GitHub 주소를 붙여 넣어') && !document.querySelector('[data-source="pr"]'));
  await page.keyboard.press('Escape');
  await checkRefresh(newPr,true);
  await page.waitForFunction(()=>document.querySelector('.finder')?.textContent.includes('Git 정보를 읽을 수 없습니다'));
  await page.$eval('[aria-label="비교 대상 검색"]',input=>input.select());
  await page.keyboard.press('Backspace');
  await page.waitForSelector('[data-source="commit"]');
 }finally{await browser?.close();await f.close();}
});

test('PR은 파일 목록과 줄 번호가 있는 diff로 표시한다',async()=>{
 const f=await fixture();let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();await page.setRequestInterception(true);
  page.on('request',req=>{
   const path=new URL(req.url()).pathname;if(!path.startsWith('/api/github/'))return void req.continue();
   let body={accounts:[{login:'personal',active:true,valid:true}],environmentToken:false};
   if(path.endsWith('/prs'))body={items:[{number:2,title:'diff 표시'}]};
   if(path.endsWith('/diff'))body={diff:'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -8 +8 @@\n-old\n+new\ndiff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -2 +2 @@\n-before\n+after\n'};
   void req.respond({status:200,contentType:'application/json',body:JSON.stringify(body)});
  });
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'a.local-link');
  await page.evaluate(()=>[...document.querySelectorAll('a.local-link')].find(a=>a.textContent==='소스 열기').click());
  await page.locator('[aria-label="변경 기준"]').click();await page.waitForSelector('[data-source="pr"]');
  await page.locator('[aria-label="비교 대상 검색"]').fill('PR:');await page.keyboard.press('Enter');
  await page.waitForSelector('[aria-label="PR 변경 내용"]');
  assert.equal(await page.$$eval('.code-pr-pane .code-file',nodes=>nodes.length),2);
  assert.equal(await page.$eval('.code-pr-pane .code-line.add code',n=>n.textContent),'new');
  assert.deepEqual(await page.$$eval('.code-pr-pane .code-line.add .code-number',nodes=>nodes.map(n=>n.textContent)),['','8']);
  await page.locator('.code-pr-pane .code-file:nth-child(2)').click();
  assert.equal(await page.$eval('.code-pr-pane .code-line.add code',n=>n.textContent),'after');
  assert.deepEqual(await page.$$eval('.code-pr-pane .code-line.add .code-number',nodes=>nodes.map(n=>n.textContent)),['','2']);
  await page.setViewport({width:480,height:700});
  assert.equal(await page.$eval('.code-pr-pane .code-diff',n=>n.clientHeight>0&&n.clientWidth>0),true);
 }finally{await browser?.close();await f.close();}
});


for(const scenario of ['기본 선택','삭제 후 대체 선택','빈 목록 후 선택']) test(`PR 파일 목록 갱신은 ${scenario}을 유지한다`, {timeout:30_000}, async()=>{
 const f=await fixture();let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);
  const file=name=>`diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-old\n+${name}\n`;
  let patch=file('a.ts')+file('b.ts');
  await page.setRequestInterception(true);
  page.on('request',req=>{
   const path=new URL(req.url()).pathname;if(!path.startsWith('/api/github/'))return void req.continue();
   let body={accounts:[{login:'personal',active:true,valid:true}],environmentToken:false};
   if(path.endsWith('/prs'))body={items:[{number:2,title:'diff 표시'}]};
   if(path.endsWith('/diff'))body={diff:patch};
   void req.respond({status:200,contentType:'application/json',body:JSON.stringify(body)});
  });
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});
  await page.locator(READY+'a.local-link::-p-text(소스 열기)').click();
  await page.locator('[aria-label="변경 기준"]').click();
  await page.locator('[aria-label="비교 대상 검색"]').fill('PR:');await page.keyboard.press('Enter');
  await page.waitForSelector('[aria-label="PR 변경 내용"]');
  const selected=()=>page.$eval('.code-pr-pane .code-file[aria-pressed=true]',node=>node.title);
  assert.equal(await selected(),'a.ts');
  if(scenario==='기본 선택'){
   patch=file('inserted.ts')+patch;
   await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
   await page.waitForSelector('.code-pr-pane .code-file[title="inserted.ts"]');
  }else{
   await page.locator('.code-pr-pane .code-file[title="b.ts"]').click();
   assert.equal(await selected(),'b.ts');
   patch=scenario==='빈 목록 후 선택'?'':file('a.ts');
   await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
   await page.waitForFunction(count=>document.querySelectorAll('.code-pr-pane .code-file').length===count,{},scenario==='빈 목록 후 선택'?0:1);
   if(scenario==='삭제 후 대체 선택')assert.equal(await selected(),'a.ts');
   else assert.equal(await page.$eval('[aria-label="PR 변경 내용"]',node=>node.textContent),'표시할 변경이 없습니다.');
   patch=file('a.ts')+file('b.ts');
   await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
   await page.waitForFunction(()=>document.querySelectorAll('.code-pr-pane .code-file').length===2);
  }
  assert.equal(await selected(),'a.ts','갱신 전에 표시한 선택을 유지하고 사라진 선택을 되살리지 않는다');
  assert.equal(await page.$eval('.code-pr-pane .code-line.add code',node=>node.textContent),'a.ts');
 }finally{await browser?.close();await f.close();}
});

test('PR 포커스 재조회는 선택 파일과 펼친 줄 및 스크롤을 유지한다', {timeout:30_000}, async()=>{
 const f=await fixture();let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  const file=(name,count)=>`diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -0,0 +1,${count} @@\n`+Array.from({length:count},(_,i)=>'+'+name+' '+(i+1)).join('\n')+'\n';
  let patch=file('a.ts',1)+file('b.ts',750),pending;
  await page.setRequestInterception(true);
  page.on('request',req=>{
   const path=new URL(req.url()).pathname;if(!path.startsWith('/api/github/'))return void req.continue();
   let body={accounts:[{login:'personal',active:true,valid:true}],environmentToken:false};
   if(path.endsWith('/prs'))body={items:[{number:2,title:'diff 표시'}]};
   if(path.endsWith('/diff')){
    if(pending)return pending.resolve(req);
    body={diff:patch};
   }
   void req.respond({status:200,contentType:'application/json',body:JSON.stringify(body)});
  });
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});
  await page.locator(READY+'a.local-link::-p-text(소스 열기)').click();
  await page.locator('[aria-label="변경 기준"]').click();
  await page.locator('[aria-label="비교 대상 검색"]').fill('PR:');await page.keyboard.press('Enter');
  await page.waitForSelector('[aria-label="PR 변경 내용"]');
  await page.locator('.code-pr-pane .code-file:nth-child(2)').click();
  await page.locator('.code-pr-pane .code-more').click();await page.locator('.code-pr-pane .code-more').click();
  await page.$eval('.code-pr-pane .code-diff',node=>node.scrollTop=2000);
  const state=()=>page.$eval('.code-pr-pane',node=>({selected:node.querySelector('.code-file[aria-pressed=true]')?.title,rows:node.querySelectorAll('.code-line').length,scroll:node.querySelector('.code-diff')?.scrollTop}));
  const before=await state();assert.equal(before.selected,'b.ts');assert.equal(before.rows,751);assert.ok(before.scroll>0);
  pending=Promise.withResolvers();
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  const request=await pending.promise;
  assert.deepEqual(await state(),before,'재조회 중에도 읽던 diff를 유지한다');
  pending=undefined;
  await request.respond({status:200,contentType:'application/json',body:JSON.stringify({diff:patch})});
  await page.waitForFunction(()=>!document.querySelector('.code-pr-pane [role="status"]'));
  assert.deepEqual(await state(),before,'같은 diff 응답 후에도 읽던 위치를 유지한다');
  patch=file('inserted.ts',1)+patch;
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await page.waitForSelector('.code-pr-pane .code-file[title="inserted.ts"]');
  assert.equal((await state()).selected,'b.ts','앞에 파일이 추가되어도 선택 파일을 유지한다');
  patch+='diff --git a/link b/link\ndeleted file mode 100644\n--- a/link\n+++ /dev/null\n@@ -1 +0,0 @@\n-regular\ndiff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+target\n\\ No newline at end of file\n';
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(()=>document.querySelectorAll('.code-pr-pane .code-file[title="link"]').length===2);
  await page.locator('.code-pr-pane .code-file:last-child').click();
  assert.equal(await page.$eval('.code-pr-pane .code-line.add code',node=>node.textContent),'target','같은 경로의 두 번째 형식 변경 블록도 선택한다');
 }finally{await browser?.close();await f.close();}
});


for(const status of [200,500])test(`작업 정보가 오기 전에 파일 링크를 누르면 안내하고, 나중에 저절로 열지 않는다 (첫 목록 ${status})`, {timeout:30_000}, async()=>{
 const f=await fixture();let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);
  let held=[],failing=false;
  await page.setRequestInterception(true);
  page.on('request',req=>{
   if(new URL(req.url()).pathname!=='/api/state')return void req.continue();
   if(held)held.push(req);
   else if(failing)void req.respond({status,contentType:'application/json',body:'{"error":"잠시 실패"}'});
   else void req.continue();
  });
  const click=()=>page.locator('a.local-link::-p-text(소스 열기)').click();
  const told=()=>page.waitForFunction(()=>document.querySelector('.toast')?.textContent.includes('작업 정보를 아직 불러오지 못했습니다'));
  const closed=async()=>assert.equal(await page.$('.thread, .code-panel'),null);
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});
  await click();await told();await closed();
  assert.ok(held.length,'작업 목록은 아직 오지 않았다');
  const requests=held;held=null;
  if(status!==200){
   failing=true;
   const failed=page.waitForResponse(res=>new URL(res.url()).pathname==='/api/state');
   for(const req of requests)void req.respond({status,contentType:'application/json',body:'{"error":"잠시 실패"}'});
   await failed;await page.waitForSelector('.toast',{hidden:true});
   await click();await told();await closed();
   failing=false;await page.reload({waitUntil:'domcontentloaded'});
  }else for(const req of requests)void req.continue();
  await page.waitForSelector(READY+'a.local-link');
  await new Promise(done=>setTimeout(done,300));await closed();
  await click();await page.waitForSelector('[aria-label="파일 원문"] .linked-line');
 }finally{await browser?.close();await f.close();}
});

for(const scenario of ['인증 만료','조회 실패','외부 계정 전환','명시적 계정 전환','PR 전환']) test(`PR 재조회에서 ${scenario} 시 이전 diff를 제거한다`, {timeout:30_000}, async()=>{
 const f=await fixture();let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);
  let active='personal',valid=true,fail=false,pending;
  const diff='diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n';
  await page.setRequestInterception(true);
  page.on('request',req=>{
   const path=new URL(req.url()).pathname;if(!path.startsWith('/api/github/'))return void req.continue();
   if(path.endsWith('/switch'))active=JSON.parse(req.postData()).login;
   let status=200,body={accounts:['personal','work'].map(login=>({login,active:login===active,valid})),environmentToken:false};
   if(path.endsWith('/prs'))body={items:[{number:2,title:'기존 PR'},{number:3,title:'다음 PR'}]};
   if(path.endsWith('/diff')){
    if(pending)return pending.resolve(req);
    body=fail?{error:'diff 조회 실패'}:{diff};if(fail)status=503;
   }
   void req.respond({status,contentType:'application/json',body:JSON.stringify(body)});
  });
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});
  await page.locator(READY+'a.local-link::-p-text(소스 열기)').click();
  await page.locator('[aria-label="변경 기준"]').click();
  await page.locator('[aria-label="비교 대상 검색"]').fill('PR:');await page.keyboard.press('Enter');
  await page.waitForSelector('[aria-label="PR 변경 내용"]');
  if(scenario==='명시적 계정 전환'){
   await page.locator('[aria-label="코드 뷰 더 보기"]').click();
   await page.waitForSelector('.code-github button:enabled');
   pending=Promise.withResolvers();
   await page.locator('.code-github button::-p-text(@work)').click();
  }else if(scenario==='PR 전환'){
   await page.locator('[aria-label="변경 기준"]').click();
   await page.locator('[aria-label="비교 대상 검색"]').fill('PR:');
   await page.waitForSelector('[data-value$="/3"]');
   pending=Promise.withResolvers();
   await page.locator('[data-value$="/3"]').click();
  }else{
   if(scenario==='인증 만료')valid=false;
   if(scenario==='조회 실패')fail=true;
   if(scenario==='외부 계정 전환'){active='work';pending=Promise.withResolvers();}
   await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  }
  if(pending){
   const request=await pending.promise;
   await page.waitForFunction(()=>!document.querySelector('[aria-label="PR 변경 내용"]'));
   if(scenario!=='PR 전환')assert.equal(JSON.parse(request.postData()).login,'work');
   else assert.match(JSON.parse(request.postData()).url,/\/3$/);
   pending=undefined;
   await request.respond({status:200,contentType:'application/json',body:JSON.stringify({diff:diff.replace('+new','+current')})});
   await page.waitForFunction(()=>document.querySelector('.code-pr-pane .code-line.add code')?.textContent==='current');
  }else{
   await page.waitForSelector('.code-pr-pane [role="alert"]');
   assert.equal(await page.$('[aria-label="PR 변경 내용"]'),null);
  }
 }finally{await browser?.close();await f.close();}
});

for(const mode of ['working','commit','pr'])test('thread context opens '+mode+' immediately and keeps manual selection',async()=>{
 const context={mode,partial:true,evidence:'reported',notice:'마지막으로 확인된 작업입니다. 이후 작업은 확인되지 않았습니다.'};
 const f=await fixture(false,false,context);let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(8000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector('[data-post]');
  await page.$eval('[data-post="20"]',node=>node.click());await page.waitForSelector('button.code-view-toggle');await page.click('button.code-view-toggle');
  const diffSelector=mode==='pr'?'[aria-label="선택한 PR 파일 변경 내용"]':'[aria-label="파일 diff"]';
  await page.waitForSelector(diffSelector+' .add');
  assert.match(await page.$eval(diffSelector,node=>node.textContent),/value1 = 1/);
  assert.doesNotMatch(await page.$eval('[aria-label="코드뷰"]',node=>node.textContent),/이후 작업은 확인되지|확인하지 못한 수정|이 스레드에서 확인된 수정 파일|에이전트가 등록한 작업 결과|PR의 현재 변경 내용/);
  assert.equal(await page.$$eval('.code-panel > p',nodes=>nodes.length),0,'routine context adds no banner height');
  assert.equal(await page.$eval('[aria-label="최근 작업 열기"]',node=>node.title),context.notice);
  assert.ok(f.calls.some(call=>call.openingContext===true));
  assert.equal(f.calls.filter(call=>call.browseFiles&&!call.openingContext).length,0,'no intermediate folder request');
  if(mode==='pr'){
   assert.deepEqual(context.diffRequests.at(-1).repositories,['fork/repo']);
   await page.click('[aria-label="변경 기준"]');
   await page.locator('[aria-label="비교 대상 검색"]').fill('branch:');
   await page.waitForFunction(()=>document.querySelector('.finder-list')?.textContent.includes('feat/account-menu'));
   assert.ok(f.calls.some(call=>call.metadataOnly),'PR opening must load actual branch metadata');
   await page.locator('[aria-label="비교 대상 검색"]').fill('https://github.com/other/repo/pull/9');
   await page.keyboard.press('Enter');
   await page.waitForFunction(()=>document.querySelector('[aria-label="변경 기준"]')?.textContent.includes('/pull/9'));
   await page.waitForSelector('[aria-label="선택한 PR 파일 변경 내용"] .add');
   assert.equal(context.diffRequests.at(-1).url,'https://github.com/other/repo/pull/9');
   assert.equal(context.diffRequests.at(-1).repositories,undefined);
  }
  context.mode=mode==='working'?'commit':'working';
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  assert.equal(f.calls.filter(call=>call.openingContext===true).length,1,'focus cannot replace current selection');
  await page.click('[aria-label="최근 작업 열기"]');await page.waitForFunction(()=>document.querySelector('[aria-label="파일 diff"] .add'));
  assert.ok(f.calls.filter(call=>call.openingContext===true).length>=2);
 }finally{await browser?.close();await f.close();}
});

test('렌더링은 HTML 원문을 먼저 보여 주고 선택한 커밋의 Markdown을 연다',{timeout:30_000},async()=>{
 const f=await fixture(false,true);let browser;
 try{
  const git=(...args)=>execFileSync('git',['-C',f.project,...args],{encoding:'utf8'}).trim();
  git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
  await writeFile(join(f.project,'guide.md'),'# old');await writeFile(join(f.project,'page.html'),'<h1>hello</h1>');await writeFile(join(f.project,'blob.bin'),Buffer.from([0,1]));
  git('add','.');git('commit','-qm','baseline');
  await writeFile(join(f.project,'guide.md'),'# selected');git('commit','-qam','selected document');const sha=git('rev-parse','HEAD');
  await writeFile(join(f.project,'guide.md'),'# working');
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector('[data-post="20"]');await page.$eval('[data-post="20"]',el=>el.click());await page.locator('button.code-view-toggle').click();
  await page.locator('nav [title="page.html"]').click();
  await page.waitForFunction(()=>document.querySelector('[aria-label="파일 원문"]')?.textContent.includes('<h1>hello</h1>'));
  assert.equal(await page.$('.document-card'),null);
  await page.locator('nav [title="blob.bin"]').click();
  await page.waitForFunction(()=>document.querySelector('[aria-label="파일 원문"]')?.textContent.includes('텍스트로 표시할 수 없는 파일'));
  assert.equal(await page.$eval('[aria-label="파일 렌더링"]',el=>el.disabled),true);
  await page.locator('[aria-label="변경 기준"]').click();await page.locator('[aria-label="비교 대상 검색"]').fill('commit: selected document');await page.waitForSelector('[data-source="commit"][data-value="'+sha+'"]');await page.keyboard.press('Enter');
  await page.waitForFunction(()=>document.querySelector('[aria-label="파일 diff"]')?.textContent.includes('selected'));
  await page.locator('[aria-label="파일 렌더링"]').click();
  await page.waitForFunction(()=>document.querySelector('.document-card .md h1')?.textContent==='selected');
  assert.equal(await page.$('.code-panel'),null);
  assert.ok(f.calls.some(input=>input.commit===sha));
 }finally{await browser?.close();await f.close();}
});

test('PR 렌더링 버튼은 선택 파일과 표시 버전을 전달하고 고정 문서 창을 연다',{timeout:20_000},async()=>{
 const context={mode:'pr',render:true},f=await fixture(false,false,context);let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector('[data-post="20"]');await page.$eval('[data-post="20"]',el=>el.click());await page.locator('button.code-view-toggle').click();
  await page.waitForSelector('[aria-label="선택한 PR 파일 변경 내용"] .add');
  assert.equal(await page.$('.document-card'),null);
  await page.locator('[aria-label="PR 파일 렌더링"]').click();
  await page.waitForFunction(()=>document.querySelector('.document-card .md h1')?.textContent==='selected PR');
  assert.equal(context.renderRequest.id,'version-1');assert.equal(context.renderRequest.path,'guide.md');assert.equal(context.renderRequest.login,'test');
 }finally{await browser?.close();await f.close();}
});

for(const warning of ['disconnected','update','unavailable'])test('code opening keeps one compact actionable warning: '+warning,{timeout:30000},async()=>{
 const context={mode:warning==='unavailable'?'unavailable':'working',partial:true,evidence:'reported',
  notice:warning==='update'?'최근 작업 자동 열기에는 러너 업데이트가 필요합니다.':'마지막으로 확인된 작업입니다. 러너 연결이 끊겨 이후 작업을 확인하지 못했습니다.',
  ...(warning==='unavailable'?{reason:'마지막 작업 폴더를 열 수 없습니다. '+('/very-long-path/'.repeat(12))}:{})};
 const f=await fixture(false,false,context);let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(8000);await page.setViewport({width:1440,height:900});
  await page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.composeOpen','0'));
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector('[data-post]');
  await page.$eval('[data-post="20"]',node=>node.click());await page.waitForSelector('button.code-view-toggle');await page.click('button.code-view-toggle');
  await page.waitForSelector('.code-opening-warning');
  assert.equal(await page.$$eval('.code-panel > p',nodes=>nodes.length),1);
  const label=await page.$eval('.code-opening-warning > span',e=>e.textContent);
  assert.match(label,warning==='update'?/업데이트하세요/:warning==='unavailable'?/폴더를 열 수 없습니다/:/다시 연결한 뒤 최근 작업을 눌러 주세요/);
  for(const width of [1440,390])for(const theme of ['light','dark']){
   await page.setViewport({width,height:900});await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
   await page.waitForFunction(()=>{const width=document.querySelector('.code-panel')?.getBoundingClientRect().width;const previous=window.__codePanelWidth;window.__codePanelWidth=width;return width>300&&width===previous;},{polling:'raf'});
   const box=await page.$eval('.code-opening-warning',e=>{const r=e.getBoundingClientRect(),text=e.querySelector('span'),probe=document.createElement('span');probe.style.color='var(--bad)';e.append(probe);const expected=getComputedStyle(probe).color;probe.remove();return {panelWidth:e.closest('.code-panel').getBoundingClientRect().width,height:r.height,width:r.width,scroll:e.scrollWidth,color:getComputedStyle(e).color,expected,whiteSpace:getComputedStyle(text).whiteSpace,title:text.title};});
   if(process.env.CODE_NOTICE_SCREENSHOTS&&warning==='unavailable'){await mkdir('tmp',{recursive:true});await page.screenshot({path:`tmp/code-notice-${width}-${theme}.png`});}
   assert.ok(box.height<=30,JSON.stringify(box));assert.ok(box.scroll<=Math.ceil(box.width),JSON.stringify(box));assert.equal(box.color,box.expected);assert.equal(box.whiteSpace,'nowrap');assert.equal(box.title,label);
  }
  if(warning==='disconnected'){
   context.notice=undefined;
   await page.click('[aria-label="최근 작업 열기"]');
   await page.waitForSelector('.code-opening-warning',{hidden:true});
   assert.ok(f.calls.filter(call=>call.openingContext).length>=2,'recent work rechecks the recovered connection');
  }
  if(warning==='unavailable'){
   await page.click('.code-opening-warning button');await page.waitForSelector('.code-opening-warning',{hidden:true});
   await page.waitForFunction(()=>document.querySelector('[aria-label="변경 기준"]')?.textContent.includes('파일 탐색'));
   assert.ok(f.calls.some(call=>call.browseFiles&&!call.openingContext),'recovery still opens the working folder');
  }
 }finally{await browser?.close();await f.close();}
});


test('code selection menu follows keyboard and pointer selections without resizing the diff',async()=>{
 const f=await fixture();let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'a.local-link');
  await page.evaluate(()=>[...document.querySelectorAll('a.local-link')].find(link=>link.textContent==='소스 열기').click());
  await page.waitForSelector('.linked-line .code-sign');
  const height=await page.$eval('.code-diff',e=>e.clientHeight);
  await page.focus('.linked-line .code-sign');await page.keyboard.press('Enter');
  await page.waitForSelector('.code-actions');
  assert.equal(await page.$eval('.code-diff',e=>e.clientHeight),height,'선택 메뉴가 코드 영역 높이를 바꾸면 안 됩니다');
  await page.waitForSelector('.code-view>.selection-actions',{visible:true});
  await page.keyboard.down('Shift');await page.keyboard.press('ArrowDown');await page.keyboard.up('Shift');
  assert.equal(await page.$$eval('.code-line.quoted',rows=>rows.length),2);
  await page.waitForSelector('.code-view>.selection-actions',{visible:true});
  await page.$eval('.code-diff',e=>{e.scrollTop+=80});
  await page.waitForSelector('.code-view>.selection-actions',{hidden:true});
  assert.equal(await page.$$eval('.code-line.quoted',rows=>rows.length),2);
  await page.keyboard.press('Escape');assert.equal(await page.$$eval('.code-line.quoted',rows=>rows.length),0);
  await page.focus('[data-diff-row="350"] .code-sign');await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');await page.keyboard.down('Shift');await page.keyboard.press('Enter');await page.keyboard.up('Shift');
  assert.equal(await page.$$eval('.code-line.quoted',rows=>rows.length),2);
  await page.keyboard.press('Tab');
  assert.ok(await page.evaluate(()=>!!document.activeElement.closest('.selection-actions')),'Tab으로 인용 메뉴에 접근합니다');
  await page.keyboard.press('Escape');
  const coords=await page.$eval('[data-diff-row="350"]',e=>{const b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}});
  await page.mouse.move(coords.x,coords.y);await page.mouse.down();await page.mouse.move(coords.x,coords.y+40,{steps:5});await page.mouse.up();
  await page.waitForSelector('.code-view>.selection-actions',{visible:true});
  assert.ok(await page.$$eval('.code-line.quoted',rows=>rows.length)>1);
  const geometry=await page.$eval('.code-view>.selection-actions',e=>{const b=e.getBoundingClientRect(),p=e.parentElement.getBoundingClientRect();return {width:b.width,left:b.left,right:b.right,top:b.top,bottom:b.bottom,pLeft:p.left,pRight:p.right,pTop:p.top,pBottom:p.bottom}});
  assert.ok(geometry.width>=Math.min(320,geometry.pRight-geometry.pLeft-20),'중앙 선택에서 메뉴 폭을 과도하게 줄이지 않습니다');
  assert.ok(geometry.left>=geometry.pLeft&&geometry.right<=geometry.pRight&&geometry.top>=geometry.pTop&&geometry.bottom<=geometry.pBottom);
  await page.$eval('.code-diff',e=>{e.scrollTop+=40});await page.waitForSelector('.code-view>.selection-actions',{hidden:true});
  await page.evaluate(()=>{const e=document.querySelector('[data-diff-row="355"]');e.dispatchEvent(new PointerEvent('pointerdown',{pointerType:'touch',bubbles:true}));e.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1,clientX:e.getBoundingClientRect().left+30,clientY:e.getBoundingClientRect().top+10}));});
  await page.waitForSelector('.code-view>.selection-actions',{visible:true});
  assert.ok(await page.$$eval('.code-line.quoted',rows=>rows.length)>2,'터치가 기존 범위를 확장합니다');
  await page.click('[aria-label="diff 보기"]');await page.waitForSelector('[aria-label="파일 diff"] .add');
  await page.waitForSelector('.code-view>.selection-actions',{hidden:true});
  assert.equal(await page.$$eval('.code-line.quoted',rows=>rows.length),0);
 }finally{await browser?.close();await f.close()}
});

test('hidden quote preview does not consume Escape before clearing the selection', async()=>{
 const f=await fixture();let browser;
 try {
 browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
 const page=await browser.newPage();await page.setViewport({width:1440,height:1000});await page.goto(f.origin);await page.waitForSelector(READY+'a.local-link');
 await page.evaluate(()=>[...document.querySelectorAll('a.local-link')].find(e=>e.textContent==='소스 열기').click());await page.waitForSelector('.linked-line .code-sign');
 await page.focus('.linked-line .code-sign');await page.keyboard.press('Enter');await page.waitForSelector('.code-view>.selection-actions',{visible:true});
 await page.click('.selection-actions summary');
 await page.$eval('.code-diff',e=>{e.scrollTop+=80});await page.waitForSelector('.code-view>.selection-actions',{hidden:true});
 await page.keyboard.press('Escape');
 assert.equal(await page.$$('.code-line.quoted').then(a=>a.length),0);
 assert.ok(await page.$('.code-panel'), 'Escape clears the selection before closing the panel');
 }finally{await browser?.close();await f.close()}
});

/** Real repository with a feature worktree beside main and one changed file in each. */
async function worktreePage(width=1440){
 const f=await fixture(false,true);
 let browser;const close=async()=>{await browser?.close();await f.close();};
 try{
 const git=(...args)=>execFileSync('git',['-C',f.project,...args],{stdio:'pipe'}).toString().trim();
 const feature=join(f.project,'feature');
 await writeFile(join(f.project,'a.ts'),'export const place = "";\n');
 git('init','-q','-b','main');git('add','.');
 git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qm','baseline');
 git('worktree','add','-q','-b','fix/'+'a-long-branch-name-'.repeat(4)+'end',feature,'HEAD');
 await writeFile(join(f.project,'a.ts'),'export const place = "main";\n');
 await writeFile(join(feature,'a.ts'),'export const place = "feature";\n');
 browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
 const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width,height:900});
 await page.goto(f.origin,{waitUntil:'domcontentloaded'});
 await page.waitForSelector('[data-post="20"]');await page.$eval('[data-post="20"]',el=>el.click());
 await page.waitForSelector('button.code-view-toggle');
 return {f,git,feature,page,close};
 }catch(error){await close();throw error;}
}
const treeButton='button[aria-label="코드 worktree"]';
const treeText=page=>page.$eval(treeButton,node=>node.textContent.trim());
const pickTree=async(page,value)=>{
 await page.click(treeButton);
 await page.click('.select-options [role="option"][data-value='+JSON.stringify(value)+']');
};
const source=async(page,kind,value='')=>{
 await page.click('[aria-label="변경 기준"]');
 await page.waitForSelector(`[data-source="${kind}"][data-value="${value}"]`);
 await page.click(`[data-source="${kind}"][data-value="${value}"]`);
};
const added=(page,text)=>page.waitForFunction(text=>document.querySelector('.code-line.add code')?.textContent.includes(text),{},text);

for(const width of [1440,1000])test(`워크트리 버튼이 바로 보이고 모든 비교에서 고른 폴더를 표시한다 (${width}px)`,{timeout:30_000},async()=>{
 const {git,feature,page,close}=await worktreePage(width);
 try{
  await page.click('button.code-view-toggle');
  // Without touching the source button first.
  await page.waitForFunction(selector=>document.querySelector(selector)?.textContent.includes('main · 세션 작업 폴더'),{},treeButton);
  await pickTree(page,feature);
  await page.waitForFunction(selector=>document.querySelector(selector)?.textContent.includes('fix/a-long-branch-name-'),{},treeButton);
  await page.waitForFunction(root=>document.querySelector('.code-root')?.textContent===root,{},feature);
  assert.equal(await page.$eval('[aria-label="변경 기준"]',node=>node.textContent),'파일 탐색 ▾','the view stays, only the folder changes');
  const fits=await page.$eval(treeButton,node=>{
   const box=node.getBoundingClientRect(),panel=node.closest('.code-panel').getBoundingClientRect();
   return box.width>60&&box.left>=panel.left&&box.right<=panel.right&&document.documentElement.scrollWidth<=innerWidth;
  });
  assert.ok(fits,'a long branch name stays inside the panel');
  assert.equal(await page.$eval(treeButton,node=>node.title),feature);
  await source(page,'working');await added(page,'feature');
  assert.match(await treeText(page),/^fix\/a-long/);
  await pickTree(page,'');await added(page,'main');
  assert.equal(await treeText(page),'main · 세션 작업 폴더');
  await source(page,'commit',git('rev-parse','HEAD'));
  await page.waitForFunction(()=>document.querySelector('[aria-label="변경 기준"]').textContent.includes('baseline'));
  assert.equal(await treeText(page),'main · 세션 작업 폴더');
  // A commit or comparison belongs to the folder it was picked in.
  await pickTree(page,feature);await added(page,'feature');
  assert.equal(await page.$eval('[aria-label="변경 기준"]',node=>node.textContent),'미커밋 변경 ▾');
  await source(page,'branch','refs/heads/main');
  await page.waitForSelector('[aria-label="기준 브랜치"]');
  assert.match(await treeText(page),/^fix\/a-long/);
  await pickTree(page,'');await added(page,'main');
  assert.equal(await page.$('[aria-label="기준 브랜치"]'),null);
 }finally{await close();}
});

test('이름과 경로가 여러 줄이어도 워크트리 목록의 첫 항목이 검색창에 가리지 않는다',{timeout:30_000},async()=>{
 const {feature,page,close}=await worktreePage(1000);
 try{
  // Fonts differ between machines; wider letters wrap these names onto more lines everywhere.
  await page.addStyleTag({content:'.select-options *{letter-spacing:.6px}'});
  await page.click('button.code-view-toggle');
  await page.waitForFunction(selector=>document.querySelector(selector)?.textContent.includes('main · 세션 작업 폴더'),{},treeButton);
  await pickTree(page,feature);
  await page.waitForFunction(root=>document.querySelector('.code-root')?.textContent===root,{},feature);
  await page.click(treeButton);
  const {first,search,menu}=await page.evaluate(()=>Object.fromEntries(Object.entries({first:'.select-options [role="option"]',search:'.select-search',menu:'.menu'}).map(([key,selector])=>{
   const {top,bottom}=document.querySelector(selector).getBoundingClientRect();return [key,{top,bottom}];
  })));
  assert.ok(first.top>=search.bottom,`the list opens with room for every row: ${first.top} >= ${search.bottom}`);
  assert.ok(menu.bottom<=900);
  await page.click('.select-options [role="option"][data-value=""]');
  await page.waitForFunction(selector=>document.querySelector(selector)?.textContent.includes('main · 세션 작업 폴더'),{},treeButton);
 }finally{await close();}
});

test('마지막 커밋으로 열려도 워크트리 버튼에 그 폴더가 보이고 세션 폴더로 바꿀 수 있다',{timeout:30_000},async()=>{
 const {f,git,feature,page,close}=await worktreePage();
 try{
  git('-C',feature,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','-qam','last work');
  const commit=git('-C',feature,'rev-parse','HEAD');
  await page.setRequestInterception(true);
  page.on('request',async request=>{
   const body=new URL(request.url()).pathname==='/api/code-view'&&JSON.parse(request.postData());
   if(!body.openingContext&&!body.openingHandle)return void request.continue();
   const listing=await(await fetch(f.origin+'/api/code-view',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({source:'',task_id:body.task_id,path:body.path,kind:body.kind,commit,worktree:feature})})).json();
   void request.respond({status:200,contentType:'application/json',body:JSON.stringify({...listing,...(body.openingContext?{opening:{version:1,revision:'1',mode:'commit',handle:'h',worktree:feature,commit}}:{})})});
  });
  await page.click('button.code-view-toggle');await added(page,'feature');
  assert.match(await treeText(page),/^fix\/a-long/);
  await page.click(treeButton);await page.waitForSelector('.select-options');
  assert.deepEqual(await page.$$eval('.select-options [role="option"] b',nodes=>nodes.map(node=>node.textContent).map(text=>text.startsWith('fix/')?'feature':text)),['main · 세션 작업 폴더','feature'],'each folder appears once');
  await page.click('.select-options [role="option"][data-value=""]');await added(page,'main');
  assert.equal(await treeText(page),'main · 세션 작업 폴더');
 }finally{await close();}
});

test('워크트리가 하나면 그 이름만 보이고 PR에서는 워크트리를 골라 돌아온다',{timeout:30_000},async()=>{
 const {git,feature,page,close}=await worktreePage();
 try{
  git('worktree','remove','--force',feature);
  await page.click('button.code-view-toggle');
  await page.waitForFunction(selector=>document.querySelector(selector)?.textContent.includes('main · 세션 작업 폴더'),{},treeButton);
  await page.click(treeButton);
  assert.deepEqual(await page.$$eval('.select-options [role="option"]',nodes=>nodes.map(node=>node.dataset.value)),['']);
  await page.keyboard.press('Escape');
  await page.click('[aria-label="변경 기준"]');
  await page.type('[aria-label="비교 대상 검색"]','https://github.com/example/repo/pull/7');
  await page.keyboard.press('Enter');
  await page.waitForFunction(selector=>document.querySelector(selector)?.textContent.trim()==='워크트리 선택',{},treeButton);
  await pickTree(page,'');await added(page,'main');
  assert.equal(await treeText(page),'main · 세션 작업 폴더');
 }finally{await close();}
});

for(const editor of ['default','vim','emacs'])test(`Ctrl+/로 코드뷰를 열고 닫는다 (${editor})`,{timeout:30_000},async()=>{
 const {page,close}=await worktreePage();
 try{
  await page.evaluate(mode=>{
   localStorage.setItem('agent-desk.editor-mode',mode);
   localStorage.setItem('agent-desk.threadReferences',JSON.stringify({t9:{ids:[20],open:false}}));
  },editor);
  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForSelector('[data-post="20"]');await page.$eval('[data-post="20"]',el=>el.click());
  const press=async key=>{await page.keyboard.down('Control');await page.keyboard.press(key);await page.keyboard.up('Control');};
  const open=()=>page.waitForSelector('.code-panel nav [title="a.ts"]'),closed=()=>page.waitForSelector('.code-panel',{hidden:true});
  const pins='.thread-references:not([inert])';
  await page.waitForSelector('button.code-view-toggle');
  assert.equal(await page.$eval('button.code-view-toggle',node=>node.getAttribute('aria-keyshortcuts')),'Control+/');
  await press('Slash');await open();await press('Slash');await closed();
  const input=await page.waitForSelector('.reply-box .cm-content, .reply-box textarea');
  await input.click();
  await page.keyboard.type('draft');
  const draft=()=>page.$eval('.reply-box .cm-content, .reply-box textarea',node=>node.value??node.textContent);
  assert.equal(await draft(),'draft');
  if(editor==='vim')await page.keyboard.press('Escape'); // Normal mode must not take the key either.
  await press('Slash');await open();assert.equal(await draft(),'draft','the key is not typed');
  await page.focus('.reply-box .cm-content, .reply-box textarea');
  await press('Slash');await closed();
  // Held down, it toggles once.
  await page.keyboard.down('Control');await page.keyboard.down('Slash');await page.keyboard.down('Slash');await page.keyboard.up('Slash');await page.keyboard.up('Control');await open();
  // From inside the code view: a file button.
  await page.focus('.code-panel nav [title="a.ts"]');await press('Slash');await closed();
  await page.waitForFunction(()=>!document.activeElement?.closest('[inert], .code-panel')&&document.activeElement!==document.body);
  // Either key replaces the other pane, as their buttons do.
  await press('Slash');await open();
  await page.focus('.code-panel nav [title="a.ts"]');await press('Semicolon');await closed();await page.waitForSelector(pins);
  await press('Slash');await open();assert.equal(await page.$(pins),null);
  await press('Slash');await closed();
  // An open dialog keeps its keys.
  await press('Slash');await open();
  await page.click('[aria-label="변경 기준"]');await page.waitForSelector('[aria-label="비교 대상 검색"]');
  await press('Slash');assert.ok(await page.$('.code-panel'));assert.ok(await page.$('[aria-label="비교 대상 검색"]'));
 }finally{await close();}
});
