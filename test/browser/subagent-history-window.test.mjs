import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {subagentData} from '../../perf-bench/subagent-data.mjs';

test('compact history fills a tall viewport and stops before the full status list', {timeout:30_000}, async t=>{
  const data=subagentData(4,'short',{agents:0,commands:0,steps:0}),dist=resolve(import.meta.dirname,'../../web/dist');
  const list=Array.from({length:300},(_,index)=>({
    id:'a'+index,session_id:'s0',task_id:'t0',type:'local_agent',description:'한 줄 종료 상태 '+index,
    status:'completed',detailed:true,created_at:'2026-01-01T00:00:00Z',
    updated_at:new Date(Date.UTC(2026,0,1)+index*1000).toISOString(),
  }));
  const streams=new Set(),requests={history:0,bodies:0};
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://fixture');
    if(url.pathname==='/api/streams'){
      res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');
      streams.add(res);req.on('close',()=>streams.delete(res));return;
    }
    if(url.pathname.startsWith('/api/')){
      let body=data(url)??[];
      if(url.pathname==='/api/tasks/t0/subagents'){
        if(url.searchParams.has('bodies'))requests.bodies++;
        body=list;
      }
      if(url.pathname==='/api/tasks/t0/subagents/history'){requests.history++;body={events:[],more:false};}
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try{
      const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);
      if(!file.startsWith(dist+sep))throw Error();
      res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));
    }catch{res.writeHead(404).end();}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  let browser;
  try{
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
    const page=await browser.newPage();page.setDefaultTimeout(6000);await page.setViewport({width:1600,height:2400});
    await page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.columns.v2',JSON.stringify([{id:'c0',title:'히스토리 검증',filter:{taskIds:['t0']}}])));
    await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('section[data-col="c0"] [data-post]');await page.click('section[data-col="c0"] [data-post]');
    await page.waitForSelector('[aria-label="서브 에이전트 창"]');await page.click('[aria-label="서브 에이전트 창"]');
    const column='[data-column="history"]',feed=column+' .sa-feed',cards=column+' [data-history-key]';
    const filled=()=>page.waitForFunction(selector=>{
      const f=document.querySelector(selector);return f&&f.scrollHeight>f.clientHeight+160;
    },{},feed);
    const count=()=>page.$$eval(cards,rows=>rows.length);
    await filled();
    const initial=await count();
    assert.ok(initial>8&&initial<150,`initial compact cards: ${initial}`);
    assert.equal(await page.$eval(cards,row=>row.dataset.historyKey),'s0/a299/status');
    assert.equal(await page.$$eval(column+' .post',rows=>rows.length),0,'status-only records remain compact');
    await new Promise(r=>setTimeout(r,350));assert.equal(await count(),initial,'idle never drains the remaining status index');
    await page.setViewport({width:1600,height:3200});
    await page.waitForFunction(({cards,initial})=>document.querySelectorAll(cards).length>initial,{}, {cards,initial});
    await filled();
    const resized=await count();assert.ok(resized<150,`resized compact cards: ${resized}`);
    t.diagnostic(`한 줄 상태 300개 중 높이 2400px에서 ${initial}개, 3200px에서 ${resized}개를 표시했습니다.`);
    await new Promise(r=>setTimeout(r,350));assert.equal(await count(),resized,'resize filling stops with a small viewport margin');
    await page.$eval(column,e=>e.dispatchEvent(new MouseEvent('mousedown',{bubbles:true})));
    await page.keyboard.press('G');
    await page.waitForSelector(column+' [data-history-key="s0/a0/status"] .sa-history-line.selected');
    await new Promise(r=>setTimeout(r,350));assert.ok(await count()<=resized+1,'a far keyboard jump does not fill its gap');
    await page.keyboard.press('g');await page.keyboard.press('g');
    await page.waitForSelector(column+' [data-history-key="s0/a299/status"] .sa-history-line.selected');
    await page.$eval(feed,f=>{f.scrollTop=f.scrollHeight;});
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    assert.ok(await count()<150,'scrolling adds a bounded next batch');
    assert.equal(requests.bodies,0,'compact status records do not fetch absent bodies');
    assert.equal(requests.history,1,'viewport filling never walks server pages');
  }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
