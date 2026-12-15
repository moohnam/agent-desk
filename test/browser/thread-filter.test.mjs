import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

test('스레드 내용 필터의 키보드·선택·빈 결과·터치 회귀', {timeout:30000}, async () => {
  const data=interactionData(4,'short'),dist=resolve(import.meta.dirname,'../../web/dist');
  data.data[9]=[
    {id:901,task_id:'t9',session_id:'s',kind:'user',ts:'2026-11-25',payload:{text:'내 질문'}},
    {id:902,task_id:'t9',session_id:'s',kind:'assistant',ts:'2026-11-25',payload:{text:'일반 답변'}},
    {id:903,task_id:'t9',session_id:'s',kind:'assistant',ts:'2026-11-25',payload:{text:'일반 답변 2'}},
  ];
  let earlierRequests=0;
  const earlier=[
    {id:898,task_id:'t9',session_id:'s',kind:'assistant',ts:'2026-11-24',payload:{text:'[첨부 문서](/benchmark/report.pdf)'}},
    {id:899,task_id:'t9',session_id:'s',kind:'tool',ts:'2026-11-24',payload:{name:'Edit',toolUseId:'edit',input:{file_path:'/benchmark/a.ts'}}},
    {id:900,task_id:'t9',session_id:'s',kind:'tool_result',ts:'2026-11-24',payload:{toolUseId:'edit',isError:false,text:'수정 완료'}},
  ];
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
    if(url.pathname.startsWith('/api/')){
      let body=data(url)??[];
      if(url.pathname.endsWith('/account-profiles'))body={requestId:'profiles-test'};
      if(url.pathname==='/api/account-profiles/profiles-test')body={requestId:'profiles-test',view:{profiles:[],defaultId:null,selectedId:null}};
      if(url.pathname==='/api/state') body={...body,tasks:body.tasks.map(t=>({...t,runner_id:'test-runner',runner_connected:false,source:'app'}))};
      if(/\/tasks\/[^/]+\/events$/.test(url.pathname)){const older=url.searchParams.has('before');if(older)earlierRequests++;body={events:older?earlier:data.data[9],more:!older};}
      if(url.pathname==='/api/runner-usage')body=url.searchParams.has('engine')?{status:'offline',value:{engine:'claude',plan:null,fetchedAt:'2026-11-25T00:00:00Z',windows:[{label:'5시간',usedPercent:20,resetsAt:'2026-11-25T05:00:00Z',applicability:'all'},{label:'주간',usedPercent:65,resetsAt:null,applicability:'all'},{label:'Opus',usedPercent:99,resetsAt:null,applicability:'opus'},...Array.from({length:20},(_,i)=>({label:`추가 ${i}`,usedPercent:1,resetsAt:null,applicability:'all'}))]}}:[{id:'local',runnerId:'test-runner',label:'test'}];
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try {const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();const bytes=await readFile(file);res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(bytes);}catch{res.writeHead(404).end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  try {
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
    const page=await browser.newPage();page.setDefaultTimeout(5000);
    await page.setViewport({width:1200,height:900});
    await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('[data-post]');await page.keyboard.press('r');
    await page.waitForSelector('.thread-filter');
    await page.waitForSelector('.thread-content > article[data-post="901"]');
    assert.ok(await page.$('.thread-head .meta [title^="러너 ID"] + .thread-filter'));
    assert.equal(await page.$('.thread-filter [role=status]'),null);
    assert.deepEqual(await page.$$eval('.thread-filter option',options=>options.map(o=>o.textContent)),['전체','내 질문','첨부 자료']);
    await page.$eval('.thread-feed',e=>e.focus());
    await page.keyboard.press('?');
    await page.waitForSelector('.shortcut-help');
    const shortcuts=await page.$$eval('.shortcut-help .keys>div',rows=>rows.filter(r=>r.textContent.includes('스레드 내용 필터')).map(r=>[r.querySelector('kbd').textContent,r.querySelector('dd').textContent]));
    assert.deepEqual(shortcuts.map(([key])=>key),["'","Shift+'"]);
    assert.match(shortcuts[0][1],/다음.*전체 → 내 질문 → 첨부 자료/);
    assert.match(shortcuts[1][1],/이전.*역순/);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.shortcut-help',{hidden:true});
    await page.focus('.reply-box textarea');
    await page.keyboard.press("'");
    assert.equal(await page.$eval('.reply-box textarea',e=>e.value),"'");
    assert.equal(await page.$eval('.thread-filter select',e=>e.value),'all');
    await page.keyboard.press('Escape');
    await page.keyboard.press("'");
    await page.waitForFunction(()=>document.querySelector('.thread-filter select')?.value==='user');
    assert.equal(await page.$eval('.thread-filter [role=status]',e=>e.textContent),'1/3');
    assert.deepEqual(await page.$$eval('.thread-content > article',es=>es.map(e=>Number(e.dataset.post))),[901]);
    await page.keyboard.press('j');
    assert.equal(await page.$eval('.thread-content > article.selected',e=>e.dataset.post),'901');
    await page.keyboard.press("'");
    await page.waitForFunction(()=>document.querySelector('.thread-filter select')?.value==='attachments');
    assert.equal(await page.$$eval('.thread-content > article',es=>es.length),0);
    assert.match(await page.$eval('.thread-content .empty',e=>e.textContent),/조건에 맞는 글/);
    assert.equal(earlierRequests,0,'빈 필터는 과거 대화를 자동 요청하지 않는다');
    await page.click('.thread-content .older-posts button');
    await page.waitForSelector('.thread-content > article[data-post="898"]');
    assert.equal(earlierRequests,1);
    assert.deepEqual(await page.$$eval('.thread-content > article',es=>es.map(e=>Number(e.dataset.post))),[898]);
    await page.$eval('.thread-feed',e=>e.focus());
    await page.keyboard.down('Shift');await page.keyboard.press('Quote');await page.keyboard.up('Shift');
    await page.waitForFunction(()=>document.querySelector('.thread-filter select')?.value==='user');
    await page.evaluate(()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:"'",code:'Quote',repeat:true,bubbles:true})));
    assert.equal(await page.$eval('.thread-filter select',e=>e.value),'user');
    await page.click('.thread-filter [data-desk-select]');
    await page.click('[role=option][data-value=all]');
    await page.waitForFunction(()=>document.querySelectorAll('.thread-content > article').length===4);
    await mkdir(resolve(import.meta.dirname,'../../tmp'),{recursive:true});
    await page.screenshot({path:resolve(import.meta.dirname,'../../tmp/thread-filter-desktop.png')});
    await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
    await page.waitForSelector('[data-post]');await page.keyboard.press('r');
    await page.waitForSelector('.thread-content > article[data-post="901"]');
    await page.tap('.thread-filter [data-desk-select]');await page.tap('[role=option][data-value=user]');
    await page.waitForFunction(()=>document.querySelectorAll('.thread-content > article').length===1);
    await page.screenshot({path:resolve(import.meta.dirname,'../../tmp/thread-filter-mobile.png')});
    await page.close();
  } finally {await browser?.close();server.closeAllConnections();await new Promise(ok=>server.close(ok));}
});
