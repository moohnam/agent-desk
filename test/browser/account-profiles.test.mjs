import {chooseSelect} from './select-control.mjs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

test('Claude account selection persists on reload; unsupported engines omit switching', {timeout:45000},async()=>{
 const data=interactionData(3,'short'),dist=resolve(import.meta.dirname,'../../web/dist');
 let engine='claude',selectedId=null,sessionId='original-session',holdSelection=false,onHeld;const writes=[],reports=new Map(),streams=new Set();
 const profiles=[{id:'11111111-1111-1111-1111-111111111111',name:'업무 계정',number:0,priority:1,status:'ready',recovery:{until:Date.now()+3600000,estimated:false}},{id:'33333333-3333-3333-3333-333333333333',name:'개인 계정',number:0,priority:2,status:'ready',recovery:{until:Date.now()+7200000,estimated:true}}];
 let autoSwitch=false,shortRecovery=false,rankedDefault=true;
 let holdUsage=false,legacyUsage=false; const heldUsage=[];
 const view=()=>({...(rankedDefault&&{rankedDefault:true}),profiles:shortRecovery?profiles.map((p,i)=>i===0?{...p,recovery:{until:Date.now()+1500,estimated:false}}:p):profiles,defaultId:null,selectedId,autoSwitch,cliRecovery:{until:Date.now()+(shortRecovery?1500:1800000),estimated:true}});
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');streams.add(res);req.on('close',()=>streams.delete(res));return;}
  if(url.pathname.startsWith('/api/')){
   let body=data(url)??[];
   if(url.pathname==='/api/state')body={...body,tasks:body.tasks.map(t=>({...t,engine,source:'app',runner_id:'test',runner_connected:true,reply_session_id:sessionId}))};
   if(url.pathname==='/api/updates')body={...body,targets:[]};
   if(/\/tasks\/[^/]+\/events$/.test(url.pathname))body={events:[{id:999,task_id:'t0',session_id:sessionId,kind:'status',ts:'2026-11-25T00:00:00Z',payload:{state:'started',detail:{model:'claude-sonnet-4-6'}}}],more:false};
   if(url.pathname==='/api/runner-usage')body=url.searchParams.has('engine')?{status:'ready',...(url.searchParams.has('profile')?{profileId:url.searchParams.get('profile')}:{}),value:{engine:'claude',plan:null,fetchedAt:new Date().toISOString(),windows:[{label:'5시간',usedPercent:url.searchParams.get('profile')===profiles[0].id?40:url.searchParams.get('profile')===profiles[1].id?70:20,resetsAt:null,applicability:'all'}]}}:[{id:'local',runnerId:'test',label:'test'}];
   if(url.pathname==='/api/runner-usage'&&url.searchParams.has('profile')){
    if(legacyUsage)delete body.profileId;
    if(holdUsage){heldUsage.push({res,body});return;}
   }
   if(url.pathname.endsWith('/account-profiles')&&req.method==='POST'){
    let raw='';for await(const c of req)raw+=c;const input=JSON.parse(raw);writes.push(input);
    if(input.action==='select'){selectedId=input.id||null;if(holdSelection){onHeld();return;}}
    const op=input.request;
    if(op?.action==='autoSwitch')autoSwitch=op.enabled;
    if(op?.action==='create')profiles.push({id:'22222222-2222-2222-2222-222222222222',name:op.name,number:profiles.filter(p=>p.name===op.name).length,priority:profiles.length+1,status:'unknown'});
    if(op?.action==='priority'){
     const ordered=[...profiles].sort((a,b)=>a.priority-b.priority),index=ordered.findIndex(p=>p.id===op.id),[profile]=ordered.splice(index,1);
     ordered.splice(op.priority-1,0,profile);ordered.forEach((p,index)=>p.priority=index+1);
    }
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
  const menu=async()=>{await page.click('.thread-head [aria-label="컬럼 메뉴"]');await page.waitForSelector('.menu');};
  const current=name=>page.waitForFunction(name=>document.querySelector('.account-menu .item')?.textContent.includes(name),{},name);
  const choices=async()=>{await page.hover('.account-menu >button');await page.waitForSelector('.account-choices');};
  // Opening the menu reads the accounts again, and until then its choices are disabled and ignore a click.
  const choose=name=>page.waitForFunction(name=>{
   const button=[...document.querySelectorAll('.account-choices button:enabled')].find(b=>b.firstChild?.textContent===name);
   button?.click();return !!button;
  },{},name);
  await open();await page.waitForSelector('.thread-usage');await menu();await current('기존 CLI 로그인');
  await choices();
  assert.match(await page.$eval('.account-choices',e=>e.textContent),/한도 회복 예정:/);
  assert.match(await page.$eval('.account-choices',e=>e.textContent),/한도 회복 추정:/);
  await choose('업무 계정');
  await page.waitForFunction(()=>document.body.textContent.includes('계정을 변경했습니다'));
  assert.equal(writes.filter(w=>w.action==='select').length,1);
  await open();await menu();await current('업무 계정');
  await page.waitForFunction(()=>document.querySelector('.thread-usage')?.textContent==='60% 남음');
  const emit=packet=>{for(const stream of streams)stream.write(`data: ${JSON.stringify({source:'',...packet})}\n\n`);};
  const changed=()=>emit({message:{type:'event',event:{id:1000,task_id:'t0',session_id:sessionId,kind:'status',ts:new Date().toISOString(),payload:{state:'account_changed'}}}});
  selectedId=profiles[1].id;holdUsage=true;changed();
  await current('개인 계정');
  for(let n=0;!heldUsage.length&&n<100;n++)await new Promise(r=>setTimeout(r,10));
  assert.equal(heldUsage.length,1);
  assert.equal(await page.$('.thread-usage'),null,'a changed account cannot show the previous reading while loading');
  selectedId=null;holdUsage=false;changed();await current('기존 CLI 로그인');
  await page.waitForFunction(()=>document.querySelector('.thread-usage')?.textContent==='80% 남음');
  for(const {res,body} of heldUsage)res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  assert.equal(await page.$eval('.thread-usage',e=>e.textContent),'80% 남음','a late account reply cannot replace the CLI reading');
  const legacyResponse=page.waitForResponse(response=>{const url=new URL(response.url());return url.pathname==='/api/runner-usage'&&url.searchParams.get('profile')===profiles[1].id;});
  selectedId=profiles[1].id;legacyUsage=true;changed();await current('개인 계정');
  await (await legacyResponse).json();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await page.$('.thread-usage'),null,'legacy replies without account identity are not displayed');
  legacyUsage=false;selectedId=null;changed();await current('기존 CLI 로그인');
  selectedId=profiles[1].id;changed();await current('개인 계정');
  await page.waitForFunction(()=>document.querySelector('.thread-usage')?.textContent==='30% 남음');
  emit({connected:false});
  await current('계정 확인 중');
  selectedId=null;emit({connected:true});
  await current('기존 CLI 로그인');
  await page.waitForSelector('.thread-usage');
  await choices();
  await page.evaluate(()=>{
   const schedule=window.setTimeout;
   window.setTimeout=(fn,ms,...args)=>{const id=schedule(fn,ms,...args);if(ms===45000)window.expireProfileRequest=()=>{clearTimeout(id);fn(...args);};return id;};
  });
  selectedId=profiles[0].id;changed();await current('업무 계정');
  await page.waitForFunction(()=>document.querySelector('.thread-usage')?.textContent==='60% 남음');await choices();
  const held=new Promise(resolve=>{onHeld=resolve;});holdSelection=true;
  const beforeSelection=writes.filter(w=>w.action==='select').length;
  await choose('개인 계정');await held;
  assert.equal(selectedId,profiles[1].id,'the server has already selected the next account');
  assert.equal(await page.$('.thread-usage'),null,'selection in flight hides the previous account meter');
  await page.evaluate(()=>window.expireProfileRequest());
  await page.waitForFunction(()=>document.querySelector('.account-choices [role="alert"]')?.textContent.includes('초과'));
  assert.equal(await page.$('.thread-usage'),null,'uncertain selection hides the former account usage');
  await current('계정 확인 중');
  holdSelection=false;
  await page.$$eval('.account-choices button',bs=>bs.find(b=>b.textContent==='계정 다시 조회').click());
  await current('개인 계정');
  assert.equal(writes.filter(w=>w.action==='select').length,beforeSelection+1,'recovery only reads and cannot repeat the uncertain selection');

  const beforeReset=writes.filter(w=>w.action==='list').length;
  sessionId='reset-session';selectedId='11111111-1111-1111-1111-111111111111';
  const resetTask={...data(new URL('http://fixture/api/state')).tasks.find(t=>t.id==='t0'),engine,source:'app',runner_id:'test',runner_connected:true,reply_session_id:sessionId};
  assert.ok(streams.size,'the existing page has an active event stream');
  for(const stream of streams)stream.write(`data: ${JSON.stringify({source:'',message:{type:'task',task:resetTask}})}\n\n`);
  await current('업무 계정');
  assert.equal(writes.filter(w=>w.action==='list').length,beforeReset+1,'the unchanged task reloads its account for the new session');
  for(const next of ['codex','agy']){engine=next;await open();const before=writes.length;await menu();assert.equal(await page.$('.account-menu'),null);assert.equal(writes.length,before);await page.keyboard.press('Escape');}
  await page.waitForSelector('.settings-button');await page.click('.settings-button');
  await page.$$eval('.settings-nav button',bs=>bs.find(b=>b.textContent.includes('모델·계정')).click());
  await page.$$eval('.settings-content[aria-label="모델·계정"] .settings-row',bs=>bs.find(b=>b.textContent.includes('계정 관리')).click());
  const area='.settings-content[aria-label="모델·계정"]';
  const button=text=>page.$$eval('.settings-content[aria-label="모델·계정"] button',(bs,text)=>bs.find(b=>b.textContent===text&&!b.disabled).click(),text);
  await page.waitForFunction(()=>[...document.querySelectorAll('button')].some(b=>b.textContent==='＋ 계정 추가'&&!b.disabled));
  await button('＋ 계정 추가');
  await page.type(area+' input[placeholder="개인 계정 / 업무 계정"]','업무 계정');await button('다음');
  await page.waitForSelector('[aria-label="Claude 공식 로그인 명령"]');
  assert.ok(await page.$eval(area,e=>e.textContent.includes('업무 계정 #1 로그인')));
  assert.equal(await page.$eval('[aria-label="Claude 공식 로그인 명령"]',e=>e.value),'claude auth login --claudeai');
  await button('로그인 확인');await page.waitForFunction(()=>document.body.textContent.includes('업무 계정 #1 · 로그인 확인됨'));
  assert.ok(await page.$eval(area,e=>e.textContent.includes('업무 계정 #0 · 로그인 확인됨')));
  assert.match(await page.$eval(area,e=>e.textContent),/한도 회복 예정:/);
  assert.match(await page.$eval(area,e=>e.textContent),/한도 회복 추정:/);
  assert.match(await page.$$eval(area+' .field-group > span',es=>es.find(e=>e.textContent.startsWith('기존 CLI 로그인')).parentElement.textContent),/한도 회복 추정:/);
  const priority=area+' select[aria-label="업무 계정 #1 계정 우선순위"]';
  assert.deepEqual(await page.$$eval(priority+' option',options=>options.map(option=>option.value)),['1','2','3']);
  await chooseSelect(page,priority,'1');
  await page.waitForFunction(selector=>document.querySelector(selector)?.value==='1'&&!document.querySelector(selector)?.disabled,{},priority);
  assert.ok(writes.some(w=>w.request?.action==='priority'&&w.request.id==='22222222-2222-2222-2222-222222222222'&&w.request.priority===1));
  assert.equal(await page.$eval(area+' select[aria-label$="계정 우선순위"]',e=>e.getAttribute('aria-label')),'업무 계정 #1 계정 우선순위');
  await page.click(area+' input[type=checkbox]');await page.waitForFunction(()=>document.querySelector('.settings-content[aria-label="모델·계정"] input[type=checkbox]')?.checked);
  assert.equal(autoSwitch,true);
  await page.$$eval(area+' button',bs=>bs.find(b=>b.textContent==='Codex').click());
  await page.waitForFunction(()=>document.querySelector('.settings-content[aria-label="모델·계정"]')?.textContent.includes('Codex 계정 프로필 기능은 추후 지원 예정입니다'));
  profiles.push({id:'44444444-4444-4444-4444-444444444444',name:'기존 CLI 로그인',number:0,priority:4,status:'ready',recovery:{until:Date.now()+3600000}});
  profiles.push({id:'55555555-5555-5555-5555-555555555555',name:'업무 계정 #1',number:0,priority:5,status:'ready'});
  profiles.push({id:'66666666-6666-6666-6666-666666666666',name:'업무 계정 #1 (22222222)',number:0,priority:6,status:'ready'});
  profiles.push({id:'77777777-7777-7777-7777-777777777777',name:'개인  계정'.normalize('NFD'),number:0,priority:7,status:'ready'});
  engine='claude';await open();await menu();await current('업무 계정 #0');await choices();
  const labels=await page.$$eval('.account-choices [role="menuitemradio"]',bs=>bs.map(b=>b.firstChild.textContent));
  assert.deepEqual(labels,['기존 CLI 로그인','업무 계정 #1 (22222222-)','업무 계정 #0','개인 계정 (33333333)','기존 CLI 로그인 #0','업무 계정 #1 (55555555)','업무 계정 #1 (22222222)','개인 계정 (77777777)']);
  assert.equal(new Set(labels).size,labels.length,'literal names cannot collide with generated aliases');
  assert.match(await page.$eval('.account-choices',e=>e.textContent),/한도 회복 시각\(추정 여부 미확인\):/);
  await choose('업무 계정 #1 (55555555)');await page.waitForSelector('.account-choices',{hidden:true});
  assert.equal(selectedId,'55555555-5555-5555-5555-555555555555','the disambiguated label selects its own account');
  assert.equal(profiles.find(p=>p.id===selectedId).name,'업무 계정 #1','display aliases preserve the stored name');
  await page.waitForSelector('.settings-button');await page.click('.settings-button');
  await page.$$eval('.settings-nav button',bs=>bs.find(b=>b.textContent.includes('모델·계정')).click());
  await page.$$eval(area+' .settings-row',bs=>bs.find(b=>b.textContent.includes('계정 관리')).click());
  await page.waitForSelector(area+' select[aria-label="업무 계정 #1 (55555555) 계정 우선순위"]');
  assert.equal(await page.$(area+' select[aria-label="새 세션의 기본 계정"]'),null);
  assert.match(await page.$eval(area,e=>e.textContent),/1순위가 기본 계정/);
  const priorityLabels=await page.$$eval(area+' select[aria-label$="계정 우선순위"]',options=>options.map(o=>o.getAttribute('aria-label')));
  assert.equal(new Set(priorityLabels).size,priorityLabels.length,'priority controls have unique account labels');
  rankedDefault=false;await button('목록·사용량 새로고침');
  await page.waitForSelector(area+' select[aria-label="새 세션의 기본 계정"]');
  assert.deepEqual(await page.$$eval(area+' select[aria-label="새 세션의 기본 계정"] option',options=>options.map(o=>o.textContent)),labels);
  rankedDefault=true;
  shortRecovery=true;
  await button('목록·사용량 새로고침');
  const verifyExpiry=async(selector,cli)=>{
   await page.waitForFunction(selector=>document.querySelector(selector)?.textContent.includes('한도 회복 예정:'),{},selector);
   const before=writes.length;
   await page.waitForFunction((selector,cli)=>{
    const text=document.querySelector(selector)?.textContent;
    return text&&!text.includes('한도 회복 예정:')&&!text.includes(cli)&&text.includes('한도 회복 추정:');
   },{},selector,cli);
   assert.equal(writes.length,before,'expiry updates the open view without an account request');
  };
  await verifyExpiry(area,'기존 CLI 로그인 · 한도 회복 추정:');
  await open();await menu();await choices();
  await verifyExpiry('.account-choices','기존 CLI 로그인한도 회복 추정:');
  await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const phonePost='[data-col="phone"] [data-post]';
  await page.waitForSelector(phonePost);await page.tap(phonePost);
  await page.tap('[aria-label="컴팩션"]');await page.waitForSelector('.reply-box.handoff',{visible:true});
  await page.tap('[aria-label="컴팩션"]');
  await page.tap('[aria-label="스레드 더보기"]');
  await page.tap('.account-menu >button');
  await page.waitForSelector('.account-choices [role="menuitemradio"]',{visible:true});
  assert.deepEqual(errors,[]);
 }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});


test('account settings replace identity usage and preserve legacy default selection', {timeout:45000},async()=>{
 const data=interactionData(1,'short'),dist=resolve(import.meta.dirname,'../../web/dist');
 const a='11111111-1111-1111-1111-111111111111',b='22222222-2222-2222-2222-222222222222';
 let email='first@example.test',hold=false;
 const reports=new Map(),requests=[],held=[];
 const identity=()=>({email,org:null,plan:'pro'});
 const view=()=>({profiles:[{id:a,name:'첫 계정',status:'ready',priority:1,account:identity()},{id:b,name:'기본 계정',status:'ready',priority:2}],defaultId:b,cliAccount:identity()});
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
  if(url.pathname.startsWith('/api/')){
   let body=data(url)??[];
   if(url.pathname==='/api/updates')body={...body,targets:[]};
   if(url.pathname==='/api/runner-usage'&&url.searchParams.has('engine')){
    requests.push(url);
    body={status:'ready',...(url.searchParams.has('profile')?{profileId:url.searchParams.get('profile')}:{}),value:{engine:'claude',plan:null,fetchedAt:new Date().toISOString(),windows:[{label:'5시간',usedPercent:email==='first@example.test'?40:email==='second@example.test'?70:90,resetsAt:null,applicability:'all'}]}};
    if(hold){held.push({res,body});return;}
   }
   if(url.pathname.endsWith('/account-profiles')&&req.method==='POST'){
    let raw='';for await(const c of req)raw+=c;const input=JSON.parse(raw);
    if(input.request?.action==='check')email=email==='first@example.test'?'second@example.test':'third@example.test';
    const requestId='profiles-'+reports.size;reports.set(requestId,{requestId,view:view()});body={requestId};
   }
   if(url.pathname.startsWith('/api/account-profiles/'))body=reports.get(url.pathname.split('/').at(-1));
   res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
  }
  try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,pipe:true,args:['--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(6000);
  await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
  await page.waitForSelector('.settings-button');await page.click('.settings-button');
  await page.$$eval('.settings-nav button',bs=>bs.find(b=>b.textContent.includes('모델·계정')).click());
  const area='.settings-content[aria-label="모델·계정"]';
  await page.$$eval(area+' .settings-row',bs=>bs.find(b=>b.textContent.includes('계정 관리')).click());
  await page.waitForFunction(()=>document.querySelector('.account-identity')?.textContent.includes('first@example.test'));
  await page.waitForFunction(()=>[...document.querySelectorAll('.account-usage')].length===3);
  const defaults=await page.$$eval(area+' .field-group > span',es=>es.filter(e=>e.textContent.includes('새 스레드 기본')).map(e=>e.textContent));
  assert.equal(defaults.length,1);
  hold=true;
  await page.$$eval(area+' button',bs=>bs.find(b=>b.textContent==='로그인 확인').click());
  await page.waitForFunction(()=>document.querySelector('.account-identity')?.textContent.includes('second@example.test'));
  assert.equal(await page.$$eval('.account-identity',es=>es.filter(e=>e.textContent.includes('second@example.test')).some(e=>e.parentElement.textContent.includes('60% 남음'))),false,'new identities immediately hide old meters');
  await page.waitForFunction(()=>[...document.querySelectorAll('.account-identity')].filter(e=>e.textContent.includes('second@example.test')).every(e=>e.parentElement.textContent.includes('사용량 조회 중')));
  assert.equal(held.length,2,'both CLI and profile identity changes request fresh usage');
  assert.equal(requests.filter(url=>url.searchParams.get('profile')===a).length,2,'the changed profile fetches usage again');
  assert.match(defaults[0],/^기본 계정/);
  await page.$$eval(area+' button',bs=>bs.find(b=>b.textContent==='로그인 확인'&&!b.disabled).click());
  await page.waitForFunction(()=>document.querySelector('.account-identity')?.textContent.includes('third@example.test'));
  for(let n=0;held.length<4&&n<100;n++)await new Promise(r=>setTimeout(r,10));
  assert.equal(held.length,4);
  for(const {res,body} of held.splice(0,2))res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  assert.equal(await page.$$eval('.account-identity',es=>es.filter(e=>e.textContent.includes('third@example.test')).some(e=>e.parentElement.textContent.includes('30% 남음'))),false,'late replies from an old identity cannot replace the loading state');
  for(const {res,body} of held.splice(0))res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));
  await page.waitForFunction(()=>[...document.querySelectorAll('.account-identity')].filter(e=>e.textContent.includes('third@example.test')).every(e=>e.parentElement.textContent.includes('10% 남음')));
 }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
