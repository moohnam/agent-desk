import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {subagentData} from '../../perf-bench/subagent-data.mjs';

// Exercise the real pane with hundreds of short cards, distant chips and live lifecycle updates.
for (const tall of [false,true]) test(`background command cards mount a latest viewport and load other windows only on demand (${tall?'tall':'short'})`, {timeout:45_000}, async()=>{
  const data=subagentData(4,'short',{agents:1,commands:300,steps:4}), dist=resolve(import.meta.dirname,'../../web/dist');
  const list=data(new URL('http://fixture/api/tasks/t0/subagents'));
  for(const command of list.filter(s=>s.type==='local_bash'))Object.assign(command,{toolUseId:'call-0',output:tall?'측정 출력 줄\n'.repeat(200):'짧은 출력'});
  const streams=new Set(), bodyRequests=[];let failOldBody=true;
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://fixture');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');streams.add(res);req.on('close',()=>streams.delete(res));return;}
    if(url.pathname.startsWith('/api/')){
      let body=data(url)??[];
      if(url.pathname==='/api/tasks/t0/subagents'){
        if(url.searchParams.has('bodies')){
          const ids=JSON.parse(url.searchParams.get('bodies')).map(([,id])=>id);bodyRequests.push(ids);
          if(failOldBody&&ids.includes('b0')){res.writeHead(500,{'content-type':'application/json'}).end(JSON.stringify({error:'시험 실패'}));return;}
          body=list.filter(s=>ids.includes(s.id));
        }else if(url.searchParams.get('view')==='preview')body=list.map((s,i)=>{
          if(s.type!=='local_bash'||i>=list.length-8)return s;
          const {command,output,summary,...preview}=s;return {...preview,body_deferred:true};
        });
      }
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const send=subagent=>{for(const res of streams)res.write(`data: ${JSON.stringify({source:'',message:{type:'subagent',subagent}})}\n\n`);};
  let browser;
  try{
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
    const page=await browser.newPage();page.setDefaultTimeout(6000);await page.setViewport({width:1500,height:850});
    await page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.columns.v2',JSON.stringify([{id:'c0',title:'명령 테스트',filter:{taskIds:['t0']}}])));
    await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('[data-post]');await page.click('section[data-col="c0"] [data-post]');
    await page.waitForSelector('.sa-chip');await page.keyboard.press('b');
    await page.waitForSelector('.subagent-panel');
    const panelWidth = () => page.$eval('.subagent-panel', el => el.clientWidth);
    const splitWidth = await panelWidth();
    await page.click('[aria-label="서브 에이전트 창 전체 화면으로 확대"]');
    await page.waitForSelector('[aria-label="서브 에이전트 창 원래 크기로"]');
    assert.ok(await panelWidth() > splitWidth);
    await page.keyboard.press('Escape');
    await page.waitForSelector('[aria-label="서브 에이전트 창 전체 화면으로 확대"]');
    assert.equal(await panelWidth(), splitWidth);
    await page.keyboard.down('Shift'); await page.keyboard.press('KeyF'); await page.keyboard.up('Shift');
    await page.click('[aria-label="서브 에이전트 창 원래 크기로"]');
    assert.equal(await panelWidth(), splitWidth);
    const column='[data-column="commands"]', cards=`${column} [data-command]`, feed=`${column} .feed`;
    // Read after the requested bodies are painted and resize/scroll restoration
    // has left both the viewport and its cards in the same place across frames.
    const settleCommands = () => page.evaluate(async selector => {
      const f = document.querySelector(selector);
      let previous, stable = 0;
      const deadline = performance.now() + 6000;
      while (performance.now() < deadline) {
        await new Promise(requestAnimationFrame);
        const rows = [...f.querySelectorAll('[data-command]')];
        const ready = rows.length && rows.every(row => /현재 출력:|출력 끝부분:/.test(row.textContent));
        const geometry = JSON.stringify([f.scrollTop, f.scrollHeight, f.clientHeight,
          ...rows.map(row => [row.dataset.command, row.offsetTop, row.offsetHeight])]);
        stable = ready && geometry === previous ? stable + 1 : 0;
        if (stable >= 2) return;
        previous = geometry;
      }
      throw new Error('명령 본문과 스크롤 위치가 안정되지 않았습니다');
    }, feed);
    const readMiddle = async () => {
      await settleCommands();
      const target = await page.$eval(feed, async f => {
        const rows = [...f.querySelectorAll('[data-command]')];
        const row = rows[Math.floor(rows.length / 3)];
        const delta = row.getBoundingClientRect().top - f.getBoundingClientRect().top + 30;
        if (Math.abs(delta) > 1) {
          const scrolled = new Promise(resolve => f.addEventListener('scroll', resolve, {once:true}));
          f.scrollTop += delta;
          await scrolled;
        }
        return row.dataset.command;
      });
      await settleCommands();
      const reading = await page.$eval(feed, f => {
        const edge = f.getBoundingClientRect(), rows = [...f.querySelectorAll('[data-command]')];
        const at = rows.findIndex(row => row.getBoundingClientRect().bottom > edge.top);
        const row = rows[at], next = rows[at + 1];
        return {key:row.dataset.command, offset:row.getBoundingClientRect().top-edge.top,
          next:next.dataset.command, nextOffset:next.getBoundingClientRect().top-edge.top,
          latestOutside:rows.at(-1).getBoundingClientRect().top > edge.bottom};
      });
      assert.equal(reading.key, target, 'the requested card is at the reading edge');
      assert.ok(reading.latestOutside, 'the latest card starts outside the reading viewport');
      return reading;
    };
    await page.waitForSelector(cards);
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    const initial=await page.$$eval(cards,es=>es.map(e=>e.dataset.command));
    assert.ok(initial.length>0&&initial.length<20,JSON.stringify(initial));assert.equal(initial.at(-1),'s0/b299');
    const geometry=await page.$eval(feed,e=>{const r=e.querySelector('[data-command]:last-child').getBoundingClientRect(),f=e.getBoundingClientRect();return {bottomGap:e.scrollHeight-e.scrollTop-e.clientHeight,cardTop:r.top,cardBottom:r.bottom,feedTop:f.top,feedBottom:f.bottom};});
    assert.ok(geometry.bottomGap<3&&geometry.cardBottom>geometry.feedTop&&geometry.cardTop<geometry.feedBottom,JSON.stringify(geometry));
    assert.match(await page.$eval(`${column} .meta`,e=>e.textContent),/300개 · 표시/);
    await new Promise(r=>setTimeout(r,250));assert.equal((await page.$$(cards)).length,initial.length,'idle does not load more history');
    await page.$eval(feed,e=>{e.scrollTop=0;});
    await page.waitForFunction((selector,n)=>document.querySelectorAll(selector).length>n,{},cards,initial.length);
    const olderCount=(await page.$$(cards)).length;assert.ok(olderCount<30);
    // A far-away chip jumps to a small window instead of rendering the 300 intervening cards.
    await page.$$eval('.sa-chip',es=>es.find(e=>e.querySelector('b')?.textContent==='명령: 측정 명령 1').click());
    await page.waitForSelector(`${column} [data-command="s0/b0"] .post.selected`);
    await page.waitForSelector(`${column} [role="alert"]`);failOldBody=false;
    await page.$$eval(`${column} [role="alert"] button`,es=>es.find(e=>e.textContent==='다시 시도').click());
    await page.waitForSelector(`${column} [role="alert"]`,{hidden:true});
    await page.waitForFunction(({column,output})=>document.querySelector(column+' [data-command="s0/b0"] .post')?.textContent.includes(output),{},
      {column,output:tall?'측정 출력 줄':'짧은 출력'});
    assert.ok(bodyRequests.every(ids=>ids.length<=8),'body requests remain bounded');
    assert.ok(!bodyRequests.some(ids=>ids.includes('b150')),'distant chip does not hydrate intervening cards');
    assert.ok((await page.$$(cards)).length<20);
    assert.ok(await page.$(`${column} button`));
    // Keyboard navigation can leave this window in both directions and return to the latest card.
    await page.$eval(column,e=>e.dispatchEvent(new MouseEvent('mousedown',{bubbles:true})));
    await page.keyboard.press('j');await page.waitForSelector(`${column} [data-command="s0/b1"] .post.selected`);
    await page.keyboard.press('k');await page.waitForSelector(`${column} [data-command="s0/b0"] .post.selected`);
    await page.keyboard.press('G');await page.waitForSelector(`${column} [data-command="s0/b299"] .post.selected`);
    assert.ok((await page.$$(cards)).length<20);
    await page.keyboard.press('g');await page.keyboard.press('g');await page.waitForSelector(`${column} [data-command="s0/b0"] .post.selected`);
    await page.$$eval(`${column} button`,es=>es.find(e=>e.textContent==='이후 명령 더 보기').click());
    await page.waitForFunction((selector,n)=>document.querySelectorAll(selector).length>n,{},cards,initial.length);
    await page.$$eval(`${column} button`,es=>es.find(e=>e.textContent==='최신 명령 보기').click());
    await page.waitForSelector(`${column} [data-command="s0/b299"] .post.selected`);
    await page.keyboard.press('k');await page.keyboard.press('o');
    await page.waitForSelector(`${column} [data-command="s0/b298"] .activity.open`);
    // Reading above the bottom stays anchored while a command starts and another one ends.
    // Give the viewport enough surrounding cards to read away from either edge.
    for (let i=0;i<3;i++) {
      await page.$$eval(`${column} button`,es=>es.find(e=>e.textContent==='이전 명령 더 보기').click());
      await settleCommands();
    }
    const reading=await readMiddle();
    send({...list.find(s=>s.id==='b0'),status:'completed'});
    await page.waitForFunction(selector=>/300개.*실행 중 299/.test(document.querySelector(selector).textContent),{},`${column} .meta`);
    assert.match(await page.$eval('.subagent-panel .reference-head h2 span',e=>e.textContent),/^실행 중 300 · /,'the agent and the 299 commands still running');
    const newCommand={...list.at(-1),id:'b300',description:'새 명령',created_at:'2026-12-03T00:00:00Z'};send(newCommand);
    await page.waitForSelector(`${column} [data-command="s0/b300"]`);
    const ended=list.find(s=>s.id==='b299');send({...ended,background:false});
    await page.waitForSelector(`${column} [data-command="s0/b299"]`,{hidden:true});
    // The card being read, and the opened one, end where they are and show how.
    for(const id of [reading.key.slice(3),'b298'])send({...list.find(s=>s.id===id),status:'failed'});
    await page.waitForFunction((column,keys)=>keys.every(key=>document.querySelector(`${column} [data-command="${key}"]`)?.textContent.includes('실패')),{},column,[reading.key,'s0/b298']);
    assert.ok(await page.$(`${column} [data-command="s0/b298"] .post.selected .activity.open`),'selection and expanded command survive live changes');
    await settleCommands();
    const offset=await page.$eval(feed,(e,key)=>e.querySelector(`[data-command="${key}"]`).getBoundingClientRect().top-e.getBoundingClientRect().top,reading.key);
    assert.ok(Math.abs(offset-reading.offset)<2,`${reading.offset} -> ${offset}`);
    // If every mounted command turns out to be a foreground one, the remaining neighbours fill the
    // screen again; a larger viewport replenishes only its missing space.
    const mounted=await page.$$eval(cards,es=>es.map(e=>e.dataset.command));
    for(const key of mounted){const row=key==='s0/b300'?newCommand:list.find(s=>`s0/${s.id}`===key);Object.assign(row,{background:false});send(row);}
    await page.waitForFunction((selector,old)=>[...document.querySelectorAll(selector)].every(e=>!old.includes(e.dataset.command)),{},cards,mounted);
    const filled=selector=>{
      const e=document.querySelector(selector),rows=e?.querySelectorAll('[data-command]');
      return rows?.length&&rows[rows.length-1].getBoundingClientRect().bottom-rows[0].getBoundingClientRect().top>=e.clientHeight;
    };
    await page.waitForFunction(filled,{},feed);
    await settleCommands();
    const afterEnd=(await page.$$(cards)).length;
    assert.ok(afterEnd>1&&afterEnd<20,'removed visible window is replaced by a viewport, not all 290+ commands');
    const growBy=await page.$eval(feed,f=>f.scrollHeight-f.clientHeight+200);
    await page.setViewport({width:1500,height:page.viewport().height+growBy});
    await page.waitForFunction(filled,{},feed);
    await settleCommands();
    assert.ok((await page.$$(cards)).length>afterEnd&&(await page.$$(cards)).length<20,'viewport growth mounts only the additional screen space');
    // Read far above the latest screen, then remove exactly the top visible
    // card. A surviving neighbour must retain its position instead of jumping
    // thousands of pixels to the newest command.
    for(let i=0;i<10;i++){
      const before=(await page.$$(cards)).length;
      await page.$$eval(`${column} button`,es=>es.find(e=>e.textContent==='이전 명령 더 보기').click());
      await page.waitForFunction((selector,n)=>document.querySelectorAll(selector).length>n,{},cards,before);
    }
    const removing=await readMiddle();
    const anchorCommand=list.find(s=>`s0/${s.id}`===removing.key);Object.assign(anchorCommand,{background:false});send(anchorCommand);
    await page.waitForSelector(`${column} [data-command="${removing.key}"]`,{hidden:true});
    await settleCommands();
    const restored=await page.$eval(feed,(e,key)=>({offset:e.querySelector(`[data-command="${key}"]`).getBoundingClientRect().top-e.getBoundingClientRect().top,latestTop:Array.from(e.querySelectorAll('[data-command]')).at(-1).getBoundingClientRect().top,viewportBottom:e.getBoundingClientRect().bottom}),removing.next);
    assert.ok(Math.abs(restored.offset-removing.nextOffset)<2,`neighbour anchor ${removing.nextOffset} -> ${restored.offset}`);
    assert.ok(restored.latestTop>restored.viewportBottom,'removing the read card does not jump to the latest screen');
  }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});

test('ended background commands open with how they ended and the end of their output; foreground and unproven ones stay out', {timeout:45_000}, async()=>{
  const data=subagentData(4,'short',{agents:1,commands:0,steps:4}), dist=resolve(import.meta.dirname,'../../web/dist');
  const row=(id,at,info)=>({id,session_id:'s0',task_id:'t0',type:'local_bash',description:id,command:`run ${id}`,toolUseId:'call-0',background:true,detailed:true,
    created_at:`2026-01-02T00:00:0${at}Z`,updated_at:`2026-01-02T00:01:0${at}Z`,...info});
  const rows=[
    row('running',0,{status:'running',output:'지금까지 출력'}),
    row('done',1,{status:'completed',output:'완료 출력',summary:'종료 코드 0'}),
    row('failed',2,{status:'failed',output:'실패 출력',summary:'종료 코드 3'}),
    row('stopped',3,{status:'stopped'}),
    row('foreground',4,{status:'completed',background:false,output:'포그라운드'}),
    row('unproven',5,{type:'shell',status:'ended',detailed:false,backgroundEvidence:'native'}),
    row('listed',6,{type:'shell',status:'running',detailed:false,backgroundEvidence:'native'}),
  ];
  const streams=new Set();
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://fixture');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');streams.add(res);req.on('close',()=>streams.delete(res));return;}
    if(url.pathname.startsWith('/api/')){
      let body=data(url)??[];
      if(url.pathname==='/api/tasks/t0/subagents')body=url.searchParams.has('bodies')
        ? rows.filter(s=>JSON.parse(url.searchParams.get('bodies')).some(([,id])=>id===s.id))
        : [...data(new URL('http://fixture/api/tasks/t0/subagents')),...rows.map(s=>{
          if(s.status==='running')return s;
          const {command,output,summary,...preview}=s;return {...preview,body_deferred:true};
        })];
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  let browser;
  try{
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
    const page=await browser.newPage();page.setDefaultTimeout(6000);await page.setViewport({width:1500,height:2400});
    await page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.columns.v2',JSON.stringify([{id:'c0',title:'명령 테스트',filter:{taskIds:['t0']}}])));
    await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('[data-post]');await page.click('section[data-col="c0"] [data-post]');
    await page.waitForSelector('.sa-chip');
    const chips=await page.$$eval('.sa-chip',es=>es.map(e=>e.textContent));
    assert.ok(chips.some(t=>t.includes('명령: done')&&t.includes('완료'))&&chips.some(t=>t.includes('명령: failed')&&t.includes('실패')),JSON.stringify(chips));
    assert.ok(!chips.some(t=>/foreground|unproven/.test(t)));
    await page.$$eval('.sa-chip',es=>es.find(e=>e.textContent.includes('명령: failed')).click());
    const column='[data-column="commands"]', card=id=>`${column} [data-command="s0/${id}"]`;
    await page.waitForSelector(`${card('failed')} .post.selected`);
    await page.waitForFunction(selector=>document.querySelector(selector)?.textContent.includes('실패 출력'),{},card('failed'));
    // The end of the column, where it opens: running ones last, after the others as they ended.
    await page.$eval(column,e=>e.dispatchEvent(new MouseEvent('mousedown',{bubbles:true})));
    await page.keyboard.press('g');await page.keyboard.press('g');
    await page.waitForFunction((selector,n)=>document.querySelectorAll(selector).length===n,{},`${column} [data-command]`,5);
    await page.waitForFunction(selector=>!document.querySelector(selector).textContent.includes('불러오는 중'),{},column);
    assert.deepEqual(await page.$$eval(`${column} [data-command]`,es=>es.map(e=>e.dataset.command)),['s0/done','s0/failed','s0/stopped','s0/running','s0/listed']);
    const text=id=>page.$eval(card(id),e=>e.textContent);
    assert.match(await text('done'),/완료.*종료 코드 0.*출력 끝부분:.*완료 출력/s);
    assert.match(await text('failed'),/실패.*종료 코드 3.*실패 출력/s);
    assert.match(await text('stopped'),/중지됨.*저장된 출력이 없습니다/s);
    assert.match(await text('running'),/실행 중.*현재 출력:.*지금까지 출력/s);
    assert.match(await text('listed'),/실행 중.*이 실행의 출력은 기록되지 않습니다/s);
    assert.equal((await page.$$(`${column} .working`)).length,2,'only running commands show as working');
    assert.match(await page.$eval(`${column} .meta`,e=>e.textContent),/5개.*실행 중 2/);
    assert.match(await page.$eval('.subagent-panel .reference-head h2 span',e=>e.textContent),/^실행 중 3 · 6$/);
    // A command that ends keeps its card and shows how.
    for(const res of streams)res.write(`data: ${JSON.stringify({source:'',message:{type:'subagent',subagent:{...rows[0],status:'completed',output:'마지막 출력',updated_at:'2026-01-02T00:02:00Z'}}})}\n\n`);
    await page.waitForFunction(selector=>/완료.*마지막 출력/s.test(document.querySelector(selector)?.textContent),{},card('running'));
    assert.match(await page.$eval(`${column} .meta`,e=>e.textContent),/5개.*실행 중 1/);
  }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
