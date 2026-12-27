// Message windows stay reachable for live events in every state of opening them; review of #29 reproduced these.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

let browser;
// Browser startup has its own budget; individual interactions keep their existing limits.
before(async()=>{browser=await puppeteer.launch({timeout:45000,executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:process.platform==='linux'?['--no-sandbox']:[]});},{timeout:60000});
after(async()=>{
  const child=browser?.process();
  try{
    await browser?.close();
    if(child)assert.equal(child.exitCode,0,'test browser must exit normally');
  }finally{
    if(child&&(child.exitCode!==null||child.signalCode!==null))for(const stream of child.stdio)stream?.destroy();
  }
});

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function fixture(opts={}){
  const data=interactionData(opts.feedSize??4,'short'),dist=resolve(import.meta.dirname,'../../web/dist'),streams=[];
  const all=Array.from({length:50},(_,i)=>i+1);
  const text={};
  const special={},sends=[],taskPatch={};
  const event=id=>({id,task_id:'t0',session_id:'s0',kind:special[id]?.kind??'assistant',ts:'2026-11-25T00:00:00Z',payload:special[id]?.payload??{text:text[id]??`메시지 ${id}`}});
  const push=id=>{all.push(id);for(const s of streams)s.write(`data: ${JSON.stringify({source:'',message:{type:'event',event:event(id)}})}\n\n`);};
  const ctl={aroundDelay:0,afterDelay:0,onAround:null,onAfter:null,aroundStatus:{}};
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('retry: 200\n\ndata: {"source":"","connected":true}\n\n');streams.push(res);req.on('close',()=>streams.splice(streams.indexOf(res),1));return;}
    if(req.method==='POST'&&/\/tasks\/[^/]+\/(?:messages|async-answers)$/.test(url.pathname)){let raw='';for await(const chunk of req)raw+=chunk;sends.push(JSON.parse(raw));if(ctl.answerWait)await ctl.answerWait;res.writeHead(opts.answerStatus??200,{'content-type':'application/json'}).end(JSON.stringify({task_id:'t0',...opts.receipt}));return;}
    if(url.pathname.startsWith('/api/')){
      let body=data(url)??[];
      if(url.pathname==='/api/state')body={...body,projects:opts.projects??body.projects,tasks:[...body.tasks,...Array.from({length:opts.extraTasks??0},(_,i)=>({...body.tasks[0],id:`t${10+i}`,seq:11+i,title:`숨은 작업 ${i}`,last_event:undefined,created_at:'2020-01-01T00:00:00Z',updated_at:new Date(Date.UTC(2020,0,1-i)).toISOString()}))].map(task=>({...task,pending_asks:[],...taskPatch[task.id]}))};
      if(/^\/api\/tasks\/[^/]+$/.test(url.pathname))body=(data(new URL('/api/state',url)).tasks.find(task=>task.id===url.pathname.split('/').at(-1)))??null;
      if(url.pathname==='/api/message-sources')body=[{sourceId:'',workspaceId:'local-workspace'}];
      if(/\/tasks\/[^/]+\/events$/.test(url.pathname)){
        if(url.searchParams.has('around')){
          const id=Number(url.searchParams.get('around'));
          if(ctl.aroundStatus[id]){res.writeHead(ctl.aroundStatus[id],{'content-type':'application/json'}).end(JSON.stringify({error:'없는 메시지'}));return;}
          const max=Math.max(...all);
          body={events:all.filter(i=>i>=id-100&&i<=id+100).map(event),more:false,newer:all.some(i=>i>id+100)};
          void max;
          if(ctl.onAround)await ctl.onAround();
          if(ctl.aroundDelay)await sleep(ctl.aroundDelay);
        }
        else if(url.searchParams.has('after')){
          const after=Number(url.searchParams.get('after'));body={events:all.filter(i=>i>after).map(event),more:false,incremental:true};
          if(ctl.onAfter)await ctl.onAfter();
          if(ctl.afterDelay)await sleep(ctl.afterDelay);
        }
        else body={events:all.map(event),more:false};
      }
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  let context, page;
  try { context=await browser.createBrowserContext();page=await context.newPage();page.setDefaultTimeout(7000); }
  catch(error){await context?.close();server.closeAllConnections();await new Promise(r=>server.close(r));throw error;}
  const origin=`http://127.0.0.1:${server.address().port}`;
  const buttons=()=>page.$$eval('.thread-content .older-posts button',n=>n.map(x=>x.textContent));
  const close=async()=>{try{await context.close();}finally{server.closeAllConnections();await new Promise(r=>server.close(r));}};
  return {page,origin,push,ctl,all,text,special,sends,taskPatch,streams,buttons,close,data,link:id=>`${origin}/?message=1&source=local-workspace&task=t0&event=${id}`};
}

test('an event that arrives while the first message window loads is still offered', {timeout:30000}, async()=>{
  const f=await fixture();
  try{
    // The hub answers (newest = 50) and then, before the response reaches the browser, event 51 is published.
    f.ctl.onAround=async()=>{f.ctl.onAround=null;setTimeout(()=>f.push(51),300);};
    f.ctl.aroundDelay=800;
    await f.page.goto(f.link(48),{waitUntil:'domcontentloaded'});
    await f.page.waitForSelector('.thread-content [data-post="48"].flash');
    await sleep(800);
    const b=await f.buttons();
    assert.ok(b.includes('다음 기록 더 보기'),'event 51 arrived after the window was read, so 다음 기록 더 보기 must be offered');
  }finally{await f.close();}
});

test('an event that arrives while the next page loads is still offered', {timeout:30000}, async()=>{
  const f=await fixture();
  try{
    // window around 10 reaches 110 only: generate 1..120 so newer=true
    for(let i=51;i<=120;i++)f.all.push(i);
    await f.page.goto(f.link(10),{waitUntil:'domcontentloaded'});
    await f.page.waitForSelector('.thread-content [data-post="10"].flash');
    assert.ok((await f.buttons()).includes('다음 기록 더 보기'));
    // The hub computes the page (111..120), then event 121 is published before the response arrives.
    f.ctl.afterDelay=700;
    f.ctl.onAfter=async()=>{setTimeout(()=>f.push(121),300);};
    await f.page.evaluate(()=>[...document.querySelectorAll('.thread-content .older-posts button')].find(n=>n.textContent==='다음 기록 더 보기').click());
    await f.page.waitForSelector('.thread-content [data-post="120"]');
    await sleep(800);
    const b=await f.buttons();
    assert.ok(b.includes('다음 기록 더 보기'),'event 121 is newer than the page, so 다음 기록 더 보기 must be offered');
  }finally{await f.close();}
});

test('after a failed link open, a new event of the window still shown is offered', {timeout:30000}, async()=>{
  const f=await fixture();
  try{
    await f.page.goto(f.link(48),{waitUntil:'domcontentloaded'});
    await f.page.waitForSelector('.thread-content [data-post="48"].flash');
    assert.ok(!(await f.buttons()).includes('다음 기록 더 보기'));
    f.ctl.aroundStatus[7]=404;
    await f.page.evaluate(h=>window.dispatchEvent(new CustomEvent('desk-message-open',{detail:h})),f.link(7));
    await f.page.waitForFunction(()=>document.body.textContent.includes('없는 메시지'));
    f.push(51);
    await sleep(1000);
    const b=await f.buttons();
    assert.ok(b.includes('다음 기록 더 보기')||await f.page.$('.thread-content [data-post="51"]'),'event 51 must be reachable');
  }finally{await f.close();}
});

test('a malformed agent-desk link in Markdown is plain text', {timeout:30000}, async()=>{
  const f=await fixture();
  try{
    f.text[48]='[bad](agent-desk://open?message=1&task=t0) [bad2](agent-desk://evil?message=1&source=local-workspace&task=t0&event=1) [good](agent-desk://open?message=1&source=local-workspace&task=t0&event=1)';
    await f.page.goto(f.link(48),{waitUntil:'domcontentloaded'});
    await f.page.waitForSelector('.thread-content [data-post="48"].flash');
    const anchors=await f.page.$$eval('.thread-content [data-post="48"] a',n=>n.map(a=>({text:a.textContent,href:a.getAttribute('href'),target:a.target})));
    assert.ok(!anchors.some(a=>a.text.startsWith('bad')),'malformed agent-desk links must not be rendered as links');
  }finally{await f.close();}
});

test('a window cut before the answer keeps an answered Codex question from taking a second reply', {timeout:30000}, async()=>{
  const f=await fixture();
  try{
    // The question at 10 is answered at 250, beyond the window that ends at 110.
    for(let id=51;id<=260;id++)f.all.push(id);
    f.special[10]={kind:'assistant',payload:{text:'어느 쪽으로 할까요?',questions:[{title:'방향',options:['A','B']}]}};
    f.special[250]={kind:'user',payload:{text:'A'}};
    await f.page.goto(f.link(10),{waitUntil:'domcontentloaded'});
    await f.page.waitForSelector('.thread-content [data-post="10"] .ask-card');
    const state=await f.page.$eval('.thread-content [data-post="10"] .ask-card',card=>({
      disabled:[...card.querySelectorAll('.ask-opt')].every(button=>button.disabled),note:card.querySelector('.resolution')?.textContent}));
    assert.equal(state.disabled,true,'the choices are not live');
    assert.equal(state.note,'지금 답을 기다리는 질문이 아닙니다');
    await f.page.$eval('.thread-content [data-post="10"] .ask-opt',button=>button.click());
    await sleep(300);
    assert.deepEqual(f.sends,[],'no second reply is sent');
  }finally{await f.close();}
});

test('events recorded while the stream is down are offered once it reconnects', {timeout:30000}, async()=>{
  const f=await fixture();
  try{
    await f.page.goto(f.link(48),{waitUntil:'domcontentloaded'});
    await f.page.waitForSelector('.thread-content [data-post="48"].flash');
    assert.ok(!(await f.buttons()).includes('다음 기록 더 보기'));
    // The stream drops, 51..55 are recorded meanwhile, and the reconnect snapshot reports the newest of them.
    for(const stream of [...f.streams])stream.end();
    for(let id=51;id<=55;id++)f.all.push(id);
    f.taskPatch.t0={last_event:{id:55,task_id:'t0',session_id:'s0',kind:'assistant',ts:'2026-11-25T00:00:01Z',payload:null}};
    await f.page.waitForFunction(()=>[...document.querySelectorAll('.thread-content button')].some(button=>button.textContent==='다음 기록 더 보기'),{timeout:5000});
  }finally{await f.close();}
});

test('an approval decided past the end of the window is not called expired', {timeout:30000}, async()=>{
  const f=await fixture();
  try{
    for(let id=51;id<=200;id++)f.all.push(id);
    f.special[12]={kind:'approval',payload:{approvalId:'ap1',toolName:'Bash',input:{command:'ls'},decision:'pending'}};
    f.special[150]={kind:'approval',payload:{approvalId:'ap1',decision:'allowed'}};
    await f.page.goto(f.link(9),{waitUntil:'domcontentloaded'});
    await f.page.waitForSelector('.thread-content [data-post="12"] .resolution');
    assert.equal(await f.page.$eval('.thread-content [data-post="12"] .resolution',node=>node.textContent),'처리됨');
  }finally{await f.close();}
});

test('in the live thread an earlier unanswered Codex question still takes an answer', {timeout:30000}, async()=>{
  const f=await fixture();
  try{
    f.special[44]={kind:'assistant',payload:{text:'질문 1',questions:[{title:'DB',options:['sqlite','pg']}]}};
    f.special[46]={kind:'assistant',payload:{text:'질문 2',questions:[{title:'언어',options:['ts','rust']}]}};
    // The hub reports every unanswered question, with the newest retained for older clients.
    f.taskPatch.t0={pending_asks:[44,46].map(event_id=>({event_id,text:'질문',ts:'2026-11-25T00:00:00Z'})),pending_ask:{event_id:46,text:'질문 2',ts:'2026-11-25T00:00:00Z'}};
    await f.page.goto(f.link(44),{waitUntil:'domcontentloaded'});
    await f.page.waitForSelector('.thread-content [data-post="44"].flash');
    await f.page.evaluate(()=>[...document.querySelectorAll('.thread-content button')].find(button=>button.textContent==='최신으로').click());
    await f.page.waitForFunction(()=>!document.querySelector('.thread-content .older-posts'));
    await f.page.waitForSelector('.thread-content [data-post="44"] .ask-card');
    const locked=await f.page.$eval('.thread-content [data-post="44"] .ask-card',card=>[...card.querySelectorAll('.ask-opt')].every(button=>button.disabled));
    assert.equal(locked,false);
  }finally{await f.close();}
});


test('a follow-up waiting for an unanswered question shows its reason', {timeout:30000}, async()=>{
 const f=await fixture();
 try {
  f.taskPatch.t0={status:'done',request_wait:'pending',request_wait_reason:'question'};
  await f.page.goto(f.link(48),{waitUntil:'domcontentloaded'});
  await f.page.waitForSelector('.thread-head .badge[aria-label="미답 질문으로 후속 작업 대기"]');
  await f.page.click('.thread-details-toggle');
  await f.page.waitForFunction(()=>document.querySelector('.detail-status')?.innerText.includes('미답 질문으로 후속 작업 대기'));
  f.taskPatch.t0={status:'done',request_wait:'pending'};
  const task=(await (await fetch(f.origin+'/api/state')).json()).tasks.find(t=>t.id==='t0');
  for(const stream of f.streams)stream.write(`data: ${JSON.stringify({source:'',message:{type:'task',task}})}\n\n`);
  await f.page.waitForFunction(()=>document.querySelector('.detail-status')?.innerText.includes('문의 후속 작업 대기'));
  assert.equal(await f.page.evaluate(()=>document.body.textContent.includes('미답 질문으로 후속 작업 대기')),false);
 } finally {await f.close();}
});


test('inline thread composer keeps controls beside text, including at phone widths', async()=>{
  const f=await fixture();
  f.taskPatch.t0={status:'running'};
  try {
    await f.page.evaluateOnNewDocument(()=>{window.__AGENT_DESK_APP__=true;});
    await f.page.goto(f.link(48),{waitUntil:'domcontentloaded'});
    await f.page.waitForSelector('.inline-reply textarea');
    if(await f.page.$('.cmp-head [aria-label="닫기"]')) await f.page.click('.cmp-head [aria-label="닫기"]');
    for(const width of [1200,390,320]){
      await f.page.setViewport({width,height:850});
      await f.page.waitForSelector('.inline-reply textarea',{visible:true});
      await f.page.waitForFunction(phone=>!!document.querySelector('.deck.phone')===phone,{},width<500);
      const layout=await f.page.$eval('.inline-reply',box=>{
        const rect=s=>box.querySelector(s).getBoundingClientRect();
        const field=rect('textarea'), attach=rect('.attach'), stop=rect('.stop-btn'), send=rect('.primary');
        const start=field.left+parseFloat(getComputedStyle(box.querySelector('textarea')).paddingLeft);
        return {
          fits:box.scrollWidth<=box.clientWidth && box.parentElement.offsetHeight<=70 && box.offsetHeight===48,
          order:attach.right<=start && field.right<=stop.left && stop.right<=send.left,
          aligned:Math.abs(send.top+send.bottom-field.top-field.bottom)<1,
        };
      });
      assert.deepEqual(layout,{fits:true,order:true,aligned:true},String(width));
      await f.page.focus('.inline-reply .compose-height-grip');
      await f.page.keyboard.press('ArrowUp');
      assert.ok(await f.page.$eval('.inline-reply',box=>{
        const rect=s=>box.querySelector(s).getBoundingClientRect();
        const field=rect('textarea'),attach=rect('.attach'),stop=rect('.stop-btn'),send=rect('.primary');
        return field.bottom<=attach.top && field.bottom<=stop.top && attach.right<=stop.left &&
          stop.right<=send.left && send.right<=box.getBoundingClientRect().right;
      }),String(width));
      await f.page.keyboard.press('Home');
    }
  } finally {await f.close();}
});

test('running replies keep stop beside queue and offer delivery tags above the input', {timeout:30000}, async()=>{
  const f=await fixture();
  f.taskPatch.t0={status:'running'};
  try {
    await f.page.goto(f.link(48),{waitUntil:'domcontentloaded'});
    const input='.reply-box textarea';
    await f.page.waitForSelector(input);
    assert.equal(await f.page.$('.reply-box .reply-note'),null,'no extra row for delivery hints');
    const key=await f.page.evaluate(()=>/Mac|iPhone|iPad/.test(navigator.platform)?'⌘ + ↩':'Ctrl + Enter');
    const hint=()=>f.page.evaluate(()=>document.querySelector('.inline-reply .send-hint')?.textContent);
    assert.equal(await hint(),`대기열에 추가 ${key} · 중단 s`);
    await f.page.focus(input);
    assert.equal(await hint(),`대기열에 추가 ${key}`);
    await f.page.$eval(input,el=>el.blur());
    assert.equal(await hint(),`대기열에 추가 ${key} · 중단 s`);
    await f.page.keyboard.down('Shift');
    await f.page.keyboard.press('KeyR');
    await f.page.keyboard.up('Shift');
    await f.page.waitForSelector('.thread-title-input',{timeout:3000});
    assert.equal(await hint(),`대기열에 추가 ${key}`);
    await f.page.keyboard.press('Escape');
    await f.page.waitForSelector('.thread-title-input',{hidden:true});
    assert.equal(await hint(),`대기열에 추가 ${key} · 중단 s`);
    const initialTop=await f.page.$eval(input,el=>el.getBoundingClientRect().top);
    await f.page.type(input,'#');
    await f.page.waitForSelector('.reply-box .tag-strip .on');
    assert.equal(await f.page.$eval(input,el=>el.getBoundingClientRect().top),initialTop);
    await f.page.keyboard.press('Backspace');
    await f.page.type(input,'다음 작업');
    await f.page.waitForSelector('.thread-head .draft-badge[aria-label="작성 중"]');
    assert.ok(await f.page.$('.thread-head .badge.running[aria-label="실행 중"]'));
    assert.ok(await f.page.$('.reply-tools .stop-btn + .primary[aria-label="대기"] svg.lucide-arrow-up-to-line'));
    assert.equal(await f.page.$('.inline-reply .primary kbd'),null);
    assert.equal(await hint(),undefined);
    assert.equal(await f.page.$('.reply-box .tag-strip'),null);
    const editorTop=()=>f.page.$eval(input,el=>el.getBoundingClientRect().top);
    const before=await editorTop();
    await f.page.type(input,' #');
    await f.page.waitForSelector('.tag-strip .on');
    assert.equal(await editorTop(),before);
    assert.ok(await f.page.$eval('.tag-strip',el=>el.getBoundingClientRect().height<=34));
    for (const theme of ['light','dark']) {
      await f.page.emulateMediaFeatures([{name:'prefers-color-scheme',value:theme}]);
      await f.page.waitForFunction(theme=>document.documentElement.dataset.theme===theme,{},theme);
      const colors=await f.page.$eval('.tag-strip .opt.on',row=>[
        getComputedStyle(document.body).color,
        getComputedStyle(row.querySelector('.k')).color,
        getComputedStyle(row.querySelector('.d')).color,
        getComputedStyle(row).backgroundColor,
      ]);
      const selectedText=theme==='light'?'rgb(255, 255, 255)':colors[0];
      assert.deepEqual(colors.slice(1,3),[selectedText,selectedText],theme);
      assert.equal(colors[3],theme==='light'?'rgb(79, 70, 229)':'rgb(47, 44, 64)',theme);
    }
    await f.page.hover('.tag-strip .opt:first-child');
    const last=await f.page.$eval('.tag-strip .opt:last-child .k',el=>el.textContent);
    await f.page.keyboard.press('ArrowLeft');
    await f.page.waitForFunction(()=>document.querySelector('.tag-strip .opts').scrollLeft>0);
    await f.page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.equal(await f.page.$eval('.tag-strip .on .k',el=>el.textContent),last);
    await f.page.keyboard.type('no');
    await f.page.waitForSelector('.reply-box .tag-strip [role="option"]');
    assert.ok(await f.page.$eval('.reply-box .tag-strip',strip=>strip.getBoundingClientRect().bottom<=document.querySelector('.reply-box textarea').getBoundingClientRect().top));
    await f.page.keyboard.press('Tab');
    assert.equal(await f.page.$eval(input,field=>field.value),'다음 작업 #now');
    await f.page.keyboard.press('Enter');
    assert.equal(await f.page.$eval(input,field=>field.value),'다음 작업 #now ');
    assert.equal(f.sends.length,0);
  } finally {await f.close();}
});

test('tag suggestions leave reply actions visible', async()=>{
  const f=await fixture();
  try {
    await f.page.goto(f.link(48),{waitUntil:'domcontentloaded'});
    await f.page.waitForSelector('.reply-box textarea');
    await f.page.type('.reply-box textarea','#new 작업 #');
    await f.page.waitForSelector('.reply-box .tag-strip .on');
    assert.ok(await f.page.$eval('.reply-box',box=>{
      const strip=box.querySelector('.tag-strip').getBoundingClientRect();
      return ['.primary'].every(selector=>{
        const rect=box.querySelector(selector).getBoundingClientRect();
        return strip.bottom<=rect.top || rect.bottom<=strip.top || strip.right<=rect.left || rect.right<=strip.left;
      });
    }));
  } finally {await f.close();}
});

test('mode request receipts do not add an input notice', {timeout:30000}, async()=>{
  const notice='자동 승인 모드 적용을 요청했습니다.';
  const f=await fixture({receipt:{notice}});
  try{
    await f.page.goto(f.link(48),{waitUntil:'domcontentloaded'});
    await f.page.waitForSelector('.reply-box textarea');
    await f.page.type('.reply-box textarea','#auto');
    await f.page.click('.reply-box .btn.primary');
    await f.page.waitForFunction(()=>document.querySelector('.reply-box textarea')?.value==='');
    assert.equal(await f.page.$('.reply-note'),null);
    assert.equal(await f.page.$eval('.reply-box textarea',e=>e.value),'');
    assert.equal(f.sends.length,1);
    assert.equal(f.sends[0].text,'#auto');
    assert.equal(await f.page.$('.reply-tools button.toggle'),null);
    await f.page.type('.reply-box textarea','#as');
    await f.page.waitForSelector('.tag-strip[aria-orientation="horizontal"] [role="option"]');
    await f.page.keyboard.press('Enter');
    assert.equal(await f.page.$eval('.reply-box textarea',e=>e.value),'#ask ');
    assert.equal(f.sends.length,1);
    await f.page.waitForFunction(text=>document.querySelector('.reply-note')?.textContent!==text,{},notice);
  }finally{await f.close();}
});


for(const result of [{queued_id:'queued'}, {answered:true}]) test(`${result.answered?'answer':'queue'} receipts do not add confirmation text`,{timeout:30000},async()=>{
  const notice='승인·질문 대기 또는 다른 계정의 작업 중이므로 같은 모드 재적용은 생략했습니다.';
  const f=await fixture({receipt:{notice,...result}});
  try {
    await f.page.goto(f.link(48),{waitUntil:'domcontentloaded'});
    await f.page.waitForSelector('.reply-box textarea');
    await f.page.type('.reply-box textarea','#auto 3번으로');
    await f.page.click('.reply-box .btn.primary');
    await f.page.waitForFunction(()=>document.querySelector('.reply-box textarea')?.value==='');
    assert.equal(await f.page.$('.reply-note'),null);
    assert.equal(f.sends.length,1);
  } finally {await f.close();}
});


test('answer-target composer submits without a confirmation notice', {timeout:30000},async()=>{
 const notice='자동 승인 모드 적용을 요청했습니다.';
 const f=await fixture({receipt:{answered:true,notice}});
 try {
  f.special[44]={kind:'assistant',payload:{text:'어떻게 할까요?',questions:[{title:'방향',options:[]}]}};
  f.taskPatch.t0={status:'running',busy:true,pending_asks:[{event_id:44,text:'질문',ts:'2026-11-25T00:00:00Z'}]};
  await f.page.goto(f.link(44),{waitUntil:'domcontentloaded'});
  await f.page.waitForSelector('.thread-content [data-post="44"] .ask-card .link');
  await f.page.click('.thread-content [data-post="44"] .ask-card .link');
  await f.page.type('.reply-box textarea','- 답변입니다');
  await f.page.goto('about:blank');
  // Reload an older client's saved delivery choice while answering a question.
  await f.page.evaluateOnNewDocument(() => {
    for (const key of Object.keys(localStorage).filter(key => key.includes('agent-desk.drafts.v1'))) {
      const drafts=JSON.parse(localStorage.getItem(key));
      if (!drafts['reply:t0']) continue;
      drafts['reply:t0'].value.pick='fork';
      window.seededOldReply=true;
      localStorage.setItem(key,JSON.stringify(drafts));
    }
  });
  await f.page.goto(f.link(44),{waitUntil:'domcontentloaded'});
  await f.page.waitForSelector('.reply-box textarea');
  assert.ok(await f.page.evaluate(()=>window.seededOldReply));
  assert.equal(await f.page.$eval('.reply-box textarea',el=>el.value),'- 답변입니다');
  await f.page.focus('.reply-box textarea');
  await f.page.keyboard.press('End');
  await f.page.keyboard.type('!');
  await f.page.$eval('.reply-box [role="status"] button',button=>button.click());
  await f.page.waitForSelector('.reply-box [role="status"] button',{hidden:true});
  assert.equal(await f.page.$eval('.reply-box textarea',el=>el.value),'#fork\n- 답변입니다!');
  await f.page.click('.thread-content [data-post="44"] .ask-card .link');
  await f.page.click('.reply-box .btn.primary');
  await f.page.waitForFunction(()=>document.querySelector('.reply-box textarea')?.value==='');
  assert.equal(await f.page.$('.reply-note'),null);
  assert.equal(f.sends.length,1);
  assert.equal(f.sends[0].text,'#now\n\n- 답변입니다!');
 }finally{await f.close();}
});

for(const view of ['message','live'])for(const mode of ['choice','composer'])test(`accepted ${mode} answer in ${view} reveals the latest post`,{timeout:30000},async()=>{
 const f=await fixture({receipt:{answered:true}});
 try{
  f.all.splice(0,f.all.length,...Array.from({length:180},(_,i)=>i+1));
  f.special[10]={kind:'assistant',payload:{text:'진행할까요?',questions:[{title:'방향',options:mode==='choice'?['진행','중단']:[]}]}};
  f.taskPatch.t0={pending_asks:[{event_id:10,text:'진행할까요?',ts:'2026-11-25T00:00:00Z'}]};
  if(mode==='composer')await f.page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.thread-auto-scroll','off'));
  await f.page.goto(f.link(10),{waitUntil:'domcontentloaded'});
  if(view==='live'){
   await f.page.waitForSelector('.thread-content .older-posts button');
   await f.page.evaluate(()=>[...document.querySelectorAll('.thread-content button')].find(button=>button.textContent==='최신으로').click());
   await f.page.waitForFunction(()=>!document.querySelector('.thread-content .older-posts'));
   await f.page.waitForSelector('.thread-content [data-post="180"]');
   await f.page.focus('.thread-feed');await f.page.keyboard.press('g');await f.page.keyboard.press('g');
  }
  await f.page.waitForSelector('.thread-content [data-post="10"] .ask-card');
  if(mode==='choice')await f.page.click('.thread-content [data-post="10"] .ask-opt');
  else{
   await f.page.click('.thread-content [data-post="10"] .ask-card .link');
   await f.page.type('.reply-box textarea','진행해주세요');
   await f.page.click('.reply-box .btn.primary');
  }
  await f.page.waitForFunction(()=>!document.querySelector('.thread-content .older-posts'));
  await f.page.waitForFunction(()=>{
   const last=document.querySelector('.thread-content [data-post="180"]');
   const feed=document.querySelector('.thread-feed');
   if(!last||!feed)return false;
   const a=last.getBoundingClientRect(),b=feed.getBoundingClientRect();
   return a.bottom<=b.bottom+2&&a.bottom>b.top;
  });
  assert.equal(f.sends.length,1);
 }finally{await f.close();}
});

for(const mode of ['custom','composer','reading','burst','update','early'])test(`typed answer follows the agent once (${mode})`,{timeout:30000},async()=>{
 const f=await fixture({receipt:{answered:true}});
 try{
  let release;
  if(mode==='early')f.ctl.answerWait=new Promise(resolve=>{release=resolve;});
  f.special[10]={kind:'assistant',payload:{text:'어느 방향인가요?',questions:[{title:'방향',options:mode==='composer'?[]:['기본']}]}};
  f.taskPatch.t0={pending_asks:[{event_id:10,text:'방향',ts:'2026-11-25T00:00:00Z'}]};
  await f.page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.thread-auto-scroll','off'));
  await f.page.goto(f.link(10),{waitUntil:'domcontentloaded'});
  const card='.thread-content [data-post="10"] .ask-card';
  await f.page.waitForSelector(card);
  if(mode==='composer'){
   await f.page.click(card+' .link');
   await f.page.type('.reply-box textarea','직접 답변');
   await f.page.click('.reply-box .btn.primary');
  }else{
   await f.page.click(card+' .ask-opt:last-child');
   await f.page.type(card+' textarea','직접 답변');
   await f.page.click(card+' .yes');
  }
  const selected=id=>f.page.waitForSelector(`.thread-content [data-post="${id}"].selected`,{timeout:3000});
  if(mode!=='early')await selected(50);
  f.special[51]={kind:'user',payload:{text:'직접 답변',async_question_id:10}};
  f.push(51);
  if(mode!=='early')await f.page.waitForSelector('.thread-content [data-post="51"]');
  if(mode==='reading'){
   await f.page.focus('.thread-feed');await f.page.keyboard.press('g');await f.page.keyboard.press('g');
   await selected(1);
  }
  f.text[52]='에이전트의 새 답변\n\n'.repeat(8);
  if(mode==='update')f.special[52]={kind:'update',payload:{text:f.text[52]}};
  f.push(52);
  if(mode==='early'){
   await f.page.waitForFunction(()=>document.querySelector('.thread-content .older-posts')?.textContent.includes('최신') || document.querySelector('.thread-content [data-post="52"]'));
   release();
  }
  if(mode==='burst'){
   f.special[53]={kind:'user',payload:{text:'다른 메시지\n\n'.repeat(30)}};
   f.push(53);
  }
  await f.page.waitForSelector('.thread-content [data-post="52"]');
  if(mode!=='reading'){
   await selected(52);
   await f.page.waitForFunction(()=>{
    const feed=document.querySelector('.thread-feed').getBoundingClientRect();
    const post=document.querySelector('.thread-content [data-post="52"]').getBoundingClientRect();
    return post.bottom>feed.top && post.top<feed.bottom;
   });
  }
  if(mode!=='burst')f.push(53);
  await f.page.waitForSelector('.thread-content [data-post="53"]');
  await selected(mode==='reading'?1:52);
  assert.equal(f.sends.length,1);
 }finally{await f.close();}
});

for(const failure of ['rejected','unconfirmed'])test(`${failure} answer and another task completion preserve the reading position`,{timeout:30000},async()=>{
 const f=await fixture(failure==='rejected'?{answerStatus:403,receipt:{error:'답변 거절'}}:{});
 try{
  f.all.splice(0,f.all.length,...Array.from({length:180},(_,i)=>i+1));
  f.special[10]={kind:'assistant',payload:{text:'진행할까요?',questions:[{title:'방향',options:['진행','중단']}]}};
  f.taskPatch.t0={pending_asks:[{event_id:10,text:'질문',ts:'2026-11-25T00:00:00Z'}]};
  await f.page.goto(f.link(10),{waitUntil:'domcontentloaded'});
  await f.page.waitForSelector('.thread-content [data-post="10"] .ask-card');
  await f.page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-answer-sent',{detail:{taskId:'t1'}})));
  await f.page.click('.thread-content [data-post="10"] .ask-opt');
  await f.page.waitForFunction(()=>document.body.textContent.includes('답을 보내지 못했습니다'));
  assert.ok((await f.buttons()).includes('최신으로'));
  assert.ok(await f.page.$('.thread-content [data-post="10"] .ask-card:not(.resolved)'));
  assert.equal(f.sends.length,1);
 }finally{await f.close();}
});

test('a delayed answer does not take focus back from another column', {timeout:30000},async()=>{
 const f=await fixture({receipt:{answered:true}});let release;
 f.ctl.answerWait=new Promise(resolve=>{release=resolve;});
 try{
  f.special[10]={kind:'assistant',payload:{text:'진행할까요?',questions:[{title:'방향',options:['진행']}]}};
  f.taskPatch.t0={pending_asks:[{event_id:10,text:'질문',ts:'2026-11-25T00:00:00Z'}]};
  await f.page.goto(f.link(10),{waitUntil:'domcontentloaded'});
  await f.page.waitForSelector('.thread-content [data-post="10"] .ask-opt');
  await f.page.click('.thread-content [data-post="10"] .ask-opt');
  await f.page.focus('.thread-feed');await f.page.keyboard.press('h');
  await f.page.waitForFunction(()=>document.querySelector('section.column.focused')&&!document.querySelector('.thread-surface.focused'));
  const selected=await f.page.$eval('section.column.focused',el=>el.getAttribute('data-col'));
  release();
  await f.page.waitForFunction(()=>!document.querySelector('.thread-content .older-posts'));
  assert.equal(await f.page.$eval('section.column.focused',el=>el.getAttribute('data-col')),selected);
 }finally{release();await f.close();}
});

test('a delayed answer preserves collaboration', {timeout:30000},async()=>{
 const f=await fixture({receipt:{answered:true}});let release;
 f.ctl.answerWait=new Promise(resolve=>{release=resolve;});
 try{
  f.special[10]={kind:'assistant',payload:{text:'진행할까요?',questions:[{title:'방향',options:['진행']}]}};
  f.taskPatch.t0={pending_asks:[{event_id:10,text:'질문',ts:'2026-11-25T00:00:00Z'}]};
  await f.page.goto(f.link(10),{waitUntil:'domcontentloaded'});
  await f.page.waitForSelector('.thread-content [data-post="10"] .ask-opt');
  await f.page.evaluate(()=>window.addEventListener('desk-answer-sent',()=>{window.answerCompleted=true;},{once:true}));
  await f.page.click('.thread-content [data-post="10"] .ask-opt');
  await f.page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-open-collaboration',{detail:'manual'})));
  await f.page.waitForFunction(()=>document.querySelector('.deck-space[style*="display: none"]'));
  release();
  await f.page.waitForFunction(()=>window.answerCompleted===true);
  await f.page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await f.page.$eval('.deck-space[style]',el=>el.style.display),'none');
 }finally{release();await f.close();}
});

for(const scenario of [
 {name:'default Enter',enabled:false,shift:false,multi:false,opens:false},
 {name:'Shift Enter',enabled:false,shift:true,multi:false,opens:true},
 {name:'remembered Enter',enabled:true,shift:false,multi:false,opens:true},
 {name:'multi-task Shift Enter',enabled:true,shift:true,multi:true,opens:false},
])test(`column finder ${scenario.name}`,{timeout:30000},async()=>{
 const f=await fixture();
 try{
  await f.page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.columns.v2',JSON.stringify([
   {id:'all',title:'전체',filter:{}},
   {id:'single',title:'단일 작업',filter:{taskIds:['t0']}},
   {id:'multiple',title:'여러 작업',filter:{taskIds:['t0','t1']}},
  ])));
  await f.page.goto(f.origin,{waitUntil:'domcontentloaded'});
  await f.page.waitForFunction(()=>document.querySelector('[data-col="single"]')?.textContent.includes('#1'));
  await f.page.keyboard.press(';');
  await f.page.waitForSelector('.finder input.input');
  await f.page.waitForSelector('.finder-thread-option input[type="checkbox"]',{visible:true});
  assert.equal(await f.page.$eval('.dialog[aria-label="컬럼 찾기"]',el=>{
   const title=el.querySelector('header h2').getBoundingClientRect();
   const option=el.querySelector('header .finder-thread-option').getBoundingClientRect();
   const close=el.querySelector('header button').getBoundingClientRect();
   return title.right<=option.left && option.right<=close.left &&
     Math.abs(title.top+title.height/2-option.top-option.height/2)<2 &&
     option.bottom<=el.querySelector('.finder input.input').getBoundingClientRect().top;
  }),true);
  assert.doesNotMatch(await f.page.$eval('.dialog[aria-label="컬럼 찾기"]',el=>el.textContent),/작업 하나가 지정된 컬럼만/);
  assert.equal(await f.page.$eval('.finder-thread-option input[type="checkbox"]',el=>el.checked),false);
  if(scenario.enabled){
   await f.page.click('.finder-thread-option input[type="checkbox"]');
   await f.page.reload({waitUntil:'domcontentloaded'});
   await f.page.waitForFunction(()=>document.querySelector('[data-col="single"]')?.textContent.includes('#1'));
   await f.page.keyboard.press(';');
   await f.page.waitForSelector('.finder input.input');
   assert.equal(await f.page.$eval('.finder-thread-option input[type="checkbox"]',el=>el.checked),true);
  }
  await f.page.type('.finder input.input',scenario.multi?'여러 작업':'단일 작업');
  if(scenario.shift)await f.page.keyboard.down('Shift');
  await f.page.keyboard.press('Enter');
  if(scenario.shift)await f.page.keyboard.up('Shift');
  await f.page.waitForSelector('.finder',{hidden:true});
  if(scenario.opens){await f.page.waitForSelector('[data-task="t0"] .thread-content');}
  else {
   assert.equal(await f.page.$('.thread-content'),null);
   assert.equal(await f.page.$eval('section.column.focused',el=>el.dataset.col),scenario.multi?'multiple':'single');
  }
 }finally{await f.close();}
});


test('column position follows selection and counts grouped tasks separately', async()=>{
  const f=await fixture();
  try {
    const {page}=f;
    await page.setViewport({width:1400,height:900});
    await page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.columns.v2',JSON.stringify([
      {id:'all',title:'전체',filter:{}},{id:'grouped',title:'작업별',filter:{},byTask:true},
      {id:'empty',title:'빈 컬럼',filter:{taskIds:['missing']}}
    ])));
    await page.goto(f.origin,{waitUntil:'domcontentloaded'});
    const check=(id,value)=>page.waitForFunction((id,value)=>
      document.querySelector(`[data-col="${id}"] .feed-head .count`)?.textContent===value,{},id,value);
    await page.waitForSelector('[data-col="all"] .post');
    await page.keyboard.type('gg');
    await check('all','1 / 40');
    await page.keyboard.press('j');
    await check('all','2 / 40');
    await page.keyboard.press('k');
    await check('all','1 / 40');
    await page.keyboard.press('l'); await page.keyboard.type('gg');
    await page.keyboard.press('j');
    await check('grouped','2 / 10');
    await check('all','40');
    await check('empty','0');
  } finally {await f.close()}
});

test('selection position stays stable while older posts load',async()=>{
  const f=await fixture({feedSize:25});
  try {
    const {page}=f;
    await page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.columns.v2',JSON.stringify([
      {id:'all',title:'전체',filter:{}}
    ])));
    await page.goto(f.origin,{waitUntil:'domcontentloaded'});
    const badge='[data-col="all"] .feed-head .count';
    await page.waitForFunction(s=>document.querySelector(s)?.title.includes('불러온 글 200개 / 전체 250개'),{},badge);
    await page.keyboard.press('G');
    await page.waitForFunction(s=>document.querySelector(s)?.title.includes('불러온 글 250개'),{},badge);
    assert.equal(await page.$eval(badge,el=>el.textContent),'200 / 250');
    await page.keyboard.press('j');
    await page.waitForFunction(s=>document.querySelector(s).textContent==='201 / 250',{},badge);
  } finally {await f.close()}
});

test('only the active column header is tinted in both themes',async()=>{
  const f=await fixture();
  try {
    const {page}=f;
    await page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.columns.v2',JSON.stringify(
      ['left','right'].map(id=>({id,title:id,filter:{taskIds:['t0']}})))));
    await page.goto(f.origin,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('.feed-head h2 .col-name');
    const read=()=>page.$$eval('.feed-head',headers=>headers.map(el=>{
      const name=el.querySelector('h2 .col-name');
      return [getComputedStyle(el).backgroundColor,getComputedStyle(name).boxShadow,getComputedStyle(el.querySelector('h2')).textDecorationLine];
    }));
    for(const theme of ['light','dark']){
      await page.evaluate(t=>document.documentElement.dataset.theme=t,theme);
      const [a,b]=await read();
      assert.notEqual(a[0],b[0]);
      assert.deepEqual(a.slice(1),['none','none']);
      await page.keyboard.press('l');
      await page.waitForSelector('[data-col="right"].focused');
      assert.deepEqual(await read(),[b,a]);
      await page.keyboard.press('h');
      await page.waitForSelector('[data-col="left"].focused');
    }
  } finally {await f.close()}
});

test('a failed count never turns a partial page into the total',async()=>{
  const f=await fixture({feedSize:25});
  try {
    const {page}=f;
    await page.setRequestInterception(true);
    page.on('request',r=>new URL(r.url()).pathname==='/api/feed/count'
      ? r.respond({status:503,body:'{}'}) : r.continue());
    await page.goto(f.origin,{waitUntil:'networkidle2'});
    await page.keyboard.type('gg');
    await page.waitForSelector('.post.selected');
    assert.equal(await page.$eval('.column.focused .feed-head .count',el=>el.textContent),'1 / …');
  } finally {await f.close()}
});

test('a failed recount after a live post does not reuse the previous total',async()=>{
  const f=await fixture({feedSize:25});
  try {
    const {page}=f;
    await page.goto(f.origin,{waitUntil:'networkidle2'});
    await page.keyboard.type('gg');
    const badge='.column.focused .feed-head .count';
    await page.waitForFunction(s=>document.querySelector(s)?.textContent==='1 / 250',{},badge);
    await page.setRequestInterception(true);
    page.on('request',r=>new URL(r.url()).pathname==='/api/feed/count'
      ? r.respond({status:503,body:'{}'}) : r.continue());
    const failed=page.waitForResponse(r=>r.status()===503);
    for(const message of f.data.next())for(const stream of f.streams)
      stream.write(`data: ${JSON.stringify({source:'',message})}\n\n`);
    await failed;
    await page.waitForFunction(s=>document.querySelector(s)?.textContent==='2 / …',{},badge);
  } finally {await f.close()}
});

test('task column title stays editable beside a long position at minimum width',async()=>{
  const f=await fixture({feedSize:120});
  try {
    const {page}=f;
    f.taskPatch.t0={source:'external',project_name:'news-collector',seq:1};
    await page.evaluateOnNewDocument(()=>{
      localStorage.setItem('agent-desk.columns.v2',JSON.stringify([{id:'all',title:'테스트 컬럼 이름이 긴 경우에도 마지막 글자를 표시합니다',filter:{taskIds:['t0']}}]));
      localStorage.setItem('agent-desk.columnWidths',JSON.stringify({all:260}));
    });
    await page.goto(f.origin,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('.post');
    await page.keyboard.press('G');
    await page.waitForFunction(()=>document.querySelector('.feed-head .count')?.textContent==='120 / 120');
    const visibleTail=await page.$eval('.feed-head h2 .col-name > span:last-child',tail=>{
      const box=tail.getBoundingClientRect(),walker=document.createTreeWalker(tail,NodeFilter.SHOW_TEXT);
      const range=document.createRange();
      let visible='';
      for(let node=walker.nextNode();node;node=walker.nextNode()){
        for(let i=0;i<node.length;i++){
          range.setStart(node,i);range.setEnd(node,i+1);
          const r=range.getBoundingClientRect();
          if(r.top>=box.bottom || r.bottom<=box.top || r.right<=box.left || r.left>=box.right)continue;
          if(r.left<box.left-1 || r.right>box.right+1)throw Error('제목 끝 글자가 일부만 보입니다');
          visible+=node.data[i];
        }
      }
      return visible;
    });
    assert.ok(visibleTail && '표시합니다'.endsWith(visibleTail));
    await page.click('.feed-head h2',{count:2});
    await page.waitForSelector('.col-rename');
  } finally {await f.close()}
});

test('column scrollbars stay hidden while wheel scrolling still works', {timeout:20000}, async()=>{
  const f=await fixture();
  try {
    const page=f.page;
    await page.setViewport({width:1200,height:500});
    await page.goto(f.origin,{waitUntil:'domcontentloaded'});
    const feed='.deck > .column > .feed:not(.thread-feed)';
    await page.waitForFunction(s=>{const el=document.querySelector(s);return el && el.scrollHeight>el.clientHeight}, {}, feed);
    await page.hover(feed);
    await page.mouse.wheel({deltaY:220});
    await page.waitForFunction(s=>document.querySelector(s).scrollTop>0,{},feed);
    assert.equal(await page.$eval(feed,el=>getComputedStyle(el).scrollbarWidth),'none');
    await page.click(feed+' .ctx');
    await page.waitForSelector('.thread-feed');
    assert.notEqual(await page.$eval('.thread-feed',el=>getComputedStyle(el).scrollbarWidth),'none');
  } finally {await f.close()}
});

test('column finder opens a task beyond the visible column limit',{timeout:30000},async()=>{
 const f=await fixture({extraTasks:15});
 try{
  await f.page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.view','task'));
  await f.page.goto(f.origin,{waitUntil:'domcontentloaded'});
  await f.page.waitForSelector('[data-col="v:t:t0"]');
  const taskColumn = '[data-col="v:t:t0"]';
  await f.page.waitForSelector(taskColumn+' .feed-head .task-key .seq');
  assert.ok(await f.page.$eval(taskColumn+' .task-key',el=>el.title.includes(el.nextElementSibling.textContent)));
  assert.equal(await f.page.$eval(taskColumn+' .feed-head',el=>getComputedStyle(el).boxShadow),'none');
  assert.notEqual(await f.page.$eval(taskColumn+' .task-key .seq',el=>getComputedStyle(el).boxShadow),'none');
  assert.equal(await f.page.$(taskColumn+' .group .ctx'),null);
  await f.page.waitForFunction(s=>document.querySelector(s+' .col-head .count')?.title.includes('전체 4개'),{},taskColumn);
  assert.equal(await f.page.$('[data-col="v:t:t24"]'),null);
  await f.page.keyboard.press(';');
  await f.page.waitForSelector('.finder input.input');
  await f.page.type('.finder input.input','측정#25');
  await f.page.keyboard.down('Shift');await f.page.keyboard.press('Enter');await f.page.keyboard.up('Shift');
  await f.page.waitForSelector('[data-col="v:t:t24"]');
  await f.page.waitForSelector('[data-task="t24"] .thread-content');
 }finally{await f.close();}
});

for(const shift of [false,true])test(`column finder checkbox focus accepts ${shift?'Shift Enter':'Enter'}`,{timeout:30000},async()=>{
 const f=await fixture();
 try{
  await f.page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.columns.v2',JSON.stringify([{id:'single',title:'단일 작업',filter:{taskIds:['t0']}}])));
  await f.page.goto(f.origin,{waitUntil:'domcontentloaded'});
  await f.page.waitForFunction(()=>document.querySelector('[data-col="single"]')?.textContent.includes('#1'));
  await f.page.keyboard.press(';');await f.page.waitForSelector('.finder input.input');
  if(shift){await f.page.keyboard.press('Tab');await f.page.keyboard.press('Space');}
  else await f.page.click('.finder-thread-option input[type="checkbox"]');
  assert.equal(await f.page.evaluate(()=>document.activeElement?.getAttribute('type')),'checkbox');
  if(shift)await f.page.keyboard.down('Shift');
  await f.page.keyboard.press('Enter');
  if(shift)await f.page.keyboard.up('Shift');
  await f.page.waitForSelector('[data-task="t0"] .thread-content');
  assert.equal(await f.page.$('.finder'),null);
 }finally{await f.close();}
});

test('async question shows choices once and keeps custom input beside submit', {timeout:30000},async()=>{
  const f=await fixture({receipt:{answered:true}});
  try {
    const title='질의응답 화면에서 어떤 문제가 보이나요?';
    const options=['질문이나 선택지가 잘리거나 겹침','입력창이나 전송 버튼 위치가 어색함','전송이 동작하지 않음'];
    const text=title+'\n\n'+options.map(o=>'- '+o).join('\n');
    f.special[44]={kind:'assistant',payload:{text,questions:[{title,options}]}};
    f.special[43]={kind:'assistant',payload:{text:text+'\n- 추가 설명',questions:[{title,options}]}};
    f.taskPatch.t0={status:'running',busy:true,pending_asks:[{event_id:44,text:title,ts:'2026-11-25T00:00:00Z'}]};
    const post='.thread-content [data-post="44"]';
    await f.page.goto(f.link(44),{waitUntil:'domcontentloaded'});
    await f.page.waitForSelector(post+' .ask-opt');
    assert.equal(await f.page.$eval(post+' .body',el=>el.innerText.trim()),title);
    assert.match(await f.page.$eval('.thread-content [data-post="43"] .body',el=>el.innerText),/추가 설명/);
    await f.page.click(post+' .ask-opt:last-child');
    await f.page.type(post+' textarea','직접 답변');
    assert.ok(await f.page.$eval(post,el=>{
      const input=el.querySelector('textarea').getBoundingClientRect();
      const action=el.querySelector('.yes').getBoundingClientRect();
      return input.right<=action.left && input.bottom>action.top && action.bottom>input.top;
    }));
    await f.page.click(post+' .yes');
    await f.page.waitForFunction(()=>!document.querySelector('.thread-content [data-post="44"] textarea'));
    assert.deepEqual(f.sends.map(send=>send.text),['#now\n\n직접 답변']);
  } finally { await f.close(); }
});

test('project column shows the folder and reveals its full path without shifting the feed', {timeout:30000},async()=>{
  const folder='작업 폴더 '+ 'agent-orchestration-review-branch-2026-12-23'.repeat(3);
  const path='/Users/me/Projects/'+folder;
  const f=await fixture({projects:[{id:'p',name:'업무',root_path:path,created_at:'2026-01-01T00:00:00Z'}]});
  try {
    const page=f.page;
    await page.goto(f.origin,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('[data-post]');
    await page.keyboard.press('F2');
    const button='.feed-head .col-folder button';
    await page.waitForSelector(button);
    assert.equal(await page.$eval(button,b=>b.textContent.trim()),folder);
    assert.ok(await page.$eval('.feed-head',el=>{
      el.closest('.column').style.setProperty('--w','260px');
      const title=el.querySelector('h2');
      return title.clientWidth===title.scrollWidth && el.scrollWidth<=el.clientWidth;
    }));
    const height=()=>page.$eval('.feed-head',el=>el.offsetHeight);
    const before=await height();
    assert.ok(before<=44);
    await page.click(button);
    assert.equal(await page.$eval('.col-workdir',el=>el.textContent),path);
    assert.equal(await height(),before);
    await page.keyboard.press('Escape');
    assert.equal(await page.$('.col-workdir'),null);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.col-workdir');
    await page.click('.feed-head h2');
    assert.equal(await page.$('.col-workdir'),null);
  } finally { await f.close(); }
});
