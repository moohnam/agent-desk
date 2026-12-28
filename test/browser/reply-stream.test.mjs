// A reply shown while it is written must not move, unselect or flash what is being read.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

let browser;
before(async()=>{browser=await puppeteer.launch({timeout:45000,executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--disable-background-networking']});});
after(async()=>{await browser?.close();});

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const CODE='```js\nconst first = "하나";\nfunction second() { return first; }\n';
const START='첫 문단은 이미 다 썼습니다.\n\n'+CODE;

async function open(t){
  const data=interactionData(30,'long','unique',1),dist=resolve(import.meta.dirname,'../../web/dist'),streams=[];
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');streams.push(res);return;}
    if(url.pathname.startsWith('/api/')){
      const body=url.pathname==='/api/tasks/t0/events'?{events:data.data[0],more:false}:data(url)??[];
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}
    catch{res.writeHead(404).end();}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const context=await browser.createBrowserContext(),page=await context.newPage();page.setDefaultTimeout(7000);
  t.after(async()=>{await context.close();server.closeAllConnections();await new Promise(r=>server.close(r));});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.setViewport({width:1400,height:800});
  await page.evaluateOnNewDocument(()=>{localStorage.setItem('agent-desk.reading.scheme','rose');localStorage.setItem('agent-desk.columns.v2',JSON.stringify([{id:'c0',title:'측정',filter:{taskIds:['t0']}}]));});
  await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
  await page.click(await page.waitForSelector('section[data-col="c0"] [data-post]').then(()=>'section[data-col="c0"] [data-post]'));
  await page.waitForSelector('.thread-content [data-post="30"]');
  await page.$eval('.thread-feed',f=>{f.scrollTop=f.scrollHeight;});await sleep(200);
  let revision=0;
  const write=async(text,done)=>{
    const event={id:9000,task_id:'t0',session_id:'s0',kind:'assistant',ts:'2026-12-01T00:00:00Z',payload:{kind:'assistant',text,streamId:'77777777-7777-4777-8777-777777777777',revision:++revision,...(done&&{streamComplete:true})}};
    for(const s of streams)s.write('data: '+JSON.stringify({source:'',message:{type:revision===1?'event':'event_updated',event}})+'\n\n');
    await sleep(120);
  };
  const post='.thread-content [data-post="9000"]';
  return {page,write,post,errors,text:()=>page.$eval(post+' .md',e=>e.textContent)};
}

test('a reader above stays in place, one at the bottom follows what is written',{timeout:30000},async t=>{
  const f=await open(t);
  await f.write('첫 글');await f.page.waitForSelector(f.post);
  const bottom=()=>f.page.$eval('.thread-feed',e=>e.scrollHeight-e.scrollTop-e.clientHeight);
  for(let i=1;i<=6;i++)await f.write('첫 글\n\n'+'이어지는 문단입니다.\n\n'.repeat(i*5));
  assert.ok(await bottom()<4,`the bottom is followed (${await bottom()})`);
  await f.page.hover('.thread-feed');await f.page.mouse.wheel({deltaY:-900});await sleep(400);
  const place=()=>f.page.evaluate(()=>{const feed=document.querySelector('.thread-feed');const top=feed.getBoundingClientRect().top;
    const e=[...feed.querySelectorAll('.thread-content [data-post]')].find(e=>e.getBoundingClientRect().bottom>top);return [e.dataset.post,Math.round(e.getBoundingClientRect().top)];});
  const read=await place();
  for(let i=7;i<=12;i++)await f.write('첫 글\n\n'+'이어지는 문단입니다.\n\n'.repeat(i*5));
  await f.write('첫 글\n\n'+'이어지는 문단입니다.\n\n'.repeat(70),true);
  assert.deepEqual(await place(),read);
  assert.ok(await bottom()>800);
  assert.deepEqual(f.errors,[]);
});

test('selected text stays selected, and what was written meanwhile shows once it is let go',{timeout:30000},async t=>{
  const f=await open(t);
  await f.write('쓰고 있는 첫 문단');await f.page.waitForSelector(f.post);
  const select=(selector,from,to)=>f.page.$eval(selector,(e,from,to)=>{const walk=document.createTreeWalker(e,NodeFilter.SHOW_TEXT);const n=walk.nextNode();getSelection().setBaseAndExtent(n,from,n,to);},from,to);
  const selected=()=>f.page.evaluate(()=>getSelection().toString());
  await select(f.post+' .md p',0,5);assert.equal(await selected(),'쓰고 있는');
  await f.write('쓰고 있는 첫 문단이 길어집니다');await f.write('쓰고 있는 첫 문단이 길어지고 끝났습니다',true);
  assert.equal(await selected(),'쓰고 있는','the selection survives');
  await f.page.evaluate(()=>getSelection().removeAllRanges());await sleep(150);
  assert.match(await f.text(),/끝났습니다/);
  // A selection elsewhere holds nothing.
  await select('.thread-content [data-post="30"] .md p',0,3);const other=await selected();
  assert.ok(other);
  await f.write('쓰고 있는 첫 문단이 바뀌었습니다',true);
  assert.equal(await selected(),other);assert.match(await f.text(),/바뀌었습니다/);
});

test('code keeps its colors and finished blocks keep their elements while more is written',{timeout:30000},async t=>{
  const f=await open(t);
  await f.write(START);await f.page.waitForSelector(f.post+' pre');await sleep(200);
  const colors=await f.page.$$eval(f.post+' pre [class^=hljs]',n=>n.length);
  await f.page.evaluate(post=>{
    const root=document.querySelector(post);window.first=root.querySelector('.md p');window.pre=root.querySelector('pre');window.plain=0;
    // What each painted frame shows.
    const look=()=>{const pre=root.querySelector('pre');if(!pre||!pre.querySelector('[class^=hljs]'))window.plain++;requestAnimationFrame(look);};look();
  },f.post);
  let text=START;
  for(let i=0;i<8;i++)await f.write(text+=`const line${i} = second(${i});\n`);
  text+='```\n\n| 이름 | 값 |\n|---|---|\n';
  for(let i=0;i<5;i++){await f.write(text+=`| 줄 ${i} | ${i} |\n`);if(!i)await f.page.waitForSelector(f.post+' table').then(()=>f.page.evaluate(post=>{window.table=document.querySelector(post+' table');},f.post));}
  await f.write(text,true);
  const kept=await f.page.evaluate(post=>{const root=document.querySelector(post);return {first:window.first===root.querySelector('.md p'),pre:window.pre===root.querySelector('pre'),table:window.table===root.querySelector('table'),rows:root.querySelectorAll('tbody tr').length,plain:window.plain};},f.post);
  assert.ok(colors>0);
  assert.deepEqual(kept,{first:true,pre:true,table:true,rows:5,plain:0});
});
