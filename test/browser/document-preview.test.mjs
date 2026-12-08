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
 const state={html,texts:{},activations:0,forbidden:0,released:[]};const data=interactionData(24);
 const cache=new DocumentPreviews(async(_s,_t,href,_b,receive)=>{
  const body=state.texts[href]??(href.endsWith('.css')?'#card{color:rgb(1,2,3)}@media(max-width:400px){#card{color:rgb(4,5,6)}}'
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
    if(url.pathname==='/api/forbidden'){state.forbidden++;body={}}
    if(url.pathname==='/api/preview'){
     if(req.method==='POST')body=await cache.prepare('',input.task_id,input.href,input.refresh===true,()=>true,undefined,'fixture');
     if(req.method==='PUT'){cache.renew(input.id);body={ok:true}}
     if(req.method==='DELETE'){state.released.push(input.id);await cache.release(input.id);body={ok:true}}
    }
    if(url.pathname==='/api/preview/text')body=await cache.textPage(input.id,input.before,'fixture');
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


test('text viewers retain invalid source, highlight JSON and format without changing numeric values', {timeout:45_000},async()=>{
 const f=await fixture();let browser;
 f.state.texts['data.json']='{"large":9007199254740993123,"x":"<script>unsafe</script>","arr":[1,2]}';
 f.state.texts['broken.json']='{"broken": nope}';
 f.state.texts['deep.json']='['.repeat(257)+'0'+']'.repeat(257);
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector('[data-post]');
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
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector('[data-post]');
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
  await page.goto(f.origin,{waitUntil:'domcontentloaded'});await page.waitForSelector('[data-post]');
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

test('CSV preview switches headers and pages without altering quoted data', {timeout:45_000}, async()=>{
 const f=await fixture();let browser;
 f.state.texts['sample.csv']='id,"day  one\nnext"\r\n007,"hello,\r\nworld"\r\n'+Array.from({length:150},(_,i)=>i+',item').join('\r\n');
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector('[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'sample.csv'}})));
  const panel='section[aria-label="표 미리보기"]';
  await page.waitForSelector(panel+' tbody td');
  assert.equal(await page.$eval(panel+' th:last-child',el=>el.innerText),'day  one\nnext');
  assert.deepEqual(await page.$$eval(panel+' tbody tr:first-child td',els=>els.map(e=>e.textContent)),['007','hello,\r\nworld']);
  await page.click(panel+' input');
  assert.equal(await page.$eval(panel+' tbody td',el=>el.textContent),'id');
  await page.click(panel+' nav button:last-child');
  assert.notEqual(await page.$eval(panel+' tbody td',el=>el.textContent),'id');
 }finally{await browser?.close();await f.close()}
});

test('CSV and Markdown tables share axis selection and preserve the original table', {timeout:45_000}, async()=>{
 const f=await fixture();let browser;
 f.state.texts['chart.csv']='city,2024,2025\nA,10,-5\nB,20,12';
 f.state.texts['chart.md']='| City | 2024 | 2025 |\n| --- | --- | --- |\n| **A** | $10$ | $-5$ |\n| B | $20$ | $12$ |';
 f.state.texts['scores.tsv']='Score\tCity\n10\tA\n20\tB';
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
  const page=await browser.newPage();await page.setViewport({width:1440,height:1000});
  await page.goto(f.origin);await page.waitForSelector('[data-post]');
  for (const href of ['chart.csv','chart.md']) {
   await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href}})),href);
   const card=await page.waitForFunction(href=>[...document.querySelectorAll('.document-card')].find(el=>el.querySelector('strong')?.textContent===href&&el.textContent.includes('그래프 보기')),{},href);
   await card.evaluate(el=>[...el.querySelectorAll('button')].find(b=>b.textContent==='그래프 보기').click());
   await card.evaluate(el=>el.querySelector('fieldset input:last-of-type')?.focus());
   assert.equal(await card.evaluate(el=>el.querySelectorAll('svg[role="img"] rect').length),2);
   await card.evaluate(el=>[...el.querySelectorAll('fieldset input')].at(-1).click());
   assert.equal(await card.evaluate(el=>el.querySelectorAll('svg[role="img"] rect').length),4);
   assert.deepEqual(await card.evaluate(el=>[...el.querySelectorAll('svg[role="img"] rect title')].map(t=>t.textContent)),
    ['A · 2024 · 10','B · 2024 · 20','A · 2025 · -5','B · 2025 · 12']);
   await card.evaluate(el=>[...el.querySelectorAll('button')].find(b=>b.textContent==='표 보기').click());
   assert.equal(await card.evaluate(el=>el.querySelector('tbody td')?.textContent),'A');
  }
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'scores.tsv'}})));
  const scores=await page.waitForFunction(()=>[...document.querySelectorAll('.document-card')].find(el=>el.querySelector('strong')?.textContent==='scores.tsv'&&el.textContent.includes('그래프 보기')));
  await scores.evaluate(el=>[...el.querySelectorAll('button')].find(b=>b.textContent==='그래프 보기').click());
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
  await page.goto(f.origin);await page.waitForSelector('[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'palette.csv'}})));
  const toggle=await page.waitForFunction(()=>[...document.querySelectorAll('.document-card button')].find(b=>b.textContent==='그래프 보기'));
  await toggle.evaluate(b=>b.click());
  for(const box of await page.$$('.document-card fieldset input:not(:checked)')) await box.click();
  const readColors=()=>page.$eval('.document-card svg[role="img"]',svg=>{
   const series=[...svg.querySelectorAll('g')].map(group=>{
    const mark=group.querySelector('rect,circle'),line=group.querySelector('path');
    return [mark.querySelector('title').textContent.split(' · ')[1],getComputedStyle(mark).fill,
      line ? getComputedStyle(line).stroke : getComputedStyle(mark).fill];
   });
   const legend=[...svg.nextElementSibling.querySelectorAll('span > span')].map(dot=>[dot.parentElement.textContent.slice(1).trim(),getComputedStyle(dot).color]);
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
   await selects.at(-1).select(type);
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
  await page.goto(f.origin);await page.waitForSelector('[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'measurements.csv'}})));
  const panel='section[aria-label="표 미리보기"]';
  await page.waitForSelector(panel+' tbody td');
  await page.click(panel+' button');
  const bars=await page.$$eval(panel+' svg rect',nodes=>nodes.map(node=>({title:node.textContent,x:node.x.baseVal.value})));
  assert.deepEqual(bars.map(bar=>bar.title),['100 · sales · 1,200','0 · sales · 900','1 · sales · 950']);
  assert.ok(Math.abs((bars[2].x-bars[1].x)-(bars[1].x-bars[0].x))<0.01);
  assert.match(await page.$eval(panel,el=>el.innerText),/범위 0 ~ 1200/);
  await page.select(panel+' select:has(option[value="line"])','line');
  const positions=()=>page.$$eval(panel+' svg circle',nodes=>nodes.map(node=>node.cx.baseVal.value));
  const [start,one,end]=await positions();
  assert.ok(end>one && one>start);
  assert.ok(Math.abs((one-start)/(end-start)-0.01)<0.00001);
  const ticks=await page.$$eval(panel+' svg text',nodes=>nodes.map(node=>[node.textContent,node.x.baseVal.getItem(0).value]));
  assert.ok(ticks.some(([label,pos])=>label==='0'&&pos===start));
  assert.ok(ticks.some(([label,pos])=>label==='100'&&pos===end));
  await page.select(panel+' select','2');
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
  await page.goto(f.origin);await page.waitForSelector('[data-post]');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'missing.csv'}})));
  const panel='section[aria-label="표 미리보기"]';
  await page.waitForSelector(panel+' tbody td');await page.click(panel+' button');
  await page.select(panel+' select:has(option[value="line"])','line');
  const points=await page.$$eval(panel+' svg circle',nodes=>nodes.map(node=>[node.textContent,node.cx.baseVal.value]));
  assert.deepEqual(points.map(([title])=>title),['-100 · reading · -5','-99 · reading · 2','100 · reading · 8']);
  const [min,next,max]=points.map(([,position])=>position);
  assert.ok(Math.abs((next-min)/(max-min)-1/200)<0.00001);
  assert.equal(await page.$eval(panel+' svg g path',node=>node.getAttribute('d').match(/M/g).length),2);
  const caption=await page.$eval(panel,el=>el.innerText);
  assert.match(caption,/X축 값이 비어 있는 1개 행/);
  assert.match(caption,/범위 -5 ~ 8/);
  await page.select(panel+' select','2');
  const categorical=await page.$$eval(panel+' svg text',nodes=>nodes.map(node=>[node.textContent,node.x.baseVal.getItem(0).value]));
  assert.deepEqual(categorical.map(([label])=>label),['-100','sample','','0','100']);
  const positions=categorical.map(([,position])=>position);
  assert.ok(positions.every((pos,i)=>i===0||Math.abs(pos-positions[i-1]-(positions[1]-positions[0]))<0.01));
  assert.doesNotMatch(await page.$eval(panel,el=>el.innerText),/개 행을 제외/);
 }finally{await browser?.close();await f.close()}
});
