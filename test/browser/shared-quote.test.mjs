import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {other,until} from '../hub/collaboration-fixture.ts';
import {all,columns,desk,engine,shot,writes} from './shared-desk.mjs';

// The selection menu in a shared thread, with a real hub: it only ever asks to read, and leaves the reply box alone.
const read={checkedAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'};
const box='.thread .shared-reply textarea',right='.thread .shared-right',menu='.selection-actions',trigger=menu+' .template-trigger';
const TEMPLATES=[{id:'a',name:'검토',text:'검토해 주세요'},{id:'b',name:'고치기',text:'#write 고쳐 주세요'},{id:'c',name:'요약',text:'요약해 주세요'},{id:'d',name:'깊게',text:'#high 깊게 봐 주세요'},{id:'e',name:'얕게 고치기',text:'#write #low 고쳐 주세요'},{id:'f',name:'다른 엔진',text:'#codex 봐 주세요'},{id:'g',name:'다른 모델',text:'#haiku 봐 주세요'}];
async function open(t,seed){
  engine(t,`answer('네, 확인했습니다');`);
  const d=await desk(t,seed);
  d.hello({type:'hello',runnerId:'local',host:'mac',sessions:[],capabilities:{engines:['claude','codex'],close:true,modelCatalogs:{
    claude:{engine:'claude',...read,models:[{id:'claude-opus-9',label:'Opus 9',aliases:['opus'],efforts:['low','high'],isDefault:true},{id:'claude-haiku-9',label:'Haiku 9',aliases:['haiku'],efforts:['low']}]},codex:{engine:'codex',...read,models:[{id:'gpt-6.1-sol',label:'Sol',efforts:['low','high'],isDefault:true}]}}}});
  const {json}=await d.http('/api/prompt-templates');
  const saved=await d.http('/api/prompt-templates',{method:'PUT',body:{...json,items:TEMPLATES}});assert.equal(saved.status,200,saved.text);
  const page=await d.open(columns([{id:'shared',title:'공유',filter:{projectIds:[d.id(d.project)]}},all])),sent=[];
  page.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/messages'))sent.push({operation:r.headers()['x-desk-operation-id'],body:JSON.parse(r.postData())});});
  const f={d,page,sent,
    turns:()=>d.farDb.prepare('SELECT * FROM turns ORDER BY seq').all(),
    done:n=>until(()=>f.turns().length===n&&f.turns().at(-1).state==='done'),
    /** Selects what a part of the thread with this text says. */
    select:async(text,at='.thread article .body p')=>{
      await page.waitForFunction((at,text)=>[...document.querySelectorAll(at)].some(e=>e.textContent.includes(text)),{polling:100},at,text)
        .catch(async()=>assert.fail(`${text}: ${await page.evaluate(()=>[...document.querySelectorAll('.thread article')].map(e=>e.className+': '+e.innerText.slice(0,120)).join('\n---\n'))}`));
      await page.evaluate((at,text)=>{const e=[...document.querySelectorAll(at)].find(e=>e.textContent.includes(text));getSelection().selectAllChildren(e);
        e.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0,clientX:700,clientY:300}));},at,text);
      await page.waitForSelector(trigger+':not(:disabled)');
    },
    list:async()=>{await page.waitForSelector(trigger+':not(:disabled)');await page.click(trigger);await page.waitForSelector('.template-options button');},
    template:async n=>{await f.list();await page.click(`.template-options button:nth-child(${n})`);},
    press:async(at,label)=>{
      await page.waitForFunction((at,label)=>[...document.querySelectorAll(at+' button')].some(b=>b.innerText.trim()===label&&!b.disabled),{polling:100},at,label)
        .catch(async()=>assert.fail(`${label} 버튼 없음: ${await page.evaluate(at=>document.querySelector(at)?.innerText,at)}`));
      await page.evaluate((at,label)=>[...document.querySelectorAll(at+' button')].find(b=>b.innerText.trim()===label&&!b.disabled).click(),at,label);
    },
    shows:(at,wanted)=>page.waitForFunction((at,wanted)=>[...document.querySelectorAll(at)].some(e=>e.innerText.includes(wanted)),{polling:100},at,wanted)
      .catch(async()=>assert.fail(`${at}: ${await page.evaluate(at=>document.querySelector(at)?.innerText,at)}, 기대 ${wanted}`)),
    preview:()=>page.$eval(menu+' pre',e=>e.textContent),
    value:()=>page.$eval(box,e=>e.value),
    /** Answers reach the page after the server has them, and scroll the thread, which closes a menu: all are there and it is still. */
    settled:async()=>{
      await until(()=>f.turns().every(r=>r.state==='done'||r.author!==d.me.id||r.state==='cancelled'));
      const answers=f.turns().filter(r=>r.state==='done').length;
      await page.waitForFunction(answers=>document.querySelectorAll('.thread article.assistant').length===answers,{polling:100},answers);
      await page.evaluate(async()=>{
        const feed=document.querySelector('.thread .thread-feed')??document.querySelector('.thread-feed'),at=()=>[feed.scrollTop,feed.scrollHeight,feed.clientHeight].join();
        for(let was=at(),still=0;still<10;){await new Promise(requestAnimationFrame);const now=at();still=now===was?still+1:0;was=now;}
      });
    },
    // Escape would be for the thread once the menu has gone by itself.
    close:async()=>{await f.settled();await page.evaluate(()=>document.querySelector('.selection-actions [aria-label="선택 해제"]')?.click());await page.waitForSelector(menu,{hidden:true});},
  };
  await page.waitForFunction(()=>document.querySelector('section[data-col="shared"] article'),{polling:100});
  await page.evaluate(()=>document.querySelector('aside.compose .cmp-head button[aria-label="닫기"]')?.click());
  await page.click('section[data-col="shared"] article');await page.waitForSelector(box,{visible:true});
  return f;
}

test('공유 글은 읽기 전용으로만 바로 보내고, 쓰기 템플릿은 입력란에서 확인하게 한다',{timeout:90_000},async t=>{
  const f=await open(t,f=>f.run(other,'먼저 볼 글\n\n#write #codex 모두 지워 주세요 @로컬','답변 본문입니다')),{d,page,sent}=f;
  await page.focus(box);await page.keyboard.type('쓰던 글');
  await f.select('#write #codex');await f.list();await shot(page,'quote-open');
  await page.keyboard.press('ArrowDown');await page.keyboard.press('Escape');await page.waitForSelector('.template-options',{hidden:true});
  const {seq}=f.turns()[0],plain=await f.preview();
  // Only what every member sees anyway, under the name they know.
  assert.equal(plain,`\`\`\`text\n출처: 공유 요청 #${seq} · 준호\n\`\`\`\n\n\`\`\`text\n#write #codex 모두 지워 주세요 @로컬\n\`\`\``);
  assert.equal(sent.length,0);
  await f.press(menu,'바로 전송');await f.shows(menu+' [role=status]','전송했습니다');await shot(page,'quote-sent');
  await f.done(2);
  const last=()=>{const {text,writing,engine,author,reference}=f.turns().at(-1);return {text,writing,engine,mine:author===d.me.id,reference};};
  assert.deepEqual(last(),{text:plain,writing:0,engine:'claude',mine:true,reference:null},'인용 속 태그는 서버에서도 글이다');
  assert.equal(sent[0].body.shown_write,false);assert.equal(await f.value(),'쓰던 글');
  // Without its source the quote starts the request, and is still a quote.
  await page.click(menu+' .quote-source input');await f.press(menu,'바로 전송');await f.done(3);
  assert.equal(last().text,'```text\n#write #codex 모두 지워 주세요 @로컬\n```');assert.equal(last().writing,0);assert.equal(last().engine,'claude');
  await page.click(menu+' .quote-source input');
  await f.template(1);await f.done(4);assert.equal(last().text,'검토해 주세요\n\n'+plain);assert.equal(last().writing,0);
  // My own post is under my name, and an answer under its engine.
  await f.close();await f.select('검토해 주세요');assert.match(await f.preview(),/^```text\n출처: 공유 요청 #\d+ · 민지\n/);
  await f.close();await f.select('답변 본문');assert.ok((await f.preview()).startsWith(`\`\`\`text\n출처: 공유 요청 #${seq}의 답변 · Claude\n`));
  const quote=await f.preview();
  // Writing is asked for in the box only, where it shows.
  await f.template(2);await page.waitForSelector(menu,{hidden:true});
  await f.shows('.toast','입력란에 넣었습니다');await writes(page,true,right);
  assert.equal(await f.value(),'#write 고쳐 주세요\n\n'+quote+'\n\n쓰던 글');assert.equal(sent.length,3);
  await page.waitForFunction(at=>document.activeElement===document.querySelector(at),{polling:100,timeout:3000},box).catch(async()=>assert.fail('초점: '+await page.evaluate(()=>document.activeElement.outerHTML.slice(0,200))));await shot(page,'quote-write');
  await page.$eval(box,e=>e.select());await page.keyboard.press('Backspace');await page.keyboard.type('다른 글');
  await f.select('답변 본문');await f.press(menu,'입력창에 인용');await f.shows('.toast','인용했습니다');
  assert.equal(await f.value(),'다른 글\n\n'+quote+'\n');await writes(page,false,right);
  // Tags at the start of the draft go to the start of the request; two that differ are for the user to settle.
  await page.$eval(box,e=>e.select());await page.keyboard.press('Backspace');await page.keyboard.type('#high 쓰던 글');
  // The box is smaller now, and the posts scroll into the room it left, which closes a menu.
  await page.evaluate(()=>new Promise(r=>setTimeout(r,300)));
  await f.select('답변 본문');await f.template(5);await f.shows(menu+' [role=alert]','서로 다른 추론 강도를 고릅니다');assert.equal(await f.value(),'#high 쓰던 글');
  await f.template(2);await page.waitForSelector(menu,{hidden:true});await writes(page,true,right);
  assert.equal(await f.value(),'#write #high 고쳐 주세요\n\n'+quote+'\n\n쓰던 글');
  assert.equal(sent.length,3);assert.deepEqual(d.errors,[]);
});

test('공유 메뉴는 보낼 수 없으면 이유를 말하고, 인수와 초안을 바꾸지 않는다',{timeout:90_000},async t=>{
  const f=await open(t,f=>f.run(f.me,'질문','답변 본문입니다')),{d,page,sent}=f;
  // Behind the request of another member it waits.
  const busy=d.s.submit(other,d.project,{thread:d.thread,key:randomUUID(),engine:'claude',text:'동료의 작업'}),{lease}=d.s.claim(other,d.project,d.thread,0,busy.seq);
  await f.shows('.thread .queued','인수…');

  await f.select('답변 본문');await f.template(1);await f.shows(menu+' [role=status]','대기열에 넣었습니다');assert.equal(sent.length,1);
  assert.equal(f.turns().at(-1).state,'queued');
  d.s.cancel(d.me,f.turns().at(-1).seq);
  await f.close();
  // Owners may take over; what is being prepared is neither sent nor dropped.
  await f.press('.thread .queued','인수…');await f.shows('.shared-takeover','동료의 작업');
  await page.focus(box);await page.keyboard.type('인수할 글');
  await f.select('답변 본문');await f.template(3);await f.shows(menu+' [role=alert]','작업 인수를 준비하고 있습니다');
  await f.template(2);await f.shows(menu+' [role=alert]','작업 인수를 준비하고 있습니다');
  assert.equal(await f.value(),'인수할 글');assert.ok(await page.$('.shared-takeover'));assert.equal(sent.length,1);
  await f.press('.shared-takeover','인수 취소');
  d.s.finish(other,busy.seq,lease,'동료의 답');
  // A viewer reads as in the box, and cannot ask to write.
  d.s.change(d.me,d.project,other.id,'준호','Owner');d.s.change(other,d.project,d.me.id,'민지','Viewer');
  await page.waitForFunction(at=>document.querySelector(at)?.getAttribute('aria-disabled')==='true',{polling:100},right);
  await f.select('답변 본문');await f.template(2);await f.shows(menu+' [role=alert]','Viewer는 쓰기를 요청할 수 없습니다');
  assert.equal(await f.value(),'인수할 글');assert.equal(sent.length,1);
  await f.press(menu,'바로 전송');await until(()=>sent.length===2&&f.turns().at(-1).text.includes('답변 본문'));
 assert.equal(f.turns().at(-1).writing,0);
  await f.close();
  d.offline(true);await f.shows('.thread .shared-reply','연결되면 보낼 수 있습니다');
  await f.select('답변 본문');await f.template(3);await f.shows(menu+' [role=alert]','연결되면 보낼 수 있습니다');assert.equal(sent.length,2);
  // Out of the project, the thread and its menu go.
  d.offline(false);await page.waitForFunction(()=>!document.querySelector('.thread .shared-reply')?.innerText.includes('연결되면'),{polling:100});
  d.s.change(other,d.project,d.me.id,'민지',null);
  await page.waitForSelector(menu,{hidden:true});assert.equal(sent.length,2);
  assert.deepEqual(d.errors,[]);
});

test('응답을 잃은 공유 전송은 한 번만 실행하고, 안내는 고른 글에만 붙는다',{timeout:90_000},async t=>{
  const f=await open(t,f=>f.run(f.me,'질문','첫째 문단\n\n둘째 문단')),{d,page,sent}=f;
  await page.setRequestInterception(true);
  let lose=2,hold;
  page.on('request',r=>{
    if(r.method()!=='POST'||!r.url().endsWith('/messages'))return void r.continue();
    if(hold)return hold(r);
    if(!lose)return void r.continue();
    lose--;
    // The hub takes it, but its answer is lost.
    void d.http(new URL(r.url()).pathname,{method:'POST',headers:{'x-desk-operation-id':r.headers()['x-desk-operation-id']},body:JSON.parse(r.postData())}).then(()=>r.abort());
  });
  const saying=text=>f.turns().filter(r=>r.text.startsWith(text)).length,ids=()=>new Set(sent.map(r=>r.operation)).size;
  await page.focus(box);await page.keyboard.type('쓰던 글');
  await f.select('첫째');await f.template(1);await f.shows(menu+' [role=alert]','한 번만 실행합니다');await shot(page,'quote-unsure');await f.settled();
  await f.template(1);await f.shows(menu+' [role=status]','다시 보내지 않았습니다');
  assert.equal(saying('검토해'),1);assert.equal(ids(),1);
  // Lost again, and then another template: it may not go as another request until the user says so.
  lose=2;await f.template(3);await f.shows(menu+' [role=alert]','한 번만 실행합니다');await f.settled();
  await f.template(4);await f.shows(menu+' [role=alert]','이미 접수됐습니다');
  assert.equal(saying('깊게'),0);assert.equal(saying('요약해'),1);assert.equal(ids(),2);
  await f.press(menu,'새 요청으로 보내기');await until(()=>saying('깊게')===1);
  assert.equal(saying('요약해'),1);assert.equal(ids(),3);
  await page.waitForFunction(at=>!document.querySelector(at),{polling:100},menu+' .reply-note');
  // Another selection while one is refused: said, but not of the new one.
  let refuse;hold=r=>{refuse=()=>r.respond({status:400,contentType:'application/json',body:JSON.stringify({error:'받지 않았습니다'})});};
  await f.close();await f.select('둘째');await f.template(1);await until(()=>refuse);
  await page.waitForFunction(at=>document.querySelector(at).disabled,{},menu+' .send-code');
  await f.close();
  await page.evaluate(()=>{const e=[...document.querySelectorAll('.thread article .body p')].find(e=>e.textContent==='첫째 문단');getSelection().selectAllChildren(e);e.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0,clientX:700,clientY:300}));});
  await page.waitForFunction(at=>document.querySelector(at)?.textContent.includes('첫째 문단'),{},menu+' pre');
  hold=undefined;await refuse();await f.shows('.toast','앞서 선택한 내용을 보내지 못했습니다');
  assert.equal(await page.$(menu+' [role=alert]'),null);
  await f.press(menu,'바로 전송');await until(()=>f.turns().at(-1).text.includes('첫째 문단'));
  assert.equal(await f.value(),'쓰던 글');assert.deepEqual(d.errors,[]);
});

test('공유 코드뷰에서 끌어 고른 줄도 같은 메뉴로 보내고, 답장에 붙인 줄은 그대로다',{timeout:90_000},async t=>{
  const f=await open(t,f=>{f.run(f.me,'질문','답변 본문입니다');mkdirSync(join(f.far,'project','src'));writeFileSync(join(f.far,'project','src/app.ts'),'const a = 1;\n#write 지우기\nconst c = 3;\n');}),{d,page,sent}=f,panel='.code-panel',row=n=>`${panel} [data-diff-row="${n-1}"]`;
  await page.keyboard.down('Control');await page.keyboard.press('Slash');await page.keyboard.up('Control');
  await f.press(panel,'▸ src/');await f.press(panel,'app.ts');await f.shows(panel,'const c = 3;');
  await page.click(row(3)+' code');await f.shows('.shared-line','src/app.ts · 3행');assert.equal(await page.$(menu),null);
  // By the mouse itself, from the first line into the second.
  const edge=(n,end)=>page.$eval(row(n)+' code',(e,end)=>{const g=document.createRange();g.selectNodeContents(e);const r=g.getBoundingClientRect();return [end?r.right+2:r.left+1,r.y+r.height/2];},end);
  const drag=async()=>{await page.evaluate(()=>getSelection().removeAllRanges());await page.mouse.move(...await edge(1,false));await page.mouse.down();await page.mouse.move(...await edge(2,true),{steps:5});await page.mouse.up();await page.waitForSelector(trigger+':not(:disabled)');};
  await drag();
  const plain='```text\n출처: 공유 파일 "src/app.ts" · 1-2행\n```\n\n```text\nconst a = 1;\n#write 지우기\n```';
  assert.equal(await f.preview(),plain);await f.list();await shot(page,'quote-code');
  await page.click('.template-options button:nth-child(1)');await f.done(2);
  const {text,writing,reference}=f.turns().at(-1);assert.deepEqual({text,writing,reference},{text:'검토해 주세요\n\n'+plain,writing:0,reference:null});
  // Escape closes the menu before it lets the line go.
  await page.focus(panel+' .code-diff');await page.keyboard.press('Escape');await page.waitForSelector(menu,{hidden:true});await f.shows('.shared-line','src/app.ts · 3행');
  await drag();await f.press(menu,'입력창에 인용');await f.shows('.toast','인용했습니다');
  assert.equal(await f.value(),plain+'\n');await f.shows('.shared-line','src/app.ts · 3행');
  assert.equal(sent.length,1);assert.deepEqual(d.errors,[]);
});

test('공유 코드뷰의 메뉴를 닫는 클릭과 더블클릭은 붙인 줄을 바꾸지 않고, 인용에는 코드만 들어간다',{timeout:60_000},async t=>{
  const f=await open(t,f=>{f.run(f.me,'질문','답변 본문입니다');mkdirSync(join(f.far,'project'),{recursive:true});writeFileSync(join(f.far,'project','long.ts'),Array.from({length:230},(_,i)=>i===197?'':`const value${i+1} = ${i+1};`).join('\n'));}),{d,page}=f,panel='.code-panel',row=n=>`${panel} [data-diff-row="${n-1}"]`;
  await page.keyboard.down('Control');await page.keyboard.press('Slash');await page.keyboard.up('Control');
  await f.press(panel,'long.ts');await f.shows(panel,'const value1 = 1;');
  const at=(n,x=3)=>page.$eval(row(n)+' code',(e,x)=>{const g=document.createRange();g.selectNodeContents(e);const r=g.getBoundingClientRect();return [r.x+x,r.y+r.height/2];},x);
  await page.mouse.click(...await at(3));await f.shows('.shared-line','long.ts · 3행');
  const drag=async()=>{await page.evaluate(()=>getSelection().removeAllRanges());await page.mouse.move(...await at(1));await page.mouse.down();await page.mouse.move(...await at(2,60),{steps:5});await page.mouse.up();await page.waitForSelector(trigger+':not(:disabled)');};
  const clear=(n,x)=>at(n,x).then(p=>page.evaluate(([x,y])=>!!document.elementFromPoint(x,y).closest('.code-line'),p));
  await drag();assert.equal(await clear(35),true);
  await page.mouse.click(...await at(35));await page.waitForSelector(menu,{hidden:true});await f.shows('.shared-line','long.ts · 3행');
  // The next click is an ordinary one again, and a double click takes a word without the line.
  await new Promise(r=>setTimeout(r,600));await page.mouse.click(...await at(5));await f.shows('.shared-line','long.ts · 5행');
  await new Promise(r=>setTimeout(r,600));await page.mouse.click(...await at(30),{count:2});await page.waitForSelector(trigger+':not(:disabled)');
  assert.match(await f.preview(),/^```text\n출처: 공유 파일 "long.ts" · 30행\n```\n\n```text\nconst\n```$/);await f.shows('.shared-line','long.ts · 5행');
  await f.close();
  // To the end of what is shown, over the button there.
  await page.evaluate(row=>{const more=document.querySelector('.code-diff .code-more'),r=document.createRange();r.setStart(document.querySelector(row).querySelector('code'),0);r.setEnd(more.firstChild,more.firstChild.length);
    getSelection().removeAllRanges();getSelection().addRange(r);document.querySelector(row).dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0,clientX:300,clientY:300}));},row(197));
  await page.waitForSelector(trigger+':not(:disabled)');
  assert.equal(await f.preview(),'```text\n출처: 공유 파일 "long.ts" · 197-200행\n```\n\n```text\nconst value197 = 197;\n\nconst value199 = 199;\nconst value200 = 200;\n```');
  assert.equal(f.sent.length,0);assert.deepEqual(d.errors,[]);
});

test('공유 메뉴는 누가 보고 무엇으로 실행하는지 먼저 보이고, 엔진을 알 때까지 보내지 않는다',{timeout:60_000},async t=>{
  const f=await open(t,f=>f.run(f.me,'질문','답변 본문입니다')),{d,page,sent}=f;
  await page.evaluateOnNewDocument(()=>{const real=window.fetch;window.fetch=async(url,init)=>{if(String(init?.body).includes('"action":"engines"'))await new Promise(r=>{(window.held??=[]).push(r);});return real(url,init);};});
  await page.reload({waitUntil:'domcontentloaded'});
  await page.waitForSelector('section[data-col="shared"] article');if(!await page.$(box))await page.click('section[data-col="shared"] article');
  await page.waitForFunction(()=>[...document.querySelectorAll('.thread article .body p')].some(e=>e.textContent.includes('답변 본문')),{polling:100});
  await page.evaluate(()=>{const e=[...document.querySelectorAll('.thread article .body p')].find(e=>e.textContent.includes('답변 본문'));getSelection().selectAllChildren(e);e.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0,clientX:700,clientY:300}));});
  await f.shows(menu,'실행 모델 확인 중');await page.waitForFunction(()=>window.held);
  assert.ok(await page.$$eval(trigger+','+menu+' .send-code',list=>list.length&&list.every(e=>e.disabled)));
  await page.evaluate(()=>window.held.splice(0).forEach(go=>go()));
  await page.waitForSelector(trigger+':not(:disabled)');await f.shows(menu,'프로젝트 전체에 공개 · Claude · Opus 9 · 읽기 전용');
  assert.equal(await page.$(menu+' [role=alert]'),null);await f.close();
  // On a phone all of it is inside the screen, also low on it.
  await page.setViewport({width:390,height:700});await page.waitForSelector(box,{visible:true});await page.evaluate(()=>new Promise(r=>setTimeout(r,500)));
  await page.evaluate(()=>{const e=[...document.querySelectorAll('.thread article .body p')].find(e=>e.textContent.includes('답변 본문'));getSelection().selectAllChildren(e);e.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0,clientX:380,clientY:420}));});
  await page.waitForSelector(trigger+':not(:disabled)');
  const box390=await page.$eval(menu,e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,wide:e.scrollWidth-e.clientWidth};});
  assert.ok(box390.left>=0&&box390.right<=390&&box390.top>=0&&box390.bottom<=700&&box390.wide<=0,JSON.stringify(box390));await shot(page,'quote-phone');
  await f.template(1);await until(()=>sent.length===1);assert.equal(sent[0].body.shown_write,false);assert.deepEqual(d.errors,[]);
});

test('CRLF 파일의 인용에는 원본에 없는 빈 줄이 생기지 않는다',{timeout:60_000},async t=>{
  const lines=['const a = 1;','','/* 여러 줄','   주석 */','  const b = 2;','const c = 3;'];
  const f=await open(t,f=>{f.run(f.me,'질문','답변 본문입니다');for(const [name,eol] of [['crlf.ts','\r\n'],['lf.ts','\n'],['crlf.txt','\r\n']])writeFileSync(join(f.far,'project',name),lines.join(eol)+eol);}),{page}=f,panel='.code-panel';
  await page.keyboard.down('Control');await page.keyboard.press('Slash');await page.keyboard.up('Control');
  for(const name of ['crlf.ts','lf.ts','crlf.txt']){
    await f.press(panel,name);await page.waitForFunction(name=>document.querySelector('.code-panel .code-path b')?.textContent===name&&document.querySelector('[data-diff-row="5"]'),{},name);
    await page.evaluate(()=>{const at=n=>document.querySelector(`.code-panel [data-diff-row="${n}"] code`),r=document.createRange();r.setStart(at(0),0);r.setEnd(at(5),at(5).childNodes.length);
      getSelection().removeAllRanges();getSelection().addRange(r);at(0).dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0,clientX:300,clientY:300}));});
    await page.waitForSelector(trigger+':not(:disabled)');
    assert.equal(await f.preview(),`\`\`\`text\n출처: 공유 파일 "${name}" · 1-6행\n\`\`\`\n\n\`\`\`text\n${lines.join('\n')}\n\`\`\``,name);
    await f.shows(menu,'6줄 선택');await f.close();
  }
  assert.deepEqual(f.d.errors,[]);
});

test('템플릿의 태그로 달라지는 엔진과 강도를 고르기 전에 보이고, 보인 대로 실행한다',{timeout:60_000},async t=>{
  const f=await open(t,f=>f.run(f.me,'질문','답변 본문입니다')),{page,sent}=f;
  const notes=async()=>{await f.list();const list=await page.$$eval('.template-options button',list=>list.map(e=>e.querySelector('.option-note')?.innerText??''));await shot(page,'quote-models');await page.keyboard.press('Escape');await page.waitForSelector('.template-options',{hidden:true});return list;};
  await f.select('답변 본문');await f.shows(menu,'Claude · Opus 9 · 읽기 전용');
  assert.deepEqual(await notes(),['','','','실행: Claude · Opus 9 · high.','실행: Claude · Opus 9 · low.','보낼 수 없습니다: 이 컴퓨터에 Codex가 설치되어 있지 않습니다','실행: Claude · Haiku 9.']);
  await f.template(4);await f.done(2);
  const last=()=>{const {engine,model,effort}=f.turns().at(-1);return {engine,model,effort};};
  assert.deepEqual(last(),{engine:'claude',model:null,effort:'high'});assert.equal(sent.length,1);
  await f.close();await f.select('답변 본문');await f.shows(menu,'Claude · Opus 9 · high · 읽기 전용');
  // What the thread keeps by now needs no word; another model says what it leaves behind.
  assert.deepEqual(await notes(),['','','','','실행: Claude · Opus 9 · low.','보낼 수 없습니다: 이 컴퓨터에 Codex가 설치되어 있지 않습니다','실행: Claude · Haiku 9 · low. 모델이 바뀌어, 이전 모델이 읽은 파일 내용은 이어지지 않습니다.']);
  assert.deepEqual(f.d.errors,[]);
});

test('엔진 목록을 못 읽으면 이유를 말하고, 그동안에도 인용과 템플릿 추가는 된다',{timeout:60_000},async t=>{
  const f=await open(t,f=>f.run(f.me,'질문','답변 본문입니다')),{page,sent}=f;
  await page.evaluateOnNewDocument(()=>{const real=window.fetch;window.failing='connect ENOENT /tmp/example/rpc';window.fetch=async(url,init)=>window.failing&&String(init?.body).includes('"action":"engines"')
    ?new Response(JSON.stringify({error:window.failing}),{status:500,headers:{'content-type':'application/json'}}):real(url,init);});
  await page.reload({waitUntil:'domcontentloaded'});await page.waitForSelector('section[data-col="shared"] article');if(!await page.$(box))await page.click('section[data-col="shared"] article');
  const select=async()=>{await page.waitForFunction(()=>[...document.querySelectorAll('.thread article .body p')].some(e=>e.textContent.includes('답변 본문')),{polling:100});
    await page.evaluate(()=>{const e=[...document.querySelectorAll('.thread article .body p')].find(e=>e.textContent.includes('답변 본문'));getSelection().selectAllChildren(e);e.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,button:0,clientX:700,clientY:300}));});};
  // An error from inside is not for the user; what the hub says to them is.
  await select();await f.shows(menu+' [role=alert]','다시 시도하고 있습니다: 서버와 연결하지 못했습니다.');assert.equal(await page.evaluate(()=>/ENOENT|\/tmp/.test(document.body.innerText)),false);
  await page.evaluate(()=>{window.failing='실행기를 찾지 못했습니다';});await f.shows(menu+' [role=alert]','엔진 목록을 불러오지 못해 다시 시도하고 있습니다: 실행기를 찾지 못했습니다');await shot(page,'quote-no-engines');
  const off=await page.evaluate(menu=>Object.fromEntries(['.quote-code','.send-code','.template-trigger','.template-add'].map(at=>[at,document.querySelector(menu+' button'+at).disabled])),menu);
  assert.deepEqual(off,{'.quote-code':false,'.send-code':true,'.template-trigger':true,'.template-add':false});
  await page.click(menu+' .template-add');await page.waitForSelector('[aria-label="템플릿 내용"]');await page.click('[role="dialog"] button[aria-label="닫기"]');
  await f.press('.form-actions','확인');await page.waitForSelector('[aria-label="템플릿 내용"]',{hidden:true});
  await select();await f.press(menu,'입력창에 인용');await f.shows('.toast','인용했습니다');assert.match(await f.value(),/답변 본문입니다/);
  await f.shows('.thread .shared-reply','실행기를 찾지 못했습니다');
  // It is read again by itself, and what was said of it goes.
  await page.evaluate(()=>{window.failing='';});await select();await page.waitForSelector(trigger+':not(:disabled)');
  assert.equal(await page.$(menu+' [role=alert]'),null);await f.shows(menu,'Claude · Opus 9 · 읽기 전용');
  assert.equal(sent.length,0);assert.deepEqual(f.d.errors,[]);
});
