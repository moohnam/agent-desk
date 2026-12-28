import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {other,until} from '../hub/collaboration-fixture.ts';
import {all,columns,desk,engine,shot} from './shared-desk.mjs';
import {chooseSelect} from './select-control.mjs';

// Members, access, forks and takeovers from the desk's own thread and project menus.
const read={checkedAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'};
const hello=d=>d.hello({type:'hello',runnerId:'local',host:'mac',sessions:[],capabilities:{engines:['claude'],close:true,modelCatalogs:{
  claude:{engine:'claude',...read,models:[{id:'claude-opus-9',label:'Opus 9',efforts:['low'],isDefault:true}]}}}});
const column=d=>columns([{id:'shared',title:'공유',filter:{projectIds:[d.id(d.project)]}},all]);
const third={id:'third',device:'y'},dialog='[role=dialog][aria-modal=true]',menu='.menu[role=menu]';
const openThread=async(page,text)=>{
  await page.waitForFunction(text=>[...document.querySelectorAll('section[data-col="shared"] article')].some(e=>e.innerText.includes(text)),{polling:100},text);
  await page.evaluate(text=>[...document.querySelectorAll('section[data-col="shared"] article')].find(e=>e.innerText.includes(text)).click(),text);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.thread .shared-reply textarea',{visible:true});
};
const shows=(page,at,wanted,shown=true)=>page.waitForFunction((at,wanted,shown)=>!!document.querySelector(at)?.innerText.includes(wanted)===shown,{polling:100},at,wanted,shown)
  .catch(async()=>assert.fail(`${at}: ${await page.evaluate(at=>document.querySelector(at)?.innerText,at)}, 기대 ${shown?'':'없음 '}${wanted}`));
const press=async(page,at,label)=>{
  await page.waitForFunction((at,label)=>[...document.querySelectorAll(at+' button')].some(b=>b.innerText.trim()===label&&!b.disabled),{polling:100},at,label)
    .catch(async()=>assert.fail(`${label} 버튼 없음: ${await page.evaluate(at=>document.querySelector(at)?.innerText,at)}`));
  await page.evaluate((at,label)=>[...document.querySelectorAll(at+' button')].find(b=>b.innerText.trim()===label&&!b.disabled).click(),at,label);
};
const threadMenu=async(page,name='컬럼 메뉴')=>{
  await page.click(`.thread button[aria-label="${name}"]`);
  await page.waitForSelector(menu);
  return page.$eval(menu,e=>e.innerText);
};
const closeMenu=async page=>{await page.keyboard.press('Escape');await page.waitForSelector(menu,{hidden:true});};
const closeDialog=async page=>{await page.keyboard.press('Escape');await page.waitForSelector(dialog,{hidden:true});};
const answers=page=>{const asked=[];page.on('dialog',x=>{asked.push(x.message());void x.accept();});return asked;};

test('인수는 내용을 확인한 뒤 읽기 전용으로 시작하고, 거기서 고른 쓰기는 기억하지 않는다',{timeout:90_000},async t=>{
  engine(t,`fs.writeFileSync(dir+'/input',input);answer('이어서 끝냈습니다');`);
  const d=await desk(t,f=>f.run(f.me,'질문','답변')),page=await d.open(column(d)),right='.thread .shared-right',box='.thread .shared-reply textarea';
  hello(d);
  await openThread(page,'답변');
  await chooseSelect(page,'.thread select[aria-label="쓰기 권한"]','write');
  await shows(page,right,'쓰기');
  const {seq}=d.s.submit(other,d.project,{thread:d.thread,key:randomUUID(),engine:'claude',text:'동료가 하던 작업'}),{lease}=d.s.claim(other,d.project,d.thread,0,seq);
  await press(page,'.thread .queued','인수…');
  await shows(page,'.shared-takeover','동료가 하던 작업');
  assert.equal(d.s.state(d.me,d.project,d.thread).turns.at(-1).state,'running','확인하는 동안에는 멈추지 않는다');
  await shows(page,right,'읽기 전용');
  // Giving it up brings back what was chosen for the thread.
  await press(page,'.shared-takeover','인수 취소');await shows(page,right,'쓰기');
  await press(page,'.thread .queued','인수…');await shows(page,right,'읽기 전용');
  await page.focus(box);await page.keyboard.type('마저 해 주세요');
  await shot(page,'takeover');
  // The right to take over ends while the page is open.
  d.s.change(d.me,d.project,other.id,'','Owner');d.s.change(other,d.project,d.me.id,'','Viewer');
  await shows(page,'.shared-takeover','뷰어는 작업을 인수할 수 없습니다');
  await shows(page,'.thread .queued','인수…',false);
  assert.equal(await page.$eval('.thread .shared-reply .btn.primary',e=>e.disabled),true);
  d.s.change(other,d.project,d.me.id,'','Editor');
  await shows(page,'.shared-takeover','뷰어는',false);
  await chooseSelect(page,'.thread select[aria-label="쓰기 권한"]','read');
  await press(page,'.thread .shared-reply','중단하고 인수');
  await until(()=>d.s.state(d.me,d.project,d.thread).turns.at(-1).takeover===seq);
  assert.equal(d.s.state(d.me,d.project,d.thread).turns.at(-1).write,false);
  await page.waitForSelector('.shared-takeover',{hidden:true});
  d.s.stopped(other,seq,lease);
  await d.text(page,'이어서 끝냈습니다');
  // The epoch moved with the role above, so choose again, then take over with writing.
  await shows(page,right,'읽기 전용');
  const next=d.s.submit(other,d.project,{thread:d.thread,key:randomUUID(),engine:'claude',text:'또 다른 작업'}),claim=d.s.claim(other,d.project,d.thread,0,next.seq);
  await press(page,'.thread .queued','인수…');await shows(page,'.shared-takeover','또 다른 작업');
  await chooseSelect(page,'.thread select[aria-label="쓰기 권한"]','write');await shows(page,right,'쓰기');
  await page.focus(box);await page.keyboard.type('고쳐 주세요');
  await press(page,'.thread .shared-reply','중단하고 인수');
  await until(()=>d.s.state(d.me,d.project,d.thread).turns.at(-1).write===true);
  await shows(page,right,'읽기 전용');
  d.s.stopped(other,next.seq,claim.lease);
  // One that ends while it is looked at is not taken over.
  await until(()=>d.s.state(d.me,d.project,d.thread).turns.at(-1).state==='done');
  const last=d.s.submit(other,d.project,{thread:d.thread,key:randomUUID(),engine:'claude',text:'곧 끝날 작업'}),held=d.s.claim(other,d.project,d.thread,0,last.seq);
  await press(page,'.thread .queued','인수…');await shows(page,'.shared-takeover','곧 끝날 작업');
  d.s.finish(other,last.seq,held.lease,'먼저 끝남');
  await shows(page,'.shared-takeover','인수할 실행이 이미 끝났습니다');
  assert.deepEqual(d.errors,[]);
});

test('공개 범위는 만든 사람만 바꾸고, 포크는 원본의 제한을 물려받는다',{timeout:90_000},async t=>{
  let theirs;
  const d=await desk(t,f=>{
    f.s.change(f.me,f.project,third.id,'서연','Viewer');
    f.run(f.me,'질문','첫 답변');theirs=f.s.fork(other,f.project,'동료 스레드');f.run(other,'동료 질문','동료 답변',theirs);
  });
  hello(d);
  const page=await d.open(column(d)),sees=(who,title='일반')=>d.s.state(who,d.project).threads.some(x=>x.title===title);
  await openThread(page,'첫 답변');
  assert.match(await threadMenu(page),/공개 범위 변경\s+포크\s+멤버 및 권한/);
  await shot(page,'manage-menu');
  await press(page,menu,'공개 범위 변경');
  await page.click(dialog+' input[value=selected]');
  await page.click(dialog+' input[type=checkbox][aria-label="준호"]');
  await shot(page,'manage-access');
  // Another window of mine changed it first: nothing is overwritten, and the dialog shows what it is now.
  d.s.setAccess(d.me,d.project,d.thread,'private',[],1);
  await page.waitForSelector(dialog+' input[value=private]:checked');
  await page.click(dialog+' input[value=selected]');
  await page.click(dialog+' input[type=checkbox][aria-label="준호"]');
  await press(page,dialog,'저장');
  await page.waitForSelector(dialog,{hidden:true});
  assert.deepEqual([sees(other),sees(third)],[true,false]);
  await shows(page,'.thread .thread-visibility','지정 멤버 1명');
  // The server refuses what was decided on an older state.
  await threadMenu(page);await press(page,menu,'공개 범위 변경');
  await page.click(dialog+' input[value=project]');
  d.slow(400);
  await page.evaluate((at)=>[...document.querySelectorAll(at+' button')].find(b=>b.innerText==='저장').click(),dialog);
  d.s.setAccess(d.me,d.project,d.thread,'private',[],3);
  await shows(page,dialog,'공개 범위가 변경됐습니다');
  d.slow(0);
  assert.equal(sees(other),false);
  await closeDialog(page);
  // A fork of a restricted thread.
  await shows(page,'.thread .thread-visibility','나만 보기');
  await threadMenu(page);await press(page,menu,'포크');
  await shows(page,dialog,'원본의 공개 제한을 물려받습니다');
  await shows(page,dialog,'원본을 볼 수 있는 사람만');
  await shot(page,'manage-fork');
  await page.$eval(dialog+' input',e=>e.select());await page.keyboard.type('복사본');
  await press(page,dialog,'포크 만들기');
  await page.waitForFunction(()=>document.querySelector('.thread h2')?.innerText==='복사본',{polling:100});
  await d.text(page,'첫 답변');
  assert.equal(sees(other,'복사본'),false);
  assert.doesNotMatch(await threadMenu(page),/공개 범위 변경/);await closeMenu(page);
  await page.click('.thread .thread-details-toggle');
  await shows(page,'.thread','원본의 공개 제한을 따름');
  // Another's thread offers no change of who reads it.
  await openThread(page,'동료 답변');
  const text=await threadMenu(page);
  assert.doesNotMatch(text,/공개 범위 변경/);assert.match(text,/포크/);
  await press(page,menu,'포크');
  // Access ends while the dialog is open.
  d.s.setAccess(other,d.project,theirs,'private',[],1);
  await page.waitForSelector(dialog,{hidden:true});
  await d.text(page,'동료 답변',false);
  assert.deepEqual(d.errors,[]);
});

test('소유자는 역할 변경, 내보내기, 초대를 하고, 다른 멤버에게는 목록만 보인다',{timeout:90_000},async t=>{
  const d=await desk(t,f=>{f.s.change(f.me,f.project,third.id,'서연','Editor');f.run(f.me,'질문','답변');});
  hello(d);
  const page=await d.open(column(d)),asked=answers(page),roles=()=>Object.fromEntries(d.s.state(d.me,d.project).members.map(m=>[m.name,m.role]));
  const row=name=>page.waitForFunction((at,name)=>{
    const found=[...document.querySelectorAll(at+' .ws-row')].find(e=>e.querySelector('b')?.innerText===name);
    document.querySelectorAll('[data-row]').forEach(e=>e.removeAttribute('data-row'));found?.setAttribute('data-row','');return !!found;
  },{polling:100},dialog,name);
  const members=async()=>{await threadMenu(page);await press(page,menu,'멤버 및 권한');await page.waitForSelector(dialog);};
  await openThread(page,'답변');await members();
  await row('준호');await press(page,'[data-row]','뷰어로 변경');
  await until(()=>roles()['준호']==='Viewer');
  await shows(page,'[data-row]','뷰어');
  await row('서연');await press(page,'[data-row]','내보내기');
  await until(()=>!roles()['서연']);
  await shows(page,dialog,'서연',false);
  assert.match(asked[0],/준호 님의 역할을 뷰어로/);assert.match(asked[1],/서연 님을 프로젝트에서 내보낼까요/);
  // Two links, one of them cancelled.
  await press(page,dialog,'초대 링크 만들기');
  const link=()=>page.$eval('input[aria-label="초대 링크"]',e=>e.value);
  await page.waitForSelector('input[aria-label="초대 링크"]');const first=await link();
  await press(page,dialog,'새 초대 링크 만들기');
  await page.waitForFunction(first=>document.querySelector('input[aria-label="초대 링크"]')?.value!==first,{polling:100},first);
  await page.waitForFunction(at=>[...document.querySelectorAll(at+' button')].filter(b=>b.innerText==='초대 취소').length===2,{polling:100},dialog);
  await shot(page,'manage-members');
  await press(page,dialog,'초대 취소');
  await until(()=>d.farDb.prepare('SELECT count(*) AS n FROM project_invites').get().n===1);
  await page.waitForSelector('input[aria-label="초대 링크"]',{hidden:true});
  // Ownership moved elsewhere: the page may still show the buttons, and then loses them.
  d.s.change(d.me,d.project,other.id,'','Owner');
  await shows(page,dialog,'초대 링크',false);
  await shows(page,dialog,'소유권 이전',false);
  await closeDialog(page);
  // The project column has the same entry.
  await page.keyboard.press('F2');
  const head=`section[data-col="v:p:${d.id(d.project)}"]`;
  await page.waitForSelector(head);
  await page.click(head+' button[aria-label="컬럼 메뉴"]');
  await press(page,menu,'멤버 및 권한');
  await shows(page,dialog,'준호');
  assert.equal(await page.$eval(dialog,e=>/내보내기|초대/.test(e.innerText)),false);
  // Removed while it is open.
  d.s.change(other,d.project,d.me.id,'',null);
  await page.waitForSelector(dialog,{hidden:true});
  assert.deepEqual(d.errors,[]);
});

test('권한이 바뀐 직후의 요청은 서버가 거절하고 화면에 이유를 보이며, 좁은 창에도 같은 메뉴가 있다',{timeout:90_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'질문','답변')),page=await d.open(column(d));
  answers(page);hello(d);
  await openThread(page,'답변');
  await threadMenu(page);await press(page,menu,'멤버 및 권한');
  await page.waitForSelector(dialog);
  await page.setRequestInterception(true);
  let once=true;
  page.on('request',r=>{
    if(once&&r.postData()?.includes('"action":"role"')){once=false;d.s.change(d.me,d.project,other.id,'','Owner');}
    void r.continue();
  });
  await press(page,dialog,'뷰어로 변경');
  await shows(page,dialog,'소유자 권한이 필요합니다');
  await shows(page,dialog,'소유권 이전',false);
  await closeDialog(page);
  // The connection is lost: shown, and nothing is sent.
  await threadMenu(page);await press(page,menu,'공개 범위 변경');
  d.offline(true);
  await shows(page,dialog,'연결되면 바꿀 수 있습니다');
  assert.equal(await page.$eval(dialog+' form .btn.primary',e=>e.disabled),true);
  d.offline(false);
  await closeDialog(page);
  await page.click('aside.compose .cmp-head button[aria-label="닫기"]');
  await page.setViewport({width:420,height:800});
  await page.waitForSelector('.thread button[aria-label="스레드 더보기"]',{visible:true});
  const text=await threadMenu(page,'스레드 더보기');
  assert.match(text,/포크\s+멤버 및 권한/);assert.match(text,/코드뷰/);assert.doesNotMatch(text,/권한 규칙/);
  await shot(page,'manage-phone');
  assert.deepEqual(d.errors,[]);
});
