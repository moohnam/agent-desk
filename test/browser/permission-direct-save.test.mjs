import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

for(const {withApproval,rawInput} of [{withApproval:false,rawInput:true},{withApproval:true,rawInput:true},{withApproval:true,rawInput:false}])test(`shared ${rawInput?'raw-input':'command'} rule preserves uncertain save${withApproval?' after approval completion':''}`,{timeout:60000},async()=>{
 const data=interactionData(3,'long'),dist=resolve(import.meta.dirname,'../../web/dist');
 const streams=new Set(),writes=[],receipts=new Map();let offline=true,applied=0;
 const approval={id:'receipt-approval',task_id:'t0',session_id:'session',tool_name:'mcp__lookup',input:{query:'private-fixture'},status:'pending',created_at:new Date().toISOString(),permission:{version:1,engine:'claude',method:'claude.tool',kind:'tool',lifetime:'once',supported:true,connection:'verified',tool:'lookup',inputDigest:'hmac-sha256:'+'a'.repeat(64)}};
 let rules={revision:'one',items:[{id:'tool',scope:'thread',scopeId:'t0',engines:'*',kind:'tool',runnerId:'runner',target:'lookup',match:'exact',connection:'verified',inputDigest:'hmac-sha256:'+'a'.repeat(64)}]};
 if(!rawInput){approval.tool_name='Bash';approval.input={command:'git status'};approval.permission={version:1,engine:'claude',method:'claude.Bash',kind:'command',lifetime:'once',supported:true,command:['git','status'],cwd:'/work'};rules.items=[{id:'command',scope:'thread',scopeId:'t0',engines:'*',kind:'command',runnerId:'runner',target:'git log',match:'exact',cwd:'/work'}];}
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/api/streams'){streams.add(res);req.on('close',()=>streams.delete(res));res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"peer","connected":true}\n\n');return;}
  if(url.pathname.startsWith('/api/')){
   const shared=url.pathname.startsWith('/api/workspaces/peer/');
   if(shared)url.pathname=url.pathname.replace('/api/workspaces/peer/','/api/');
   let body=data(url)??[];
   if(url.pathname==='/api/workspaces')body=[{id:'peer',name:'공유 허브',url:'http://peer',workspace_id:'owner',pending:0,view_index:1}];
   if(url.pathname==='/api/state')body={...body,approvals:shared&&withApproval?[approval]:[],tasks:shared?body.tasks.map(t=>({...t,source:'app',queued:[]})):[],projects:shared?body.projects:[]};
   if(!shared&&(url.pathname==='/api/feed'||url.pathname==='/api/feed/count'))body=url.pathname.endsWith('/count')?{posts:0,tasks:0}:[];
   if(/\/tasks\/t[0-9]+\/events$/.test(url.pathname))body={events:data.data[Number(url.pathname.split('/')[3].slice(1))],more:false};
   if(url.pathname.endsWith('/permission-rules')){
    if(req.method==='PUT'){
     let raw='';for await(const chunk of req)raw+=chunk;
     writes.push({id:req.headers['x-desk-operation-id'],body:JSON.parse(raw)});
     if(offline&&rawInput){res.writeHead(503,{'content-type':'application/json'}).end(JSON.stringify({error:'연결을 확인하지 못했습니다. 다시 시도해 주세요'}));return;}
     const id=writes.at(-1).id;
     if(!receipts.has(id)){applied++;rules={revision:'two',items:writes.at(-1).body.rules.items.map(({input,...r})=>r.kind==='tool'?{...r,inputDigest:'hmac-sha256:'+'b'.repeat(64)}:r)};receipts.set(id,rules);}
     rules=receipts.get(id);
     if(offline){req.socket.destroy();return;}
    }
    body={...rules,taskId:'t0',projectId:'project',runnerId:'runner',cwd:'/work'};
   }
   res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
  }
  try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking'],timeout:45000});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:900});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});await page.waitForSelector('[data-post]');
  await page.evaluate(withApproval=>window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId:'w:peer:t0',...(withApproval?{approvalId:'w:peer:receipt-approval'}:{})}})),withApproval);
  await page.waitForSelector('.permission-rule');
  const click=async(selector,text)=>page.$$eval(selector,(els,text)=>{const el=els.find(e=>e.textContent.includes(text));if(!el)throw Error('missing '+text);el.click()},text);
  if(!withApproval)await click('.permission-rule button','수정');
  await page.waitForSelector('.permission-editor');
  if(rawInput){await click('.permission-input-preserved button','입력 조건 변경');await page.type('.permission-editor textarea',JSON.stringify({query:'private-fixture'}));}
  await click('.permission-body > .form-actions button',withApproval?'규칙 저장하고':'변경 저장');await page.waitForFunction(()=>document.querySelector('.permission-body > .form-actions .primary')?.textContent==='접수 결과 확인');
  assert.ok(writes.length>=1);assert.ok(writes[0].id);
  if(rawInput){
  assert.equal(await page.$eval('.permission-editor textarea',e=>e.value),JSON.stringify({query:'private-fixture'}));
  assert.equal(await page.$eval('.permission-editor textarea',e=>e.disabled),true);
  assert.match(await page.$eval('.permission-transient-note',e=>e.textContent),/자동 재전송하지 않습니다/);
  }else {assert.equal(await page.$eval('.permission-editor label input',e=>e.value),'git status');assert.equal(await page.$eval('.permission-editor label input',e=>e.disabled),true);}
  await page.click('[aria-label="Whitelist 닫기"]');await page.waitForSelector('[aria-modal=true]');
  assert.match(await page.$eval('[aria-modal=true]',e=>e.textContent),rawInput?/초안이 사라지며/:/이미 접수한 작업/);
  await click('[aria-modal=true] button','계속 편집');
  if(withApproval){
   for(const stream of streams)stream.write('data: '+JSON.stringify({source:'peer',message:{type:'approval',approval:{...approval,status:'allowed'}}})+'\n\n');
   await page.waitForFunction(()=>document.querySelector('.permission-panel')?.textContent.includes('요청이 종료'));
   assert.equal(await page.$eval('.permission-body > .form-actions .primary',e=>e.disabled),false);
  }
  offline=false;await click('.permission-body > .form-actions button','접수 결과 확인');
  await page.waitForSelector('.permission-editor',{hidden:true});
  assert.ok(writes.length>=2);assert.equal(applied,1);for(const write of writes){assert.equal(write.id,writes[0].id);assert.deepEqual(write.body,writes[0].body);}
  assert.equal(await page.$('.permission-transient-note'),null);
  if(withApproval)await page.waitForSelector('.permission-panel',{hidden:true});
  else {await click('.permission-rule button','수정');await page.waitForSelector('.permission-input-preserved');assert.equal(await page.$('.permission-editor textarea'),null);}
  assert.deepEqual(errors,[]);
 }finally{await browser?.close();for(const stream of streams)stream.end();await new Promise(r=>server.close(r));}
});
