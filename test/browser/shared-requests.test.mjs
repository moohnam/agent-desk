import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {other,until} from '../hub/collaboration-fixture.ts';
import {all,columns,desk,engine,shot,writes} from './shared-desk.mjs';
import {chooseSelect} from './select-control.mjs';

// Requests to shared threads from the desk's own reply box and new work drawer.
const read={checkedAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'};
const hello=(d,more=[])=>d.hello({type:'hello',runnerId:'local',host:'mac',sessions:[],capabilities:{engines:['claude','codex','pi'],close:true,modelCatalogs:{
  claude:{engine:'claude',...read,models:[{id:'claude-opus-9',label:'Opus 9',aliases:['opus'],efforts:['low','high'],isDefault:true},{id:'claude-haiku-9',label:'Haiku 9',aliases:['haiku'],efforts:['low']},...more]},
  // Read, too: until then a tag nobody knows is held, as it may be one of its models.
  codex:{engine:'codex',...read,models:[]}}}});
const column=d=>columns([{id:'shared',title:'공유',filter:{projectIds:[d.id(d.project)]}},all]);
/** Every request the page sends to the shared workspace. */
function requests(page){
  const list=[];
  page.on('request',r=>{if(['POST','DELETE'].includes(r.method())&&/\/api\/workspaces\/[^/]+\/(tasks|approvals)/.test(r.url()))
    list.push({path:new URL(r.url()).pathname.replace(/^\/api\/workspaces\/[^/]+/,''),method:r.method(),operation:r.headers()['x-desk-operation-id'],body:r.postData()?JSON.parse(r.postData()):undefined});});
  return list;
}
const openThread=async(page,text)=>{
  await page.waitForFunction(text=>[...document.querySelectorAll('section[data-col="shared"] article')].some(e=>e.innerText.includes(text)),{polling:100},text);
  await page.evaluate(text=>[...document.querySelectorAll('section[data-col="shared"] article')].find(e=>e.innerText.includes(text)).click(),text);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.thread .shared-reply textarea',{visible:true});
};
const box='.thread .shared-reply textarea',right='.thread .shared-right',send='.thread .shared-reply .btn.primary';
const write=async(page,text,at=box)=>{
  await page.focus(at);
  await page.$eval(at,e=>e.select());
  await page.keyboard.press('Backspace');
  if(text)await page.keyboard.type(text);
};
const shows=(page,at,wanted)=>page.waitForFunction((at,wanted)=>document.querySelector(at)?.innerText.includes(wanted),{polling:100},at,wanted)
  .catch(async()=>assert.fail(`${at}: ${await page.evaluate(at=>document.querySelector(at)?.innerText,at)}, 기대 ${wanted}`));
/** What the next request runs with is in the details of the header, and only there. */
const runs=async(page,wanted)=>{
  const toggle='.thread .thread-details-toggle',open=()=>page.$eval(toggle,e=>e.getAttribute('aria-expanded')==='true');
  if(!await open())await page.click(toggle);
  await page.waitForFunction(wanted=>[...document.querySelectorAll('.thread .thread-head .meta > span')].some(e=>e.innerText===wanted),{polling:100},wanted)
    .catch(async()=>assert.fail(`${await page.$eval('.thread .thread-head .meta',e=>e.innerText)}, 기대 ${wanted}`));
  await page.click(toggle);assert.equal(await open(),false);
};
const enabled=(page,at)=>page.waitForFunction(at=>document.querySelector(at)&&!document.querySelector(at).disabled,{polling:100},at);
/** Resizes, and waits for the reply box of that layout: the thread is made anew on the way between a PC and a phone. */
const resize=async(page,width,height,at=box)=>{
  await page.setViewport({width,height});
  await page.waitForFunction((at,width)=>{const r=document.querySelector(at)?.getBoundingClientRect();return r?.width>0&&r.height>0&&r.left>=0&&r.right<=width;},{polling:100},(width<=760?'.deck.phone ':'.thread-split ')+at,width);
};
const value=(page,at=box)=>page.$eval(at,e=>e.value);
const turns=d=>d.farDb.prepare('SELECT thread,author,writing,state,text FROM turns ORDER BY seq').all();
const role=(d,value)=>{
  if(d.s.state(d.me,d.project).members.find(m=>m.id===d.me.id).role==='Owner')d.s.change(d.me,d.project,other.id,'준호','Owner');
  d.s.change(other,d.project,d.me.id,'민지',value);
};

test('답장은 언제나 읽기 전용에서 시작하고, 권한 버튼은 글 맨 앞의 #write를 넣고 뺀다',{timeout:90_000},async t=>{
  engine(t,`answer('네, 확인했습니다');`);
  let second;
  const d=await desk(t,f=>{f.run(f.me,'첫 질문','첫 답변');second=f.s.fork(other,f.project,'둘째 스레드');f.run(other,'둘째 질문','둘째 답변',second);});
  hello(d);
  // What an earlier version kept here cannot make a request write.
  const page=await d.open({...column(d),'agent-desk.sharedChoices.v1':{[d.id(d.thread)]:{write_epoch:0,at:Date.now()}}}),sent=requests(page);
  await openThread(page,'첫 답변');
  await writes(page,false,right);
  assert.equal(await page.$('.thread .shared-reply select'),null);
  await runs(page,'Claude · Opus 9');assert.equal(await page.$('.thread .shared-audience'),null);assert.equal(await page.$eval(box,e=>e.placeholder),'');
  await write(page,'그냥 봐 주세요');await enabled(page,send);
  await shot(page,'reply-read');
  await page.click(send);
  await d.text(page,'네, 확인했습니다');
  assert.equal(await page.$eval(box,e=>e.value),'');
  assert.deepEqual([sent[0].body.shown_write,sent[0].body.write,sent[0].body.write_epoch],[false,undefined,undefined]);
  // `#write` is for this request only.
  await write(page,'#write 고쳐 주세요');
  await writes(page,true,right);await enabled(page,send);
  await page.click(send);
  await until(()=>turns(d).at(-1).text.includes('고쳐 주세요')&&turns(d).at(-1).state==='done');
  assert.deepEqual([sent[1].body.shown_write,sent[1].body.write],[true,undefined]);
  assert.equal(turns(d).at(-1).writing,1);
  await writes(page,false,right);
  // The button writes the tag and takes it out, and leaves the caret by the same letter.
  await write(page,'가나 #write 는 글');
  await page.$eval(box,e=>e.setSelectionRange(1,1));
  const caret=()=>page.$eval(box,e=>[e.selectionStart,e.selectionEnd,e===document.activeElement]);
  await page.click(right);await writes(page,true,right);
  assert.equal(await value(page),'#write 가나 #write 는 글');assert.deepEqual(await caret(),[8,8,true]);
  await page.waitForSelector('.toast',{hidden:true});await shot(page,'reply-write');
  await page.click(right);await writes(page,false,right);
  assert.equal(await value(page),'가나 #write 는 글');assert.deepEqual(await caret(),[1,1,true]);
  // It is undone as typing is, and works from the keyboard, where it stays on the button.
  await page.click(right);await writes(page,true,right);
  await page.evaluate(()=>document.execCommand('undo'));await writes(page,false,right);assert.equal(await value(page),'가나 #write 는 글');
  await page.focus(right);await page.keyboard.press('Space');await writes(page,true,right);
  assert.equal(await page.evaluate(()=>document.activeElement.classList.contains('shared-right')),true);
  await page.keyboard.press('Enter');await writes(page,false,right);
  // Letters still being composed are kept.
  const cdp=await page.createCDPSession();
  await write(page,'');await cdp.send('Input.imeSetComposition',{text:'한',selectionStart:1,selectionEnd:1});
  await page.click(right);await writes(page,true,right);assert.equal(await value(page),'#write 한');
  // Empty, it can be asked for first, but is not sent alone.
  await write(page,'');await writes(page,false,right);await page.click(right);await writes(page,true,right);
  assert.equal(await value(page),'#write ');assert.equal(await page.$eval(send,e=>e.disabled),true);
  // It is only in the text: another thread has its own, and a reload keeps it with the text.
  await page.keyboard.type('남은 글');
  await openThread(page,'둘째 답변');await writes(page,false,right);
  await page.reload({waitUntil:'domcontentloaded'});
  await openThread(page,'첫 답변');await writes(page,true,right);assert.equal(await value(page),'#write 남은 글');
  // A viewer cannot turn it on, and hears why; what was typed can be taken out.
  role(d,'Viewer');
  await shows(page,'.thread .shared-reply','Viewer는 쓰기를 요청할 수 없습니다');
  assert.equal(await page.$eval(send,e=>e.disabled),true);
  await page.click(right);await writes(page,false,right);assert.equal(await value(page),'남은 글');
  assert.equal(await page.$eval(right,e=>e.getAttribute('aria-disabled')),'true');
  await page.click(right);await shows(page,'.toast','뷰어는 쓰기를 요청할 수 없습니다');await writes(page,false,right);
  await shot(page,'reply-viewer');
  d.s.change(other,d.project,d.me.id,'민지','Editor');
  await page.waitForFunction(at=>!document.querySelector(at).hasAttribute('aria-disabled'),{polling:100},right);await writes(page,false,right);
  // On a phone the new work drawer covers the thread until it is closed.
  await resize(page,390,844);await page.click('button[aria-label="새 작업"]');
  await page.waitForFunction(at=>{const e=document.querySelector(at),r=e?.getBoundingClientRect();return r&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));},{polling:100},right);
  await page.click(right);await writes(page,true,right);await page.waitForSelector('.toast',{hidden:true});await shot(page,'reply-write-phone');
  assert.deepEqual(d.errors,[]);
});

test('Vim 입력에서도 권한 버튼이 글과 커서를 지킨다',{timeout:60_000},async t=>{
  engine(t,`answer('끝났습니다');`);
  const d=await desk(t,f=>f.run(f.me,'질문','답변'));hello(d);
  const page=await d.open(column(d)),vim='.thread .shared-reply .cm-content';
  await page.evaluate(()=>localStorage.setItem('agent-desk.editor-mode','vim'));await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>[...document.querySelectorAll('section[data-col="shared"] article')].some(e=>e.innerText.includes('답변')),{polling:100});
  await page.evaluate(()=>[...document.querySelectorAll('section[data-col="shared"] article')].find(e=>e.innerText.includes('답변')).click());
  await page.keyboard.press('Enter');await page.waitForSelector(vim,{visible:true});
  const line=()=>page.$eval(vim,e=>e.innerText.trimEnd());
  await page.click(vim);await page.keyboard.type('abc');
  await page.click(right);await writes(page,true,right);assert.equal(await line(),'#write abc');
  await page.keyboard.type('d');assert.equal(await line(),'#write abcd');
  await page.keyboard.press('Escape');await page.click(right);await writes(page,false,right);assert.equal(await line(),'abcd');
  await page.keyboard.press('u');await writes(page,true,right);assert.equal(await line(),'#write abcd');
  assert.deepEqual(d.errors,[]);
});

test('태그만 쓴 입력은 보내지 않을 뿐 문제로 알리지 않는다',{timeout:90_000},async t=>{
  engine(t,`answer('끝났습니다');`);
  const d=await desk(t,f=>f.run(f.me,'질문','답변'));hello(d);
  const page=await d.open(column(d)),sent=requests(page),input='.compose textarea',post='.compose .cmp-actions .btn.primary';
  await openThread(page,'답변');await runs(page,'Claude · Opus 9');
  // The new work drawer would cover the thread on a phone.
  await page.click('.compose button[aria-label="닫기"]');
  const notes=()=>page.$$eval('.thread .shared-reply .reply-note',list=>list.map(e=>e.innerText));
  const name=(at=box)=>page.$eval(at,e=>e.getAttribute('aria-label')),height=()=>page.$eval('.thread .shared-reply .inline-reply',e=>e.offsetHeight);
  // Opening the details reads nothing more: the reply box has read the engines.
  let asked=0;page.on('request',r=>{if(r.postData()?.includes('"action":"engines"'))asked++;});
  await page.click('.thread .thread-details-toggle');await shows(page,'.thread .thread-head .meta','Claude · Opus 9');await shot(page,'quiet-details');
  await page.click('.thread .thread-details-toggle');assert.equal(asked,0);
  const tall=await height();assert.equal(await name(),'대화 입력');await shot(page,'quiet-empty');
  for(const text of ['#write ','#haiku ','#high ','#write #haiku #low ']){
    await write(page,text);await writes(page,text.startsWith('#write'),right);
    for(const key of ['Enter','Meta+Enter']){if(key==='Enter')await page.keyboard.press('Enter');else{await page.keyboard.down('Meta');await page.keyboard.press('Enter');await page.keyboard.up('Meta');}}
    assert.deepEqual((await notes()).filter(x=>x.includes('입력하세요')),[],text);assert.equal(await page.$('.thread .shared-reply [role=alert]'),null,text);
    assert.equal(await page.$eval(send,e=>e.disabled),true,text);
  }
  await write(page,'#write ');await page.keyboard.press('Escape');await shot(page,'quiet-write');
  // What is wrong with the tags themselves is still told.
  await write(page,'#agy ');await shows(page,'.thread .shared-reply [role=alert]','사용할 수 없습니다');
  await write(page,'#write #auto ');await shows(page,'.thread .shared-reply [role=alert]','하나씩 승인');
  // On a phone the empty box is as high as with text.
  await write(page,'');await resize(page,390,844);
  const empty=await height();await page.evaluate(()=>document.activeElement?.blur());await shot(page,'quiet-empty-phone');
  await write(page,'가');assert.equal(await height(),empty);assert.equal(empty,tall);
  await write(page,'#write ');await page.keyboard.press('Escape');await shot(page,'quiet-write-phone');
  await write(page,'');
  // The new work drawer says as little, also when asked to send.
  const submit=async()=>{await page.keyboard.down('Meta');await page.keyboard.press('Enter');await page.keyboard.up('Meta');await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));};
  await resize(page,1400,900);await page.evaluate(()=>document.activeElement?.blur());await page.keyboard.press('i');
  await page.waitForSelector(input,{visible:true});
  for(const text of ['@공유 ','@공유 #write ']){
    await write(page,text,input);await shows(page,'.compose','새 공유 스레드');await writes(page,text.includes('#write'),'.compose .shared-right');
    assert.equal((await page.$eval('.compose',e=>e.innerText)).includes('입력하세요'),false,text);assert.equal(await page.$eval(post,e=>e.disabled),true,text);
    await submit();assert.equal(await page.$('.compose .error, .compose [role=alert]'),null,text);
  }
  await shot(page,'quiet-new-work');
  await write(page,'@공유 #agy ',input);await shows(page,'.compose','사용할 수 없습니다');await submit();await shows(page,'.compose [role=alert]','사용할 수 없습니다');
  await write(page,'',input);
  // The Vim input is as empty and has the same name.
  await page.evaluate(()=>localStorage.setItem('agent-desk.editor-mode','vim'));await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>[...document.querySelectorAll('section[data-col="shared"] article')].some(e=>e.innerText.includes('답변')),{polling:100});
  await page.evaluate(()=>[...document.querySelectorAll('section[data-col="shared"] article')].find(e=>e.innerText.includes('답변')).click());
  await page.keyboard.press('Enter');
  const vim='.thread .shared-reply .cm-content';await page.waitForSelector(vim,{visible:true});
  assert.equal(await page.$(vim+' .cm-placeholder'),null);assert.equal(await name(vim),'대화 입력');
  assert.equal(sent.length,0);assert.deepEqual(d.errors,[]);
});

test('읽기와 쓰기 아이콘은 개인 작업의 첨부 버튼과 같은 자리에 같은 크기로 있다',{timeout:90_000},async t=>{
  engine(t,`answer('끝났습니다');`);
  const d=await desk(t,f=>f.run(f.me,'질문','답변'));hello(d);
  const page=await d.open(column(d)),field='.thread .inline-reply [data-desk-input], .thread .inline-reply textarea';
  const open=async(col,text)=>{
    const post=()=>page.evaluate((col,text)=>{const e=[...document.querySelectorAll(`section[data-col="${col}"] article`)].find(e=>e.innerText.includes(text));e?.click();return !!e;},col,text);
    await until(post);await page.keyboard.press('Enter');
    await page.waitForFunction((shared,field)=>!!document.querySelector('.thread .shared-reply')===shared&&document.querySelector(field),{polling:100},col==='shared',field);
    if(await page.evaluate(()=>localStorage.getItem('agent-desk.editor-mode'))==='vim')await page.waitForSelector('.thread .inline-reply .cm-content');
  };
  /** Where the button is in the box, how it is drawn, and where the text starts. */
  const placed=(at='.thread .inline-reply',text=field)=>page.evaluate((root,field)=>{
    const box=document.querySelector(root),b=box.querySelector('.attach'),svg=b.querySelector('svg'),at=b.getBoundingClientRect(),of=box.getBoundingClientRect(),icon=svg.getBoundingClientRect(),{strokeWidth}=getComputedStyle(svg);
    const input=document.querySelector(field),line=input.querySelector('.cm-line')??input;
    const px=n=>Math.round(n*100)/100;
    return {left:px(at.left-of.left),bottom:px(of.bottom-at.bottom),width:px(at.width),height:px(at.height),icon:[px(icon.width),px(icon.height),px(icon.left-at.left),px(icon.top-at.top),strokeWidth],box:px(of.height),text:[getComputedStyle(line).paddingLeft,getComputedStyle(line).paddingRight]};
  },at,text);
  const type=async text=>{
    await page.focus(field);
    for(const [i,line] of text.split('\n').entries()){if(i){await page.keyboard.down('Shift');await page.keyboard.press('Enter');await page.keyboard.up('Shift');}await page.keyboard.type(line);}
  };
  const clear=async()=>{await page.focus(field);await page.keyboard.down('Meta');await page.keyboard.press('a',{commands:['SelectAll']});await page.keyboard.up('Meta');await page.keyboard.press('Backspace');};
  const look=async(name,mode)=>{
    const seen={};
    for(const [size,width,height] of [['wide',1400,900],['phone',390,844]]){
      await resize(page,width,height,'.thread .inline-reply');
      if(name==='write'){
        await page.click(right);await writes(page,true,right);
        assert.equal(...await page.$eval(right,e=>{const probe=document.body.appendChild(document.createElement('i'));probe.style.color='var(--warn)';const warn=getComputedStyle(probe).color;probe.remove();return [getComputedStyle(e).color,warn];}));
      }
      seen[size+' empty']=await placed();await shot(page,`icon-${mode}-${name}-${size}`);
      await type('한 줄\n두 줄');await page.waitForSelector('.thread .cmp-field.multiline');
      seen[size+' lines']=await placed();await shot(page,`icon-${mode}-${name}-${size}-lines`);
      await clear();await page.waitForSelector('.thread .cmp-field:not(.multiline)');
    }
    await resize(page,1400,900,'.thread .inline-reply');
    return seen;
  };
  // The new work drawer has it where it attaches files, too.
  await page.waitForSelector('.compose textarea');
  for(const [size,width,height] of [['wide',1400,900],['phone',390,844]]){
    await page.setViewport({width,height});
    const drawer=async(text,name)=>{await write(page,text,'.compose textarea');await page.waitForSelector(`.compose .cmp-field > ${name}`);await shot(page,`icon-drawer-${size}-${name.replace(/\W+/g,'')}`);return placed('.compose .cmp-field','.compose textarea');};
    const own=await drawer('@로컬 할 일','.attach:not(.shared-right)');
    assert.deepEqual(await drawer('@공유 할 일','.shared-right[aria-pressed=false]'),own,size);
    assert.deepEqual(await drawer('@공유 #write 할 일','.shared-right[aria-pressed=true]'),own,size);
  }
  await write(page,'','.compose textarea');await page.setViewport({width:1400,height:900});
  // It would cover the thread on a phone. It stays closed.
  await page.waitForSelector('.compose button[aria-label="닫기"]');await page.click('.compose button[aria-label="닫기"]');
  for(const mode of ['plain','vim']){
    await page.setViewport({width:1400,height:900});
    await page.evaluate(mode=>localStorage.setItem('agent-desk.editor-mode',mode),mode);await page.reload({waitUntil:'domcontentloaded'});
    await open('all','로컬 질문');const own=await look('own',mode);
    await open('shared','답변');await writes(page,false,right);
    assert.deepEqual(await look('read',mode),own,mode);
    assert.deepEqual(await look('write',mode),own,mode);
  }
  assert.deepEqual(d.errors,[]);
});

test('태그로 고른 엔진과 강도는 그 스레드의 다음 요청에 이어진다',{timeout:90_000},async t=>{
  engine(t,`answer('끝났습니다');`);
  let second;
  const d=await desk(t,f=>{f.run(f.me,'질문','첫 답변');second=f.s.fork(other,f.project,'둘째');f.run(other,'둘째 질문','둘째 답변',second);});hello(d);
  const page=await d.open(column(d)),sent=requests(page);
  await openThread(page,'첫 답변');
  await runs(page,'Claude · Opus 9');
  const last=()=>({...d.farDb.prepare('SELECT engine,model,effort,writing FROM turns ORDER BY seq DESC').get()});
  const say=async text=>{const before=turns(d).length;await write(page,text);await enabled(page,send);await page.click(send);await until(()=>turns(d).length===before+1&&turns(d).at(-1).state==='done');};
  await say('#low 봐 주세요');assert.deepEqual(last(),{engine:'claude',model:null,effort:'low',writing:0});
  await say('#haiku 봐 주세요');assert.deepEqual(last(),{engine:'claude',model:'claude-haiku-9',effort:'low',writing:0},'모델만 바꾸면 강도는 남는다');
  await runs(page,'Claude · Haiku 9 · low');
  await say('#write 고쳐 주세요');assert.deepEqual(last(),{engine:'claude',model:'claude-haiku-9',effort:'low',writing:1});
  await page.reload({waitUntil:'domcontentloaded'});await openThread(page,'첫 답변');
  await runs(page,'Claude · Haiku 9 · low');await writes(page,false,right);
  await openThread(page,'둘째 답변');await runs(page,'Claude · Opus 9');
  assert.equal(sent.length,3);assert.deepEqual(d.errors,[]);
});

test('보내지 못한 요청은 같은 ID로 다시 보내고, 권한이 바뀐 요청은 저절로 다시 보내지 않는다',{timeout:90_000},async t=>{
  engine(t,`answer('끝났습니다');`);
  const d=await desk(t,f=>f.run(f.me,'질문','답변')),page=await d.open(column(d)),sent=requests(page);
  hello(d);
  await openThread(page,'답변');
  await page.setRequestInterception(true);
  let lose=2;
  page.on('request',r=>{
    if(!lose||r.method()!=='POST'||!r.url().endsWith('/messages'))return void r.continue();
    lose--;
    // The hub gets it, but its answer is lost, also when the page asks again by itself.
    void d.http(new URL(r.url()).pathname,{method:'POST',headers:{'x-desk-operation-id':r.headers()['x-desk-operation-id']},body:JSON.parse(r.postData())}).then(()=>r.abort());
  });
  await write(page,'한 번만 실행해 주세요');await enabled(page,send);
  await page.click(send);
  await shows(page,'.thread .shared-reply','한 번만 실행합니다');
  assert.equal(await page.$eval(box,e=>e.value),'한 번만 실행해 주세요');
  await page.click(send);
  await page.waitForFunction(box=>document.querySelector(box).value==='',{polling:100},box);
  assert.equal(sent.length,3);assert.equal(new Set(sent.map(r=>r.operation)).size,1);
  assert.equal(turns(d).filter(r=>r.text.includes('한 번만 실행')).length,1);
  // The hub reads another right than the page showed.
  await write(page,'#write 쓰기로 보낼 글');await enabled(page,send);
  await page.evaluate(()=>{const real=window.fetch;window.fetch=(url,init)=>{
    if(String(url).endsWith('/messages')&&!window.changed){window.changed=1;const body=JSON.parse(init.body);body.shown_write=false;return real(url,{...init,body:JSON.stringify(body)});}
    return real(url,init);};});
  const before=turns(d).length;
  await page.click(send);
  await shows(page,'.thread .shared-reply','화면에 표시한 권한과 실제 권한이 다릅니다');
  await shot(page,'reply-refused');
  await new Promise(resolve=>setTimeout(resolve,1500));
  assert.equal(turns(d).length,before);
  assert.equal(await page.$eval(box,e=>e.value),'#write 쓰기로 보낼 글');await writes(page,true,right);
  // Sent again by the user, it is still the same request.
  await page.click(send);
  await until(()=>turns(d).length===before+1);
  assert.equal(sent.at(-1).operation,sent.at(-2).operation);
  assert.deepEqual(d.errors,[]);
});

test('다시 보낸 요청이 그사이 취소됐으면 보냈다고 하지 않고, 사용자가 보낼 때 새 요청이 된다',{timeout:90_000},async t=>{
  engine(t,`answer('끝났습니다');`);
  const d=await desk(t,f=>f.run(f.me,'질문','답변')),page=await d.open(column(d)),sent=requests(page);
  hello(d);
  await openThread(page,'답변');
  // A colleague's request holds the thread, so mine waits.
  const {seq}=d.s.submit(other,d.project,{thread:d.thread,key:randomUUID(),engine:'claude',text:'동료의 긴 작업'});
  d.s.claim(other,d.project,d.thread,0,seq);
  await page.setRequestInterception(true);
  let lose=2;
  page.on('request',r=>{
    if(!lose||r.method()!=='POST'||!r.url().endsWith('/messages'))return void r.continue();
    lose--;
    void d.http(new URL(r.url()).pathname,{method:'POST',headers:{'x-desk-operation-id':r.headers()['x-desk-operation-id']},body:JSON.parse(r.postData())}).then(()=>r.abort());
  });
  await write(page,'#write 기다리는 쓰기');await enabled(page,send);
  await page.click(send);
  await shows(page,'.thread .shared-reply','한 번만 실행합니다');
  assert.equal(turns(d).at(-1).state,'queued');
  role(d,'Viewer');
  await until(()=>turns(d).at(-1).state==='cancelled');
  await shows(page,'.thread .shared-reply','Viewer는 쓰기를 요청할 수 없습니다');
  d.s.change(other,d.project,d.me.id,'민지','Editor');
  await writes(page,true,right);await enabled(page,send);
  const before=turns(d).length;
  await page.click(send);
  await shows(page,'.thread .shared-reply','취소됐습니다');
  await shot(page,'reply-cancelled');
  assert.equal(await page.$eval(box,e=>e.value),'#write 기다리는 쓰기');
  assert.equal(new Set(sent.map(r=>r.operation)).size,1);
  await new Promise(resolve=>setTimeout(resolve,1000));
  assert.equal(turns(d).length,before);
  await page.click(send);
  await until(()=>turns(d).length===before+1);
  assert.equal(new Set(sent.map(r=>r.operation)).size,2);
  await page.waitForFunction(box=>document.querySelector(box).value==='',{polling:100},box);
  assert.deepEqual(d.errors,[]);
});

test('접수됐을 수 있는 요청은 두 번 거절돼도 새 요청으로 보내지 않고, 사용자가 고를 때만 보낸다',{timeout:90_000},async t=>{
  engine(t,`answer('끝났습니다');`);
  const d=await desk(t,f=>f.run(f.me,'질문','답변')),page=await d.open(column(d)),sent=requests(page);
  hello(d);
  await openThread(page,'답변');
  await page.setRequestInterception(true);
  let lose=1;
  page.on('request',r=>{
    if(!lose||r.method()!=='POST'||!r.url().endsWith('/messages'))return void r.continue();
    lose--;
    // The hub takes it as plain text; before the page asks again by itself, the model of that name is known.
    void d.http(new URL(r.url()).pathname,{method:'POST',headers:{'x-desk-operation-id':r.headers()['x-desk-operation-id']},body:JSON.parse(r.postData())})
      .then(()=>{hello(d,[{id:'claude-nova-9',label:'Nova 9',aliases:['nova'],efforts:['low']}]);return r.abort();});
  });
  const mine=()=>turns(d).filter(r=>r.text.includes('일을 해 주세요')).length,renew='.thread .shared-reply .reply-note button';
  await write(page,'#nova 일을 해 주세요');await enabled(page,send);
  await page.click(send);
  await shows(page,'.thread .shared-reply','앞 요청은 이미 접수됐습니다');
  await shot(page,'reply-unsure');
  assert.equal(mine(),1);
  for(const count of [3,4]){
    await enabled(page,send);await page.click(send);
    await until(()=>sent.length===count);
    await shows(page,'.thread .shared-reply','앞 요청은 이미 접수됐습니다');
  }
  assert.equal(new Set(sent.map(r=>r.operation)).size,1);
  assert.equal(mine(),1,'같은 일이 두 번 접수되지 않는다');
  assert.equal(await page.$eval(box,e=>e.value),'#nova 일을 해 주세요');
  await enabled(page,renew);await page.click(renew);
  await until(()=>mine()===2);
  assert.equal(new Set(sent.map(r=>r.operation)).size,2);
  await page.waitForFunction(box=>document.querySelector(box).value==='',{polling:100},box);
  assert.deepEqual(d.errors,[]);
});

/** Loses the answers to the next `count` requests, which the hub takes. */
async function loseAnswers(page,d,count){
  await page.setRequestInterception(true);
  let left=count;
  page.on('request',r=>{
    if(!left||r.method()!=='POST'||!/\/(messages|tasks)$/.test(r.url()))return void r.continue();
    left--;
    void d.http(new URL(r.url()).pathname,{method:'POST',headers:{'x-desk-operation-id':r.headers()['x-desk-operation-id']},body:JSON.parse(r.postData())}).then(()=>r.abort());
  });
  return more=>{left=more;};
}
const saying=(d,text)=>turns(d).filter(r=>r.text.includes(text)).length,again='.thread .shared-reply .reply-note button',note='.thread .shared-reply [role=alert]';

test('응답을 잃은 뒤 같은 글을 새로 쓰면 이미 접수됐다고 알리고, 고를 때만 한 번 더 실행한다',{timeout:90_000},async t=>{
  engine(t,`answer('끝났습니다');`);
  const d=await desk(t,f=>f.run(f.me,'질문','답변')),page=await d.open(column(d)),sent=requests(page);
  hello(d);
  await openThread(page,'답변');
  const lose=await loseAnswers(page,d,2);
  await write(page,'계속해 주세요');await enabled(page,send);await page.click(send);
  await shows(page,note,'한 번만 실행합니다');
  await until(()=>turns(d).at(-1).state==='done');
  // It is seen in the thread, so the box is emptied. Later the same is wanted once more.
  await write(page,'');
  await page.waitForFunction(note=>!document.querySelector(note),{polling:100},note);
  await write(page,'계속해 주세요');await enabled(page,send);await page.click(send);
  await shows(page,note,'이미 접수돼 있습니다');
  await shot(page,'reply-accepted');
  assert.equal(await page.$eval(box,e=>e.value),'계속해 주세요');
  assert.equal(saying(d,'계속해 주세요'),1);
  await page.click(again);
  await until(()=>saying(d,'계속해 주세요')===2);
  await page.waitForFunction(box=>document.querySelector(box).value==='',{polling:100},box);
  assert.equal(new Set(sent.map(r=>r.operation)).size,2);
  // Another text while the earlier one may have arrived: the server knows that it did.
  lose(2);
  await write(page,'하나만 더');await enabled(page,send);await page.click(send);
  await shows(page,note,'한 번만 실행합니다');
  await write(page,'다른 부탁');await enabled(page,send);await page.click(send);
  await shows(page,note,'앞 요청은 이미 접수됐습니다. 이 글을 새 요청으로 보낼까요?');
  assert.equal(saying(d,'다른 부탁'),0);
  await page.click(again);await until(()=>saying(d,'다른 부탁')===1);
  // An answer that is lost only once is asked for by the page itself, and says nothing.
  await page.waitForFunction(box=>document.querySelector(box).value==='',{polling:100},box);
  lose(1);
  await write(page,'보통 전송');await enabled(page,send);await page.click(send);
  await page.waitForFunction(box=>document.querySelector(box).value==='',{polling:100},box);
  assert.equal(await page.$(note),null);
  assert.equal(saying(d,'보통 전송'),1);
  assert.equal(await page.evaluate(()=>document.body.innerText.includes('접수돼 있')),false);
  assert.deepEqual(d.errors,[]);
});

test('보내는 중에 스레드를 옮겼다 돌아와도 한 번만 보내고, 고쳐 쓴 글은 지우지 않는다',{timeout:90_000},async t=>{
  engine(t,`answer('끝났습니다');`);
  let second;
  const d=await desk(t,f=>{f.run(f.me,'첫 질문','첫 답변');second=f.s.fork(other,f.project,'둘째 스레드');f.run(other,'둘째 질문','둘째 답변',second);});
  hello(d);
  const page=await d.open(column(d));
  await openThread(page,'첫 답변');
  await page.setRequestInterception(true);
  let held,fail=false;
  page.on('request',async r=>{
    if(r.method()!=='POST'||!r.url().endsWith('/messages'))return void r.continue();
    if(fail)return void r.abort();
    const answer=await d.http(new URL(r.url()).pathname,{method:'POST',headers:{'x-desk-operation-id':r.headers()['x-desk-operation-id']},body:JSON.parse(r.postData())});
    held=()=>r.respond({status:answer.status,contentType:'application/json',body:answer.text});
  });
  const leave=async text=>{
    held=undefined;
    await write(page,text);await enabled(page,send);await page.click(send);
    await until(()=>held);
    await openThread(page,'둘째 답변');await openThread(page,'첫 답변');
    await page.waitForFunction((box,text)=>document.querySelector(box)?.value===text,{polling:100},box,text);
  };
  await leave('한 번만 보낼 글');
  assert.equal(await page.$eval(send,e=>e.disabled),true,'응답 전에는 다시 보낼 수 없다');
  held();
  await page.waitForFunction(box=>document.querySelector(box).value==='',{polling:100},box);
  assert.equal(saying(d,'한 번만 보낼 글'),1);
  // It stays empty, also when the thread is opened again.
  await openThread(page,'둘째 답변');await openThread(page,'첫 답변');
  assert.equal(await page.$eval(box,e=>e.value),'');
  await leave('먼저 보낸 글');
  await write(page,'그사이 고쳐 쓴 글');
  held();
  await enabled(page,send);
  assert.equal(await page.$eval(box,e=>e.value),'그사이 고쳐 쓴 글');
  // A failure while away gives the button back, and says why.
  fail=true;
  await write(page,'실패할 글');await enabled(page,send);
  await page.click(send);
  await openThread(page,'둘째 답변');await openThread(page,'첫 답변');
  await shows(page,note,'한 번만 실행합니다');await enabled(page,send);
  assert.equal(await page.$eval(box,e=>e.value),'실패할 글');
  assert.deepEqual(d.errors,[]);
});

test('다른 창에서 다시 보내 접수되면 처음 창의 안내도 사라진다',{timeout:90_000},async t=>{
  engine(t,`answer('끝났습니다');`);
  const d=await desk(t,f=>f.run(f.me,'질문','답변')),page=await d.open(column(d));
  hello(d);
  await openThread(page,'답변');await loseAnswers(page,d,2);
  await write(page,'두 창에서 볼 글');await enabled(page,send);await page.click(send);
  await shows(page,note,'한 번만 실행합니다');
  const two=await d.open(column(d));
  await openThread(two,'답변');
  await two.waitForFunction(box=>document.querySelector(box).value==='두 창에서 볼 글',{polling:100},box);
  await enabled(two,send);await two.click(send);
  await two.waitForFunction(box=>document.querySelector(box).value==='',{polling:100},box);
  await d.text(two,'이미 접수돼 있어',false);await d.text(two,'앞서 보낸 요청이 접수돼 있어 다시 보내지 않았습니다');
  await page.waitForFunction((box,note)=>document.querySelector(box).value===''&&!document.querySelector(note),{polling:100},box,note);
  assert.equal(saying(d,'두 창에서 볼 글'),1);
  assert.deepEqual(d.errors,[]);
});

test('새 작업 창의 공개 범위는 닫거나 대상을 바꿔도 넓어지지 않고, 대상마다 따로 보낸다',{timeout:90_000},async t=>{
  engine(t,`answer('새 답변');`);
  let next;
  const d=await desk(t,f=>{f.run(f.me,'질문','기존 답변');
    const root=join(f.far,'project2');mkdirSync(root);next=f.s.create('둘째',root,f.me.id,'민지');});
  hello(d);
  const page=await d.open(column(d)),sent=requests(page),input='.compose textarea',post='.compose .cmp-actions .btn.primary';
  await d.text(page,'기존 답변');
  const reopen=async()=>{
    await page.click('.compose [aria-label="닫기"]');await page.waitForSelector(input,{hidden:true});
    await page.evaluate(()=>document.activeElement?.blur());
    await page.keyboard.press('i');await page.waitForSelector(input,{visible:true});
    await page.waitForSelector('.compose select[aria-label="공개 범위"]');
  };
  const scope=()=>page.$eval('.compose select[aria-label="공개 범위"]',e=>e.value);
  await write(page,'@공유 나만 볼 글',input);
  await page.waitForSelector('.compose select[aria-label="공개 범위"]');
  await chooseSelect(page,'.compose select[aria-label="공개 범위"]','private');
  await reopen();
  assert.equal(await scope(),'private');
  await page.reload({waitUntil:'domcontentloaded'});await d.text(page,'기존 답변');
  await page.waitForSelector('.compose select[aria-label="공개 범위"]');assert.equal(await scope(),'private');
  await write(page,'@둘째 나만 볼 글',input);
  await shows(page,'.compose','@둘째 · 새 공유 스레드');assert.equal(await scope(),'private');
  // Picked members who are not in the other project, or left, leave no one: it is not sent to all instead.
  await write(page,'@공유 나만 볼 글',input);await shows(page,'.compose','@공유 · 새 공유 스레드');
  await chooseSelect(page,'.compose select[aria-label="공개 범위"]','selected');
  await page.click('.compose .shared-members input');await enabled(page,post);
  await write(page,'@둘째 나만 볼 글',input);await shows(page,'.compose','볼 멤버를 고르세요');
  assert.equal(await page.$eval(post,e=>e.disabled),true);
  await write(page,'@공유 나만 볼 글',input);await enabled(page,post);
  d.s.change(d.me,d.project,other.id,'',null);
  await shows(page,'.compose','볼 멤버를 고르세요');assert.equal(await page.$eval(post,e=>e.disabled),true);
  await reopen();assert.equal(await scope(),'selected');
  await chooseSelect(page,'.compose select[aria-label="공개 범위"]','private');await enabled(page,post);
  // Its answer is lost. Another target has nothing to do with that.
  await loseAnswers(page,d,2);
  await page.click(post);await shows(page,'.compose','한 번만 실행합니다');
  await write(page,'@둘째 나만 볼 다른 글',input);await enabled(page,post);await page.click(post);
  await until(()=>saying(d,'나만 볼 다른 글')===1);
  assert.equal(new Set(sent.map(r=>r.operation)).size,2);
  assert.deepEqual(d.farDb.prepare("SELECT visibility FROM thread_access a JOIN threads t ON t.id=a.thread WHERE t.title LIKE '나만 볼%'").all().map(r=>r.visibility),['private','private']);
  assert.ok(d.s.state(d.me,next).threads.some(x=>x.title==='나만 볼 다른 글'));
  assert.deepEqual(d.errors,[]);
});

test('새 작업 창에서 보내는 동안 쓴 다음 글은 고른 공개 범위를 지키고, 글을 비울 때만 범위도 돌아간다',{timeout:90_000},async t=>{
  engine(t,`answer('새 답변');`);
  const d=await desk(t,f=>f.run(f.me,'질문','기존 답변'));hello(d);
  const key='agent-desk.drafts.v1',input='.compose textarea',post='.compose .cmp-actions .btn.primary',select='.compose select[aria-label="공개 범위"]';
  // An unsent text of an earlier version, and one nearly too old to keep.
  const page=await d.open({...column(d),[key]:{drawer:{value:'@공유 오래된 글',at:Date.now()-29*24*60*60_000}}});
  await d.text(page,'기존 답변');await page.waitForSelector(select);
  const scope=()=>page.$eval(select,e=>e.value),saved=()=>page.evaluate(key=>JSON.parse(localStorage.getItem(key)??'{}').drawer,key);
  assert.equal(await page.$eval(input,e=>e.value),'@공유 오래된 글');assert.equal(await scope(),'project');
  await chooseSelect(page,select,'private');
  await until(async()=>(await saved())?.shared?.audience?.visibility==='private');
  // Writing on keeps both as one.
  await page.evaluate(key=>{const all=JSON.parse(localStorage.getItem(key));all.drawer.at-=29*24*60*60_000;localStorage.setItem(key,JSON.stringify(all));},key);
  await page.reload({waitUntil:'domcontentloaded'});await d.text(page,'기존 답변');await page.waitForSelector(select);assert.equal(await scope(),'private');
  await write(page,'@공유 고쳐 쓴 글',input);
  await until(async()=>{const x=await saved();return x?.value==='@공유 고쳐 쓴 글'&&x.shared.audience.visibility==='private'&&x.at>Date.now()-60_000;});
  let held;
  await page.setRequestInterception(true);
  page.on('request',async r=>{
    if(r.method()!=='POST'||!r.url().endsWith('/tasks'))return void r.continue();
    const answer=await d.http(new URL(r.url()).pathname,{method:'POST',headers:{'x-desk-operation-id':r.headers()['x-desk-operation-id']},body:JSON.parse(r.postData())});
    held=()=>r.respond({status:answer.status,contentType:'application/json',body:answer.text});
  });
  const press=async()=>{held=undefined;await enabled(page,post);await page.click(post);await until(()=>held);};
  const reopen=async()=>{
    await page.click('.compose [aria-label="닫기"]');await page.waitForSelector(input,{hidden:true});
    await page.evaluate(()=>document.activeElement?.blur());
    await page.keyboard.press('i');await page.waitForSelector(input,{visible:true});
  };
  // Written on in the same box.
  await write(page,'@공유 첫 비밀',input);await press();
  await write(page,'@공유 둘째 비밀',input);
  held();await shows(page,'.compose','현재 작성 중인 내용은 보관했습니다');await enabled(page,post);
  assert.equal(await page.$eval(input,e=>e.value),'@공유 둘째 비밀');assert.equal(await scope(),'private');
  // Closed and opened again meanwhile.
  await press();await reopen();
  await write(page,'@공유 셋째 비밀',input);await page.waitForSelector(select);
  held();await enabled(page,post);
  assert.equal(await page.$eval(input,e=>e.value),'@공유 셋째 비밀');assert.equal(await scope(),'private');
  // Opened again and left as it was sent: it is emptied there too, and the next text starts anew.
  await press();await reopen();await page.waitForSelector(select);
  assert.equal(await page.$eval(input,e=>e.value),'@공유 셋째 비밀');
  held();
  await page.waitForFunction(input=>document.querySelector(input).value==='',{polling:100},input);
  await until(async()=>!await saved());
  await write(page,'@공유 모두 볼 글',input);await page.waitForSelector(select);assert.equal(await scope(),'project');
  await reopen();await page.waitForSelector(select);assert.equal(await scope(),'project');
  for(const text of ['첫 비밀','둘째 비밀','셋째 비밀'])assert.equal(saying(d,text),1);
  assert.deepEqual(d.farDb.prepare("SELECT visibility FROM thread_access a JOIN threads t ON t.id=a.thread WHERE t.title LIKE '%비밀'").all().map(r=>r.visibility),['private','private','private']);
  assert.deepEqual(d.errors,[]);
});

test('응답이 끝내 오지 않으면 전송 버튼을 돌려주고, 다시 보내도 한 번만 실행한다',{timeout:90_000},async t=>{
  engine(t,`answer('끝났습니다');`);
  const d=await desk(t,f=>f.run(f.me,'질문','기존 답변'));hello(d);
  const page=await d.open(column(d)),sent=requests(page);
  await page.evaluateOnNewDocument(()=>{const real=window.setTimeout;window.setTimeout=(fn,ms,...rest)=>real(fn,ms===100_000?1500:ms,...rest);});
  await page.reload({waitUntil:'domcontentloaded'});
  await openThread(page,'기존 답변');
  await page.setRequestInterception(true);
  let silent=true;
  page.on('request',r=>{
    if(!silent||r.method()!=='POST'||!/\/(messages|tasks)$/.test(r.url()))return void r.continue();
    // It arrives, but nothing ever comes back.
    void d.http(new URL(r.url()).pathname,{method:'POST',headers:{'x-desk-operation-id':r.headers()['x-desk-operation-id']},body:JSON.parse(r.postData())});
  });
  await write(page,'답이 없는 글');await enabled(page,send);await page.click(send);
  await page.waitForFunction(send=>document.querySelector(send).disabled,{polling:50},send);
  await shows(page,note,'결과를 확인하지 못했습니다');await enabled(page,send);
  assert.equal(await page.$eval(box,e=>e.value),'답이 없는 글');
  await until(()=>saying(d,'답이 없는 글')===1);
  silent=false;await page.click(send);
  await page.waitForFunction(box=>document.querySelector(box).value==='',{polling:100},box);
  assert.equal(saying(d,'답이 없는 글'),1);
  assert.deepEqual([sent.length,new Set(sent.map(r=>r.operation)).size],[2,1],'시간이 지난 요청은 저절로 다시 보내지 않는다');
  assert.deepEqual(d.errors,[]);
});

test('새 스레드의 첫 글이 서버에서 거절된 뒤 권한을 바꿔 보내도 스레드는 하나만 생긴다',{timeout:90_000},async t=>{
  engine(t,`answer('새 답변');`);
  const d=await desk(t,f=>f.run(f.me,'질문','기존 답변'));
  hello(d);
  d.s.change(d.me,d.project,other.id,'준호','Owner');
  const page=await d.open(column(d)),sent=requests(page),input='.compose textarea',post='.compose .cmp-actions .btn.primary';
  await d.text(page,'기존 답변');
  await page.keyboard.press('i');
  await page.waitForSelector(input,{visible:true});
  await write(page,'@공유 #write 새로 고쳐 주세요',input);
  await shows(page,'.compose','새 공유 스레드');await writes(page,true,'.compose .shared-right');await enabled(page,post);
  await page.setRequestInterception(true);
  let once=true;
  page.on('request',r=>{
    // The right ends on the server just before the hub asks it.
    if(once&&r.method()==='POST'&&r.url().endsWith('/tasks')){once=false;d.s.change(other,d.project,d.me.id,'민지','Viewer');}
    void r.continue();
  });
  const threads=()=>d.farDb.prepare('SELECT count(*) AS n FROM threads').get().n,before=threads();
  await page.click(post);
  await shows(page,'.compose','Viewer는 쓰기를 요청할 수 없습니다');
  assert.equal(threads(),before+1,'서버가 거절하기 전에 스레드는 만들어졌다');
  await page.click('.compose .shared-right');await writes(page,false,'.compose .shared-right');
  assert.equal(await page.$eval(input,e=>e.value),'@공유 새로 고쳐 주세요');
  await enabled(page,post);await page.click(post);
  await d.text(page,'새 답변');
  assert.equal(threads(),before+1);
  assert.equal(sent.length,2);assert.equal(sent[0].operation,sent[1].operation);
  assert.deepEqual(d.errors,[]);
});

test('s는 내 요청만 멈추고, 동료의 요청은 소유자가 확인한 뒤에만 멈춘다',{timeout:90_000},async t=>{
  const bin=engine(t,`fs.writeFileSync(dir+'/started','');setInterval(()=>{if(fs.existsSync(dir+'/go')){answer('늦은 답변');process.exit();}},50);`);
  const d=await desk(t,f=>f.run(f.me,'질문','답변')),page=await d.open(column(d)),sent=requests(page);
  hello(d);
  await openThread(page,'답변');
  const {seq}=d.s.submit(other,d.project,{thread:d.thread,key:randomUUID(),engine:'claude',text:'동료의 긴 작업'});
  const {lease}=d.s.claim(other,d.project,d.thread,0,seq);
  await shows(page,'.thread .queued',`#${seq}`);
  await shows(page,'.thread .queued','준호 · Claude · 읽기 전용');
  assert.equal(await page.$('.thread .stop-btn'),null);
  await write(page,'내 요청');await enabled(page,send);await page.click(send);
  await shows(page,'.thread .queued','내 요청');
  await shot(page,'reply-waiting');
  await page.focus('.thread .feed').catch(()=>{});
  await page.evaluate(()=>document.activeElement?.blur());
  await page.keyboard.press('s');
  await d.text(page,'아직 실행 전인 요청입니다');
  assert.equal(sent.filter(r=>r.path.endsWith('/interrupt')).length,0);
  // Taking back what waits.
  await page.evaluate(()=>[...document.querySelectorAll('.thread .queued button')].find(e=>e.innerText==='취소').click());
  await until(()=>turns(d).at(-1).state==='cancelled');
  await page.waitForFunction(()=>!document.querySelector('.thread .queued')?.innerText.includes('내 요청'),{polling:100});
  await page.keyboard.press('s');
  await d.text(page,'실행 중인 내 요청이 없습니다');
  assert.equal(sent.filter(r=>r.path.endsWith('/interrupt')).length,0);
  // An owner stops another's request only from its own row, and after being asked.
  const asked=[];let yes=false;
  page.on('dialog',async x=>{asked.push(x.message());await (yes?x.accept():x.dismiss());});
  const stop=()=>page.evaluate(()=>[...document.querySelectorAll('.thread .queued button')].find(e=>e.innerText==='중단…').click());
  await stop();assert.deepEqual(asked,[`준호 님의 #${seq} 요청을 중단할까요?`]);
  assert.equal(sent.filter(r=>r.path.endsWith('/interrupt')).length,0);
  yes=true;await stop();
  await until(()=>sent.some(r=>r.path.endsWith('/interrupt')&&r.body.seq===seq&&r.body.author===other.id));
  await shows(page,'.thread .queued','중단 중');
  d.s.stopped(other,seq,lease);
  await page.waitForFunction(()=>!document.querySelector('.thread .queued'),{polling:100});
  // Mine, by the key: exactly that request.
  await write(page,'내 긴 작업');await enabled(page,send);await page.click(send);
  await until(()=>existsSync(join(bin,'started')));
  await page.waitForSelector('.thread .stop-btn');
  await page.evaluate(()=>document.activeElement?.blur());
  const mine=d.farDb.prepare('SELECT max(seq) AS n FROM turns').get().n;
  await page.keyboard.press('s');
  await until(()=>sent.filter(r=>r.path.endsWith('/interrupt')).at(-1)?.body.seq===mine);
  assert.equal(sent.filter(r=>r.path.endsWith('/interrupt')).at(-1).body.author,undefined);
  await page.waitForFunction(()=>!document.querySelector('.thread .stop-btn'),{polling:100});
  assert.deepEqual(d.errors,[]);
});

test('새 작업 창은 이름이 분명할 때만 공유 프로젝트로 보내고, 쓰기는 그 요청에만 허용한다',{timeout:120_000},async t=>{
  engine(t,`answer('새 스레드의 답변');`);
  const d=await desk(t,f=>f.run(f.me,'질문','기존 답변'));
  hello(d);
  const page=await d.open(column(d)),sent=requests(page),input='.compose textarea',post='.compose .cmp-actions .btn.primary';
  await d.text(page,'기존 답변');
  await page.keyboard.press('i');
  await page.waitForSelector(input,{visible:true});
  await write(page,'@공유 새로 정리해 주세요',input);
  await shows(page,'.compose','새 공유 스레드');await enabled(page,post);
  await writes(page,false,'.compose .shared-right');
  await shows(page,'.compose','프로젝트 전체');
  await shot(page,'new-work');
  await chooseSelect(page,'.compose select[aria-label="공개 범위"]','selected');
  await shows(page,'.compose','볼 멤버를 고르세요');
  await page.click('.compose .shared-members input');
  await page.click('.compose .shared-right');await writes(page,true,'.compose .shared-right');await enabled(page,post);
  assert.equal(await page.$eval(input,e=>e.value),'@공유 #write 새로 정리해 주세요');
  await shot(page,'new-work-write');
  await page.click(post);
  await page.waitForFunction(()=>document.querySelector('.thread')?.innerText.includes('새로 정리해 주세요'),{polling:100});
  assert.equal(sent.length,1);
  assert.deepEqual([sent[0].path,sent[0].body.visibility,sent[0].body.users,sent[0].body.write,sent[0].body.shown_write,sent[0].body.text.trim()],
    ['/tasks','selected',[other.id],undefined,true,'#write 새로 정리해 주세요']);
  await d.text(page,'새 스레드의 답변');
  assert.equal(turns(d).at(-1).writing,1);
  await writes(page,false,right);
  await page.evaluate(()=>document.activeElement?.blur());
  await page.keyboard.press('i');
  await page.waitForSelector(input,{visible:true});
  await write(page,'@공유#1 #low 이어서 봐 주세요',input);
  await shows(page,'.compose','이어가기');
  await writes(page,false,'.compose .shared-right');
  await enabled(page,post);await page.click(post);
  await until(()=>sent.length===2);
  assert.match(sent[1].path,/\/tasks\/.+\/messages$/);assert.equal(sent[1].body.shown_write,false);
  await page.waitForFunction(()=>document.querySelector('.thread')?.innerText.includes('이어서 봐 주세요'),{polling:100});
  await writes(page,false,right);
  // What a tag chose from the drawer stays with the thread, and the drawer that continues it goes by it.
  await runs(page,'Claude · Opus 9 · low');
  if(!await page.$(input)){await page.evaluate(()=>document.activeElement?.blur());await page.keyboard.press('i');await page.waitForSelector(input,{visible:true});}
  await write(page,'@공유#1 다시 이어서',input);
  await shows(page,'.compose','이어가기');await shows(page,'.compose','Opus 9 · low · 이 컴퓨터에서 실행');
  await write(page,'',input);
  // The desk's own project of that name: the user says which.
  mkdirSync(join(d.dir,'같은 이름'));d.hub.createProject('공유',join(d.dir,'같은 이름'));
  await page.reload({waitUntil:'domcontentloaded'});await d.text(page,'기존 답변');
  await page.evaluate(()=>document.activeElement?.blur());
  await page.keyboard.press('i');
  await page.waitForSelector(input,{visible:true});
  await write(page,'@공유 어디로 갈까요',input);
  await shows(page,'.compose','같은 이름의 프로젝트가 여러 곳에 있습니다');
  assert.equal(await page.$eval(post,e=>e.disabled),true);
  await shot(page,'new-work-same-name');
  await chooseSelect(page,'.compose select[aria-label="새 지시의 실행 대상"]',d.id('').split(':')[1]);
  await shows(page,'.compose','새 공유 스레드');
  await chooseSelect(page,'.compose select[aria-label="새 지시의 실행 대상"]','');
  await page.waitForFunction(()=>!document.querySelector('.compose .shared-options'),{polling:100});
  assert.equal(sent.length,2);
  assert.deepEqual(d.errors,[]);
});

test('공유 변경은 펼쳐진 첫 요청일 때만 승인하고, 알림에는 본문이 없다',{timeout:90_000},async t=>{
  const bin=engine(t,`const on=/둘째 변경/.test(input)?'b':'a',at=dir+'/'+on;
    if(fs.existsSync(at)){fs.writeFileSync(at,'done');answer('비밀 답변 '+on);}
    else{fs.writeFileSync(at,'');answer({action:'edit',path:on+'.txt',revision:'new',text:'내용 '+on});}`);
  let second;
  const d=await desk(t,f=>{f.run(f.me,'질문','답변');
    const root=join(f.far,'project2');mkdirSync(root);
    second=f.s.state(f.me,f.s.create('둘째',root,f.me.id,'민지')).threads[0].id;});
  hello(d);
  const page=await d.open({...column(d)});
  await page.evaluateOnNewDocument(()=>{
    localStorage.setItem('agent-desk.notify','1');window.notes=[];
    window.Notification=class{static permission='granted';static requestPermission=async()=>'granted';constructor(title,{body}){window.notes.push([title,body]);}close(){}};
    document.hasFocus=()=>false;
  });
  await page.reload({waitUntil:'domcontentloaded'});
  await d.text(page,'답변');
  const epoch=(await d.http(d.base+'/state')).json.projects.map(p=>p.shared.write_epoch);
  assert.equal(epoch[0],epoch[1]);
  const ask=async(thread,text)=>{const r=await d.http(`${d.base}/tasks/${thread}/messages`,{method:'POST',headers:{'x-desk-operation-id':randomUUID()},
    body:{text,engine:'claude',write:true,write_epoch:epoch[0],shown_write:true}});assert.equal(r.status,200,r.text);};
  await ask(d.thread,'첫 변경');
  await d.text(page,'a.txt');
  await ask(second,'둘째 변경');
  await page.waitForSelector('.queue-row.compact');
  assert.equal(await page.$('.queue-row.compact .yes'),null);
  await page.evaluate(()=>[...document.querySelectorAll('.queue-row.compact button')].find(e=>e.innerText==='내용 보기').click());
  await page.waitForFunction(()=>document.querySelector('.queue-row.compact .shared-change')?.innerText.includes('내용 b'),{polling:100});
  assert.equal(await page.$('.queue-row.compact .yes'),null);
  await shot(page,'approval-second');
  // The same key on its post in a column does not allow it either.
  const approved=[];page.on('request',r=>{if(/\/approvals\//.test(r.url())&&r.method()==='POST')approved.push(r.postData());});
  await page.keyboard.press('Escape');
  const post=()=>page.evaluateHandle(()=>[...document.querySelectorAll('section[data-col="all"] article')].find(e=>e.innerText.includes('둘째 변경')));
  await page.waitForFunction(()=>[...document.querySelectorAll('section[data-col="all"] article')].some(e=>e.innerText.includes('둘째 변경')),{polling:100});
  await page.evaluate(()=>document.activeElement?.blur());
  await (await post()).evaluate(e=>e.click());
  await page.waitForFunction(()=>document.querySelector('.thread article.selected')?.innerText.includes('둘째 변경'),{polling:100});
  // Pressed twice at once: the list opens, and its first request is another thread's.
  await page.keyboard.press('y');await page.keyboard.press('y');
  await new Promise(resolve=>setTimeout(resolve,500));
  assert.deepEqual(approved,[]);
  await page.click('.queue-row.detail .yes');
  await until(()=>existsSync(join(d.far,'project','a.txt')));
  await page.waitForFunction(()=>document.querySelector('.queue-row.detail')?.innerText.includes('b.txt')&&!document.querySelector('.queue-row.compact'),{polling:100});
  await page.click('.queue-row.detail .no');
  await until(()=>readFileSync(join(bin,'a'),'utf8')==='done');
  await page.waitForFunction(()=>window.notes.some(([,body])=>body==='요청이 끝났습니다'),{polling:100});
  assert.equal(existsSync(join(d.far,'project2','b.txt')),false);
  const notes=await page.evaluate(()=>window.notes);
  assert.equal(notes.filter(([,body])=>body==='승인이 필요합니다').length,2);
  assert.ok(notes.every(([title,body])=>/^(공유|둘째)#\d+$/.test(title)&&!/비밀|변경|txt/.test(body)),JSON.stringify(notes));
  // Another member's work says nothing.
  const count=notes.length;
  d.run(other,'동료 질문','동료 답변');
  await d.text(page,'동료 답변');
  assert.equal(await page.evaluate(()=>window.notes.length)-count<=1,true);
  assert.deepEqual(d.errors,[]);
});
