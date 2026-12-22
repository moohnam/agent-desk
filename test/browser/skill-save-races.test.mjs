import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, extname, sep } from 'node:path';
import { createServer } from 'node:http';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import puppeteer from 'puppeteer-core';
import { SkillStore } from '../../hub/src/skills.ts';
import { workspaceApi } from '../../hub/src/workspace-api.ts';

const doc = text => `---\nname: example\ndescription: test\n---\n${text}\n`;

test('skill saves preserve newer files and separate pending drafts across windows', {timeout:90000}, async t => {
  const root=await mkdtemp(resolve(tmpdir(),'desk-skill-races-'));
  const source=resolve(import.meta.dirname,'../../web/src');
  await writeFile(resolve(root,'index.html'),'<meta charset="utf-8"><div id="root"></div><script type="module" src="/main.jsx"></script>');
  await writeFile(resolve(root,'main.jsx'),`import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {SkillsDialog} from '${source}/Skills.tsx';import '${source}/styles.css';
const schedule=window.setTimeout,cancel=window.clearTimeout,deadlines=new Map();
window.setTimeout=(fn,ms,...args)=>{const finish=()=>{deadlines.delete(id);fn(...args);},id=schedule(finish,ms);if(ms===15000)deadlines.set(id,()=>{cancel(id);finish();});return id;};
window.clearTimeout=id=>{deadlines.delete(id);cancel(id);};
window.expireRequest=()=>{if(deadlines.size!==1)throw new Error('Expected one pending request deadline');deadlines.values().next().value();};
function App(){const [open,setOpen]=useState(true);return open?<SkillsDialog onClose={()=>setOpen(false)}/>:<button onClick={()=>setOpen(true)}>열기</button>}createRoot(document.getElementById('root')).render(<App/>);`);
  await build({root,configFile:false,plugins:[react()],logLevel:'error',resolve:{dedupe:['react','react-dom'],alias:{react:resolve(source,'../../node_modules/react'),'react-dom':resolve(source,'../../node_modules/react-dom')}},build:{outDir:resolve(root,'dist'),minify:false}});
  const dist=resolve(root,'dist');let active;
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname.startsWith('/api/skills')){
      const state=active;let raw='';for await(const c of req)raw+=c;
      url.pathname=url.pathname.slice(4);
      const body=raw?JSON.parse(raw):{};
      const dispatch=()=>{
        let result;
        try{result=workspaceApi({skills:state.skills},req.method,url,body);}
        catch(error){result={status:error.status??500,body:{error:error.message}};}
        if(!res.destroyed)res.writeHead(result.status,{'content-type':'application/json'}).end(JSON.stringify(result.body));
        return result;
      };
      if(req.method!=='GET'){
        state.requests.push({method:req.method,path:url.pathname,body});
        if(state.hold){state.held.push(dispatch);state.heldCount++;state.onHeld?.();state.onHeld=undefined;return;}
      }
      dispatch();return;
    }
    if(url.pathname.startsWith('/api/')){res.writeHead(200,{'content-type':'application/json'}).end('[]');return;}
    try{
      const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();
      res.setHeader('content-type',({'.html':'text/html','.js':'text/javascript','.css':'text/css'})[extname(file)]??'application/octet-stream');res.end(await readFile(file));
    }catch{res.writeHead(404).end();}
  });
  let browser;
  const click=async(page,text)=>{await page.bringToFront();const handle=await page.waitForFunction(text=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===text&&!b.disabled),{},text);await handle.asElement().click();};
  const edit=async(page,text)=>{await page.waitForSelector('textarea:not(:disabled)');await page.$eval('textarea',(el,value)=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}));},text);};
  const expired=async page=>{
    const state=active;
    if(state.heldCount===state.expiredCount)await new Promise(resolve=>{state.onHeld=resolve;});
    state.expiredCount++;
    await page.evaluate(()=>window.expireRequest());
    await page.waitForFunction(()=>!!document.querySelector('.error')?.textContent.includes('시간이 초과'));
  };
  const flush=page=>page.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
  const withCase=async run=>{
    const context=await browser.createBrowserContext();
    const skills=new SkillStore(await mkdtemp(resolve(root,'store-')));skills.createFromContent(doc('original'));skills.writeFile('example','notes.txt','original auxiliary');
    active={skills,requests:[],held:[],hold:false,heldCount:0,expiredCount:0};const state=active;
    const page=async()=>{const p=await context.newPage();p.setDefaultTimeout(5000);await p.goto(origin,{waitUntil:'domcontentloaded'});await p.waitForSelector('textarea:not(:disabled)');return p;};
    try{await run({page,state,context});}finally{await context.close();}
  };
  let origin;
  try{
    await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});origin=`http://127.0.0.1:${server.address().port}`;
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
    await t.test('skill delivery selector persists metadata without changing the body',()=>withCase(async({page,state})=>{
      const p=await page(), selector='select[aria-label="스킬 전달 방식"]';
      assert.equal(await p.$eval(selector,e=>e.value),'auto');
      await p.click('button[aria-label="스킬 전달 방식"]');
      await p.click('[role="option"][data-value="inline"]');
      await click(p,'저장');
      await p.waitForFunction(()=>document.body.textContent.includes('저장했습니다'));
      assert.equal(state.skills.readFile('example','SKILL.md').content,doc('original').replace('description: test','description: test\ndesk-delivery: inline'));
      await p.reload();
      await p.waitForSelector(selector+':enabled');
      assert.equal(await p.$eval(selector,e=>e.value),'inline');
    }));
    await t.test('two timed-out drafts survive reload independently',()=>withCase(async({page,state})=>{
      const a=await page(),b=await page();state.hold=true;
      await edit(a,doc('draft A'));await click(a,'저장');await expired(a);await flush(a);
      await edit(b,doc('draft B'));await click(b,'저장');await expired(b);await flush(b);
      await a.reload();await a.waitForSelector('textarea');assert.equal(await a.$eval('textarea',e=>e.value),doc('draft A'),'window B must not replace window A recovery');
      await b.reload();await b.waitForSelector('textarea');assert.equal(await b.$eval('textarea',e=>e.value),doc('draft B'));
      assert.equal(state.requests.length,2);
    }));
    await t.test('a successful save in another window cannot clear a pending recovery',()=>withCase(async({page,state})=>{
      const a=await page(),b=await page();state.hold=true;
      await edit(a,doc('pending A'));await click(a,'저장');await expired(a);await flush(a);
      state.hold=false;await edit(b,doc('successful B'));await click(b,'저장');await b.waitForFunction(()=>document.body.textContent.includes('저장했습니다'));await flush(b);
      await a.reload();await a.waitForSelector('textarea');assert.equal(await a.$eval('textarea',e=>e.value),doc('pending A'),'another window must only clear its own recovery');
    }));
    await t.test('pending drafts can be recovered from a new tab after both original tabs close',()=>withCase(async({page,state})=>{
      const a=await page(),b=await page();state.hold=true;
      await edit(a,doc('closed A'));await click(a,'저장');await expired(a);await flush(a);
      await edit(b,doc('closed B'));await click(b,'저장');await expired(b);await flush(b);
      await a.close();await b.close();
      const resumed=await page();assert.equal(await resumed.$eval('textarea',e=>e.value),doc('closed B'));
      await click(resumed,'보관한 초안 버리기');await click(resumed,'확인');
      await resumed.click('[aria-label="스킬"] > header button');await click(resumed,'열기');await resumed.waitForSelector('textarea');
      assert.equal(await resumed.$eval('textarea',e=>e.value),doc('closed A'),'the other saved draft must remain discoverable');
    }));
    await t.test('an old delayed write cannot overwrite a newer completed save',()=>withCase(async({page,state})=>{
      const a=await page(),b=await page();state.hold=true;
      await edit(a,doc('old delayed A'));await click(a,'저장');await expired(a);
      state.hold=false;await edit(b,doc('new B'));await click(b,'저장');await b.waitForFunction(()=>document.body.textContent.includes('저장했습니다'));
      const delayed=state.held.shift()();
      assert.equal(state.skills.readFile('example','SKILL.md').content,doc('new B'),'dispatching an older request last must not revert the newer file');
      assert.equal(delayed.status,409);
    }));
    await t.test('an explicit resend after checking a conflict uses the version the user just inspected',()=>withCase(async({page,state})=>{
      const a=await page(),b=await page();state.hold=true;
      await edit(a,doc('my pending draft'));await click(a,'저장');await expired(a);
      state.hold=false;await edit(b,doc('other saved draft'));await click(b,'저장');await b.waitForFunction(()=>document.body.textContent.includes('저장했습니다'));
      state.held.shift()();await click(a,'저장 결과 확인');await a.waitForFunction(()=>document.body.textContent.includes('서버 내용이 초안과 다릅니다'));
      await click(a,'같은 내용으로 다시 저장');await a.waitForFunction(()=>document.body.textContent.includes('저장했습니다'));
      assert.equal(state.skills.readFile('example','SKILL.md').content,doc('my pending draft'));
    }));
    for (const creating of [true, false]) {
      await t.test(`${creating ? 'creation timeout' : 'ordinary conflict'} recovery inspects, survives reload and rejects a subsequent competing edit`,()=>withCase(async({page,state})=>{
        const p=await page(),name=creating?'created':'example';
        const document=text=>doc(text).replace('name: example',`name: ${name}`);
        const draft=document('my pending edit');
        if(creating){
          await click(p,'새 스킬');
          await p.waitForFunction(()=>document.querySelector('textarea')?.value.includes('name: ""'));
          assert.match(await p.$eval('textarea',e=>e.value),/^desk-delivery: auto$/m);
          assert.equal(await p.$eval('select[aria-label="스킬 전달 방식"]',e=>e.value),'auto');
        }
        await edit(p,draft);
        if(creating){
          state.hold=true;await click(p,'저장');await expired(p);
          assert.equal(state.held.shift()().status,201);state.hold=false;
        }
        state.skills.writeFile(name,'SKILL.md',document('other editor'));
        if(!creating){
          await click(p,'저장');await p.waitForFunction(()=>document.querySelector('.error')?.textContent.includes('다른 작업'));
          assert.equal(await p.$eval('textarea',e=>e.value),draft);
          assert.ok(await p.$$eval('button',buttons=>buttons.some(b=>b.textContent.trim()==='저장 결과 확인')),'ordinary conflicts need an inspection action');
        }
        const writes=state.requests.length;
        await click(p,'저장 결과 확인');await p.waitForFunction(()=>document.body.textContent.includes('서버 내용이 초안과 다릅니다'));
        assert.equal(state.requests.length,writes,'inspection must not write automatically');
        assert.equal(await p.$eval('details pre',e=>e.textContent),document('other editor'));
        const inspected=state.skills.readFile(name,'SKILL.md',true).revision;
        await flush(p);await p.reload();await p.waitForSelector('textarea:not(:disabled)');
        assert.equal(await p.$eval('textarea',e=>e.value),draft,'recovery must survive reload');
        state.skills.writeFile(name,'SKILL.md',document('changed again'));
        await click(p,'같은 내용으로 다시 저장');await p.waitForFunction(()=>!!document.querySelector('.error'));
        assert.equal(state.requests.at(-1).method,'PUT','confirmed existing files need updates, not repeated creates');
        assert.equal(state.requests.at(-1).body.expected_revision,inspected);
        assert.equal(state.skills.readFile(name,'SKILL.md').content,document('changed again'),'a later competing edit must remain intact');
        await click(p,'저장 결과 확인');await p.waitForFunction(()=>document.querySelector('details pre')?.textContent.includes('changed again'));
        const latest=state.skills.readFile(name,'SKILL.md',true).revision;
        await click(p,'같은 내용으로 다시 저장');await p.waitForFunction(()=>document.body.textContent.includes('저장했습니다'));
        assert.equal(state.requests.at(-1).body.expected_revision,latest);
        assert.equal(state.skills.readFile(name,'SKILL.md').content,draft);
        assert.equal(state.requests.filter(r=>r.method==='POST').length,creating?1:0);
      }));
    }
    await t.test('retrying an auxiliary file creation after timeout cannot erase later edits',()=>withCase(async({page,state})=>{
      const p=await page();state.hold=true;await p.type('.sk-path','new.txt');await click(p,'추가');await expired(p);
      assert.equal(state.held.shift()().status,200);
      state.skills.writeFile('example','new.txt','new work by another editor');state.hold=false;
      await click(p,'추가');await p.waitForFunction(()=>!document.querySelector('.sk-path').disabled);
      await p.waitForFunction(()=>!!document.querySelector('.error')||document.querySelector('textarea')?.value==='');
      assert.equal(state.skills.readFile('example','new.txt').content,'new work by another editor','retrying creation must not truncate an existing file');
    }));
    await t.test('a delayed auxiliary deletion cannot remove a file edited after the click',()=>withCase(async({page,state})=>{
      const p=await page();await click(p,'notes.txt');await p.waitForFunction(()=>document.querySelector('textarea')?.value==='original auxiliary');state.hold=true;
      await click(p,'파일 삭제');await click(p,'한 번 더 누르면 삭제');await expired(p);
      state.skills.writeFile('example','notes.txt','new auxiliary work');
      const delayed=state.held.shift()();
      assert.equal(state.skills.readFile('example','notes.txt').content,'new auxiliary work');assert.equal(delayed.status,409);
    }));
  }finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(root,{recursive:true,force:true});}
});
