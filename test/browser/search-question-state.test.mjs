import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';
import {Store} from '../../hub/src/db.ts';
import {Hub} from '../../hub/src/hub.ts';
import {workspaceApi} from '../../hub/src/workspace-api.ts';

test('search shows answered questions as answered, also after a live answer',{timeout:45000},async()=>{
  const data=interactionData(1,'short'),dist=resolve(import.meta.dirname,'../../web/dist');
  const hub=new Hub(new Store(':memory:'),{runner:()=>({connected:false,id:'fake',engines:new Set(),has:()=>false,handle(){}})});
  const task=hub.external.attachExternal({title:'작업',summary:'시작',cwd:process.cwd(),engine:'codex'}),session=hub.store.latestSession(task.id).id;
  const add=(kind,payload)=>hub.store.addEvent(session,task.id,kind,payload);
  const chosen=hub.external.ask(task.id,'배포 대상을 골라 주세요');hub.external.answerQuestion(chosen.id,'스테이징');
  const dropped=hub.external.ask(task.id,'배포 담당을 골라 주세요');
  add('question',{questionId:dropped.id,text:dropped.text,decision:'cancelled'});hub.store.setQuestionStatus(dropped.id,'cancelled');
  const settled=add('assistant',{text:'배포 시점은?',questions:[{title:'시점',options:['내일','모레']}]});
  add('user',{text:'내일',async_question_id:settled.id});
  const open=add('assistant',{text:'배포 방식은?',questions:[{title:'방식',options:['무중단','점검']}]});
  const api=url=>workspaceApi(hub,'GET',new URL(url.pathname.slice(4)+url.search,'http://workspace')).body;
  const streams=[];
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');streams.push(res);return;}
    if(url.pathname.startsWith('/api/')){
      let body=data(url)??[];
      if(url.pathname==='/api/state')body={...body,projects:hub.store.listProjects(),tasks:[hub.taskView(hub.store.getTask(task.id))],questions:hub.store.pendingQuestions()};
      else if(url.pathname==='/api/feed'||url.pathname==='/api/feed/count')body=api(url);
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
  try{
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:process.platform==='linux'?['--no-sandbox']:[]});
    const page=await browser.newPage();page.setDefaultTimeout(8000);const errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.setViewport({width:1440,height:1400});
    const cards=()=>page.$$eval('.column',cols=>{
      const col=cols.find(c=>/검색/.test(c.querySelector('header,.col-head')?.textContent??''))??cols.at(-1);
      return [...col.querySelectorAll('[data-post]')].map(el=>[Number(el.dataset.post),el.querySelector('.resolution')?.textContent??'']);
    });
    for(const query of ['배포','배포 #kind:question #kind:assistant']){
      await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
      await page.waitForSelector('[data-post]');await page.keyboard.press('/');
      await page.waitForSelector('[aria-label="검색어"]');await page.type('[aria-label="검색어"]',query);
      await page.waitForFunction(()=>document.querySelectorAll('.async').length>=2);
      await new Promise(r=>setTimeout(r,600));
      const shown=new Map(await cards());
      assert.equal(shown.size,4,JSON.stringify([...shown]));
      assert.deepEqual([...shown.values()].sort(),['','✓ 답함: 스테이징','답함','취소됨'].sort());
      assert.equal(shown.get(open.id),'');
    }
    const answer=add('user',{text:'무중단',async_question_id:open.id});
    for(const stream of streams)stream.write(`data: ${JSON.stringify({source:'',message:{type:'event',event:answer}})}\n\n`);
    await page.waitForFunction(id=>[...document.querySelectorAll(`[data-post="${id}"]`)].every(el=>el.querySelector('.resolution')?.textContent==='답함'),{},open.id);
    assert.equal((await cards()).length,4,'the answer is not a result of its own');
    assert.deepEqual(errors,[]);
  }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));hub.dispose();hub.store.database.close();}
});
