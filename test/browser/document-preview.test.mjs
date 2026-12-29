import {chooseSelect} from './select-control.mjs';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname,resolve,sep} from 'node:path';
import {test} from 'node:test';
import puppeteer from 'puppeteer-core';
import {DocumentPreviews} from '../../hub/src/document-previews.ts';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

// A post shows its task's color once the task has arrived; before that its files cannot be opened.
const READY='.group[style*="--pc"] ';
const dist=resolve(import.meta.dirname,'../../web/dist');
const html=`<!doctype html><link rel="stylesheet" href="assets/style.css"><div id="card">원문</div>
<button id="increment" onclick="document.querySelector('#value').textContent=Number(document.querySelector('#value').textContent)+1">증가</button>
<span id="value">0</span><input id="typing"><script src="assets/app.js"></script><script>
window.inlineRan=true;document.querySelector('#card').textContent='JS 실행됨';
try{parent.document.body.dataset.previewEscape='yes'}catch{document.querySelector('#card').dataset.parent='blocked'}
fetch('/api/forbidden').catch(()=>{});
</script>`;

function tinyPdf(rotation = 0, userUnit = 1, {height = 200, streams = [
 'BT /F1 24 Tf 40 100 Td (First PDF page) Tj ET','BT /F1 24 Tf 40 100 Td (Needle second page) Tj ET',
]} = {}) {
 const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
  ...[5,6].map(content=>`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 ${height}] /Rotate ${rotation} /UserUnit ${userUnit} /Resources << /Font << /F1 7 0 R /F2 8 0 R >> >> /Contents ${content} 0 R >>`),
  ...streams.map(stream=>`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`),'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>'];
 let body='%PDF-1.7\n';const offsets=[0];
 objects.forEach((object,index)=>{offsets.push(Buffer.byteLength(body));body+=`${index+1} 0 obj\n${object}\nendobj\n`});
 const xref=Buffer.byteLength(body);body+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`;
 for(const offset of offsets.slice(1))body+=`${String(offset).padStart(10,'0')} 00000 n \n`;
 return body+`trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
}

async function fixture(message){
 const state={html,texts:{},activations:0,forbidden:0,released:[],sources:[],templates:{revision:'initial',items:[]},sends:[]};const data=interactionData(24);
 if(message) for(const rows of data.data) for(const event of rows) event.payload.text=message;
 const cache=new DocumentPreviews(async(_s,_t,href,_b,receive)=>{
  state.sources.push(_s);
  const body=state.texts[href]??(href.endsWith('.pdf')?tinyPdf():href.endsWith('.png')?Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGNkAAAAASUVORK5CYII=','base64'):
   href.endsWith('.css')?'#card{color:rgb(1,2,3)}@media(max-width:400px){#card{color:rgb(4,5,6)}}'
   :href.endsWith('.js')?'window.externalRan=true':state.html);
  return receive(new Response(body,{headers:{'x-desk-filename':href.split('/').at(-1),'content-length':String(Buffer.byteLength(body))}}));
 });let origin;
 const server=createServer(async(req,res)=>{
  try{
   const url=new URL(req.url,origin),parts=url.pathname.split('/').filter(Boolean);
   if(parts[0]==='_preview'){await cache.serve(parts[1],parts.slice(2).join('/'),res,origin);return}
   if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return}
   if(parts[0]==='api'){
    let input={};if(req.method!=='GET'){let body='';for await(const c of req)body+=c;input=body?JSON.parse(body):{}}
    let body=data(url);
    if(url.pathname==='/api/file-path' && state.filePath)body=state.filePath;
    if(message && parts[1]==='tasks' && parts[3]==='events')body={events:data.data.flat().filter(e=>e.task_id===parts[2]),more:false};
    if(url.pathname==='/api/state')body={...body,tasks:[...body.tasks.map(task=>task.id===state.noteTask?{...task,kind:'note'}:task),{...body.tasks[0],id:'w:shared-runner:t0',title:'공유 미리보기'}]};
    if(url.pathname==='/api/forbidden'){state.forbidden++;body={}}
    if(url.pathname==='/api/preview'){
     if(req.method==='POST')body=await cache.prepare(input.source??'',input.task_id,input.href,input.refresh===true,()=>true,undefined,'fixture');
     if(req.method==='PUT'){cache.renew(input.id);body={ok:true}}
     if(req.method==='DELETE'){state.released.push(input.id);await cache.release(input.id);body={ok:true}}
    }
    if(url.pathname==='/api/library/archive' && req.method==='POST'){
     const {bytes,name}=await cache.archiveSource(input.id,'fixture');
     state.archived={name,text:bytes.toString()};body={id:7};
    }
    if(url.pathname==='/api/preview/text')body=await cache.textPage(input.id,input.before,'fixture');
    if(url.pathname==='/api/preview/interactive'){state.activations++;body=await cache.interactive(input.id,input.version,'fixture')}
    if(url.pathname==="/api/updates")body={...body,targets:[]};
    if(url.pathname==='/api/removals')body=[];
    if(url.pathname==='/api/prompt-templates'){if(req.method==='PUT')state.templates={...input,revision:'saved'};body=state.templates;}
    if(url.pathname.endsWith('/messages')){state.sends.push({path:url.pathname,operation:req.headers['x-desk-operation-id'],...input});body={task_id:url.pathname.split('/')[3]};const reply=await state.reply?.();if(reply){res.writeHead(reply.status??200,{'content-type':'application/json'});res.end(JSON.stringify({...body,...reply.body}));return;}}
    if(url.pathname==='/api/message-sources')body=[{sourceId:'',workspaceId:'fixture'}];
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(body));return;
   }
   const file=resolve(dist,'.'+(url.pathname==='/'?'/index.html':url.pathname));
   if(!file.startsWith(dist+sep))throw Error('path');
   res.writeHead(200,{'content-type':({'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.wasm':'application/wasm','.css':'text/css'})[extname(file)]??'application/octet-stream'});
   res.end(await readFile(file));
  }catch(e){if(!res.headersSent)res.writeHead(e.status??500,{'content-type':'application/json'});res.end(JSON.stringify({error:e.message}))}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));origin=`http://127.0.0.1:${server.address().port}`;
 return {state,origin,close:async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));await cache.close()}};
}

const frameOf=async page=>(await page.$('.document-card iframe')).contentFrame();
test('HTML scripts require risk approval, render directly and revoke on version change', {timeout:45_000},async()=>{
 const f=await fixture();let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  // Old raster-preview consent must not authorize code on this device.
  await page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.document-script.v1:'+JSON.stringify(['t0','report.html']),'legacy-consent'));
  const open=async()=>{
   await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'[data-post]');
   await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'report.html'}})));
   await page.waitForSelector('.document-card iframe');
  };
  await open();let frame=await frameOf(page);await frame.waitForSelector('#card');
  assert.equal(await page.$eval('.document-card iframe',el=>el.getAttribute('sandbox')),'allow-scripts');
  assert.equal(await frame.evaluate(()=>typeof window.inlineRan),'undefined');assert.equal(f.state.activations,0);
  await page.click('[aria-label="이 문서에서 JS 실행"]');await page.waitForSelector('[aria-label="문서 JS 실행 확인"]');
  assert.equal(f.state.activations,0,'opening the warning must not execute scripts');
  await page.click('[aria-label="문서 JS 실행 확인"] .btn:not(.primary)');
  assert.equal(f.state.activations,0);
  await page.click('[aria-label="이 문서에서 JS 실행"]');await page.click('[aria-label="문서 JS 실행 확인"] .primary');
  await page.waitForSelector('.document-interactive iframe');frame=await frameOf(page);await frame.waitForFunction(()=>window.inlineRan===true);
  assert.equal(await frame.$eval('#card',el=>el.dataset.parent),'blocked');
  assert.equal(await page.evaluate(()=>document.body.dataset.previewEscape),undefined);
  assert.equal(await frame.evaluate(()=>typeof window.externalRan),'undefined','unapproved relative JS stays blocked');
  assert.equal(await frame.$eval('#card',el=>getComputedStyle(el).color),'rgb(1, 2, 3)');
  await frame.click('#increment');assert.equal(await frame.$eval('#value',el=>el.textContent),'1');
  await frame.type('#typing','keyboard input');assert.equal(await frame.$eval('#typing',el=>el.value),'keyboard input');
  await page.$eval('.document-card iframe',el=>el.style.width='320px');
  await frame.waitForFunction(()=>innerWidth===320&&getComputedStyle(document.querySelector('#card')).color==='rgb(4, 5, 6)');
  assert.equal(f.state.forbidden,0);
  const activeUrl=await page.$eval('.document-card iframe',el=>el.getAttribute('src'));
  await page.click('[aria-label="이 문서의 JS 실행 허용 취소"]');
  await page.waitForSelector('.document-card > iframe');
  await page.waitForFunction(()=>!document.querySelector('.document-interactive'));
  const deadline=Date.now()+2000;while(!f.state.released.includes(activeUrl.split('/')[2])&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));
  assert.ok(f.state.released.includes(activeUrl.split('/')[2]));
  assert.equal((await fetch(f.origin+activeUrl)).status,404);
  // A file edited after the warning must not execute under the previous approval.
  const oldStatic=await page.$eval('.document-card iframe',el=>el.getAttribute('src'));
  await page.click('[aria-label="이 문서에서 JS 실행"]');f.state.html=html.replace('원문','새 버전');
  await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/preview/interactive')&&r.status()===409),
    page.click('[aria-label="문서 JS 실행 확인"] .primary')]);
  await page.waitForSelector('[aria-label="이 문서에서 JS 실행"]');
  await page.waitForFunction(prior=>{const f=document.querySelector('.document-card > iframe');return f&&f.getAttribute('src')!==prior}, {},oldStatic);
  frame=await frameOf(page);await frame.waitForSelector('#card');
  assert.equal(await frame.$eval('#card',el=>el.textContent),'새 버전');assert.equal(await frame.evaluate(()=>typeof window.inlineRan),'undefined');
  await page.click('[aria-label="이 문서에서 JS 실행"]');await page.click('[aria-label="문서 JS 실행 확인"] .primary');
  await page.waitForSelector('.document-interactive iframe');frame=await frameOf(page);await frame.waitForFunction(()=>window.inlineRan===true);
  await open();await page.waitForSelector('.document-interactive iframe');frame=await frameOf(page);await frame.waitForFunction(()=>window.inlineRan===true);
 }finally{await browser?.close();await f.close()}
});

test('HTML execution stops displaying offscreen and requires renewed consent after changes', {timeout:45_000},async()=>{
 const f=await fixture();let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'report.html'}})));
  await page.waitForSelector('.document-card iframe');
  await page.click('[aria-label="이 문서에서 JS 실행"]');await page.click('[aria-label="문서 JS 실행 확인"] .primary');
  await page.waitForSelector('.document-interactive iframe');
  let frame=await frameOf(page);await frame.waitForFunction(()=>window.inlineRan===true);
  const active=await page.$eval('.document-card iframe',el=>el.src);
  await page.$eval('.document-card',el=>el.style.transform='translateY(3000px)');
  await page.waitForFunction(()=>!document.querySelector('.document-interactive iframe'));
  await page.waitForFunction(()=>document.querySelector('.document-interactive'));
  const deadline=Date.now()+2000;while(!f.state.released.includes(new URL(active).pathname.split('/')[2])&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));
  assert.equal((await fetch(active)).status,404);
  await page.$eval('.document-card',el=>el.style.transform='');
  await page.waitForSelector('.document-interactive iframe');
  frame=await frameOf(page);await frame.waitForFunction(()=>window.inlineRan===true);
  const tab=await browser.newPage();await tab.goto(f.origin,{waitUntil:'domcontentloaded'});
  // Headless Shell has no tab strip. Exercise Chrome's real visibility transition
  // via its page lifecycle, without overriding document.hidden or DOM events.
  const shell=process.env.CHROME_BIN?.includes('chrome-headless-shell');
  if(shell && !await page.evaluate(()=>document.hidden)){
    const client=await page.createCDPSession();
    await client.send('Page.setWebLifecycleState',{state:'frozen'});
    await client.send('Page.setWebLifecycleState',{state:'active'});
    await client.detach();
  }
  await page.waitForFunction(()=>document.hidden&&!document.querySelector('.document-interactive iframe'),{polling:100});
  await tab.evaluate(()=>localStorage.removeItem('agent-desk.document-script.v2:'+JSON.stringify(['t0','report.html'])));
  await page.waitForSelector('.document-card > iframe');
  assert.equal(await page.$('.document-interactive'),null);
  await page.bringToFront();
  if(shell)await page.emulateFocusedPage(true);
  await page.click('[aria-label="이 문서에서 JS 실행"]');await page.click('[aria-label="문서 JS 실행 확인"] .primary');
  await page.waitForSelector('.document-interactive iframe');
  frame=await frameOf(page);await frame.waitForFunction(()=>window.inlineRan===true);
  await page.$eval('.document-card',el=>el.style.transform='translateY(3000px)');
  await page.waitForFunction(()=>!document.querySelector('.document-interactive iframe'));
  f.state.html=html.replace('원문','새 문서 버전');
  const refreshed=page.waitForResponse(r=>r.url().endsWith('/api/preview')&&r.request().method()==='POST'&&r.status()===200);
  await page.$eval('.document-card',el=>el.style.transform='');
  await page.waitForSelector('[aria-label="이 문서에서 JS 실행"]');
  await page.waitForSelector('.document-card > iframe');
  const next=await (await refreshed).json();
  await page.waitForFunction(url=>document.querySelector('.document-card iframe')?.getAttribute('src')===url,{},next.url);
  frame=await frameOf(page);await frame.waitForSelector('#card');
  assert.equal(await frame.$eval('#card',el=>el.textContent),'새 문서 버전');
  assert.equal(await frame.evaluate(()=>typeof window.inlineRan),'undefined');
 }finally{await browser?.close();await f.close()}
});

test('PDF renders selectable pages, zooms, searches and copies text; shared images retain fit and original modes', {timeout:45_000},async()=>{
 const f=await fixture();let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(8000);await page.setViewport({width:1440,height:1000});
  const requests=[];page.on('request',request=>requests.push(request.url()));
  await browser.defaultBrowserContext().overridePermissions(f.origin,['clipboard-read','clipboard-write']);
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'report.pdf'}})));
  await page.waitForFunction(()=>document.querySelector('.pdf-preview .textLayer')?.textContent.includes('First PDF page'));
  assert.equal(await page.$eval('.pdf-preview canvas',canvas=>canvas.width),400);
  assert.equal(await page.$eval('.pdf-preview .textLayer span',span=>getComputedStyle(span).userSelect),'text');
  await page.waitForFunction(()=>{const canvas=document.querySelector('.pdf-preview canvas');const data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;return data.some((value,index)=>index%4!==3&&value<200)});
  await chooseSelect(page,'[aria-label="PDF 확대"]','1.5');
  await page.waitForFunction(()=>document.querySelector('.pdf-preview canvas')?.width===600);
  await page.click('[aria-label="PDF 다음 페이지"]');
  await page.waitForFunction(()=>document.querySelector('.pdf-preview .textLayer')?.textContent.includes('Needle second page'));
  await page.click('[aria-label="PDF 이전 페이지"]');
  await page.waitForFunction(()=>document.querySelector('.pdf-preview .textLayer')?.textContent.includes('First PDF page'));
  await page.type('[aria-label="PDF 검색어"]','Needle');
  await page.waitForFunction(()=>document.querySelector('[aria-label="PDF 페이지"]').value==='2'&&document.querySelector('.pdf-search-match')?.textContent.includes('Needle'));
  await page.click('[aria-label="PDF 현재 페이지 텍스트 복사"]');
  assert.match(await page.evaluate(()=>navigator.clipboard.readText()),/Needle second page/);
  const status='[aria-label="PDF 텍스트 검색"] [role="status"]';
  await page.click('[aria-label="PDF 이전 페이지"]');
  await page.waitForFunction(s=>document.querySelector(s).textContent==='검색 결과가 있는 페이지 1개',{},status);
  await page.click('[aria-label="PDF 다음 검색 페이지"]');
  await page.waitForFunction(()=>document.querySelector('[aria-label="PDF 페이지"]').value==='2');
  await page.$eval('[aria-label="PDF 검색어"]',input=>{input.focus();input.select();});
  await page.keyboard.press('Backspace');
  await page.keyboard.type('page');
  const waitMatch=(number)=>page.waitForFunction((s,n)=>document.querySelector(s).textContent===n+' / 2 페이지'&&document.querySelector('[aria-label="PDF 페이지"]').value===String(n),{},status,number);
  await waitMatch(1);
  await page.click('[aria-label="PDF 다음 페이지"]');
  await waitMatch(2);
  await page.click('[aria-label="PDF 다음 검색 페이지"]');
  await waitMatch(1);
  await page.click('[aria-label="PDF 이전 검색 페이지"]');
  await waitMatch(2);
  assert.ok(requests.some(url=>url.endsWith('.mjs')),'the matching PDF worker is loaded locally');
  assert.ok(requests.every(url=>url.startsWith(f.origin)),'PDF never fetches an external CDN or document URL');
  await page.click('[aria-label="문서 닫기"]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'w:shared-runner:t0',href:'shared.png'}})));
  await page.waitForFunction(()=>document.querySelector('.image-preview img')?.naturalWidth===1);
  assert.ok(f.state.sources.includes('shared-runner'),'shared image request retains its source workspace');
  assert.ok(await page.$('.image-preview-scroll.fit'));
  await page.click('.image-preview button:nth-child(2)');
  assert.equal(await page.$('.image-preview-scroll.fit'),null);
  await page.click('.image-preview button:nth-child(1)');
  assert.ok(await page.$('.image-preview-scroll.fit'));
 }finally{await browser?.close();await f.close()}
});

test('PDF reveals a search phrase across font changes and preserves the clipboard on textless pages', {timeout:45_000}, async()=>{
 const f=await fixture();let browser;
 f.state.texts['drawing.pdf']=tinyPdf(0,1,{height:1300,streams:[
  '0.5 g 20 1190 300 50 re f',
  'BT /F1 20 Tf 20 1220 Td (Header) Tj ET BT /F1 20 Tf 20 40 Td (The North) Tj /F2 20 Tf (wind atlas) Tj ET',
 ]});
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(8000);await page.setViewport({width:1440,height:1000});
  await browser.defaultBrowserContext().overridePermissions(f.origin,['clipboard-read','clipboard-write','clipboard-sanitized-write']);
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'drawing.pdf'}})));
  const copy='[aria-label="PDF 현재 페이지 텍스트 복사"]';
  await page.waitForSelector(copy);
  await page.type('[aria-label="PDF 검색어"]','northWIND');
  await page.waitForFunction(()=>{
   const scroll=document.querySelector('.pdf-preview-scroll'), marks=[...document.querySelectorAll('.pdf-search-match')];
   if (!scroll || scroll.scrollTop===0 || marks.map(mark=>mark.textContent).join('')!=='Northwind') return false;
   const viewport=scroll.getBoundingClientRect();
   return marks.every(mark=>{const r=mark.getBoundingClientRect();return r.top>=viewport.top && r.bottom<=viewport.top+scroll.clientHeight;});
  });
  assert.deepEqual(await page.$$eval('.pdf-search-match',marks=>marks.map(mark=>mark.textContent)),['North','wind']);
  await page.click(copy);
  const copied=await page.evaluate(()=>navigator.clipboard.readText());
  assert.match(copied,/The Northwind atlas/);
  await page.click('[aria-label="PDF 이전 페이지"]');
  await page.waitForFunction(s=>document.querySelector('[aria-label="PDF 페이지"]').value==='1'&&!document.querySelector('.pdf-preview p[role="status"]')&&document.querySelector(s).disabled,{},copy);
  await page.click(copy);
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),copied);
 }finally{await browser?.close();await f.close()}
});

test('text viewers retain invalid source, highlight JSON and format without changing numeric values', {timeout:45_000},async()=>{
 const f=await fixture();let browser;
 f.state.texts['data.json']='{"large":9007199254740993123,"x":"<script>unsafe</script>","arr":[1,2]}';
 f.state.texts['broken.json']='{"broken": nope}';
 f.state.texts['deep.json']='['.repeat(257)+'0'+']'.repeat(257);
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'[data-post]');
  const open=async href=>page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href}})),href);
  await open('data.json');await page.waitForSelector('.text-file-preview .hljs-number');
  assert.match(await page.$eval('.text-file-scroll',el=>el.textContent),/9007199254740993123/);
  await page.evaluate(()=>[...document.querySelectorAll('.text-file-tools button')].find(el=>el.textContent==='정돈 보기').click());
  await page.waitForFunction(()=>document.querySelectorAll('.text-file-line').length>1);
  assert.match(await page.$eval('.text-file-scroll',el=>el.textContent),/9007199254740993123/);
  assert.equal(await page.$('.text-file-scroll script'),null);
  await open('broken.json');await page.waitForFunction(()=>[...document.querySelectorAll('.document-card')].some(el=>el.textContent.includes('문법 오류:')));
  const broken=await page.$$eval('.document-card',els=>els.find(el=>el.textContent.includes('문법 오류:')).textContent);assert.match(broken,/"broken": nope/);
  await open('deep.json');
  await page.waitForFunction(()=>[...document.querySelectorAll('[role="status"]')].some(el=>el.textContent.includes('중첩이 너무 깊어')));
  const limited=await page.$$eval('.document-card',cards=>{
   const card=cards.find(el=>el.querySelector('strong')?.textContent==='deep.json');
   return {message:card.querySelector('[role="status"]').textContent,source:card.querySelector('.text-file-line code').textContent,
    disabled:[...card.querySelectorAll('button')].find(el=>el.textContent==='정돈 보기').disabled};
  });
  assert.doesNotMatch(limited.message,/문법 오류/);assert.equal(limited.source,f.state.texts['deep.json']);assert.equal(limited.disabled,true);
  assert.equal(f.state.activations,0);
 }finally{await browser?.close();await f.close()}
});

test('the entire row range is reachable for a multi-million-line text and empty files have no row range', {timeout:45_000},async()=>{
 const f=await fixture();let browser;
 f.state.texts['many.txt']='x\n'.repeat(1_699_999)+'END';
 f.state.texts['empty.txt']='';
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'[data-post]');
  const open=href=>page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href}})),href);
  await open('many.txt');await page.waitForSelector('.text-file-line[data-line="1"]');
  await page.$eval('.text-file-scroll',el=>el.scrollTop=(el.scrollHeight-el.clientHeight)/2);
  await page.waitForSelector('.text-file-line[data-line="850000"]');
  await page.$eval('.text-file-scroll',el=>el.scrollTop=el.scrollHeight);
  await page.waitForFunction(()=>{
   const row=document.querySelector('.text-file-line[data-line="1700000"]');
   if(!row)return false;
   const viewport=row.closest('.text-file-scroll').getBoundingClientRect(),rect=row.getBoundingClientRect();
   return rect.top>=viewport.top&&rect.bottom<=viewport.bottom+1&&row.querySelector('code').textContent==='END';
  });
  assert.ok(await page.$$eval('.text-file-line',els=>els.length)<100);
  await open('empty.txt');
  await page.waitForFunction(()=>[...document.querySelectorAll('.text-file-tools .small')].some(el=>el.textContent==='전체 0행'));
 }finally{await browser?.close();await f.close()}
});

test('large log previews show original tail line numbers and prepend earlier pages in a bounded DOM', {timeout:45_000},async()=>{
 const f=await fixture();let browser;
 f.state.texts['runtime.log']=Array.from({length:30_000},(_,i)=>`${i+1}: 한글 로그 ${'x'.repeat(30)}\n`).join('');
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'runtime.log'}})));
  await page.waitForSelector('.text-file-line[data-line="30000"]');
  const first=await page.$eval('.text-file-tools .small',el=>el.textContent);
  await page.evaluate(()=>[...document.querySelectorAll('.text-file-tools button')].find(el=>el.textContent==='앞부분 더 읽기').click());
  await page.waitForFunction(first=>document.querySelector('.text-file-tools .small')?.textContent!==first,{},first);
  await page.waitForSelector('.text-file-line[data-line="30000"]');
  assert.ok(await page.$$eval('.text-file-line',els=>els.length)<100);
  assert.equal(f.state.activations,0);
 }finally{await browser?.close();await f.close()}
});

test('PDF text selection follows page rotation and user units', {timeout:45_000}, async () => {
 const f = await fixture();
 let browser;
 try {
  browser = await puppeteer.launch({executablePath:process.env.CHROME_BIN ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'), headless:true, pipe:true, args:['--disable-background-networking']});
  const page = await browser.newPage();
  await page.setViewport({width:1600, height:1200});
  await page.goto(f.origin, {waitUntil:'domcontentloaded'});
  await page.waitForSelector(READY+'[data-post]');
  for (const rotation of [0, 90, 180, 270]) {
   for (const userUnit of [1, 2]) {
    const href = `geometry-${rotation}-${userUnit}.pdf`;
    f.state.texts[href] = tinyPdf(rotation, userUnit);
    await page.evaluate(path => window.dispatchEvent(new CustomEvent('desk-document-open', {detail:{taskId:'t0', href:path}})), href);
    await page.waitForFunction(() => document.querySelector('.pdf-preview .textLayer')?.textContent.includes('First PDF page') && !document.querySelector('.pdf-preview p[role="status"]'));
    const points = await page.$eval('.pdf-preview canvas', (canvas, {rotation, userUnit}) => {
     const bounds = canvas.getBoundingClientRect();
     return [88, 142].map(x => {
      const y = 94.5;
      const [left, top] = {0:[x, y], 90:[200-y, x], 180:[400-x, 200-y], 270:[y, 400-x]}[rotation];
      return {x:bounds.left + left * userUnit, y:bounds.top + top * userUnit};
     });
    }, {rotation, userUnit});
    await page.mouse.move(points[0].x, points[0].y);
    await page.mouse.down();
    await page.mouse.move(points[1].x, points[1].y, {steps:16});
    await page.mouse.up();
    assert.equal(await page.evaluate(() => getSelection().toString().trim()), 'PDF', href);
    await page.click('[aria-label="문서 닫기"]');
    await page.waitForFunction(() => !document.querySelector('.pdf-preview'));
   }
  }
 } finally { await browser?.close(); await f.close(); }
});

test('CSV preview switches headers and pages without altering quoted data', {timeout:45_000}, async()=>{
 const f=await fixture();let browser;
 f.state.texts['sample.csv']='id,"day  one\nnext"\r\n007,"hello,\r\nworld"\r\n'+Array.from({length:150},(_,i)=>i+',item').join('\r\n');
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'sample.csv'}})));
  const panel='section[aria-label="표 미리보기"]';
  await page.waitForSelector(panel+' tbody td');
  assert.equal(await page.$eval(panel+' th:last-child',el=>el.firstChild.textContent),'day  one\nnext');
  assert.deepEqual(await page.$$eval(panel+' tbody tr:first-child td',els=>els.map(e=>e.textContent)),['007','hello,\r\nworld']);
  await page.click(panel+' input');
  assert.equal(await page.$eval(panel+' tbody td',el=>el.textContent),'id');
  await page.click(panel+' nav button:last-child');
  assert.notEqual(await page.$eval(panel+' tbody td',el=>el.textContent),'id');
 }finally{await browser?.close();await f.close()}
});

async function selectChartAxes(card,x=1,y=2){
 await card.$eval('thead th:nth-child('+x+')',el=>el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2})));
 await card.$eval('thead th:nth-child('+y+') button',el=>el.click());
}

test('CSV and Markdown tables share axis selection and preserve the original table', {timeout:45_000}, async()=>{
 const f=await fixture();let browser;
 f.state.texts['chart.csv']='city,2024,2025\nA,10,-5\nB,20,12';
 f.state.texts['chart.md']='| City | 2024 | 2025 |\n| --- | --- | --- |\n| **A** | $10$ | $-5$ |\n| B | $20$ | $12$ |';
 f.state.texts['scores.tsv']='Score\tCity\n10\tA\n20\tB';
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  for (const href of ['chart.csv','chart.md']) {
   await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href}})),href);
   const card=await page.waitForFunction(href=>[...document.querySelectorAll('.document-card')].find(el=>el.querySelector('strong')?.textContent===href&&el.textContent.includes('그래프 보기')),{},href);
   await card.evaluate(el=>[...el.querySelectorAll('button')].find(b=>b.textContent==='그래프 보기').click());
   assert.equal(await card.$('.chart-header-x-badge, fieldset input:checked, svg[role="img"]'),null);
   assert.equal(await card.$('.chart-settings'),null);
   await (await card.$('.chart-settings-toggle')).click();
   assert.equal(await card.$eval('.chart-axis-selects select',el=>el.value),'');
   await selectChartAxes(card);
   assert.equal(await card.evaluate(el=>el.querySelectorAll('svg[role="img"] rect').length),2);
   await card.evaluate(el=>[...el.querySelectorAll('fieldset input')].at(-1).click());
   assert.equal(await card.evaluate(el=>el.querySelectorAll('svg[role="img"] rect').length),4);
   assert.deepEqual(await card.evaluate(el=>[...el.querySelectorAll('svg[role="img"] rect title')].map(t=>t.textContent)),
    ['A · 2024 · 10','B · 2024 · 20','A · 2025 · -5','B · 2025 · 12']);
   await card.evaluate(el=>[...el.querySelectorAll('button')].find(b=>b.textContent==='그래프 숨기기').click());
   assert.equal(await card.evaluate(el=>el.querySelector('tbody td')?.textContent),'A');
  }
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'scores.tsv'}})));
  const scores=await page.waitForFunction(()=>[...document.querySelectorAll('.document-card')].find(el=>el.querySelector('strong')?.textContent==='scores.tsv'&&el.textContent.includes('그래프 보기')));
  await scores.evaluate(el=>[...el.querySelectorAll('button')].find(b=>b.textContent==='그래프 보기').click());
  assert.equal(await scores.$('.chart-header-x-badge, fieldset input:checked, svg[role="img"]'),null);
  await (await scores.$('.chart-settings-toggle')).click();
  await chooseSelect(page,await scores.$('select'),'1');
  assert.equal(await scores.$('svg[role="img"]'),null);
  await scores.$eval('fieldset input',el=>el.click());
  assert.equal(await scores.evaluate(el=>el.querySelector('select').selectedOptions[0].textContent),'City');
  assert.deepEqual(await scores.evaluate(el=>[...el.querySelectorAll('svg[role="img"] rect title')].map(t=>t.textContent)),
   ['A · Score · 10','B · Score · 20']);
 }finally{await browser?.close();await f.close()}
});

test('thirteen chart series have distinct colors that match their legends',async()=>{
 const f=await fixture();let browser;
 const names=Array.from({length:13},(_,i)=>'S'+(i+1));
 const values=names.map((_,i)=>i+1);
 f.state.texts['palette.csv']=[['x',...names],['A',...values],['B',...values]].map(row=>row.join(',')).join('\n');
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'palette.csv'}})));
  const toggle=await page.waitForFunction(()=>[...document.querySelectorAll('.document-card button')].find(b=>b.textContent==='그래프 보기'));
  await toggle.evaluate(b=>b.click());
  await page.click('.chart-settings-toggle');
  await chooseSelect(page,'.document-card select','0');
  for(const box of await page.$$('.document-card fieldset input:not(:checked)')) await box.click();
  const readColors=()=>page.$eval('.document-card svg[role="img"]',svg=>{
   const series=[...svg.querySelectorAll('g')].map(group=>{
    const mark=group.querySelector('rect,circle'),line=group.querySelector('path');
    return [mark.querySelector('title').textContent.split(' · ')[1],getComputedStyle(mark).fill,
      line ? getComputedStyle(line).stroke : getComputedStyle(mark).fill];
   });
   const legend=[...svg.closest('.table-chart-controls').querySelectorAll('.chart-legend > span > span')].map(dot=>[dot.parentElement.textContent.slice(1).trim(),getComputedStyle(dot).color]);
   return {series,legend};
  });
  const checkColors=async(expected)=>{
   const {series,legend}=await readColors();
   assert.deepEqual(series.map(([name,fill])=>[name,fill]),legend);
   for(const [,fill,stroke] of series) assert.equal(fill,stroke);
   assert.deepEqual(Object.fromEntries(legend),expected);
  };
  const initial=Object.fromEntries((await readColors()).legend);
  assert.equal(new Set(Object.values(initial)).size,13);
  const {S1,...remaining}=initial;
  const [first]=await page.$$('.document-card fieldset input');
  for(const type of ['bar','line']){
   const selects=await page.$$('.document-card select');
   await chooseSelect(page,selects.at(-1),type);
   await checkColors(initial);
   await first.click();
   await checkColors(remaining);
   await first.click();
   await checkColors(initial);
  }
 }finally{await browser?.close();await f.close()}
});

test('grouped values and numeric line coordinates match the source table', {timeout:45_000}, async()=>{
 const f=await fixture();let browser;
 f.state.texts['measurements.csv']='seconds,sales,city\n100,"1,200",C\n0,900,A\n1,950,B\n10,"1,20",D';
 try {
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'measurements.csv'}})));
  const panel='section[aria-label="표 미리보기"]';
  await page.waitForSelector(panel+' tbody td');
  await selectChartAxes(await page.$(panel));
  const bars=await page.$$eval(panel+' svg rect',nodes=>nodes.map(node=>({title:node.textContent,x:node.x.baseVal.value})));
  assert.deepEqual(bars.map(bar=>bar.title),['100 · sales · 1,200','0 · sales · 900','1 · sales · 950']);
  assert.ok(Math.abs((bars[2].x-bars[1].x)-(bars[1].x-bars[0].x))<0.01);
  assert.match(await page.$eval(panel,el=>el.innerText),/범위 0 ~ 1200/);
  await page.click(panel+' .chart-settings-toggle');
  await chooseSelect(page,panel+' select:has(option[value="line"])','line');
  const positions=()=>page.$$eval(panel+' svg circle',nodes=>nodes.map(node=>node.cx.baseVal.value));
  const [start,one,end]=await positions();
  assert.ok(end>one && one>start);
  assert.ok(Math.abs((one-start)/(end-start)-0.01)<0.00001);
  const ticks=await page.$$eval(panel+' svg text',nodes=>nodes.map(node=>[node.textContent,node.x.baseVal.getItem(0).value]));
  assert.ok(ticks.some(([label,pos])=>label==='0'&&pos===start));
  assert.ok(ticks.some(([label,pos])=>label==='100'&&pos===end));
  await chooseSelect(page,panel+' select','2');
  const [first,second,third]=await positions();
  assert.ok(second>first && third>second);
  assert.ok(Math.abs((second-first)-(third-second))<0.01);
  await page.click(panel+' button');
  assert.deepEqual(await page.$$eval(panel+' tbody tr',rows=>rows.map(row=>row.cells[1].textContent)),['1,200','900','950','1,20']);
 }finally{await browser?.close();await f.close()}
});

test('missing X cells keep numeric line spacing, and missing Y cells break the line', {timeout:45_000}, async()=>{
 const f=await fixture();let browser;
 f.state.texts['missing.csv']='time,reading,label\n-100,-5,-100\n-99,2,sample\n ,999,\n0,,0\n100,8,100';
 try {
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'missing.csv'}})));
  const panel='section[aria-label="표 미리보기"]';
  await page.waitForSelector(panel+' tbody td');await selectChartAxes(await page.$(panel));
  await page.click(panel+' .chart-settings-toggle');
  await chooseSelect(page,panel+' select:has(option[value="line"])','line');
  const points=await page.$$eval(panel+' svg circle',nodes=>nodes.map(node=>[node.textContent,node.cx.baseVal.value]));
  assert.deepEqual(points.map(([title])=>title),['-100 · reading · -5','-99 · reading · 2','100 · reading · 8']);
  const [min,next,max]=points.map(([,position])=>position);
  assert.ok(Math.abs((next-min)/(max-min)-1/200)<0.00001);
  assert.equal(await page.$eval(panel+' svg g path',node=>node.getAttribute('d').match(/M/g).length),2);
  const caption=await page.$eval(panel,el=>el.innerText);
  assert.match(caption,/X축 값이 비어 있는 1개 행/);
  assert.match(caption,/범위 -5 ~ 8/);
  await chooseSelect(page,panel+' select','2');
  const categorical=await page.$$eval(panel+' svg text',nodes=>nodes.map(node=>[node.textContent,node.x.baseVal.getItem(0).value]));
  assert.deepEqual(categorical.map(([label])=>label),['-100','sample','','0','100']);
  const positions=categorical.map(([,position])=>position);
  assert.ok(positions.every((pos,i)=>i===0||Math.abs(pos-positions[i-1]-(positions[1]-positions[0]))<0.01));
  assert.doesNotMatch(await page.$eval(panel,el=>el.innerText),/개 행을 제외/);
 }finally{await browser?.close();await f.close()}
});


test('selection actions share templates across message, Markdown, PDF and isolated HTML without changing drafts',{timeout:60000},async()=>{
 const f=await fixture();let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,timeout:45000});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'.post.assistant .body');
  const select=async(context,selector)=>context.$eval(selector,el=>{const range=document.createRange();range.selectNodeContents(el);const s=getSelection();s.removeAllRanges();s.addRange(range);el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0}));});
  await select(page,'.post.assistant .body');await page.waitForSelector('.selection-actions');
  await page.click('.selection-actions .template-add');await page.waitForSelector('[aria-label="템플릿 이름"]');
  await page.type('[aria-label="템플릿 이름"]','선택 내용 검토');await page.type('[aria-label="템플릿 내용"]','선택한 내용을 검토해주세요.');
  await page.$$eval('[role="dialog"] button',bs=>bs.find(b=>b.textContent==='템플릿 저장').click());
  await page.waitForSelector('[role="dialog"]',{hidden:true});
  assert.equal(await page.$eval('.selection-actions .template-trigger',e=>e.textContent),'템플릿으로 전송');assert.equal(f.state.sends.length,0,'saving a template sends nothing');
  if(process.env.SELECTION_SCREENSHOTS){await page.click('.selection-actions .template-trigger');await page.screenshot({path:'tmp/selection-review/menu-desktop.png'});await page.keyboard.press('Escape');}
  const sourceToggle='.selection-actions .quote-source input';
  assert.equal(await page.$eval(sourceToggle,e=>e.closest('details:not([open])')===null),true);
  assert.equal(await page.$eval('.selection-actions details',e=>e.open),false);
  const aligned=()=>page.$eval('.selection-actions',bar=>{
    const preview=bar.querySelector('summary').getBoundingClientRect(),source=bar.querySelector('.quote-source').getBoundingClientRect();
    return source.left>=preview.right && Math.abs(source.top-preview.top)<2 && source.right<=bar.getBoundingClientRect().right;
  });
  assert.ok(await aligned());
  await page.click('.selection-actions summary');
  assert.ok(await aligned());
  const first=await page.$eval('.selection-actions pre',e=>e.textContent);assert.match(first,/출처:/);
  await page.click('.selection-actions .quote-source input');assert.doesNotMatch(await page.$eval('.selection-actions pre',e=>e.textContent),/출처:/);
  assert.equal(await page.$eval('.selection-actions details',e=>e.open),true);
  assert.ok(await aligned());
  await page.click('.selection-actions summary');
  assert.equal(await page.$eval('.selection-actions details',e=>e.open),false);
  assert.equal(await page.$eval(sourceToggle,e=>e.checked),false);
  await page.click('.selection-actions .quote-code');await page.waitForSelector('.selection-actions',{hidden:true});
  // Document opens pin the same originating task. Text is frozen before clicking the picker.
  const open=async href=>{await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href}})),href);};
  f.state.texts['selection.md']='# 제목\n\n선택 문서 원문 **강조**입니다. #auto';
  await open('selection.md');await page.waitForSelector('.document-card .body.md');await select(page,'.document-card .body.md');await page.waitForSelector('.selection-actions');
  assert.equal(await page.$eval(sourceToggle,e=>e.checked),false);
  assert.doesNotMatch(await page.$eval('.selection-actions pre',e=>e.textContent),/selection.md/);
  await page.click(sourceToggle);
  await page.click('.selection-actions summary');assert.match(await page.$eval('.selection-actions pre',e=>e.textContent),/selection.md/);
  const draft=await page.$eval('.reply-box textarea',e=>e.value);
  await page.click('.selection-actions .send-code');await page.waitForFunction(()=>document.querySelector('.selection-actions [role="status"]')?.textContent.includes('전송했습니다'));
  assert.equal(f.state.sends.length,1);assert.equal(f.state.sends[0].path,'/api/tasks/t0/messages');assert.match(f.state.sends[0].text,/```text\n선택|```text\n제목/);assert.equal(await page.$eval('.reply-box textarea',e=>e.value),draft);
  await page.keyboard.press('Escape');await open('report.pdf');await page.waitForSelector('.textLayer span');await select(page,'.textLayer');await page.waitForSelector('.selection-actions');
  await page.click('.selection-actions summary');assert.match(await page.$eval('.selection-actions pre',e=>e.textContent),/report.pdf · 1쪽/);
  await page.keyboard.press('Escape');await open('report.html');await page.waitForSelector('.document-card iframe');const frame=await frameOf(page);await frame.waitForSelector('#card');
  assert.equal(await frame.evaluate(()=>window.inlineRan),undefined,'untrusted inline scripts remain blocked');
  await frame.waitForFunction(()=>document.readyState==='complete');await select(frame,'#card');await page.waitForSelector('.selection-actions');await page.click('.selection-actions summary');assert.match(await page.$eval('.selection-actions pre',e=>e.textContent),/report.html/);
  await page.setViewport({width:390,height:844});await page.waitForSelector('.selection-actions',{hidden:true});
  await select(frame,'#card');await page.waitForSelector('.selection-actions');assert.ok(await page.$eval('.selection-actions',e=>{const r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth}));
  await page.click('.selection-actions .template-trigger');await page.waitForSelector('.template-options');await page.keyboard.press('Escape');await page.waitForSelector('.template-options',{hidden:true});assert.ok(await page.$('.selection-actions'));
  // A later thread change cannot retarget the already selected document.
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t1',href:'selection.md'}})));
  await page.click('.selection-actions .send-code');await page.waitForFunction(()=>document.querySelector('.selection-actions [role="status"]')?.textContent.includes('전송했습니다'));
  assert.equal(f.state.sends.at(-1).path,'/api/tasks/t0/messages');
  // Messages from the app window (rather than the mounted document frame) are ignored.
  await page.keyboard.press('Escape');await page.evaluate(()=>window.postMessage({type:'desk-document-selection',text:'forged',x:20,y:20},'*'));await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));assert.equal(await page.$('.selection-actions'),null);
  f.state.noteTask='t0';await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'[data-post]');await open('selection.md');await page.waitForSelector('.document-card .body.md');await select(page,'.document-card .body.md');await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));assert.equal(await page.$('.selection-actions'),null,'notes never expose selection actions');
  assert.deepEqual(errors,[]);
 }finally{await browser?.close();await f.close();}
});

test('quote source preference survives reload, syncs across windows and tolerates failed writes', {timeout:30000}, async()=>{
  const f=await fixture();let browser;
  try {
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
    const toggle='.selection-actions .quote-source input';
    const select=async (page,selector='.post.assistant .body')=>{
      const body=await page.waitForSelector(selector,{timeout:5000});
      await body.evaluate(el=>{
        const selection=getSelection();selection.selectAllChildren(el);
        el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0}));
      });
      await page.waitForSelector(toggle,{visible:true});
    };
    const page=await browser.newPage();
    await page.goto(f.origin);await select(page);
    await page.click(toggle);
    await page.reload();await select(page);
    assert.equal(await page.$eval(toggle,e=>e.checked),false);
    const other=await browser.newPage();
    await other.goto(f.origin);await select(other);
    assert.equal(await other.$eval(toggle,e=>e.checked),false);
    await other.click(toggle);
    await page.bringToFront();
    await page.waitForFunction(s=>document.querySelector(s)?.checked,{},toggle);
    await page.evaluate(()=>{
      const write=Storage.prototype.setItem;
      Storage.prototype.setItem=function(key,value){
        if(key==='agent-desk.quote-include-source')throw new DOMException('full','QuotaExceededError');
        return write.call(this,key,value);
      };
    });
    await page.click(toggle);
    await page.keyboard.press('Escape');await page.waitForSelector(toggle,{hidden:true});
    f.state.texts['other.md']='다른 작업의 문서';
    await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t1',href:'other.md'}})));
    await select(page,'.document-card .body.md');
    assert.equal(await page.$eval(toggle,e=>e.checked),false);
  } finally {await browser?.close();await f.close();}
});

test('template dropdown scrolling preserves selection and permits choosing the last template',{timeout:30000},async()=>{
 const f=await fixture();let browser;
 f.state.templates.items=Array.from({length:30},(_,i)=>({id:'template-'+i,name:'템플릿 '+i,text:'검토 '+i}));
 try {
 browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
 const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
 await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'.post.assistant .body');
 await page.$eval('.post.assistant .body',el=>{const range=document.createRange();range.selectNodeContents(el);const s=getSelection();s.removeAllRanges();s.addRange(range);el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0}));});
 await page.waitForSelector('.selection-actions');await page.click('.selection-actions .template-trigger');await page.waitForSelector('.template-options');
 const before=await page.$eval('.menu:has(.template-options)',e=>({height:e.clientHeight,scrollHeight:e.scrollHeight}));
 const box=await page.$eval('.menu:has(.template-options)',e=>{const r=e.getBoundingClientRect();return {x:r.left+100,y:r.top+120}});
 await page.mouse.move(box.x,box.y);await page.mouse.wheel({deltaY:500});await new Promise(r=>setTimeout(r,200));
 await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
 const after=await page.evaluate(()=>({selection:!!document.querySelector('.selection-actions'),templates:!!document.querySelector('.template-options')}));
 assert.ok(before.scrollHeight>before.height);
 assert.deepEqual(after,{selection:true,templates:true});
 await page.$eval('.template-options button:nth-child(30)',e=>e.scrollIntoView({block:'nearest'}));
 await page.click('.template-options button:nth-child(30)');
 await page.waitForFunction(()=>document.querySelector('.selection-actions [role="status"]')?.textContent.includes('전송했습니다'));
 assert.match(f.state.sends[0].text,/검토 29/);
 await page.evaluate(()=>document.dispatchEvent(new Event('scroll')));
 await page.waitForSelector('.selection-actions',{hidden:true});
 }finally{await browser?.close();await f.close();}
});

test('picking a template sends the selection at once, and only a pick does',{timeout:60000},async()=>{
 const f=await fixture();let browser;
 f.state.templates.items=[{id:'a',name:'검토',text:'검토해 주세요'},{id:'b',name:'요약',text:'요약해 주세요'}];
 f.state.texts['one.md']='첫째 문서';f.state.texts['two.md']='둘째 문서';
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector('.post.assistant .body');
  const {sends}=f.state,trigger='.selection-actions .template-trigger',option=n=>`.template-options button:nth-child(${n})`;
  const select=selector=>page.$eval(selector,el=>{getSelection().selectAllChildren(el);el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0}));});
  const shot=async name=>{if(process.env.TEMPLATE_SCREENSHOTS)await page.screenshot({path:`${process.env.TEMPLATE_SCREENSHOTS}/${name}.png`});};
  const said=(role,text)=>page.waitForFunction((role,text)=>document.querySelector(`.selection-actions [role="${role}"]`)?.textContent.includes(text),{},role,text);
  const list=async()=>{await page.waitForSelector(trigger+':not(:disabled)');await page.click(trigger);await page.waitForSelector(option(1));};
  const click=text=>page.$$eval('.selection-actions button',(nodes,text)=>nodes.find(e=>e.textContent===text).click(),text);
  await select('.post.assistant .body');await page.waitForSelector(trigger+':not(:disabled)');
  // Nothing here is a pick.
  await list();await shot('text-open');await page.keyboard.press('ArrowDown');await page.keyboard.press('ArrowUp');await page.keyboard.press('Escape');await page.waitForSelector(option(1),{hidden:true});
  await page.focus(trigger);await page.$eval(trigger,e=>e.dispatchEvent(new KeyboardEvent('keydown',{key:'검',bubbles:true,cancelable:true})));await list();await page.click('.template-manage');await page.waitForSelector('[aria-label="템플릿 내용"]');
  await page.type('[aria-label="템플릿 내용"]','자세히 ');await page.$$eval('[role="dialog"] button',bs=>bs.find(b=>b.textContent==='템플릿 저장').click());
  await page.waitForFunction(()=>document.querySelector('[role="dialog"]').textContent.includes('템플릿을 저장했습니다.'));await page.click('[role="dialog"] button[aria-label="닫기"]');await page.waitForSelector('[role="dialog"]',{hidden:true});
  await select('.post.assistant .body');await page.waitForSelector(trigger+':not(:disabled)');
  await page.click('.selection-actions .quote-source input');await page.click('.selection-actions .quote-source input');
  assert.equal(sends.length,0);
  const plain=await page.$eval('.selection-actions pre',e=>e.textContent);assert.match(plain,/출처:/);
  // A double click sends once, though the buttons under the list are back before its second click.
  await list();const at=await page.$eval(option(1),e=>{const r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2];});
  await page.mouse.click(...at,{count:2});await said('status','전송했습니다');await shot('text-sent');
  assert.deepEqual(sends.map(s=>s.text),['자세히 검토해 주세요\n\n'+plain]);
  await list();await page.click(option(1));await said('status','이미 보낸 내용입니다');assert.equal(sends.length,1);
  await click('같은 내용으로 새 요청');await said('status','새 요청을 준비했습니다');assert.equal(sends.length,1);
  f.state.reply=()=>({body:{queued_id:'q1'}});await list();await page.click(option(1));await said('status','메시지 대기열에 넣었습니다');await shot('text-queued');
  assert.equal(sends.length,2);assert.equal(sends[1].text,sends[0].text);assert.notEqual(sends[1].operation,sends[0].operation);
  // Refused: the same template can be picked again. Accepted by a remote desk: its result can be asked for.
  f.state.reply=()=>({status:409,body:{error:'보내지 못했습니다'}});await list();await page.click(option(2));await said('alert','보내지 못했습니다');
  f.state.reply=()=>({status:202,body:{shared_pending:true}});await list();await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');await said('status','전달 대기열');
  assert.equal(sends.length,4);assert.equal(sends[3].text,'요약해 주세요\n\n'+plain);
  f.state.reply=undefined;await click('전송 결과 확인');await said('status','전송했습니다');assert.equal(sends[4].operation,sends[3].operation);assert.equal(sends[4].text,sends[3].text);
  // Another selection while it is on its way: that text went, and its result is not said of the new one.
  await page.keyboard.press('Escape');await page.waitForSelector('.selection-actions',{hidden:true});
  const open=href=>page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href}})),href);
  await open('one.md');await page.waitForFunction(()=>document.querySelector('.document-card .body.md')?.textContent.includes('첫째'));await select('.document-card .body.md');
  let release;f.state.reply=()=>new Promise(r=>{release=()=>r(undefined);});
  await list();await page.click(option(1));await page.waitForFunction(()=>document.querySelector('.selection-actions .send-code').disabled);
  await open('two.md');await page.waitForFunction(()=>document.querySelector('.thread-references').textContent.includes('둘째'));
  await page.$$eval('.document-card .body.md',nodes=>{const el=nodes.find(e=>e.textContent.includes('둘째'));getSelection().selectAllChildren(el);el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0}));});
  await page.waitForFunction(()=>document.querySelector('.selection-actions pre')?.textContent.includes('둘째'));
  f.state.reply=undefined;release();await page.waitForSelector('.selection-actions .send-code:not(:disabled)');
  assert.equal(await page.$('.selection-actions [role="status"]'),null);assert.match(sends.at(-1).text,/첫째/);assert.equal(sends.length,6);
  // Refused once the menu is closed: said where the user can see it, and not in the menu of the next selection.
  let answer;f.state.reply=()=>new Promise(r=>{answer=()=>r({status:409,body:{error:'받지 않았습니다'}});});
  await list();await page.click(option(2));await page.waitForFunction(()=>document.querySelector('.selection-actions .send-code').disabled);
  while(!answer)await new Promise(r=>setTimeout(r,20));
  await page.keyboard.press('Escape');await page.waitForSelector('.selection-actions',{hidden:true});answer();
  await page.waitForFunction(()=>document.querySelector('.toast')?.textContent.includes('앞서 선택한 내용을 보내지 못했습니다. 받지 않았습니다'));
  f.state.reply=undefined;assert.equal(sends.length,7);
  // Quoted after a draft that left HTML open, the draft stays and the quote is still one.
  await page.waitForSelector('.thread textarea',{visible:true});
  await page.$eval('.thread textarea',e=>{e.focus();e.select();});await page.keyboard.press('Backspace');await page.keyboard.type('<!-- memo');
  await select('.document-card .body.md');await page.waitForSelector(trigger+':not(:disabled)');await click('입력창에 인용');
  await page.waitForFunction(()=>document.querySelector('.thread textarea').value.startsWith('<!-- memo\n-->\n\n```text\n'));
  await page.waitForFunction(()=>document.querySelector('.toast')?.textContent.includes('닫는 줄을 인용 앞에 넣었습니다'));
  assert.deepEqual(errors,[]);
 }finally{await browser?.close();await f.close();}
});

test('Escape cancels pending selection', {timeout:45000}, async()=>{
 const f=await fixture();let browser;
 try{
 browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
 const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
 await page.setRequestInterception(true);let delayed;let requestedResolve;const requested=new Promise(r=>requestedResolve=r);
 page.on('request',request=>{if(request.url().endsWith('/api/message-sources')){delayed=request;requestedResolve();}else void request.continue();});
 await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'.post.assistant .body');
 await page.$eval('.post.assistant .body',el=>{const r=document.createRange();r.selectNodeContents(el);getSelection().removeAllRanges();getSelection().addRange(r);el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0}));});
 await requested;
 await page.keyboard.press('Escape');
 await delayed.respond({status:200,contentType:'application/json',body:JSON.stringify([{sourceId:'',workspaceId:'fixture'}])});
 await page.waitForNetworkIdle({idleTime:100});
 await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
 assert.equal(!!await page.$('.selection-actions'),false,'Escape로 취소한 선택 메뉴가 뒤늦게 열리면 안 됩니다');
 }finally{await browser?.close();await f.close()}
});

test('Escape from HTML selection closes menu', {timeout:45000}, async()=>{
 const f=await fixture();let browser;
 try{
 browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
 const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
 await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'[data-post]');
 await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'report.html'}})));
 await page.waitForSelector('.document-card iframe');const frame=await frameOf(page);await frame.waitForSelector('#card');
 await frame.waitForFunction(()=>document.readyState==='complete');await frame.click('#card');
 await frame.$eval('#card',el=>{const r=document.createRange();r.selectNodeContents(el);getSelection().removeAllRanges();getSelection().addRange(r);el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0}));});
 await page.waitForSelector('.selection-actions');
 assert.equal(await page.evaluate(()=>document.activeElement.tagName),'IFRAME');
 await page.keyboard.press('Escape');await page.waitForSelector('.selection-actions',{hidden:true});
 assert.equal(!!await page.$('.selection-actions'),false,'HTML에서 Esc를 눌러도 선택 메뉴가 닫혀야 합니다');
 }finally{await browser?.close();await f.close()}
});

test('모바일에서 문서를 닫은 뒤 고정창 버튼으로 다시 읽는다',async()=>{
 const f=await fixture('[보고서 열기](/work/report.md)');
 f.state.texts['/work/report.md']='## 모바일 문서 본문';let browser;
 try{
 browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
 const p=await browser.newPage();p.setDefaultTimeout(5000);await p.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
 await p.goto(f.origin);const link='[data-col="phone"] '+READY+'a.local-link';await p.waitForSelector(link);await p.tap(link);
 await p.waitForFunction(()=>[...document.querySelectorAll('.document-card h2')].some(e=>e.textContent==='모바일 문서 본문'));
 assert.equal(await p.$('[aria-label="고정창 전체 화면으로 확대"]'),null);
 await p.tap('[aria-label="고정한 글 창 닫기"]');
 await p.waitForSelector('.thread-references',{hidden:true});
 await p.tap('[aria-label="고정한 글 창"]');
 await p.waitForFunction(()=>[...document.querySelectorAll('.document-card h2')].some(e=>e.textContent==='모바일 문서 본문'));
 await p.waitForSelector('.thread-references:not([inert])',{visible:true});
 await p.tap('[aria-label="고정한 글 창 닫기"]');
 const pin='.thread [data-post] [aria-label="이 글 고정"]';
 await p.waitForSelector(pin);await p.tap(pin);
 const original='.reference-card [aria-label$="원문 보기"]';
 await p.waitForSelector(original,{visible:true});
 const originalId=await p.$eval('.reference-card',e=>e.dataset.reference);
 await p.tap('[aria-label="다음 고정 항목"]');
 await p.waitForSelector('.document-card:focus');
 await p.tap('[aria-label="이전 고정 항목"]');
 await p.waitForSelector('.reference-card[data-reference]:focus');
 await p.tap(original);
 await p.waitForSelector('.thread-references',{hidden:true});
 await p.waitForFunction(id=>document.querySelector('.thread [data-post].selected')?.dataset.post===id,{},originalId);
 }finally{await browser?.close();await f.close()}
});

test('selection menu stays away from the pointer during repeated word selection',{timeout:30000},async()=>{
 const f=await fixture('인용할문장 선택을 반복해도 전송하지 않습니다.');let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);
  await page.setRequestInterception(true);
  page.on('request',request=>{if(!request.url().endsWith('/selection-background'))void request.continue();});
  for(const width of [1440,390]){
   await page.setViewport({width,height:700});await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'.post.assistant .body');
   if(await page.$('.compose'))await page.click('.compose button[aria-label="닫기"]');
   await page.click('.post.assistant .body');await page.waitForSelector('.column.thread .post.assistant .body');
   const background=page.waitForRequest(request=>request.url().endsWith('/selection-background'));
   await page.evaluate(()=>{void fetch('/selection-background').catch(()=>{});});await background;
   // Selection depends on rendered geometry, not completion of unrelated background requests.
   await page.evaluate(async()=>{
    await document.fonts.ready;
    await new Promise((resolve,reject)=>{
     let previous='',since=performance.now(),frame;
     const timeout=setTimeout(()=>{cancelAnimationFrame(frame);reject(Error('Selection layout did not settle'));},5000);
     const check=()=>{
      const rects=[...document.querySelectorAll('.column.thread .post.assistant .body')].map(el=>{
       const r=el.getBoundingClientRect();return [r.x,r.y,r.width,r.height];
      });
      const current=JSON.stringify(rects),now=performance.now();
      if(current!==previous){previous=current;since=now;}
      if(rects.length&&now-since>=100){clearTimeout(timeout);resolve();return;}
      frame=requestAnimationFrame(check);
     };frame=requestAnimationFrame(check);
    });
   });
   const point=await page.$$eval('.column.thread .post.assistant .body',elements=>{
    const el=elements.find(el=>{const r=el.getBoundingClientRect();return r.top>350&&r.top<600&&r.left>=0&&r.right<=innerWidth;});
    if(!el)throw Error('No visible lower message '+JSON.stringify(elements.map(el=>{const r=el.getBoundingClientRect();return [r.left,r.top,r.width,r.height];})));
    const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);const node=walker.nextNode();
    const range=document.createRange();range.setStart(node,0);range.setEnd(node,Math.min(5,node.textContent.length));const r=range.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};
   });
   await page.mouse.click(point.x,point.y,{count:2});await page.waitForSelector('.selection-actions',{visible:true});
   const assertOutside=async()=>assert.equal(await page.$eval('.selection-actions',(el,p)=>{const r=el.getBoundingClientRect();return p.x>=r.left&&p.x<=r.right&&p.y>=r.top&&p.y<=r.bottom;},point),false,'the opened menu must not cover the selection click');
   await assertOutside();
   await page.mouse.click(point.x,point.y,{count:2});await page.waitForSelector('.selection-actions',{visible:true});await assertOutside();
   assert.equal(f.state.sends.length,0);
   await page.click('.selection-actions .send-code');await page.waitForFunction(()=>document.querySelector('.selection-actions [role="status"]')?.textContent.includes('전송했습니다'));
   assert.equal(f.state.sends.length,1);f.state.sends.length=0;
  }
 }finally{await browser?.close();await f.close();}
});

test('delayed selection uses the current pointer and keeps expanded actions clear of it',{timeout:15000},async()=>{
 const f=await fixture();let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:700});
  await page.setRequestInterception(true);let delayed,requestedResolve;const requested=new Promise(r=>requestedResolve=r);
  page.on('request',request=>{if(request.url().endsWith('/api/message-sources')){delayed=request;requestedResolve();}else void request.continue();});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'.post.assistant .body');
  await page.$eval('.post.assistant .body',el=>{const range=document.createRange();range.selectNodeContents(el);getSelection().removeAllRanges();getSelection().addRange(range);el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0,clientX:500,clientY:400}));});
  await requested;const point={x:800,y:675};await page.mouse.move(point.x,point.y);
  await delayed.respond({status:200,contentType:'application/json',body:JSON.stringify([{sourceId:'',workspaceId:'fixture'}])});
  await page.waitForSelector('.selection-actions',{visible:true});
  const clear=async()=>assert.ok(await page.$eval('.selection-actions',(el,p)=>{const r=el.getBoundingClientRect();return r.bottom<=p.y-10&&r.top>=8&&r.right<=innerWidth-8;},point));
  await clear();
  await page.$eval('.selection-actions details',el=>{el.open=true;});
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));await clear();assert.equal(f.state.sends.length,0);
 }finally{await browser?.close();await f.close();}
});


test('table headers toggle chart columns in Markdown, CSV and TSV without hiding the table', {timeout:45_000}, async()=>{
 const f=await fixture();let browser;
 f.state.texts['headers.csv']='City,Sales,Profit\nA,10,-5\nB,20,12';
 f.state.texts['headers.tsv']='City\tSales\tProfit\nA\t10\t-5\nB\t20\t12';
 f.state.texts['headers.md']='| City | **Sales** | [Profit](https://example.com/help) |\n| --- | --- | --- |\n| A | 10 | -5 |\n| B | 20 | 12 |';
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  for(const href of ['headers.csv','headers.tsv','headers.md']){
   await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href}})),href);
   const card=await page.waitForFunction(href=>[...document.querySelectorAll('.document-card')].find(el=>el.querySelector('strong')?.textContent===href&&el.querySelectorAll('thead th').length===3),{},href);
   const header=await card.$('thead th:nth-child(3)');
   assert.equal(await header.$$eval('button[aria-pressed]',els=>els.length),1,'a numeric header exposes its series toggle');
   assert.equal(await card.$eval('thead th:first-child button',el=>el.disabled),true,'the X column is not a Y toggle');
   await selectChartAxes(card);
   await header.evaluate(el=>el.click());
   await page.waitForFunction(el=>el.querySelectorAll('svg[role="img"] rect').length===4,{},card);
   assert.equal(await card.$$eval('tbody tr',els=>els.length),2,'the source table remains available beside the graph');
   assert.equal(await header.$eval('button[aria-pressed]',el=>el.getAttribute('aria-pressed')),'true');
   const button=await header.$('button[aria-pressed]');await button.focus();await page.keyboard.press('Enter');
   assert.equal(await card.$$eval('svg[role="img"] rect',els=>els.length),2);
   assert.equal(await header.$eval('button[aria-pressed]',el=>el.getAttribute('aria-pressed')),'false');
   await page.keyboard.press('Space');
   assert.equal(await card.$$eval('svg[role="img"] rect',els=>els.length),4);
   await (await card.$('.chart-settings-toggle')).click();
   await card.evaluate(el=>[...el.querySelectorAll('fieldset input')].at(-1).click());
   assert.equal(await header.$eval('button[aria-pressed]',el=>el.getAttribute('aria-pressed')),'false','checkbox changes also update the header');
   await header.evaluate(el=>el.click());
   if(href.endsWith('.md')){
    assert.equal(await card.$eval('thead th:nth-child(2) strong',el=>el.textContent),'Sales');
    assert.equal(await header.$eval('a',el=>el.getAttribute('href')),'https://example.com/help');
    await header.$eval('a',el=>{el.addEventListener('click',event=>event.preventDefault(),{once:true});el.click();});
    assert.equal(await header.$eval('button[aria-pressed]',el=>el.getAttribute('aria-pressed')),'true','following a header link must not toggle a series');
   }
   const hide=await card.$('button[aria-pressed]');await hide.focus();await page.keyboard.press('Enter');
   assert.equal(await card.$$eval('svg[role="img"]',els=>els.length),0);
   assert.equal(await header.$eval('button[aria-pressed]',el=>el.getAttribute('aria-pressed')),'true');
   await header.evaluate(el=>el.click());
   assert.equal(await card.$$eval('svg[role="img"] rect',els=>els.length),2);
   const first=await card.$('thead th:nth-child(2) button');
   await first.focus();await page.keyboard.press('Space');
   assert.equal(await card.$$eval('svg[role="img"]',els=>els.length),0,'last selected column can be removed using Space');
   assert.equal(await card.$$eval('fieldset input:checked',els=>els.length),0);
   for(const label of ['그래프 숨기기','그래프 보기']) await card.evaluate((el,label)=>[...el.querySelectorAll('button')].find(b=>b.textContent===label).click(),label);
   assert.equal(await card.$$eval('svg[role="img"]',els=>els.length),0,'empty selection survives hiding and showing');
   assert.equal(await card.$$eval('fieldset input:checked',els=>els.length),0);
   await first.focus();await page.keyboard.press('Enter');
   assert.equal(await card.$$eval('svg[role="img"] rect',els=>els.length),2,'Enter restores a selected column from empty');
  }
 }finally{await browser?.close();await f.close()}
});


test('header series identity survives duplicate names, axis changes and large source tables', {timeout:30_000}, async()=>{
 const f=await fixture();let browser;
 f.state.texts['duplicate.csv']='Year,Value,Value,Note\n'+Array.from({length:100},(_,i)=>`${2000+i},${i+1},${i+2},note`).join('\n');
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'duplicate.csv'}})));
  const card=await page.waitForFunction(()=>[...document.querySelectorAll('.document-card')].find(el=>el.querySelector('strong')?.textContent==='duplicate.csv'&&el.querySelectorAll('thead th').length===4));
  await selectChartAxes(card);
  await card.$eval('thead th:nth-child(3)',el=>el.click());
  const selected=()=>card.$$eval('thead th button[aria-pressed]',els=>els.map(el=>el.getAttribute('aria-pressed')));
  assert.deepEqual(await selected(),['false','true','true','false']);
  assert.equal(await card.$$eval('svg[role="img"] rect',els=>els.length),200);
  await card.$eval('thead th:nth-child(2)',el=>el.click());
  assert.deepEqual(await selected(),['false','false','true','false']);
  assert.equal(await card.$$eval('svg[role="img"] rect',els=>els.length),100);
  assert.equal(await card.$eval('thead th:last-child button',el=>el.disabled),true);
  await (await card.$('.chart-settings-toggle')).click();
  const x=await card.$('select');await chooseSelect(page,x,'2');
  assert.equal(await card.$eval('thead th:nth-child(3) button',el=>el.disabled),false,'a numeric X column can move to Y');
  assert.equal(await card.$$eval('svg[role="img"]',els=>els.length),0);
  assert.ok((await card.evaluate(el=>el.textContent)).includes('Y축에 표시할 숫자 열을 선택하세요.'));
  await card.$eval('thead th:first-child',el=>el.click());
  assert.deepEqual(await selected(),['true','false','false','false']);
  assert.equal(await card.$$eval('svg[role="img"] rect',els=>els.length),100);
  const gap=await card.evaluate(el=>el.querySelector('svg[role="img"]').getBoundingClientRect().top-el.querySelector('thead').getBoundingClientRect().top);
  assert.ok(gap<600,'large tables keep the chart near its column headers: '+gap);
 }finally{await browser?.close();await f.close()}
});


test('composite X axes follow header right clicks, ordering and axis moves across file formats', {timeout:45_000},async()=>{
 const f=await fixture();let browser;
 const rows=[['2026','1분기','10','4'],['2026','2분기','20','8'],['2027','','30','12'],['2026','1분기','15','6']];
 f.state.texts['composite.csv']=[['연도','분기','매출','이익'],...rows].map(r=>r.join(',')).join('\n');
 f.state.texts['composite.tsv']=[['연도','분기','매출','이익'],...rows].map(r=>r.join('\t')).join('\n');
 f.state.texts['composite.md']='| 연도 | [분기](https://example.com/quarter) | 매출 | 이익 |\n| --- | --- | --- | --- |\n'+rows.map(r=>'| '+r.join(' | ')+' |').join('\n');
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();await page.setViewport({width:1440,height:1000});await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  for(const href of ['composite.csv','composite.tsv','composite.md']){
   await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href}})),href);
   const card=await page.waitForFunction(href=>[...document.querySelectorAll('.document-card')].find(el=>el.querySelector('strong')?.textContent===href&&el.querySelectorAll('thead th').length===4),{},href);
   const right=async n=>{const head=await card.$(`thead th:nth-child(${n})`);const b=await head.boundingBox();await page.mouse.click(b.x+3,b.y+3,{button:'right'});};
   const labels=()=>card.$$eval('svg[role="img"] text',els=>els.map(e=>e.textContent));
   await selectChartAxes(card,1,3);
   await right(2);
   await page.waitForFunction(el=>el.querySelectorAll('svg[role="img"] rect').length===4,{},card);
   assert.deepEqual(await labels(),['2026 · 1분기','2026 · 2분기','2027 · (빈 값)','2026 · 1분기'],href);
   assert.ok(await card.$eval('thead th:nth-child(2)',el=>el.textContent.includes('X2')));
   const settings=await card.$('.chart-settings-toggle');
   await settings.focus();await page.keyboard.press('Enter');
   const move=await card.$('button[aria-label*="2열"][aria-label*="앞으로"]');assert.ok(move,'X ordering has a keyboard-accessible control');
   await move.focus();await page.keyboard.press('Enter');
   assert.deepEqual(await labels(),['1분기 · 2026','2분기 · 2026','(빈 값) · 2027','1분기 · 2026']);
   if(href.endsWith('.md')){
    assert.equal(await card.$eval('thead a',el=>el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}))),true,'link context menu remains native');
    assert.deepEqual(await labels(),['1분기 · 2026','2분기 · 2026','(빈 값) · 2027','1분기 · 2026']);
   }
   await right(3);
   assert.equal(await card.$$eval('svg[role="img"]',els=>els.length),0,'moving a Y column to X removes its Y series');
   await card.$eval('thead th:nth-child(3)',el=>el.click());
   assert.equal(await card.$$eval('svg[role="img"] rect',els=>els.length),4,'left click moves the numeric column back to Y');
   for(let i=0;i<2;i++){
    const remove=await card.$('button[aria-label*="X축"][aria-label*="제외"]');assert.ok(remove);await remove.click();
   }
   assert.equal(await card.$$eval('svg[role="img"]',els=>els.length),0);
   assert.ok((await card.evaluate(el=>el.textContent)).includes('X축'));
   const selectors=await card.$$('select');await chooseSelect(page,selectors[0],'0');await chooseSelect(page,selectors[1],'1');
   assert.deepEqual(await labels(),['2026 · 1분기','2026 · 2분기','2027 · (빈 값)','2026 · 1분기']);
   const types=await card.$$('select');await chooseSelect(page,types.at(-1),'line');
   const coordinates=await card.$$eval('svg[role="img"] circle',els=>els.map(e=>Number(e.getAttribute('cx'))));
   assert.equal(coordinates.length,4);assert.ok(coordinates.every((x,i)=>i===0||x>coordinates[i-1]),'composite lines preserve source row order instead of sorting or aggregating');
   const titles=await card.$$eval('svg[role="img"] circle title',els=>els.map(e=>e.textContent));
   assert.ok(titles[0].includes('2026')&&titles[0].includes('1분기')&&titles[0].includes('10'));
  }
 }finally{await browser?.close();await f.close()}
});


test('long composite labels keep bounded ticks and complete accessible values',async()=>{
 const f=await fixture();let browser;const long='긴이름😀'.repeat(400);
 f.state.texts['long-axis.csv']=`${'Column'.repeat(30)},분기,매출\n${long},1분기,10\n서울,2분기,20`;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();await page.setViewport({width:390,height:844});await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'long-axis.csv'}})));
  await page.waitForSelector('.document-card thead th');
  await selectChartAxes(await page.$('.document-card'),1,3);
  await page.$eval('.document-card thead th:nth-child(2)',el=>el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2})));
  await page.waitForSelector('.document-card svg[role="img"]');
  const axis=await page.$eval('.document-card svg[role="img"]',svg=>({height:svg.viewBox.baseVal.height,tspans:[...svg.querySelectorAll('text')].map(t=>t.querySelectorAll('tspan').length),label:svg.querySelector('text').getAttribute('aria-label'),title:svg.querySelector('rect title').textContent}));
  assert.ok(axis.height<=211);assert.ok(axis.tspans.every(n=>n<=3));assert.equal(axis.label,long+' · 1분기');assert.ok(axis.title.includes(long));
  await page.tap('.chart-settings-toggle');
  assert.ok(await page.$eval('.chart-axis-selects',el=>{const b=el.getBoundingClientRect();return [...el.querySelectorAll('.select-trigger')].every(t=>t.getBoundingClientRect().right<=b.right+1);}), 'long column names keep X selectors inside the mobile controls');
 }finally{await browser?.close();await f.close()}
});

test('Markdown native copy and selection-menu copy retain list numbering and link destinations',{timeout:30000},async()=>{
 const f=await fixture('3. 첫 항목\n4. [문서](https://example.com/docs)\n   - 하위 항목');let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'.post.assistant .body.md ol');
  const expected='3. 첫 항목\n4. [문서](<https://example.com/docs>)\n  - 하위 항목';
  assert.equal(await page.$eval('.post.assistant .body.md',el=>{
   const r=document.createRange();r.selectNodeContents(el);getSelection().removeAllRanges();getSelection().addRange(r);
   const data=new DataTransfer();el.dispatchEvent(new ClipboardEvent('copy',{bubbles:true,cancelable:true,clipboardData:data}));
   Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.copiedSelection=text;}}});
   el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0}));return data.getData('text/plain');
  }),expected);
  await page.waitForSelector('.selection-actions');
  await page.click('.selection-actions button[title="선택한 줄 복사"]');
  assert.equal(await page.evaluate(()=>window.copiedSelection),expected);
 }finally{await browser?.close();await f.close();}
});

test('Markdown table boundaries and code-only whitespace survive native and menu copy',{timeout:30000},async()=>{
 const code='  const x = 1;\n    const y = 2;';
 const f=await fixture('- ```js\n    const x = 1;\n      const y = 2;\n  ```\n\n| 이름 | 주소 |\n| --- | --- |\n| 하나 | [문서](https://example.com) |');let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector(READY+'.post.assistant .body.md li pre code');
  const select=selector=>page.$eval(selector,el=>{
   const range=document.createRange();range.selectNodeContents(el);getSelection().removeAllRanges();getSelection().addRange(range);
   const data=new DataTransfer(),event=new ClipboardEvent('copy',{bubbles:true,cancelable:true,clipboardData:data});el.dispatchEvent(event);
   Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.copiedSelection=text;}}});
   el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0}));
   return {handled:event.defaultPrevented,text:event.defaultPrevented?data.getData('text/plain'):getSelection().toString()};
  });
  const table=await select('.post.assistant .body.md table');
  assert.equal(table.handled,true);assert.match(table.text,/이름\t주소\n하나\t\[문서\]\(<https:\/\/example.com>\)/);
  await page.waitForSelector('.selection-actions');await page.click('.selection-actions button[title="선택한 줄 복사"]');
  assert.equal(await page.evaluate(()=>window.copiedSelection),table.text);
  const selected=await select('.post.assistant .body.md li pre code');
  assert.equal(selected.handled,false);assert.equal(selected.text,code);
  await page.waitForSelector('.selection-actions');await page.click('.selection-actions button[title="선택한 줄 복사"]');
  assert.equal(await page.evaluate(()=>window.copiedSelection),code);
  await page.click('.selection-actions [aria-label="선택 해제"]');
  const padded='\n  \n  first\n\n    last  \n\t\n';
  await page.$eval('.post.assistant .body.md li pre code',(node,text)=>node.textContent=text,padded);
  const native=await select('.post.assistant .body.md li pre code');
  assert.equal(native.handled,false);
  assert.ok(native.text===padded || native.text===padded.slice(0,-1),'브라우저가 선택한 양끝 공백 행이 남아 있어야 합니다');
  await page.waitForSelector('.selection-actions');
  assert.match(await page.$eval('.selection-actions pre',e=>e.textContent),/```text\n  first\n\n    last  \n```$/);
  await page.click('.selection-actions button[title="선택한 줄 복사"]');
  assert.equal(await page.evaluate(()=>window.copiedSelection),native.text);
  await page.$eval('.post.assistant .body.md li pre code',(node,text)=>node.textContent=text,code);
  const list=await select('.post.assistant .body.md li');
  assert.equal(list.text,'-   const x = 1;\n      const y = 2;');
  await page.waitForSelector('.selection-actions');await page.click('.selection-actions button[title="선택한 줄 복사"]');
  assert.equal(await page.evaluate(()=>window.copiedSelection),list.text);
 }finally{await browser?.close();await f.close();}
});

test('unit-valued Y columns can be selected before or after X by clicking the headers', {timeout:45000}, async()=>{
 const f=await fixture(); let browser;
 f.state.texts['units.csv']='Day,Memory,CPU,Mixed,Mass\nA,"1,024 KB",12.5%,2 ms,2 kg\nB,512kB,80 %,4 ms,3kg\nC,,,1 min,';
 f.state.texts['units.md']='| Day | Memory | CPU | Mixed | Mass |\n|---|---|---|---|---|\n| A | 1,024 KB | 12.5% | 2 ms | 2 kg |\n| B | 512kB | 80 % | 4 ms | 3kg |\n| C | | | 1 min | |';
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  for(const href of ['units.csv','units.md']){
   await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href}})),href);
   const card=await page.waitForFunction(h=>[...document.querySelectorAll('.document-card')].find(c=>c.querySelector('strong')?.textContent===h && c.querySelector('.chart-header')),{},href);
   const day=await card.$('th:first-child'), memory=await card.$('th:nth-child(2) button'), cpu=await card.$('th:nth-child(3) button');
   assert.equal(await card.$('.chart-header-x-selected, .chart-header-selected'),null);
   if(href.endsWith('.csv')){await memory.click();assert.equal(await card.$('.chart-header-x-badge, svg[role="img"]'),null);await day.click({button:'right'});}
   else {await day.click({button:'right'});await memory.click();}
   const graph=await card.$('svg[aria-label="Memory 그래프 · Y축 KB"]');
   assert.ok(graph,'one click per axis is sufficient in either order');
   assert.equal(await graph.$eval('text',e=>e.textContent),'Y축 (KB)');
   const heights=await graph.$$eval('rect',rs=>rs.map(r=>Number(r.getAttribute('height'))));
   assert.deepEqual(heights,[140,70]);
   await cpu.click();
   assert.equal(await card.$$eval('svg[role="img"]',gs=>gs.length),2,'different units have separate scales');
   assert.match(await card.evaluate(c=>c.textContent),/범위 0 ~ 80 %/);
   assert.equal(await card.$eval('th:nth-child(4) button',b=>b.disabled),true);
   await (await card.$('th:nth-child(5) button')).click();
   assert.ok(await card.$('svg[aria-label="Mass 그래프 · Y축 kg"]'));
   await cpu.click({button:'right'});
   assert.equal(await card.$eval('th:nth-child(3) .chart-header-x-badge',b=>b.textContent),'X2');
   assert.equal(await cpu.evaluate(b=>b.getAttribute('aria-pressed')),'false');
   assert.equal(await card.$$eval('.chart-settings-toggle',els=>els.length),1);
   assert.equal(await card.$('.table-chart-controls select'),null);
   await (await card.$('.chart-settings-toggle')).click();
   await chooseSelect(page,await card.$('.chart-settings select:has(option[value="line"])'),'line');
   await (await card.$('.chart-settings-toggle')).click();
   assert.equal(await card.$('.chart-settings'),null);
   assert.equal(await card.$$eval('svg[role="img"] circle',els=>els.length),4);
   await (await card.$('.chart-settings-toggle')).click();
   assert.equal(await card.$eval('select:has(option[value="line"])',el=>el.value),'line');
  }
 }finally{await browser?.close();await f.close()}
});

test('reading styles preview, follow chat, persist and sync without resetting document axes', {timeout:45_000}, async()=>{
 const content='## 제목\n\n본문 **강조 *중첩***\n\n- 첫 항목\n- 다음 항목\n\n999. 순서\n1000. 계속\n\n## 결과\n\n> 인용문';
 const f=await fixture(content);
 f.state.texts['read.md']=content+'\n\n| 항목 | 시간 |\n| --- | --- |\n| A | 10 |\n| B | 20 |';
 let browser;
 try {
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();
  await page.setViewport({width:1440,height:960});
  await page.goto(f.origin);
  const chat='.thread [data-post] .reading-chat',doc='.document-card .reading-document';
  await page.waitForSelector(READY+'[data-post] .body.md');
  assert.equal(await page.$('[data-post] .reading-chat'),null);
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'read.md'}})));
  await page.waitForSelector('.document-card .reading-classic th');
  await page.waitForSelector('.thread [data-post] .reading-classic');
  const card=await page.$('.document-card');
  await card.evaluate(el=>[...el.querySelectorAll('button')].find(b=>b.textContent==='그래프 보기').click());
  await (await card.$('.chart-settings-toggle')).click();
  await selectChartAxes(card);
  await page.$eval('.thread .post.assistant [aria-label="이 글 고정"]',el=>el.click());
  const pinned='.reference-body .reading-document';
  await page.waitForSelector('.reference-body .md');
  assert.ok(await page.$('.reference-body .reading-classic'));
  const settings=await browser.newPage();
  await settings.emulateMediaFeatures([{name:'prefers-color-scheme',value:'dark'}]);
  await settings.setViewport({width:1100,height:900});
  await settings.goto(f.origin);
  await (await settings.waitForSelector('.settings-button')).click();
  await (await settings.waitForSelector('.settings-nav [data-section="reading"]')).click();
  const pick=(i,v)=>chooseSelect(settings,'.reading-settings label:nth-child('+i+') select',v);
  const typography=()=>page.$eval(doc,el=>['h2','p','strong','blockquote'].map(selector=>{
   const css=getComputedStyle(el.querySelector(selector));
   return [css.fontFamily,css.fontSize,css.lineHeight,css.color];
  }));
  assert.deepEqual(await settings.$$eval('.reading-settings select',els=>els.map(el=>el.value)),['classic','classic','classic','normal','default']);
  await pick(1,'soft');
  await page.waitForSelector(chat+'.reading-soft');
  assert.ok(await page.$('.reference-body .reading-classic'));
  assert.ok(await page.$('.document-card .reading-classic'));
  await pick(2,'same');
  await page.waitForSelector(doc+'.reading-soft th');
  await page.waitForSelector(pinned+'.reading-soft');
  const soft=await typography();
  for(const style of ['book','dev','cards','soft']){
   await pick(1,style);
   for(const target of [chat,doc,pinned])await page.waitForSelector(target+'.reading-'+style);
   if(style==='book'){
    assert.deepEqual(await typography(),soft);
    for(const selector of [doc,chat])assert.equal(await page.$eval(selector,el=>getComputedStyle(el).maxWidth),'720px');
   }
   if(style==='cards'){
    assert.equal(await page.$$eval(doc+' > .reading-section',els=>els.length),2);
    assert.ok(await page.$(doc+' > .reading-section:has(h2):has(p):has(ul):has(ol)'));
    assert.ok(await page.$(doc+' > .reading-section:has(blockquote):has(table)'));
    assert.ok(await page.$eval(chat,el=>getComputedStyle(el.closest('.post')).borderRadius==='16px' &&
      [...el.querySelectorAll(':scope > :is(h2,p,ul,ol)')].every(block=>getComputedStyle(block).borderTopWidth==='0px')));
    for(const selector of [doc,chat])assert.ok(await page.$eval(selector,el=>{
     const list=el.querySelector('ol'),css=getComputedStyle(list);
     return list.start===999 && parseFloat(css.paddingInlineStart)>parseFloat(css.fontSize)*3;
    }));
   }
   assert.equal(await settings.$$eval('.reading-samples .reading-'+style,els=>els.length),2);
  }
  assert.equal(await settings.$eval('html',el=>el.dataset.theme),'dark');
  await pick(2,'classic');
  for(const target of ['.reference-body','.document-card']){
   await page.waitForSelector(target+' .reading-classic');
   assert.equal(await page.$eval(target+' .reading-classic h2',el=>getComputedStyle(el).fontSize),'14px');
  }
  assert.ok(await page.$(chat+'.reading-soft'));
  await pick(1,'classic');
  await page.waitForSelector('.thread [data-post] .reading-classic');
  await pick(2,'cards');
  await page.waitForSelector(pinned+'.reading-cards');
  await page.waitForSelector(doc+'.reading-cards');
  assert.equal(await page.$$eval(pinned+' > .reading-section',els=>els.map(el=>getComputedStyle(el).borderRadius).join(',')),'16px,16px');
  assert.ok(await page.$('.thread [data-post] .reading-classic'));
  await pick(2,'book');
  await pick(1,'dev');
  await pick(4,'large');
  await page.waitForSelector(doc+'.reading-book.reading-size-large');
  await page.waitForSelector(pinned+'.reading-book.reading-size-large');
  assert.equal(await page.$eval(pinned,el=>getComputedStyle(el).maxWidth),'720px');
  await page.waitForSelector(chat+'.reading-dev.reading-size-large');
  assert.equal(await page.$eval(chat,el=>getComputedStyle(el).fontSize),'16px');
  assert.equal(await page.$eval(doc,el=>getComputedStyle(el).fontSize),'17px');
  assert.ok(await card.$('svg[role="img"]'));
  await settings.reload();
  await settings.waitForSelector('[data-post] .body.md');
  assert.equal(await settings.$('[data-post] .reading-chat'),null);
  assert.equal(await settings.$eval('[data-post] .body.md',el=>getComputedStyle(el).fontSize),'14px');
  await settings.click('.settings-button');
  await (await settings.waitForSelector('.settings-nav [data-section="reading"]')).click();
  assert.deepEqual(await settings.$$eval('.reading-settings select',els=>els.map(el=>el.value)),['dev','book','classic','large','default']);
  const feed='.deck .group [data-post] .body.md';
  await pick(3,'cards');
  await page.waitForSelector(feed+'.reading-column.reading-cards');
  assert.equal(await page.$eval(feed,el=>getComputedStyle(el.closest('.post')).borderRadius),'16px');
  assert.ok(await page.$(chat+'.reading-dev'));
  assert.ok(await page.$(pinned+'.reading-book'));
  assert.ok(await page.$(doc+'.reading-book'));
  await settings.reload();
  await settings.waitForSelector(feed+'.reading-column.reading-cards');
  const post='.deck .group .post.assistant:not(.selected):has(.reading-cards)';
  await settings.mouse.move(0,0);
  const background=()=>settings.$eval(post,el=>getComputedStyle(el).backgroundColor);
  const initial=await background();
  await settings.hover(post+' .ph');
  assert.notEqual(await background(),initial);
  await settings.mouse.move(0,0);
  assert.equal(await background(),initial);
  await settings.click('.settings-button');
  await (await settings.waitForSelector('.settings-nav [data-section="reading"]')).click();
  const appColors=client=>client.evaluate(()=>{
   const root=getComputedStyle(document.documentElement);
   return ['--bg','--col','--accent','--run','--good','--warn','--bad'].map(key=>root.getPropertyValue(key));
  });
  const light=await appColors(page),dark=await appColors(settings);
  const colors=(client,selector)=>client.$$eval(selector,els=>[...new Set(els.map(el=>getComputedStyle(el).color))]);
  const bodyColors=()=>colors(page,':is(.thread,.reference-body,.document-card) .md :is(h2,strong,em)');
  const quoteBorder=()=>page.$eval(pinned+' blockquote',el=>getComputedStyle(el).borderLeftColor);
  const originalBorder=await quoteBorder();
  assert.ok(await page.$(pinned+' strong em'));
  assert.deepEqual(await bodyColors(),['rgb(79, 70, 229)']);
  for(const [scheme,day,night] of [['rose','rgb(145, 57, 86)','rgb(235, 188, 186)'],['catppuccin','rgb(96, 65, 173)','rgb(180, 190, 254)'],['nord','rgb(41, 94, 120)','rgb(136, 192, 208)']]){
   await pick(5,scheme);
   await page.waitForSelector(pinned+'.reading-palette-'+scheme);
   assert.deepEqual(await colors(page,pinned+' h2'),[day]);
   assert.notEqual(await quoteBorder(),originalBorder);
   assert.equal(await quoteBorder(),day);
   assert.deepEqual(await colors(settings,'.reading-samples .md h2'),[night]);

   assert.deepEqual(await appColors(page),light);
   assert.deepEqual(await appColors(settings),dark);
   assert.ok(await card.$('svg[role="img"]'));
  }
  for(const scheme of ['tokyo','solarized','gruvbox','dracula']){
   await pick(5,scheme);
   await page.waitForSelector(pinned+'.reading-palette-'+scheme);
   assert.ok((await bodyColors()).length>=2);
   assert.notEqual(await quoteBorder(),originalBorder);
   assert.deepEqual(await appColors(page),light);
  }
  await settings.waitForSelector('.reading-samples pre .hljs-keyword');
  const quote='.reading-samples blockquote';
  const edit=async (label,value)=>settings.$eval('.reading-editor input[aria-label="'+label+'"]',(el,value)=>{
   Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,value);
   el.dispatchEvent(new Event('input',{bubbles:true}));
  },value);
  await settings.click('.reading-editor summary');
  await page.evaluate(()=>localStorage.setItem('agent-desk.reading.colors.dracula.dark','!{"text":"#123456"}'));
  await settings.reload();
  await (await settings.waitForSelector('.settings-button')).click();
  await (await settings.waitForSelector('.settings-nav [data-section="reading"]')).click();
  await settings.click('.reading-editor summary');
  assert.equal(await settings.$eval('[aria-label="본문 글자"]',el=>el.value),'#f8f8f2');
  assert.equal(await settings.$('.reading-editor [role=alert]'),null);
  await edit('구분 카드 배경','#123456');
  await edit('구분 카드 테두리','#fedcba');
  assert.equal(await background(),'rgb(18, 52, 86)');
  assert.equal(await settings.$eval(post,el=>getComputedStyle(el).borderTopColor),'rgb(254, 220, 186)');
  await edit('인용문 왼쪽 선','#123456');
  await edit('인용문 배경','#234567');
  await edit('인용문 글자','#abcdef');
  const checkQuote=()=>settings.$eval(quote,el=>{
   const css=getComputedStyle(el); return [css.borderLeftColor,css.backgroundColor,css.color];
  });
  const custom=['rgb(18, 52, 86)','rgb(35, 69, 103)','rgb(171, 205, 239)'];
  assert.deepEqual(await checkQuote(),custom);
  assert.notEqual(await quoteBorder(),custom[0]);
  await settings.reload();
  await (await settings.waitForSelector('.settings-button')).click();
  await (await settings.waitForSelector('.settings-nav [data-section="reading"]')).click();
  assert.deepEqual(await checkQuote(),custom);
  await settings.click('.reading-editor summary');
  await settings.click('[aria-label="인용문 글자 초기화"]');
  assert.notEqual((await checkQuote())[2],custom[2]);
  assert.equal((await checkQuote())[1],custom[1]);
  await settings.click('.reading-editor button.btn');
  assert.notEqual((await checkQuote())[0],custom[0]);
  await pick(5,'nord');
  await settings.reload();
  await settings.waitForSelector(feed+'.reading-palette-nord');
  await settings.click('.settings-button');
  await (await settings.waitForSelector('.settings-nav [data-section="reading"]')).click();
  assert.equal(await settings.$eval('.reading-settings select[aria-label="읽기 컬러 스킴"]',el=>el.value),'nord');
  await pick(3,'same');
  await page.waitForSelector(feed+'.reading-column.reading-dev');
  await pick(1,'soft');
  await page.waitForSelector(feed+'.reading-column.reading-soft');
  assert.ok(await page.$(doc+'.reading-book'));
  await pick(3,'classic');
  await pick(1,'dev');
  await page.waitForSelector(feed+':not(.reading-chat)');
  assert.equal(await page.$eval(feed,el=>getComputedStyle(el).fontSize),'14px');
  assert.ok(await page.$(feed+'.reading-palette-nord'));
  await pick(5,'default');
  await page.waitForSelector(feed+'.reading-palette',{hidden:true});
  assert.deepEqual(await bodyColors(),['rgb(79, 70, 229)']);
  await settings.setViewport({width:390,height:844});
  await pick(2,'same');
  await page.waitForSelector(doc+'.reading-dev');
  await page.waitForSelector(pinned+'.reading-dev');
  assert.ok(await settings.$eval('.settings-layout',el=>el.scrollWidth<=el.clientWidth+1));
  await settings.evaluate(()=>window.addEventListener('storage',event=>event.stopImmediatePropagation(),{capture:true}));
  await page.evaluate(()=>localStorage.setItem('agent-desk.reading.chat','book'));
  await pick(2,'cards');
  await settings.reload();
  await (await settings.waitForSelector('.post.assistant .body')).click();
  await settings.waitForSelector(chat+'.reading-book');
 } finally {await browser?.close();await f.close();}
});

test('reading preferences report failed writes and keep temporary choices across unrelated window changes', {timeout:45_000}, async()=>{
 const f=await fixture('본문');
 let browser;
 try {
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();
  await page.setViewport({width:1280,height:900});
  await page.goto(f.origin);
  await (await page.waitForSelector('.settings-button')).click();
  await (await page.waitForSelector('.settings-nav [data-section="reading"]')).click();
  await page.evaluate(()=>{
   const write=Storage.prototype.setItem;
   Storage.prototype.setItem=function(key,value){
    if(key==='agent-desk.reading.chat' && value==='book'){
     Storage.prototype.setItem=write;
     throw new DOMException('Full','QuotaExceededError');
    }
    return write.call(this,key,value);
   };
  });
  const chat='.reading-settings label:first-child select';
  const alert='.reading-settings [role="alert"]';
  await chooseSelect(page,chat,'book');
  assert.match(await page.$eval(alert,el=>el.textContent),/저장할 수.*현재 창.*스레드 대화 스타일/);
  const peer=await browser.newPage();
  await peer.goto(f.origin);
  await peer.evaluate(()=>localStorage.setItem('agent-desk.reading.size','large'));
  await page.waitForSelector('.reading-samples .reading-chat.reading-book.reading-size-large');
  await page.bringToFront();
  assert.ok(await page.$(alert));
  await chooseSelect(page,chat,'book');
  assert.equal(await page.$(alert),null);
  assert.equal(await page.evaluate(()=>localStorage.getItem('agent-desk.reading.chat')),'book');
  await chooseSelect(page,chat,'cards');
  assert.equal(await page.$(alert),null);
  await page.reload();
  await (await page.waitForSelector('.post.assistant .body')).click();
  await page.waitForSelector('.thread [data-post] .reading-cards.reading-size-large');
 } finally {await browser?.close();await f.close();}
});

test('narrow Markdown tables keep short measurements readable next to long values', {timeout:45_000}, async()=>{
 const text='| 동작 | 전 | 후 |\n|---|---:|---:|\n| 재열기 | '+'A'.repeat(120)+' | 96 ms |\n\n| A | B | C | D |\n|---|---|---|---|\n| 1 | 2 | 3 | 4 |';
 const columns=count=>['A','---','1'].map(value=>Array(count).fill(value).join('|')).join('\n');
 const sample=text+'\n\n'+columns(9)+'\n\n| A | B | C | D |\n|---|---|---|---|\n| 1 | '+'X'.repeat(120)+' | **96 ms** | 12 KB |\n\n'+columns(24)+'\n\n| 항목 | 구분 |\n|---|---|\n| 1. 소프트웨어아키텍처개선작업 | 2 확인 |';
 const f=await fixture(sample);
 f.state.texts['narrow.md']=sample;
 let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();
  await page.evaluateOnNewDocument(()=>{
   localStorage.setItem('agent-desk.reading.chat','cards');
   localStorage.setItem('agent-desk.reading.document','same');
   localStorage.setItem('agent-desk.reading.size','large');
  });
  await page.setViewport({width:1440,height:920});
  await page.goto(f.origin);
  await (await page.waitForSelector('.post.assistant .body')).click();
  await page.waitForSelector('.thread [data-post] .reading-cards td');
  const chat='[data-post] .reading-cards';
  await page.setViewport({width:375,height:810});
  await page.waitForFunction(selector=>document.querySelector(selector)?.clientWidth>0,{},chat);
  const shortOverflow=await page.$eval(chat,el=>{
   const table=el.querySelectorAll('table')[1];
   return table.scrollWidth-table.clientWidth;
  });
  assert.equal(shortOverflow,0);
  await page.setViewport({width:1440,height:920});
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'narrow.md'}})));
  await page.waitForSelector('.document-card .reading-cards td');
  const boundary=await page.$eval('.document-card .reading-cards',el=>{
   const table=el.querySelectorAll('table')[2];
   const wrapper=table.parentElement;
   const overflows=[599,600,601].map(width=>{
    wrapper.style.cssText='box-sizing:content-box;max-width:none;width:'+width+'px';
    return table.scrollWidth-table.clientWidth;
   });
   wrapper.removeAttribute('style');
   return overflows;
  });
  assert.deepEqual(boundary,[0,0,0]);
  await page.setViewport({width:375,height:810});
  await page.waitForSelector('.document-card .reading-cards td',{visible:true});
  await page.waitForFunction(()=>{
   const width=document.querySelector('.document-card .reading-cards')?.clientWidth;
   return width>=300 && width<=window.innerWidth;
  });
  const result=await page.$eval('.document-card .reading-cards',el=>{
   const [long,short,,mixed,wide,labels]=el.querySelectorAll('table');
   const lines=cell=>{
    const range=document.createRange();
    range.selectNodeContents(cell);
    return [cell.textContent,range.getClientRects().length];
   };
   return {
    values:[long.querySelector('td:last-child'),mixed.querySelector('strong'),mixed.querySelector('td:last-child')].map(lines),
    labelsWrap:[...labels.querySelectorAll('td')].every(cell=>getComputedStyle(cell).whiteSpace!=='nowrap'),
    overflow:[el,long,short,mixed,labels].map(node=>node.scrollWidth-node.clientWidth),
    wideScrollable:wide.scrollWidth>wide.clientWidth && getComputedStyle(wide).overflowX==='auto',
   };
  });
  assert.deepEqual(result,{values:[['96 ms',1],['96 ms',1],['12 KB',1]],labelsWrap:true,overflow:[0,0,0,0,0],wideScrollable:true});
 } finally {await browser?.close();await f.close();}
});

test('pinned HTML fits its document on load and after width changes without reloading', async()=>{
 const f=await fixture();let browser;
 try{
  f.state.html='<!doctype html><style>body{margin:0;height:1860px}@media(max-width:350px){body{height:2640px}}</style><div>긴 문서</div>';
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'report.html'}})));
  await page.waitForSelector('.document-card iframe');
  const frame=await frameOf(page);
  const resize=async(width,height)=>{
    await page.$eval('.document-card',(el,w)=>el.style.width=w+'px',width);
    await page.waitForFunction(h=>document.querySelector('.document-card iframe').clientHeight===h,{},height);
    assert.equal(await frame.evaluate(()=>document.scrollingElement.scrollHeight),height);
  };
  await resize(510,1860);
  await frame.evaluate(()=>window.sameDocument=true);
  await resize(320,2640);
  await resize(510,1860);
  assert.ok(await frame.evaluate(()=>window.sameDocument));
  assert.equal(await page.$eval('.document-card',el=>getComputedStyle(el).marginBottom),'22px');
 }finally{await browser?.close();await f.close()}
});

test('pinned pane expands in place and restores the split on Escape', async()=>{
 const f=await fixture();let browser;
 try{
  f.state.html='<!doctype html><details><summary>내용</summary>본문</details>';
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'report.html'}})));
  await page.waitForSelector('.document-card iframe');
  const frame=await frameOf(page);
  await frame.waitForSelector('summary');
  await frame.click('summary');
  const expand='[aria-label="고정창 전체 화면으로 확대"]',restore='[aria-label="고정창 원래 크기로"]';
  const width=()=>page.$eval('.thread-references',e=>e.getBoundingClientRect().width);
  const initial=await width();
  for(const byKey of [false,'Enter','Space','Escape']){
   await page.click(expand);
   await page.waitForSelector(restore);
   assert.ok(await width()>initial+100);
   assert.ok(await page.evaluate(()=>document.querySelector('.thread-split').inert && document.querySelector('.thread-references').offsetWidth>=document.querySelector('.workspace').clientWidth-20));
   if(byKey)await page.keyboard.press(byKey);else await page.click(restore);
   await page.waitForSelector(expand);
   assert.equal(await width(),initial);
   assert.ok(await frame.$eval('details',e=>e.open));
  }
  const interrupts=[];
  page.on('request',req=>{if(req.url().endsWith('/interrupt'))interrupts.push(req.url())});
  await page.click(expand);
  await page.keyboard.press('s');
  await page.keyboard.press('r');
  await page.keyboard.press('s');
  await page.waitForFunction(()=>document.activeElement.matches('.reply-box textarea') && document.activeElement.value==='s');
  assert.deepEqual(interrupts,[]);
  await page.setViewport({width:1280,height:1000});
  await page.click(expand);
  const checkComposer=async()=>{
    await page.keyboard.press('i');
    await page.waitForFunction(()=>{
      const el=document.activeElement, r=el.getBoundingClientRect();
      return el.closest('.compose') && document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('.compose');
    });
    await page.keyboard.press('Escape');
  };
  await checkComposer();
  await page.waitForSelector(expand,{visible:true});
  // Open the composer before the pending return-to-feed frame can run.
  await page.evaluate(()=>{
    const raf=window.requestAnimationFrame.bind(window),pending=[];
    window.requestAnimationFrame=callback=>-pending.push(callback);
    window.releaseFrames=()=>new Promise(resolve=>{
      window.requestAnimationFrame=raf;
      pending.forEach(fn=>raf(fn));
      raf(()=>raf(resolve));
    });
  });
  await page.keyboard.press('Escape');
  await page.waitForFunction(()=>!document.querySelector('.thread-references')?.checkVisibility({visibilityProperty:true}),{polling:20});
  await page.keyboard.press('i');
  await page.waitForFunction(()=>document.activeElement.closest('.compose'),{polling:20});
  await page.evaluate(()=>window.releaseFrames());
  assert.ok(await page.evaluate(()=>{
    const el=document.activeElement,r=el.getBoundingClientRect();
    return !!el.closest('.compose') && !!document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('.compose');
  }));
  await page.keyboard.press('Escape');
 }finally{await browser?.close();await f.close()}
});

test('pinned documents follow content overflow and navigate in card order', async()=>{
 const f=await fixture();let browser;
 try{
  f.state.html='<!doctype html><details><summary>내용</summary><div style="height:1500px">끝</div></details><div style="position:absolute;top:490px">각주</div>';
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  const open=href=>page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href}})),href);
  await open('report.html');await page.waitForSelector('.document-card iframe');
  const frame=await frameOf(page);
  await frame.waitForFunction(()=>innerHeight>=500 && innerHeight<600 && innerHeight===document.scrollingElement.scrollHeight);
  await frame.click('summary');
  await frame.waitForFunction(()=>innerHeight>=1500 && innerHeight===document.scrollingElement.scrollHeight);
  await open('second.html');
  await page.waitForSelector('[aria-label="다음 고정 항목"]');
  const second=await (await page.waitForSelector('iframe[data-selection-source="second.html"]')).contentFrame();
  await second.waitForFunction(()=>innerHeight>=500 && innerHeight<600 && innerHeight===document.scrollingElement.scrollHeight);
  const focused=href=>page.waitForFunction(href=>document.activeElement.dataset.selectionSource===href,{},href);
  await page.click('[aria-label="다음 고정 항목"]');await focused('report.html');
  await page.keyboard.press('[');await focused('second.html');
  await second.waitForSelector('summary');
  await second.click('summary');
  await second.waitForFunction(()=>innerHeight>=1500 && innerHeight===document.scrollingElement.scrollHeight);
  await page.keyboard.press(']');await focused('report.html');
  await page.click('[aria-label="이전 고정 항목"]');await focused('second.html');
 }finally{await browser?.close();await f.close()}
});

test('archiving a nested Markdown link saves the target, not the pinned parent',async()=>{
 const f=await fixture();let browser;
 try {
  f.state.texts['docs/parent.md']='[대상](child.md)';
  f.state.texts['docs/child.md']='링크 대상 원문';
  f.state.filePath={path:'/tmp/docs/child.md',canReveal:true};
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);
  await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'docs/parent.md'}})));
  await page.locator('.document-card .md a.local-link').click({button:'right'});
  await Promise.all([
    page.waitForResponse(r=>r.url().endsWith('/api/library/archive')),
    page.locator('[role=menuitem]::-p-text(보관)').click()
  ]);
  assert.deepEqual(f.state.archived,{name:'child.md',text:'링크 대상 원문'});
 }finally{await browser?.close();await f.close()}
});

test('pinned card menus move, reveal and unpin the clicked item and preserve file actions',async()=>{
 const f=await fixture('테스트 대화');let browser;
 try {
  f.state.texts['read.md']='문서 내용';
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(5000);
  await page.setViewport({width:1440,height:240});
  await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'read.md'}})));
  const menu='[role=menu][aria-label="고정 항목"]',file='.document-card',post='.reference-card[data-reference]';
  const open=async(selector,popup=menu)=>{
   // Finish scrolling before the menu starts listening for outside scrolls.
   await page.$eval(selector,el=>el.scrollIntoView({block:'nearest',behavior:'instant'}));
   await page.locator(selector).click({button:'right'});
   await page.waitForSelector(popup,{visible:true});
  };
  const pick=async(label,popup=menu)=>{
   const buttons=await page.$$(popup+' [role=menuitem]');
   for(const button of buttons)if(await button.evaluate(el=>el.textContent)===label){
    await button.click();await page.waitForSelector(popup,{hidden:true});return;
   }
   assert.fail(label);
  };
  const disabled=()=>page.$$eval(menu+' button:disabled',els=>els.map(e=>e.textContent));
  await page.waitForSelector(file+' .md');
  await open(file+' .md');
  assert.deepEqual(await disabled(),['위로 이동','아래로 이동']);
  f.state.texts['read.md']='아직 열지 않은 최신 버전';
  await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/library/archive')),pick('보관')]);
  assert.deepEqual(f.state.archived,{name:'read.md',text:'문서 내용'});
  f.state.filePath={path:'/tmp/read.md',canReveal:true};
  const pathMenu='[role=menu][aria-label="파일 링크"]';
  await open(file+' .reference-tools a',pathMenu);
  await page.waitForFunction(sel=>document.querySelector(sel)?.textContent.includes('Finder에서 보기'),{},pathMenu);
  assert.match(await page.$eval(pathMenu,el=>el.textContent),/보관/);
  await page.keyboard.press('End');
  await page.waitForFunction(sel=>{
   const menu=document.querySelector(sel), item=document.activeElement;
   return menu?.contains(item) && item.textContent==='고정 해제' &&
     item.getBoundingClientRect().bottom<=innerHeight && menu.getBoundingClientRect().bottom<=innerHeight;
  },{},pathMenu);
  await page.keyboard.press('Escape');await page.waitForSelector(pathMenu,{hidden:true});
  await page.setViewport({width:1440,height:960});
  await page.waitForSelector('.thread .post.assistant [aria-label="이 글 고정"]');
  await page.$eval('.thread .post.assistant [aria-label="이 글 고정"]',el=>el.click());
  await page.waitForSelector(post+' .reference-body');
  await page.waitForSelector(post+' .reference-tools .reference-author');
  assert.ok(await page.$eval('.pinned-pane .reference-head',head=>head.offsetHeight<=44 && head.scrollWidth<=head.clientWidth));
  assert.ok(await page.$eval(post+' .reference-tools',row=>row.scrollWidth<=row.clientWidth && row.offsetHeight<=32));
  const id=await page.$eval(post,el=>el.dataset.reference);
  await open(post+' .reference-tools');
  assert.deepEqual(await disabled(),['위로 이동']);
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.evaluate(()=>document.activeElement.textContent),'고정 해제');
  await page.keyboard.press('Home');await page.keyboard.press('Enter');
  await page.waitForSelector(file+' + '+post);
  await page.waitForSelector(post+':focus');
  await open(file+' .reference-tools a',pathMenu);
  assert.match(await page.$eval(pathMenu,el=>el.textContent),/원본 파일 경로 복사/);
  await pick('아래로 이동',pathMenu);
  await page.waitForSelector(post+' + '+file);
  await open(file+' .reference-tools');
  await pick('위로 이동');
  await page.waitForSelector(file+' + '+post);
  await open(post+' .reference-body');
  await pick('스레드에서 원문 보기');
  await page.waitForFunction(id=>document.querySelector('.thread [data-post].selected')?.dataset.post===id,{},id);
  await open(file+' .md');
  await page.keyboard.press('End');await page.keyboard.press('Enter');
  await page.waitForSelector(file,{hidden:true});
  await page.waitForSelector(post+':focus');
  assert.equal(await page.$eval(post,e=>e.dataset.reference),id);
 }finally{await browser?.close();await f.close();}
});

test('pinned search spans static HTML, virtual text, paginated tables, Markdown and PDF',async()=>{
 const f=await fixture();let browser;
 try{
  f.state.html='<details><summary>Title</summary><div style="display:none">Needle</div></details><div id="inner" style="height:100px;overflow:auto"><p style="height:1200px">top</p><p><span style="display:contents">Needle HTML</span></p></div>';
  f.state.texts['sample.pdf']=tinyPdf(0,1,{streams:['BT /F1 20 Tf 40 150 Td (first) Tj ET','BT /F1 20 Tf 40 150 Td (Nee) Tj 0 -30 Td (dle) Tj 0 -30 Td (Needle) Tj ET']});
  f.state.texts['notes.md']='**Nee**dle markdown';
  f.state.texts['long.txt']='nothing\n'.repeat(900)+'Needle TXT';
  f.state.texts['rows.csv']='value,n\n'+ 'nothing,1\n'.repeat(123)+'Needle,2';
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();page.setDefaultTimeout(6000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector(READY+'[data-post]');
  const chord=async mod=>{await page.keyboard.down(mod);await page.keyboard.press('KeyF');await page.keyboard.up(mod)};
  for(const href of ['report.html','notes.md','long.txt','rows.csv','sample.pdf']){
    await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href}})),href);
    await page.waitForSelector('.document-card[data-selection-source="'+href+'"]');
    if(href==='report.html'){
      await page.waitForSelector(".document-card iframe");
      const frame=await frameOf(page);
      await frame.waitForSelector('#inner');await frame.click('#inner');
      await chord('Shift');
      await page.waitForSelector('[aria-label="고정창 원래 크기로"]');
      await chord('Control');
      await page.waitForSelector('.pin-find input');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.pin-find',{hidden:true});
      await chord('Shift');
      await page.waitForSelector('[aria-label="고정창 전체 화면으로 확대"]');
    }
  }
  await page.click('[aria-label="고정창 검색"]');
  await page.keyboard.type('needle');
  const status=text=>page.waitForFunction(text=>document.querySelector('.pin-find span')?.textContent===text,{},text);
  await status('1/5');
  await page.waitForFunction(()=>document.querySelector('.pdf-preview .textLayer')?.textContent.includes('Needle'));
  await page.waitForFunction(()=>[...CSS.highlights.get('pin-current')??[]][0]?.startContainer.parentElement.textContent==='Needle');
  await page.keyboard.press('Enter');await status('2/5');
  await page.waitForFunction(()=>document.querySelector('.document-card tbody')?.textContent.includes('Needle'));
  await page.keyboard.press('Enter');await status('3/5');
  await page.waitForSelector('.text-file-line[data-line="901"]');
  await page.keyboard.press('Enter');await status('4/5');
  await page.waitForFunction(()=>[...CSS.highlights.get('pin-current')??[]][0]?.startContainer.parentElement.closest('strong'));
  await page.keyboard.press('Enter');await status('5/5');
  await (await frameOf(page)).waitForFunction(()=>getSelection().toString()==='Needle'&&document.getElementById('inner').scrollTop>0);
  await chord('Meta');
  await page.keyboard.type('[.*');
  await status('결과 없음');
  await page.keyboard.press('Escape');
  assert.equal(await page.$('.pin-find'),null);
  assert.equal(f.state.activations,0);
 }finally{await browser?.close();await f.close()}
});
