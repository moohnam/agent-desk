import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

test('message links reveal old cards, preserve drafts, reject stale navigation, and keep history gaps explicit', {timeout:40000}, async () => {
  const data=interactionData(4,'short'),dist=resolve(import.meta.dirname,'../../web/dist'),requests=[];
  let afterAttempts=0;
  const event=(id,taskId='t0')=>({id,task_id:taskId,session_id:'s0',kind:'assistant',ts:'2026-11-25T00:00:00Z',payload:{text:`과거 메시지 ${id}\n\n[외부](https://example.com/path) [로컬](/tmp/report.md)`}});
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
    if(url.pathname.startsWith('/api/')){
      let body=data(url)??[];
      if(url.pathname==='/api/skills')body=[{name:'slack-recent-thread',description:'최근 스레드'}];
      if(url.pathname==='/api/message-sources')body=[{sourceId:'',workspaceId:'local-workspace'}];
      if(/\/tasks\/[^/]+\/events$/.test(url.pathname)){
        requests.push(url.search);
        if(url.searchParams.has('around')){
          const id=Number(url.searchParams.get('around'));
          if(id===66){res.writeHead(404,{'content-type':'application/json'}).end(JSON.stringify({error:'삭제된 메시지입니다'}));return;}
          if(id===77)await new Promise(resolve=>setTimeout(resolve,300));
          body={events:[event(id,url.pathname.split('/')[3])],more:false,newer:true};
        }else if(url.searchParams.has('after') && ++afterAttempts===1){res.writeHead(503,{'content-type':'application/json'}).end(JSON.stringify({error:'다음 기록 일시 오류'}));return;}
        else if(url.searchParams.has('after'))body={events:[event(Number(url.searchParams.get('after'))+1)],more:false,incremental:true};
        else body={events:[event(9000)],more:false};
      }
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  try{
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
    const page=await browser.newPage();page.setDefaultTimeout(7000);
    const origin=`http://127.0.0.1:${server.address().port}`;
    const link=id=>`${origin}/?message=1&source=local-workspace&task=t0&event=${id}`;
    await page.goto(link(42),{waitUntil:'domcontentloaded'});
    await page.waitForSelector('.thread-content [data-post="42"].flash');
    assert.ok(!requests.some(query=>new URLSearchParams(query).has('since')));
    await page.waitForSelector('.reply-box textarea');
    await page.type('.reply-box textarea','보존할 초안');
    const oversize='가'.repeat(21846);
    const editReply=async value=>page.$eval('.reply-box textarea',(el,text)=>{
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,text);
      el.dispatchEvent(new Event('input',{bubbles:true}));
    },value);
    for(const input of [oversize,'> '.repeat(33)+'#auto','> '.repeat(33)+'#slack','> '.repeat(33)+'#Slack']) {
      await editReply(input);
      await page.waitForSelector('.reply-box .reply-note.warn');
      assert.ok(await page.$eval('.reply-box button.primary',el=>el.disabled));
      await page.focus('.reply-box textarea');
      await page.keyboard.down('Control');await page.keyboard.press('Enter');await page.keyboard.up('Control');
      assert.equal(await page.$eval('.reply-box textarea',el=>el.value),input);
      assert.match(await page.$eval('.reply-box .reply-note.warn',el=>el.textContent),/64KiB|32단계/);
    }
    await editReply('보존할 초안');

    const external=await page.$eval('.thread-content a[href="https://example.com/path"]',el=>({target:el.target,href:el.href}));
    assert.equal(external.target,'_blank');
    assert.ok(await page.$('.thread-content .local-link, .thread-content .document-link'));
    // The header keeps one copy button (Markdown); message links come from the card's right-click menu.
    assert.equal(await page.$$eval('.thread-content [data-post="42"] .ph button[title*="복사"]',els=>els.length),1);
    await page.evaluate(()=>{Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{throw Error('denied');}}});document.execCommand=()=>false;});
    await page.click('.thread-content [data-post="42"] .name',{button:'right'});
    await page.waitForSelector('[role="menu"][aria-label="메시지 링크"] button:not(:disabled)');
    // Deck shortcuts (y approves) must not fire while the menu holds focus.
    assert.equal(await page.evaluate(()=>{const event=new KeyboardEvent('keydown',{key:'y',bubbles:true,cancelable:true});
      document.querySelector('[role="menu"][aria-label="메시지 링크"] button').dispatchEvent(event);return event.defaultPrevented;}),true);
    await page.evaluate(()=>[...document.querySelectorAll('[role="menu"][aria-label="메시지 링크"] button')].find(el=>el.textContent==='메시지 웹 링크 복사').click());
    await page.waitForSelector('input[aria-label="복사할 메시지 링크"]');
    const copied=await page.$eval('input[aria-label="복사할 메시지 링크"]',el=>el.value);
    assert.equal(new URL(copied).searchParams.get('source'),'local-workspace');
    assert.equal(new URL(copied).searchParams.get('event'),'42');
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>!document.querySelector('[role="menu"][aria-label="메시지 링크"]'));
    // A link inside the message keeps the browser's own menu.
    const linkMenu=await page.$eval('.thread-content a[href="https://example.com/path"]',el=>{
      const event=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:10,clientY:10});el.dispatchEvent(event);return event.defaultPrevented;});
    assert.equal(linkMenu,false);
    assert.equal(await page.$('[role="menu"][aria-label="메시지 링크"]'),null);
    await page.evaluate(()=>[...document.querySelectorAll('.thread-content button')].find(el=>el.textContent==='다음 기록 더 보기').click());
    await page.waitForFunction(()=>document.body.textContent.includes('다음 기록 일시 오류'));
    await page.evaluate(()=>[...document.querySelectorAll('.thread-content button')].find(el=>el.textContent==='다음 기록 더 보기').click());
    await page.waitForSelector('.thread-content [data-post="43"]');
    assert.ok(requests.some(query=>query==='?after=42'));
    await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-message-open',{detail:href})),link(66));
    await page.waitForFunction(()=>document.body.textContent.includes('삭제된 메시지입니다'));
    assert.ok(await page.$('.thread-content [data-post="42"]'));
    await page.evaluate(([first,second])=>{window.dispatchEvent(new CustomEvent('desk-message-open',{detail:first}));setTimeout(()=>window.dispatchEvent(new CustomEvent('desk-message-open',{detail:second})),25);},[link(77),link(88)]);
    await page.waitForSelector('.thread-content [data-post="88"]');
    await new Promise(resolve=>setTimeout(resolve,400));
    assert.equal(await page.$('.thread-content [data-post="77"]'),null);
    assert.equal(await page.$eval('.reply-box textarea',el=>el.value),'보존할 초안');
    await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-message-open',{detail:href})),link(99).replace('task=t0','task=t1'));
    await page.waitForSelector('.thread-content [data-post="99"]');
    await page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-message-open',{detail:href})),link(88));
    await page.waitForSelector('.thread-content [data-post="88"]');
    assert.equal(await page.$eval('.reply-box textarea',el=>el.value),'보존할 초안');
    await page.evaluate(()=>[...document.querySelectorAll('.thread-content button')].find(el=>el.textContent==='최신으로').click());
    await page.waitForSelector('.thread-content [data-post="9000"]');
  }finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('a message window offers replies that arrive while it is open, and the link leaves the address', {timeout:40000}, async () => {
  const data=interactionData(4,'short'),dist=resolve(import.meta.dirname,'../../web/dist'),streams=[];
  const all=Array.from({length:50},(_,i)=>i+1);
  const event=id=>({id,task_id:'t0',session_id:'s0',kind:'assistant',ts:'2026-11-25T00:00:00Z',payload:{text:`메시지 ${id}`}});
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');streams.push(res);return;}
    if(url.pathname.startsWith('/api/')){
      let body=data(url)??[];
      if(url.pathname==='/api/message-sources')body=[{sourceId:'',workspaceId:'local-workspace'}];
      if(/\/tasks\/[^/]+\/events$/.test(url.pathname)){
        if(url.searchParams.has('around')){const id=Number(url.searchParams.get('around'));body={events:all.filter(i=>i>=id-100&&i<=id+100).map(event),more:false,newer:false};}
        else if(url.searchParams.has('after')){const after=Number(url.searchParams.get('after'));body={events:all.filter(i=>i>after).map(event),more:false,incremental:true};}
        else body={events:all.map(event),more:false};
      }
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  try{
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:process.platform==='linux'?['--no-sandbox']:[]});
    const page=await browser.newPage();page.setDefaultTimeout(7000);
    const origin=`http://127.0.0.1:${server.address().port}`;
    await page.goto(`${origin}/?message=1&source=local-workspace&task=t0&event=48`,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('.thread-content [data-post="48"].flash');
    assert.equal(await page.evaluate(()=>location.search),'','the taken link leaves the address');
    const buttons=()=>page.$$eval('.thread-content .older-posts button',nodes=>nodes.map(node=>node.textContent));
    assert.ok(!(await buttons()).includes('다음 기록 더 보기'),'the window reaches the end');
    for(const id of [51,52]){all.push(id);for(const stream of streams)stream.write(`data: ${JSON.stringify({source:'',message:{type:'event',event:event(id)}})}\n\n`);}
    await page.waitForFunction(()=>[...document.querySelectorAll('.thread-content .older-posts button')].some(node=>node.textContent==='다음 기록 더 보기'));
    await page.evaluate(()=>[...document.querySelectorAll('.thread-content .older-posts button')].find(node=>node.textContent==='다음 기록 더 보기').click());
    await page.waitForSelector('.thread-content [data-post="52"]');
    await page.evaluate(()=>[...document.querySelectorAll('.thread-content button')].find(node=>node.textContent==='최신으로').click());
    await page.reload({waitUntil:'domcontentloaded'});
    await page.waitForSelector('.deck [data-post]');
    await new Promise(resolve=>setTimeout(resolve,500));
    assert.ok(!(await buttons()).includes('최신으로'),'a reload does not reopen the old message');
  }finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('bounded message windows announce live arrivals through pending reads and reconnects without merging gaps', {timeout:40000}, async () => {
  const data=interactionData(4,'short'),dist=resolve(import.meta.dirname,'../../web/dist'),requests=[];
  const event=id=>({id,task_id:'t0',session_id:'s0',kind:'assistant',ts:'2026-11-25T00:00:00Z',payload:{text:`메시지 ${id}`}});
  let events=Array.from({length:50},(_,index)=>event(index+1)),stream,hold,held;
  const send=packet=>stream.write(`data: ${JSON.stringify({source:'',...packet})}\n\n`);
  const append=(id,live=true)=>{const added=event(id);events.push(added);if(live)send({message:{type:'event',event:added}});};
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){stream=res;res.writeHead(200,{'content-type':'text/event-stream'});send({connected:true});return;}
    if(url.pathname.startsWith('/api/')){
      let body=data(url)??[];
      if(url.pathname==='/api/message-sources')body=[{sourceId:'',workspaceId:'local-workspace'}];
      if(url.pathname==='/api/state')body={...body,tasks:body.tasks.map(task=>task.id==='t0'?{...task,last_event:events.at(-1)}:task)};
      if(url.pathname==='/api/tasks/t0/events'){
        requests.push(url.search);
        if(url.searchParams.has('around')){const id=Number(url.searchParams.get('around'));const slice=events.filter(event=>event.id>=id).slice(0,3);body={events:slice,more:id>1,newer:slice.at(-1).id<events.at(-1).id};}
        else if(url.searchParams.has('after')){const remaining=events.filter(event=>event.id>Number(url.searchParams.get('after')));body={events:remaining.slice(0,3),more:remaining.length>3,incremental:true};}
        else if(url.searchParams.has('before')){const earlier=events.filter(event=>event.id<Number(url.searchParams.get('before')));body={events:earlier.slice(-3),more:earlier.length>3};}
        else body={events:events.slice(-3),more:true};
        if(hold && url.searchParams.has(hold)){hold=undefined;await new Promise(resolve=>{held=resolve;});}
      }
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  try{
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
    const page=await browser.newPage();page.setDefaultTimeout(5000);
    const origin=`http://127.0.0.1:${server.address().port}`;
    const open=id=>page.evaluate(href=>window.dispatchEvent(new CustomEvent('desk-message-open',{detail:href})),`${origin}/?message=1&source=local-workspace&task=t0&event=${id}`);
    const posts=()=>page.$$eval('.thread-content [data-post]',els=>els.map(el=>Number(el.dataset.post)));
    // Layout-driven upward paging may also complete while this test reads forward.
    // It must preserve ordered, unique cards and the complete requested forward window.
    const expectWindow=async(from,to)=>{
      const ids=await posts();
      assert.deepEqual(ids,[...new Set(ids)].sort((a,b)=>a-b));
      assert.deepEqual(ids.filter(id=>id>=from),Array.from({length:to-from+1},(_,index)=>from+index));
    };
    const next=()=>page.evaluate(()=>[...document.querySelectorAll('.thread-content button')].some(el=>el.textContent==='다음 기록 더 보기'));
    const clickNext=()=>page.evaluate(()=>[...document.querySelectorAll('.thread-content button')].find(el=>el.textContent==='다음 기록 더 보기').click());
    const waitNext=()=>page.waitForFunction(()=>[...document.querySelectorAll('.thread-content button')].some(el=>el.textContent==='다음 기록 더 보기'&&!el.disabled));
    const waitHeld=async()=>{for(let n=0;!held&&n<100;n++)await new Promise(resolve=>setTimeout(resolve,10));assert.ok(held,'fixture request is pending');};
    await page.goto(origin,{waitUntil:'networkidle2'});
    await open(48);
    await page.waitForSelector('.thread-content [data-post="48"]');
    await page.type('.reply-box textarea','실시간 기록 중에도 보존할 초안');
    assert.equal(await next(),false);
    append(51);append(52);
    await waitNext();
    assert.equal(await next(),true,'new SSE events must restore the next-history action');
    await expectWindow(48,50);
    hold='after';await clickNext();await waitHeld();append(53);
    await new Promise(resolve=>setTimeout(resolve,250));held();held=undefined;
    await page.waitForSelector('.thread-content [data-post="52"]');
    await waitNext();
    await expectWindow(48,52);
    await clickNext();await page.waitForSelector('.thread-content [data-post="53"]');
    assert.equal(await next(),false);
    hold='around';await open(51);await waitHeld();append(54);
    await new Promise(resolve=>setTimeout(resolve,250));held();held=undefined;
    await page.waitForFunction(()=>!document.querySelector('.thread-content [data-post="48"]'));
    await waitNext();
    await expectWindow(51,53);
    await clickNext();await page.waitForSelector('.thread-content [data-post="54"]');
    assert.equal(await next(),false);
    send({connected:false});
    for(let id=55;id<=62;id++)append(id,false);
    send({connected:true});
    await waitNext();
    await expectWindow(51,54);
    await clickNext();await page.waitForSelector('.thread-content [data-post="57"]');
    assert.equal(await page.$('.thread-content [data-post="58"]'),null);
    await waitNext();await clickNext();await page.waitForSelector('.thread-content [data-post="60"]');
    await waitNext();await clickNext();await page.waitForSelector('.thread-content [data-post="62"]');
    await expectWindow(51,62);
    await page.evaluate(()=>{const feed=document.querySelector('.thread-content').parentElement;feed.scrollTop=0;feed.dispatchEvent(new Event('scroll',{bubbles:true}));});
    await page.waitForSelector('.thread-content [data-post="50"]');
    await expectWindow(51,62);
    assert.ok(requests.some(query=>query.startsWith('?before=')),'upward paging uses the older-history fixture');
    assert.equal(await next(),false);
    assert.equal(await page.$eval('.reply-box textarea',el=>el.value),'실시간 기록 중에도 보존할 초안');
    assert.ok(!requests.some(query=>new URLSearchParams(query).has('since')));
    assert.deepEqual(requests.filter(query=>query.startsWith('?after=')),['?after=50','?after=52','?after=53','?after=54','?after=57','?after=60']);
  }finally{held?.();await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('async questions stay independently answerable across live arrivals and queue cancellation', {timeout:40000}, async () => {
  const data=interactionData(4,'short'),dist=resolve(import.meta.dirname,'../../web/dist'),streams=[],answers=[];
  const ask=id=>({id,task_id:'t0',session_id:'s0',kind:'assistant',ts:'2026-11-25T00:00:00Z',payload:{text:`질문 ${id}`,questions:[{title:`질문 ${id}`,options:['진행','보류']}]}});
  const a=ask(48),b=ask(49),pending=e=>({event_id:e.id,text:e.payload.text,ts:e.ts});
  let releaseAnswer, resolvedAnswer;
  let task={...data(new URL('http://localhost/api/state')).tasks[0],engine:'codex',status:'running',queued:[],pending_asks:[pending(a),pending(b)],pending_ask:pending(b)};
  const emit=message=>{for(const stream of streams)stream.write(`data: ${JSON.stringify({source:'',message})}\n\n`);};
  const update=asks=>{task={...task,queued:task.queued.filter(q=>!asks.some(a=>a.event_id===q.async_question_id)),pending_asks:asks,pending_ask:asks.at(-1)??null};emit({type:'task',task});};
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');streams.push(res);return;}
    if(url.pathname.startsWith('/api/')){
      let body=data(url)??[];
      if(url.pathname==='/api/state')body={...body,tasks:[task]};
      if(url.pathname==='/api/message-sources')body=[{sourceId:'',workspaceId:'local-workspace'}];
      if(/\/tasks\/[^/]+\/events$/.test(url.pathname))body={events:[a,b,...(resolvedAnswer?[resolvedAnswer]:[])],more:false,newer:false};
      if(req.method==='POST'&&url.pathname.endsWith('/async-answers')){let raw='';for await(const chunk of req)raw+=chunk;answers.push(JSON.parse(raw));task={...task,queued:[...task.queued,{id:'queued-'+answers.length,async_question_id:answers.at(-1).event_id,text:answers.at(-1).text,created_at:a.ts}]};update(task.pending_asks.filter(q=>q.event_id!==answers.at(-1).event_id));body={task_id:'t0',queued_id:'queued-answer'};if(answers.length===2)await new Promise(resolve=>{releaseAnswer=resolve;});}
      if(req.method==='POST'&&url.pathname.endsWith('/messages')){res.writeHead(500).end(JSON.stringify({error:'일반 메시지 전송 금지'}));return;}
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));let browser;
  try{
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:process.platform==='linux'?['--no-sandbox']:[]});
    const page=await browser.newPage();page.setDefaultTimeout(5000);
    await page.goto(`http://127.0.0.1:${server.address().port}/?message=1&source=local-workspace&task=t0&event=49`,{waitUntil:'domcontentloaded'});
    const option=id=>`.thread-content [data-post="${id}"] .async button[role="radio"]`;
    await page.waitForSelector(option(48));
    assert.equal(await page.$$eval('[data-queue-index]',nodes=>nodes.length),2,'응답 큐에 A/B 모두 표시');
    await page.$eval('.queue-row.ask button',node=>node.click());
    await page.waitForSelector('.thread-content [data-post="48"].flash');
    emit({type:'event',event:{...ask(51),payload:{text:'새 진행 메시지'}}});
    await page.waitForFunction(()=>document.body.textContent.includes('다음 기록 더 보기'));
    assert.equal(await page.$eval(option(48),el=>el.disabled),false,'SSE 뒤에도 A는 미답 상태');
    await page.click(option(48));
    await page.waitForFunction(sel=>document.querySelector(sel)?.disabled,{},option(48));
    assert.deepEqual(answers,[{event_id:48,text:'#now\n\n진행'}]);
    await page.waitForFunction(()=>document.querySelector('.thread-content [data-post="48"] .resolution')?.textContent.includes('답변 대기 중'));
    assert.equal(await page.$eval(option(49),el=>el.disabled),false,'A 답변은 B를 닫지 않음');
    update([pending(a),pending(b)]);
    await page.waitForFunction(sel=>!document.querySelector(sel)?.disabled,{},option(48));
    update([pending(a)]);
    await page.waitForFunction(sel=>document.querySelector(sel)?.disabled,{},option(49));
    assert.equal(await page.$eval(option(48),el=>el.disabled),false,'다른 기기의 B 답변은 A에 영향 없음');
    await page.click(option(48));
    await page.waitForFunction(sel=>document.querySelector(sel)?.disabled,{},option(48));
    update([pending(a)]);
    await page.waitForFunction(sel=>!document.querySelector(sel)?.disabled,{},option(48));
    assert.ok(releaseAnswer);
    await page.$$eval(option(48),nodes=>nodes.at(-1).click());
    await page.type('.thread-content [data-post="48"] .async textarea','취소 후 새 초안');
    releaseAnswer();
    await new Promise(resolve=>setTimeout(resolve,300));
    assert.equal(await page.$eval(option(48),el=>el.disabled),false,'지연된 접수 응답이 취소 후 재개된 질문을 잠그지 않음');
    assert.equal(await page.$eval('.thread-content [data-post="48"] .async textarea',el=>el.value),'취소 후 새 초안','지연된 응답이 재개 후 초안을 지우지 않음');
    task={...task,pending_asks:[],queued:[{id:'general',text:'general reply',created_at:a.ts,async_question_watermark:48,async_question_ids:[48]}]};emit({type:'task',task});
    await page.waitForFunction(()=>document.querySelector('.thread-content [data-post="48"] .resolution')?.textContent.includes('메시지 전송 대기 중'));
    assert.equal(await page.$eval(option(48),el=>el.disabled),true);
    task={...task,pending_asks:[],queued:[{id:'general',text:'general reply',created_at:a.ts,async_question_watermark:60,async_question_ids:[]}]};emit({type:'task',task});
    await page.waitForFunction(()=>document.querySelector('.thread-content [data-post="48"] .resolution')?.textContent.includes('지금 답을 기다리는 질문이 아닙니다'));
    task={...task,queued:[]};update([pending(a)]);
    await page.waitForFunction(sel=>!document.querySelector(sel)?.disabled,{},option(48));
    for(const payload of [{text:'earlier queued reply',async_question_watermark:47},{text:'agent request',request:{id:'request-1'}}]) {
      resolvedAnswer={id:60,task_id:'t0',session_id:'s0',kind:'user',ts:a.ts,payload};
      await page.goto(`http://127.0.0.1:${server.address().port}/?message=1&source=local-workspace&task=t0&event=48`);
      await page.waitForSelector(option(48));
      assert.equal(await page.$eval(option(48),el=>el.disabled),false,'범위 밖 답장과 에이전트 문의는 미답 카드를 잠그지 않음');
    }
    task={...task,pending_asks:undefined,pending_ask:pending(a)};emit({type:'task',task});
    await page.waitForFunction(()=>document.body.textContent.includes('질문별 미답 상태를 확인하려면 서버를 업데이트'));
    assert.equal(await page.$eval(option(48),el=>el.disabled),true,'구형 서버에서 일반 메시지로 답변하지 않음');
    task={...task,pending_asks:[pending(a)],queued:[]};
    resolvedAnswer={id:60,task_id:'t0',session_id:'s0',kind:'user',ts:a.ts,payload:{text:'already answered',async_question_id:48}};
    await page.goto(`http://127.0.0.1:${server.address().port}/?message=1&source=local-workspace&task=t0&event=48`);
    await page.waitForSelector(option(48));
    assert.equal(await page.$eval(option(48),el=>el.disabled),true,'실제 답변이 있으면 오래된 pending 스냅샷이 선택지를 되살리지 않음');

  }finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
