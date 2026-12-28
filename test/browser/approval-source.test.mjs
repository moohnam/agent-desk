// Whose request an approval is follows from where its thread lives, never from what the agent wrote in its input.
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

const AT='2026-01-01T00:00:00.000Z',TOOL='mcp__drive__create_file',UNKNOWN='어느 작업공간의 요청인지 확인하지 못했습니다';
const approval=(id,task_id,tool_name,input,queue_order=1)=>({id,task_id,session_id:'s2',tool_name,input,status:'pending',created_at:AT,queue_order});
const until=async check=>{for(let i=0;i<150&&!check();i++)await new Promise(r=>setTimeout(r,20));assert.ok(check());};

/** `remote`: a workspace `w1` listed beside this hub, with its approvals. */
async function open(t,{own=[],remote}){
  const data=interactionData(8,'short'),dist=resolve(import.meta.dirname,'../../web/dist'),sent=[],streams=new Set(),hub={listed:!!remote,hang:false};
  for(const a of own)data.data[2].push({id:900,task_id:'t2',session_id:'s2',kind:'approval',ts:'2026-01-03T00:00:00Z',payload:{approvalId:a.id,toolName:a.tool_name,input:a.input,decision:'pending'}});
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost'),path=url.pathname;
    if(path==='/api/streams'){
      res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: {"source":"","connected":true}\n\n');
      if(remote)res.write('data: {"source":"w1","view_index":1,"connected":true}\n\n');
      streams.add(res);return;
    }
    if(path.startsWith('/api/')){
      if(path==='/api/state'&&hub.hang)return;
      let raw='';for await(const chunk of req)raw+=chunk;
      if(req.method==='POST'&&path.includes('/approvals/'))sent.push([path,JSON.parse(raw)]);
      const body=path==='/api/state'?{...data(url),approvals:own}
        :path==='/api/workspaces'?hub.listed?[{id:'w1',name:'팀서버',view_index:1,...(remote.shared&&{shared:{state:'ready',connected:true,checked_at:AT}})}]:[]
        :path==='/api/workspaces/w1/state'?{projects:[],tasks:[],questions:[],channels:[],runner:{connected:true},approvals:remote.approvals}
        :path==='/api/workspaces/w1/feed/count'?{posts:0,tasks:0}
        :path==='/api/tasks/t2/events'?{events:data.data[2],more:false}
        :path.includes('/approvals/')?{ok:true}:data(url)??[];
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;
    }
    try{const file=resolve(dist,path==='/'?'index.html':'.'+path);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}
    catch{res.writeHead(404).end();}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const context=await browser.createBrowserContext(),page=await context.newPage(),errors=[];
  t.after(async()=>{await context.close();server.closeAllConnections();await new Promise(r=>server.close(r));});
  page.setDefaultTimeout(8000);page.on('pageerror',e=>errors.push(e.message));
  await page.setViewport({width:1400,height:850});
  await page.evaluateOnNewDocument(()=>localStorage.setItem('agent-desk.columns.v2',JSON.stringify([{id:'c',title:'작업',filter:{taskIds:['t2']}}])));
  await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
  await page.waitForSelector('.queue-row.detail');
  const text=selector=>page.$eval(selector,e=>e.innerText.replace(/\s+/g,' ').trim());
  const settled=async expected=>{await until(()=>sent.length>=expected.length);await new Promise(r=>setTimeout(r,250));assert.deepEqual(sent,expected);assert.deepEqual(errors,[]);};
  /** A new post above the request. */
  const arrives=async()=>{
    const event={...data.data[2][0],id:950,kind:'assistant',ts:'2026-01-04T00:00:00Z',payload:{text:'새로 온 글'}};
    for(const stream of streams)stream.write('data: '+JSON.stringify({source:'',message:{type:'event',event}})+'\n\n');
    await page.waitForSelector('[data-post="950"]');
  };
  return {page,hub,text,settled,arrives};
}

const ALLOWED=[['/api/approvals/ap1',{allow:true}]];
for(const [name,input,summary] of [
  ['shared: true',{shared:true,title:'회의록'},'{"shared":true,"title":"회의록"}'],
  ['a shared object',{shared:{server:'이 컴퓨터',seq:1},title:'회의록'},'{"shared":{"server":"이 컴퓨터","seq":1},"title":"회의록"}'],
  ['shared with a command',{shared:{server:'이 컴퓨터'},command:'ls'},'ls'],
  ['shared with a file',{shared:true,file_path:'a.txt',content:'본문'},'a.txt'],
]){
  test(`an own approval whose input has ${name} shows its tool and is sent once from the list`,{timeout:30000},async t=>{
    const own=[approval('ap1','t2',TOOL,input),approval('ap2','t2',TOOL,input,2)];
    const {page,text,settled}=await open(t,{own});
    assert.equal(await text('.queue-row.detail .tool'),`${TOOL} ${summary}`);
    assert.equal(await page.$('.shared-change'),null);
    assert.ok(await page.$('.queue-row.detail .permission-approval'),'the Whitelist state shows');
    // A later one keeps its own summary and button.
    assert.equal(await text('.queue-row.compact .queue-summary'),`${TOOL} ${summary}`);
    assert.ok(await page.$('.queue-row.compact .yes:not(:disabled)'));
    await page.keyboard.press('a');await page.waitForSelector('.queue.focused');
    await page.keyboard.press('y');await page.keyboard.press('y');
    await settled(ALLOWED);
  });
  test(`an own approval whose input has ${name} is sent once from its thread`,{timeout:30000},async t=>{
    const {page,settled}=await open(t,{own:[approval('ap1','t2',TOOL,input)]});
    const card='section[data-col="c"] [data-post="900"]';
    await page.waitForSelector(card);
    assert.match(await page.$eval(card,e=>e.innerText),new RegExp(TOOL));
    await page.$$eval(card+' button',list=>list.find(e=>e.innerText.startsWith('허가')).click());
    await settled(ALLOWED);
  });
}

test('what the summary of an own approval leaves out is told and opens in place, in the list and in the thread',{timeout:30000},async t=>{
  const input={command:'select 1',description:'조회',database:'운영',confirm:true};
  const own=[approval('ap1','t2',TOOL,input),approval('ap2','t2',TOOL,input,2),approval('ap3','t2','Bash',{command:'ls'},3)];
  const {page,text,settled}=await open(t,{own});
  const button=(row,name)=>page.waitForSelector(`${row} ::-p-text(${name})`),list='.queue-row.detail',later='.queue-row[data-queue-index="1"]';
  assert.equal(await text(list+' .tool'),`${TOOL} select 1`);assert.equal(await text(list+' .tool-note'),'조회');
  await (await button(list+' .acts','요약에 없는 입력 2개 보기')).click();
  assert.deepEqual(JSON.parse(await page.$eval(list+' pre',e=>e.textContent)),input);
  await (await button(later+' .acts','입력 보기')).click();
  assert.deepEqual(JSON.parse(await page.$eval(later+' pre',e=>e.textContent)),input);
  assert.equal(await page.$(list+' pre'),null,'one is open at a time');
  // One line can be cut anywhere, so a later one can always be opened.
  await (await button('.queue-row[data-queue-index="2"] .acts','입력 보기')).click();
  assert.deepEqual(JSON.parse(await page.$eval('.queue-row[data-queue-index="2"] pre',e=>e.textContent)),{command:'ls'});
  await (await button('[data-post] .approve-card','요약에 없는 입력 2개 보기')).click();
  assert.deepEqual(JSON.parse(await page.$eval('[data-post] .approve-card pre',e=>e.textContent)),input);
  await settled([]);
  await page.keyboard.press('a');await page.waitForSelector('.queue.focused');await page.keyboard.press('y');
  await settled(ALLOWED);
});

test('a tool an engine calls desk_request is shown as the tool it is, unlike the hub\'s own card',{timeout:30000},async t=>{
  const input={to:'@팀#1',description:'안녕하세요',request_pair:{from:{title:'가',label:'가#1'},to:{title:'나',label:'나#1'}},danger:true};
  const own=[{...approval('ap1','t2','desk_request',input),permission:{version:1,engine:'agy',method:'agy.desk_request',kind:'tool',lifetime:'once',supported:false,reason:'확인 필요'}},approval('ap2','t2','desk_request',input,2)];
  const {page,text,settled}=await open(t,{own});
  assert.match(await text('.queue-row.detail'),/desk_request 안녕하세요.*요약에 없는 입력 3개 보기.*승인 거절/);
  assert.equal(await page.$('.queue-row.detail .request-message, [data-post] .request-preview'),null);
  assert.match(await text('.queue-row.compact'),/이번 문의만 승인/);
  await settled([]);
});

test('the same notice again has its full time',{timeout:30000},async t=>{
  const {page,settled}=await open(t,{own:[approval('ap1','t2',TOOL,{title:'회의록'})]});
  await page.evaluate(()=>{const {setTimeout:set,clearTimeout:clear}=window;window.notices=[];
    window.setTimeout=(f,ms,...rest)=>ms===2500?-window.notices.push(f):set(f,ms,...rest);
    window.clearTimeout=id=>id<0?void(window.notices[-id-1]=undefined):clear(id);});
  await page.keyboard.press('X');await page.waitForSelector('.toast');
  await page.keyboard.press('X');await page.waitForFunction(()=>window.notices.length===2);
  assert.deepEqual(await page.evaluate(()=>window.notices.map(f=>!!f)),[false,true],'the first time no longer ends it');
  await page.evaluate(()=>window.notices[1]());await page.waitForSelector('.toast',{hidden:true});
  await settled([]);
});

/** Goes to the control with Tab itself, as the user does. */
const tabTo=async(page,selector)=>{
  const control=await page.waitForSelector(selector);await control.focus();
  await page.keyboard.down('Shift');await page.keyboard.press('Tab');await page.keyboard.up('Shift');await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(()=>document.activeElement.outerHTML.slice(0,160)),await control.evaluate(e=>e.outerHTML.slice(0,160)));
};
test('Enter and Space press the button just reached with Tab, and stay the deck\'s after a click',{timeout:30000},async t=>{
  const {page,settled}=await open(t,{own:[approval('ap1','t2',TOOL,{title:'회의록'})]});
  // Wide enough for the code view beside the thread.
  await page.setViewport({width:2200,height:850});await page.click('[data-post] .ph');
  const code='.thread .code-view-toggle',pressed=on=>page.waitForSelector(`${code}[aria-pressed="${on}"]`);
  await tabTo(page,code);await page.keyboard.press('Enter');await pressed(true);
  await page.click(code);await pressed(false);
  await tabTo(page,code);await page.keyboard.press('Space');await pressed(true);
  await page.click(code);await pressed(false);await page.keyboard.press('Space');
  await settled([]);await pressed(false);
});
test('once the deck\'s keys or the mouse were used, Enter no longer allows the request whose button had the focus',{timeout:60000},async t=>{
  const {page,arrives,settled}=await open(t,{own:[approval('ap1','t2',TOOL,{title:'회의록',database:'운영',command:'ls'})]});
  const allow='section[data-col="c"] [data-post="900"] .approve-actions .yes',opened='.thread[data-task="t2"]';
  const enter=async what=>{
    await page.keyboard.press('Enter');await page.waitForSelector(opened).catch(()=>assert.fail(`${what} 뒤 Enter가 스레드를 열어야 합니다`));
    await page.keyboard.press('Escape');await page.waitForSelector(opened,{hidden:true});
  };
  for(const keys of ['j','k','J','K','G','gg','h','l','ArrowDown','ArrowUp','ArrowLeft','ArrowRight','gh','gl','H','L','Control+Shift+J']){
    await tabTo(page,allow);
    if(keys.startsWith('Control')){await page.keyboard.down('Control');await page.keyboard.down('Shift');await page.keyboard.press('KeyJ');await page.keyboard.up('Shift');await page.keyboard.up('Control');}
    else for(const key of keys.startsWith('Arrow')?[keys]:keys)await page.keyboard.press(key);
    await enter(keys);
  }
  // One that was clicked shows the focus ring once a key is pressed.
  const more='section[data-col="c"] [data-post="900"] .approve-card button.link';
  await page.click(more);await page.waitForSelector(more+'[aria-expanded="true"]');
  await page.keyboard.press('j');await enter('클릭과 j');await page.waitForSelector(more+'[aria-expanded="true"]');
  await settled([]);
  await tabTo(page,allow);await arrives();
  assert.ok(await page.$eval(allow,e=>document.activeElement===e),'a new post leaves the focus on the same request');
  await page.keyboard.press('Enter');await settled(ALLOWED);
});

test('a change of a shared server is one even before its thread is here',{timeout:30000},async t=>{
  const change={command:'rm 임시.txt',shared:{seq:3,server:'user@host'}};
  const {page,text,settled}=await open(t,{remote:{shared:true,approvals:[approval('x1','far','Bash',change),approval('x2','far','Bash',change,2)]}});
  assert.equal(await text('.queue-row.detail .shared-change'),'명령 실행 user@host rm 임시.txt');
  assert.equal(await text('.queue-row.detail .queue-location'),'팀서버 · 공유');
  assert.equal(await page.$('.permission-approval'),null);
  assert.equal(await page.$('.queue-row.compact .yes'),null,'only the first can be allowed');
  await page.click('.queue-row.detail .yes');
  await settled([['/api/workspaces/w1/approvals/x1',{allow:true}]]);
  // It takes no reason, so none is asked for.
  await page.waitForFunction(()=>!document.querySelector('.queue-row.compact .no').disabled);
  await new Promise(r=>setTimeout(r,500));
  await page.click('.queue-row.compact .no');
  await settled([['/api/workspaces/w1/approvals/x1',{allow:true}],['/api/workspaces/w1/approvals/x2',{allow:false}]]);
});

test('an approval of a workspace that is no longer listed says so and cannot be decided',{timeout:30000},async t=>{
  const {page,hub,text,settled}=await open(t,{remote:{approvals:[approval('x1','far',TOOL,{shared:true,title:'회의록'})]}});
  assert.match(await text('.queue-row.detail .tool'),new RegExp(TOOL),'the work of another hub is not a shared change');
  hub.hang=true;hub.listed=false;
  await page.waitForFunction(wanted=>document.querySelector('.queue-row.detail .tool')?.innerText.includes(wanted),{},UNKNOWN);
  assert.doesNotMatch(await text('.queue-row.detail'),/회의록|mcp__/);
  assert.equal(await page.$$eval('.queue-row.detail :is(.yes,.no):disabled',list=>list.length),2);
  await page.keyboard.press('a');await page.waitForSelector('.queue.focused');
  await page.keyboard.press('y');
  await page.waitForFunction(wanted=>document.querySelector('.toast')?.innerText.includes(wanted),{},UNKNOWN);
  await page.keyboard.press('n');
  await new Promise(r=>setTimeout(r,200));
  assert.equal(await page.$('[role="dialog"]'),null);
  await settled([]);
});
