import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {other,until} from '../hub/collaboration-fixture.ts';
import {all,columns,desk,engine,shot} from './shared-desk.mjs';

// The code view of a shared thread: files of its server, never those of this computer.
const read={checkedAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'};
const hello=d=>d.hello({type:'hello',runnerId:'local',host:'mac',sessions:[],capabilities:{engines:['claude'],close:true,modelCatalogs:{
  claude:{engine:'claude',...read,models:[{id:'claude-opus-9',label:'Opus 9',efforts:['low'],isDefault:true}]}}}});
const column=d=>columns([{id:'shared',title:'공유',filter:{projectIds:[d.id(d.project)]}},all]);
const panel='.code-panel',box='.thread .shared-reply textarea';
const write=(f,path,text)=>{const at=join(f.far,'project',path);mkdirSync(join(at,'..'),{recursive:true});writeFileSync(at,text);};
const shows=(page,at,wanted,shown=true)=>page.waitForFunction((at,wanted,shown)=>!!document.querySelector(at)?.innerText.includes(wanted)===shown,{polling:100},at,wanted,shown)
  .catch(async()=>assert.fail(`${at}: ${await page.evaluate(at=>document.querySelector(at)?.innerText,at)}, 기대 ${shown?'':'없음 '}${wanted}`));
const press=async(page,at,label)=>{
  await page.waitForFunction((at,label)=>[...document.querySelectorAll(at+' button')].some(b=>(b.innerText.trim()||b.ariaLabel)===label&&!b.disabled),{polling:100},at,label)
    .catch(async()=>assert.fail(`${label} 버튼 없음: ${await page.evaluate(at=>document.querySelector(at)?.innerText,at)}`));
  await page.evaluate((at,label)=>[...document.querySelectorAll(at+' button')].find(b=>(b.innerText.trim()||b.ariaLabel)===label&&!b.disabled).click(),at,label);
};
const openThread=async(page,text,col='shared')=>{
  await page.waitForFunction((text,col)=>[...document.querySelectorAll(`section[data-col="${col}"] article`)].some(e=>e.innerText.includes(text)),{polling:100},text,col);
  // With the new-task box open too, the code view would cover the thread.
  await page.evaluate(()=>document.querySelector('aside.compose .cmp-head button[aria-label="닫기"]')?.click());
  await page.waitForSelector('aside.compose',{hidden:true});
  await page.evaluate((text,col)=>[...document.querySelectorAll(`section[data-col="${col}"] article`)].find(e=>e.innerText.includes(text)).click(),text,col);
  await page.waitForFunction(text=>document.querySelector('.thread')?.innerText.includes(text),{polling:100},text);
};
const toReply=async page=>{
  await press(page,panel,'답장 쓰기');
  await page.waitForFunction(at=>document.activeElement===document.querySelector(at),{},box);
};
const toggle=async page=>{await page.keyboard.down('Control');await page.keyboard.press('Slash');await page.keyboard.up('Control');};
const pick=(page,line)=>page.click(`${panel} [data-diff-row="${line-1}"] code`);

test('공유 코드뷰는 이름과 경로가 같은 로컬 프로젝트가 있어도 공유 서버의 파일만 보이고, 고른 줄을 답장에 붙인다',{timeout:90_000},async t=>{
  engine(t,`answer('줄을 확인했습니다');`);
  const d=await desk(t,f=>{
    write(f,'src/app.ts',Array.from({length:300},(_,i)=>`const server${i+1} = ${i+1}; // 공유 서버`).join('\n'));
    write(f,'src/next.ts','export const next = 1;\n');write(f,'README.md','공유 안내');
    for(let i=0;i<120;i++)write(f,`many/f${String(i).padStart(3,'0')}.txt`,'글');
    const local=join(f.dir,'local','공유');mkdirSync(join(local,'src'),{recursive:true});writeFileSync(join(local,'src/app.ts'),'로컬 비밀 내용');
    f.hub.createTask(f.hub.createProject('공유',local).id,'일반','로컬 같은 이름','default','claude');
    f.run(f.me,'질문','공유 답변');
  });
  const page=await d.open(column(d)),asked=[];hello(d);
  await openThread(page,'공유 답변');
  page.on('request',r=>asked.push(r.method()+' '+new URL(r.url()).pathname));
  await toggle(page);
  await press(page,panel,'▸ src/');await press(page,panel,'app.ts');
  await shows(page,panel,'const server1 = 1; // 공유 서버');
  const text=await page.$eval(panel,e=>e.innerText+[...e.querySelectorAll('[aria-label]')].map(b=>b.ariaLabel).join());
  assert.doesNotMatch(text,/로컬 비밀|최근 작업|미커밋|worktree|브랜치|GitHub|렌더링|편집기|diff/i);
  // No menu that opens files of this computer.
  await page.click(panel+' .code-file[aria-pressed=true]',{button:'right'});await page.click(panel+' .code-path',{button:'right'});
  assert.equal(await page.$('.menu'),null);
  // The same keys as in the code view of other threads.
  await page.focus(panel+' .code-diff');await page.keyboard.press(']');await shows(page,panel,'export const next');
  await page.keyboard.press('[');await shows(page,panel,'const server1 =');
  await press(page,panel,'다음 200줄 표시 (100줄 남음)');
  await pick(page,7);
  await shows(page,'.thread .shared-line','src/app.ts · 7행');
  await shot(page,'code');
  // Let go with Escape, and the panel stays; picked again by keyboard.
  await page.keyboard.press('Escape');
  await page.waitForSelector('.thread .shared-line',{hidden:true});assert.ok(await page.$(panel));
  await page.focus(panel+' [data-diff-row="6"] .code-sign');await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');
  await shows(page,'.thread .shared-line','src/app.ts · 8행');
  await toReply(page);
  await page.keyboard.type('이 줄을 설명해 주세요');
  await press(page,'.thread .shared-reply','전송');
  await shows(page,'.thread','줄을 확인했습니다');
  const {reference}=d.s.state(d.me,d.project,d.thread).turns.at(-1);
  assert.deepEqual([reference.path,reference.line],['src/app.ts',8]);
  assert.equal(await page.$('.thread .shared-line'),null,'보낸 줄은 다음 요청에 붙지 않는다');
  // A long folder comes in pages, and stays as long when it is read again.
  await press(page,panel,'↑ 상위 폴더');await press(page,panel,'▸ many/');
  const count=n=>page.waitForFunction((at,n)=>document.querySelectorAll(at+' .code-file-name').length===n,{polling:100},panel,n);
  await count(100);await press(page,panel+' .code-files','더 보기');await count(120);
  await page.click(panel+' [aria-label="코드 새로고침"]');await delay(500);await count(120);
  // The post names the line; the file has changed since.
  write(d,'src/app.ts','바뀐 첫 줄\n둘째 줄');
  await toggle(page);await page.waitForSelector(panel,{hidden:true});
  await press(page,'.thread article','src/app.ts · 8행');
  await shows(page,panel,'글에서 가리킨 뒤 파일이 바뀌었습니다');await shows(page,panel,'바뀐 첫 줄');
  // Everything came through the shared connection.
  assert.deepEqual([...new Set(asked)].filter(x=>/code-view|preview|file|github|library|open/.test(x)),[]);
  // The local thread of the same project name still shows its own folder.
  await toggle(page);
  await openThread(page,'로컬 같은 이름','all');await toggle(page);
  await until(()=>asked.includes('POST /api/code-view'));
  assert.equal(await page.$eval(panel,e=>e.innerText.includes('공유 서버의 파일')),false);
  assert.deepEqual(d.errors,[]);
});

test('늦게 온 파일은 다른 파일이나 스레드에 보이지 않고, 접근이 끝나면 열린 파일과 고른 줄이 함께 사라진다',{timeout:90_000},async t=>{
  let theirs;
  const d=await desk(t,f=>{
    write(f,'a.txt','늦은 가 파일');write(f,'b.txt','나 파일');
    f.run(f.me,'질문','첫 답변');theirs=f.s.fork(other,f.project,'동료 스레드');f.run(other,'동료 질문','동료 답변',theirs);
  });
  const page=await d.open(column(d));hello(d);
  await openThread(page,'동료 답변');await toggle(page);
  await shows(page,panel,'a.txt');
  d.slow(1500);await press(page,panel,'a.txt');await delay(300);
  d.slow(0);await press(page,panel,'b.txt');await shows(page,panel,'나 파일');
  await delay(1600);assert.equal(await page.$eval(panel,e=>e.innerText.includes('늦은 가 파일')),false);
  // Another thread opened while a file is still on its way.
  d.slow(1500);await press(page,panel,'a.txt');await delay(300);d.slow(0);
  await toggle(page);await openThread(page,'첫 답변');await toggle(page);
  await shows(page,panel,'목록에서 읽을 파일을 선택해 주세요');
  await delay(1600);assert.equal(await page.$eval(panel,e=>e.innerText.includes('늦은 가 파일')),false);
  // Lines belong to the thread they were picked for.
  await toggle(page);await openThread(page,'동료 답변');await toggle(page);
  await press(page,panel,'b.txt');await shows(page,panel,'나 파일');await pick(page,1);
  await shows(page,'.thread .shared-line','b.txt · 1행');
  // Changed on the server: what was picked is let go.
  write(d,'b.txt','나 파일 새 내용');await page.click(panel+' [aria-label="코드 새로고침"]');
  await shows(page,panel,'파일이 바뀌어 고른 줄을 해제했습니다');
  await page.waitForSelector('.thread .shared-line',{hidden:true});
  await pick(page,1);await shows(page,'.thread .shared-line','b.txt · 1행');
  d.s.setAccess(other,d.project,theirs,'private',[],1);
  await page.waitForSelector(panel,{hidden:true});
  await d.text(page,'나 파일 새 내용',false);
  d.s.setAccess(other,d.project,theirs,'project',[],2);
  await openThread(page,'동료 답변');
  assert.equal(await page.$(panel),null);assert.equal(await page.$('.thread .shared-line'),null);
  assert.deepEqual(d.errors,[]);
});

test('가리킨 줄이 바뀐 요청은 새 줄을 골라야 실행하고, 고르는 사이 또 바뀌면 다시 묻는다',{timeout:90_000},async t=>{
  engine(t,`answer('다시 고른 줄로 답했습니다');`);
  const d=await desk(t,f=>{write(f,'note.txt','하나\n둘\n셋');f.run(f.me,'질문','첫 답변');});
  const page=await d.open(column(d)),turn=()=>d.s.state(d.me,d.project,d.thread).turns.at(-1);hello(d);
  await openThread(page,'첫 답변');
  const {seq}=d.s.submit(other,d.project,{thread:d.thread,key:randomUUID(),engine:'claude',text:'동료 작업'}),{lease}=d.s.claim(other,d.project,d.thread,0,seq);
  await toggle(page);await press(page,panel,'note.txt');await shows(page,panel,'둘');await pick(page,2);
  await toReply(page);await page.keyboard.type('이 줄은 왜 있나요');await press(page,'.thread .shared-reply','대기');
  await until(()=>turn().state==='queued');
  await toggle(page);await page.waitForSelector(panel,{hidden:true});
  write(d,'note.txt','하나\n새 줄\n둘\n셋');
  d.s.finish(other,seq,lease,'동료가 끝냄');
  await until(()=>turn().state==='confirm');
  await press(page,'.thread .queued','파일 열고 줄 고르기');
  await shows(page,panel,'새 줄');await shows(page,panel,'줄 위치가 다를 수 있습니다');
  await pick(page,3);
  await shot(page,'code-confirm');
  // It changes once more before the answer.
  write(d,'note.txt','하나\n새 줄\n또 새 줄\n둘\n셋');
  await press(page,'.thread .queued','고른 3행으로 다시 확인');
  await shows(page,panel,'또 새 줄');
  assert.equal(turn().state,'confirm');
  await page.waitForSelector('.thread .shared-line',{hidden:true});
  await pick(page,4);
  await press(page,'.thread .queued','고른 4행으로 다시 확인');
  await shows(page,'.thread','다시 고른 줄로 답했습니다');
  assert.equal(turn().reference.line,4);
  await page.waitForSelector('.thread .shared-line',{hidden:true});
  // A file that is gone cannot be asked about.
  rmSync(join(d.far,'project/note.txt'));
  await page.click(panel+' [aria-label="코드 새로고침"]');
  await shows(page,panel,'파일이 없습니다');assert.equal(await page.$(panel+' .code-line'),null);
  assert.deepEqual(d.errors,[]);
});

test('좁은 창의 공유 스레드에서도 메뉴로 코드뷰를 열고, 줄을 골라 답장으로 돌아온다',{timeout:60_000},async t=>{
  const d=await desk(t,f=>{write(f,'src/app.ts','const a = 1;\nconst b = 2;');f.run(f.me,'질문','공유 답변');});
  const page=await d.open(column(d));hello(d);
  await openThread(page,'공유 답변');
  await page.setViewport({width:420,height:800});
  await page.waitForSelector('.thread button[aria-label="스레드 더보기"]',{visible:true});
  await page.click('.thread button[aria-label="스레드 더보기"]');await press(page,'.menu[role=menu]','코드뷰');
  await press(page,panel,'▸ src/');await press(page,panel,'app.ts');await shows(page,panel,'const b = 2;');
  await pick(page,2);await shot(page,'code-phone');
  await press(page,panel,'답장 쓰기');
  await page.waitForSelector(panel,{hidden:true});await shows(page,'.thread .shared-line','src/app.ts · 2행');
  await shot(page,'code-phone-reply');
  assert.deepEqual(d.errors,[]);
});

test('고른 줄은 글과 한 초안으로 남고, 응답을 잃거나 파일이 바뀌어도 이유를 알리며 글을 지킨다',{timeout:90_000},async t=>{
  engine(t,`answer('줄을 확인했습니다');`);
  let second;
  const d=await desk(t,f=>{write(f,'note.txt','하나\n비밀 둘째 줄\n셋');f.run(f.me,'질문','첫 답변');second=f.s.fork(other,f.project,'둘째');f.run(other,'둘째 질문','둘째 답변',second);});
  const page=await d.open(column(d)),line='.thread .shared-line',reply='.thread .shared-reply';hello(d);
  const value=(p=page)=>p.$eval(box,e=>e.value),asked=()=>d.s.state(d.me,d.project,d.thread).turns.filter(x=>x.reference);
  const stored=()=>page.evaluate(()=>localStorage.getItem('agent-desk.drafts.v1')??'');
  await openThread(page,'첫 답변');await toggle(page);
  await press(page,panel,'note.txt');await shows(page,panel,'비밀 둘째 줄');await pick(page,2);
  await toReply(page);await page.keyboard.type('이 줄은 왜 있나요');
  // Another window and a reload show both, and the file itself is not stored.
  const twin=await d.open();await openThread(twin,'첫 답변');await shows(twin,line,'note.txt · 2행');
  assert.equal(await value(twin),'이 줄은 왜 있나요');await twin.close();await page.bringToFront();
  await page.reload({waitUntil:'domcontentloaded'});await openThread(page,'첫 답변');
  await shows(page,line,'note.txt · 2행');assert.equal(await value(),'이 줄은 왜 있나요');
  assert.match(await stored(),/note\.txt/);assert.doesNotMatch(await stored(),/비밀 둘째 줄/);
  // No answer: the reason is still there after another thread was open.
  await page.setRequestInterception(true);
  let lose=2,held;
  page.on('request',async r=>{
    if(r.method()!=='POST'||!r.url().endsWith('/messages')||!lose&&held===undefined)return void r.continue();
    if(lose){lose--;return void r.abort();}
    const answer=await d.http(new URL(r.url()).pathname,{method:'POST',headers:{'x-desk-operation-id':r.headers()['x-desk-operation-id']},body:JSON.parse(r.postData())});
    held=()=>r.respond({status:answer.status,contentType:'application/json',body:answer.text});
  });
  await press(page,reply,'전송');await shows(page,reply,'결과를 확인하지 못했습니다');
  await openThread(page,'둘째 답변');await openThread(page,'첫 답변');
  await shows(page,line,'note.txt · 2행');await delay(300);
  await shows(page,reply,'결과를 확인하지 못했습니다');
  // The file is another one by now: the old line would be refused each time.
  write(d,'note.txt','새 첫 줄\n하나\n비밀 둘째 줄\n셋');
  await press(page,reply,'전송');
  await shows(page,'.toast','줄을 다시 고른 뒤 보내세요');
  await shows(page,panel,'새 첫 줄');await page.waitForSelector(line,{hidden:true});
  assert.equal(await value(),'이 줄은 왜 있나요');assert.equal(asked().length,0);
  await pick(page,3);await shows(page,line,'note.txt · 3행');await shows(page,reply,'빠졌습니다',false);
  // The code view alone finds out that the file changed: the first press must not send the text without its line.
  write(d,'note.txt','새 첫 줄\n하나\n비밀 둘째 줄\n넷');await page.click(panel+' [aria-label="코드 새로고침"]');
  await shows(page,reply,'고른 줄(note.txt · 3행)이 빠졌습니다');assert.equal(await page.$eval(reply+' .btn.primary',e=>e.disabled),true);
  await shows(page,panel,'넷');await pick(page,3);await shows(page,reply,'빠졌습니다',false);
  // Written on while it goes out: the line stays with what is left.
  await toReply(page);held=null;await press(page,reply,'전송');await until(()=>held);
  await page.focus(box);await page.keyboard.press('End');await page.keyboard.type(' 더');held();held=undefined;
  await shows(page,'.thread','줄을 확인했습니다');
  await shows(page,line,'note.txt · 3행');assert.equal(await value(),'이 줄은 왜 있나요 더');
  assert.deepEqual(asked().map(x=>x.reference.line),[3]);
  // Both go when the server is no longer open to this member.
  d.farDb.exec('UPDATE workspace_peer SET revoked=1;DELETE FROM ssh_session');
  await d.text(page,'줄을 확인했습니다',false);
  await page.waitForFunction(()=>!localStorage.getItem('agent-desk.drafts.v1')?.includes('note.txt'),{polling:100});
  assert.doesNotMatch(await stored(),/이 줄은 왜/);
  assert.deepEqual(d.errors,[]);
});

test('보내는 동안 줄만 바뀌면 접수된 글은 비우고 새로 고른 줄만 남긴다',{timeout:90_000},async t=>{
  engine(t,`answer('줄을 확인했습니다');`);
  const d=await desk(t,f=>{write(f,'note.txt','하나\n둘\n셋');f.run(f.me,'질문','첫 답변');});
  const page=await d.open(column(d)),line='.thread .shared-line',reply='.thread .shared-reply';hello(d);
  const asked=()=>d.s.state(d.me,d.project,d.thread).turns.filter(x=>x.reference).map(x=>[x.text,x.reference.line]);
  const emptied=()=>page.waitForFunction(at=>document.querySelector(at)?.value==='',{polling:100},box).catch(()=>assert.fail('접수된 글이 남았습니다'));
  await openThread(page,'첫 답변');await toggle(page);
  await press(page,panel,'note.txt');await shows(page,panel,'셋');
  await page.setRequestInterception(true);
  let held;
  page.on('request',async r=>{
    if(r.method()!=='POST'||!r.url().endsWith('/messages'))return void r.continue();
    const answer=await d.http(new URL(r.url()).pathname,{method:'POST',headers:{'x-desk-operation-id':r.headers()['x-desk-operation-id']},body:JSON.parse(r.postData())});
    held=()=>r.respond({status:answer.status,contentType:'application/json',body:answer.text});
  });
  const send=async text=>{held=undefined;await toReply(page);await page.keyboard.type(text);await press(page,reply,'전송');await until(()=>held);};
  // Another line is picked before the answer.
  await pick(page,2);await send('첫 줄 질문');
  await pick(page,3);await shows(page,line,'note.txt · 3행');held();
  await emptied();await shows(page,line,'note.txt · 3행');
  assert.deepEqual(asked(),[['첫 줄 질문',2]]);
  // The line left over goes with the next text, and is let go before its answer as the file changes.
  await send('둘째 줄 질문');
  write(d,'note.txt','새 첫 줄\n하나\n둘\n셋');await page.click(panel+' [aria-label="코드 새로고침"]');
  await page.waitForSelector(line,{hidden:true});held();
  await emptied();assert.equal(await page.$(line),null);
  assert.deepEqual(asked(),[['첫 줄 질문',2],['둘째 줄 질문',3]]);
  assert.deepEqual(d.errors,[]);
});

test('코드뷰가 파일을 읽지 못해도 쓰던 글의 줄은 남고, 보내면 줄 없이 실행하지 않고 알린다',{timeout:60_000},async t=>{
  engine(t,`process.exit(1);`); // Only its presence matters here; CI has no engine installed.
  const d=await desk(t,f=>{write(f,'src/note.txt','하나\n둘');f.run(f.me,'질문','첫 답변');});
  const page=await d.open(column(d)),line='.thread .shared-line',turns=()=>d.s.state(d.me,d.project,d.thread).turns.length;hello(d);
  await openThread(page,'첫 답변');await toggle(page);
  await press(page,panel,'▸ src/');await press(page,panel,'note.txt');await shows(page,panel,'둘');await pick(page,2);
  await toReply(page);await page.keyboard.type('이 줄은 왜 있나요');
  const before=turns();
  rmSync(join(d.far,'project/src'),{recursive:true});
  await page.click(panel+' [aria-label="코드 새로고침"]');
  await shows(page,panel,'파일을 읽지 못했습니다: 폴더가 없습니다');
  assert.equal(await page.$(panel+' .code-line'),null,'파일 내용은 비운다');
  await shows(page,line,'src/note.txt · 2행');
  await press(page,'.thread .shared-reply','전송');
  await shows(page,'.toast','줄을 다시 고른 뒤 보내세요');
  assert.equal(await page.$eval(box,e=>e.value),'이 줄은 왜 있나요');assert.equal(turns(),before);
  // Nor by the next press, also after a reload, until the user says so.
  const reply='.thread .shared-reply',again=async()=>{await page.focus(box);await page.keyboard.down('Control');await page.keyboard.press('Enter');await page.keyboard.up('Control');};
  const blocked=()=>page.$eval(reply+' .btn.primary',e=>e.disabled);
  await shows(page,reply,'고른 줄(src/note.txt · 2행)이 빠졌습니다');assert.equal(await blocked(),true);await again();
  await page.waitForFunction(()=>localStorage.getItem('agent-desk.drafts.v1')?.includes('dropped'),{polling:100});
  await page.reload({waitUntil:'domcontentloaded'});await openThread(page,'첫 답변');
  await shows(page,reply,'고른 줄(src/note.txt · 2행)이 빠졌습니다');await again();
  assert.equal(await blocked(),true);assert.equal(turns(),before);
  await press(page,reply,'줄 없이 보내기');await until(()=>turns()===before+1);
  assert.deepEqual([d.s.state(d.me,d.project,d.thread).turns.at(-1).text,d.s.state(d.me,d.project,d.thread).turns.at(-1).reference??null],['이 줄은 왜 있나요',null]);
  await shows(page,reply,'빠졌습니다',false);
  assert.deepEqual(d.errors,[]);
});

test('늦게 온 폴더 목록은 버리고, 파일만 읽을 수 없게 되면 이유를 알리고 내용을 비운다',{timeout:60_000},async t=>{
  const d=await desk(t,f=>{write(f,'slow/late.txt','늦음');write(f,'quick/now.txt','지금 내용');f.run(f.me,'질문','첫 답변');});
  const page=await d.open(column(d));hello(d);
  await openThread(page,'첫 답변');await toggle(page);
  await shows(page,panel,'slow/');
  d.slow(1500);await press(page,panel,'▸ slow/');await delay(300);d.slow(0);
  await press(page,panel,'↑ 상위 폴더');await press(page,panel,'▸ quick/');await shows(page,panel,'now.txt');
  await delay(1700);
  await shows(page,panel,'now.txt');await shows(page,panel,'late.txt',false);
  await press(page,panel,'now.txt');await shows(page,panel,'지금 내용');await pick(page,1);await shows(page,'.thread .shared-line','now.txt');
  // A link in its place leads outside the project.
  const outside=join(d.dir,'outside-secret.txt'),at=join(d.far,'project/quick/now.txt');
  writeFileSync(outside,'바깥 내용');rmSync(at);symlinkSync(outside,at);
  await page.click(panel+' [aria-label="코드 새로고침"]');
  await shows(page,panel,'링크는 열 수 없습니다');await shows(page,panel,'지금 내용',false);
  await page.waitForSelector('.thread .shared-line',{hidden:true});
  assert.doesNotMatch(await page.$eval(panel,e=>e.innerText),/outside-secret|바깥 내용|목록을 읽지 못했습니다/);
  rmSync(join(d.far,'project/quick'),{recursive:true});
  await page.click(panel+' [aria-label="코드 새로고침"]');
  await shows(page,panel,'파일을 읽지 못했습니다: 폴더가 없습니다');await shows(page,panel,'목록을 읽지 못했습니다: 폴더가 없습니다');
  await press(page,panel,'↑ 상위 폴더');await shows(page,panel,'slow/');
  assert.deepEqual(d.errors,[]);
});
