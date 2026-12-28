import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {extname,resolve,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {SCHEDULE_SESSION_CHANGED} from '../../shared/scheduled-reply.ts';
import {interactionData} from '../../perf-bench/interaction-data.mjs';

// A reply whose answer is slow, while its thread is left and opened again.
const dist=resolve(import.meta.dirname,'../../web/dist');
const types={'.html':'text/html','.js':'text/javascript','.css':'text/css'};
const field='.reply-box :is(textarea,[data-desk-input])',button='.reply-box .btn.primary',tag='#later {+5m} ';
let browser;
before(async()=>{browser=await puppeteer.launch({headless:true,pipe:true,executablePath:process.env.CHROME_BIN??
  (process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome')});});
after(async()=>{
  const {stdio}=browser.process();
  // Chrome's updater outlives it with its output pipes open, which would keep this process waiting.
  try{await browser.close();}finally{for(const stream of stdio)stream?.destroy();}
});

/** `t0` and `t1` of this hub, or of another one. Nothing sent is answered before the test says so. */
async function desk(t,{mode='emacs',phone=false,remote=false,detached=false,question=false}={}){
  const data=interactionData(4,'short'),sent=[],prefix=remote?'w:peer:':'';
  if(question)Object.assign(data.data[0].at(-1),{kind:'assistant',payload:{text:'어떻게 할까요?',questions:[{title:'방향',options:[]}]}});
  const json=(res,body,status=200)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(body));
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost'),far=url.pathname.startsWith('/api/workspaces/peer/');
    if(far)url.pathname=url.pathname.replace('/api/workspaces/peer/','/api/');
    const path=url.pathname;
    if(path==='/api/streams')return void res.writeHead(200,{'content-type':'text/event-stream'}).write('data: {"source":"","connected":true}\n\n'+(remote?'data: {"source":"peer","connected":true}\n\n':''));
    if(req.method==='POST'&&path==='/api/uploads'){for await(const _ of req);return json(res,{path:`/fixture/uploads/${Date.now()}.png`},201);}
    if(req.method==='POST'&&/\/(messages|scheduled-replies|async-answers|send)$/.test(path)){
      let raw='';for await(const chunk of req)raw+=chunk;
      const queued_id='q'+sent.length;
      sent.push({path,far,operation:req.headers['x-desk-operation-id'],text:raw&&JSON.parse(raw).text,at:raw&&JSON.parse(raw).scheduled_at,answer:(status=200,error='지금은 보낼 수 없습니다')=>json(res,status===200?{ok:true,task_id:path.split('/')[3],queued_id}:{error},status)});
      return;
    }
    if(path.startsWith('/api/')){
      let body=data(url)??[];
      if(path==='/api/workspaces')body=remote?[{id:'peer',name:'다른 허브',url:'http://peer',workspace_id:'owner',pending:0,view_index:1}]:[];
      else if(remote&&!far&&path==='/api/state')body={...body,projects:[],tasks:[]};
      else if(remote&&!far&&path==='/api/feed')body=[];
      else if(path==='/api/state')body={...body,tasks:body.tasks.map((task,i)=>({...task,source:'app',status:'running',runner_id:'local',queued:[],
        ...(question&&!i&&{busy:true,pending_asks:[{event_id:data.data[0].at(-1).id,text:'질문',ts:task.created_at}]})}))};
      else if(path.endsWith('/events'))body={events:data.data[Number(path.split('/')[3].slice(1))],more:false};
      return json(res,body);
    }
    try{
      const file=resolve(dist,path==='/'?'index.html':'.'+path);if(!file.startsWith(dist+sep))throw Error();
      res.writeHead(200,{'content-type':types[extname(file)]??'application/octet-stream'}).end(await readFile(file));
    }catch{res.writeHead(404).end();}
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  const context=await browser.createBrowserContext(),errors=[],origin=`http://127.0.0.1:${server.address().port}`;
  t.after(async()=>{await context.close();server.closeAllConnections();await new Promise(done=>server.close(done));});
  const window=async({detached=false}={})=>{
    const page=await context.newPage();
    page.setDefaultTimeout(7000);page.on('pageerror',e=>errors.push(e.message));
    await page.setViewport(phone?{width:390,height:800,isMobile:true,hasTouch:true}:{width:1440,height:900});
    await page.evaluateOnNewDocument((mode,taskId)=>{
      localStorage.setItem('agent-desk.editor-mode',mode);localStorage.setItem('agent-desk.composeOpen','0');
      if(taskId){
        window.__AGENT_DESK_WINDOWS__={detach:async()=>{},openMain:async()=>{},sync:async()=>{},close:async()=>{}};
        window.__AGENT_DESK_THREAD_WINDOW__={taskId};
      }
      // The wait for an answer ends when the test says so.
      const set=window.setTimeout;window.waits=[];
      window.setTimeout=(f,ms,...rest)=>ms===30_000?(window.waits.push(f),0):set(f,ms,...rest);
    },mode,detached?prefix+'t0':null);
    await page.goto(origin,{waitUntil:'domcontentloaded'});
    return page;
  };
  const page=await window({detached});
  const value=(on=page)=>on.$eval(field,e=>e.tagName==='TEXTAREA'?e.value:[...e.querySelectorAll('.cm-line')].map(line=>line.textContent).join('\n'));
  const d={page,sent,errors,window,value,
    until:async(done,what)=>{const end=Date.now()+7000;while(!await done()){if(Date.now()>end)assert.fail(what??String(done));await new Promise(r=>setTimeout(r,20));}},
    // Only the thread's own box counts: the one left may still be there for a moment.
    show:async(task='t0')=>{
      await page.evaluate(task=>dispatchEvent(new CustomEvent('desk-notification-open',{detail:{task}})),remote?'workspace:peer:'+task:task);
      await page.waitForSelector(`.reply-box[data-answer-task="${prefix+task}"]`);await page.waitForSelector(field);
    },
    write:async text=>{
      await page.focus(field);
      if(mode==='vim'&&/일반|명령|노멀/.test(await page.$eval('.reply-box .editor-mode',e=>e.textContent)))await page.keyboard.press('A');
      await page.keyboard.type(text);
      if(mode==='vim')await page.keyboard.press('Escape');
    },
    press:async(on=page)=>{await on.focus(field);await on.keyboard.down('Control');await on.keyboard.press('Enter');await on.keyboard.up('Control');},
    off:(on=page)=>on.$eval(button,e=>e.disabled),
    reads:async(wanted,on=page)=>d.until(async()=>await value(on)===wanted,`입력란이 ${JSON.stringify(wanted)}이어야 합니다: ${JSON.stringify(await value(on))}`),
    warned:()=>page.$$eval('.reply-box .reply-note',list=>list.some(e=>e.textContent.includes('이미 전송됐을 수 있으니'))),
    toast:wanted=>page.waitForFunction(wanted=>document.querySelector('.toast')?.textContent.includes(wanted),{polling:50},wanted),
    expire:()=>page.evaluate(()=>{window.waits.splice(0).forEach(f=>f());}),
    paste:(text='',on=page)=>on.$eval(field,(e,text)=>{
      const clipboardData=new DataTransfer();if(text)clipboardData.setData('text/plain',text);
      clipboardData.items.add(new File([new Uint8Array([137,80,78,71])],'shot.png',{type:'image/png'}));
      e.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData}));
    },text),
    settled:()=>new Promise(r=>setTimeout(r,150)),
  };
  if(detached)await page.waitForSelector(field);else{await page.waitForSelector('[data-post]');await d.show();}
  return d;
}
/** Times are counted in whole seconds. */
const nextSecond=()=>new Promise(r=>setTimeout(r,1100));
/** Sends and waits for the request. */
const send=async(d,text)=>{
  const {length}=d.sent;
  if(text)await d.write(text);
  await d.page.click(button);await d.until(()=>d.sent.length===length+1,'보낸 요청이 없습니다');
  return d.sent[length];
};
const away=async d=>{await d.show('t1');await d.show('t0');};
/** Whatever is pressed, nothing more goes out. */
const once=async(d,count=1)=>{
  await d.page.$eval(button,e=>e.click());await d.press();await d.settled();
  assert.equal(d.sent.length,count);assert.deepEqual(d.errors,[]);
};
const kinds=[['답장',{}],['Vim 모드의 답장',{mode:'vim'}],['휴대폰의 답장',{phone:true}],['다른 허브의 답장',{remote:true}],['예약',{},tag]];

test('1. 스레드를 옮기지 않으면 보내는 동안 꺼져 있고 한 번만 전송된다',{timeout:30_000},async t=>{
  const d=await desk(t),first=await send(d,'확인해 주세요');
  assert.equal(await d.off(),true);await once(d);
  first.answer();await d.reads('');await once(d);
});
for(const [name,options,before=''] of kinds){
  test(`2. ${name}: 돌아온 뒤 응답이 오면 돌아온 입력란도 비운다`,{timeout:30_000},async t=>{
    const d=await desk(t,options),first=await send(d,before+'확인해 주세요');
    assert.equal(first.path.endsWith(before?'/scheduled-replies':'/messages'),true);assert.equal(first.far,!!options.remote);
    await away(d);assert.equal(await d.value(),before+'확인해 주세요');
    first.answer();await d.reads('');await once(d);
    // The box is as good as new.
    const next=await send(d,'이어서');assert.match(next.text,/이어서/);next.answer();await d.reads('');
  });
  test(`3. ${name}: 돌아와서 응답 전에 다시 눌러도 한 번만 전송된다`,{timeout:30_000},async t=>{
    const d=await desk(t,options),first=await send(d,before+'확인해 주세요');
    await away(d);assert.equal(await d.off(),true);await once(d);
    first.answer();await d.reads('');await once(d);
  });
}
test('4. 다른 스레드에 있을 때 응답이 오면 돌아왔을 때 비어 있고, 그 스레드의 글은 그대로다',{timeout:30_000},async t=>{
  const d=await desk(t),first=await send(d,'확인해 주세요');
  await d.show('t1');await d.write('다른 글');assert.equal(await d.off(),false);
  first.answer();await d.settled();assert.equal(await d.value(),'다른 글');
  await d.show('t0');await d.reads('');await once(d);
});
test('5. 돌아와 덧붙인 글은 응답이 와도 남는다',{timeout:30_000},async t=>{
  const d=await desk(t),first=await send(d,'확인해 주세요');
  await away(d);await d.page.focus(field);await d.page.keyboard.press('End');await d.write(' 추가');
  first.answer();await d.until(async()=>!await d.off(),'버튼이 풀려야 합니다');
  assert.equal(await d.value(),'확인해 주세요 추가');assert.deepEqual(d.errors,[]);
});
test('6. 예약은 옮겼다 돌아온 뒤 다시 눌러도 한 번만 접수된다',{timeout:30_000},async t=>{
  const d=await desk(t),first=await send(d,tag+'확인해 주세요');
  await away(d);await once(d);first.answer();await d.reads('');await once(d);
  assert.equal(first.path,'/api/tasks/t0/scheduled-replies');
});

test('질문에 답한 글도 돌아온 입력란에서 비워, 일반 메시지로 다시 보내지 않는다',{timeout:30_000},async t=>{
  const d=await desk(t,{question:true});
  const ask='.thread .ask-card .link';await d.page.waitForSelector(ask);await d.page.click(ask);
  await d.page.waitForFunction(b=>document.querySelector(b)?.textContent.includes('답변')||document.querySelector(b)?.ariaLabel?.includes('답변'),{},button);
  const first=await send(d,'이대로 진행');assert.match(first.path,/async-answers$/);
  await away(d);assert.equal(await d.off(),true);
  first.answer();await d.reads('');await once(d);
});
test('이미지를 붙여 보낸 뒤 돌아와도 한 번만 전송되고, 응답 뒤 새로 붙인 이미지는 남는다',{timeout:30_000},async t=>{
  const d=await desk(t),ready=()=>d.page.waitForFunction(button=>document.querySelector('.image-attachments')&&!document.querySelector(button).disabled,{},button);
  await d.page.focus(field);await d.paste('이미지 설명');await ready();
  const first=await send(d);assert.match(first.text,/첨부 이미지/);
  await away(d);assert.equal(await d.off(),true);
  // Nothing joins what is being sent.
  await d.paste();await d.settled();
  first.answer();await d.reads('');await d.page.waitForSelector('.image-attachments',{hidden:true});await once(d);
  await d.paste();await ready();
  assert.equal(d.sent.length,1);
});
test('이미지만 보낸 동안 돌아와 새로 쓴 글은 남는다',{timeout:30_000},async t=>{
  const d=await desk(t);
  await d.page.focus(field);await d.paste();
  await d.page.waitForFunction(button=>document.querySelector('.image-attachments')&&!document.querySelector(button).disabled,{},button);
  const first=await send(d);await away(d);await d.write('새로 쓴 글');
  first.answer();await d.page.waitForSelector('.image-attachments',{hidden:true});await d.settled();
  assert.equal(await d.value(),'새로 쓴 글');assert.equal(await d.off(),false);
});
for(const mode of ['emacs','vim'])test(`전송 단축키를 다시 누르면 바로 보내고, 이어지는 글도 바로 보낼 수 있다 (${mode})`,{timeout:30_000},async t=>{
  const d=await desk(t,{mode});
  // Pressed again after the answer, and before it.
  await d.write('첫 글');await d.press();await d.until(()=>d.sent.length===1);d.sent[0].answer();await d.reads('');
  await d.press();await d.until(()=>d.sent.length===2);assert.equal(d.sent[1].path,'/api/tasks/t0/queue/q0/send');d.sent[1].answer();
  await d.settled();
  await d.write('둘째 글');await d.press();await d.until(()=>d.sent.length===3);
  await d.press();await d.settled();assert.equal(d.sent.length,3);
  d.sent[2].answer();await d.until(()=>d.sent.length===4);assert.equal(d.sent[3].path,'/api/tasks/t0/queue/q2/send');d.sent[3].answer();
  await d.reads('');await d.write('셋째 글');await d.press();await d.until(()=>d.sent.length===5);assert.equal(d.sent[4].text,'셋째 글');
  assert.deepEqual(d.errors,[]);
});
test('전송이 실패하면 돌아온 입력란에 글이 남고 다시 보낼 수 있다',{timeout:30_000},async t=>{
  const d=await desk(t),first=await send(d,'확인해 주세요');
  await away(d);first.answer(503);await d.until(async()=>!await d.off(),'버튼이 풀려야 합니다');
  assert.equal(await d.value(),'확인해 주세요');assert.equal(await d.warned(),false);
  (await send(d)).answer();await d.reads('');assert.equal(d.sent.length,2);
});
test('오래 걸린 응답이 실패로 끝나면 글을 남기고, 보냈을 수 있다는 안내는 거둔다',{timeout:30_000},async t=>{
  const d=await desk(t),first=await send(d,'확인해 주세요');
  await d.expire();await d.until(()=>d.warned());
  first.answer(503);await d.until(async()=>!await d.warned(),'안내가 없어져야 합니다');
  assert.equal(await d.value(),'확인해 주세요');assert.equal(await d.off(),false);
});
for(const [name,options] of [['답장',{}],['분리한 창의 답장',{detached:true}]])test(`${name}: 응답이 오래 없으면 알리고 풀어 주며, 늦은 응답이 오면 비운다`,{timeout:30_000},async t=>{
  const d=await desk(t,options),first=await send(d,'확인해 주세요');
  assert.equal(await d.off(),true);await d.expire();
  await d.until(async()=>!await d.off(),'버튼이 풀려야 합니다');assert.equal(await d.warned(),true);
  if(!options.detached){await away(d);assert.equal(await d.warned(),true);assert.equal(await d.off(),false);}
  first.answer();await d.reads('');assert.equal(await d.warned(),false);
  // And when the answer never comes, both the button and the shortcut send again.
  await d.write('둘째 글');await d.press();await d.until(()=>d.sent.length===2);await d.expire();await d.until(()=>d.warned());
  await d.press();await d.until(()=>d.sent.length===3,'단축키로 다시 보내야 합니다');
  assert.equal(d.sent[2].text,'둘째 글');d.sent[2].answer();await d.reads('');
  await d.write('셋째 글');d.sent[1].answer();await d.settled();
  assert.equal(await d.value(),'셋째 글');assert.deepEqual(d.errors,[]);
});
test('분리한 창에서 보내면 한 번만 전송되고, 다른 창에 열린 같은 글도 비워진다',{timeout:30_000},async t=>{
  const d=await desk(t),child=await d.window({detached:true});
  // A window behind draws late: it is ready before it goes there.
  await child.waitForSelector(field);
  await d.page.bringToFront();await d.write('확인해 주세요');await d.reads('확인해 주세요',child);
  await child.bringToFront();await child.click(button);await d.until(()=>d.sent.length===1);
  assert.equal(await d.off(child),true);await d.press(child);await d.settled();assert.equal(d.sent.length,1);
  d.sent[0].answer();await d.reads('',child);await d.reads('');
  assert.deepEqual(d.errors,[]);
});

test('응답 전에 고쳤다 되돌리거나 이미지를 더해도, 이미 보낸 글은 비우고 새 이미지만 남긴다',{timeout:30_000},async t=>{
  const d=await desk(t),first=await send(d,'확인해 주세요');
  await d.write('!');await d.page.keyboard.press('Backspace');await d.reads('확인해 주세요');
  first.answer();await d.reads('');
  const second=await send(d,'둘째 글');await d.expire();await d.until(()=>d.warned());
  await d.page.focus(field);await d.paste();await d.page.waitForSelector('.image-attachments');
  second.answer();await d.reads('');assert.ok(await d.page.$('.image-attachments'));
  assert.deepEqual(d.errors,[]);
});
test('응답을 모르는 글을 다시 보내다 실패해도 앞 글이 전송됐을 수 있다는 안내는 남고, 다른 스레드에서는 어느 스레드인지 알린다',{timeout:30_000},async t=>{
  const d=await desk(t),first=await send(d,'확인해 주세요');
  await d.show('t1');await d.expire();
  const title=await d.page.evaluate(async()=>(await (await fetch('/api/state')).json()).tasks.find(task=>task.id==='t0').title);
  await d.toast(title.slice(0,40));await d.show('t0');await d.until(()=>d.warned());
  const second=await send(d);assert.equal(await d.warned(),false);
  second.answer(503);await d.until(async()=>!await d.off(),'버튼이 풀려야 합니다');assert.equal(await d.warned(),true);
  // The one sent last arrives: nothing before it is waited for.
  (await send(d)).answer();await d.reads('');await d.write('새 글');assert.equal(await d.warned(),false);
  first.answer();await d.settled();assert.equal(await d.value(),'새 글');assert.deepEqual(d.errors,[]);
});
test('질문의 답에 응답이 없으면 다시 보내라고 하지 않고 버튼도 꺼 둔다',{timeout:30_000},async t=>{
  const d=await desk(t,{question:true}),ask='.thread .ask-card .link';await d.page.waitForSelector(ask);await d.page.click(ask);
  await d.page.waitForSelector('.reply-box .reply-note');
  const first=await send(d,'이대로 진행');await d.expire();await d.until(()=>d.warned());
  assert.match(await d.page.$$eval('.reply-box .reply-note',list=>list.map(e=>e.textContent).join()),/응답이 오기 전에는 이 질문에 다시 답할 수 없습니다/);
  assert.equal(await d.off(),true);first.answer(503);
  await d.until(async()=>!await d.off(),'버튼이 풀려야 합니다');assert.equal(await d.warned(),false);
  (await send(d)).answer();await d.reads('');assert.deepEqual(d.errors,[]);
});
test('응답을 모르는 예약은 스레드를 옮기거나 고쳤다 되돌린 뒤 다시 보내도 같은 요청이고, 다른 글은 새 요청이다',{timeout:30_000},async t=>{
  const d=await desk(t),first=await send(d,tag+'확인해 주세요');
  await d.expire();await d.until(()=>d.warned());await away(d);
  await d.page.focus(field);await d.page.keyboard.press('End');await d.write('!');await d.page.keyboard.press('Backspace');await d.reads(tag+'확인해 주세요');
  const second=await send(d);assert.ok(first.operation);assert.equal(second.operation,first.operation);second.answer(503);
  await d.until(async()=>!await d.off(),'버튼이 풀려야 합니다');
  await d.page.focus(field);await d.page.keyboard.press('End');await d.write('!');
  const other=await send(d);assert.notEqual(other.operation,first.operation);other.answer();await d.reads('');
  assert.deepEqual(d.errors,[]);
});
test('한 창에서 보내는 동안 다른 창에서 고친 글은 남고, 눌러도 두 번 전송되지 않으며, 같은 글을 이어 보낼 수는 있다',{timeout:30_000},async t=>{
  const d=await desk(t),child=await d.window({detached:true});await child.waitForSelector(field);
  await d.page.bringToFront();const first=await send(d,'계속');await d.reads('계속',child);
  await child.bringToFront();await child.click(button);
  await child.waitForFunction(()=>document.body.innerText.includes('다른 창에서 이 스레드에 전송하는 중입니다'),{polling:50});
  assert.equal(d.sent.length,1);
  // Written right before the answer, and not saved yet.
  await child.focus(field);await child.keyboard.press('End');await child.keyboard.type(' 더');first.answer();
  await d.until(async()=>!await d.off(),'버튼이 풀려야 합니다');await d.reads('계속 더');await d.reads('계속 더',child);
  await child.click(button);await d.until(()=>d.sent.length===2);d.sent[1].answer();await d.reads('',child);await d.reads('');
  for(const count of [3,4]){
    await child.focus(field);await child.keyboard.type('계속');await child.click(button);
    await d.until(()=>d.sent.length===count);d.sent[count-1].answer();await d.reads('',child);
  }
  assert.deepEqual(d.errors,[]);
});
test('확실히 거절된 예약은 다시 보내면 새 요청이고, 결과를 모르는 동안에는 같은 요청이다',{timeout:30_000},async t=>{
  const d=await desk(t),free=()=>d.until(async()=>!await d.off(),'버튼이 풀려야 합니다');
  const refused=await send(d,tag+'확인해 주세요');refused.answer(409);await free();await away(d);await nextSecond();
  const again=await send(d);assert.notEqual(again.operation,refused.operation);assert.notDeepEqual(again.at,refused.at);
  // No clear answer: it stays the same one, also when a later try of it is refused before the hub looked for it.
  again.answer(503);await free();
  await nextSecond();
  const third=await send(d);assert.equal(third.operation,again.operation);assert.deepEqual(third.at,again.at);
  third.answer(403);await free();
  const fourth=await send(d);assert.equal(fourth.operation,again.operation);
  // The hub looked and had none.
  fourth.answer(400);await free();
  const last=await send(d);assert.notEqual(last.operation,again.operation);last.answer();await d.reads('');assert.deepEqual(d.errors,[]);
});
test('다른 창이 전송 중이라 보내지 못한 예약은 나중에 누른 시각으로 보낸다',{timeout:30_000},async t=>{
  const d=await desk(t),child=await d.window({detached:true});await child.waitForSelector(field);
  await d.page.bringToFront();const first=await send(d,'먼저 보낸 글');await d.reads('먼저 보낸 글',child);
  await child.bringToFront();await child.focus(field);
  // Not by a key: Control+A goes to the start of the line on macOS, and selects all of the text elsewhere.
  await child.$eval(field,e=>e.setSelectionRange(0,0));await child.keyboard.type(tag);await d.reads(tag+'먼저 보낸 글',child);await d.until(async()=>!await d.off(child),'예약할 수 있어야 합니다');await child.click(button);
  await child.waitForFunction(()=>document.body.innerText.includes('다른 창에서 이 스레드에 전송하는 중입니다'),{polling:50});
  await nextSecond();
  const pressed=Date.now();first.answer();await d.until(async()=>!await d.off(),'버튼이 풀려야 합니다');
  await child.click(button);await d.until(()=>d.sent.length===2);
  const at=d.sent[1].at,time=Date.parse(typeof at==='string'?at:at.at??at.scheduled_at);assert.ok(time>=pressed+5*60_000,JSON.stringify(at));
  d.sent[1].answer();await d.reads('',child);assert.deepEqual(d.errors,[]);
});
test('다른 창이 이미 저장한 글을 이 창이 아직 모를 때 응답이 와도, 되살린 글이 입력란에 남는다',{timeout:30_000},async t=>{
  for(const back of [false,true]){
    const d=await desk(t),first=await send(d,'보낸 글');
    await d.until(()=>d.page.evaluate(()=>JSON.parse(localStorage[Object.keys(localStorage).find(k=>k.endsWith('drafts.v1'))]??'{}')['reply:t0']?.value.text==='보낸 글'),'쓴 글이 저장돼야 합니다');
    if(back)await away(d);
    // A window hears nothing of what it stores itself, as if the event was still on its way.
    await d.page.evaluate(()=>{const key=Object.keys(localStorage).find(k=>k.endsWith('drafts.v1')),all=JSON.parse(localStorage[key]);
      all['reply:t0']={...all['reply:t0'],value:{text:'보낸 글 더'},at:Date.now()};localStorage[key]=JSON.stringify(all);});
    first.answer();await d.reads('보낸 글 더');await d.settled();await d.settled();await d.reads('보낸 글 더');
    assert.equal(await d.page.evaluate(()=>JSON.parse(localStorage[Object.keys(localStorage).find(k=>k.endsWith('drafts.v1'))])['reply:t0']?.value.text),'보낸 글 더');
    assert.deepEqual(d.errors,[]);
  }
});
test('코드뷰 등에서 넣은 글을 보낸 뒤 고쳤다 되돌려도, 응답이 오면 비운다',{timeout:30_000},async t=>{
  const d=await desk(t);
  await d.page.evaluate(()=>{const key=(Object.keys(localStorage).find(k=>k.endsWith('editor-mode'))).replace('editor-mode','drafts.v1');
    localStorage[key]=JSON.stringify({'reply:t0':{taskId:'t0',value:{text:'넣은 글',pick:null},at:Date.now()}});});
  await d.page.reload({waitUntil:'domcontentloaded'});await d.page.waitForSelector('[data-post]');await d.show();await d.reads('넣은 글');
  const first=await send(d);await d.page.focus(field);await d.page.keyboard.press('End');await d.write('!');await d.page.keyboard.press('Backspace');await d.reads('넣은 글');
  first.answer();await d.reads('');assert.deepEqual(d.errors,[]);
});
test('결과를 모르던 예약도 세션이 바뀌었다는 거절을 받으면 새 요청으로 보내고, 다른 409는 같은 요청으로 남긴다',{timeout:30_000},async t=>{
  const d=await desk(t),free=()=>d.until(async()=>!await d.off(),'버튼이 풀려야 합니다');
  const first=await send(d,tag+'확인해 주세요');first.answer(503);await free();
  const second=await send(d);assert.equal(second.operation,first.operation);second.answer(409,'같은 명령 ID의 내용이 바뀌었습니다');await free();
  const third=await send(d);assert.equal(third.operation,first.operation);third.answer(409,SCHEDULE_SESSION_CHANGED);await free();
  await nextSecond();
  const last=await send(d);assert.notEqual(last.operation,first.operation);assert.notDeepEqual(last.at,first.at);
  last.answer();await d.reads('');assert.deepEqual(d.errors,[]);
});
test('한 창의 전송이 끝나기 직전에 다른 창에서 붙인 이미지는 두 창에 남고, 보낸 이미지는 되살아나지 않는다',{timeout:30_000},async t=>{
  const d=await desk(t),child=await d.window({detached:true});await child.waitForSelector(field);
  // The list itself opens only in the window in front.
  const listed=on=>d.until(()=>on.evaluate(()=>document.querySelector('.reply-box [title="첨부 이미지 목록"]')?.ariaLabel==='첨부 이미지 1개'),'이미지가 하나여야 합니다');
  const saved=()=>d.page.evaluate(()=>JSON.parse(localStorage[Object.keys(localStorage).find(k=>k.endsWith('drafts.v1'))]??'{}')['images:reply:t0']?.value.map(image=>image.path)??[]);
  await d.page.bringToFront();await d.page.focus(field);await d.paste('첫 글');await listed(d.page);await listed(child);
  await d.until(async()=>(await saved())[0]);const [sent]=await saved(),first=await send(d);assert.ok(first.text.includes(sent));
  // The answer comes sooner than a draft is saved by itself.
  await d.paste('',child);await d.settled();first.answer();
  await d.reads('',child);await d.reads('');await d.settled();await d.settled();await d.settled();
  await listed(d.page);await listed(child);
  await d.until(async()=>(await saved())[0]);const left=await saved();assert.equal(left.length,1);assert.notEqual(left[0],sent);
  await child.bringToFront();await child.focus(field);await child.keyboard.type('다음 글');await child.click(button);await d.until(()=>d.sent.length===2);
  assert.ok(d.sent[1].text.includes(left[0]));assert.equal(d.sent[1].text.includes(sent),false);
  d.sent[1].answer();await d.reads('',child);await d.until(async()=>!(await saved()).length);assert.deepEqual(d.errors,[]);
});
test('다른 창이 업로드가 끝나기 전의 이미지 목록을 저장해도, 올린 창이 끝난 상태로 되돌린다',{timeout:30_000},async t=>{
  const d=await desk(t),child=await d.window({detached:true});await child.waitForSelector(field);
  const stored=on=>on.evaluate(()=>JSON.parse(localStorage[Object.keys(localStorage).find(k=>k.endsWith('drafts.v1'))]??'{}')['images:reply:t0']?.value[0]);
  await d.page.bringToFront();await d.page.focus(field);await d.paste('첫 글');await d.until(async()=>(await stored(child))?.path);const {path}=await stored(child);
  await child.evaluate(()=>{const key=Object.keys(localStorage).find(k=>k.endsWith('drafts.v1')),all=JSON.parse(localStorage[key]),images=all['images:reply:t0'];
    delete images.value[0].path;images.value[0].status='uploading';images.at=Date.now();localStorage[key]=JSON.stringify(all);});
  await d.until(async()=>(await stored(child)).path===path,'올린 결과가 남아야 합니다');
  const sent=await send(d);assert.ok(sent.text.includes(path));sent.answer();await d.reads('');assert.deepEqual(d.errors,[]);
});
