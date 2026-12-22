import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

test('topbar exposes active filters, connection failures and invalid compose input', {timeout:45000}, async()=>{
  const data=interactionData(3,'short'),dist=resolve(import.meta.dirname,'../../web/dist');
  let empty=false;
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
    if(url.pathname.startsWith('/api/')){res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(empty&&url.pathname==='/api/state'?{...data(url),tasks:[],projects:[]}:empty&&url.pathname==='/api/feed'?[]:url.pathname==='/api/updates'?{phase:'idle',targets:[]}:url.pathname==='/api/state'?{...data(url),runner:{connected:false,problem:'authentication'}}:data(url)??[]));return;}
    try{
      const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);
      if(!file.startsWith(dist+sep))throw Error();
      res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));
    }catch{res.writeHead(404).end();}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
  try{
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:process.platform==='linux'?['--no-sandbox']:[]});
    const page=await browser.newPage();page.setDefaultTimeout(6000);
    const errors=[];page.on('pageerror',e=>{errors.push(String(e));console.error(String(e));});
    const origin=`http://127.0.0.1:${server.address().port}`;
    await page.evaluateOnNewDocument(()=>{localStorage.setItem('agent-desk.location','local');localStorage.setItem('agent-desk.editor-mode','emacs');});
    await page.goto(origin,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('[aria-label="실행 위치 필터"][aria-pressed="true"]');
    await page.waitForFunction(()=>document.querySelector('.runner-warn')?.textContent.includes('연결 토큰 설정'));
    await page.click('.runner-warn button');
    await page.waitForSelector('[role="dialog"]');
    await page.keyboard.press('Escape');
    await page.keyboard.press('i');
    await page.waitForSelector('.compose textarea');
    await page.focus('.compose textarea');
    await page.keyboard.down('Control');await page.keyboard.press('Enter');await page.keyboard.up('Control');
    await page.waitForSelector('.compose [role="alert"]');
    assert.ok((await page.$eval('.compose [role="alert"]',e=>e.textContent)).trim());
    await page.keyboard.press('Escape');
    await page.setViewport({width:390,height:844});
    await page.click('[aria-label="검색 열기"]');
    await page.waitForSelector('.search-float:not([aria-hidden="true"]) input');
    const bounds=await page.$eval('[aria-label="검색 열기"]',e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right};});
    assert.ok(bounds.left>=0&&bounds.right<=390,JSON.stringify(bounds));
    await page.type('[aria-label="검색어"]','측정');
    await page.waitForSelector('.search-float .group .ctx');
    await page.click('.search-float .group .ctx');
    await page.waitForSelector('.thread-title-button');
    await page.click('.thread-title-button');
    assert.equal(await page.$('.thread-title-input'),null);
    await page.click('.thread-title-button',{count:2});
    await page.waitForSelector('.thread-title-input');
    await page.keyboard.press('Escape');
    for(const key of ['Enter','Space']) {
      await page.focus('.thread-title-button');await page.keyboard.press(key);
      await page.waitForSelector('.thread-title-input');await page.keyboard.press('Escape');
    }
    await page.focus('.thread .feed');
    await page.keyboard.down('Shift');await page.keyboard.press('R');await page.keyboard.up('Shift');
    await page.waitForSelector('.thread-title-input');await page.keyboard.press('Escape');
    await page.click('[aria-label="스레드 닫기"]');
    await page.click('[aria-label="검색 닫기"]');
    await page.waitForSelector('.search-float',{hidden:true});
    await page.setOfflineMode(true);
    server.closeAllConnections();
    await page.waitForFunction(()=>document.querySelector('.runner-warn')?.textContent.includes('허브 연결이 끊겼습니다'));
    empty=true;
    await page.setOfflineMode(false);
    const clean=await browser.createBrowserContext();
    const first=await clean.newPage();
    await first.goto(origin,{waitUntil:'domcontentloaded'});
    await first.waitForSelector('.empty button');
    await first.click('.empty button');
    await first.waitForSelector('.compose textarea');
    await clean.close();
    assert.deepEqual(errors,[]);
  }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
