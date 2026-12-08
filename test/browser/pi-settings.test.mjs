import {chooseSelect} from './select-control.mjs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

test('Pi models are selected and refreshed in settings without model tags', {timeout:30000}, async()=>{
 const data=interactionData(3,'short'),dist=resolve(import.meta.dirname,'../../web/dist');
 let refreshed=false,saved,settings={...data(new URL('http://x/api/settings')),pi:{model:null,effort:null}};
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
  if(url.pathname.startsWith('/api/')){
   let body=data(url)??[];
   if(url.pathname==='/api/updates')body={...body,targets:[]};
   if(url.pathname==='/api/settings'){
    if(req.method==='PUT'){let text='';for await(const chunk of req)text+=chunk;saved=JSON.parse(text);settings=saved;}
    body=settings;
   }
   if(url.pathname==='/api/models'){
    if(url.searchParams.get('refresh')==='1')refreshed=true;
    const at=refreshed?'2026-11-30T01:00:01Z':'2026-11-30T01:00:00Z';
    const models=[{id:'lmstudio/small',label:'Small',efforts:[]},...(refreshed?[{id:'lmstudio/new-model',label:'New model',efforts:[]}]:[])];
    body=[{runnerId:'local',label:'Mac',connected:true,supported:true,catalogs:Object.fromEntries(['claude','codex','agy','pi'].map(engine=>[engine,{engine,models:engine==='pi'?models:[],checkedAt:at,updatedAt:at}]))}];
   }
   if(url.pathname==='/api/runner-usage')body=url.searchParams.has('engine')?{status:'unsupported'}:[];
   res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
  }
  try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.on('pageerror',e=>console.error(e));page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:1000});
  await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
  await page.waitForSelector('.settings-button');await page.click('.settings-button');await page.waitForSelector('.settings-nav button:nth-child(2)');await page.click('.settings-nav button:nth-child(2)');await page.$eval('.settings-content[aria-label="에이전트 실행"] .settings-row',b=>b.click());
  const select='select[aria-label="Pi · LM Studio 기본 모델"]';
  await page.waitForSelector(select+' option[value="model:pi:lmstudio/small"]');
  await chooseSelect(page,select,'model:pi:lmstudio/small');
  await page.$$eval('button',buttons=>buttons.find(b=>b.textContent==='LM Studio 모델 새로고침').click());
  await page.waitForSelector(select+' option[value="model:pi:lmstudio/new-model"]');
  assert.equal(await page.$eval(select,e=>e.value),'model:pi:lmstudio/small','refresh preserves the selected model');
  await chooseSelect(page,select,'model:pi:lmstudio/new-model');
  await page.$eval('.model-dialog-form',form=>form.requestSubmit());
  await page.waitForFunction(()=>document.querySelector('.model-dialog-footer')?.textContent.includes('저장했습니다'));
  assert.equal(saved.pi.model,'model:pi:lmstudio/new-model');assert.equal(refreshed,true);
 }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
