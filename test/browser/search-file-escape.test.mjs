import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {createServer as createViteServer} from 'vite';
import react from '@vitejs/plugin-react';
import puppeteer from 'puppeteer-core';
import {DocumentPreviews} from '../../hub/src/document-previews.ts';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

// Serve the actual App sources in development mode; this regression does not require a full build.
test('search file panes return in one Escape while regular pins keep their thread and saved items', {timeout:90000}, async () => {
  const data=interactionData(8,'short');
  for(const rows of data.data)for(const event of rows)event.payload.text='검색파일 [문서 열기](report.md) · [HTML 열기](report.html)';
  const html='<!doctype html><html><head id="preserved-head"><meta charset="utf-8"></head><body><div id="frame-text">HTML 선택할 문서 본문</div><script>window.documentExample=true</script><p id="tail">마지막까지 전달하기 전 대기하는 문서</p></body></html>';
  const documents=new DocumentPreviews(async(_s,_t,_href,_b,receive)=>receive(new Response(html,{headers:{'x-desk-filename':'report.html','content-length':String(Buffer.byteLength(html))}})));
  const vite=await createViteServer({root:resolve(import.meta.dirname,'../../web'),configFile:false,plugins:[react()],logLevel:'error',server:{middlewareMode:true,hmr:false},optimizeDeps:{include:['react','react-dom/client','react/jsx-runtime','react/jsx-dev-runtime','katex','highlight.js']},appType:'spa'});
  let browser;
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'}).write('data: {"source":"","connected":true}\n\n');return;}
    if(url.pathname.startsWith('/_preview/')){
      // Keep the parser loading after its visible content, exposing the old late-installed bridge.
      res.end=body=>{res.write(body.subarray(0,-16));return res;};
      const [, ,id,...path]=url.pathname.split('/');await documents.serve(id,path.join('/'),res,`http://127.0.0.1:${server.address().port}`);return;
    }
    if(!url.pathname.startsWith('/api/')){vite.middlewares(req,res);return;}
    let body=data(url);
    const events=/^\/api\/tasks\/([^/]+)\/events$/.exec(url.pathname);
    if(events)body={events:data.data.flat().filter(e=>e.task_id===events[1]),more:false};
    if(url.pathname==='/api/preview'){
      let input='';for await(const chunk of req)input+=chunk;
      const request=JSON.parse(input||'{}');
      body=req.method==='POST'?(request.href.endsWith('.html')
        ?await documents.prepare('',request.task_id,request.href,false,()=>true,undefined,'fixture')
        :{name:request.href,kind:'markdown',url:'/_preview/fixture/report.md',text:'고정한 문서 본문'}):{ok:true};
    }
    if(url.pathname==='/api/preview/interactive'){let input='';for await(const chunk of req)input+=chunk;const request=JSON.parse(input);body=await documents.interactive(request.id,request.version,'fixture');}
    if(url.pathname==='/api/prompt-templates')body={revision:'empty',items:[]};
    if(url.pathname==='/api/subagents')body=[];
    if(body===undefined)body=[];
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));
  });
  try{
    await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});
    const page=await browser.newPage();page.setDefaultTimeout(10000);await page.setViewport({width:1440,height:1000});
    const errors=[];page.on('pageerror',error=>{errors.push(error.message);console.error('브라우저 오류:',error.message);});
    await page.evaluateOnNewDocument(()=>{
      if(window.parent!==window)return;
      localStorage.setItem('agent-desk.columns.v2',JSON.stringify([{id:'original',title:'원래 컬럼',filter:{}}]));
      localStorage.setItem('agent-desk.drawer','0');
      localStorage.setItem('agent-desk.editor-mode','emacs');
      localStorage.setItem('agent-desk.threadReferences',JSON.stringify({t0:{ids:[1],files:['existing.md'],open:false}}));
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('[data-col="original"] [data-post]');
    const search=async()=>{
      await page.keyboard.press('/');await page.waitForSelector('[aria-label="검색어"]');
      await page.focus('[aria-label="검색어"]');await page.keyboard.down(process.platform==='darwin'?'Meta':'Control');await page.keyboard.press('a');await page.keyboard.up(process.platform==='darwin'?'Meta':'Control');await page.type('[aria-label="검색어"]','검색파일');await page.keyboard.press('Enter');
      await page.waitForSelector('.search-float .local-link');
    };
    const file=async(html=false)=>{
      await page.click('.search-float .local-link'+(html?'[href*="report.html"]':'[href*="report.md"]'));
      await page.waitForSelector('.thread-references:not([inert]) .document-card');
    };
    const closed=async()=>{
      await page.waitForSelector('.thread-references:not([inert])',{hidden:true});
      await page.waitForSelector('.search-float',{hidden:true});
    };
    await search();await file();await page.keyboard.press('Escape');await closed();
    assert.equal(await page.$('.thread'),null,'a thread opened only for the search file must not remain');
    assert.equal(await page.$eval('section.focused',e=>e.dataset.col),'original');
    assert.equal(await page.evaluate(()=>!!document.activeElement?.closest('[inert]')),false,'focus must leave the hidden search or pinned pane');
    // A search result may first open its task, and the document can then be opened from that thread.
    await search();await page.click('.search-float .ctx');await page.waitForSelector('.thread .local-link[href*="report.md"]');
    await page.click('.thread .local-link[href*="report.md"]');await page.waitForSelector('.thread-references:not([inert])');
    await page.keyboard.press('Escape');await closed();assert.equal(await page.$('.thread'),null,'an intermediate search-result thread is also temporary');
    // Only the focused document frame in the current pane can forward Escape.
    await search();await file(true);await page.waitForSelector('.document-card iframe');
    let frame=await (await page.$('.document-card iframe')).contentFrame();await frame.waitForSelector('#frame-text');assert.equal(await frame.evaluate(()=>document.readyState),'loading');await frame.click('#frame-text');
    await page.evaluate(()=>window.postMessage({type:'desk-document-escape'},'*'));
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.ok(await page.$('.thread-references:not([inert])'),'a forged parent-window message is ignored');
    await page.keyboard.press('Escape');await closed();assert.equal(await page.$('.thread'),null,'Escape works after focusing inside HTML');
    // Trusted HTML has the bridge before its own scripts, while the response is still loading.
    await search();await file(true);await page.waitForSelector('[aria-label="이 문서에서 JS 실행"]');await page.click('[aria-label="이 문서에서 JS 실행"]');
    await page.click('[aria-label="문서 JS 실행 확인"] .primary');await page.waitForSelector('.document-interactive iframe');
    frame=await (await page.$('.document-interactive iframe')).contentFrame();await frame.waitForSelector('#frame-text');
    assert.equal(await frame.evaluate(()=>document.readyState),'loading');assert.equal(await frame.$eval('head',e=>e.id),'preserved-head');
    await frame.click('#frame-text');await page.keyboard.press('Escape');await closed();assert.equal(await page.$('.thread'),null);
    // A selected passage consumes the first Escape, just as it does outside a frame.
    await search();await file(true);await page.waitForSelector('.document-card iframe');
    frame=await (await page.$('.document-card iframe')).contentFrame();await frame.waitForSelector('#frame-text');await frame.click('#frame-text');
    await frame.evaluate(()=>{const range=document.createRange();range.selectNodeContents(document.querySelector('#frame-text'));getSelection().removeAllRanges();getSelection().addRange(range);window.dispatchEvent(new PointerEvent('pointerup',{button:0,clientX:20,clientY:20}));});
    await page.waitForSelector('.selection-actions');await page.keyboard.press('Escape');await page.waitForSelector('.selection-actions',{hidden:true});
    assert.ok(await page.$('.thread-references:not([inert])'),'clearing selection keeps its document open');
    assert.ok(await page.$('.search-float'),'clearing selection keeps search open');
    await page.keyboard.press('Escape');await closed();assert.equal(await page.$('.thread'),null);
    // Open t0 directly: its prior pins remain, and Escape now closes only its reading surface.
    await page.evaluate(()=>window.dispatchEvent(new CustomEvent('desk-document-open',{detail:{taskId:'t0',href:'report.md'}})));
    await page.waitForSelector('.thread-references:not([inert]) .document-card');
    await page.keyboard.press('Escape');await page.waitForSelector('.thread-references:not([inert])',{hidden:true});
    assert.ok(await page.$('.thread[data-task="t0"]'));
    const pins=await page.evaluate(()=>JSON.parse(localStorage.getItem('agent-desk.threadReferences')).t0);
    assert.deepEqual(pins.ids,[1]);assert.ok(pins.files.includes('existing.md'));assert.ok(pins.files.includes('report.md'));
    // Both the common shortcut and close button preserve pins; Escape restores the original thread.
    await page.keyboard.down('Control');await page.keyboard.press('Semicolon');await page.keyboard.up('Control');
    await page.waitForSelector('.thread-references:not([inert])');
    await page.click('[aria-label="고정한 글 창 닫기"]');await page.waitForSelector('.thread-references:not([inert])',{hidden:true});
    await search();await file();await page.keyboard.press('Escape');await closed();
    assert.ok(await page.$('.thread[data-task="t0"]'),'search returns to the thread that was already open');
    assert.deepEqual(errors,[]);
  }finally{
    await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await vite.close();await documents.close();
  }
});
