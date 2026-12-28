import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,extname,sep,join} from 'node:path';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';
import {SharedRuntime} from '../../hub/src/runner/shared-runtime.ts';
import {workspaceApi} from '../../hub/src/workspace-api.ts';
import {parseCompose} from '../../shared/compose.ts';
import {chooseSelect} from './select-control.mjs';

test('composer completes project folders and body paths using the runner filesystem', {timeout:45000},async t=>{
 const root=mkdtempSync(join(tmpdir(),'ad-path-ui-'));
 mkdirSync(join(root,'source'));writeFileSync(join(root,'source','hello world.ts'),'x');writeFileSync(join(root,'source','hello.ts'),'x');
 mkdirSync(join(root,"it's dir"));writeFileSync(join(root,"it's dir",'nested.ts'),'x');
 mkdirSync(join(root,'second'));writeFileSync(join(root,'second','second-only.ts'),'x');
 mkdirSync(join(root,'worktree'));writeFileSync(join(root,'worktree','only-here.ts'),'x');
 for(const name of ['hello.ts','hello`tick.ts','hello #new notes','hello #custom-skill notes','hello #new `unsafe` notes'])writeFileSync(join(root,'worktree',name),'x');
 for(const name of ['directory','dir space',"dir's",'dir"quote'])mkdirSync(join(root,'worktree',name));
 mkdirSync(join(root,'worktree','tick`dir'));writeFileSync(join(root,'worktree','tick`dir','hello.ts'),'x');
 mkdirSync(join(root,'worktree','tagged #new folder'));writeFileSync(join(root,'worktree','tagged #new folder','nested.ts'),'x');
 const runtime=new SharedRuntime(join(root,'runtime'),'test@paths',{autoStart:false});runtime.exchange();
 const timer=setInterval(()=>runtime.exchange(),10);
 const data=interactionData(2,'short'),dist=resolve(import.meta.dirname,'../../web/dist'),requests=[];
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
  if(url.pathname.startsWith('/api/path-completions')){
   try{
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=raw?JSON.parse(raw):{};if(req.method==='POST')requests.push(body);
    const result=workspaceApi(runtime.hub,req.method,new URL(url.pathname.slice(4),'http://fixture'),body);
    res.writeHead(result.status,{'content-type':'application/json'}).end(JSON.stringify(result.body));
   }catch(e){res.writeHead(400,{'content-type':'application/json'}).end(JSON.stringify({error:e.message}));}return;
  }
  if(url.pathname.startsWith('/api/')){
   const modelProbe=req.headers['x-probe']==='workspace-models';
   const shared=modelProbe && url.pathname.startsWith('/api/workspaces/shared/');
   if(shared)url.pathname=url.pathname.replace('/workspaces/shared','');
   let body=data(url)??[];
   if(url.pathname==='/api/state')body={...body,projects:body.projects.map(p=>({...p,root_path:root})),tasks:body.tasks.map(t=>({...t,cwd:join(root,'worktree'),runner_id:runtime.runnerId}))};
   if(modelProbe){
    if(url.pathname==='/api/workspaces')body=[{id:'shared',name:'모델 시험',view_index:1}];
    if(url.pathname==='/api/state')body={...body,projects:shared?body.projects:[],tasks:shared?[{
     ...body.tasks[0],engine:'codex',source:'app',status:'running',runner_id:'remote-task',queued:[],
    }]:[]};
    if(url.pathname==='/api/feed')body=shared?body.filter(event=>event.task_id==='t0'):[];
    if(url.pathname==='/api/feed/count')body={posts:shared?data.data[0].length:0,tasks:shared?1:0};
    if(shared && url.pathname==='/api/tasks/t0/events')body={events:data.data[0],more:false};
    if(shared && req.method==='POST' && url.pathname==='/api/tasks/t0/messages')body={ok:true,task_id:'t0'};
    if(url.pathname==='/api/models'){
     const at='2026-01-01T00:00:00Z';
     const runner=(runnerId,label,id)=>({runnerId,label,connected:true,engines:['codex'],
      catalogs:{codex:{engine:'codex',checkedAt:at,updatedAt:at,models:[{id,label:id,efforts:null}]}}});
     body=shared?[{...runner('remote-test','worker','gpt-6.1-sol'),defaultForPaths:true},
      runner('remote-task','task-worker','gpt-6.4-sol')]:[runner('local-test','local','gpt-6.2-sol')];
    }
    if(shared && req.method==='POST' && url.pathname==='/api/compose/new')body={shared_pending:true};
   }
   if(req.headers['x-probe']==='channel'){
    const channel={id:'news',name:'테스트 채널',source:'push',enabled:true,read_through_id:0,latest_entry_id:1,unread_count:1};
    if(url.pathname==='/api/state'){body.channels=[channel];body.projects.push({...body.projects[0],id:'second',name:'두번째',root_path:join(root,'second')});}
    if(url.pathname==='/api/channels')body=[channel];
    if(url.pathname==='/api/channels/news/entries')body={entries:[],more:false,total:0};
   }
   res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
  }
  try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
 try{
  browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:process.platform==='linux'?['--no-sandbox']:[]});
  const page=await browser.newPage();page.setDefaultTimeout(8000);
  await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
  await page.waitForSelector('[aria-label="새 작업"]');await page.click('[aria-label="새 작업"]');await page.waitForSelector('.compose textarea');
  const fill=async text=>{await page.$eval('.compose textarea',(el,text)=>{const set=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;set.call(el,text);el.setSelectionRange(text.length,text.length);el.dispatchEvent(new Event('input',{bubbles:true}));},text);await page.focus('.compose textarea');};
  const options=async label=>page.waitForFunction(label=>[...document.querySelectorAll('.compose [role=option]')].some(e=>e.textContent.includes(label)),{},label);
  await t.test('project completion leaves the caret ready for a task number',async()=>{
   await fill('@측');await options('@측정');await page.keyboard.press('Tab');
   const draft=()=>page.$eval('.compose textarea',e=>e.value);
   assert.equal(await draft(),'@측정');
   assert.equal(await page.$('.compose [role=option]'),null);
   await page.keyboard.type('#1');await options('@측정#1');await page.keyboard.press('Enter');
   assert.equal(await draft(),'@측정#1 ');
   await fill('');
  });
  await t.test('i opens fresh work for a project and preserves an explicit task destination',async()=>{
   const context=await browser.createBrowserContext();
   try{
    const editor=await context.newPage();editor.setDefaultTimeout(8000);
    await editor.setRequestInterception(true);
    editor.on('request',request=>{
     if(new URL(request.url()).pathname==='/api/compose/new' && request.method()==='POST')
      void request.respond({status:404,contentType:'application/json',body:JSON.stringify({error:'no route for POST /compose/new'})});
     else void request.continue();
    });
    await editor.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
    await editor.waitForSelector('[data-post]');await editor.keyboard.press('i');await editor.waitForSelector('.compose textarea');
    for(const [text,expected] of [['@측정 새 요청','@측정 · 새 작업'],['@측정#1 이어서','@측정#1 › “측정 작업 0” 이어가기']]){
     await editor.$eval('.compose textarea',(el,text)=>{
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,text);
      el.dispatchEvent(new Event('input',{bubbles:true}));
     },text);
     await editor.waitForFunction(expected=>[...document.querySelectorAll('.compose .preview dt')].find(el=>el.textContent==='대상')?.nextElementSibling?.textContent===expected,{},expected);
     const [posted]=await Promise.all([editor.waitForRequest(req=>new URL(req.url()).pathname==='/api/compose/new'),editor.click('.compose .cmp-actions .primary')]);
     assert.equal(JSON.parse(posted.postData()).text,text);assert.ok(new URL(posted.url()).pathname.endsWith('/compose/new'));
     await editor.waitForFunction(()=>document.querySelector('.compose')?.textContent.includes('허브와 대상 러너를 업데이트'));
     assert.equal(await editor.$eval('.compose textarea',el=>el.value),text);
    }
   }finally{await context.close();}
  });
  await t.test('the selected shared workspace supplies model tags for a new project with an unqualified path',async()=>{
   const context=await browser.createBrowserContext();
   try{
    const editor=await context.newPage();
    editor.setDefaultTimeout(8000);
    await editor.setExtraHTTPHeaders({'x-probe':'workspace-models'});
    await editor.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
    await editor.waitForSelector('[aria-label="새 작업"]');await editor.click('[aria-label="새 작업"]');
    const target='[aria-label="새 지시의 실행 대상"]', field='.compose textarea';
    await chooseSelect(editor,target,'shared');
    await editor.type(field,'@new:/project #gpt-6.');
    const option='.compose [role=option]';
    await editor.waitForFunction(selector=>document.querySelector(selector)?.textContent.includes('#gpt-6.1-sol'),{},option);
    assert.equal(await editor.$$eval(option,items=>items.length),1);
    await editor.keyboard.press('Enter');
    await editor.keyboard.type('hello');
    const draft='@new:/project #gpt-6.1-sol hello';
    assert.equal(await editor.$eval(field,el=>el.value),draft);
    const preview=(label,value)=>editor.waitForFunction((label,value)=>{
     const row=[...document.querySelectorAll('.compose .preview dt')].find(el=>el.textContent===label);
     return row?.nextElementSibling?.textContent.startsWith(value);
    },{},label,value);
    await preview('모델','gpt-6.1-sol (태그)');await preview('할 일','hello');
    await chooseSelect(editor,target,'');
    await preview('할 일','#gpt-6.1-sol hello');await preview('엔진','Claude');
    await chooseSelect(editor,target,'shared');await preview('모델','gpt-6.1-sol (태그)');
    const [posted]=await Promise.all([
     editor.waitForRequest(req=>req.method()==='POST' && new URL(req.url()).pathname.endsWith('/compose/new')),
     editor.click('.compose .cmp-actions .primary'),
    ]);
    assert.equal(new URL(posted.url()).pathname,'/api/workspaces/shared/compose/new');
    assert.equal(JSON.parse(posted.postData()).text,draft);
    assert.ok(new URL(posted.url()).pathname.endsWith('/compose/new'));
   }finally{await context.close();}
  });
  await t.test('a shared task reply completes and applies only models from its own runner',async()=>{
   const context=await browser.createBrowserContext();
   try{
    const editor=await context.newPage();
    editor.setDefaultTimeout(8000);
    await editor.setExtraHTTPHeaders({'x-probe':'workspace-models'});
    await editor.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
    await editor.waitForSelector('[data-post]');await editor.keyboard.press('r');
    const box='.reply-box[data-answer-task="w:shared:t0"]';
    const field=box+' textarea', button=box+' .reply-tools .primary';
    await editor.waitForSelector(field);
    await editor.type(field,'#gpt-6.');
    const option=box+' [role=option]';
    await editor.waitForSelector(option);
    const labels=await editor.$$eval(option,nodes=>nodes.map(node=>node.textContent));
    assert.equal(labels.length,1);assert.match(labels[0],/^#gpt-6\.4-sol/);
    await editor.keyboard.press('Enter');
    assert.equal(await editor.$eval(field,node=>node.value),'#gpt-6.4-sol ');
    // A model change alone is immediate on a running task. Ordinary text is queued.
    await editor.waitForSelector(button+'[aria-label="전송"] svg',{visible:true});
    await editor.keyboard.type('hello');
    await editor.waitForSelector(button+'[aria-label="대기"] svg.lucide-arrow-up-to-line',{visible:true});
    const [posted]=await Promise.all([
     editor.waitForRequest(req=>req.method()==='POST' && new URL(req.url()).pathname.endsWith('/messages')),
     editor.click(button),
    ]);
    assert.equal(new URL(posted.url()).pathname,'/api/workspaces/shared/tasks/t0/messages');
    assert.equal(JSON.parse(posted.postData()).text,'#gpt-6.4-sol hello');
   }finally{await context.close();}
  });
  await t.test('Tab completion keeps the caret visible in a long draft',async()=>{
   for(const suffix of ['#lat','@측','./source/hel']){
    const prefix='@측정 #new '+('긴 입력 줄입니다.\n'.repeat(60));
    const tail='\n'+('이후 내용입니다.\n'.repeat(60));
    await fill(prefix+suffix+tail);
    await page.$eval('.compose textarea',(el,pos)=>{el.setSelectionRange(pos+1,pos+1);el.dispatchEvent(new Event('select',{bubbles:true}));el.style.height='100px';el.style.maxHeight='100px';el.scrollTop=60*parseFloat(getComputedStyle(el).lineHeight)-40;},prefix.length+suffix.length);
    await page.keyboard.press('ArrowLeft');
    await page.waitForSelector('.compose [role=option]');
    for(const key of ['Tab','Shift+Tab','Tab']){
     if(key==='Shift+Tab')await page.keyboard.down('Shift');
     await page.keyboard.press('Tab');
     if(key==='Shift+Tab')await page.keyboard.up('Shift');
     await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
     const result=await page.$eval('.compose textarea',el=>{const style=getComputedStyle(el),row=el.value.slice(0,el.selectionStart).split('\n').length-1;return {scroll:el.scrollTop,height:el.clientHeight,caretTop:row*parseFloat(style.lineHeight)+parseFloat(style.paddingTop)};});
     assert.ok(result.caretTop>=result.scroll&&result.caretTop<result.scroll+result.height,JSON.stringify(result));
    }
   }
  });
  await page.$eval('.compose textarea',el=>{el.style.height='';el.style.maxHeight='';});
  await t.test('scrolling the drawer keeps suggestions with the editor',async()=>{
   const original=page.viewport();
   try {
    await page.setViewport({width:1280,height:300});
    await fill('#lat');await options('#later');
    const probe=()=>page.evaluate(()=>{
     const field=document.querySelector('.drawer-editor').getBoundingClientRect();
     const strip=document.querySelector('.compose [role=listbox]').getBoundingClientRect();
     const body=document.querySelector('.cmp-body');
     return {delta:strip.top-field.top,scroll:body.scrollTop};
    });
    const before=await probe();
    await page.$eval('.cmp-body',el=>{el.scrollTop+=8;});
    await page.waitForFunction(before=>{
     const drawer=document.querySelector('.compose');
     const delta=drawer.querySelector('[role=listbox]').getBoundingClientRect().top-drawer.querySelector('.drawer-editor').getBoundingClientRect().top;
     return drawer.querySelector('.cmp-body').scrollTop>before.scroll && Math.abs(delta-before.delta)<=1;
    },{},before);
    const after=await probe();
    assert.ok(Math.abs(after.delta-before.delta)<=1,JSON.stringify({before,after}));
   } finally {await page.$eval('.cmp-body',el=>{el.scrollTop=0;});await page.setViewport(original);}
  });
  await t.test('a selected suggestion stays visible when the drawer switches to phone layout',async()=>{
   const original=page.viewport();
   try {
    await page.setViewport({width:1200,height:500});
    await fill('#');await options('#later');
    for(let i=0;i<12;i++)await page.keyboard.press('ArrowRight');
    const selector='.compose [role=option][aria-selected=true]';
    const selected=await page.$eval(selector,el=>el.textContent);
    await page.setViewport({width:320,height:500});
    await page.waitForFunction(selector=>{
     const option=document.querySelector(selector),box=option.getBoundingClientRect();
     return option.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));
    },{},selector);
    assert.equal(await page.$eval(selector,el=>el.textContent),selected);
   } finally {await page.setViewport(original);}
  });
  await t.test('drawer tag and path strips stay accessible above the input on desktop and phone',async()=>{
   const original=page.viewport();
   try {
    for(const width of [1280,800,390]){
     await page.setViewport({width,height:800});
     // The styles change with the width at once, the phone's shorter top bar a moment later.
     await page.waitForFunction(()=>!!document.querySelector('.deck.phone')===matchMedia('(max-width: 760px)').matches);
     for(const [draft,label] of [['#lat','#later'],['@측정 수정 ./only','only-here.ts']]){
      await fill('');
      const top=await page.$eval('.compose textarea',el=>el.getBoundingClientRect().top);
      await fill(draft);await options(label);
      const layout=await page.evaluate(()=>{
       const drawer=document.querySelector('.compose'),menu=drawer.querySelector('[role=listbox]'),option=menu.querySelector('[role=option]');
       const box=menu.getBoundingClientRect(),row=option.getBoundingClientRect(),input=drawer.querySelector('textarea').getBoundingClientRect();
       return {right:box.right,left:box.left,bottom:box.bottom,input:input.top,inputLeft:input.left,inputRight:input.right,
        clickable:option.contains(document.elementFromPoint(row.left+4,row.top+4))};
      });
      assert.equal(layout.input,top);
      assert.ok(layout.clickable,JSON.stringify(layout));
      assert.ok(layout.right<=width);
      assert.ok(layout.bottom<=layout.input && layout.input-layout.bottom<=6,JSON.stringify(layout));
      assert.ok(layout.left>=layout.inputLeft && layout.right<=layout.inputRight);
      if(width===390)assert.ok(await page.$eval('.compose',drawer=>drawer.querySelector('[role=listbox]').getBoundingClientRect().bottom<=drawer.querySelector('.preview').getBoundingClientRect().top));
      await page.click('.compose [role=option]');
      assert.ok((await page.$eval('.compose textarea',el=>el.value)).includes(label));
     }
    }
   } finally {await page.setViewport(original);}
  });
  await fill(`@새프로젝트:${root}/sou`);await options('source/');
  assert.equal(await page.$eval('.compose [role=listbox]',el=>el.getAttribute('aria-orientation')),'horizontal');
  await page.keyboard.press('Enter');
  assert.equal(await page.$eval('.compose textarea',e=>e.value),`@새프로젝트:${root}/source/`);
  assert.equal(requests.at(-1).directoriesOnly,true);
  await fill('@측정 #new 수정 ./source/hello');await options('hello world.ts');
  await page.$$eval('.compose [role=option]',els=>els.find(e=>e.textContent.includes('hello world.ts')).click());
  assert.equal(await page.$eval('.compose textarea',e=>e.value),'@측정 #new 수정 `./source/hello world.ts` ');
  await fill('@측정 #new 수정 source/hel');await options('hello.ts');
  await page.keyboard.press('Escape');assert.equal(await page.$('.compose [role=listbox]'),null);
  await fill('@측정 수정 ./only');await options('only-here.ts');
  assert.ok(requests.some(r=>r.directory===join(root,'worktree')+'/./'));
  await fill(`@새프로젝트:test@paths:${root}/sou`);await options('source/');
  assert.ok(requests.some(r=>r.directory.startsWith('test@paths:')));
  await t.test('control tags inside a quoted path never become completion candidates', async()=>{
   const draft='@측정 수정 "./hello #n';
   await fill(draft);
   await page.waitForFunction(()=>document.querySelector('.completion-notice')?.textContent.includes('조회 중'));
   assert.equal(await page.$('.compose [role=listbox]'),null);
   await options('hello #new notes');
   await page.keyboard.press('Enter');
   assert.equal(parseCompose(await page.$eval('.compose textarea',el=>el.value)).delivery,undefined);
   await fill('@측정 수정 "./missing #n');
   await page.waitForFunction(()=>document.querySelector('.completion-notice')?.textContent.includes('일치하는 경로가 없습니다'));
   assert.equal(await page.$('.compose [role=listbox]'),null);
  });
  await t.test('quoted folder completion uses closed code and preserves its suffix and caret',async()=>{
   const text='@측정 #new 수정 "./sou" 이후 설명';
   await fill(text);
   for(let i=0;i<7;i++)await page.keyboard.press('ArrowLeft');
   await options('source/');await page.keyboard.press('Enter');
   await page.waitForFunction(()=>document.querySelector('.compose textarea').selectionStart==='@측정 #new 수정 `./source/'.length);
   assert.deepEqual(await page.$eval('.compose textarea',el=>({text:el.value,caret:el.selectionStart})),{text:'@측정 #new 수정 `./source/` 이후 설명',caret:'@측정 #new 수정 `./source/'.length});
   await page.keyboard.type('hel');await options('hello.ts');
  });
  await t.test('open quoted folder completion closes code while keeping the caret inside',async()=>{
   await fill('@측정 #new 수정 "./sou');await options('source/');await page.keyboard.press('Enter');
   await page.waitForFunction(()=>document.querySelector('.compose textarea').selectionStart==='@측정 #new 수정 `./source/'.length);
   assert.equal(await page.$eval('.compose textarea',el=>el.value),'@측정 #new 수정 `./source/`');
   await page.keyboard.type('hel');await options('hello.ts');
   await page.$$eval('.compose [role=option]',els=>els.find(el=>el.textContent.startsWith('hello.ts')).click());
   assert.equal(await page.$eval('.compose textarea',el=>el.value),'@측정 #new 수정 `./source/hello.ts` ');
  });
  await t.test('folder names containing an apostrophe and space keep their full path for nested file completion',async()=>{
   await fill('@측정 #new 수정 ./it');await options("it's dir/");await page.keyboard.press('Enter');
   assert.equal(await page.$eval('.compose textarea',el=>el.value),'@측정 #new 수정 `./it\'s dir/`');
   await page.waitForFunction(()=>document.querySelector('.compose textarea').selectionStart===document.querySelector('.compose textarea').value.length-1);
   await page.keyboard.type('nes');await options('nested.ts');
   assert.equal(requests.at(-1).directory,root+"/./it's dir/");
   await page.keyboard.press('Enter');
   assert.equal(await page.$eval('.compose textarea',el=>el.value),'@측정 #new 수정 `./it\'s dir/nested.ts` ');
  });
  await t.test('typing after folder completion survives a delayed animation frame',async()=>{
   await fill('@측정 #new 수정 ./it');await options("it's dir/");
   // Delay every newly requested frame, without depending on completion internals.
   await page.evaluate(()=>{
    const request=window.requestAnimationFrame,cancel=window.cancelAnimationFrame;
    const pending=new Map();let nextId=-1;
    window.requestAnimationFrame=callback=>{const id=nextId--;pending.set(id,callback);return id;};
    window.cancelAnimationFrame=id=>{if(!pending.delete(id))cancel.call(window,id);};
    window.releaseCompletionFrames=()=>{
     window.requestAnimationFrame=request;window.cancelAnimationFrame=cancel;
     const timestamp=performance.now();
     for(const callback of pending.values())callback(timestamp);
     pending.clear();delete window.releaseCompletionFrames;
    };
   });
   try{
    await page.keyboard.press('Enter');
    await page.keyboard.type('n');
    await page.evaluate(()=>window.releaseCompletionFrames());
    await page.keyboard.type('es');
    assert.equal(await page.$eval('.compose textarea',el=>el.value),'@측정 #new 수정 `./it\'s dir/nes`');
    await options('nested.ts');
    assert.equal(requests.at(-1).directory,root+"/./it's dir/");
    await page.keyboard.press('Enter');
    assert.equal(await page.$eval('.compose textarea',el=>el.value),'@측정 #new 수정 `./it\'s dir/nested.ts` ');
   }finally{await page.evaluate(()=>window.releaseCompletionFrames?.());}
  });
  for(const [name,prefix] of [
   ['hello #new notes','./hel'],
   ['hello #custom-skill notes','./hel'],
   ['hello #new notes','"./hel'],
   ['hello #new notes',"'./hel"],
  ])await t.test(`selected path ${name} from ${prefix} stays literal through compose parsing`,async()=>{
   await fill('@측정 수정 '+prefix);await options(name);
   await page.$$eval('.compose [role=option]',(els,name)=>els.find(el=>el.textContent.startsWith(name)).click(),name);
   const text=await page.$eval('.compose textarea',el=>el.value),parsed=parseCompose(text,['custom-skill']);
   assert.equal(parsed.delivery,undefined,JSON.stringify({text,parsed}));
   assert.deepEqual(parsed.skills,[]);
   assert.equal(parsed.body,'수정 `./'+name+'`');
  });
  await t.test('tagged paths containing backticks are excluded when they cannot be safely represented',async()=>{
   await fill('@측정 수정 ./hel');await options('hello #new notes');
   assert.equal(await page.$$eval('.compose [role=option]',els=>els.some(el=>el.textContent.includes('unsafe'))),false);
  });
  await t.test('backticks anywhere in the full body path exclude completion candidates',async()=>{
   await fill('@측정 수정 ./hel');await options('hello.ts');
   assert.equal(await page.$$eval('.compose [role=option]',els=>els.some(el=>el.textContent.includes('hello`tick.ts'))),false);
   await fill('@측정 수정 "./tick`dir/hel');
   await page.waitForFunction(()=>document.querySelector('.compose [role=status]')?.textContent.includes('일치하는 경로가 없습니다'));
   assert.equal(await page.$$eval('.compose [role=option]',els=>els.length),0);
  });
  await t.test('completion inside existing code never exposes a suffix control tag',async()=>{
   const prefix='@측정 수정 `참고 ./hel',suffix=' #new 이후 설명`';
   await fill(prefix+suffix);
   for(let i=0;i<suffix.length;i++)await page.keyboard.press('ArrowLeft');
   await options('hello.ts');
   assert.equal(await page.$$eval('.compose [role=option]',els=>els.some(el=>el.textContent.includes('hello`tick.ts'))),false);
   await page.$$eval('.compose [role=option]',els=>els.find(el=>el.textContent.startsWith('hello.ts')).click());
   const text=await page.$eval('.compose textarea',el=>el.value);
   assert.equal(text,'@측정 수정 `참고 ./hello.ts '+suffix);
   assert.equal(parseCompose(text).delivery,undefined);
   assert.ok(parseCompose(text).body.includes('#new 이후 설명'));
  });
  for(const [prefix,suffix] of [
   ['@측정 수정 `참고 ./di',' 뒤`'],
   ['@측정 수정\n```\n./di','\n```'],
   ['@측정 수정\n\n    ./di','\n'],
  ])await t.test('existing code excludes folders that cannot retain their full token: '+JSON.stringify(prefix),async()=>{
   await fill(prefix+suffix);
   for(let i=0;i<suffix.length;i++)await page.keyboard.press('ArrowLeft');
   await options('directory/');
   const labels=await page.$$eval('.compose [role=option] .k',els=>els.map(el=>el.textContent));
   assert.deepEqual(labels,['directory/']);
  });
  await t.test('unclosed preceding backticks exclude all unsafe body path completions',async()=>{
   await fill('@측정 수정 `참고 ./hel');
   await page.waitForFunction(()=>document.querySelector('.compose [role=status]')?.textContent.includes('일치하는 경로가 없습니다'));
   assert.equal(await page.$$eval('.compose [role=option]',els=>els.length),0);
   assert.equal(await page.$eval('.compose textarea',el=>el.value),'@측정 수정 `참고 ./hel');
  });
  for(const prefix of ['@측정 수정 `참고` ', '@측정 수정\n```text\n참고\n```\n'])await t.test('closed code context preserves tagged path completion: '+JSON.stringify(prefix),async()=>{
   await fill(prefix+'./hel');await options('hello #new notes');
   await page.$$eval('.compose [role=option]',els=>els.find(el=>el.textContent.startsWith('hello #new notes')).click());
   const text=await page.$eval('.compose textarea',el=>el.value);
   assert.equal(text,prefix+'`./hello #new notes` ');
   assert.equal(parseCompose(text).delivery,undefined);
  });
  for(const quote of ['"', "'", '`'])await t.test('fully quoted path preserves its suffix when replaced with literal code: '+quote,async()=>{
   const prefix='@측정 수정 '+quote+'./hel';
   await fill(prefix+quote+' 이후 설명');
   for(let i=0;i<7;i++)await page.keyboard.press('ArrowLeft');
   await options('hello #new notes');
   await page.$$eval('.compose [role=option]',els=>els.find(el=>el.textContent.startsWith('hello #new notes')).click());
   const text=await page.$eval('.compose textarea',el=>el.value);
   assert.equal(text,'@측정 수정 `./hello #new notes`  이후 설명');
   assert.equal(parseCompose(text).delivery,undefined);
  });
  await t.test('tagged folder keeps a closed code span and task cwd for nested completion',async()=>{
   await fill('@측정 수정 ./tag');await options('tagged #new folder/');await page.keyboard.press('Enter');
   const text=await page.$eval('.compose textarea',el=>el.value),parsed=parseCompose(text);
   assert.equal(parsed.delivery,undefined,JSON.stringify({text,parsed}));
   assert.equal(text,'@측정 수정 `./tagged #new folder/`');
   await page.waitForFunction(()=>document.querySelector('.compose textarea').selectionStart===document.querySelector('.compose textarea').value.length-1);
   await page.keyboard.type('nes');await options('nested.ts');
   assert.equal(requests.at(-1).directory,join(root,'worktree')+'/./tagged #new folder/');
   await page.keyboard.press('Enter');
   const final=await page.$eval('.compose textarea',el=>el.value);
   assert.equal(parseCompose(final).delivery,undefined);
   assert.equal(parseCompose(final).body,'수정 `./tagged #new folder/nested.ts`');
  });
  await t.test('wrapped thread reply completion retains the completed text and visible end caret',async()=>{
   await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
   await page.waitForSelector('[data-post]');await page.keyboard.press('r');await page.waitForSelector('.reply-box textarea');
   for(let n=0;n<16;n++){
    const prefix='테스트 문서입니다. '.repeat(300)+'가'.repeat(n*2)+' ';
    await page.$eval('.reply-box textarea',(el,text)=>{el.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,text);el.setSelectionRange(text.length,text.length);el.dispatchEvent(new Event('input',{bubbles:true}));},prefix+'#lat');
    await page.waitForFunction(()=>[...document.querySelectorAll('.reply-box [role=option]')].some(el=>el.textContent.includes('#later')));
    await page.$eval('.reply-box textarea',el=>{el.scrollTop=el.scrollHeight;});
    await page.keyboard.press('Tab');
    await page.waitForFunction(prefix=>document.querySelector('.reply-box textarea').value===prefix+'#later',{},prefix);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const state=await page.$eval('.reply-box textarea',el=>({text:el.value,caret:el.selectionStart,scroll:el.scrollTop,height:el.clientHeight,total:el.scrollHeight,line:parseFloat(getComputedStyle(el).lineHeight)}));
    assert.equal(state.caret,state.text.length);
    assert.ok(state.total>state.height,'fixture must scroll');
    assert.ok(state.scroll>0&&state.total-state.scroll-state.height<state.line*0.8,JSON.stringify({n,...state,text:undefined}));
   }
  });
  await t.test('reply new uses project root and default runner while reply and fork retain task cwd',async()=>{
   await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
   await page.waitForSelector('[data-post]');await page.keyboard.press('r');await page.waitForSelector('.reply-box textarea');
   const reply=async text=>{await page.$eval('.reply-box textarea',(el,text)=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,text);el.setSelectionRange(text.length,text.length);el.dispatchEvent(new Event('input',{bubbles:true}));},text);await page.focus('.reply-box textarea');};
   for(const prefix of ['', '#fork ']){
    await reply(prefix+'수정 ./only');await page.waitForFunction(()=>[...document.querySelectorAll('.reply-box [role=option]')].some(e=>e.textContent.includes('only-here.ts')));
    assert.equal(requests.at(-1).directory,join(root,'worktree')+'/./');assert.equal(requests.at(-1).runnerId,runtime.runnerId);
   }
   const prior=requests.length;await reply('#new 수정 ./source/hel');
   await page.waitForFunction(()=>[...document.querySelectorAll('.reply-box [role=option]')].some(e=>e.textContent.includes('hello.ts')));
   assert.ok(requests.length>prior);assert.equal(requests.at(-1).directory,root+'/./source/');assert.equal(requests.at(-1).runnerId,undefined);
  });
  await t.test('first channel conversation completes relative paths in the selected project and updates on project change',async()=>{
   await page.setExtraHTTPHeaders({'x-probe':'channel'});
   await page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.columns.v2',JSON.stringify([{id:'news-col',title:'테스트 채널',filter:{},channelId:'news'}])));
   await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
   await page.waitForSelector('section[data-col="news-col"] button[role="tab"]');await page.click('section[data-col="news-col"] header');await page.keyboard.press('r');
   await page.waitForSelector('.channel-chat-compose textarea');
   await page.select('.channel-project select','p');
   await page.type('.channel-chat-compose textarea','수정 ./');
   await page.waitForFunction(()=>[...document.querySelectorAll('.channel-chat-compose [role=option]')].some(e=>e.textContent.includes('source/')));
   assert.equal(requests.at(-1).directory,root+'/./');
   await page.select('.channel-project select','second');
   await page.waitForFunction(()=>[...document.querySelectorAll('.channel-chat-compose [role=option]')].some(e=>e.textContent.includes('second-only.ts')));
   assert.equal(requests.at(-1).directory,join(root,'second')+'/./');
   assert.equal(await page.$$eval('.channel-chat-compose [role=option]',els=>els.some(e=>e.textContent.includes('source/'))),false);
  });
  await t.test('Vim quoted folder completion keeps the caret inside the closing quote',async()=>{
   const context=await browser.createBrowserContext();
   try{
    const vim=await context.newPage();vim.setDefaultTimeout(8000);
    await vim.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.editor-mode','vim'));
    await vim.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
    await vim.waitForSelector('[aria-label="새 작업"]');await vim.click('[aria-label="새 작업"]');
    await vim.waitForSelector('.compose [data-desk-input]');await vim.focus('.compose [data-desk-input]');
    await vim.keyboard.type('@측정 #new 수정 "./sou" 이후 설명');
    for(let i=0;i<7;i++)await vim.keyboard.press('ArrowLeft');
    await vim.waitForFunction(()=>[...document.querySelectorAll('.compose [role=option]')].some(e=>e.textContent.includes('source/')));
    await vim.keyboard.press('Enter');
    await vim.waitForFunction(()=>document.querySelector('.compose [data-desk-input]').textContent==='@측정 #new 수정 `./source/` 이후 설명');
    await vim.keyboard.type('hel');
    await vim.waitForFunction(()=>[...document.querySelectorAll('.compose [role=option]')].some(e=>e.textContent.includes('hello.ts')));
    assert.equal(await vim.$eval('.compose [data-desk-input]',el=>el.textContent),'@측정 #new 수정 `./source/hel` 이후 설명');
   }finally{await context.close();}
  });
  await t.test('Tab cycles paths and Cmd+Enter sends the highlighted path with spaces',async()=>{
   await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:"domcontentloaded"});
   await page.waitForSelector('[aria-label="새 작업"]');await page.click('[aria-label="새 작업"]');await page.waitForSelector(".compose textarea");
   await fill('@측정 #new 수정 #cod');await options('#codex');
   await page.keyboard.press('Tab');
   assert.equal(await page.$eval('.compose textarea',el=>el.value),'@측정 #new 수정 #codex');
   await page.keyboard.press('Escape');
   assert.equal(await page.$eval('.compose textarea',el=>el.value),'@측정 #new 수정 #cod');
   const draft='@측정 #new 수정 ./source/hel';
   await fill(draft);await options('hello world.ts');
   const selected=()=>page.$eval('.compose [role=option][aria-selected=true]',el=>el.textContent);
   const initial=await selected();
   await page.keyboard.press('Tab');
   assert.notEqual(await selected(),initial);
   await page.keyboard.down('Shift');await page.keyboard.press('Tab');await page.keyboard.up('Shift');
   assert.equal(await selected(),initial);
   if(!initial.includes('hello world.ts'))await page.keyboard.press('Tab');
   assert.match(await selected(),/hello world[.]ts/);
   assert.equal(await page.$eval('.compose textarea',el=>el.value),'@측정 #new 수정 `./source/hello world.ts`');
   const request=page.waitForRequest(req=>req.method()==='POST' && new URL(req.url()).pathname==='/api/compose/new');
   await page.keyboard.down('Meta');await page.keyboard.press('Enter');await page.keyboard.up('Meta');
   assert.equal(JSON.parse((await request).postData()).text.trimEnd(),'@측정 #new 수정 `./source/hello world.ts`');
  });
 }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));clearInterval(timer);runtime.close();rmSync(root,{recursive:true,force:true});}
});
