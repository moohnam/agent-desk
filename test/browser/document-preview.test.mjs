import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname,resolve,sep} from 'node:path';
import {test} from 'node:test';
import puppeteer from 'puppeteer-core';
import {DocumentPreviews} from '../../hub/src/document-previews.ts';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

const dist=resolve(import.meta.dirname,'../../web/dist');
const html=`<!doctype html><link rel="stylesheet" href="assets/style.css"><div id="card">원문</div>
<button id="increment" onclick="document.querySelector('#value').textContent=Number(document.querySelector('#value').textContent)+1">증가</button>
<span id="value">0</span><input id="typing"><script src="assets/app.js"></script><script>
window.inlineRan=true;document.querySelector('#card').textContent='JS 실행됨';
try{parent.document.body.dataset.previewEscape='yes'}catch{document.querySelector('#card').dataset.parent='blocked'}
fetch('/api/forbidden').catch(()=>{});
</script>`;

async function fixture(){
 const state={html,activations:0,forbidden:0,released:[]};const data=interactionData(24);
 const cache=new DocumentPreviews(async(_s,_t,href,_b,receive)=>{
  const body=href.endsWith('.css')?'#card{color:rgb(1,2,3)}@media(max-width:400px){#card{color:rgb(4,5,6)}}'
   :href.endsWith('.js')?'window.externalRan=true':state.html;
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
    if(url.pathname==='/api/forbidden'){state.forbidden++;body={}}
    if(url.pathname==='/api/preview'){
     if(req.method==='POST')body=await cache.prepare('',input.task_id,input.href,input.refresh===true,()=>true,undefined,'fixture');
     if(req.method==='PUT'){cache.renew(input.id);body={ok:true}}
     if(req.method==='DELETE'){state.released.push(input.id);await cache.release(input.id);body={ok:true}}
    }
    if(url.pathname==='/api/preview/interactive'){state.activations++;body=await cache.interactive(input.id,input.version,'fixture')}
    if(url.pathname==='/api/removals')body=[];
    if(url.pathname==='/api/prompt-templates')body={revision:'initial',items:[]};
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(body));return;
   }
   const file=resolve(dist,'.'+(url.pathname==='/'?'/index.html':url.pathname));
   if(!file.startsWith(dist+sep))throw Error('path');
   res.writeHead(200,{'content-type':({'.html':'text/html','.js':'text/javascript','.css':'text/css'})[extname(file)]??'application/octet-stream'});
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
   await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector('[data-post]');
   await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'report.html'}})));
   await page.waitForSelector('.document-card iframe');
  };
  await open();let frame=await frameOf(page);await frame.waitForSelector('#card');
  assert.equal(await page.$eval('.document-card iframe',el=>el.getAttribute('sandbox')),'');
  assert.equal(await frame.evaluate(()=>typeof window.inlineRan),'undefined');assert.equal(f.state.activations,0);
  await page.click('[aria-label="이 문서에서 JS 실행"]');await page.waitForSelector('[aria-label="문서 JS 실행 확인"]');
  assert.equal(f.state.activations,0,'opening the warning must not execute scripts');
  await page.click('[aria-label="문서 JS 실행 확인"] .btn:not(.primary)');
  assert.equal(f.state.activations,0);
  await page.click('[aria-label="이 문서에서 JS 실행"]');await page.click('[aria-label="문서 JS 실행 확인"] .primary');
  await page.waitForSelector('.document-card iframe[sandbox="allow-scripts"]');frame=await frameOf(page);await frame.waitForFunction(()=>window.inlineRan===true);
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
  await page.waitForSelector('.document-card iframe[sandbox=""]');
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
  await page.waitForFunction(prior=>{const f=document.querySelector('.document-card iframe[sandbox=""]');return f&&f.getAttribute('src')!==prior}, {},oldStatic);
  frame=await frameOf(page);await frame.waitForSelector('#card');
  assert.equal(await frame.$eval('#card',el=>el.textContent),'새 버전');assert.equal(await frame.evaluate(()=>typeof window.inlineRan),'undefined');
  await page.click('[aria-label="이 문서에서 JS 실행"]');await page.click('[aria-label="문서 JS 실행 확인"] .primary');
  await page.waitForSelector('.document-card iframe[sandbox="allow-scripts"]');frame=await frameOf(page);await frame.waitForFunction(()=>window.inlineRan===true);
  await open();await page.waitForSelector('.document-card iframe[sandbox="allow-scripts"]');frame=await frameOf(page);await frame.waitForFunction(()=>window.inlineRan===true);
 }finally{await browser?.close();await f.close()}
});

test('HTML execution stops displaying offscreen and requires renewed consent after changes', {timeout:45_000},async()=>{
 const f=await fixture();let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector('[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'report.html'}})));
  await page.waitForSelector('.document-card iframe');
  await page.click('[aria-label="이 문서에서 JS 실행"]');await page.click('[aria-label="문서 JS 실행 확인"] .primary');
  await page.waitForSelector('.document-card iframe[sandbox="allow-scripts"]');
  let frame=await frameOf(page);await frame.waitForFunction(()=>window.inlineRan===true);
  const active=await page.$eval('.document-card iframe',el=>el.src);
  await page.$eval('.document-card',el=>el.style.transform='translateY(3000px)');
  await page.waitForFunction(()=>!document.querySelector('.document-interactive iframe'));
  await page.waitForFunction(()=>document.querySelector('.document-interactive'));
  const deadline=Date.now()+2000;while(!f.state.released.includes(new URL(active).pathname.split('/')[2])&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));
  assert.equal((await fetch(active)).status,404);
  await page.$eval('.document-card',el=>el.style.transform='');
  await page.waitForSelector('.document-card iframe[sandbox="allow-scripts"]');
  frame=await frameOf(page);await frame.waitForFunction(()=>window.inlineRan===true);
  const tab=await browser.newPage();await tab.goto(f.origin,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.hidden&&!document.querySelector('.document-interactive iframe'));
  await tab.evaluate(()=>localStorage.removeItem('agent-desk.document-script.v2:'+JSON.stringify(['t0','report.html'])));
  await page.waitForSelector('.document-card iframe[sandbox=""]');
  assert.equal(await page.$('.document-interactive'),null);
  await page.bringToFront();
  await page.click('[aria-label="이 문서에서 JS 실행"]');await page.click('[aria-label="문서 JS 실행 확인"] .primary');
  await page.waitForSelector('.document-card iframe[sandbox="allow-scripts"]');
  frame=await frameOf(page);await frame.waitForFunction(()=>window.inlineRan===true);
  await page.$eval('.document-card',el=>el.style.transform='translateY(3000px)');
  await page.waitForFunction(()=>!document.querySelector('.document-interactive iframe'));
  f.state.html=html.replace('원문','새 문서 버전');
  const refreshed=page.waitForResponse(r=>r.url().endsWith('/api/preview')&&r.request().method()==='POST'&&r.status()===200);
  await page.$eval('.document-card',el=>el.style.transform='');
  await page.waitForSelector('[aria-label="이 문서에서 JS 실행"]');
  await page.waitForSelector('.document-card iframe[sandbox=""]');
  const next=await (await refreshed).json();
  await page.waitForFunction(url=>document.querySelector('.document-card iframe')?.getAttribute('src')===url,{},next.url);
  frame=await frameOf(page);await frame.waitForSelector('#card');
  assert.equal(await frame.$eval('#card',el=>el.textContent),'새 문서 버전');
  assert.equal(await frame.evaluate(()=>typeof window.inlineRan),'undefined');
 }finally{await browser?.close();await f.close()}
});
