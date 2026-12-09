import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

test('Whitelist panel preserves thread geometry/draft and guards dirty navigation and save failure',{timeout:60000},async()=>{
 const data=interactionData(24,'long'),dist=resolve(import.meta.dirname,'../../web/dist');
 let rules={revision:'initial',items:[]},fail=false,puts=0;const streams=new Set();let holdNext=false,releaseRead,readStarted;
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/api/streams'){streams.add(res);req.on('close',()=>streams.delete(res));res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
  if(url.pathname.startsWith('/api/')){
   let body=data(url)??[];
   if(/\/tasks\/t[0-9]+\/events$/.test(url.pathname)){const index=Number(url.pathname.split('/')[3].slice(1));body={events:data.data[index],more:false};}
   if(url.pathname.endsWith('/permission-rules')){
    if(req.method==='PUT'){puts++;let raw='';for await(const chunk of req)raw+=chunk;if(fail==='pending'){fail=true;res.writeHead(202,{'content-type':'application/json'}).end(JSON.stringify({shared_pending:true,operation_id:req.headers['x-desk-operation-id']}));return;}if(fail){res.writeHead(409,{'content-type':'application/json'}).end(JSON.stringify({error:'다른 화면에서 변경됐습니다'}));return;}rules={...JSON.parse(raw).rules,revision:'saved'+puts};}
    body={...rules,taskId:url.pathname.split('/')[3],projectId:'project',runnerId:'runner',cwd:'/work'};
    if(req.method==='GET'&&holdNext){holdNext=false;const snapshot=JSON.stringify(body);res.writeHead(200,{'content-type':'application/json','cache-control':'no-store','x-fixture-delayed':'1'});res.flushHeaders();releaseRead=()=>res.end(snapshot);readStarted();return;}
   }
   if(url.pathname==='/api/state')body={...body,tasks:body.tasks.map(t=>({...t,source:'app'}))};
   res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
  }
  try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking'],timeout:45000});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:900});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});await page.waitForSelector('[data-post]');await page.keyboard.press('r');
  await page.waitForSelector('.thread .reply-box textarea');
  await page.type('.thread .reply-box textarea','보존할 초안');
  await page.waitForSelector('.thread-content [data-post]');
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  await page.$eval('.thread-feed',e=>{e.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));e.scrollTop=100;e.dispatchEvent(new Event('scroll',{bubbles:true}));window.__scrollBefore=e.scrollTop});
  const before=await page.$eval('.thread-feed',e=>{window.__originalThread=e;return e.getBoundingClientRect().width});
  const clickText=async(selector,text)=>{await page.$$eval(selector,(es,text)=>{const el=es.find(e=>e.textContent.includes(text));if(!el)throw Error('missing '+text);el.click()},text)};
  await page.click('[aria-label="Whitelist"]');await page.waitForSelector('.permission-panel');
  await page.waitForFunction(()=>!document.querySelector('.permission-panel').textContent.includes('불러오는 중'));
  if(process.env.PERMISSION_SCREENSHOTS)await page.screenshot({path:'tmp/whitelist-desktop.png'});
  const shrunk=await page.$eval('.thread-feed',e=>e.getBoundingClientRect().width);assert.ok(shrunk<before,{before,shrunk});
  await clickText('.permission-panel button','규칙 추가');
  await page.type('.permission-editor label input','git status');
  await page.click('[aria-label="Whitelist 닫기"]');await page.waitForSelector('[aria-modal=true]');
  await clickText('[aria-modal=true] button','계속 편집');assert.ok(await page.$('.permission-editor'));
  fail='pending';await page.click('[aria-label="Whitelist 닫기"]');await clickText('[aria-modal=true] button','저장하고 이동');
  await page.waitForFunction(()=>document.querySelector('[role=alert]')?.textContent.includes('보관했습니다'));
  await clickText('[aria-modal=true] button','저장하고 이동');
  await page.waitForFunction(()=>document.querySelector('[role=alert]')?.textContent.includes('다른 화면'));assert.ok(await page.$('.permission-panel'));
  fail=false;await clickText('[aria-modal=true] button','계속 편집');await page.waitForSelector('.permission-conflict');await clickText('.permission-conflict button','최신 값 유지');await page.click('[aria-label="Whitelist 닫기"]');await clickText('[aria-modal=true] button','저장하고 이동');await page.waitForSelector('.permission-panel',{hidden:true});
  assert.equal(puts,3);assert.equal(rules.items.length,1);
  assert.equal(await page.$eval('.thread-feed',e=>e===window.__originalThread),true);
  assert.equal(await page.$eval('.thread-feed',e=>e.getBoundingClientRect().width),before);
  assert.equal(await page.$eval('.thread-feed',e=>e.scrollTop),await page.evaluate(()=>window.__scrollBefore));
  assert.equal(await page.$eval('.thread .reply-box textarea',e=>e.value),'보존할 초안');
  await page.click('[aria-label="Whitelist"]');await page.waitForSelector('.permission-rule');
  await clickText('.permission-panel button','규칙 추가');
  await page.evaluate(async()=>{const state=await(await fetch('/api/state')).json();const current=document.querySelector('.thread').dataset.task;window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId:state.tasks.find(t=>t.id!==current).id}}))});
  await page.waitForSelector('[aria-modal=true]');await clickText('[aria-modal=true] button','계속 편집');assert.ok(await page.$('.permission-editor'));
  await page.click('[aria-label="Whitelist 닫기"]');await clickText('[aria-modal=true] button','버리고 이동');await page.waitForSelector('.permission-panel',{hidden:true});
  await page.click('[aria-label="Whitelist"]');await clickText('.permission-panel button','규칙 추가');
  const sameTask=await page.$eval('.thread',e=>e.dataset.task);
  await page.evaluate(taskId=>window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId}})),sameTask);
  await page.waitForSelector('[aria-modal=true]');await clickText('[aria-modal=true] button','버리고 이동');
  await page.waitForSelector('.permission-panel');await page.waitForSelector('.permission-editor',{hidden:true});
  await page.click('[aria-label="Whitelist 닫기"]');await page.waitForSelector('.permission-panel',{hidden:true});
  await page.click('[aria-label="Whitelist"]');await page.waitForSelector('.permission-rule');
  const delayedResponse=page.waitForResponse(r=>r.headers()['x-fixture-delayed']==='1');holdNext=true;const started=new Promise(resolve=>{readStarted=resolve});await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await started;
  await clickText('.permission-rule button','수정');const input=await page.$('.permission-editor label input');await input.evaluate(e=>{e.focus();e.select()});await page.keyboard.press('Backspace');await input.type('git status --short');
  await clickText('.permission-body > .form-actions button','변경 저장');await page.waitForSelector('.permission-editor',{hidden:true}).catch(async()=>{throw Error(await page.$eval('.permission-panel',e=>e.textContent))});
  releaseRead();await(await delayedResponse).text();
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  assert.equal(await page.$eval('.permission-rule strong',e=>e.textContent),'git status --short');
  await page.click('[aria-label="Whitelist 닫기"]');await page.waitForSelector('.permission-panel',{hidden:true});
  // The approval ID remains pinned even when another window cancels it over SSE.
  const taskId=await page.$eval('.thread',e=>e.dataset.task);
  const approval={id:'fixture-approval',task_id:taskId,session_id:'session',tool_name:'Bash',input:{command:'git diff'},status:'pending',created_at:new Date().toISOString(),permission:{version:1,engine:'claude',method:'claude.Bash',kind:'command',lifetime:'once',supported:true,command:['git','diff'],cwd:'/work'}};
  for(const stream of streams)stream.write('data: '+JSON.stringify({source:'',message:{type:'approval',approval}})+'\n\n');
  await page.evaluate(({taskId,approvalId})=>window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId,approvalId}})),{taskId,approvalId:approval.id});
  await page.waitForSelector('.permission-editor');
  for(const stream of streams)stream.write('data: '+JSON.stringify({source:'',message:{type:'approval',approval:{...approval,status:'cancelled'}}})+'\n\n');
  await page.waitForFunction(()=>document.querySelector('.permission-panel')?.textContent.includes('요청이 종료'));
  assert.equal(await page.$eval('.permission-body > .form-actions .primary',e=>e.disabled),true);assert.equal(puts,4);
  await page.click('[aria-label="Whitelist 닫기"]');await clickText('[aria-modal=true] button','버리고 이동');await page.waitForSelector('.permission-panel',{hidden:true});
  await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
  await page.waitForSelector('[data-col="phone"] [data-post]');
  await page.tap('[data-col="phone"] [data-post]');
  const more = 'button[aria-label="스레드 더보기"]';
  await page.waitForSelector(more,{visible:true});
  await page.tap(more);
  await page.waitForSelector('.mobile-thread-menu');
  await page.tap(more);
  await page.waitForSelector('.mobile-thread-menu',{hidden:true});
  await page.focus(more);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.textContent === '권한 규칙 관리');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement?.textContent),'코드 변경 보기');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.mobile-thread-menu',{hidden:true});
  assert.equal(await page.$eval(more,button => document.activeElement === button && button.ariaExpanded === 'false'),true);
  await page.keyboard.press('Space');
  await page.waitForSelector('.mobile-thread-menu');
  await page.tap('::-p-aria(권한 규칙 관리[role="menuitem"])');
  await page.waitForSelector('.permission-panel');
  await page.$eval('.thread',async e=>{await Promise.all(e.getAnimations().map(a=>a.finished.catch(()=>{})))});
  if(process.env.PERMISSION_SCREENSHOTS)await page.screenshot({path:'tmp/whitelist-mobile.png'});
  const bounds=await page.$eval('.permission-panel',e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right,width:innerWidth}});
  assert.ok(bounds.left>=0&&bounds.right<=bounds.width,JSON.stringify(bounds));
  await page.click('[aria-label="Whitelist 닫기"]');await page.waitForSelector('.permission-panel',{hidden:true});
  await page.tap('[aria-label="스레드 더보기"]');
  await page.tap('::-p-aria(코드 변경 보기[role="menuitem"])');
  await page.waitForSelector('.code-panel',{visible:true});
  assert.deepEqual(errors,[]);
 }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
