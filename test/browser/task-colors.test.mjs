import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {taskColor} from '../../web/src/task-colors.ts';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

test('task colors stay consistent across feed, thread, reload and both themes', {timeout:45000}, async()=>{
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
    const origin=`http://127.0.0.1:${server.address().port}`;
    await page.setViewport({width:1400,height:900});
    await page.emulateMediaFeatures([{name:'prefers-color-scheme',value:'light'}]);
    await page.goto(origin,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('.group .ctx .pdot');
    const read=()=>page.$$eval('.group', groups=>groups.filter(g=>g.querySelector('.ctx .pdot')).map(g=>({
      label:g.querySelector('.pname').textContent,
      slot:g.style.getPropertyValue('--pc'),
      dot:getComputedStyle(g.querySelector('.pdot')).backgroundColor,
      stripe:getComputedStyle(g,'::after').backgroundColor,
      number:getComputedStyle(g.querySelector('.seq')).boxShadow,
    })));
    const initial=await read();
    assert.ok(initial.length>=2);

    for(const row of initial){assert.match(row.slot,/^var\(--task-\d+\)$/);assert.notEqual(row.dot,'rgba(0, 0, 0, 0)');assert.notEqual(row.number,'none');assert.equal(row.stripe,row.dot);}
    assert.equal(await page.evaluate(()=>localStorage.getItem('agent-desk.task-colors.v1')),null);
    const checkSlots=rows=>{for(const row of rows){const seq=Number(row.label.match(/#(\d+)$/)[1]);assert.equal(row.slot,taskColor(`t${seq-1}`));}};
    await page.evaluate(()=>localStorage.setItem('agent-desk.task-colors.v1',JSON.stringify([['t9',29],['t8',29]])));
    const context=await browser.createBrowserContext();
    const peer=await context.newPage();
    await peer.goto(origin,{waitUntil:'domcontentloaded'});
    await peer.waitForSelector('.group .ctx .pdot');
    checkSlots(await peer.$$eval('.group',groups=>groups.filter(g=>g.querySelector('.pname')).map(g=>({label:g.querySelector('.pname').textContent,slot:g.style.getPropertyValue('--pc')}))));
    await context.close();
    checkSlots(initial);
    await page.click('[aria-label="다크 모드로 전환"]');
    await page.waitForFunction(()=>document.documentElement.dataset.theme==='dark');
    const dark=await read();
    checkSlots(dark);
    assert.notEqual(dark[0].dot,initial[0].dot);
    await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForSelector('.group .ctx .pdot');

    checkSlots(await read());
    const chosen=(await read())[0];
    await page.click('.group .ctx');
    await page.waitForSelector('.thread-chip');
    assert.equal(await page.$eval('.thread-chip',e=>e.style.getPropertyValue('--pc')),chosen.slot);
    // All palette slots resolve to distinct, nontransparent swatches in either theme.
    for(const theme of ['light','dark']){
      const swatches=await page.evaluate(theme=>{
        document.documentElement.dataset.theme=theme;
        return Array.from({length:30},(_,i)=>{const el=document.createElement('span');el.style.background=`var(--task-${i+1})`;document.body.append(el);const color=getComputedStyle(el).backgroundColor;el.remove();return color;});
      },theme);
      assert.equal(new Set(swatches).size,30);assert.ok(swatches.every(x=>x!=='rgba(0, 0, 0, 0)'));
    }
    assert.deepEqual(errors,[]);
  }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
