import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {other,until} from '../hub/collaboration-fixture.ts';
import {all,columns,desk,engine,shot} from './shared-desk.mjs';
import {chooseSelect} from './select-control.mjs';

// Requests to shared threads from the desk's own reply box and new work drawer.
const read={checkedAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'};
const hello=(d,more=[])=>d.hello({type:'hello',runnerId:'local',host:'mac',sessions:[],capabilities:{engines:['claude','codex','pi'],close:true,modelCatalogs:{
  claude:{engine:'claude',...read,models:[{id:'claude-opus-9',label:'Opus 9',aliases:['opus'],efforts:['low','high'],isDefault:true},{id:'claude-haiku-9',label:'Haiku 9',efforts:['low']},...more]}}}});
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
const enabled=(page,at)=>page.waitForFunction(at=>document.querySelector(at)&&!document.querySelector(at).disabled,{polling:100},at);
const writes=(page,on)=>shows(page,right,on?'쓰기':'읽기 전용');
const turns=d=>d.farDb.prepare('SELECT thread,author,writing,state,text FROM turns ORDER BY seq').all();
const role=(d,value)=>{
  if(d.s.state(d.me,d.project).members.find(m=>m.id===d.me.id).role==='Owner')d.s.change(d.me,d.project,other.id,'준호','Owner');
  d.s.change(other,d.project,d.me.id,'민지',value);
};
const optionState=async(page,label,value,at='.thread')=>{
  await page.click(`${at} button[aria-label^="${label}"], ${at} [aria-label^="${label}"] button`);
  await page.waitForSelector('[role=option]',{visible:true});
  const found=await page.$$eval('[role=option]',(list,value)=>{const e=list.find(e=>e.innerText.includes(value));return e&&{text:e.innerText,disabled:e.disabled||e.getAttribute('aria-disabled')==='true'};},value);
  await page.keyboard.press('Escape');
  return found;
};

test('답장은 읽기 전용에서 시작하고, 쓰기 선택은 그 스레드에만 남는다',{timeout:90_000},async t=>{
  engine(t,`answer('네, 확인했습니다');`);
  let second;
  const d=await desk(t,f=>{f.run(f.me,'첫 질문','첫 답변');second=f.s.fork(other,f.project,'둘째 스레드');f.run(other,'둘째 질문','둘째 답변',second);});
  hello(d);
  const page=await d.open(column(d)),sent=requests(page);
  await openThread(page,'첫 답변');
  await writes(page,false);
  await shows(page,'.thread .shared-audience','shared-host · 공유 · 프로젝트 전체에 공개');
  await write(page,'그냥 봐 주세요');await enabled(page,send);
  await shot(page,'reply-read');
  await page.click(send);
  await d.text(page,'네, 확인했습니다');
  assert.equal(await page.$eval(box,e=>e.value),'');
  assert.deepEqual([sent[0].body.shown_write,sent[0].body.write,sent[0].body.write_epoch],[false,false,undefined]);
  // `#write` is for this request only.
  await write(page,'#write 고쳐 주세요');
  await shows(page,right,'쓰기 · #write');await enabled(page,send);
  await page.click(send);
  await until(()=>turns(d).at(-1).text.includes('고쳐 주세요')&&turns(d).at(-1).state==='done');
  assert.deepEqual([sent[1].body.shown_write,sent[1].body.write],[true,false]);
  assert.equal(turns(d).at(-1).writing,1);
  await writes(page,false);
  // A choice stays with its thread, also after a reload.
  await chooseSelect(page,'.thread select[aria-label="쓰기 권한"]','write');
  await writes(page,true);
  await write(page,'#haiku 이 모델로 봐 주세요');
  await shows(page,'.thread .shared-reply','이전 모델이 읽은 파일 내용은 이어지지 않습니다');
  await shot(page,'reply-write');
  await write(page,'');
  await openThread(page,'둘째 답변');await writes(page,false);
  await page.reload({waitUntil:'domcontentloaded'});
  await openThread(page,'첫 답변');await writes(page,true);
  // Losing the right to write ends the choice, and getting it back does not bring it again.
  role(d,'Viewer');
  await writes(page,false);
  const viewer=await optionState(page,'쓰기 권한','파일');
  assert.ok(viewer);
  const denied=await optionState(page,'쓰기 권한','뷰어는');
  assert.equal(denied.disabled,true);
  await write(page,'#write 고쳐 주세요');
  await shows(page,'.thread .shared-reply','Viewer는 쓰기를 요청할 수 없습니다');
  assert.equal(await page.$eval(send,e=>e.disabled),true);
  await shot(page,'reply-viewer');
  d.s.change(other,d.project,d.me.id,'민지','Editor');
  await enabled(page,send);
  await write(page,'다시 편집자');await writes(page,false);
  const agy=await optionState(page,'엔진','개인 MCP');
  assert.equal(agy.disabled,true);
  assert.deepEqual(d.errors,[]);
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
  // The page sends another epoch than the hub knows.
  await chooseSelect(page,'.thread select[aria-label="쓰기 권한"]','write');
  await write(page,'쓰기로 보낼 글');await enabled(page,send);
  await page.evaluate(()=>{const real=window.fetch;window.fetch=(url,init)=>{
    if(String(url).endsWith('/messages')&&!window.changed){window.changed=1;const body=JSON.parse(init.body);body.write_epoch++;return real(url,{...init,body:JSON.stringify(body)});}
    return real(url,init);};});
  const before=turns(d).length;
  await page.click(send);
  await shows(page,'.thread .shared-reply','쓰기 권한이 바뀌었습니다');
  await shot(page,'reply-refused');
  await new Promise(resolve=>setTimeout(resolve,1500));
  assert.equal(turns(d).length,before);
  assert.equal(await page.$eval(box,e=>e.value),'쓰기로 보낼 글');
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
  await chooseSelect(page,'.thread select[aria-label="쓰기 권한"]','write');
  await page.setRequestInterception(true);
  let lose=2;
  page.on('request',r=>{
    if(!lose||r.method()!=='POST'||!r.url().endsWith('/messages'))return void r.continue();
    lose--;
    void d.http(new URL(r.url()).pathname,{method:'POST',headers:{'x-desk-operation-id':r.headers()['x-desk-operation-id']},body:JSON.parse(r.postData())}).then(()=>r.abort());
  });
  await write(page,'기다리는 쓰기');await enabled(page,send);
  await page.click(send);
  await shows(page,'.thread .shared-reply','한 번만 실행합니다');
  assert.equal(turns(d).at(-1).state,'queued');
  role(d,'Viewer');
  await until(()=>turns(d).at(-1).state==='cancelled');
  await writes(page,false);
  d.s.change(other,d.project,d.me.id,'민지','Editor');
  await page.waitForFunction(()=>!document.querySelector('.thread select[aria-label="쓰기 권한"] option[value=write]')?.disabled,{polling:100});
  await chooseSelect(page,'.thread select[aria-label="쓰기 권한"]','write');
  await writes(page,true);await enabled(page,send);
  const before=turns(d).length;
  await page.click(send);
  await shows(page,'.thread .shared-reply','취소됐습니다');
  await shot(page,'reply-cancelled');
  assert.equal(await page.$eval(box,e=>e.value),'기다리는 쓰기');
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
  await shows(page,'.thread .shared-reply','이미 접수됐을 수 있습니다');
  await shot(page,'reply-unsure');
  assert.equal(mine(),1);
  for(const count of [3,4]){
    await enabled(page,send);await page.click(send);
    await until(()=>sent.length===count);
    await shows(page,'.thread .shared-reply','이미 접수됐을 수 있습니다');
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

test('새 스레드의 첫 글이 거절된 뒤 권한을 바꿔 보내도 스레드는 하나만 생긴다',{timeout:90_000},async t=>{
  engine(t,`answer('새 답변');`);
  const d=await desk(t,f=>f.run(f.me,'질문','기존 답변'));
  hello(d);
  d.s.change(d.me,d.project,other.id,'준호','Owner');
  const page=await d.open(column(d)),sent=requests(page),input='.compose textarea',post='.compose .cmp-actions .btn.primary';
  await d.text(page,'기존 답변');
  await page.keyboard.press('i');
  await page.waitForSelector(input,{visible:true});
  await write(page,'@공유 새로 고쳐 주세요',input);
  await shows(page,'.compose','새 공유 스레드');
  await chooseSelect(page,'.compose select[aria-label="쓰기 권한"]','write');
  await shows(page,'.compose .shared-right','쓰기');await enabled(page,post);
  await page.setRequestInterception(true);
  let once=true;
  page.on('request',r=>{
    // The right ends and comes back on the server just before the hub asks it.
    if(once&&r.method()==='POST'&&r.url().endsWith('/tasks')){once=false;d.s.change(other,d.project,d.me.id,'민지','Viewer');d.s.change(other,d.project,d.me.id,'민지','Editor');}
    void r.continue();
  });
  const threads=()=>d.farDb.prepare('SELECT count(*) AS n FROM threads').get().n,before=threads();
  await page.click(post);
  await shows(page,'.compose','쓰기 권한이 바뀌었습니다');
  await shows(page,'.compose .shared-right','읽기 전용');
  assert.equal(threads(),before+1,'서버가 거절하기 전에 스레드는 만들어졌다');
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

test('새 작업 창은 이름이 분명할 때만 공유 프로젝트로 보내고, 고른 권한은 새 스레드에 남는다',{timeout:120_000},async t=>{
  engine(t,`answer('새 스레드의 답변');`);
  const d=await desk(t,f=>f.run(f.me,'질문','기존 답변'));
  hello(d);
  const page=await d.open(column(d)),sent=requests(page),input='.compose textarea',post='.compose .cmp-actions .btn.primary';
  await d.text(page,'기존 답변');
  await page.keyboard.press('i');
  await page.waitForSelector(input,{visible:true});
  await write(page,'@공유 새로 정리해 주세요',input);
  await shows(page,'.compose','새 공유 스레드');await enabled(page,post);
  await shows(page,'.compose .shared-right','읽기 전용');
  await shows(page,'.compose','프로젝트 전체');
  await shot(page,'new-work');
  await chooseSelect(page,'.compose select[aria-label="공개 범위"]','selected');
  await shows(page,'.compose','볼 멤버를 고르세요');
  await page.click('.compose .shared-members input');
  await chooseSelect(page,'.compose select[aria-label="쓰기 권한"]','write');
  await shows(page,'.compose .shared-right','쓰기');await enabled(page,post);
  await shot(page,'new-work-write');
  await page.click(post);
  await page.waitForFunction(()=>document.querySelector('.thread')?.innerText.includes('새로 정리해 주세요'),{polling:100});
  assert.equal(sent.length,1);
  assert.deepEqual([sent[0].path,sent[0].body.visibility,sent[0].body.users,sent[0].body.write,sent[0].body.shown_write,sent[0].body.text.trim()],
    ['/tasks','selected',[other.id],true,true,'새로 정리해 주세요']);
  await d.text(page,'새 스레드의 답변');
  await writes(page,true);
  // The next one starts read-only again. A numbered thread keeps what was chosen in it.
  await page.evaluate(()=>document.activeElement?.blur());
  await page.keyboard.press('i');
  await page.waitForSelector(input,{visible:true});
  await write(page,'@공유#1 이어서 봐 주세요',input);
  await shows(page,'.compose','이어가기');
  await shows(page,'.compose .shared-right','읽기 전용');
  await chooseSelect(page,'.compose select[aria-label="쓰기 권한"]','write');
  await enabled(page,post);await page.click(post);
  await until(()=>sent.length===2);
  assert.match(sent[1].path,/\/tasks\/.+\/messages$/);assert.equal(sent[1].body.write,true);
  await page.waitForFunction(()=>document.querySelector('.thread')?.innerText.includes('이어서 봐 주세요'),{polling:100});
  await writes(page,false);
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
  await page.evaluate(()=>{document.activeElement?.blur();[...document.querySelectorAll('section[data-col="all"] article')].find(e=>e.innerText.includes('둘째 변경')).click();});
  await page.keyboard.press('y');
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
