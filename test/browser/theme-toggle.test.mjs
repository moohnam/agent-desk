import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

test('theme toggle follows the system until selected and synchronizes saved choices', {timeout:45000}, async()=>{
  const data=interactionData(3,'short'),dist=resolve(import.meta.dirname,'../../web/dist');
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
    if(url.pathname.startsWith('/api/')){res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(data(url)??[]));return;}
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
    const errors=[];page.on('pageerror',e=>errors.push(String(e)));
    const system=async value=>page.emulateMediaFeatures([{name:'prefers-color-scheme',value}]);
    const theme=async value=>{
      await page.waitForFunction(value=>document.documentElement.dataset.theme===value,{polling:'mutation'},value);
      const colors=await page.evaluate(()=>{const s=getComputedStyle(document.documentElement);return ['--bg','--col','--accent','--mono'].map(k=>s.getPropertyValue(k).trim())});
      assert.deepEqual(colors.slice(0,3).map(c=>c.toLowerCase().replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/, '#$1$1$2$2$3$3')),value==='dark'?['#181724','#1f1d2e','#c4a7e7']:['#eef0f3','#ffffff','#4f46e5']);
      assert.equal(colors[3].includes('D2Coding'),value==='dark');
    };
    const origin=`http://127.0.0.1:${server.address().port}`;
    await system('dark');await page.goto(origin,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('[aria-label="라이트 모드로 전환"]');await theme('dark');
    assert.equal(await page.$eval('[aria-label="알림"]',e=>e.nextElementSibling.getAttribute('aria-label')),'라이트 모드로 전환');
    await system('light');await theme('light');
    await page.focus('[aria-label="다크 모드로 전환"]');
    await page.keyboard.press('Enter');await theme('dark');
    await page.reload({waitUntil:'domcontentloaded'});await theme('dark');
    await page.waitForSelector('[aria-label="라이트 모드로 전환"]');
    await page.focus('[aria-label="라이트 모드로 전환"]');
    await page.keyboard.press('Space');await theme('light');
    await system('dark');await theme('light');
    const peer=await browser.newPage();peer.setDefaultTimeout(6000);
    await peer.goto(origin,{waitUntil:'domcontentloaded'});
    await peer.waitForSelector('[aria-label="다크 모드로 전환"]');
    await peer.click('[aria-label="다크 모드로 전환"]');await theme('dark');
    await page.waitForSelector('[aria-label="라이트 모드로 전환"]');
    await peer.evaluate(()=>localStorage.removeItem('agent-desk.theme'));
    await page.bringToFront();
    await system('light');await theme('light');
    await page.focus('[aria-label="다크 모드로 전환"]');
    await page.keyboard.press(';');await page.waitForSelector('.finder-list li.on');
    const title=await page.$eval('.finder-list li.on .t',e=>e.textContent);
    await page.locator('.finder input').fill(title.slice(0,1));
    await page.waitForSelector('.finder-list li.on .t b');
    const selectionColors=()=>page.$eval('.finder-list li.on',e=>{
      const s=getComputedStyle(e);return {background:s.backgroundColor,text:s.color,match:getComputedStyle(e.querySelector('.t b')).color};
    });
    assert.deepEqual(await selectionColors(),{background:'rgb(79, 70, 229)',text:'rgb(255, 255, 255)',match:'rgb(255, 255, 255)'});
    await system('dark');await theme('dark');
    assert.equal((await selectionColors()).background,'rgb(47, 44, 64)');
    assert.equal((await selectionColors()).text,'rgb(224, 222, 244)');
    await system('light');await theme('light');
    assert.equal((await selectionColors()).background,'rgb(79, 70, 229)');
    await page.keyboard.press('Escape');
    await page.setViewport({width:390,height:844});await page.waitForSelector('.deck.phone');
    const bounds=await page.$eval('[aria-label="다크 모드로 전환"]',e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right};});
    assert.ok(bounds.left>=0&&bounds.right<=390,JSON.stringify(bounds));
    assert.deepEqual(errors,[]);
  }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
