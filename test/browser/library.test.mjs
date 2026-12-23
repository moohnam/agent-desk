import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

const dist=resolve(import.meta.dirname,'../../web/dist');
const copy='1766031900000-test';
const archived={id:17,name:'notes.html',task:'del',project:'옛 프로젝트',projectId:'p',title:'과거',seq:5,updated:'2026-01-01',size:300};
const source='<img src="/outside"><script>window.escaped=true</script>';
const empty={bytes:0,items:[],partial:false};
async function fixture(t){
 const data=interactionData(20);
 const requests=[],errors=[];
 let unlocked=false,created=false,removed=false,origin;
 const server=createServer(async(req,res)=>{
  try{
   const url=new URL(req.url,origin),path=url.pathname;
   if(path==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');return;}
   if(path.startsWith('/api/')){
    let raw='';for await(const c of req)raw+=c;
    const body=raw?JSON.parse(raw):{};
    if(req.method==='POST'||path.startsWith('/api/library'))requests.push({path,body,url});
    let result=data(url)??[];
    if(path==='/api/updates')result={phase:'idle',targets:[]};
    if(path==='/api/library-storage')result={generation:'generation-1',measured:new Date().toISOString(),records:empty,uploads:empty,
      documents:{bytes:300,items:[archived]},cache:{bytes:removed?200:300,clearable:removed?0:100}};
    if(path==='/api/library-storage/clear'){removed=true;result={removed:100,skipped:0,failed:0};}
    if(path==='/api/library/backup'){
      if(body.action==='create')created=true;
      if(body.action==='unlock')unlocked=true;
      if(body.action==='lock')unlocked=false;
      result={unlocked,owned:true,auto:false,ids:created?[copy]:[],selected:unlocked?copy:undefined,threads:1,documents:1,folder:'/test/backup'};
    }
    if(path==='/api/library/search'){
      result={documents:[archived,{...archived,id:22,projectId:'p2',title:'별도 작업',name:'other.md'}],
        threads:body.backup?[{id:'deleted',title:'이전 스레드',projectId:'p3',project:'기록',seq:10}]:[]};
    }
    if(path==='/api/library/thread')result={thread:{messages:[
      {id:1,role:'user',text:'예전 요청',ts:'2026-01-02'},{id:2,role:'assistant',text:'응답 기록',ts:'2026-01-03'}]}};
    if(path==='/api/library/archive/17'){
      res.writeHead(200,{'content-type':'application/octet-stream'});res.end(url.searchParams.has('backup')?'사본 데이터':source);return;
    }
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(result));return;
   }
   if(path==='/outside')errors.push(path);
   const file=resolve(dist,'.'+(path==='/'?'/index.html':path));
   if(!file.startsWith(dist+sep))throw Error('path');
   const bytes=await readFile(file);
   res.writeHead(200,{'content-type':({'.html':'text/html','.js':'text/javascript','.css':'text/css'})[extname(file)]??'application/octet-stream'});
   res.end(bytes);
  }catch{res.writeHead(404);res.end();}
 });
 await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
 origin='http://127.0.0.1:'+server.address().port;
 let browser;
 t.after(async()=>{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));});
 browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),
  headless:true,pipe:true,args:['--disable-background-networking','--disable-notifications','--no-first-run','--use-mock-keychain','--disable-sync','--deny-permission-prompts']});
 const page=await browser.newPage();
 await page.setRequestInterception(true);
 page.on('request',request=>{if(request.url().startsWith(origin+'/')||/^(blob|data):/.test(request.url()))void request.continue();else void request.abort();});
 page.on('pageerror',error=>errors.push(error.message));
 page.setDefaultTimeout(6500);
 await page.setViewport({width:1440,height:960});
 await page.goto(origin);await page.waitForSelector('[data-post]');
 const button=async(selector,text)=>{
   const b=await page.waitForFunction((s,label)=>Array.from(document.querySelectorAll(s)).find(b=>b.offsetWidth&&!b.disabled&&b.textContent.includes(label)),{},selector,text);
   await b.asElement().click();
 };
 const settings=async()=>{
   await page.click('.settings-button');
   await (await page.waitForSelector('.settings-nav [data-section="storage"]')).click();
 };
 return {requests,page,button,settings,errors};
}

test('personal library settings, safe archive viewer and read-only backup search', {timeout:45000},async t=>{
 const {page,requests,button,settings,errors}=await fixture(t);
 const panel='.settings-content:not([hidden]) button';
 await settings();
 await button(panel,'사용량');
 await button(panel,'캐시와 임시 파일');
 await button(panel,'100 B 비우기');
 await page.waitForFunction(()=>document.body.innerText.includes('삭제 100 B')&&document.body.innerText.includes('0 B 비우기'));
 assert.deepEqual(requests.filter(r=>r.path.endsWith('/clear')).map(r=>r.body),[{generation:'generation-1'}]);
 await button(panel,'보관 문서');
 await button(panel,'개인 보관함 열기');
 const search='.library-view [aria-label="검색어"]';
 await page.waitForSelector(search);
 await page.focus(search);await page.keyboard.sendCharacter('#task:');
 await page.waitForFunction(()=>document.querySelectorAll('.library-view [role=option]').length===2);
 await button('.library-view [role=option]','과거');
 await page.waitForFunction(()=>document.querySelectorAll('.library-view .feed button').length===1);
 const searched=page.waitForResponse(r=>r.url().endsWith('/api/library/search') &&
   JSON.parse(r.request().postData()).query==='^needle');
 await page.keyboard.sendCharacter('^needle');
 await searched;
 await page.waitForFunction(()=>document.querySelectorAll('.library-view .feed button').length===1);
 await page.waitForFunction(()=>document.querySelector('.library-view .feed button')?.textContent.includes('notes.html'));
 assert.equal(requests.filter(r=>r.path==='/api/library/search').at(-1).body.query,'^needle');
 await button('.library-view .feed button','notes.html');
 const doc='[role="dialog"][aria-label="notes.html"]';
 await page.waitForSelector(doc+' pre');
 assert.equal(await page.$eval(doc+' pre',e=>e.textContent),source);
 assert.equal(await page.$(doc+' img'),null);
 await page.keyboard.press('Escape');await page.waitForSelector(doc,{hidden:true});
 await button('.library-tabs button','백업');
 await page.waitForFunction(()=>document.body.innerText.includes('읽을 사본을 열어'));
 await page.keyboard.press('Escape');await page.waitForSelector('.library-view',{hidden:true});
 await settings();
 await button(panel,'백업');
 const password='.settings-content:not([hidden]) input[type=password]';
 await page.waitForSelector(password);
 await page.waitForFunction(()=>document.querySelector('input[placeholder*="절대 경로"]')?.value==='/test/backup');
 await page.type(password,'example-password');
 await button(panel,'첫 백업 만들기');
 await page.waitForFunction(()=>document.body.innerText.includes('첫 백업을 만들었습니다'));
 assert.equal(await page.$eval(password,e=>e.value),'');
 await page.type(password,'example-password');await button(panel,'기존 백업 열기');
 await page.waitForFunction(()=>document.body.innerText.includes('읽기 전용 · 스레드 1개'));
 await page.keyboard.press('Escape');await page.waitForSelector('.settings-nav',{hidden:true});
 await page.keyboard.press('/');await button('.library-tabs button','백업');
 await button('.library-view .feed button','이전 스레드');
 await page.waitForFunction(()=>document.body.innerText.includes('응답 기록'));
 assert.deepEqual(requests.find(r=>r.path==='/api/library/thread').body,{id:'deleted',backup:copy});
 assert.equal(await page.$('[aria-label*="이전 스레드"] textarea'),null);
 await page.keyboard.press('Escape');
 await button('.library-view .feed button','notes.html');
 await page.waitForSelector(doc+' pre');
 assert.equal(await page.$eval(doc+' pre',e=>e.textContent),'사본 데이터');
 assert.equal(requests.filter(r=>r.path.endsWith('/archive/17')).at(-1).url.searchParams.get('backup'),copy);
 assert.ok(!requests.some(r=>r.path.endsWith('/messages')));
 assert.deepEqual(errors,[]);
});
