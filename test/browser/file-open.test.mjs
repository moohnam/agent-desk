import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname,resolve,sep} from 'node:path';
import {after,before,test} from 'node:test';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

const dist=resolve(import.meta.dirname,'../../web/dist');
const zed={id:'dev.zed.Zed',name:'Zed'},reader={id:'test.reader',name:'Reader'},pages={id:'test.pages',name:'Pages'};
const root='/work/project';
let browser;
before(async()=>{browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});});
after(()=>browser?.close());

/** The page against a stand-in hub: requests are recorded and no app is looked up or launched. */
async function fixture(t,{shared=false,text='[코드](a.ts:12) [표](sheet.xlsx) [이름](a%20b.md) [앱](akb://doc/1)',thread='t0'}={}) {
 const data=interactionData(2),state={links:{},editor:null,openWith:[],opens:[],resolved:[],patches:[],old:false,copy:false,missing:new Set(),fail:'',saved:true,scope:{}};
 for(const rows of data.data)for(const event of rows)event.payload.text=text;
 let origin;
 const server=createServer(async(req,res)=>{
  try{
   const url=new URL(req.url,origin);
   if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
   if(url.pathname.startsWith('/api/')){
    const send=(body,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
    let input={};if(req.method!=='GET'){let raw='';for await(const chunk of req)raw+=chunk;input=raw?JSON.parse(raw):{};}
    const query=Object.fromEntries(url.searchParams),path=url.pathname.replace(/^\/api\/workspaces\/[^/]+/,'/api');
    if(path.startsWith('/api/file-open-')&&state.old)return send({error:`no route for ${req.method} ${path}`},404);
    const real=query.literal?query.href:query.href&&resolve(root,decodeURIComponent(query.href).replace(/:\d+$/,''));
    const ext=real?extname(real):'';
    if(path==='/api/file-open-options'){
     state.resolved.push(query);
     if(state.missing.has(real))return send({error:'파일이 없습니다: '+real},404);
     const runnable=ext==='.sh',link=state.links[ext];
     return send({path:real,ext,choosable:true,editable:ext!=='.xlsx',editor:ext==='.xlsx'?null:state.editor,
      primary:link?{...link,linked:true}:runnable?null:{...reader,linked:false}});
    }
    if(path==='/api/file-open-apps'){
     if(req.method==='PATCH'){state.patches.push(input);if(input.ext)delete state.links[input.ext];else state.editor=[zed,reader,pages].find(app=>app.id===input.editor);return send({ok:true});}
     return send({system:query.href?reader:null,recommended:query.href?[reader,zed]:[],apps:[pages,reader,zed],linked:state.links[ext]??null,editor:state.editor});
    }
    if(path==='/api/file-open-editor')return send({editor:state.editor});
    if(path==='/api/file-open-with'){
     state.openWith.push(input);
     if(state.fail)return send({error:state.fail},409);
     const app=[zed,reader,pages].find(item=>item.id===input.app),kind=extname(input.expected_path);
     if(input.remember==='editor')state.editor=app;
     if(input.remember==='extension'){if(app)state.links[kind]=app;else delete state.links[kind];}
     return send({ok:true,saved:state.saved});
    }
    if(path==='/api/file-path'&&/\.xlsx$/.test(query.href))return state.copy?send({canOpenCopy:true}):send({error:'문서 경로만 복사할 수 있습니다'},400);
    if(path==='/api/file-path')return send({path:real,...(state.old?{canReveal:true}:state.copy?{canOpenCopy:true}:{})});
    if(path==='/api/open'){state.opens.push(input);return send({ok:true});}
    let body=data(new URL(path+url.search,origin));
    if(path==='/api/updates')body={...body,targets:[]};
    if(path==='/api/skills')body=[];
    if(path==='/api/state'){
     const tasks=body.tasks.map(task=>({...task,cwd:root}));
     body={...body,client:{...body.client,local:true},tasks:shared?[...tasks,{...tasks[0],id:'w:peer:t0',title:'공유 작업'}]:tasks,projects:body.projects.map(p=>({...p,root_path:root}))};
    }
    if(path==='/api/code-view')body={root,head:'a'.repeat(40),branches:[],worktrees:[],commits:[],...state.scope,
      files:[{path:'a.ts',status:'modified',additions:1,deletions:1},{path:'note:12',status:'untracked'},{path:'gone.ts',status:'deleted'},{path:'/tmp/elsewhere/t.ts',status:'unchanged'}],path:'a.ts',diff:'@@ -1 +1 @@\n-old\n+new\n'};
    if(path==='/api/preview')body=req.method==='POST'?{kind:'markdown',name:'read.md',url:'/_preview/x/read.md',text:'[안쪽](inner.ts) [안쪽표](inner.xlsx) [바깥표](/tmp/old.xlsx)'}:{ok:true};
    if(path==='/api/prompt-templates')body={revision:'initial',items:[]};
    if(path==='/api/removals')body=[];
    if(path==='/api/workspaces')body=shared?[{id:'peer',name:'공유 허브',url:'http://peer',workspace_id:'owner',pending:0,view_index:1}]:[];
    return send(body??{});
   }
   const file=resolve(dist,'.'+(url.pathname==='/'?'/index.html':url.pathname));
   if(!file.startsWith(dist+sep))throw Error('path');
   res.writeHead(200,{'content-type':({'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css'})[extname(file)]??'application/octet-stream'});res.end(await readFile(file));
  }catch(error){if(!res.headersSent){res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:error.message}));}}
 });
 await new Promise(done=>server.listen(0,'127.0.0.1',done));origin=`http://127.0.0.1:${server.address().port}`;
 const context=await browser.createBrowserContext(),page=await context.newPage();page.setDefaultTimeout(5000);
 t.after(async()=>{await context.close();server.closeAllConnections();await new Promise(done=>server.close(done));});
 await page.setViewport({width:1440,height:1000});await page.goto(origin);
 // A post shows its task's color once the task has arrived; before that its files cannot be opened.
 await page.waitForSelector('.group[style*="--pc"] [data-post]');
 const menu='[role=menu][aria-label="파일 링크"]';
 const items=()=>page.$$eval(menu+' [role=menuitem]',nodes=>nodes.map(node=>(node.querySelector('span')??node).textContent+(node.disabled?' ✕':'')));
 return {state,page,menu,items,origin,
  dispatch:(name,href,taskId=thread)=>page.evaluate((name,detail)=>window.dispatchEvent(new CustomEvent(name,{detail})),name,{taskId,href}),
  link:label=>page.waitForSelector(`a.local-link::-p-text(${label})`),
  async open(target,button='right'){
   const node=typeof target==='string'?await page.waitForSelector(target):target;
   await node.evaluate(el=>el.scrollIntoView({block:'nearest',behavior:'instant'}));
   await node.click({button});
   if(button==='right'){await page.waitForSelector(menu);await page.waitForFunction(menu=>!document.querySelector(menu)?.textContent.includes('확인하는 중'),{},menu);}
  },
  async pick(label){
   for(const node of await page.$$(menu+' [role=menuitem]'))if((await node.evaluate(el=>(el.querySelector('span')??el).textContent))===label)return node.click();
   assert.fail(`${label} not in ${await items()}`);
  },
  choose:async name=>{await page.waitForSelector('.file-app');
   for(const row of await page.$$('.file-app'))if(await row.evaluate((el,name)=>el.querySelector('span').textContent===name,name)){await row.click();return;}
   assert.fail(name);},
  submit:()=>page.click('.file-apps button[type=submit]'),
  closed:()=>page.waitForSelector('.file-apps',{hidden:true}),
  text:selector=>page.$eval(selector,el=>el.textContent)};
}

test('a thread link opens once, remembers an app per extension, and middle click asks the hub',async t=>{
 const f=await fixture(t);
 await f.open(await f.link('코드'));
 assert.deepEqual(await f.items(),['원본 파일 경로 복사','Finder에서 보기','Reader에서 열기','편집기 선택…','다른 앱으로 열기…']);
 await f.pick('Reader에서 열기');await f.page.waitForSelector(f.menu,{hidden:true});
 assert.deepEqual(f.state.openWith.at(-1),{href:'./a.ts:12',task_id:f.state.resolved[0].task_id,expected_path:root+'/a.ts',app:'primary'});

 await f.open(await f.link('코드'));await f.pick('다른 앱으로 열기…');await f.choose('Pages');await f.submit();await f.closed();
 assert.equal(f.state.openWith.at(-1).app,pages.id);assert.equal(f.state.openWith.at(-1).remember,undefined);

 await f.open(await f.link('코드'));await f.pick('다른 앱으로 열기…');await f.choose('Zed');
 await f.page.click('.file-apps-link input');await f.submit();await f.closed();
 assert.equal(f.state.openWith.at(-1).remember,'extension');
 await f.open(await f.link('코드'));assert.equal((await f.items())[2],'Zed에서 열기');
 assert.match(await f.text(f.menu),/\.ts 연결 앱/);
 await f.pick('다른 앱으로 열기…');await f.page.waitForSelector('.file-apps-link button');
 await f.page.click('.file-apps-link button');await f.closed();
 assert.deepEqual(f.state.patches,[{ext:'.ts',app:null}]);

 // The editor is shared by every text file, and not offered twice.
 await f.open(await f.link('코드'));await f.pick('편집기 선택…');await f.choose('Zed');await f.submit();await f.closed();
 assert.equal(f.state.openWith.at(-1).remember,'editor');
 await f.open(await f.link('이름'));assert.ok((await f.items()).includes('편집기(Zed)에서 열기'));
 await f.pick('편집기(Zed)에서 열기');await f.page.waitForSelector(f.menu,{hidden:true});
 assert.equal(f.state.openWith.at(-1).href,'a%20b.md','the link itself is sent, never the decoded pathname');
 assert.equal(f.state.openWith.at(-1).expected_path,root+'/a b.md');

 await f.open(await f.link('표'));assert.deepEqual(await f.items(),['원본 파일 경로 복사','Finder에서 보기','Reader에서 열기','다른 앱으로 열기…']);
 await f.page.keyboard.press('Escape');
 await f.open(await f.link('코드'),'middle');await f.page.waitForFunction(()=>true);
 await t.waitFor(()=>assert.equal(f.state.opens.at(-1)?.href,'./a.ts:12'));
 await f.open(await f.link('표'),'left');await t.waitFor(()=>assert.equal(f.state.opens.at(-1)?.href,'sheet.xlsx'));
 assert.equal(await (await f.link('앱')).evaluate(el=>el.title.startsWith('로컬 앱으로 열기')),true,'app links keep their own handling');
});

test('the picker outlives its menu and thread, and cancelling or failing keeps nothing',async t=>{
 const f=await fixture(t);
 await f.open(await f.link('코드'));await f.pick('다른 앱으로 열기…');await f.page.waitForSelector('.file-app');
 assert.equal(await f.page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'앱 검색');
 await f.page.click('.file-apps-link input');await f.page.keyboard.press('Escape');await f.closed();
 assert.deepEqual([f.state.openWith,f.state.links],[[],{}]);

 await f.open(await f.link('코드'));await f.pick('다른 앱으로 열기…');await f.page.waitForSelector('.file-app');
 const threads=await f.page.$$eval('.thread',nodes=>nodes.length);
 await f.page.click('.file-apps-name');
 assert.equal(await f.page.$$eval('.thread',nodes=>nodes.length),threads,'a click inside the dialog never reaches the post');
 // Another document and code view opening behind the dialog must not replace its file.
 await f.dispatch('desk-document-open','read.md');await f.dispatch('desk-code-open','b.ts');
 await f.page.type('[aria-label="앱 검색"]','zed');
 assert.equal(await f.page.$eval('.file-app input:checked',el=>el.closest('label').textContent),'Zed');
 f.state.fail='파일 위치가 바뀌었습니다. 메뉴를 다시 열어 확인해 주세요.';
 await f.page.keyboard.press('Enter');
 await f.page.waitForSelector('.file-apps [role=alert]');assert.match(await f.text('.file-apps [role=alert]'),/위치가 바뀌었습니다/);
 assert.deepEqual(f.state.links,{});assert.equal(f.state.openWith.at(-1).expected_path,root+'/a.ts');
 f.state.fail='';f.state.saved=false;await f.page.click('.file-apps-link input');await f.submit();
 await f.page.waitForSelector('.file-apps [role=status].error');assert.match(await f.text('.file-apps [role=status].error'),/저장하지 못했습니다/);
});

test('the code view opens the clicked row by its real name and never passes off old content',async t=>{
 const f=await fixture(t);
 await f.dispatch('desk-code-open','a.ts');
 const row=name=>f.page.waitForSelector(`.code-file[title="${name}"]`);
 await f.open(await row('note:12'));
 assert.equal(await f.page.$eval('.code-file[aria-pressed=true]',el=>el.title),'a.ts','right click does not change the selection');
 assert.deepEqual([f.state.resolved.at(-1).href,f.state.resolved.at(-1).literal],[root+'/note:12','1']);
 await f.pick('Reader에서 열기');await f.page.waitForSelector(f.menu,{hidden:true});
 assert.deepEqual([f.state.openWith.at(-1).href,f.state.openWith.at(-1).literal],[root+'/note:12',true]);
 await f.open(await row('/tmp/elsewhere/t.ts'));assert.equal(f.state.resolved.at(-1).href,'/tmp/elsewhere/t.ts','a temporary file keeps its own path');
 await f.page.keyboard.press('Escape');
 f.state.missing.add(root+'/gone.ts');
 await f.open(await row('gone.ts'));await f.page.waitForSelector(f.menu+' [role=alert]');
 assert.match(await f.text(f.menu),/현재 작업 폴더에 이 파일이 없습니다/);
 assert.ok((await f.items()).every(item=>item.endsWith('✕')));
 await f.page.keyboard.press('Escape');
 await f.open('.code-path');assert.equal((await f.items())[2],'Reader에서 열기');await f.page.keyboard.press('Escape');
 const native=await f.page.$eval('.code-diff-area',el=>{const event=new MouseEvent('contextmenu',{bubbles:true,cancelable:true});el.dispatchEvent(event);return !event.defaultPrevented;});
 assert.ok(native,'the code itself keeps the text menu');
 // The same list read from a commit.
 f.state.scope={commit:'c'.repeat(40)};
 await f.page.click('[aria-label="코드 창 닫기"]');await f.dispatch('desk-code-open','a.ts');
 await f.open(await row('a.ts'));
 assert.deepEqual((await f.items()).slice(2),['현재 파일을 Reader에서 열기','현재 파일을 열 편집기 선택…','현재 파일을 다른 앱으로 열기…']);
 assert.match(await f.text(f.menu),/현재 파일을 엽니다/);
});

test('pinned titles keep their card actions; saved versions and their links stay closed',async t=>{
 const f=await fixture(t);
 await f.dispatch('desk-document-open','read.md');await f.page.waitForSelector('.document-card .md a');
 await f.open('.document-card .reference-tools a');
 const items=await f.items();assert.ok(items.includes('Reader에서 열기')&&items.includes('고정 해제'),items.join());
 await f.pick('고정 해제');await f.page.waitForSelector('.document-card',{hidden:true});
 await f.dispatch('desk-document-open','/_code_snapshot/v1/read.md');await f.page.waitForSelector('.document-card .md a');
 await f.open('.document-card .reference-tools strong');
 assert.match(await f.text(f.menu),/이전 버전의 사본/);assert.deepEqual((await f.items()).slice(0,2),['원본 파일 경로 복사 ✕','앱으로 열기 ✕']);
 await f.page.keyboard.press('Escape');
 await f.open('.document-card .md a.local-link','middle');
 await f.page.waitForFunction(()=>document.querySelector('.document-card .md').textContent.includes('이전 버전 문서의 링크'));
 await (await f.link('바깥표')).click();
 await f.page.waitForFunction(()=>document.querySelector('.document-card .md').textContent.split('이전 버전 문서의 링크').length===3);
 assert.deepEqual(f.state.opens,[]);
});

test('shared files open as a copy by their link',async t=>{
 const f=await fixture(t,{shared:true,thread:'w:peer:t0'});f.state.copy=true;
 await f.dispatch('desk-document-open','a%20b.md');await f.page.waitForSelector('.document-card .md a');
 await f.open('.document-card .reference-tools a');
 assert.deepEqual((await f.items()).slice(0,3),['원본 파일 경로 복사','사본으로 열기','원본 파일 다운로드']);
 assert.match(await f.text(f.menu),/원본에 반영되지 않음/);assert.deepEqual(f.state.resolved,[],'apps are not looked up for another machine');
 await f.pick('사본으로 열기');await t.waitFor(()=>assert.equal(f.state.opens.at(-1)?.href,'a%20b.md'));
 await f.page.waitForSelector(f.menu,{hidden:true});
 await f.open('.document-card .reference-tools a','middle');
 await f.page.waitForFunction(()=>document.querySelector('.document-card').textContent.includes('사본을 열었습니다'));
 await f.open(await f.link('안쪽표'));
 assert.deepEqual((await f.items()).slice(0,3),['원본 파일 경로 복사 ✕','사본으로 열기','원본 파일 다운로드'],'a format without a preview opens too');
});

test('an older hub keeps the menu it had, without decoding the link twice',async t=>{
 const f=await fixture(t);f.state.old=true;
 await f.open(await f.link('이름'));
 assert.deepEqual((await f.items()).slice(0,3),['원본 파일 경로 복사','Finder에서 보기','기본 앱으로 열기']);
 await f.page.keyboard.press('Escape');
 await f.dispatch('desk-code-open','a.ts');await f.open('.code-file[title="note:12"]');
 await f.page.waitForSelector(f.menu+' [role=alert]');assert.match(await f.text(f.menu),/줄 번호처럼/);await f.page.keyboard.press('Escape');
 await f.page.click('[aria-label="코드 창 닫기"]');await f.page.waitForSelector('.code-panel',{hidden:true});
 await f.open(await f.link('이름'));await f.pick('기본 앱으로 열기');await t.waitFor(()=>assert.equal(f.state.opens.length,1));
 // The menu showed one file; an older hub would look for the bare link in another folder.
 assert.equal(f.state.opens.at(-1).href,'/work/project/a%20b.md');
 await f.page.evaluate(()=>{const a=[...document.querySelectorAll('.local-link')].find(node=>node.textContent==='표');window.kept=!a.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,ctrlKey:true}));});
 assert.equal(await f.page.evaluate(()=>window.kept),true,'control-click must not navigate to the raw link');
 assert.equal(f.state.opens.length,1);
});

test('settings change the editor without opening a file',async t=>{
 const f=await fixture(t);
 await f.page.click('.settings-button');
 await f.page.waitForSelector('.settings-nav');
 await f.page.evaluate(()=>[...document.querySelectorAll('.settings-nav button')].find(node=>node.textContent.includes('코드 뷰')).click());
 await f.page.waitForFunction(()=>document.querySelector('.settings-content:not([hidden])')?.textContent.includes('파일 편집기'));
 await f.page.evaluate(()=>[...document.querySelectorAll('.settings-content:not([hidden]) button')].find(node=>node.textContent==='선택…').click());
 await f.choose('Zed');await f.submit();await f.closed();
 assert.deepEqual(f.state.patches,[{editor:zed.id}]);assert.deepEqual(f.state.openWith,[]);
 await f.page.waitForFunction(()=>document.querySelector('.settings-content:not([hidden])').textContent.includes('현재 Zed'));
});
