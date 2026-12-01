import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

test('message links reveal old cards, preserve drafts, reject stale navigation, and keep history gaps explicit', {timeout:40000}, async () => {
  const data=interactionData(4,'short'),dist=resolve(import.meta.dirname,'../../web/dist'),requests=[];
  let afterAttempts=0;
  const event=(id,taskId='t0')=>({id,task_id:taskId,session_id:'s0',kind:'assistant',ts:'2026-11-25T00:00:00Z',payload:{text:`과거 메시지 ${id}\n\n[외부](https://example.com/path) [로컬](/tmp/report.md)`}});
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
    if(url.pathname.startsWith('/api/')){
      let body=data(url)??[];
      if(url.pathname==='/api/message-sources')body=[{sourceId:'',workspaceId:'local-workspace'}];
      if(/\/tasks\/[^/]+\/events$/.test(url.pathname)){
        requests.push(url.search);
        if(url.searchParams.has('around')){
          const id=Number(url.searchParams.get('around'));
          if(id===66){res.writeHead(404,{'content-type':'application/json'}).end(JSON.stringify({error:'삭제된 메시지입니다'}));return;}
          if(id===77)await new Promise(resolve=>setTimeout(resolve,300));
          body={events:[event(id,url.pathname.split('/')[3])],more:false,newer:true};
        }else if(url.searchParams.has('after') && ++afterAttempts===1){res.writeHead(503,{'content-type':'application/json'}).end(JSON.stringify({error:'다음 기록 일시 오류'}));return;}
        else if(url.searchParams.has('after'))body={events:[event(Number(url.searchParams.get('after'))+1)],more:false,incremental:true};
        else body={events:[event(9000)],more:false};
      }
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  try{
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
    const page=await browser.newPage();page.setDefaultTimeout(7000);
    const origin=`http://127.0.0.1:${server.address().port}`;
    const link=id=>`${origin}/?message=1&source=local-workspace&task=t0&event=${id}`;
    await page.goto(link(42),{waitUntil:'domcontentloaded'});
    await page.waitForSelector('.thread-content [data-post="42"].flash');
    assert.ok(!requests.some(query=>new URLSearchParams(query).has('since')));
    await page.waitForSelector('.reply-box textarea');
    await page.type('.reply-box textarea','보존할 초안');
    const external=await page.$eval('.thread-content a[href="https://example.com/path"]',el=>({target:el.target,href:el.href}));
    assert.equal(external.target,'_blank');
    assert.ok(await page.$('.thread-content .local-link, .thread-content .document-link'));
    await page.waitForSelector('.thread-content button[aria-label="메시지 웹 링크 복사"]');
    await page.evaluate(()=>{Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{throw Error('denied');}}});document.execCommand=()=>false;});
    await page.click('.thread-content button[aria-label="메시지 웹 링크 복사"]');
    await page.waitForSelector('input[aria-label="복사할 메시지 링크"]');
    const copied=await page.$eval('input[aria-label="복사할 메시지 링크"]',el=>el.value);
    assert.equal(new URL(copied).searchParams.get('source'),'local-workspace');
    assert.equal(new URL(copied).searchParams.get('event'),'42');
    await page.evaluate(()=>document.querySelector('[role="dialog"] button').click());
    await page.evaluate(()=>[...document.querySelectorAll('.thread-content button')].find(el=>el.textContent==='다음 기록 더 보기').click());
    await page.waitForFunction(()=>document.body.textContent.includes('다음 기록 일시 오류'));
    await page.evaluate(()=>[...document.querySelectorAll('.thread-content button')].find(el=>el.textContent==='다음 기록 더 보기').click());
    await page.waitForSelector('.thread-content [data-post="43"]');
    assert.ok(requests.some(query=>query==='?after=42'));
    await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-message-open',{detail:href})),link(66));
    await page.waitForFunction(()=>document.body.textContent.includes('삭제된 메시지입니다'));
    assert.ok(await page.$('.thread-content [data-post="42"]'));
    await page.evaluate(([first,second])=>{window.dispatchEvent(new CustomEvent('desk-message-open',{detail:first}));setTimeout(()=>window.dispatchEvent(new CustomEvent('desk-message-open',{detail:second})),25);},[link(77),link(88)]);
    await page.waitForSelector('.thread-content [data-post="88"]');
    await new Promise(resolve=>setTimeout(resolve,400));
    assert.equal(await page.$('.thread-content [data-post="77"]'),null);
    assert.equal(await page.$eval('.reply-box textarea',el=>el.value),'보존할 초안');
    await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-message-open',{detail:href})),link(99).replace('task=t0','task=t1'));
    await page.waitForSelector('.thread-content [data-post="99"]');
    await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-message-open',{detail:href})),link(88));
    await page.waitForSelector('.thread-content [data-post="88"]');
    assert.equal(await page.$eval('.reply-box textarea',el=>el.value),'보존할 초안');
    await page.evaluate(()=>[...document.querySelectorAll('.thread-content button')].find(el=>el.textContent==='최신으로').click());
    await page.waitForSelector('.thread-content [data-post="9000"]');
  }finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
