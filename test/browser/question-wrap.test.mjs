import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

const longURL='https://example.invalid/auth?value='+'abcdefghij'.repeat(35);
const longWord='LongUnbrokenText'.repeat(25);
test('question titles, option labels and descriptions wrap without changing answers', {timeout:45000}, async()=>{
  const data=interactionData(2,'short'),dist=resolve(import.meta.dirname,'../../web/dist');
  const questions=[{question:longURL,options:[{label:longURL,description:longWord},{label:'짧은 선택지'}]}];
  const events=[
    {id:101,task_id:'t0',kind:'approval',ts:'2026-01-02T00:00:00Z',payload:{approvalId:'wrap',toolName:'AskUserQuestion',decision:'pending',input:{questions}}},
    {id:102,task_id:'t0',kind:'assistant',ts:'2026-01-03T00:00:00Z',payload:{text:'비동기 질문',questions:[{title:longURL,options:[longWord,'짧은 선택지']},{title:'두 번째 질문',options:['예','아니요']}]}}
  ];
  const mutations=[];let settled=false;
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
    if(url.pathname.startsWith('/api/')){
      let body=data(url)??[];
      if(req.method==='POST'){let raw='';for await(const chunk of req)raw+=chunk;mutations.push({path:url.pathname,body:JSON.parse(raw||'{}')});body={ok:true,answered:true,task_id:"t0"};if(url.pathname==='/api/approvals/wrap'){settled=true;events.push({...events[0],id:103,ts:'2026-01-04T00:00:00Z',payload:{...events[0].payload,decision:'allowed',answers:mutations.at(-1).body.answers}});}}
      else if(url.pathname==='/api/state')body={...body,tasks:[{...body.tasks[0],last_event:events[1],pending_asks:[{event_id:102,text:'비동기 질문',questions:events[1].payload.questions}]}],approvals:settled?[]:[{id:'wrap',task_id:'t0',session_id:'s0',tool_name:'AskUserQuestion',input:{questions},status:'pending',created_at:events[0].ts}]};
      else if(url.pathname==='/api/feed')body=events;
      else if(url.pathname==='/api/feed/count')body={posts:2,tasks:1};
      else if(url.pathname.endsWith('/events'))body={events,more:false};
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
  try{
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:process.platform==='linux'?['--no-sandbox']:[]});
    const page=await browser.newPage();page.setDefaultTimeout(5000);const errors=[];page.on('pageerror',e=>errors.push(e.message));
    for(const width of [1440,390]){
      await page.setViewport({width,height:900});await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
      await page.waitForSelector('.ask-card.async .ask-opt');await page.waitForSelector('.question-card .ask-opt');
      const bounds=await page.$$eval('.ask-card',cards=>cards.map(card=>({width:card.clientWidth,scroll:card.scrollWidth,children:[...card.querySelectorAll('.ask-opt,.ask-title,.ask-q')].map(el=>{const r=el.getBoundingClientRect(),p=card.getBoundingClientRect();return {left:r.left-p.left,right:r.right-p.right,width:el.clientWidth,scroll:el.scrollWidth}})})));
      for(const card of bounds){assert.ok(card.scroll<=card.width+1,JSON.stringify({width,card}));for(const el of card.children){assert.ok(el.left>=-1&&el.right<=1&&el.scroll<=el.width+1,JSON.stringify({width,el}));}}
      assert.equal(await page.$eval('.question-card .ask-opt b',el=>el.textContent),longURL);
      assert.equal(await page.$eval('.question-card .desc',el=>el.textContent),longWord);
    }
    await page.setViewport({width:390,height:6000});
    await page.waitForSelector('.question-card .ask-opt');
    await page.click('.question-card .ask-opt');
    await page.waitForSelector('.question-card .ask-opt[aria-checked="true"]');
    if(await page.$('[aria-label="응답 대기 접기"]'))await page.click('[aria-label="응답 대기 접기"]');
    await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/approvals/wrap')&&r.request().method()==='POST'),page.click('.question-card .yes')]);
    await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>document.querySelector('.question-card')?.classList.contains('resolved'));
    assert.equal(mutations.length,1);assert.equal(mutations[0].body.answers[longURL],longURL);
    const result=await page.$eval('.question-card',el=>({width:el.clientWidth,scroll:el.scrollWidth,text:el.textContent}));
    assert.ok(result.scroll<=result.width+1);
    assert.equal(await page.$eval('.question-card .resolution.ok',el=>el.textContent),`✓ ${longURL}`);
    await page.click('.async .ask-q:first-child .ask-opt');
    await page.click('.async .ask-q:nth-child(2) .ask-opt');
    await page.click('.async .yes');
    await page.waitForSelector('.async > .resolution');
    assert.equal(mutations.length,2);assert.ok(mutations[1].body.text.includes(longWord));
    const asyncResult=await page.$eval('.async',el=>({width:el.clientWidth,scroll:el.scrollWidth}));
    assert.ok(asyncResult.scroll<=asyncResult.width+1);
    events[1].payload.questions=[{title:'단일 비동기 질문',options:[longWord,'짧은 선택지']}];
    await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForSelector('.async .ask-opt:not(:disabled)');
    await page.click('.async .ask-opt');
    await page.waitForSelector('.async > .resolution');
    assert.equal(mutations.length,3);assert.equal(mutations[2].body.text,longWord);
    const single=await page.$eval('.async > .resolution',el=>({width:el.clientWidth,scroll:el.scrollWidth,text:el.textContent}));
    assert.equal(single.text,`“${longWord}” 보냄`);assert.ok(single.scroll<=single.width+1);
    assert.deepEqual(errors,[]);
  }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
