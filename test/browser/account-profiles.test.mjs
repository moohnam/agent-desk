import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

test('Claude account selection persists on reload; Codex and Agy only explain future support', {timeout:45000},async()=>{
 const data=interactionData(3,'short'),dist=resolve(import.meta.dirname,'../../web/dist');
 let engine='claude',selectedId=null,sessionId='original-session',holdSelection=false,onHeld;const writes=[],reports=new Map(),streams=new Set();
 const profiles=[{id:'11111111-1111-1111-1111-111111111111',name:'업무 계정',status:'ready'},{id:'33333333-3333-3333-3333-333333333333',name:'개인 계정',status:'ready'}];
 const view=()=>({profiles,defaultId:null,selectedId});
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');streams.add(res);req.on('close',()=>streams.delete(res));return;}
  if(url.pathname.startsWith('/api/')){
   let body=data(url)??[];
   if(url.pathname==='/api/state')body={...body,tasks:body.tasks.map(t=>({...t,engine,source:'app',runner_id:'test',runner_connected:true,reply_session_id:sessionId}))};
   if(url.pathname==='/api/updates')body={...body,targets:[]};
   if(/\/tasks\/[^/]+\/events$/.test(url.pathname))body={events:[{id:999,task_id:'t0',session_id:sessionId,kind:'status',ts:'2026-11-25T00:00:00Z',payload:{state:'started',detail:{model:'claude-sonnet-4-6'}}}],more:false};
   if(url.pathname==='/api/runner-usage')body=url.searchParams.has('engine')?{status:'ready',value:{engine:'claude',plan:null,fetchedAt:new Date().toISOString(),windows:[{label:'5시간',usedPercent:20,resetsAt:null,applicability:'all'}]}}:[{id:'local',runnerId:'test',label:'test'}];
   if(url.pathname.endsWith('/account-profiles')&&req.method==='POST'){
    let raw='';for await(const c of req)raw+=c;const input=JSON.parse(raw);writes.push(input);
    if(input.action==='select'){selectedId=input.id||null;if(holdSelection){onHeld();return;}}
    const op=input.request;
    if(op?.action==='create')profiles.push({id:'22222222-2222-2222-2222-222222222222',name:op.name,status:'unknown'});
    if(op?.action==='check')profiles.find(p=>p.id===op.id).status='ready';
    const requestId='profiles-'+writes.length;reports.set(requestId,{requestId,view:view(),...(op?.action==='login'?{loginCommand:'claude auth login --claudeai'}:{})});body={requestId};
   }
   if(url.pathname.startsWith('/api/account-profiles/'))body=reports.get(url.pathname.split('/').at(-1));
   res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
  }
  try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(6000);const errors=[];page.on('pageerror',e=>errors.push(String(e)));
  await page.setViewport({width:1400,height:900});
  await page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.columns.v2',JSON.stringify([{id:'c0',title:'계정',filter:{taskIds:['t0']}}])));
  const open=async()=>{await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});await page.waitForSelector('section[data-col="c0"] [data-post]');await page.click('section[data-col="c0"] [data-post]');};
  const clickAccount=()=>page.$$eval('button',bs=>bs.find(b=>b.textContent==='계정'||b.textContent.startsWith('계정 ·')).click());
  await open();await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.textContent==='계정 · 기존 CLI 로그인'));
  await page.waitForSelector('.thread-usage');
  await clickAccount();await page.waitForSelector('[role="dialog"] select');await page.select('[role="dialog"] select','11111111-1111-1111-1111-111111111111');
  await page.waitForFunction(()=>document.body.textContent.includes('계정을 변경했습니다'));
  assert.equal(writes.filter(w=>w.action==='select').length,1);
  await open();await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.textContent==='계정 · 업무 계정'));
  const emit=packet=>{for(const stream of streams)stream.write(`data: ${JSON.stringify({source:'',...packet})}\n\n`);};
  selectedId='33333333-3333-3333-3333-333333333333';
  emit({message:{type:'event',event:{id:1000,task_id:'t0',session_id:sessionId,kind:'status',ts:new Date().toISOString(),payload:{state:'account_changed'}}}});
  await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.textContent==='계정 · 개인 계정'));
  assert.equal(await page.$('.thread-usage'),null,'managed profiles cannot show the CLI account usage');
  emit({connected:false});
  await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.textContent==='계정'));
  selectedId=null;emit({connected:true});
  await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.textContent==='계정 · 기존 CLI 로그인'));
  await page.waitForSelector('.thread-usage');
  await clickAccount();await page.waitForSelector('[role="dialog"] select:not(:disabled)');
  await page.evaluate(()=>{
   const schedule=window.setTimeout;
   window.setTimeout=(fn,ms,...args)=>{const id=schedule(fn,ms,...args);if(ms===45000)window.expireProfileRequest=()=>{clearTimeout(id);fn(...args);};return id;};
  });
  const held=new Promise(resolve=>{onHeld=resolve;});holdSelection=true;
  const beforeSelection=writes.filter(w=>w.action==='select').length;
  await page.select('[role="dialog"] select','33333333-3333-3333-3333-333333333333');await held;
  await page.evaluate(()=>window.expireProfileRequest());
  await page.waitForFunction(()=>document.querySelector('[role="dialog"] [role="alert"]')?.textContent.includes('초과'));
  assert.equal(await page.$('.thread-usage'),null,'uncertain selection hides the former CLI usage');
  assert.ok(await page.$$eval('button',bs=>bs.some(b=>b.textContent==='계정')),'uncertain selection clears the former account label');
  holdSelection=false;
  await page.$$eval('[role="dialog"] button',bs=>bs.find(b=>b.textContent==='계정 다시 조회').click());
  await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.textContent==='계정 · 개인 계정'));
  assert.equal(writes.filter(w=>w.action==='select').length,beforeSelection+1,'recovery only reads and cannot repeat the uncertain selection');
  await page.click('[role="dialog"] [aria-label="닫기"]');await page.waitForSelector('[role="dialog"]',{hidden:true});
  const beforeReset=writes.filter(w=>w.action==='list').length;
  sessionId='reset-session';selectedId='11111111-1111-1111-1111-111111111111';
  const resetTask={...data(new URL('http://fixture/api/state')).tasks.find(t=>t.id==='t0'),engine,source:'app',runner_id:'test',runner_connected:true,reply_session_id:sessionId};
  assert.ok(streams.size,'the existing page has an active event stream');
  for(const stream of streams)stream.write(`data: ${JSON.stringify({source:'',message:{type:'task',task:resetTask}})}\n\n`);
  await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.textContent==='계정 · 업무 계정'));
  assert.equal(writes.filter(w=>w.action==='list').length,beforeReset+1,'the unchanged task reloads its account for the new session');
  for(const next of ['codex','agy']){engine=next;await open();const before=writes.length;await clickAccount();await page.waitForFunction(()=>document.body.textContent.includes('계정 프로필 기능은 추후 지원 예정입니다'));assert.equal(writes.length,before);assert.equal(await page.$('[role="dialog"]'),null);}
  await page.click('.settings-button');
  await page.$$eval('.settings-nav button',bs=>bs.find(b=>b.textContent.includes('러너·세션')).click());
  await page.$$eval('.settings-content[aria-label="러너·세션"] .settings-row',bs=>bs.find(b=>b.textContent.includes('러너 연결 관리')).click());
  const area='.settings-content[aria-label="러너·세션"]';
  await page.waitForSelector(area+' input[placeholder="개인 계정 / 업무 계정"]');
  await page.type(area+' input[placeholder="개인 계정 / 업무 계정"]','fixture');
  await page.waitForFunction(area=>[...document.querySelectorAll(area+' button')].some(b=>b.textContent==='계정 추가'&&!b.disabled),{},area);
  await page.$$eval(area+' button',bs=>bs.find(b=>b.textContent==='계정 추가').click());
  await page.waitForFunction(()=>document.body.textContent.includes('fixture · 확인 필요'));
  await page.$$eval('section.field-group .field-group',rows=>rows.find(r=>r.textContent.includes('fixture')).querySelector('button').click());
  await page.waitForSelector('[aria-label="Claude 공식 로그인 명령"]');
  assert.equal(await page.$eval('[aria-label="Claude 공식 로그인 명령"]',e=>e.value),'claude auth login --claudeai');
  await page.$$eval('section.field-group .field-group',rows=>[...rows.find(r=>r.textContent.includes('fixture')).querySelectorAll('button')].find(b=>b.textContent==='로그인 확인').click());
  await page.waitForFunction(()=>document.body.textContent.includes('fixture · 로그인 확인됨'));
  await page.$$eval(area+' button',bs=>bs.find(b=>b.textContent==='Codex').click());
  await page.waitForFunction(()=>document.querySelector('.settings-content[aria-label="러너·세션"]')?.textContent.includes('Codex 계정 프로필 기능은 추후 지원 예정입니다'));
  assert.deepEqual(errors,[]);
 }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
