import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

test('스레드 내용 필터의 키보드·선택·빈 결과·터치 회귀', {timeout:30000}, async () => {
  const data=interactionData(4,'short'),dist=resolve(import.meta.dirname,'../../web/dist');
  data.data[9]=[
    {id:901,task_id:'t9',session_id:'s',kind:'user',ts:'2026-11-25',payload:{text:'내 질문'}},
    {id:902,task_id:'t9',session_id:'s',kind:'assistant',ts:'2026-11-25',payload:{text:'일반 답변'}},
    {id:903,task_id:'t9',session_id:'s',kind:'assistant',ts:'2026-11-25',payload:{text:'일반 답변 2'}},
  ];
  let earlierRequests=0,hasHistory=true,probe=false,long=false; const cursors=[];
  const earlier=[
    {id:898,task_id:'t9',session_id:'s',kind:'assistant',ts:'2026-11-24',payload:{text:'[첨부 문서](/benchmark/report.pdf)'}},
    {id:899,task_id:'t9',session_id:'s',kind:'tool',ts:'2026-11-24',payload:{name:'Edit',toolUseId:'edit',input:{file_path:'/benchmark/a.ts'}}},
    {id:900,task_id:'t9',session_id:'s',kind:'tool_result',ts:'2026-11-24',payload:{toolUseId:'edit',isError:false,text:'수정 완료'}},
  ];
  const streams=new Set();
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){streams.add(res);res.on('close',()=>streams.delete(res));res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
    if(url.pathname.startsWith('/api/')){
      let body=data(url)??[];
      if(url.pathname==='/api/updates')body={targets:[]};
      if(url.pathname==='/api/prompt-templates')body={revision:'initial',items:[]};
      if(url.pathname.endsWith('/account-profiles'))body={requestId:'profiles-test'};
      if(url.pathname==='/api/account-profiles/profiles-test')body={requestId:'profiles-test',view:{profiles:[],defaultId:null,selectedId:null}};
      if(url.pathname==='/api/state') body={...body,projects:[...body.projects,...Array.from({length:20},(_,i)=>({...body.projects[0],id:"extra"+i,name:"extra"+i})),{...body.projects[0],id:'second',name:'대상'}],tasks:body.tasks.map(t=>({...t,runner_id:'test-runner',runner_connected:false,source:'app'}))};
      if(/\/tasks\/[^/]+\/events$/.test(url.pathname)){const older=url.searchParams.has('before');if(older)earlierRequests++;body={events:older?earlier:data.data[9],more:hasHistory&&!older};
        if(long&&!older)body={events:Array.from({length:30},(_,i)=>({...data.data[9][0],id:901+i})),more:true};
        if(probe&&older){
          const before=Number(url.searchParams.get('before'));cursors.push(before);
          const id=before-1;
          const match=id===899||id===897;
          body={events:[{...data.data[9][0],kind:match?'user':'assistant',id,payload:{text:'이전 '+id}}],more:id>897};
        }}
      if(url.pathname==='/api/runner-usage')body=url.searchParams.has('engine')?{status:'offline',value:{engine:'claude',plan:null,fetchedAt:'2026-11-25T00:00:00Z',windows:[{label:'5시간',usedPercent:20,resetsAt:'2026-11-25T05:00:00Z',applicability:'all'},{label:'주간',usedPercent:65,resetsAt:null,applicability:'all'},{label:'Opus',usedPercent:99,resetsAt:null,applicability:'opus'},...Array.from({length:20},(_,i)=>({label:`추가 ${i}`,usedPercent:1,resetsAt:null,applicability:'all'}))]}}:[{id:'local',runnerId:'test-runner',label:'test'}];
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try {const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();const bytes=await readFile(file);res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(bytes);}catch{res.writeHead(404).end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  try {
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
    const page=await browser.newPage();page.setDefaultTimeout(5000);
    await page.setViewport({width:1200,height:900});
    await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('[data-post]');await page.keyboard.press('r');
    await page.waitForSelector('.thread-filter');
    await page.waitForSelector('.thread-content > article[data-post="901"]');
    const detail = '.compact-thread .thread-details-toggle';
    const meta = '.compact-thread .meta';
    assert.ok(await page.$('.thread-actions .thread-filter'));
    assert.equal(await page.$eval(meta,e=>e.hidden),true);
    const top = await page.$eval('.thread-feed',e=>e.getBoundingClientRect().top);
    await page.click(detail);
    await page.waitForSelector(meta+' [title^="러너 ID"]',{visible:true});
    assert.equal(await page.$eval('.thread-feed',e=>e.getBoundingClientRect().top),top);
    await page.setViewport({width:1200,height:340});
    assert.ok(await page.$eval(meta,e=>e.scrollWidth<=e.clientWidth));
    await page.setViewport({width:1200,height:900});
    await page.keyboard.press('Escape');
    assert.equal(await page.$eval(meta,e=>e.hidden),true);
    await page.click(detail);
    await page.click('.reply-box textarea');
    assert.equal(await page.$eval(meta,e=>e.hidden),true);
    const buttonPosition = () => page.$eval('.inline-reply', box => {
      const button = box.querySelector('.reply-tools .primary').getBoundingClientRect();
      const rect = box.getBoundingClientRect();
      const icon = box.querySelector('.primary svg')?.getBoundingClientRect();
      return { height:rect.height, bottom:rect.bottom-button.bottom, clip:box.querySelector(".attach").getBoundingClientRect().bottom, right:rect.right-button.right,
        positioned:!icon || Math.abs(icon.top+icon.bottom-button.top-button.bottom)<1 };
    });
    const initial = await buttonPosition();
    assert.equal(await page.$eval('.inline-reply textarea',el=>el.rows),1);
    await page.focus('.inline-reply .compose-height-grip');
    await page.keyboard.press('ArrowUp');
    const oneStep = (await buttonPosition()).height;
    await page.keyboard.press('Home');
    await page.focus('.inline-reply textarea');
    await page.keyboard.type('first');
    await page.focus('.inline-reply .compose-height-grip');
    await page.keyboard.press('Home');
    await page.focus('.inline-reply textarea');
    await page.keyboard.press('Enter');
    await page.keyboard.type('second');
    assert.equal((await buttonPosition()).height,oneStep);
    assert.ok(await page.$eval('.inline-reply textarea',el=>el.rows === 2 && el.scrollHeight <= el.clientHeight+1));
    for (let i=0; i<7; i++) await page.keyboard.press('Backspace');
    assert.equal((await buttonPosition()).height,initial.height,'removing the line break restores one row');
    await page.focus('.inline-reply .compose-height-grip');
    await page.keyboard.press('ArrowUp');
    await page.focus('.inline-reply textarea');
    await page.keyboard.type('!');
    assert.equal((await buttonPosition()).height,oneStep,'manual height survives short input');
    await page.focus('.inline-reply .compose-height-grip');
    for (const [key,rows] of [['ArrowDown',1],['Home',1]]) {
      await page.keyboard.press(key);
      assert.equal(await page.$eval('.inline-reply textarea',el=>el.rows),rows);
    }
    await page.$eval('.reply-box textarea',el=>el.select());
    await page.keyboard.press('Backspace');
    const field = '.inline-reply textarea';
    assert.equal((await buttonPosition()).height,initial.height);
    await page.keyboard.sendCharacter('긴 문장 '.repeat(80));
    await page.waitForSelector('.inline-reply .multiline');
    await page.$eval(field,el=>el.setSelectionRange(2,el.value.length));
    await page.keyboard.press('Backspace');
    assert.equal((await buttonPosition()).height,initial.height,'a shortened wrapped line fits again');
    await page.$eval(field,el=>el.select());
    await page.keyboard.press('Backspace');
    const key = await page.evaluate(()=> /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ + ↩' : 'Ctrl + Enter');
    const hint = '.inline-reply .send-hint';
    assert.equal(await page.$eval(hint,el=>el.textContent),key);
    assert.equal(await page.$('.inline-reply .primary kbd'),null);
    for (const value of ['on','off']) {
      await page.evaluate(newValue=>{
        const key='agent-desk.enter-sends';
        localStorage.setItem(key,newValue);
        window.dispatchEvent(new StorageEvent('storage',{key,newValue}));
      },value);
      await page.waitForFunction((s,v)=>document.querySelector(s)?.textContent===v,{},hint,value==='on'?'Enter':key);
    }
    await page.type('.reply-box textarea','#later {+5m} test');
    await page.waitForSelector('.inline-reply .primary[aria-label="예약"]');
    assert.ok((await buttonPosition()).positioned);
    await page.focus('.reply-box textarea');
    await page.keyboard.press('End');
    for (const c of '#later {+5m} test') await page.keyboard.press('Backspace');
    await page.focus('.inline-reply .compose-height-grip');
    for (let i=0; i<5; i++) await page.keyboard.press('ArrowUp');
    const enlarged = await buttonPosition();
    assert.ok(enlarged.height > initial.height);
    assert.ok(initial.positioned && enlarged.positioned);
    assert.equal(enlarged.bottom,initial.bottom);
    assert.equal(enlarged.clip,initial.clip);
    assert.equal(enlarged.right,initial.right);
    assert.ok(enlarged.bottom >= 0 && enlarged.bottom <= 10);
    await page.keyboard.press('Home');
    await page.click('.reply-box textarea');
    await page.setViewport({width:1200,height:480});
    await page.focus('.inline-reply .compose-height-grip');
    for (let i=0; i<16; i++) await page.keyboard.press('ArrowUp');
    await page.focus('.reply-box textarea');
    await page.keyboard.type('@');
    await page.waitForSelector('.inline-reply .opt.on');
    assert.ok(await page.$eval('.inline-reply .opt.on',opt=>{
      const r=opt.getBoundingClientRect();
      return opt.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
    }));
    await page.keyboard.press('Escape');
    await page.focus('.reply-box textarea');
    await page.keyboard.press('Backspace');
    await page.focus('.inline-reply .compose-height-grip');
    await page.keyboard.press('Home');
    await page.setViewport({width:1200,height:900});
    await page.click('.reply-box textarea');
    const bridge = await readFile(new URL('../../desktop/src-tauri/src/thread_windows.js',import.meta.url),'utf8');
    await page.evaluate(()=>{window.drags=0;window.__TAURI__={core:{invoke:async(_,args)=>{if(args.action==='dragToolbar') window.drags++;}}};});
    await page.addScriptTag({content:bridge.replace('__DESK_CONFIGURATION__',JSON.stringify({hub:page.url(),tasks:[],compactTitle:true}))});
    await page.click('.topbar',{offset:{x:78,y:22}});
    assert.equal(await page.evaluate(()=>window.drags),1);
    await page.click('.topbar .chip.zero');
    assert.equal(await page.evaluate(()=>window.drags),1);

    for(const width of [1500,800,1200]){
      await page.setViewport({width,height:900});
      await page.waitForFunction(w=>innerWidth===w && document.querySelector('.compact-thread')?.clientWidth>0,{},width);
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
      assert.ok(await page.$eval('.compact-thread',e=>e.scrollWidth<=e.clientWidth && e.offsetHeight<=44));
      assert.ok(await page.$eval('.topbar',bar=>bar.querySelector('button').getBoundingClientRect().left>=80 && bar.scrollWidth<=bar.clientWidth));
    }
    await page.setViewport({width:1200,height:500});
    await page.click('.thread-head [aria-label="컬럼 메뉴"]');
    await page.waitForSelector('.menu [aria-label="프로젝트로 이동"]');
    await page.waitForFunction(()=>{
      const menu=document.querySelector('.menu');
      menu.scrollTop=menu.scrollHeight;
      return menu.lastElementChild.getBoundingClientRect().bottom <= innerHeight;
    });
    await page.keyboard.press('Escape');
    await page.setViewport({width:1200,height:900});
    await page.evaluate(()=>document.documentElement.classList.remove('mac-toolbar'));
    assert.equal(await page.$('.thread-head [aria-label="프로젝트로 이동"]'),null);
    await page.click('.thread-head [aria-label="컬럼 메뉴"]');
    await page.waitForSelector('.menu [aria-label="프로젝트로 이동"]');
    await page.click('.menu [aria-label="프로젝트로 이동"]');
    await page.waitForSelector('.thread-move');
    assert.equal(await page.$('.menu [aria-label="프로젝트로 이동"]'),null);
    await page.click('.thread-move > button[type="button"]');
    await page.waitForSelector('.thread-move',{hidden:true});
    assert.equal(await page.$('.thread-filter [role=status]'),null);
    assert.deepEqual(await page.$$eval('.thread-filter option',options=>options.map(o=>o.textContent)),['전체','내 질문','첨부 자료']);
    await page.$eval('.thread-feed',e=>e.focus());
    await page.keyboard.press('?');
    await page.waitForSelector('.shortcut-help');
    assert.equal(await page.$$eval('.shortcut-help kbd',nodes=>nodes.some(n=>n.textContent==='gr')),false);
    const shortcuts=await page.$$eval('.shortcut-help .keys>div',rows=>rows.filter(r=>r.textContent.includes('스레드 내용 필터')).map(r=>[r.querySelector('kbd').textContent,r.querySelector('dd').textContent]));
    assert.deepEqual(shortcuts.map(([key])=>key),["'","Shift+'"]);
    assert.match(shortcuts[0][1],/다음.*전체 → 내 질문 → 첨부 자료/);
    assert.match(shortcuts[1][1],/이전.*역순/);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.shortcut-help',{hidden:true});
    await page.focus('.reply-box textarea');
    await page.keyboard.press("'");
    assert.equal(await page.$eval('.reply-box textarea',e=>e.value),"'");
    assert.equal(await page.$eval('.thread-filter select',e=>e.value),'all');
    await page.keyboard.press('Escape');
    await page.keyboard.press("'");
    await page.waitForFunction(()=>document.querySelector('.thread-filter select')?.value==='user');
    assert.equal(await page.$eval('.thread-filter [role=status]',e=>e.textContent),'1/3');
    assert.deepEqual(await page.$$eval('.thread-content > article',es=>es.map(e=>Number(e.dataset.post))),[901]);
    await page.keyboard.press('j');
    assert.equal(await page.$eval('.thread-content > article.selected',e=>e.dataset.post),'901');
    await page.keyboard.press("'");
    await page.waitForFunction(()=>document.querySelector('.thread-filter select')?.value==='attachments');
    assert.equal(await page.$$eval('.thread-content > article',es=>es.length),0);
    assert.match(await page.$eval('.thread-content .empty',e=>e.textContent),/조건에 맞는 글/);
    assert.equal(earlierRequests,0,'빈 필터는 과거 대화를 자동 요청하지 않는다');
    await page.click('.thread-content .older-posts button');
    await page.waitForSelector('.thread-content > article[data-post="898"]');
    assert.equal(earlierRequests,1);
    assert.deepEqual(await page.$$eval('.thread-content > article',es=>es.map(e=>Number(e.dataset.post))),[898]);
    await page.$eval('.thread-feed',e=>e.focus());
    await page.keyboard.down('Shift');await page.keyboard.press('Quote');await page.keyboard.up('Shift');
    await page.waitForFunction(()=>document.querySelector('.thread-filter select')?.value==='user');
    await page.evaluate(()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:"'",code:'Quote',repeat:true,bubbles:true})));
    assert.equal(await page.$eval('.thread-filter select',e=>e.value),'user');
    await page.click('.thread-filter [data-desk-select]');
    await page.click('[role=option][data-value=all]');
    await page.waitForFunction(()=>document.querySelectorAll('.thread-content > article').length===4);
    await mkdir(resolve(import.meta.dirname,'../../tmp'),{recursive:true});
    await page.screenshot({path:resolve(import.meta.dirname,'../../tmp/thread-filter-desktop.png')});
    await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
    await page.waitForSelector('[data-post]');await page.keyboard.press('r');
    await page.waitForSelector('.thread-content > article[data-post="901"]');
    await page.tap('.thread-filter [data-desk-select]');
    await page.waitForSelector('[role=option][data-value=user]',{visible:true});
    await page.tap('[role=option][data-value=user]');
    await page.waitForFunction(()=>document.querySelectorAll('.thread-content > article').length===1);
    await page.screenshot({path:resolve(import.meta.dirname,'../../tmp/thread-filter-mobile.png')});
    probe=true;
    await page.setViewport({width:1200,height:900});
    await page.reload();
    await page.waitForSelector('[data-post]');await page.keyboard.press('r');
    await page.waitForSelector('.thread-content > article[data-post="901"]');
    await page.click('.thread-filter [data-desk-select]');await page.click('[role=option][data-value=user]');
    await page.waitForFunction(()=>document.querySelectorAll('.thread-content > article').length===1);
    await page.$eval('.thread-feed',el=>el.focus());
    await page.keyboard.press('ArrowUp');
    await page.waitForSelector('.thread-content > article.selected[data-post="899"]');
    assert.deepEqual(cursors,[901,900]);
    await page.hover('.thread-feed');
    await page.mouse.wheel({deltaY:-100});
    await page.waitForSelector('.thread-content > article[data-post="897"]');
    assert.deepEqual(cursors,[901,900,899,898]);
    assert.equal(await page.$$eval('.thread-content > article',els=>els.length),3);
    const openFiltered=async()=>{
      await page.reload();await page.waitForSelector('[data-post]');await page.keyboard.press('r');
      await page.waitForSelector('.thread-content > article[data-post="901"]');
      await page.click('.thread-filter [data-desk-select]');await page.click('[role=option][data-value=user]');
      await page.waitForFunction(()=>document.querySelector('.thread-filter select')?.value==='user');
    };
    long=true;cursors.length=0;
    await openFiltered();
    await page.waitForFunction(()=>document.querySelector('.thread-feed').scrollTop>100 && document.querySelectorAll('.thread-content > article').length===30);
    assert.ok(await page.$eval('.conversation > .own-prompt:has(+ .own-prompt)',row=>{
      const rail=getComputedStyle(row.querySelector('.av-wrap'),'::after');
      const next=getComputedStyle(row.nextElementSibling.querySelector('.av-wrap'),'::before');
      return rail.width==='4px' && rail.clipPath==='none' && rail.backgroundImage==='none' &&
        rail.backgroundColor!=='rgba(0, 0, 0, 0)' && next.display==='none';
    }));
    await page.$eval('.thread-feed',el=>{el.scrollTop=0;});
    await page.waitForSelector('.thread-content > article[data-post="899"]');
    assert.deepEqual(cursors,[901,900]);
    long=false;cursors.length=0;
    await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true});
    await openFiltered();
    const box=await (await page.$('.thread-feed')).boundingBox();
    await page.touchscreen.touchStart(100,box.y+80);
    await page.touchscreen.touchMove(100,box.y+130);
    await page.touchscreen.touchEnd();
    await page.waitForSelector('.thread-content > article[data-post="899"]');
    assert.deepEqual(cursors,[901,900]);
    probe=false;
    // Keep both answers taller than the viewport regardless of fallback font metrics.
    data.data[9]=['첫 질문','답변\n\n'.repeat(80),'두 번째 질문','추가 답변\n\n'.repeat(80)].map((text,i)=>({
      ...data.data[9][0],id:901+i,kind:i%2?'assistant':'user',payload:{text}
    }));
    for(const width of [1200,390]){
      await page.evaluate(()=>localStorage.setItem('agent-desk.reading.scheme','dracula'));
      await page.setViewport({width,height:840,isMobile:width===390,hasTouch:width===390});
      await page.reload();await page.waitForSelector('[data-post]');await page.keyboard.press('r');
      await page.waitForSelector('.thread-content > article[data-post="904"]');
      await page.waitForFunction(()=>document.querySelector(".prompt-jump")?.textContent==="두 번째 질문");
      // A newer prompt visible even at the bottom supersedes the floating question.
      for (const offset of [1, 200]) {
        await page.$eval('.thread-feed',async (feed, offset)=>{
          const next=feed.querySelector('[data-post="903"]');
          feed.scrollTop+=next.getBoundingClientRect().top-feed.getBoundingClientRect().bottom+offset;
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        },offset);
        assert.equal(await page.$('.prompt-jump') !== null,false,'visible question suppresses the previous one');
      }
      for(const [id,label] of [[902,'첫 질문'],[904,'두 번째 질문']]){
        await page.$eval('.thread-feed',(feed,id)=>{
          const row=feed.querySelector('[data-post="'+id+'"]');
          feed.scrollTop+=row.getBoundingClientRect().top-feed.getBoundingClientRect().top+120;
        },id);
        assert.ok(await page.$eval('.thread-feed',(feed,id)=>{
          const row=feed.querySelector('[data-post="'+id+'"]').getBoundingClientRect();
          const top=feed.getBoundingClientRect().top;
          return row.top<top && row.bottom>=top+feed.clientHeight;
        },id),'only the long answer is in the reading viewport');
        await page.waitForFunction(label=>document.querySelector('.prompt-jump')?.textContent===label,{},label);
        assert.ok(await page.$eval('.prompt-jump',el=>Math.abs(el.getBoundingClientRect().top-el.closest('.thread-feed').getBoundingClientRect().top)<12));
        await page.click('.prompt-jump');
        await page.waitForSelector('.thread-content .selected[data-post="'+(id-1)+'"]');
        await page.waitForSelector('.prompt-jump',{hidden:true});
        assert.ok(await page.$eval('.thread-feed',(feed,id)=>Math.abs(feed.querySelector('[data-post="'+id+'"]').getBoundingClientRect().top-feed.getBoundingClientRect().top)<3,id-1));
      }
      assert.deepEqual(await page.$eval('.thread-content [data-post="903"] .av-wrap',el=>['::before','::after'].map(p=>getComputedStyle(el,p).width)),['4px','4px']);
      await page.$eval('.thread-feed',el=>{el.scrollTop=el.scrollHeight;});
      await page.waitForSelector('.prompt-jump');
      await page.mouse.move(1,1);
      assert.ok(await page.$eval('.thread-prompt.reading-palette-dracula',el=>{
        const color=document.createElement('span');
        color.style.color='color-mix(in srgb,var(--read-quoteBg) 32%,var(--col))';el.append(color);
        const match=getComputedStyle(color).color===getComputedStyle(el.firstElementChild).backgroundColor;
        color.remove();
        color.style.color='var(--read-quote)';el.append(color);
        const sharp=getComputedStyle(color).color===getComputedStyle(el.querySelector('.prompt-jump')).color;
        color.remove();
        return match && sharp && getComputedStyle(el.querySelector('button')).backgroundColor==='rgba(0, 0, 0, 0)';
      }));
      assert.ok(await page.$eval('.own-prompt.chain-up.chain-down .av-wrap',el=>{
        const up=getComputedStyle(el,'::before'),down=getComputedStyle(el,'::after');
        return up.height==='36px' && up.top==='-36px' && up.clipPath===down.clipPath && up.clipPath.includes('36px') &&
          up.backgroundImage===down.backgroundImage && up.transform!=='none' && down.transform==='none';
      }));
      await page.evaluate(()=>{
        for (const mode of ['light','dark']) {
          const key='agent-desk.reading.colors.dracula.'+mode;
          localStorage.setItem(key,JSON.stringify({quote:'#ffffff',quoteBg:'#555555',quoteLine:'#abcdef'}));
          window.dispatchEvent(new StorageEvent('storage',{key}));
        }
      });
      await page.waitForFunction(()=>getComputedStyle(document.querySelector('.thread-prompt')).getPropertyValue('--prompt-color-weight').trim()==='100%');
      assert.ok(await page.$eval('.own-prompt.chain-up.chain-down .av-wrap',el=>
        ['::before','::after'].every(side=>getComputedStyle(el,side).backgroundImage.includes('rgb(171, 205, 239)'))));
      assert.ok(await page.$eval('.thread-prompt > div',el=>{
        const ctx=document.createElement('canvas').getContext('2d');
        const rgb=color=>{
          ctx.fillStyle=color;
          ctx.fillRect(0,0,1,1);
          return ctx.getImageData(0,0,1,1).data.join(',');
        };
        return rgb(getComputedStyle(el).backgroundColor)==='85,85,85,255' &&
          rgb(getComputedStyle(el.firstElementChild).color)==='255,255,255,255';
      }));
      await page.evaluate(()=>{
        for (const mode of ['light','dark']) {
          const key='agent-desk.reading.colors.dracula.'+mode;
          localStorage.removeItem(key);
          window.dispatchEvent(new StorageEvent('storage',{key}));
        }
      });
      await page.focus('.prompt-jump');
      assert.ok(await page.$eval('.thread-prompt',el=>{
        const color=document.createElement('span');
        color.style.color='var(--read-quoteBg)';el.append(color);
        const match=getComputedStyle(color).color===getComputedStyle(el.firstElementChild).backgroundColor;
        color.remove();
        return match;
      }));
      await page.click('[aria-label="이 질문 숨기기"]');
      await page.waitForSelector('.prompt-jump',{hidden:true});
    }
    hasHistory=false;
    await page.setViewport({width:1200,height:840});
    await page.reload();
    await page.waitForSelector('[data-post]');
    await page.$eval('.settings-button',button=>button.click());
    const toggle = await page.waitForSelector('[aria-label="스레드 자동 스크롤"]');
    assert.equal(await toggle.evaluate(el=>el.checked),true);
    await toggle.click();
    await page.keyboard.press('Escape');
    await page.reload();
    await page.waitForSelector('[data-post]');
    await page.keyboard.press('r');
    await page.waitForSelector('.thread-content > article[data-post="904"]');
    await page.waitForFunction(()=>{const f=document.querySelector('.thread-feed');return f.scrollTop>0 && f.scrollHeight-f.scrollTop-f.clientHeight<2;});
    const metric=()=>page.$eval('.thread-feed',async feed=>{
      await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      return feed.scrollTop;
    });
    const send=async(id,kind)=>{
      const event={...data.data[9][0],id,kind,ts:new Date().toISOString(),payload:{text:'새 대화 '.repeat(500)}};
      for(const stream of streams)stream.write('data: '+JSON.stringify({source:'',message:{type:'event',event}})+'\n\n');
      await page.waitForSelector('.thread-content > article[data-post="'+id+'"]');
    };
    const before=await metric();
    await send(905,'assistant');
    assert.equal(await metric(),before);
    await page.evaluate(()=>dispatchEvent(new StorageEvent('storage',{key:'agent-desk.thread-auto-scroll',newValue:'on'})));
    assert.equal(await metric(),before,'reactivating must respect the current reading position');
    await page.focus('.thread-feed');
    await page.keyboard.type('gg');
    await page.waitForSelector('.thread-content .selected[data-post="901"]');
    await page.keyboard.press('G');
    await page.waitForSelector('.thread-content .selected[data-post="905"]');
    await page.$eval('.thread-feed',feed=>{feed.scrollTop=feed.scrollHeight;});
    const previousBottom=await metric();
    await send(906,'user');
    await page.waitForFunction(()=>{const f=document.querySelector('.thread-feed');return f.scrollHeight-f.scrollTop-f.clientHeight<2;});
    assert.ok(await metric()>previousBottom);
    await page.keyboard.type('gr');
    await page.waitForSelector('.reply-box textarea:focus');
    await page.close();
  } finally {await browser?.close();server.closeAllConnections();await new Promise(ok=>server.close(ok));}
});
