import {chooseSelect} from './select-control.mjs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

test('Whitelist panel preserves thread geometry/draft and guards dirty navigation and save failure',{timeout:60000},async()=>{
 const data=interactionData(24,'long'),dist=resolve(import.meta.dirname,'../../web/dist');
 let mcpRevision='mcp-r1',mcpPosts=0;const submissions=[];
 const allowOnly=[];let connections=[],mode='auto';
 const requestDecisions=[],revoked=[];let activeGrants=[];
 const mcpRegistration={key:'a'.repeat(64),generation:1,fingerprint:'b'.repeat(64),name:'fixture-mcp',source:'plugin'};
 let rules={revision:'initial',items:[]},fail=false,puts=0,lastSubmitted;const streams=new Set();let holdNext=false,releaseRead,readStarted;
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/api/streams'){streams.add(res);req.on('close',()=>streams.delete(res));res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
  if(url.pathname.startsWith('/api/')){
   let body=data(url)??[];
   if(url.pathname==="/api/updates")body={phase:"idle",targets:[]};
   if(/\/tasks\/t[0-9]+\/events$/.test(url.pathname)){const index=Number(url.pathname.split('/')[3].slice(1));body={events:data.data[index],more:false};}
   if(req.method==='POST'&&url.pathname.includes('/approvals/desk-')){
    let raw='';for await(const chunk of req)raw+=chunk;requestDecisions.push(JSON.parse(raw));body={ok:true};
   }
   if(url.pathname.endsWith('/mcp-consents'))body=connections;
   if(req.method==='POST'&&/\/approvals\/mcp-review[^/]*$/.test(url.pathname)){allowOnly.push(url.pathname);body={ok:true};}
   if(url.pathname.endsWith('/request-grants'))body={grants:activeGrants};
   if(req.method==='POST'&&url.pathname.endsWith('/request-grants')){
    let raw='';for await(const c of req)raw+=c;
    const input=JSON.parse(raw);
    assert.equal(input.task_id,'t1');
    assert.ok(input.expires>Date.now());
    activeGrants=[{id:'added',from:{label:'측정#1'},to:{label:'측정#2'},expires_at:new Date(input.expires).toISOString()}];
    body={ok:true};
   }
   if(req.method==='PATCH'&&url.pathname.endsWith('/request-grants/grant1')){
    let raw='';for await(const c of req)raw+=c;
    const {expected,expires}=JSON.parse(raw);
    assert.equal(expected,Date.parse(activeGrants[0].expires_at));
    activeGrants[0].expires_at=new Date(expires).toISOString();body={ok:true};
   }
   if(req.method==='DELETE'&&url.pathname.includes('/request-grants/')){
    const id=url.pathname.split('/').at(-1);revoked.push(id);activeGrants=activeGrants.filter(g=>g.id!==id);body={ok:true};
   }
   if(url.pathname.endsWith('/mcp-consent')){
    if(req.method==='POST'){let raw='';for await(const c of req)raw+=c;mcpPosts++;if(JSON.parse(raw).rulesRevision!==mcpRevision){res.writeHead(409,{'content-type':'application/json'}).end(JSON.stringify({error:'최신 내용을 다시 확인해 주세요'}));return;}body={ok:true};}
    else body={registration:mcpRegistration,rulesRevision:mcpRevision,state:'required',rules:[{id:'known',scope:'hub',scopeId:'hub',runnerId:'runner',engines:['codex'],kind:'tool',target:'probe',connection:'verified',match:'inputs'}]};
   }
   if(url.pathname.endsWith('/permission-rules')){
    if(req.method==='PUT'){puts++;let raw='';for await(const chunk of req)raw+=chunk;submissions.push({body:JSON.parse(raw),id:req.headers['x-desk-operation-id']});if(fail==='pending'){fail=true;res.writeHead(202,{'content-type':'application/json'}).end(JSON.stringify({shared_pending:true,operation_id:req.headers['x-desk-operation-id']}));return;}if(fail&&fail!=='truncated'){res.writeHead(409,{'content-type':'application/json'}).end(JSON.stringify({error:'다른 화면에서 변경됐습니다'}));return;}lastSubmitted=JSON.parse(raw).rules;rules={...lastSubmitted,items:lastSubmitted.items.map(r=>{if(r.kind!=='tool'||r.match!=='exact'||!Object.hasOwn(r,'input'))return r;const {input,...rest}=r;return {...rest,inputDigest:'hmac-sha256:'+'b'.repeat(64)}}),revision:'saved'+puts};if(fail==='truncated'){res.writeHead(200,{'content-type':'application/json'}).end('{');return;}}
    body={...rules,taskId:url.pathname.split('/')[3],projectId:'project',runnerId:'runner',cwd:'/work'};
    if(req.method==='GET'&&holdNext){holdNext=false;const snapshot=JSON.stringify(body);res.writeHead(200,{'content-type':'application/json','cache-control':'no-store','x-fixture-delayed':'1'});res.flushHeaders();releaseRead=()=>res.end(snapshot);readStarted();return;}
   }
   if(url.pathname==='/api/state')body={...body,tasks:body.tasks.map(t=>({...t,source:'app',live:true,engine:'codex',permission_mode:mode}))};
   res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
  }
  try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking'],timeout:45000});
  const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setViewport({width:1440,height:900});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});await page.waitForSelector('[data-post]');await page.keyboard.press('r');
  await page.waitForSelector('.thread .reply-box textarea');
  await page.type('.thread .reply-box textarea','보존할 초안');
  await page.waitForSelector('.thread-content [data-post]');
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  await page.$eval('.thread-feed',e=>{e.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));e.scrollTop=100;e.dispatchEvent(new Event('scroll',{bubbles:true}));window.__scrollBefore=e.scrollTop});
  const before=await page.$eval('.thread-feed',e=>{window.__originalThread=e;return e.getBoundingClientRect().width});
  const clickText=async(selector,text)=>{
   const button=await page.waitForFunction((selector,text)=>[...document.querySelectorAll(selector)].find(el=>el instanceof HTMLButtonElement&&el.textContent.includes(text)&&!el.matches(':disabled')&&el.checkVisibility({visibilityProperty:true})),{},selector,text);
   try{await button.asElement().click()}finally{await button.dispose()}
  };
  const shot=async name=>{if(process.env.PERMISSION_SCREENSHOTS)await page.screenshot({path:`tmp/mcp-${name}.png`})};
  // The button locks before the POST leaves; this text means the server has answered it.
  const decisionReceived=()=>page.waitForFunction(()=>{const row=document.querySelector('.queue-row');return row?.querySelector('.yes')?.disabled&&row.textContent.includes('처리 결과 대기 중')});
  const openWhitelist=async()=>{
    assert.equal(await page.$('.thread-head [aria-label="Whitelist"]'),null);
    await page.click('.thread-head [aria-label="컬럼 메뉴"]');
    await page.waitForSelector('.menu [aria-label="Whitelist"]');
    await page.click('.menu [aria-label="Whitelist"]');
    await page.waitForSelector('.menu [aria-label="Whitelist"]',{hidden:true});
  };
  await openWhitelist();await page.waitForSelector('.permission-panel');
  await page.waitForFunction(()=>!document.querySelector('.permission-panel').textContent.includes('불러오는 중'));
  if(process.env.PERMISSION_SCREENSHOTS)await page.screenshot({path:'tmp/whitelist-desktop.png'});
  const shrunk=await page.$eval('.thread-feed',e=>e.getBoundingClientRect().width);assert.ok(shrunk<before,{before,shrunk});
  await clickText('.permission-panel button','규칙 추가');
  await page.type('.permission-editor label input','git status');
  await page.click('[aria-label="Whitelist 닫기"]');await page.waitForSelector('[aria-modal=true]');
  await clickText('[aria-modal=true] button','계속 편집');assert.ok(await page.$('.permission-editor'));
  fail='truncated';await page.click('.permission-body > .form-actions .primary');
  await page.waitForFunction(()=>document.querySelector('[role=alert]')?.textContent.includes('응답을 확인하지 못했습니다'));
  assert.equal(rules.items.length,1,'서버 저장이 끝난 후 응답만 잘립니다');
  assert.equal(puts,1,'잘린 응답 때문에 저장을 자동 재전송하지 않습니다');
  assert.equal(await page.$eval('.permission-editor label input',e=>e.value),'git status');
  assert.equal(await page.$eval('.thread .reply-box textarea',e=>e.value),'보존할 초안');
  assert.deepEqual(errors,[]);
  rules={revision:'initial',items:[]};puts=0;
  fail='pending';await page.click('[aria-label="Whitelist 닫기"]');await clickText('[aria-modal=true] button','저장하고 이동');
  await page.waitForFunction(()=>document.querySelector('[role=alert]')?.textContent.includes('보관했습니다'));
  await clickText('[aria-modal=true] button','저장하고 이동');
  await page.waitForFunction(()=>document.querySelector('[role=alert]')?.textContent.includes('다른 화면'));assert.ok(await page.$('.permission-panel'));
  fail=false;await clickText('[aria-modal=true] button','계속 편집');await page.waitForSelector('.permission-conflict');await clickText('.permission-conflict button','최신 값 유지');await page.click('[aria-label="Whitelist 닫기"]');await clickText('[aria-modal=true] button','저장하고 이동');await page.waitForSelector('.permission-panel',{hidden:true});
  assert.equal(puts,3);assert.equal(rules.items.length,1);
  assert.equal(await page.$eval('.thread-feed',e=>e===window.__originalThread),true);
  assert.equal(await page.$eval('.thread-feed',e=>e.getBoundingClientRect().width),before);
  assert.equal(await page.$eval('.thread-feed',e=>e.scrollTop),await page.evaluate(()=>window.__scrollBefore));
  assert.equal(await page.$eval('.thread .reply-box textarea',e=>e.value),'보존할 초안');
  await openWhitelist();await page.waitForSelector('.permission-rule');
  await clickText('.permission-panel button','규칙 추가');
  await page.evaluate(async()=>{const state=await(await fetch('/api/state')).json();const current=document.querySelector('.thread').dataset.task;window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId:state.tasks.find(t=>t.id!==current).id}}))});
  await page.waitForSelector('[aria-modal=true]');await clickText('[aria-modal=true] button','계속 편집');assert.ok(await page.$('.permission-editor'));
  await page.click('[aria-label="Whitelist 닫기"]');await clickText('[aria-modal=true] button','버리고 이동');await page.waitForSelector('.permission-panel',{hidden:true});
  await openWhitelist();await clickText('.permission-panel button','규칙 추가');
  const sameTask=await page.$eval('.thread',e=>e.dataset.task);
  await page.evaluate(taskId=>window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId}})),sameTask);
  await page.waitForSelector('[aria-modal=true]');await clickText('[aria-modal=true] button','버리고 이동');
  await page.waitForSelector('.permission-panel');await page.waitForSelector('.permission-editor',{hidden:true});
  await page.click('[aria-label="Whitelist 닫기"]');await page.waitForSelector('.permission-panel',{hidden:true});
  await openWhitelist();await page.waitForSelector('.permission-rule');
  const delayedResponse=page.waitForResponse(r=>r.headers()['x-fixture-delayed']==='1');holdNext=true;const started=new Promise(resolve=>{readStarted=resolve});await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await started;
  await clickText('.permission-rule button','수정');const input=await page.$('.permission-editor label input');await input.evaluate(e=>{e.focus();e.select()});await page.keyboard.press('Backspace');await input.type('git status --short');
  await clickText('.permission-body > .form-actions button','변경 저장');await page.waitForSelector('.permission-editor',{hidden:true}).catch(async()=>{throw Error(await page.$eval('.permission-panel',e=>e.textContent))});
  releaseRead();await(await delayedResponse).text();
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  assert.equal(await page.$eval('.permission-rule strong',e=>e.textContent),'git status --short');
  const pushRules=()=>{for(const stream of streams)stream.write('data: '+JSON.stringify({source:'',message:{type:'permission_rules',revision:rules.revision}})+'\n\n')};
  rules={...rules,revision:'external-clean',items:rules.items.map(r=>({...r,target:'git diff'}))};pushRules();
  await page.waitForFunction(()=>document.querySelector('.permission-rule strong')?.textContent==='git diff');
  await clickText('.permission-rule button','수정');
  rules={...rules,revision:'external-dirty',items:rules.items.map(r=>({...r,target:'git log'}))};pushRules();
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  assert.equal(await page.$eval('.permission-editor label input',e=>e.value),'git diff');
  await clickText('.permission-editor button','편집 취소');
  await page.waitForFunction(()=>document.querySelector('.permission-rule strong')?.textContent==='git log');
  rules={...rules,revision:'reconnected',items:rules.items.map(r=>({...r,target:'git status'}))};
  for(const stream of streams){stream.write('data: '+JSON.stringify({source:'',connected:false})+'\n\n');stream.write('data: '+JSON.stringify({source:'',connected:true})+'\n\n');}
  await page.waitForFunction(()=>document.querySelector('.permission-rule strong')?.textContent==='git status');
  await page.click('[aria-label="Whitelist 닫기"]');await page.waitForSelector('.permission-panel',{hidden:true});
  // The approval ID remains pinned even when another window cancels it over SSE.
  const taskId=await page.$eval('.thread',e=>e.dataset.task);
  const approval={id:'fixture-approval',task_id:taskId,session_id:'session',tool_name:'Bash',input:{command:'git diff'},status:'pending',created_at:new Date().toISOString(),permission:{version:1,engine:'claude',method:'claude.Bash',kind:'command',lifetime:'once',supported:true,command:['git','diff'],cwd:'/work'}};
  const pushApproval=value=>{for(const stream of streams)stream.write('data: '+JSON.stringify({source:'',message:{type:'approval',approval:value}})+'\n\n')};
  let eventId=90000;
  const pushCard=value=>{const event={id:++eventId,task_id:taskId,session_id:'session',kind:'approval',ts:new Date().toISOString(),payload:{approvalId:value.id,toolName:value.tool_name,input:value.input,decision:'pending'}};for(const stream of streams)stream.write('data: '+JSON.stringify({source:'',message:{type:'event',event}})+'\n\n');return eventId};
  const agyFile={...approval,id:'agy-file',tool_name:'edit_file',input:{Path:'/work/notes.txt'},permission:{
    version:1,engine:'agy',method:'agy.edit_file',kind:'file',lifetime:'once',supported:true,targets:[{path:'/work/notes.txt',action:'write'}]}};
  pushApproval(agyFile);pushCard(agyFile);
  // An icon button: the tooltip and the accessible name both say what it does, and it lines up with its neighbours.
  const addRule='.queue-row .permission-approval button[aria-label="Whitelist에 추가"]';
  await page.waitForSelector(addRule+':enabled');
  assert.deepEqual(await page.$eval(addRule,e=>[e.title,e.textContent,!!e.querySelector('svg.lucide-shield-plus')]),['Whitelist에 추가','',true]);
  assert.ok(await page.$eval('.queue-row',row=>{const mid=e=>{const r=e.getBoundingClientRect();return r.top+r.height/2};return Math.abs(mid(row.querySelector('.permission-approval button'))-mid(row.querySelector('.yes')))<=1}));
  await page.click(addRule);
  await page.waitForSelector('.permission-editor');
  assert.match(await page.$eval('.permission-panel',el=>el.textContent),/#auto에서는 규칙을 저장하고 이번 요청만 허가/);
  assert.match(await page.$eval('.permission-required',el=>el.textContent),/notes[.]txt · 생성·수정/);
  await clickText('.permission-editor button','편집 취소');
  await page.click('[aria-label="Whitelist 닫기"]');await page.waitForSelector('.permission-panel',{hidden:true});
  pushApproval({...agyFile,status:'cancelled'});await page.waitForSelector('.queue-row',{hidden:true});
  const mcpApproval={...approval,id:'mcp-review',tool_name:'mcp__fixture__probe',permission:{version:1,engine:'codex',method:'mcpServer/elicitation/request',kind:'tool',lifetime:'once',supported:true,connection:'verified',tool:'probe',inputDigest:'hmac-sha256:'+'c'.repeat(64),mcp:mcpRegistration}};
  pushApproval(mcpApproval);pushCard(mcpApproval);
  // The fixture thread is #auto: the card says one allow is not enough, and approving names its full reach.
  await page.waitForSelector('.queue-row .permission-approval-note');
  assert.match(await page.$eval('.queue-row .permission-approval-note',e=>e.textContent),/이번 한 번.*연결을 승인하세요/);
  assert.equal(await page.$eval('.queue-row .permission-approval .primary',e=>e.textContent),'MCP 연결 승인…');
  await shot('card');
  const allowedBefore=allowOnly.length;
  await clickText('.queue-row .permission-approval button','MCP 연결');
  await clickText('[aria-modal=true] button','이번 요청만 허가');await page.waitForSelector('[aria-modal=true]',{hidden:true});
  await decisionReceived();
  await page.evaluate(()=>{window.__queueDecisionAt=performance.now()});
  assert.equal(allowOnly.length,allowedBefore+1);assert.equal(mcpPosts,0,'allowing once never approves the connection');
  pushApproval({...mcpApproval,status:'allowed'});await page.waitForSelector('.queue-row',{hidden:true});
  mcpApproval.id='mcp-review-2';pushApproval(mcpApproval);pushCard(mcpApproval);
  await clickText('.queue-row .permission-approval button','MCP 연결');
  await page.waitForFunction(()=>document.querySelector('[aria-modal=true]')?.textContent.includes('fixture-mcp'));
  assert.equal(mcpPosts,0,'opening the review does not grant consent');
  assert.match(await page.$eval('[aria-modal=true]',e=>e.textContent),/모든 #auto Codex 스레드에서 이 서버의 모든 도구.*이 스레드를 포함해/);
  assert.match(await page.$eval('[aria-modal=true]',e=>e.textContent),/#ask에서 함께 적용될 기존 Whitelist/);
  await shot('connection-auto');
  mcpRevision='mcp-r2';await clickText('[aria-modal=true] button','이번 요청 허가');
  await page.waitForFunction(()=>document.querySelector('[aria-modal=true] [role=alert]')?.textContent.includes('최신 내용'));
  await clickText('[aria-modal=true] button','최신 내용 확인');
  await page.waitForFunction(()=>document.querySelector('[aria-modal=true]')?.textContent.includes('fixture-mcp'));
  await clickText('[aria-modal=true] button','이번 요청 허가');await page.waitForSelector('[aria-modal=true]',{hidden:true});assert.equal(mcpPosts,2);
  pushApproval({...mcpApproval,status:'allowed'});await page.waitForSelector('.queue-row',{hidden:true});
  // Missing metadata and unsupported contracts remain visible but cannot register rules.
  for(const [id,permission,reason] of [
    ['legacy',undefined,'권한 정보가 없어'],
    ['unsupported',{...approval.permission,supported:false,reason:'복합 명령은 수동 승인이 필요합니다'},'복합 명령은 수동 승인이 필요합니다'],
  ]){
    const value={...approval,id,permission};pushApproval(value);const cardId=pushCard(value);
    await page.waitForSelector(`[data-post="${cardId}"] .permission-approval button`);
    assert.equal(await page.$eval(`[data-post="${cardId}"] .permission-approval button`,e=>e.disabled),true);
    assert.match(await page.$eval(`[data-post="${cardId}"] .permission-approval-note`,e=>e.textContent),new RegExp(reason));
    await page.waitForFunction(reason=>document.querySelector('.queue-row .permission-approval-note')?.textContent.includes(reason),{},reason);
    assert.equal(await page.$eval('.queue-row .permission-approval button',e=>e.disabled),true);
    pushApproval({...approval,id,status:'cancelled'});await page.waitForSelector('.queue-row',{hidden:true});
  }
  pushApproval({...approval,id:'input-request',permission:{...approval.permission,supported:false,reasonCode:'user_input',reason:'사용자 입력이 필요합니다'}});
  await page.waitForSelector('.queue-row');assert.equal(await page.$('.queue-row .permission-approval'),null);
  assert.match(await page.$eval('.queue-row',e=>e.textContent),/사용자 입력이 필요합니다/);
  pushApproval({...approval,id:'input-request',status:'cancelled'});await page.waitForSelector('.queue-row',{hidden:true});
  pushApproval({...approval,id:'desk-question',tool_name:'desk_request',permission:undefined});
  await page.waitForSelector('.queue-row');assert.equal(await page.$('.queue-row .permission-approval'),null);
  assert.equal(await page.$('.queue-row button[aria-label="일정 기간 전송 허용"]'),null);
  // The queue ignores another decision for 450ms after one; a fast machine gets here sooner.
  await page.waitForFunction(()=>performance.now()>=window.__queueDecisionAt+450);
  await page.click('.queue-row .yes');
  await decisionReceived();
  assert.deepEqual(requestDecisions,[{allow:true}]);
  pushApproval({...approval,id:'desk-question',status:'cancelled'});await page.waitForSelector('.queue-row',{hidden:true});
  const from={workspace_id:'구현 작업공간',task_id:taskId,title:'구현',label:'프로젝트#8'};
  const to={workspace_id:'검토 작업공간',task_id:'target',title:'검토',label:'프로젝트#7'};
  const inquiry={...approval,id:'desk-recurring',tool_name:'desk_request',permission:undefined,input:{to:'@프로젝트#7',description:'검토 결과를 알려주세요.',request_pair:{from,to,can_grant:true}}};
  pushApproval(inquiry);const inquiryPost=pushCard(inquiry);
  await page.waitForSelector(`[data-post="${inquiryPost}"] button[aria-label="일정 기간 전송 허용"]`);
  await page.click('.queue-row button[aria-label="일정 기간 전송 허용"]');
  const dialog='[role=dialog][aria-label="일정 기간 전송 허용"]';
  await page.waitForSelector(dialog+' time');
  const expiryTime=()=>page.$eval(dialog+' time',node=>Date.parse(node.dateTime));
  const firstExpiry=await expiryTime();
  assert.ok(Math.abs(firstExpiry-Date.now()-3600000)<35000);
  assert.match(await page.$eval(dialog,el=>el.textContent),/측정 작업 .*@측정#.*구현 작업공간.*검토.*@프로젝트#7.*검토 작업공간/);
  assert.match(await page.$eval(dialog,el=>el.textContent),/검토 결과를 알려주세요/);
  await chooseSelect(page,dialog+' select','240');
  assert.ok(Math.abs((await expiryTime())-firstExpiry-3*3600000)<35000);
  await chooseSelect(page,dialog+' select','custom');
  assert.equal(await page.$eval(dialog+' button.primary',el=>el.disabled),true);
  await page.type(dialog+' input[type=number]','90');
  assert.deepEqual(requestDecisions,[{allow:true}]);
  // A picked date and time: an empty or past value blocks approval and says why, also when it passes while open.
  const untilInput=dialog+' input[type=datetime-local]',approveUntil=dialog+' button.primary';
  const setUntil=value=>page.$eval(untilInput,(el,value)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}))},value);
  const blocked=reason=>page.waitForFunction((dialog,reason)=>{const el=document.querySelector(dialog);return el.querySelector('button.primary').disabled&&!el.querySelector('time')&&el.querySelector('[role=status]')?.textContent.includes(reason)},{},dialog,reason);
  await chooseSelect(page,dialog+' select','until');
  await page.waitForSelector(approveUntil+':enabled');
  assert.ok(Math.abs((await expiryTime())-Date.now()-3600000)<65000,'starts an hour ahead like the management dialog');
  await setUntil('');await blocked('모두 입력');
  await setUntil('2020-01-01T09:00');await blocked('지금보다 늦은');
  assert.equal(await page.$eval(untilInput,el=>el.max),'9999-12-31T23:59');
  // WebKit parses a five-digit year; make Chrome do the same so the check does not lean on V8 rejecting it.
  const mistyped='20266-01-15T10:30',parseLikeWebKit=()=>page.evaluate(mistyped=>{const parse=Date.parse;window.restoreParse=()=>{Date.parse=parse};Date.parse=value=>value===mistyped?Date.UTC(20266,0,15,1,30):parse(value)},mistyped);
  await parseLikeWebKit();
  await setUntil(mistyped);assert.equal(await page.$eval(untilInput,el=>el.value),mistyped);await blocked('연도를 네 자리로');
  const pickedUntil=await page.evaluate(()=>{const d=new Date();d.setDate(d.getDate()+3);d.setHours(18,30,0,0);return {value:new Date(d-d.getTimezoneOffset()*60000).toISOString().slice(0,16),at:d.getTime()}});
  await page.evaluate(()=>window.restoreParse());
  await setUntil(pickedUntil.value);await page.waitForSelector(approveUntil+':enabled');
  assert.equal(await expiryTime(),pickedUntil.at);
  if(process.env.PERMISSION_SCREENSHOTS)await page.screenshot({path:'tmp/shots/until-desktop.png'});
  await page.evaluate(()=>{window.originalNow=Date.now;Date.now=()=>window.originalNow()+4*86400000});
  await blocked('지금보다 늦은');
  if(process.env.PERMISSION_SCREENSHOTS)await page.screenshot({path:'tmp/shots/until-desktop-past.png'});
  await page.evaluate(()=>{Date.now=window.originalNow;delete window.originalNow});
  await page.waitForSelector(approveUntil+':enabled');await page.click(approveUntil);await page.waitForSelector(dialog,{hidden:true});
  const untilDecision=requestDecisions.pop();
  assert.equal(untilDecision.requestGrantExpiresAt,pickedUntil.at,'the picked time is sent as it is');
  assert.ok(untilDecision.requestGrantMinutes*60000>=pickedUntil.at-Date.now(),'the minutes never end before the picked time');
  pushApproval({...inquiry,status:'allowed'});await page.waitForSelector('.queue-row',{hidden:true});
  // The original choices still work on the next request.
  inquiry.id='desk-recurring-2';pushApproval(inquiry);
  await page.waitForSelector('.queue-row button[aria-label="일정 기간 전송 허용"]:enabled');
  await page.click('.queue-row button[aria-label="일정 기간 전송 허용"]');await page.waitForSelector(dialog+' time');
  await chooseSelect(page,dialog+' select','custom');await page.type(dialog+' input[type=number]','90');
  const displayedDeadline=await page.$eval(dialog,el=>{
   const end=Date.parse(el.querySelector('time').dateTime);el.querySelector('button.primary').click();return end;
  });
  await page.waitForSelector(dialog,{hidden:true});
  assert.deepEqual(requestDecisions.at(-1),{allow:true,requestGrantMinutes:90,requestGrantExpiresAt:displayedDeadline});
  pushApproval({...inquiry,status:'allowed'});await page.waitForSelector('.queue-row',{hidden:true});
  const workspace_id='00000000-0000-4000-8000-000000000001';
  activeGrants=[{id:'grant1',from:{...from,workspace_id},to:{...to,task_id:'t1',workspace_id},expires_at:new Date(Date.now()+5400000).toISOString(),approved_by:'operator'}];
  await page.click('.thread [aria-label="컬럼 메뉴"]');await clickText('.menu button','에이전트 간 전송 권한');
  const list='[role=dialog][aria-label="에이전트 간 전송 권한"]';
  await page.waitForSelector(list+' time');
  const direction=list+' .request-direction';
  assert.equal(await page.$eval(direction,el=>el.textContent.trim()),'측정 작업 9 @측정#10 → 측정 작업 1 @측정#2');
  assert.deepEqual(await page.$$eval(direction+' .mention',nodes=>nodes.map(el=>el.textContent)),['@측정#10','@측정#2']);
  assert.ok(await page.$eval(direction+' bdi',(el,id)=>el.title.includes(id),workspace_id));
  const original=Date.parse(activeGrants[0].expires_at);
  await clickText(list+' button','기간 연장');
  const listUntil=list+' input[type=datetime-local]',extended=await page.$eval(listUntil,el=>el.value);
  const setListUntil=value=>page.$eval(listUntil,(el,value)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}))},value);
  const listBlocked=()=>page.waitForFunction(list=>{const el=document.querySelector(list);return el.querySelector('button.primary').disabled&&el.textContent.includes('연도를 네 자리로')},{},list);
  await parseLikeWebKit();await setListUntil(mistyped);await listBlocked();
  await page.evaluate(()=>window.restoreParse());await setListUntil(extended);await page.waitForSelector(list+' button.primary:enabled');
  await clickText(list+' button','연장 확인');
  await page.waitForFunction((sel,old)=>Date.parse(document.querySelector(sel+' time')?.dateTime)>old,{},list,original);
  assert.ok(Date.parse(activeGrants[0].expires_at)>original);
  await clickText(list+' button','권한 철회');
  await page.waitForFunction(sel=>document.querySelector(sel)?.textContent.includes('등록된 전송 권한이 없습니다'),{},list);
  assert.deepEqual(revoked,['grant1']);await page.keyboard.press('Escape');
  await page.waitForSelector(list,{hidden:true});
  await page.click('.settings-button');
  await clickText('.settings-nav button','러너·세션');
  await clickText('.settings-row','열린 세션');
  await page.click('.session-row:has([title^="측정 작업 0 ·"]) .session-grants');
  await clickText(list+' button','전송 대상 추가');
  assert.equal(await page.$(list+' option[value=t0]'),null);
  await chooseSelect(page,list+' select','t1');
  const submit=list+' .form-actions .primary';
  await page.waitForSelector(submit+':enabled');
  const newUntil=await page.$eval(listUntil,el=>el.value);
  await parseLikeWebKit();await setListUntil(mistyped);await listBlocked();
  await page.evaluate(()=>window.restoreParse());await setListUntil(newUntil);await page.waitForSelector(submit+':enabled');
  await page.evaluate(()=>{window.originalNow=Date.now;Date.now=()=>window.originalNow()+7200000;});
  await page.waitForSelector(submit+':disabled');
  await page.evaluate(()=>{Date.now=window.originalNow;delete window.originalNow;});
  await page.waitForSelector(submit+':enabled');
  await clickText(list+' button','전송 허용');
  await page.waitForSelector(list+' time');
  await page.keyboard.press('Escape');
  await page.waitForSelector(list,{hidden:true});
  await page.keyboard.press('Escape');
  await page.waitForSelector('.settings-nav',{hidden:true});
  pushApproval({...approval,id:'turn-request',permission:{...approval.permission,kind:'turn',lifetime:'turn',targets:[{path:'/work',action:'write',tree:true}]}});
  await page.waitForFunction(()=>document.querySelector('.queue-row .yes')?.textContent==='이번 턴에 허가');
  assert.match(await page.$eval('.queue-row .permission-approval-note',e=>e.textContent),/현재 턴/);
  await page.click('.queue-row .permission-approval button');await page.waitForSelector('.permission-editor');
  assert.equal(await page.$eval('.permission-body > .form-actions .primary',e=>e.textContent),'규칙 저장하고 이번 턴에 허가');
  await page.click('[aria-label="Whitelist 닫기"]');await clickText('[aria-modal=true] button','버리고 이동');await page.waitForSelector('.permission-panel',{hidden:true});
  pushApproval({...approval,id:'turn-request',status:'cancelled'});await page.waitForSelector('.queue-row',{hidden:true});
  pushApproval(approval);
  await page.waitForSelector('.queue-row .permission-approval button:not(:disabled)');
  await page.click('.queue-row .permission-approval button');
  await page.waitForSelector('.permission-editor');
  for(const stream of streams)stream.write('data: '+JSON.stringify({source:'',message:{type:'approval',approval:{...approval,status:'cancelled'}}})+'\n\n');
  await page.waitForFunction(()=>document.querySelector('.permission-panel')?.textContent.includes('요청이 종료'));
  assert.equal(await page.$eval('.permission-body > .form-actions .primary',e=>e.disabled),true);assert.equal(puts,4);
  await page.click('[aria-label="Whitelist 닫기"]');await clickText('[aria-modal=true] button','버리고 이동');await page.waitForSelector('.permission-panel',{hidden:true});
  // The consent payload stays pinned even if SSE removes the approval before receipt recovery.
  const combined={...mcpApproval,id:'combined-consent'};pushApproval(combined);pushCard(combined);
  await page.waitForSelector(addRule+':enabled');await page.click(addRule);await page.waitForSelector('.permission-editor');
  await page.waitForSelector('.permission-required input[type=checkbox]');
  assert.match(await page.$eval('.permission-consent-scope',e=>e.textContent),/좁게 정해도 서버 전체가 허가됩니다/);
  assert.equal(await page.$eval('.permission-editor label input',e=>e.disabled),true,'the tool comes from the request');
  assert.equal(await page.$('.permission-editor option[value=connection]'),null);
  await shot('panel-approval');
  await clickText('.permission-body > .form-actions button','연결 승인·규칙 저장');
  await page.waitForFunction(()=>document.querySelector('.permission-panel [role=alert]')?.textContent.includes('먼저 확인'));
  await page.click('.permission-required input[type=checkbox]');
  fail='pending';await clickText('.permission-body > .form-actions button','연결 승인·규칙 저장');
  await page.waitForFunction(()=>document.querySelector('.permission-body > .form-actions .primary')?.textContent==='접수 결과 확인');
  const first=submissions.at(-1);assert.ok(first.body.mcpReview);
  pushApproval({...combined,status:'allowed'});
  await page.waitForFunction(()=>document.querySelector('.permission-panel')?.textContent.includes('요청이 종료되었습니다'));
  fail=false;await clickText('.permission-body > .form-actions button','접수 결과 확인');
  await page.waitForSelector('.permission-panel',{hidden:true});
  assert.deepEqual(submissions.at(-1),first,'receipt recovery uses the exact original body and operation ID');
  // Tool rules show whose connection they use, and a rules change rereads the connection names.
  const toolRule=(id,connection,extra)=>({id,scope:'hub',scopeId:'hub',engines:'*',kind:'tool',runnerId:'runner',target:id,match:'inputs',connection,...extra});
  const known='codex:mcp:'+mcpRegistration.key;
  rules={revision:'names-1',items:[toolRule('other-engine','claude:mcp:'+'d'.repeat(64)),toolRule('other-runner',known,{runnerId:'elsewhere'}),toolRule('unlisted','codex:mcp:'+'e'.repeat(64))]};
  await page.evaluate(taskId=>window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId}})),taskId);
  await page.waitForFunction(()=>document.querySelector('.permission-list')?.textContent.includes('등록 기록이 없는 연결'));
  assert.match(await page.$eval('.permission-list',e=>e.textContent),/other-engineClaude의 연결.*other-runner다른 러너의 연결 · Codex.*unlisted등록 기록이 없는 연결 · Codex/);
  connections=[{registration:{...mcpRegistration,target:'HTTP https://fixture.test'},state:'approved'}];
  rules={revision:'names-2',items:[...rules.items,toolRule('whole-server',known,{match:'connection'}),toolRule('desk_reply',known)]};pushRules();
  await page.waitForFunction(()=>document.querySelector('.permission-list')?.textContent.includes('desk_replyfixture-mcp · Codex모든 입력 · 허브 전체'));
  await shot('panel-rules');
  await clickText('.permission-panel button','규칙 추가');
  assert.equal(await page.$('.permission-editor option[value=tool]'),null,'tool rules start from a card');
  await clickText('.permission-editor button','편집 취소');
  await clickText('.permission-scopes button','허브 전체');
  await page.evaluate(()=>[...document.querySelectorAll('.permission-list .permission-rule')].find(e=>e.textContent.startsWith('이 연결의 모든 도구')).querySelector('button').click());
  await page.waitForSelector('.permission-editor option[value=connection]');
  assert.match(await page.$eval('.permission-editor',e=>e.textContent),/나중에 추가되는 도구까지/);
  await clickText('.permission-editor button','편집 취소');
  await page.click('[aria-label="Whitelist 닫기"]');await page.waitForSelector('.permission-panel',{hidden:true});
  // What the hub allowed by itself, and what was allowed while saving a rule, read differently.
  const decide=(id,payload)=>{for(const stream of streams)stream.write('data: '+JSON.stringify({source:'',message:{type:'event',event:{id:++eventId,task_id:taskId,session_id:'session',kind:'approval',ts:new Date().toISOString(),payload:{approvalId:id,toolName:'mcp__fixture',decision:'allowed',...payload}}}})+'\n\n')};
  const proof={revision:'r',at:'now',rules:[toolRule('probe',known)]};
  const byConsent=pushCard({...mcpApproval,id:'by-consent'});decide('by-consent',{mcpConsent:{name:'fixture-mcp',source:'plugin',generation:1,tool:'probe'}});
  const bySaving=pushCard({...mcpApproval,id:'by-saving'});decide('by-saving',{savedRules:proof});
  const older=pushCard({...mcpApproval,id:'older'});decide('older',{whitelist:proof});
  await page.waitForFunction(id=>document.querySelector(`[data-post="${id}"] .resolution`)?.textContent.includes('규칙을 저장하며 직접 승인'),{},older);
  const outcome=id=>page.$eval(`[data-post="${id}"] .resolution`,e=>e.textContent);
  assert.match(await outcome(byConsent),/자동 허가.*MCP 연결 승인으로 허가.*도구 probe/);
  assert.match(await outcome(bySaving),/승인함.*규칙을 저장하며 직접 승인/);assert.doesNotMatch(await outcome(bySaving),/Whitelist로 허가/);
  await shot('records');connections=[];
  // In #ask a connection alone does not stop the questions, so neither the card nor the dialog says it does.
  const state=await page.evaluate(async()=>(await fetch("/api/state")).json());
  const setMode=permission_mode=>{for(const stream of streams)stream.write('data: '+JSON.stringify({source:'',message:{type:'task',task:{...state.tasks.find(t=>t.id===taskId),permission_mode}}})+'\n\n')};
  for(const [permission_mode,note,scope] of [['default',/연결 승인과 맞는 Whitelist 규칙이 모두 필요/,/이 스레드는 #ask라서 규칙에 맞는 도구만/],[null,/#ask에서는 맞는 Whitelist 규칙도 필요/,/#ask 스레드에서는 규칙에 맞는 도구만/]]){
   setMode(permission_mode);const asked={...mcpApproval,id:'asked-'+permission_mode,permission:{...mcpApproval.permission,mcp:{...mcpRegistration,source:'desk'}}};pushApproval(asked);
   await page.waitForFunction(source=>new RegExp(source).test(document.querySelector('.queue-row .permission-approval-note')?.textContent),{},note.source);
   assert.equal(!!await page.$('.queue-row .permission-approval .primary'),permission_mode===null);
   await clickText('.queue-row .permission-approval button','MCP 연결');
   await page.waitForSelector('[aria-modal=true] .permission-consent-scope');
   const text=await page.$eval('.permission-consent-scope',e=>e.textContent);assert.match(text,/모든 #auto Codex 스레드/);assert.match(text,scope);
   assert.equal(text.includes('이 스레드를 포함해'),permission_mode===null);
   if(permission_mode)await shot('connection-ask');
   if(permission_mode===null){await page.focus('[aria-modal=true] .btn');await page.keyboard.press('Enter');}
   else await clickText('[aria-modal=true] button','닫기');
   await page.waitForSelector('[aria-modal=true]',{hidden:true});pushApproval({...asked,status:'cancelled'});await page.waitForSelector('.queue-row',{hidden:true});
  }
  setMode('auto');
  // A persisted tool input is never reconstructed as {}, and unrelated edits preserve its digest.
  rules={revision:'digest-rule',items:[{id:'tool-rule',scope:'thread',scopeId:taskId,engines:'*',kind:'tool',runnerId:'runner',target:'lookup',match:'exact',connection:'verified-connection',inputDigest:'hmac-sha256:'+'a'.repeat(64)}]};
  await page.evaluate(taskId=>window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId}})),taskId);
  await page.waitForFunction(()=>document.querySelector('.permission-rule strong')?.textContent==='lookup');
  await clickText('.permission-rule button','수정');
  await page.waitForSelector('.permission-input-preserved');
  assert.equal(await page.$('.permission-editor textarea'),null);
  assert.match(await page.$eval('.permission-input-preserved',e=>e.textContent),/원문 미보관/);
  const scopeSelect=await page.evaluateHandle(()=>[...document.querySelectorAll('.permission-editor label')].find(e=>e.textContent.startsWith('규칙 범위')).querySelector('select'));await chooseSelect(page,scopeSelect,'project');
  await clickText('.permission-body > .form-actions button','변경 저장');await page.waitForSelector('.permission-editor',{hidden:true});
  assert.equal(lastSubmitted.items[0].inputDigest,'hmac-sha256:'+'a'.repeat(64));assert.equal(Object.hasOwn(lastSubmitted.items[0],'input'),false);
  assert.equal(lastSubmitted.items[0].scope,'project');
  await clickText('.permission-rule button','출처로 이동');await clickText('.permission-rule button','수정');
  await clickText('.permission-input-preserved button','입력 조건 변경');
  await page.waitForSelector('.permission-editor textarea');assert.equal(await page.$eval('.permission-editor textarea',e=>e.value),'');
  await clickText('.permission-body > .form-actions button','변경 저장');assert.match(await page.$eval('[role=alert]',e=>e.textContent),/새 입력/);
  await page.type('.permission-editor textarea',JSON.stringify({token:'new-secret-fixture'}));
  await clickText('.permission-body > .form-actions button','변경 저장');await page.waitForSelector('.permission-editor',{hidden:true});
  assert.deepEqual(lastSubmitted.items[0].input,{token:'new-secret-fixture'});assert.equal(Object.hasOwn(lastSubmitted.items[0],'inputDigest'),false);
  assert.equal(Object.hasOwn(rules.items[0],'input'),false);assert.equal(rules.items[0].inputDigest,'hmac-sha256:'+'b'.repeat(64));
  await clickText('.permission-rule button','수정');await page.waitForSelector('.permission-input-preserved');
  assert.equal(await page.$('.permission-editor textarea'),null);assert.equal(await page.$eval('.permission-panel',e=>e.textContent.includes('new-secret-fixture')),false);
  await clickText('.permission-editor button','편집 취소');await page.click('[aria-label="Whitelist 닫기"]');await page.waitForSelector('.permission-panel',{hidden:true});
  await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
  await page.waitForSelector('[data-col="phone"] [data-post]');
  await page.tap('[data-col="phone"] [data-post]');
  const more = 'button[aria-label="스레드 더보기"]';
  await page.waitForSelector(more,{visible:true});
  await page.tap(more);
  await page.waitForSelector('.mobile-thread-menu');
  await page.tap(more);
  await page.waitForSelector('.mobile-thread-menu',{hidden:true});
  await page.focus(more);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.textContent === '권한 규칙 관리');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement?.textContent),'코드뷰');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.mobile-thread-menu',{hidden:true});
  assert.equal(await page.$eval(more,button => document.activeElement === button && button.ariaExpanded === 'false'),true);
  await page.keyboard.press('Space');
  await page.waitForSelector('.mobile-thread-menu');
  await page.tap('::-p-aria(권한 규칙 관리[role="menuitem"])');
  await page.waitForSelector('.permission-panel');
  await page.$eval('.thread',async e=>{await Promise.all(e.getAnimations().map(a=>a.finished.catch(()=>{})))});
  if(process.env.PERMISSION_SCREENSHOTS)await page.screenshot({path:'tmp/whitelist-mobile.png'});
  const bounds=await page.$eval('.permission-panel',e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right,width:innerWidth}});
  assert.ok(bounds.left>=0&&bounds.right<=bounds.width,JSON.stringify(bounds));
  await page.click('[aria-label="Whitelist 닫기"]');await page.waitForSelector('.permission-panel',{hidden:true});
  if(process.env.PERMISSION_SCREENSHOTS){
   const narrow={...mcpApproval,id:'narrow'};pushApproval(narrow);const card=`[data-post="${pushCard(narrow)}"]`;
   await page.waitForSelector(card+' .permission-approval');await page.click('[aria-label="응답 대기 접기"]');await page.$eval(card,e=>e.scrollIntoView({block:'center'}));await shot('narrow-card');
   await page.$eval(card+' .permission-approval .primary',e=>e.click());await page.waitForSelector('.permission-consent-scope');await shot('narrow-connection');
   await clickText('[aria-modal=true] button','닫기');
   await page.$eval(card+' .permission-approval button:last-of-type',e=>e.click());await page.waitForSelector('.permission-panel .permission-consent-scope');await shot('narrow-panel');
   await page.click('[aria-label="Whitelist 닫기"]');await clickText('[aria-modal=true] button','버리고 이동');await page.waitForSelector('.permission-panel',{hidden:true});
   pushApproval({...narrow,status:'cancelled'});await page.waitForSelector(card+' .permission-approval',{hidden:true});
  }
  await page.tap('[aria-label="스레드 더보기"]');
  await page.tap('::-p-aria(코드뷰[role="menuitem"])');
  await page.waitForSelector('.code-panel',{visible:true});
  assert.deepEqual(errors,[]);
 }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
