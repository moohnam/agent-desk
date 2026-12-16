import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

test('thread usage details support mouse, keyboard and touch within the viewport', {timeout:30000}, async () => {
  const data=interactionData(4,'short'),dist=resolve(import.meta.dirname,'../../web/dist');
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
    if(url.pathname.startsWith('/api/')){
      let body=data(url)??[];
      if(url.pathname.endsWith('/account-profiles'))body={requestId:'profiles-test'};
      if(url.pathname==='/api/account-profiles/profiles-test')body={requestId:'profiles-test',view:{profiles:[],defaultId:null,selectedId:null}};
      if(url.pathname==='/api/state') body={...body,tasks:body.tasks.map(t=>({...t,runner_id:'test-runner',runner_connected:false,source:'app'}))};
      if(/\/tasks\/[^/]+\/events$/.test(url.pathname))body={events:[{id:999,task_id:url.pathname.split('/')[3],kind:'status',ts:'2026-11-25T00:00:00Z',payload:{state:'started',detail:{model:'claude-sonnet-4-6'}}}],more:false};
      if(url.pathname==='/api/runner-usage')body=url.searchParams.has('engine')?{status:'offline',value:{engine:'claude',plan:null,fetchedAt:'2026-11-25T00:00:00Z',windows:[{label:'5시간',usedPercent:20,resetsAt:'2026-11-25T05:00:00Z',applicability:'all'},{label:'주간',usedPercent:65,resetsAt:null,applicability:'all'},{label:'Opus',usedPercent:99,resetsAt:null,applicability:'opus'},...Array.from({length:20},(_,i)=>({label:`추가 ${i}`,usedPercent:1,resetsAt:null,applicability:'all'}))]}}:[{id:'local',runnerId:'test-runner',label:'test'}];
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try {const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();const bytes=await readFile(file);res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(bytes);}catch{res.writeHead(404).end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  try{
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
    // A next-turn setting cannot identify the active model or its quota.
    for(const [engine,next,current,remaining] of [
      ['codex','astra',null,79], ['claude','opus',null,79],
      ['agy','flash','gemini-4-neon-high',81], ['agy','flash','claude-sonnet-5-5-low',15],
    ]){
      const page=await browser.newPage();page.setDefaultTimeout(5000);
      await page.setViewport({width:1280,height:900});
      const requests=[];
      await page.setRequestInterception(true);
      page.on('request',req=>{
        const url=new URL(req.url());
        let body;
        if(url.pathname==='/api/state'){
          const state=data(url);
          body={...state,tasks:state.tasks.map(t=>({...t,engine,model:next,runner_id:'test-runner',runner_connected:true,source:'app'}))};
        }else if(/\/tasks\/[^/]+\/events$/.test(url.pathname))body={events:current?[{
          id:999,task_id:url.pathname.split('/')[3],kind:'status',ts:'2026-11-25T00:00:00Z',payload:{state:'started',detail:{model:current}},
        }]:[],more:false};
        else if(url.pathname==='/api/runner-usage' && url.searchParams.has('engine')){
          requests.push([url.searchParams.get('runner'),url.searchParams.get('engine')]);
          body={status:'ready',value:{engine,plan:null,fetchedAt:new Date().toISOString(),windows:engine==='agy'?[
            {label:'Gemini Models · 주간',usedPercent:19,resetsAt:null},
            {label:'Gemini Models · 5시간',usedPercent:0,resetsAt:null},
            {label:'Claude and GPT models · 주간',usedPercent:85,resetsAt:null},
          ]:[
            {label:'주간',usedPercent:21,resetsAt:null,applicability:'all'},
            {label:'특정 모델',usedPercent:99,resetsAt:null,applicability:engine==='claude'?'opus':'unknown'},
          ]}};
        }else return void req.continue();
        void req.respond({status:200,contentType:'application/json',body:JSON.stringify(body)});
      });
      await page.goto(`http://127.0.0.1:${server.address().port}`);
      await page.waitForSelector('[data-post]');await page.keyboard.press('r');
      if(engine==='codex')await page.waitForFunction(()=>document.querySelector('.thread')?.textContent.includes('Codex → Astra (다음 턴)'));
      await page.waitForSelector('.thread-usage > button');
      assert.equal(await page.$eval('.thread-usage > button',e=>e.textContent),remaining+'% 남음');
      assert.deepEqual(requests,[['test-runner',engine]]);
      await page.close();
    }
    for(const touch of [false,true]){
      const page=await browser.newPage();page.setDefaultTimeout(5000);
      if(touch){const cdp=await page.createCDPSession();await cdp.send('Emulation.setCPUThrottlingRate',{rate:6});}
      await page.setViewport({width:touch?390:1100,height:844,isMobile:touch,hasTouch:touch});
      await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
      await page.waitForSelector('[data-post]');await page.keyboard.press('r');
      const button='.thread-usage > button', detail='.thread-usage-detail';
      await page.waitForSelector(button);assert.match(await page.$eval(button,e=>e.textContent),/35% 남음/);
      assert.ok(await page.$('.thread-usage.stale'));
      if(touch)await page.tap(button);else await page.hover(button);
      await page.waitForSelector(detail);assert.match(await page.$eval(detail,e=>e.textContent),/조회/);
      const bounds=await page.$eval(detail,e=>({left:e.getBoundingClientRect().left,right:e.getBoundingClientRect().right,width:innerWidth}));
      assert.ok(bounds.left>=0&&bounds.right<=bounds.width,JSON.stringify(bounds));
      if(!touch){
        const from=await page.$eval(button,e=>{const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};});
        const to=await page.$eval(detail,e=>{const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+30};});
        await page.mouse.move(from.x,from.y);await page.mouse.move(to.x,to.y,{steps:15});
        await new Promise(resolve=>setTimeout(resolve,180));
        assert.ok(await page.$(detail),'pointer can cross into details and remain there');
        // Two CDP round trips can exceed the dismissal delay. Deliver the quick
        // exit and return in one browser task, using the actual hit targets.
        await page.$eval(detail, popup => {
          const box = popup.getBoundingClientRect(), y = box.top + 30;
          const inside = document.elementFromPoint(box.left + box.width / 2, y);
          const outside = document.elementFromPoint(box.left > 20 ? box.left - 10 : box.right + 10, y);
          if (!inside || !popup.contains(inside) || !outside || popup.contains(outside))
            throw new Error('Expected separate hit targets inside and outside the usage popup');
          for (const [from, to] of [[inside, outside], [outside, inside]]) {
            from.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: to }));
            to.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: from }));
          }
        });
        await new Promise(resolve=>setTimeout(resolve,180));
        assert.ok(await page.$(detail),'quick re-entry cancels every pending hover dismissal');
        await page.mouse.wheel({deltaY:150});
        await page.waitForFunction(selector=>document.querySelector(selector)?.scrollTop>0,{},detail);
        assert.ok(await page.$(detail),'details scrolling keeps the popup open');
        await page.mouse.move(1,1);
        await page.waitForSelector(detail,{hidden:true});
        await page.hover(button);
        await page.waitForSelector(detail);
      }
      await page.focus(detail);await page.keyboard.press('Escape');await page.waitForSelector(detail,{hidden:true});
      assert.ok(await page.$eval(button,e=>document.activeElement===e),'Escape returns focus from portalled details');
      await page.keyboard.press('Tab');
      await page.evaluate(()=>{window.__usageNextControl=document.activeElement;});
      await page.focus(button);
      await page.keyboard.press('Enter');await page.waitForSelector(detail);
      await page.keyboard.press('Tab');
      assert.ok(await page.$eval(detail,e=>document.activeElement===e),'Tab reaches portalled details');
      await page.keyboard.down('Shift');await page.keyboard.press('Tab');await page.keyboard.up('Shift');
      assert.ok(await page.$eval(button,e=>document.activeElement===e),'Shift+Tab returns to the anchor');
      await page.keyboard.press('Tab');await page.keyboard.press('Tab');
      assert.ok(await page.evaluate(()=>document.activeElement===window.__usageNextControl),'forward Tab leaves details for the original next control');
      await page.waitForSelector(detail,{hidden:true});
      await page.focus(button);await page.keyboard.press('Enter');await page.waitForSelector(detail);
      // A real first tap can overlap smooth thread movement. The popup must track
      // the anchor rather than close on each subpixel animation step.
      await page.$eval('.thread-usage',async e=>{await e.animate([{transform:'translateX(0)'},{transform:'translateX(5px)'}],{duration:220}).finished;});
      assert.ok(await page.$(detail),'anchor animation keeps details open');
      await page.$eval('.thread-usage',e=>e.style.transform='translateX(3px)');
      await page.waitForFunction(({button,detail})=>{
        const a=document.querySelector(button).getBoundingClientRect(), d=document.querySelector(detail)?.getBoundingClientRect();
        return d && Math.abs(d.top-a.bottom)<1 && Math.abs(d.left-Math.max(8,Math.min(a.left,innerWidth-268)))<1;
      },{}, {button,detail});
      await page.focus(button);await page.keyboard.press('Escape');await page.waitForSelector(detail,{hidden:true});
      await page.keyboard.press('Enter');await page.waitForSelector(detail);
      await page.waitForFunction(({button,detail})=>Math.abs(document.querySelector(button).getBoundingClientRect().bottom-document.querySelector(detail).getBoundingClientRect().top)<1,{}, {button,detail});
      await page.setViewport({width:touch?410:1000,height:844,isMobile:touch,hasTouch:touch});
      await page.waitForSelector(detail,{hidden:true});
      if(!touch){
        await page.evaluate(()=>{
          localStorage.setItem('agent-desk.threadFloat','0');
          localStorage.setItem('agent-desk.columns.v2',JSON.stringify(Array.from({length:4},(_,i)=>({id:`usage-${i}`,title:`컬럼 ${i}`,filter:{}}))));
        });
        await page.reload({waitUntil:'domcontentloaded'});
        await page.waitForSelector('[data-post]');await page.keyboard.press('r');
        await page.waitForSelector(`.deck ${button}`);
        // Leave visible viewport space before the deck, to distinguish container
        // clipping from merely falling outside the browser viewport.
        await page.mouse.move(1,1);
        await page.$eval('.deck',e=>e.style.marginLeft='160px');
        // Start clipping from a fully visible meter, after the initial thread scroll.
        await page.waitForFunction(selector=>{
          const e=document.querySelector(selector), a=e.getBoundingClientRect(), clip=e.closest('.deck').getBoundingClientRect();
          return a.left>=clip.left && a.right<=Math.min(innerWidth,clip.right);
        },{},button);
        await page.focus(button);await page.keyboard.press('Enter');await page.waitForSelector(detail);
        const deckPoint=await page.$eval('.deck',e=>{const r=e.getBoundingClientRect();return {x:r.left+20,y:r.bottom-20};});
        await page.mouse.move(deckPoint.x,deckPoint.y);await page.mouse.wheel({deltaX:1});
        await page.$eval(button,e=>{
          const deck=e.closest('.deck'), a=e.getBoundingClientRect(), clip=deck.getBoundingClientRect();
          deck.scrollBy({left:a.right-clip.left-8,behavior:'instant'});
        });
        await page.waitForFunction(selector=>{
          const e=document.querySelector(selector), a=e.getBoundingClientRect(), clip=e.closest('.deck').getBoundingClientRect();
          return a.left<clip.left && a.right>clip.left && a.right<clip.left+12;
        },{},button);
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        assert.ok(await page.$(detail),'partially visible anchors keep their details');
        await page.$eval('.deck',e=>e.scrollBy({left:20,behavior:'instant'}));
        const clipped=await page.$eval(button,e=>{const a=e.getBoundingClientRect(), c=e.closest('.deck').getBoundingClientRect();return {right:a.right,clip:c.left,scroll:e.closest('.deck').scrollLeft};});
        assert.ok(clipped.right<clipped.clip&&clipped.right>0,JSON.stringify(clipped));
        await page.waitForSelector(detail,{hidden:true});
        await page.$eval(button,e=>e.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'}));
        await page.focus(button);await page.keyboard.press('Enter');await page.waitForSelector(detail);
        await page.$eval('.thread-usage',e=>e.style.transform='translateY(-2000px)');
        await page.waitForSelector(detail,{hidden:true});
      }
      await page.close();
    }
  }finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
