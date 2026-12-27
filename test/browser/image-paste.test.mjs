import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';
let browser;
const PIXEL='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
before(async()=>{browser=await puppeteer.launch({timeout:45000,executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:['--host-resolver-rules=MAP desk.test 127.0.0.1','--no-proxy-server',...(process.platform==='linux'?['--no-sandbox']:[])]});},{timeout:60000});
after(async()=>{await browser?.close();});
async function fixture(mode='emacs', insecure=false, sentText, queued) {
  const data=interactionData(4,'short'),dist=resolve(import.meta.dirname,'../../web/dist'),uploads=[],previews=[],sends=[],promotes=[],scheduled=[],control={holdMessages:false,finishMessages:[],recordSent:false};
  if(sentText) for(const events of data.data) for(const event of events) if(event.kind==='user') event.payload.text=sentText;
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'}).write('data: {"source":"","connected":true}\n\n');return;}
    if(req.method==='GET'&&url.pathname==='/api/uploads'){previews.push(url.searchParams.get('path'));if(!url.searchParams.get('path')?.startsWith('/fixture/uploads/')||url.searchParams.get('path')==='/fixture/uploads/missing.png'){res.writeHead(404).end();return;}res.writeHead(200,{'content-type':'image/png'}).end(Buffer.from(PIXEL,'base64'));return;}
    if(url.pathname==='/api/uploads') {let bytes=0;for await(const chunk of req)bytes+=chunk.length;uploads.push({url,bytes,finish:(status=201,path='/fixture/uploads/clipboard.png')=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(status===201?{path}:{error:'일시적인 업로드 실패'}))});return;}
    if(req.method==='POST'&&url.pathname.endsWith('/scheduled-replies')){let raw='';for await(const chunk of req)raw+=chunk;scheduled.push({body:JSON.parse(raw),id:req.headers['x-desk-operation-id']});res.writeHead(scheduled.length<3?503:200,{'content-type':'application/json'}).end(JSON.stringify(scheduled.length<3?{error:'retry'}:{task_id:url.pathname.split('/')[3],queued_id:'scheduled-1'}));return;}
    if(req.method==='POST'&&url.pathname.includes('/queue/')){promotes.push(url.pathname);res.writeHead(200,{'content-type':'application/json'}).end('{}');return;}
    if(req.method==='POST'&&(url.pathname==='/api/compose/new'||url.pathname.endsWith('/messages'))){let raw='';for await(const chunk of req)raw+=chunk;sends.push(JSON.parse(raw));if(control.recordSent)data.data[0].push({...data.data[0][0],id:1000,ts:new Date().toISOString(),payload:{text:JSON.parse(raw).text}});const finish=()=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(url.pathname==='/api/compose/new'?data(new URL('http://x/api/state')).tasks[0]:{task_id:url.pathname.split('/')[3],queued_id:'queued-1'}));if(control.holdMessages)control.finishMessages.push(finish);else finish();return;}
    if(url.pathname.startsWith('/api/')){let body=data(url)??[];if(url.pathname==='/api/state')body={...body,tasks:body.tasks.map(t=>({...t,source:'app',status:'running',runner_id:'local',...(queued?{queued}:{})}))};if(url.pathname.endsWith('/events'))body={events:[],more:false};res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(body));return;}
    try{const file=resolve(dist,url.pathname==='/'?'index.html':'.'+url.pathname);if(!file.startsWith(dist+sep))throw Error();res.writeHead(200,{'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)]??'application/octet-stream'}).end(await readFile(file));}catch{res.writeHead(404).end();}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const context=await browser.createBrowserContext(),page=await context.newPage();await page.setViewport({width:1440,height:900});page.setDefaultTimeout(7000);
  await page.evaluateOnNewDocument(mode=>localStorage.setItem('agent-desk.editor-mode',mode),mode);
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`http://${insecure?'desk.test':'127.0.0.1'}:${server.address().port}`,{waitUntil:'domcontentloaded'});
  await page.waitForSelector('[data-post]');await page.keyboard.press('i');
  const field=mode==='vim'?'.compose [data-desk-input]':'.compose textarea';await page.waitForSelector(field);await page.focus(field);
  return {page,context,control,field,uploads,previews,sends,promotes,scheduled,errors,close:async()=>{await context.close();server.closeAllConnections();await new Promise(r=>server.close(r));}};
}
const paste=async(f,text='@측정 이미지를 설명해 주세요')=>f.page.$eval(f.field,(el,text)=>{
  const data=new DataTransfer();data.setData('text/plain',text);
  data.items.add(new File([new Uint8Array([137,80,78,71])],'shot.png',{type:'image/png'}));
  el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
},text);
const wait=async(condition)=>{for(let i=0;i<100;i++){if(condition())return;await new Promise(r=>setTimeout(r,30));}throw Error('대기 시간 초과');};
for(const mode of ['emacs','vim'])test(`image paste keeps mixed text, draft and explicit send (${mode})`,{timeout:30000},async()=>{
  const f=await fixture(mode);
  try{
    await paste(f);await wait(()=>f.uploads.length===1);
    assert.equal(f.uploads[0].url.searchParams.get('image'),'1');assert.equal(f.uploads[0].bytes,4);
    await f.page.waitForSelector('.image-attachments');
    assert.ok(await f.page.$eval('.cmp-actions .primary',el=>el.disabled));
    await f.page.keyboard.down('Control');await f.page.keyboard.press('Enter');await f.page.keyboard.up('Control');assert.equal(f.sends.length,0);
    await f.page.click('.cmp-head [aria-label="닫기"]');
    f.uploads[0].finish();await new Promise(r=>setTimeout(r,100));
    await f.page.keyboard.press('i');await f.page.waitForSelector(f.field);
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
    assert.equal(f.sends.length,0);
    await f.page.click('.cmp-actions .primary');await wait(()=>f.sends.length===1);
    assert.match(f.sends[0].text,/@측정 이미지를 설명해 주세요\n\n첨부 이미지: `\/fixture\/uploads\/clipboard.png`/);
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});
test('failed image remains blocked, retry is explicit and ready paths survive reload',{timeout:30000},async()=>{
  const f=await fixture();try{
    await paste(f);await wait(()=>f.uploads.length===1);f.uploads[0].finish(503);
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('다시 시도'));
    assert.ok(await f.page.$eval('.cmp-actions .primary',el=>el.disabled));
    await f.page.evaluate(()=>[...document.querySelectorAll('.image-attachments button')].find(el=>el.textContent==='다시 시도').click());
    await wait(()=>f.uploads.length===2);f.uploads[1].finish();
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
    await f.page.reload({waitUntil:'domcontentloaded'});await f.page.waitForSelector('[data-post]');await f.page.keyboard.press('i');await f.page.waitForSelector('.image-attachments');
    assert.match(await f.page.$eval('.image-attachments',el=>el.textContent),/첨부 준비됨/);
    await f.page.click('.image-attachments [aria-label="shot.png 첨부 제거"]');await f.page.waitForSelector('.image-attachments',{hidden:true});
    assert.equal(f.sends.length,0);assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test('image-only paste after queueing is a new message, not the previous queue shortcut',{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.click('.cmp-head [aria-label="닫기"]');await f.page.keyboard.press('r');
    f.field='.reply-box textarea';await f.page.waitForSelector(f.field);await f.page.focus(f.field);await f.page.keyboard.type('first');
    const send=async()=>{await f.page.keyboard.down('Control');await f.page.keyboard.press('Enter');await f.page.keyboard.up('Control');};
    await send();await f.page.waitForFunction(()=>document.querySelector('.reply-box textarea').value==='');
    await paste(f,'');await wait(()=>f.uploads.length===1);f.uploads[0].finish();
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
    await send();await wait(()=>f.sends.length===2);
    assert.match(f.sends[1].text,/첨부 이미지/);assert.deepEqual(f.promotes,[]);
    await f.page.waitForSelector('.image-attachments',{hidden:true});
    await send();await wait(()=>f.promotes.length===1);assert.equal(f.sends.length,2);
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});
test('typing during upload and removing an in-flight image never replaces text or restores the attachment',{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.keyboard.type('@');
    await paste(f,'측정 설명');await wait(()=>f.uploads.length===1);
    await f.page.keyboard.type(' 추가 지시');
    await f.page.click('.image-attachments [aria-label="shot.png 첨부 제거"]');
    f.uploads[0].finish();await new Promise(r=>setTimeout(r,100));
    assert.equal(await f.page.$eval(f.field,el=>el.value),'@측정 설명 추가 지시');
    assert.equal(await f.page.$('.image-attachments'),null);
    await f.page.click('.cmp-actions .primary');await wait(()=>f.sends.length===1);
    assert.equal(f.sends[0].text,'@측정 설명 추가 지시');assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});
for(const pending of [false,true])test(`remote target rejects clipboard image bytes without losing the mixed text (lookup pending=${pending})`,{timeout:30000},async()=>{
  const f=await fixture();try{
    if(pending){
      await f.page.setRequestInterception(true);
      f.page.on('request',request=>{
        if(['/api/collaboration','/api/runners'].includes(new URL(request.url()).pathname))return;
        void request.continue();
      });
    }
    await f.page.keyboard.type('@remote:server:/repo ');
    await paste(f,'이미지 확인');
    await f.page.waitForFunction(()=>document.querySelector('.upload-note.warn')?.textContent.includes('같은 머신'));
    assert.equal(f.uploads.length,0);assert.equal(await f.page.$('.image-attachments'),null);
    assert.equal(await f.page.$eval(f.field,el=>el.value),'@remote:server:/repo 이미지 확인');assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test('reloading an unfinished upload preserves the blocked attachment until removal or completion',{timeout:30000},async()=>{
  const f=await fixture();try{
    await paste(f);await wait(()=>f.uploads.length===1);
    await f.page.reload({waitUntil:'domcontentloaded'});await f.page.waitForSelector('[data-post]');await f.page.keyboard.press('i');
    await f.page.waitForSelector('.image-attachments');
    assert.ok(await f.page.$('.image-attachments [aria-label="shot.png 첨부 제거"]'));
    assert.ok(await f.page.$eval('.cmp-actions .primary',el=>el.disabled));
    await f.page.click('.image-attachments [aria-label="shot.png 첨부 제거"]');await f.page.waitForSelector('.image-attachments',{hidden:true});
    assert.equal(f.sends.length,0);assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});
test('a reply upload stays with its original thread while another thread is opened',{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.click('.cmp-head [aria-label="닫기"]');await f.page.keyboard.press('r');f.field='.reply-box textarea';
    await f.page.waitForSelector(f.field);await f.page.focus(f.field);
    const first=await f.page.$eval('.reply-box',el=>el.dataset.answerTask);
    await paste(f,'설명');await wait(()=>f.uploads.length===1);
    await f.page.click('[aria-label="스레드 닫기"]');await f.page.waitForSelector('.reply-box',{hidden:true});
    await f.page.$$eval('[data-post][data-selection-task]',(els,first)=>els.find(el=>el.dataset.selectionTask!==first).click(),first);await f.page.waitForSelector(f.field);
    const second=await f.page.$eval('.reply-box',el=>el.dataset.answerTask);assert.notEqual(first,second);
    f.uploads[0].finish();await new Promise(r=>setTimeout(r,100));
    assert.equal(await f.page.$('.image-attachments'),null);assert.equal(await f.page.$eval(f.field,el=>el.value),'');
    await f.page.click('[aria-label="스레드 닫기"]');await f.page.waitForSelector('.reply-box',{hidden:true});
    await f.page.$$eval('[data-post][data-selection-task]',(els,first)=>els.find(el=>el.dataset.selectionTask===first).click(),first);await f.page.waitForSelector('.image-attachments');
    assert.equal(await f.page.$eval('.reply-box',el=>el.dataset.answerTask),first);
    assert.match(await f.page.$eval('.image-attachments',el=>el.textContent),/첨부 준비됨/);
    assert.equal(await f.page.$eval(f.field,el=>el.value),'설명');assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test('HTTP device access can create attachment IDs without secure-context randomUUID',{timeout:30000},async()=>{
  const f=await fixture('emacs',true);try{
    assert.equal(await f.page.evaluate(()=>isSecureContext),false);
    assert.equal(await f.page.evaluate(()=>typeof crypto.randomUUID),'undefined');
    await paste(f);await wait(()=>f.uploads.length===1);f.uploads[0].finish();
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
    await f.page.click('.cmp-actions .primary');await wait(()=>f.sends.length===1);
    assert.match(f.sends[0].text,/첨부 이미지/);assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test('an image added in another window during delivery remains a new request',{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.click('.cmp-head [aria-label="닫기"]');await f.page.keyboard.press('r');f.field='.reply-box textarea';
    await f.page.waitForSelector(f.field);await f.page.focus(f.field);
    const task=await f.page.$eval('.reply-box',el=>el.dataset.answerTask);
    await paste(f,'첫 이미지');await wait(()=>f.uploads.length===1);f.uploads[0].finish();
    await f.page.waitForFunction(task=>JSON.parse(localStorage.getItem('agent-desk.drafts.v1')||'{}')[`images:reply:${task}`]?.value[0]?.status==='ready',{},task);
    const send=async()=>{await f.page.keyboard.down('Control');await f.page.keyboard.press('Enter');await f.page.keyboard.up('Control');};
    f.control.holdMessages=true;await send();await wait(()=>f.sends.length===1);
    const other=await f.context.newPage();await other.goto(f.page.url(),{waitUntil:'domcontentloaded'});
    await other.evaluate(task=>{const k='agent-desk.drafts.v1',saved=JSON.parse(localStorage.getItem(k));saved[`images:reply:${task}`].value.push({id:'other-image',name:'other.png',status:'ready',path:'/fixture/uploads/other.png'});localStorage.setItem(k,JSON.stringify(saved));},task);
    if(await f.page.$eval('.attachment-trigger',el=>el.getAttribute('aria-expanded'))==='false')await f.page.click('.attachment-trigger');
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('other.png'),{polling:100});
    f.control.holdMessages=false;f.control.finishMessages.shift()();
    await f.page.waitForFunction(()=>!document.querySelector('.image-attachments')?.textContent.includes('shot.png'),{polling:100});
    await f.page.bringToFront();await f.page.focus(f.field);await send();await wait(()=>f.sends.length===2||f.promotes.length>0);
    assert.equal(f.promotes.length,0);assert.equal(f.sends.length,2);assert.match(f.sends[1].text,/other.png/);assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test('opening an uploading draft in another tab does not publish a false interruption',{timeout:30000},async()=>{
  const f=await fixture();try{
    await paste(f);await wait(()=>f.uploads.length===1);
    await f.page.waitForFunction(()=>JSON.parse(localStorage.getItem('agent-desk.drafts.v1')||'{}')['images:drawer']?.value[0]?.status==='uploading');
    const other=await f.context.newPage();await other.goto(f.page.url(),{waitUntil:'domcontentloaded'});await other.waitForSelector('[data-post]');await other.keyboard.press('i');await other.waitForSelector('.image-attachments');
    assert.match(await other.$eval('.image-attachments',el=>el.textContent),/업로드 완료 대기/);
    assert.equal(await other.$('.image-attachments .error'),null);
    assert.match(await f.page.$eval('.image-attachments',el=>el.textContent),/올리는 중/);
    assert.equal(await f.page.$('.image-attachments .error'),null);
    assert.ok(await other.$eval('.cmp-actions .primary',el=>el.disabled));
    f.uploads[0].finish();
    for(const page of [f.page,other])await page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'),{polling:100});
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});
test('a saved upload without a live owner stays blocked and offers removal for re-paste',{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.evaluate(()=>{const k='agent-desk.drafts.v1',saved=JSON.parse(localStorage.getItem(k)||'{}');saved['images:drawer']={at:Date.now(),value:[{id:'interrupted',name:'old.png',status:'uploading'}]};localStorage.setItem(k,JSON.stringify(saved));});
    await f.page.reload({waitUntil:'domcontentloaded'});await f.page.waitForSelector('[data-post]');await f.page.keyboard.press('i');await f.page.waitForSelector('.image-attachments');
    assert.match(await f.page.$eval('.image-attachments',el=>el.textContent),/제거 후 다시 붙여넣어/);
    assert.ok(await f.page.$eval('.cmp-actions .primary',el=>el.disabled));
    await f.page.click('.image-attachments [aria-label="old.png 첨부 제거"]');await f.page.waitForSelector('.image-attachments',{hidden:true});
    assert.equal(f.sends.length,0);assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test('scheduled image retries keep the operation until an attachment edit',{timeout:30000},async()=>{
 const f=await fixture();try{
 await f.page.click('.cmp-head [aria-label="닫기"]');await f.page.keyboard.press('r');f.field='.reply-box textarea';await f.page.waitForSelector(f.field);await f.page.focus(f.field);
 await paste(f,'#later {+5m} inspect image');await wait(()=>f.uploads.length===1);f.uploads[0].finish();await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
 const send=async()=>{await f.page.click('.reply-tools .primary');};
 await send();await wait(()=>f.scheduled.length===1);await f.page.waitForFunction(()=>!document.querySelector('.reply-tools .primary').disabled);
 await send();await wait(()=>f.scheduled.length===2);await f.page.waitForFunction(()=>!document.querySelector('.reply-tools .primary').disabled);
 assert.equal(f.scheduled[0].id,f.scheduled[1].id);assert.equal(f.scheduled[0].body.scheduled_at,f.scheduled[1].body.scheduled_at);assert.match(f.scheduled[0].body.text,/clipboard.png/);
 await f.page.click('.attachment-trigger');await f.page.click('.image-attachments .remove');await f.page.focus(f.field);await paste(f,'');await wait(()=>f.uploads.length===2);f.uploads[1].finish();await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
 await send();await wait(()=>f.scheduled.length===3);assert.notEqual(f.scheduled[2].id,f.scheduled[1].id);assert.deepEqual(f.errors,[]);
 }finally{await f.close();}
});
test('mixed paste replaces only selected text and preserves surrounding text',{timeout:30000},async()=>{
 const f=await fixture();try{
 await f.page.keyboard.type('@측정 old suffix');await f.page.$eval(f.field,el=>el.setSelectionRange(4,7));
 await paste(f,'new');await wait(()=>f.uploads.length===1);assert.equal(await f.page.$eval(f.field,el=>el.value),'@측정 new suffix');
 f.uploads[0].finish();await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));await f.page.click('.cmp-actions .primary');await wait(()=>f.sends.length===1);assert.match(f.sends[0].text,/^@측정 new suffix/);assert.deepEqual(f.errors,[]);
 }finally{await f.close();}
});

test('pasted images open in the shared reading pane, from memory then from the hub after reload',{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.$eval(f.field,(el,pixel)=>{
      const data=new DataTransfer();data.items.add(new File([Uint8Array.from(atob(pixel),c=>c.charCodeAt(0))],'shot.png',{type:'image/png'}));
      el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
    },PIXEL);await wait(()=>f.uploads.length===1);
    await f.page.waitForSelector('.image-attachments .thumb img');
    assert.match(await f.page.$eval('.image-attachments .thumb img',el=>el.getAttribute('src')),/^blob:/);
    assert.ok(await f.page.$('.cmp-actions .attachment-trigger'));
    f.uploads[0].finish();
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
    await f.page.reload({waitUntil:'domcontentloaded'});await f.page.waitForSelector('[data-post]');await f.page.keyboard.press('i');
    await f.page.waitForSelector('.image-attachments .thumb img');
    assert.match(await f.page.$eval('.image-attachments .thumb img',el=>el.getAttribute('src')),/^\/api\/uploads\?path=%2F/);
    await wait(()=>f.previews.length>=1);assert.equal(f.uploads.length,1);
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments .thumb img')?.naturalWidth===1);
    await f.page.click('.image-attachments [aria-label="shot.png 크게 보기"]');
    await f.page.waitForSelector('.attachment-image-pane .image-preview img');
    assert.match(await f.page.$eval('.image-preview img',el=>el.getAttribute('src')),/^\/api\/uploads\?path=/);
    await f.page.keyboard.press('Escape');await f.page.waitForSelector('.image-preview',{hidden:true});
    assert.ok(await f.page.$('.compose'),'Esc closes only the preview, not the drawer');
    assert.ok(await f.page.$('.compose textarea'));
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

for (const mode of ['emacs','vim']) test(`reply attachment control belongs to the existing toolbar (${mode})`,{timeout:30000},async()=>{
  const f=await fixture(mode);try{
    await f.page.click('.cmp-head [aria-label="닫기"]');await f.page.keyboard.press('r');f.field=mode==='vim'?'.reply-box [data-desk-input]':'.reply-box textarea';
    await f.page.waitForSelector(f.field);await f.page.focus(f.field);
    const hint='.inline-reply .send-hint';
    await f.page.waitForSelector(hint);
    assert.ok(await f.page.$eval(hint,el=>{
      const button=el.nextElementSibling.getBoundingClientRect(), rect=el.getBoundingClientRect();
      return el.nextElementSibling.matches('.stop-btn') && rect.width>0 && button.left>=rect.right && button.left-rect.right<=8 &&
        Math.abs(rect.top+rect.bottom-button.top-button.bottom)<2;
    }));
    if(mode==='vim') assert.equal(await f.page.$('.inline-reply .cm-placeholder'),null);
    await paste(f,'설명');await wait(()=>f.uploads.length===1);
    assert.equal(await f.page.$(hint),null);
    assert.notEqual(await f.page.$eval(f.field,el=>getComputedStyle(el).textAlign),'right');
    await f.page.waitForSelector('.reply-tools .attachment-trigger');
    assert.equal(await f.page.$eval('.attachment-trigger',el=>el.innerText.trim()),'');
    assert.equal(await f.page.$eval('.attachment-bubble header strong',el=>el.innerText),'첨부 이미지 1개');
    assert.ok(await f.page.$eval('.inline-reply',box=>{
      const rect=s=>box.querySelector(s).getBoundingClientRect();
      return rect('.attach').right<=rect('.attachment-trigger').left;
    }));
    if(mode==='vim') assert.ok(await f.page.$eval('.inline-reply',box=>
      box.querySelector('.attachment-trigger').getBoundingClientRect().right <=
      box.querySelector('.editor-mode').getBoundingClientRect().left));
    assert.equal(await f.page.$('.reply-box > .image-attachments'),null);
    assert.ok(await f.page.$('.attachment-bubble .image-attachments'));
  }finally{await f.close();}
});

for (const target of ['compose','reply']) test(`attachment bubble preserves input geometry and focus (${target})`,{timeout:30000},async()=>{
 const f=await fixture();try{
 if(target==='reply'){await f.page.click('.cmp-head [aria-label="닫기"]');await f.page.keyboard.press('r');f.field='.reply-box textarea';await f.page.waitForSelector(f.field);await f.page.focus(f.field);}
 const bounds=()=>f.page.$eval(f.field,el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};});
 const before=await bounds();await paste(f,'');await wait(()=>f.uploads.length===1);
 await f.page.waitForSelector('[aria-label="첨부 이미지 1개"]');
 assert.deepEqual(await bounds(),before);
 const beside=await f.page.$eval('.attachment-trigger',el=>{const composer=el.closest('.thread-surface, .compose').getBoundingClientRect(),bubble=document.querySelector('.attachment-bubble').getBoundingClientRect();return {composer:{left:composer.left,right:composer.right},bubble:{left:bubble.left,right:bubble.right,height:bubble.height}};});
 assert.equal(beside.bubble.height,240);
 assert.ok(target==='reply' ? beside.bubble.right<=beside.composer.left : beside.bubble.left>=beside.composer.right,JSON.stringify(beside));
 assert.ok(await f.page.$eval(f.field,el=>document.activeElement===el));
 assert.equal(await f.page.$eval('[aria-label="첨부 이미지 1개"]',el=>el.getAttribute('aria-expanded')),'true');
 await f.page.keyboard.press('Escape');await f.page.waitForSelector('.attachment-bubble',{hidden:true});
 assert.ok(await f.page.$(f.field));
 await f.page.click('[aria-label="첨부 이미지 1개"]');await f.page.waitForSelector('.attachment-bubble');
 await f.page.click(f.field);await f.page.waitForSelector('.attachment-bubble',{hidden:true});
 assert.deepEqual(await bounds(),before);assert.deepEqual(f.errors,[]);
 }finally{await f.close();}
});

test('uploading preview owns its image after attachment removal',{timeout:30000},async()=>{
 const f=await fixture();try{
 await f.page.$eval(f.field,(el,pixel)=>{const data=new DataTransfer();data.items.add(new File([Uint8Array.from(atob(pixel),c=>c.charCodeAt(0))],'valid.png',{type:'image/png'}));el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));},PIXEL);
 await wait(()=>f.uploads.length===1);await f.page.waitForFunction(()=>document.querySelector('.attachment-bubble img')?.naturalWidth===1);
 await f.page.click('[aria-label="valid.png 크게 보기"]');await f.page.waitForFunction(()=>document.querySelector('.attachment-image-pane img')?.naturalWidth===1);
 assert.ok(await f.page.$('.compose'));assert.equal(await f.page.$('.image-preview[role="dialog"]'),null);
 const url=await f.page.$eval('.attachment-image-pane img',el=>el.src);assert.match(url,/^blob:/);
 await f.page.click('.attachment-trigger');await f.page.click('[aria-label="valid.png 첨부 제거"]');
 assert.equal(await f.page.$('.attachment-trigger'),null);
 assert.ok(await f.page.evaluate(async url=>(await fetch(url)).ok,url));
 await f.page.keyboard.press('Escape');await f.page.waitForSelector('.attachment-image-pane',{hidden:true});
 assert.ok(await f.page.$('.compose'));assert.equal(await f.page.evaluate(async url=>{try{await fetch(url);return true;}catch{return false;}},url),false);
 assert.deepEqual(f.errors,[]);
 }finally{await f.close();}
});

test('mobile attachments open on demand and fill the viewport',{timeout:30000},async()=>{
 const f=await fixture();try{
 await f.page.setViewport({width:390,height:640});await f.page.focus(f.field);
 for(let i=0;i<7;i++){await paste(f,'');await wait(()=>f.uploads.length===i+1);f.uploads[i].finish();}
 await f.page.waitForSelector('[aria-label="첨부 이미지 7개"]');assert.equal(await f.page.$('.attachment-bubble'),null);
 await f.page.waitForFunction(()=>JSON.parse(localStorage.getItem('agent-desk.drafts.v1')||'{}')['images:drawer']?.value.every(image=>image.status==='ready'));
 await f.page.click('.attachment-trigger');await f.page.waitForSelector('.attachment-bubble');
 const box=await f.page.$eval('.attachment-bubble',el=>{const r=el.getBoundingClientRect();return {left:r.left,top:r.top,width:r.width,height:r.height};});
 assert.deepEqual(box,{left:0,top:0,width:390,height:640});
 await f.page.keyboard.press('Escape');await f.page.waitForSelector('.attachment-bubble',{hidden:true});
 assert.equal(await f.page.evaluate(()=>document.activeElement?.classList.contains('attachment-trigger')),true);
 assert.ok(await f.page.$(f.field));assert.deepEqual(f.errors,[]);
 }finally{await f.close();}
});

test('compact attachment view returns from image preview and desktop resize does not open it',{timeout:30000},async()=>{
 const f=await fixture();try{
 await f.page.$eval(f.field,(el,pixel)=>{const data=new DataTransfer();data.items.add(new File([Uint8Array.from(atob(pixel),c=>c.charCodeAt(0))],'valid.png',{type:'image/png'}));el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));},PIXEL);
 await wait(()=>f.uploads.length===1);await f.page.waitForSelector('.attachment-bubble');
 await f.page.setViewport({width:390,height:640});await f.page.waitForSelector('.attachment-bubble',{hidden:true});
 await f.page.click('.attachment-trigger');await f.page.waitForFunction(()=>document.querySelector('.attachment-bubble img')?.naturalWidth===1);
 await f.page.click('[aria-label="valid.png 크게 보기"]');await f.page.waitForFunction(()=>document.querySelector('.attachment-image-pane img')?.naturalWidth===1);
 const box=await f.page.$eval('.attachment-image-pane',el=>{const r=el.getBoundingClientRect();return {left:r.left,top:r.top,width:r.width,height:r.height};});assert.deepEqual(box,{left:0,top:0,width:390,height:640});
 await f.page.click('[aria-label="첨부 이미지 목록으로 돌아가기"]');await f.page.waitForSelector('.attachment-image-pane',{hidden:true});
 assert.ok(await f.page.$('.attachment-bubble'));assert.equal(await f.page.evaluate(()=>document.activeElement?.getAttribute('aria-label')),'valid.png 크게 보기');
 await f.page.keyboard.press('Escape');await f.page.waitForSelector('.attachment-bubble',{hidden:true});assert.ok(await f.page.$('.compose'));assert.deepEqual(f.errors,[]);
 }finally{await f.close();}
});

test('desktop attachment list keeps a fixed height and scrolls as images accumulate',{timeout:30000},async()=>{
 const f=await fixture();try{
 for(let i=0;i<8;i++){await paste(f,'');await wait(()=>f.uploads.length===i+1);f.uploads[i].finish();}
 await f.page.waitForSelector('[aria-label="첨부 이미지 8개"]');
 assert.equal(await f.page.$eval('.attachment-bubble',el=>el.getBoundingClientRect().height),240);
 assert.ok(await f.page.$eval('.attachment-bubble .image-attachments',el=>el.scrollHeight>el.clientHeight));
 await f.page.$eval('.attachment-bubble .image-attachments',el=>el.scrollTop=el.scrollHeight);
 assert.ok(await f.page.$eval('.attachment-bubble .image-attachments',el=>el.scrollTop>0));assert.deepEqual(f.errors,[]);
 }finally{await f.close();}
});

test('a narrow desktop keeps the new-task editor beside the image reading pane',{timeout:30000},async()=>{
 const f=await fixture();try{
 await f.page.setViewport({width:800,height:900});await f.page.focus(f.field);
 await f.page.$eval(f.field,(el,pixel)=>{const data=new DataTransfer();data.items.add(new File([Uint8Array.from(atob(pixel),c=>c.charCodeAt(0))],'valid.png',{type:'image/png'}));el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));},PIXEL);
 await wait(()=>f.uploads.length===1);await f.page.waitForSelector('.attachment-bubble');
 await f.page.click('[aria-label="valid.png 크게 보기"]');await f.page.waitForFunction(()=>document.querySelector('.attachment-image-pane img')?.naturalWidth===1);
 assert.ok(await f.page.$eval('.attachment-image-pane',el=>el.getBoundingClientRect().left>=document.querySelector('.compose').getBoundingClientRect().right));
 assert.ok(await f.page.$('.compose textarea'));assert.deepEqual(f.errors,[]);
 }finally{await f.close();}
});

for(const path of ['/Users/example/Pictures/diagram.png','/fixture/uploads/missing.png'])test(`failed sent image preserves the original path (${path})`,{timeout:30000},async()=>{
  const text=`이 로컬 파일을 확인해 주세요.\n\n첨부 이미지: \`${path}\``;
  const f=await fixture('emacs',false,text);try{
    await f.page.waitForFunction(path=>[...document.querySelectorAll('[data-post]')].some(el=>el.textContent.includes(path)),{},path);
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test('an open desktop image becomes fullscreen on a phone viewport',{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.$eval(f.field,(el,pixel)=>{const data=new DataTransfer();data.items.add(new File([Uint8Array.from(atob(pixel),c=>c.charCodeAt(0))],'valid.png',{type:'image/png'}));el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));},PIXEL);
    await wait(()=>f.uploads.length===1);f.uploads[0].finish();
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
    await f.page.click('.attachment-bubble .thumb');
    await f.page.waitForSelector('.attachment-image-pane:not(.fullscreen)');
    await f.page.setViewport({width:390,height:844});
    await f.page.waitForSelector('.attachment-image-pane.fullscreen');
    const pane=await f.page.$eval('.attachment-image-pane',el=>{
      const r=el.getBoundingClientRect();
      const top=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
      return {left:r.left,top:r.top,width:r.width,height:r.height,onTop:el.contains(top)};
    });
    assert.deepEqual(pane,{left:0,top:0,width:390,height:844,onTop:true});
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test('a readable sent image still renders as a thumbnail',{timeout:30000},async()=>{
  const path='/fixture/uploads/clipboard.png';
  const f=await fixture('emacs',false,`설명해 주세요.\n\n첨부 이미지: \`${path}\``);try{
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments.sent img')?.naturalWidth===1);
    assert.equal(await f.page.$$eval('[data-post]',(els,path)=>els.some(el=>el.textContent.includes(path)),path),false);
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

for(const closeComposer of [false,true])test(`another tab removing an attachment releases the owner preview (closed=${closeComposer})`, {timeout:30000}, async()=>{
 const f=await fixture();try {
 await f.page.$eval(f.field,(el,pixel)=>{const data=new DataTransfer();data.items.add(new File([Uint8Array.from(atob(pixel),c=>c.charCodeAt(0))],'valid.png',{type:'image/png'}));el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));},PIXEL);
 await wait(()=>f.uploads.length===1);f.uploads[0].finish();
 await f.page.waitForFunction(()=>document.querySelector('.attachment-bubble img')?.naturalWidth===1);
 const url=await f.page.$eval('.attachment-bubble img',el=>el.src);
 await f.page.waitForFunction(()=>JSON.parse(localStorage.getItem('agent-desk.drafts.v1')||'{}')['images:drawer']?.value[0]?.status==='ready');
 if(closeComposer)await f.page.click('.cmp-head [aria-label="닫기"]');
 const other=await f.context.newPage();await other.setViewport({width:1440,height:900});await other.goto(f.page.url(),{waitUntil:'domcontentloaded'});await other.waitForSelector('[data-post]');await other.keyboard.press('i');
 await other.waitForSelector('[aria-label="valid.png 첨부 제거"]');await other.click('[aria-label="valid.png 첨부 제거"]');
 await f.page.bringToFront();await f.page.waitForFunction(()=>!JSON.parse(localStorage.getItem('agent-desk.drafts.v1')||'{}')['images:drawer']);await f.page.waitForSelector('.attachment-trigger',{hidden:true});
 const alive=await f.page.evaluate(async url=>{try{return (await fetch(url)).ok;}catch{return false;}},url);
 assert.equal(alive,false,'another-tab removal should release the owner blob');
 }finally{await f.close();}
});

const attachFiles=async(f,method,entries=[{name:'selected.png',type:'image/png'}])=>f.page.$eval(f.field,(el,{method,entries,pixel})=>{
  const data=new DataTransfer();
  for(const entry of entries)data.items.add(new File([entry.bytes?new Uint8Array(entry.bytes):(entry.type.startsWith('image/')||/\.(png|jpe?g|webp)$/i.test(entry.name))?Uint8Array.from(atob(pixel),c=>c.charCodeAt(0)):'document'],entry.name,{type:entry.type}));
  if(method==='picker'){
    const picker=el.closest('.cmp-field').querySelector('input[type=file]');picker.files=data.files;picker.dispatchEvent(new Event('change',{bubbles:true}));
  }else el.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));
},{method,entries,pixel:PIXEL});

const assertFileUploadBlocked=async(f,button)=>{
  const disabled=await f.page.$eval(button,el=>el.disabled);
  for(const modifier of ['Control','Meta']){
    await f.page.keyboard.down(modifier);await f.page.keyboard.press('Enter');await f.page.keyboard.up(modifier);
  }
  await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal(f.sends.length,0,'일반 파일 업로드 중 Ctrl/Cmd+Enter로 전송되면 안 됩니다');
  assert.equal(f.promotes.length,0,'일반 파일 업로드 중 대기열을 실행하면 안 됩니다');
  assert.ok(disabled,'일반 파일 업로드 중 전송 버튼이 비활성화되어야 합니다');
};

for(const surface of ['compose','reply'])for(const method of ['picker','drop'])test(`ordinary file upload gate ${method} in ${surface} blocks shortcuts until its path is ready`,{timeout:30000},async()=>{
  const f=await fixture();try{
    if(surface==='reply'){
      await f.page.click('.cmp-head [aria-label="닫기"]');await f.page.keyboard.press('r');
      f.field='.reply-box textarea';await f.page.waitForSelector(f.field);await f.page.focus(f.field);
    }
    const button=surface==='compose'?'.cmp-actions .primary':'.reply-tools .primary';
    await f.page.keyboard.type('@측정 문서 확인');
    await attachFiles(f,method,[{name:'report.txt',type:'text/plain'}]);await wait(()=>f.uploads.length===1);
    assert.equal(f.uploads[0].url.searchParams.has('image'),false);
    await assertFileUploadBlocked(f,button);
    f.uploads[0].finish(201,'/fixture/uploads/report.txt');
    await f.page.waitForFunction(field=>document.querySelector(field)?.value.includes('/fixture/uploads/report.txt'),{},f.field);
    await f.page.waitForFunction(button=>!document.querySelector(button)?.disabled,{},button);
    await f.page.click(button);await wait(()=>f.sends.length===1);
    assert.match(f.sends[0].text,/@측정 문서 확인/);assert.match(f.sends[0].text,/\/fixture\/uploads\/report\.txt/);
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

for(const surface of ['compose','reply'])test(`simultaneous ordinary uploads preserve every path in ${surface}`,{timeout:30000},async()=>{
  const f=await fixture();try{
    if(surface==='reply'){
      await f.page.click('.cmp-head [aria-label="닫기"]');await f.page.keyboard.press('r');
      f.field='.reply-box textarea';await f.page.waitForSelector(f.field);await f.page.focus(f.field);
    }
    const button=surface==='compose'?'.cmp-actions .primary':'.reply-tools .primary';
    await f.page.keyboard.type('@측정 replace tail');
    await f.page.$eval(f.field,el=>el.setSelectionRange(4,11));
    for(let n=0;n<4;n++)await attachFiles(f,n%2?'drop':'picker',[{name:`file${n}.txt`,type:'text/plain'}]);
    await wait(()=>f.uploads.length===4);assert.ok(await f.page.$eval(button,el=>el.disabled));
    for(let n=3;n>=0;n--)f.uploads[n].finish(201,`/fixture/uploads/file${n}.txt`);
    await f.page.waitForFunction(button=>!document.querySelector(button)?.disabled,{},button);
    const text=await f.page.$eval(f.field,el=>el.value);
    for(let n=0;n<4;n++)assert.ok(text.includes(`\`/fixture/uploads/file${n}.txt\``),text);
    assert.ok(text.includes('tail'));assert.equal(text.includes('replace'),false);
    await f.page.click(button);await wait(()=>f.sends.length===1);
    for(let n=0;n<4;n++)assert.ok(f.sends[0].text.includes(`\`/fixture/uploads/file${n}.txt\``));
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

for(const method of ['picker','drop'])test(`mixed file upload gate ${method} remains blocked when image finishes first`,{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.keyboard.type('@측정 첨부 확인');
    await attachFiles(f,method,[{name:'selected.png',type:'image/png'},{name:'report.txt',type:'text/plain'}]);await wait(()=>f.uploads.length===2);
    const image=f.uploads.find(upload=>upload.url.searchParams.has('image')),document=f.uploads.find(upload=>!upload.url.searchParams.has('image'));
    image.finish();await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
    await assertFileUploadBlocked(f,'.cmp-actions .primary');
    document.finish(201,'/fixture/uploads/report.txt');
    await f.page.waitForFunction(()=>document.querySelector('.compose textarea')?.value.includes('/fixture/uploads/report.txt'));
    await f.page.waitForFunction(()=>!document.querySelector('.cmp-actions .primary')?.disabled);
    await f.page.click('.cmp-actions .primary');await wait(()=>f.sends.length===1);
    assert.match(f.sends[0].text,/report\.txt/);assert.match(f.sends[0].text,/첨부 이미지: `\/fixture\/uploads\/clipboard.png`/);
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

for(const method of ['picker','drop'])test(`ordinary file upload gate ${method} releases after failure and preserves text`,{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.keyboard.type('@측정 문서 확인');
    await attachFiles(f,method,[{name:'report.txt',type:'text/plain'}]);await wait(()=>f.uploads.length===1);
    await assertFileUploadBlocked(f,'.cmp-actions .primary');
    f.uploads[0].finish(503);
    await f.page.waitForSelector('.upload-note.warn');
    await f.page.waitForFunction(()=>!document.querySelector('.cmp-actions .primary')?.disabled);
    assert.equal(await f.page.$eval(f.field,el=>el.value),'@측정 문서 확인');
    await f.page.click('.cmp-actions .primary');await wait(()=>f.sends.length===1);
    assert.equal(f.sends[0].text,'@측정 문서 확인');assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

for(const method of ['picker','drop'])test(`image ${method} joins the draft and renders after sending`,{timeout:30000},async()=>{
  const f=await fixture();try{
    f.control.recordSent=true;await f.page.keyboard.type('@측정 이미지 확인');
    await attachFiles(f,method);await wait(()=>f.uploads.length===1);
    assert.ok(await f.page.$('.attachment-trigger'),'선택하거나 놓은 이미지가 첨부 목록에 표시되어야 합니다');
    assert.equal(f.uploads[0].url.searchParams.get('image'),'1');
    await f.page.waitForFunction(()=>document.querySelector('.attachment-bubble img')?.naturalWidth===1);
    assert.ok(await f.page.$eval('.cmp-actions .primary',el=>el.disabled));
    assert.equal(await f.page.$eval(f.field,el=>el.value),'@측정 이미지 확인');
    f.uploads[0].finish();await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
    await f.page.click('.cmp-actions .primary');await wait(()=>f.sends.length===1);
    assert.match(f.sends[0].text,/첨부 이미지: `\/fixture\/uploads\/clipboard.png`/);
    await f.page.reload({waitUntil:'domcontentloaded'});
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments.sent img')?.naturalWidth===1);
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

for(const method of ['picker','drop'])test(`mixed ${method} keeps ordinary paths and image retry`,{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.keyboard.type('@측정 설명');
    await attachFiles(f,method,[{name:'selected.png',type:'image/png'},{name:'report.txt',type:'text/plain'}]);
    await wait(()=>f.uploads.length===2);
    const image=f.uploads.find(upload=>upload.url.searchParams.has('image')),document=f.uploads.find(upload=>!upload.url.searchParams.has('image'));
    assert.ok(image&&document);document.finish(201,'/fixture/uploads/report.txt');image.finish(503);
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('다시 시도'));
    await f.page.waitForFunction(()=>document.querySelector('.compose textarea').value.includes('/fixture/uploads/report.txt'));
    assert.ok(await f.page.$eval('.cmp-actions .primary',el=>el.disabled));
    assert.equal(await f.page.$eval(f.field,el=>el.value.includes('clipboard.png')),false);
    await f.page.click('.image-attachments .retry');await wait(()=>f.uploads.length===3);f.uploads[2].finish();
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
    await f.page.click('.cmp-actions .primary');await wait(()=>f.sends.length===1);
    assert.match(f.sends[0].text,/report.txt/);assert.match(f.sends[0].text,/첨부 이미지: `\/fixture\/uploads\/clipboard.png`/);
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

for(const method of ['picker','drop'])test(`image ${method} enforces target and draft limits`,{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.keyboard.type('@remote:server:/repo 설명');await attachFiles(f,method);
    await f.page.waitForFunction(()=>document.querySelector('.upload-note.warn')?.textContent.includes('같은 머신'));
    assert.equal(f.uploads.length,0);
    await f.page.$eval(f.field,el=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,'@측정 #note 설명');el.dispatchEvent(new Event('input',{bubbles:true}));});
    await attachFiles(f,method);await f.page.waitForFunction(()=>document.querySelector('.upload-note.warn')?.textContent.includes('현재 입력창'));
    assert.equal(f.uploads.length,0);
    await f.page.$eval(f.field,el=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,'@측정 설명');el.dispatchEvent(new Event('input',{bubbles:true}));});
    await attachFiles(f,method,Array.from({length:9},(_,i)=>({name:`image${i}.png`,type:'image/png'})));
    await f.page.waitForFunction(()=>document.querySelector('.upload-note.warn')?.textContent.includes('최대 8개'));
    await attachFiles(f,method,[{name:'large.png',type:'image/png',bytes:20*1024*1024+1}]);
    await f.page.waitForFunction(()=>document.querySelector('.upload-note.warn')?.textContent.includes('20 MiB'));
    assert.equal(f.uploads.length,0);assert.equal(await f.page.$('.attachment-trigger'),null);assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

for(const method of ['picker','drop'])test(`image ${method} stays with the original reply while uploading`,{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.click('.cmp-head [aria-label="닫기"]');await f.page.keyboard.press('r');f.field='.reply-box textarea';
    await f.page.waitForSelector(f.field);await f.page.focus(f.field);
    const first=await f.page.$eval('.reply-box',el=>el.dataset.answerTask);
    await attachFiles(f,method);await wait(()=>f.uploads.length===1);
    await f.page.click('[aria-label="스레드 닫기"]');await f.page.waitForSelector('.reply-box',{hidden:true});
    await f.page.$$eval('[data-post][data-selection-task]',(els,first)=>els.find(el=>el.dataset.selectionTask!==first).click(),first);await f.page.waitForSelector(f.field);
    const second=await f.page.$eval('.reply-box',el=>el.dataset.answerTask);assert.notEqual(first,second);
    f.uploads[0].finish();
    await f.page.waitForFunction(first=>JSON.parse(localStorage.getItem('agent-desk.drafts.v1')||'{}')[`images:reply:${first}`]?.value[0]?.status==='ready',{},first);
    assert.equal(await f.page.$('.attachment-trigger'),null);
    await f.page.click('[aria-label="스레드 닫기"]');await f.page.waitForSelector('.reply-box',{hidden:true});
    await f.page.$$eval('[data-post][data-selection-task]',(els,first)=>els.find(el=>el.dataset.selectionTask===first).click(),first);
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
    assert.equal(await f.page.$eval('.reply-box',el=>el.dataset.answerTask),first);assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

for(const method of ['picker','drop'])test(`explicit image ${method} works in Vim normal mode`,{timeout:30000},async()=>{
  const f=await fixture('vim');try{
    await f.page.keyboard.type('@측정 설명');await f.page.keyboard.press('Escape');
    await attachFiles(f,method);await wait(()=>f.uploads.length===1);f.uploads[0].finish();
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
    await f.page.click('.cmp-actions .primary');await wait(()=>f.sends.length===1);
    assert.match(f.sends[0].text,/첨부 이미지/);assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

const nativeImage=async(f)=>f.page.evaluate(()=>{
  window.__AGENT_DESK_APP__=true;window.dispatchEvent(new Event('desk-app'));
  window.__imageCalls=[];
  window.__TAURI__={core:{invoke:(command,args)=>{window.__imageCalls.push({command,args});return new Promise((resolve,reject)=>{window.__finishImage=resolve;window.__failImage=reject;});}}};
  window.dispatchEvent(new CustomEvent('desk-drop',{detail:{paths:['/local/native.png'],images:[{id:'native-ticket',path:'/local/native.png',name:'native.png',size:70,type:'image/png'}]}}));
});
const finishNative=async(f,array=false)=>f.page.evaluate(({pixel,array})=>{const bytes=Uint8Array.from(atob(pixel),c=>c.charCodeAt(0));window.__finishImage(array?Array.from(bytes):bytes.buffer);},{pixel:PIXEL,array});

test('native image without read capability keeps the existing path attachment',{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.keyboard.type('@측정 설명');
    await f.page.evaluate(()=>{
      window.__AGENT_DESK_APP__=true;window.dispatchEvent(new Event('desk-app'));
      window.__imageCalls=[];
      window.__TAURI__={core:{invoke:(...args)=>{window.__imageCalls.push(args);return Promise.reject('unexpected image read');}}};
      window.dispatchEvent(new CustomEvent('desk-drop',{detail:{paths:['/local/native.png'],images:[]}}));
    });
    await f.page.waitForFunction(()=>document.querySelector('.cmp-field textarea')?.value.includes('/local/native.png'));
    assert.equal(await f.page.$('.attachment-trigger'),null);
    assert.equal(f.uploads.length,0);
    assert.deepEqual(await f.page.evaluate(()=>window.__imageCalls),[]);
    await f.page.click('.cmp-actions .primary');await wait(()=>f.sends.length===1);
    assert.ok(f.sends[0].text.includes('`/local/native.png`'));
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

for(const array of [false,true])test(`native image reserves the draft before IPC and sends a thumbnail (array=${array})`,{timeout:30000},async()=>{
  const f=await fixture();try{
    f.control.recordSent=true;await f.page.keyboard.type('@측정 설명');await nativeImage(f);
    await f.page.waitForSelector('.attachment-trigger');assert.ok(await f.page.$eval('.cmp-actions .primary',el=>el.disabled));
    assert.equal(await f.page.$eval(f.field,el=>el.value),'@측정 설명');assert.equal(f.uploads.length,0);
    assert.deepEqual(await f.page.evaluate(()=>window.__imageCalls),[{command:'desk_take_dropped_image',args:{id:'native-ticket'}}]);
    await finishNative(f,array);await wait(()=>f.uploads.length===1);assert.equal(f.uploads[0].url.searchParams.get('image'),'1');
    await f.page.waitForFunction(()=>document.querySelector('.attachment-bubble img')?.naturalWidth===1);
    f.uploads[0].finish();await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
    await f.page.click('.cmp-actions .primary');await wait(()=>f.sends.length===1);
    assert.equal(f.sends[0].text.includes('/local/native.png'),false);assert.match(f.sends[0].text,/첨부 이미지/);
    await f.page.reload({waitUntil:'domcontentloaded'});await f.page.waitForFunction(()=>document.querySelector('.image-attachments.sent img')?.naturalWidth===1);
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test('removing a native image before IPC resolves never restores or uploads it',{timeout:30000},async()=>{
  const f=await fixture();try{
    await nativeImage(f);await f.page.waitForSelector('[aria-label="native.png 첨부 제거"]');
    await f.page.click('[aria-label="native.png 첨부 제거"]');await finishNative(f);
    await f.page.waitForSelector('.attachment-trigger',{hidden:true});
    assert.equal(f.uploads.length,0);assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test('an image filename without a browser MIME type still joins attachments',{timeout:30000},async()=>{
  const f=await fixture();try{
    await attachFiles(f,'picker',[{name:'photo.PNG',type:''}]);await wait(()=>f.uploads.length===1);
    assert.equal(f.uploads[0].url.searchParams.get('image'),'1');
    await f.page.waitForFunction(()=>document.querySelector('.attachment-bubble img')?.naturalWidth===1);
    f.uploads[0].finish();await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
    assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test('a native read follows its original reply when the user changes threads',{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.click('.cmp-head [aria-label="닫기"]');await f.page.keyboard.press('r');f.field='.reply-box textarea';
    await f.page.waitForSelector(f.field);await f.page.focus(f.field);
    const first=await f.page.$eval('.reply-box',el=>el.dataset.answerTask);
    await nativeImage(f);await f.page.waitForSelector('.attachment-trigger');
    assert.ok(await f.page.$eval('.reply-tools .primary',el=>el.disabled));
    await f.page.click('[aria-label="스레드 닫기"]');await f.page.waitForSelector('.reply-box',{hidden:true});
    await f.page.$$eval('[data-post][data-selection-task]',(els,first)=>els.find(el=>el.dataset.selectionTask!==first).click(),first);await f.page.waitForSelector(f.field);
    await finishNative(f);await wait(()=>f.uploads.length===1);f.uploads[0].finish();
    await f.page.waitForFunction(first=>JSON.parse(localStorage.getItem('agent-desk.drafts.v1')||'{}')[`images:reply:${first}`]?.value[0]?.status==='ready',{},first);
    assert.equal(await f.page.$('.attachment-trigger'),null);
    await f.page.click('[aria-label="스레드 닫기"]');await f.page.waitForSelector('.reply-box',{hidden:true});
    await f.page.$$eval('[data-post][data-selection-task]',(els,first)=>els.find(el=>el.dataset.selectionTask===first).click(),first);
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('첨부 준비됨'));
    assert.equal(await f.page.$eval('.reply-box',el=>el.dataset.answerTask),first);assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test('a failed native read remains visible and blocked until removed',{timeout:30000},async()=>{
  const f=await fixture();try{
    await f.page.keyboard.type('@측정 설명');await nativeImage(f);
    await f.page.evaluate(()=>window.__failImage('파일을 읽지 못했습니다'));
    await f.page.waitForFunction(()=>document.querySelector('.image-attachments')?.textContent.includes('파일을 읽지 못했습니다'));
    assert.ok(await f.page.$eval('.cmp-actions .primary',el=>el.disabled));assert.equal(f.uploads.length,0);
    await f.page.click('[aria-label="native.png 첨부 제거"]');await f.page.waitForSelector('.attachment-trigger',{hidden:true});
    assert.equal(await f.page.$eval('.cmp-actions .primary',el=>el.disabled),false);assert.deepEqual(f.errors,[]);
  }finally{await f.close();}
});

test('repeat preview and submission preserve interval and count without an immediate send',{timeout:30000},async()=>{
 const f=await fixture();try{
   await f.page.click('.cmp-head [aria-label="닫기"]');
   await f.page.keyboard.press('r');
   const field='.reply-box textarea';
   await f.page.waitForSelector(field);
   await f.page.focus(field);
   await f.page.keyboard.type('#repeat {+1h:5} inspect');
   await f.page.waitForFunction(()=>document.querySelector('.reply-note')?.textContent.includes('1시간마다 · 5회'));
   await f.page.click('.reply-tools .primary');
   await wait(()=>f.scheduled.length===1);
   const {text,scheduled_at}=f.scheduled[0].body;
   assert.deepEqual(scheduled_at.repeat,{every:'+1h',count:5});
   assert.ok(Math.abs(Date.parse(scheduled_at.at)-Date.now()-3600000)<5000);
   assert.equal(text,'inspect');
   assert.equal(f.sends.length,0);
   assert.deepEqual(f.errors,[]);
 } finally {await f.close();}
});

test('repeat asks for confirmation if fewer slots remain than previewed',{timeout:30000},async()=>{
  const f=await fixture();
  try {
    await f.page.click('.cmp-head [aria-label="닫기"]');
    await f.page.keyboard.press('r');
    await f.page.waitForSelector('.reply-box textarea');
    await f.page.focus('.reply-box textarea');
    await f.page.evaluate(()=>Date.now=()=>Date.parse('2026-12-22T10:00:59.000Z'));
    await f.page.keyboard.type('#repeat {+1m:~2026-12-22 10:03Z} inspect');
    const preview=n=>f.page.waitForFunction(n=>document.querySelector('.reply-note')?.textContent.includes(n+'회'),{},n);
    await preview(2);
    await f.page.evaluate(()=>Date.now=()=>Date.parse('2026-12-22T10:01:01.000Z'));
    await f.page.click('.reply-tools .primary');
    await preview(1);
    assert.equal(f.scheduled.length,0);
    await f.page.click('.reply-tools .primary');
    await wait(()=>f.scheduled.length===1);
    assert.equal(f.scheduled[0].body.scheduled_at.at,'2026-12-22T10:02:01.000Z');
  } finally {await f.close();}
});

for (const mode of ['emacs','vim']) test(`repeat edit uses public syntax and preserves schedule (${mode})`,{timeout:30000},async()=>{
 const at='2029-12-25T01:02:03.456Z';
 const f=await fixture(mode,false,undefined,[{id:'repeat-edit',text:'inspect',scheduled_at:at,repeat:{every:'+1d',count:5,sent:2}}]);
 try{
   await f.page.click('.cmp-head [aria-label="닫기"]');
   await f.page.keyboard.press('r');
   await f.page.waitForSelector('.queued [title="대기열에서 빼서 입력창에서 고치기"]');
   await f.page.click('.queued [title="대기열에서 빼서 입력창에서 고치기"]');
   await f.page.waitForFunction(()=>{
     const field=document.querySelector('.reply-box textarea, .reply-box .cm-content');
     const text=field?.value??field?.textContent??'';
     return text.startsWith('#repeat {2029-')&&!text.includes('@');
   });
   await f.page.click('.reply-tools .primary');
   await wait(()=>f.scheduled.length>0);
   assert.deepEqual(f.scheduled[0].body.scheduled_at,{at,repeat:{every:'+1d',count:3}});
   assert.equal(f.scheduled[0].body.text,'inspect');
   assert.equal(f.sends.length,0);
   assert.deepEqual(f.errors,[]);
 }finally{await f.close();}
});

test('repeat edit advances an elapsed slot and shows the new time before saving',{timeout:30000},async()=>{
 const at='2029-12-25T01:02:00.000Z';
 const f=await fixture('emacs',false,undefined,[{id:'repeat-edit',text:'inspect',scheduled_at:at,repeat:{every:'+1m',count:5,sent:2}}]);
 try{
   await f.page.evaluate(at=>Date.now=()=>Date.parse(at)-1000,at);
   await f.page.click('.cmp-head [aria-label="닫기"]');await f.page.keyboard.press('r');
   await f.page.waitForSelector('.queued [title="대기열에서 빼서 입력창에서 고치기"]');
   await f.page.click('.queued [title="대기열에서 빼서 입력창에서 고치기"]');
   await f.page.waitForFunction(()=>document.querySelector('.reply-box textarea')?.value.startsWith('#repeat'));
   await f.page.evaluate(at=>Date.now=()=>Date.parse(at)+1000,at);
   await f.page.click('.reply-tools .primary');
   await f.page.waitForFunction(()=>document.querySelector('.reply-note')?.textContent.includes('지금 한 번 전송'));
   assert.equal(f.scheduled.length,0);
   await f.page.click('.reply-tools .primary');
   await wait(()=>f.scheduled.length>0);
   assert.deepEqual(f.scheduled[0].body.scheduled_at,{at:'2029-12-25T01:02:00.000Z',repeat:{every:'+1m',count:3},catchUp:true});
   assert.deepEqual(f.errors,[]);
 }finally{await f.close();}
});

test('대화의 일반 URL과 인라인·블록 코드 URL이 링크로 표시된다',{timeout:30000},async()=>{
 const url='https://example.com/a_(b)?x=1&y=2';
 const message=`일반 ${url}\n\n인라인 \`${url}\`\n\n\`\`\`javascript\nconst url = "${url}";\n\`\`\`\n\n[기존 링크](https://example.org/)\n\n[\`https://example.org/display\`](https://example.org/intended)`;
 const f=await fixture('emacs',false,message);
 try{
   await f.page.click('.cmp-head [aria-label="닫기"]');
   await f.page.waitForSelector('.md code a.code-url');
   assert.ok(await f.page.$('.md pre code a.code-url'));
   const links=await f.page.$$eval('.md a',els=>els.map(a=>({text:a.textContent,href:a.href})));
   assert.ok(links.some(a=>a.text==='기존 링크'&&a.href==='https://example.org/'));
   assert.ok(links.filter(a=>a.href===url).length>=3);
   assert.ok(links.some(a=>a.text==='https://example.org/display'&&a.href==='https://example.org/intended'));
   assert.ok(!links.some(a=>a.href==='https://example.org/display'));
   assert.equal(await f.page.$('.md a a'),null);
   assert.ok(await f.page.$eval('.md pre code',e=>e.textContent.includes('const url = "https://example.com/a_(b)?x=1&y=2";')));
   assert.deepEqual(f.errors,[]);
 }finally{await f.close();}
});
