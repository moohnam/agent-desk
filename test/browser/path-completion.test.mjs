import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,extname,sep,join} from 'node:path';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';
import {SharedRuntime} from '../../hub/src/runner/shared-runtime.ts';
import {workspaceApi} from '../../hub/src/workspace-api.ts';

test('composer completes project folders and body paths using the runner filesystem', {timeout:45000},async()=>{
 const root=mkdtempSync(join(tmpdir(),'ad-path-ui-'));
 mkdirSync(join(root,'source'));writeFileSync(join(root,'source','hello world.ts'),'x');writeFileSync(join(root,'source','hello.ts'),'x');
 mkdirSync(join(root,'worktree'));writeFileSync(join(root,'worktree','only-here.ts'),'x');
 const runtime=new SharedRuntime(join(root,'runtime'),'test@paths',{autoStart:false});runtime.exchange();
 const timer=setInterval(()=>runtime.exchange(),10);
 const data=interactionData(2,'short'),dist=resolve(import.meta.dirname,'../../web/dist'),requests=[];
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
  if(url.pathname.startsWith('/api/path-completions')){
   try{
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=raw?JSON.parse(raw):{};if(req.method==='POST')requests.push(body);
    const result=workspaceApi(runtime.hub,req.method,new URL(url.pathname.slice(4),'http://fixture'),body);
    res.writeHead(result.status,{'content-type':'application/json'}).end(JSON.stringify(result.body));
   }catch(e){res.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify({error:e.message}));}return;
  }
  if(url.pathname.startsWith('/api/')){
   let body=data(url)??[];
   if(url.pathname==='/api/state')body={...body,projects:body.projects.map(p=>({...p,root_path:root})),tasks:body.tasks.map(t=>({...t,cwd:join(root,'worktree'),runner_id:runtime.runnerId}))};
   res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
  }
  try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:process.platform==='linux'?['--no-sandbox']:[]});
  const page=await browser.newPage();page.setDefaultTimeout(8000);
  await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
  await page.waitForSelector('[aria-label="새 작업"]');await page.click('[aria-label="새 작업"]');await page.waitForSelector('.compose textarea');
  const fill=async text=>{await page.$eval('.compose textarea',(el,text)=>{const set=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;set.call(el,text);el.setSelectionRange(text.length,text.length);el.dispatchEvent(new Event('input',{bubbles:true}));},text);await page.focus('.compose textarea');};
  const options=async label=>page.waitForFunction(label=>[...document.querySelectorAll('.compose [role=option]')].some(e=>e.textContent.includes(label)),{},label);
  await fill(`@새프로젝트:${root}/sou`);await options('source/');await page.keyboard.press('Tab');
  assert.equal(await page.$eval('.compose textarea',e=>e.value),`@새프로젝트:${root}/source/`);
  assert.equal(requests[0].directoriesOnly,true);
  await fill('@측정 #new 수정 ./source/hello');await options('hello world.ts');
  await page.$$eval('.compose [role=option]',els=>els.find(e=>e.textContent.includes('hello world.ts')).click());
  assert.equal(await page.$eval('.compose textarea',e=>e.value),'@측정 #new 수정 "./source/hello world.ts" ');
  await fill('@측정 #new 수정 source/hel');await options('hello.ts');
  await page.keyboard.press('Escape');assert.equal(await page.$('.compose [role=listbox]'),null);
  await fill('@측정 수정 ./only');await options('only-here.ts');
  assert.ok(requests.some(r=>r.directory===join(root,'worktree')+'/./'));
  await fill(`@새프로젝트:test@paths:${root}/sou`);await options('source/');
  assert.ok(requests.some(r=>r.directory.startsWith('test@paths:')));
 }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));clearInterval(timer);runtime.close();rmSync(root,{recursive:true,force:true});}
});
