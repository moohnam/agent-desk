import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {Invitations} from '../../hub/src/collaboration/invitations.ts';
import {requestMembership} from '../../hub/src/collaboration/client.ts';
import {other,until} from '../hub/collaboration-fixture.ts';
import {all,columns,desk,engine,shot} from './shared-desk.mjs';
import {chooseSelect} from './select-control.mjs';

// Every way into shared work ends in the desk's own columns and threads.
const read={checkedAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'};
const hello=d=>d.hello({type:'hello',runnerId:'local',host:'mac',sessions:[],capabilities:{engines:['claude'],close:true,modelCatalogs:{
  claude:{engine:'claude',...read,models:[{id:'claude-opus-9',label:'Opus 9',efforts:['low'],isDefault:true}]}}}});
const dialog='[role=dialog][aria-modal=true]',menu='.menu[role=menu]',input='aside.compose textarea',post='aside.compose .cmp-actions .primary';
const shows=(page,at,wanted,shown=true)=>page.waitForFunction((at,wanted,shown)=>[...document.querySelectorAll(at)].some(e=>e.innerText.replace(/\n(?=#)/g,'').includes(wanted))===shown,{polling:100},at,wanted,shown)
  .catch(async()=>assert.fail(`${at}: ${await page.evaluate(at=>document.querySelector(at)?.innerText,at)}, 기대 ${shown?'':'없음 '}${wanted}`));
const press=async(page,at,label)=>{
  await page.waitForFunction((at,label)=>[...document.querySelectorAll(at+' button')].some(b=>(b.innerText.trim()||b.ariaLabel)===label&&!b.disabled),{polling:100},at,label)
    .catch(async()=>assert.fail(`${label} 버튼 없음: ${await page.evaluate(at=>document.querySelector(at)?.innerText,at)}`));
  await page.evaluate((at,label)=>[...document.querySelectorAll(at+' button')].find(b=>(b.innerText.trim()||b.ariaLabel)===label&&!b.disabled).click(),at,label);
};
const write=async(page,text,at=input)=>{
  await page.waitForSelector(at,{visible:true});await page.focus(at);await page.$eval(at,e=>e.select());await page.keyboard.press('Backspace');
  if(text)await page.keyboard.type(text);
};
const drawer=async page=>{if(!await page.$('aside.compose'))await page.click('button[aria-label="새 작업"]');await page.waitForSelector(input,{visible:true});};
const enabled=(page,at)=>page.waitForFunction(at=>document.querySelector(at)&&!document.querySelector(at).disabled,{polling:100},at)
  .catch(async()=>assert.fail('보낼 수 없음: '+await page.evaluate(()=>document.querySelector('aside.compose')?.innerText)));
/** The desk is as usual: no page of its own for shared work. */
const usual=async page=>{assert.equal(await page.$('.ws-shell'),null);assert.ok(await page.$('.thread .shared-reply'));};
/** The same screen in a narrow window. */
const phone=async(page,name)=>{await page.setViewport({width:390,height:844});await shot(page,name);await page.setViewport({width:1400,height:900});};
const turns=d=>d.farDb.prepare('SELECT project,thread,state,text,writing FROM turns ORDER BY seq').all();

test('서버 폴더로 시작한 작업은 일반 스레드로 열리고, 응답을 잃거나 그사이 취소돼도 두 번 실행하지 않는다',{timeout:90_000},async t=>{
  engine(t,`answer('폴더를 확인했습니다');`);
  const d=await desk(t,undefined,{admin:true}),page=await d.open(columns([all]));hello(d);
  mkdirSync(join(d.far,'quick'));mkdirSync(join(d.far,'other'));
  await d.text(page,'로컬 질문');
  await drawer(page);
  // Chosen narrower before: not widened without asking, as a folder's project is open to its members.
  await write(page,'@공유 비밀 이야기');await shows(page,'.compose','새 공유 스레드');
  await chooseSelect(page,'.compose select[aria-label="공개 범위"]','private');
  await write(page,'@보고서:shared-host:~/quick **작업 시작**');
  await shows(page,'.compose','공개 범위를 프로젝트 전체로 바꾸세요');assert.equal(await page.$eval(post,e=>e.disabled),true);
  await chooseSelect(page,'.compose select[aria-label="공개 범위"]','project');
  await shows(page,'.compose','이 허브에서만 사용하는 프로젝트 별칭');
  await chooseSelect(page,'.compose select[aria-label="모델"]','claude-opus-9');
  await enabled(page,post);await shot(page,'folder-start');await phone(page,'folder-start-phone');
  await page.click(post);
  await shows(page,'.thread','폴더를 확인했습니다');await usual(page);
  assert.equal(await page.$eval('.thread .post.user .md strong',e=>e.innerText),'작업 시작');
  await shows(page,'.thread','보고서#1');await shot(page,'folder-thread');
  const quick=d.s.projects(d.me).find(p=>p.name==='quick');
  assert.ok(quick,'서버 프로젝트 이름은 폴더 이름이다');
  assert.equal(d.farDb.prepare('SELECT model FROM turns').get().model,'claude-opus-9');
  // The answer is lost: sent again it is the same request.
  await page.setRequestInterception(true);
  let after;
  page.on('request',r=>{
    if(!after||r.method()!=='POST'||!r.url().endsWith('/tasks'))return void r.continue();
    void d.http(new URL(r.url()).pathname,{method:'POST',headers:{'x-desk-operation-id':r.headers()['x-desk-operation-id']},body:JSON.parse(r.postData())}).then(()=>{after?.();return r.abort();});
  });
  after=()=>{};
  await drawer(page);await write(page,'shared-host:~/quick 두 번째 작업');await enabled(page,post);await page.click(post);
  await shows(page,'.compose','한 번만 실행합니다');
  after=undefined;await enabled(page,post);await page.click(post);
  await shows(page,'.thread','두 번째 작업');await usual(page);await shows(page,'.thread','보고서#2');
  assert.equal(turns(d).filter(x=>x.text==='두 번째 작업').length,1);
  // Cancelled before it was sent again: it says so, and nothing opens as if it ran.
  after=()=>{d.farDb.prepare("UPDATE turns SET state='cancelled' WHERE text='취소될 작업'").run();};
  await drawer(page);await write(page,'shared-host:~/other 취소될 작업');await enabled(page,post);await page.click(post);
  await shows(page,'.compose','한 번만 실행합니다');
  after=undefined;await enabled(page,post);await page.click(post);
  await shows(page,'.compose','실행되기 전에 취소됐습니다');
  assert.equal(await page.$eval(input,e=>e.value),'shared-host:~/other 취소될 작업');
  assert.equal(turns(d).filter(x=>x.text==='취소될 작업').length,1);
  // Asked for on purpose, it is a new request.
  await enabled(page,post);await page.click(post);
  await until(()=>turns(d).filter(x=>x.text==='취소될 작업').length===2);
  await shows(page,'.thread','취소될 작업');
  assert.deepEqual(d.errors,[]);
});

test('결과를 모르는 폴더 작업의 글은 서버 연결을 해제하면 지우고, 다른 서버의 기록은 남긴다',{timeout:60_000},async t=>{
  engine(t,`process.exit(1);`); // Only its presence matters here; CI has no engine installed.
  const elsewhere='shared-send:drawer:elsewhere:~/quick',at=Date.now();
  const d=await desk(t,undefined,{admin:true}),page=await d.open({...columns([all]),
    'agent-desk.drafts.v1':{[elsewhere]:{taskId:'w:elsewhere:~/quick',at,value:{text:'다른 서버 글',id:randomUUID(),unsure:true,refused:0}}}});hello(d);
  mkdirSync(join(d.far,'quick'));
  await d.text(page,'로컬 질문');
  await page.setRequestInterception(true);
  page.on('request',r=>void(r.method()==='POST'&&r.url().endsWith('/tasks')?r.abort():r.continue()));
  await drawer(page);await write(page,'shared-host:~/quick 확인하지 못한 글');await enabled(page,post);await page.click(post);
  await shows(page,'.compose','한 번만 실행합니다');
  const kept=()=>page.evaluate(()=>Object.entries(JSON.parse(localStorage.getItem('agent-desk.drafts.v1')??'{}')).filter(([key])=>key.startsWith('shared-send:')).map(([key,d])=>[key,d.value.text]));
  await until(async()=>(await kept()).some(([,text])=>text.includes('확인하지 못한 글')));
  await until(async()=>(await d.http('/api/collaboration/'+d.id('').split(':')[1],{method:'POST',body:{action:'disconnect'}})).status===200);
  await page.waitForFunction(()=>!Object.entries(JSON.parse(localStorage.getItem('agent-desk.drafts.v1')??'{}')).some(([key,d])=>key.startsWith('shared-send:')&&d.value.text.includes('확인하지 못한 글')),{polling:100})
    .catch(async()=>assert.fail('연결을 해제한 서버의 글이 남았습니다: '+JSON.stringify(await kept())));
  assert.deepEqual(await kept(),[[elsewhere,'다른 서버 글']]);
  assert.deepEqual(d.errors,[]);
});

test('초대 링크는 확인하고 동의한 뒤에만 신청하고, 승인되면 일반 컬럼과 스레드로 열린다',{timeout:90_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'질문','공유 답변'),{linked:false}),invites=new Invitations(d.s,d.auth);
  const page=await d.open(columns([all])),posted=[];hello(d);
  page.on('request',r=>{if(r.method()==='POST'&&r.url().includes('/api/collaboration'))posted.push(JSON.parse(r.postData()).action??'connect');});
  await d.text(page,'로컬 질문');
  // The address as it was always sent out.
  const {token}=invites.create(d.project);
  await page.evaluate(hash=>{location.hash=hash;},`#shared/${d.identity.workspace}/${d.project}/4400/${token}`);
  await shows(page,dialog,'초대한 사람에게 주소와 서버 ID를 확인하세요');
  await shows(page,dialog,d.identity.workspace);
  assert.equal(new URL(page.url()).hash,'');assert.deepEqual(posted,[]);
  await page.type(dialog+' input[placeholder]','shared-host');await page.type(dialog+' input:not([placeholder])','서연');
  const guest=await page.$$eval(dialog+' select option',list=>list.find(o=>o.label.startsWith('guest'))?.value);
  await chooseSelect(page,dialog+' select',guest);
  await shot(page,'invitation');await phone(page,'invitation-phone');
  await press(page,dialog,'참여 신청');
  await shows(page,dialog,'소유자가 승인한 뒤');assert.deepEqual(posted,['joinRequest']);
  // Too early.
  await press(page,dialog,'연결하고 프로젝트 열기');
  await page.waitForSelector(dialog+' [role=alert]');assert.equal(await page.$('.thread .shared-reply'),null);
  const [asked]=invites.list(d.project);assert.equal(asked.name,'서연');
  await invites.decide(d.me,d.project,asked.id,'Editor',()=>{});
  await press(page,dialog,'연결하고 프로젝트 열기');
  await page.waitForSelector(dialog,{hidden:true});
  await shows(page,'.thread','공유 답변');await usual(page);
  await page.waitForSelector('section[data-col^="v:p:w:"]');
  await shot(page,'invitation-opened');
  // The same link opened again leads to the same place, from another view too.
  await page.keyboard.press('Escape');await page.keyboard.press('F1');
  await page.waitForSelector('section[data-col="all"]');
  await page.evaluate(hash=>{location.hash=hash;},`#shared/${d.identity.workspace}/${d.project}/4400/${token}`);
  await shows(page,dialog,'프로젝트 공유');
  await press(page,dialog,'연결하고 프로젝트 열기');
  await shows(page,'.thread','공유 답변');await page.waitForSelector('section[data-col^="v:p:w:"]');
  // A broken one says so.
  await page.evaluate(()=>{location.hash='#shared/broken';});
  await shows(page,dialog,'초대 링크를 확인하세요');
  assert.deepEqual(d.errors,[]);
});

test('새 화면에서 참여 요청을 승인하고, 공개키로 초대하고, 소유권을 넘긴다',{timeout:90_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'질문','공유 답변'),{linked:true}),page=await d.open(columns([all])),confirmed=[];hello(d);
  page.on('dialog',x=>{confirmed.push(x.message());void x.accept();});
  const roles=()=>Object.fromEntries(d.s.state(d.me,d.project).members.map(m=>[m.name,m.role]));
  await shows(page,'section[data-col="all"]','공유 답변');
  await page.evaluate(()=>[...document.querySelectorAll('section[data-col="all"] article')].find(e=>e.innerText.includes('공유 답변')).click());
  await page.waitForSelector('.thread .shared-reply');
  await page.click('.thread button[aria-label="컬럼 메뉴"]');await press(page,menu,'멤버 및 권한');
  await press(page,dialog,'초대 링크 만들기');
  await page.waitForSelector('input[aria-label="초대 링크"]');
  const token=(await page.$eval('input[aria-label="초대 링크"]',e=>e.value)).split('/').at(-1);
  // The applicant signs with a key of their own.
  const previous=process.env.SSH_AUTH_SOCK;
  const {execFileSync}=await import('node:child_process');
  execFileSync('/usr/bin/ssh-add',['-q',join(d.dir,'guest')],{stdio:'ignore',env:{...process.env,SSH_AUTH_SOCK:previous}});
  await requestMembership({socketPath:d.socket},d.identity.workspace,d.guest,token,'서연',d.project);
  await shows(page,dialog,'서연');await shot(page,'join-request');
  assert.equal(roles()['서연'],undefined);
  await press(page,dialog,'뷰어로 승인');
  await until(()=>roles()['서연']==='Viewer');
  await page.waitForFunction(at=>[...document.querySelectorAll(at+' .ws-row')].some(e=>e.innerText.includes('서연')&&e.innerText.includes('뷰어')),{polling:100},dialog);
  // By public key, without a link.
  const key=join(d.dir,'invited');
  execFileSync('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-f',key]);
  const {readFileSync}=await import('node:fs');
  const form=await page.$$(dialog+' input.input:not([readonly])');
  await form.at(-1).type('하윤');await page.type(dialog+' textarea',readFileSync(key+'.pub','utf8').trim());
  await press(page,dialog,'초대');
  await until(()=>roles()['하윤']!==undefined);
  await shows(page,dialog,'하윤');await shot(page,'invite-key');
  // Ownership goes to someone else, and with it what only an owner may do.
  await page.evaluate(at=>[...document.querySelectorAll(at+' .ws-row')].find(e=>e.innerText.includes('준호')).setAttribute('data-row',''),dialog);
  await press(page,'[data-row]','소유권 이전');
  await until(()=>roles()['준호']==='Owner'&&roles()['민지']==='Editor');
  assert.match(confirmed.at(-1),/준호 님에게 소유권을 이전할까요/);
  await shows(page,dialog,'초대 링크',false);await shows(page,dialog,'소유권 이전',false);
  await shot(page,'ownership-moved');
  assert.deepEqual(d.errors,[]);
});

test('설정과 프로젝트 목록에서도 일반 컬럼으로 열고, 서버 목록이 비었는지 못 읽었는지 구분한다',{timeout:90_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'질문','공유 답변'),{admin:true}),page=await d.open(columns([all]));hello(d);
  // The settings button is named after a newer version of the installed desk, if the test hub sees one.
  assert.equal((await d.http('/api/updates')).json.configured,false);
  let answer='wait';
  await page.setRequestInterception(true);
  page.on('request',r=>{
    if(answer===true||r.method()!=='GET'||new URL(r.url()).pathname!=='/api/collaboration')return void r.continue();
    if(answer==='fail')void r.respond({status:500,contentType:'application/json',body:'{"error":"목록 오류"}'});
    if(answer==='none')void r.respond({contentType:'application/json',body:'[]'});
  });
  await page.reload({waitUntil:'domcontentloaded'});await d.text(page,'공유 답변');
  const runners=async()=>{
    await page.click('button[aria-label="설정"]');await page.waitForSelector(dialog);
    await press(page,dialog,'러너·세션');
    await page.evaluate(at=>[...document.querySelectorAll(at+' section:not([hidden]) button')].find(b=>b.innerText.includes('러너 연결 관리')).click(),dialog);
  };
  await runners();await shows(page,dialog,'공유 서버 목록을 불러오는 중');
  answer='none';await page.evaluate(()=>window.dispatchEvent(new Event('desk-collaboration-links')));
  await shows(page,dialog,'연결한 워크스페이스 서버가 없습니다');
  answer='fail';await page.evaluate(()=>window.dispatchEvent(new Event('desk-collaboration-links')));
  await shows(page,dialog,'목록을 불러오지 못했습니다');await shows(page,dialog,'서버가 없습니다',false);
  await shot(page,'servers-failed');await phone(page,'servers-failed-phone');
  answer=true;await page.evaluate(()=>window.dispatchEvent(new Event('desk-collaboration-links')));
  await shows(page,dialog,'목록을 불러오지 못했습니다',false);
  await press(page,dialog+' section:not([hidden])','공유');
  await page.waitForSelector(dialog,{hidden:true});
  await shows(page,'.thread','공유 답변');await usual(page);
  await page.waitForSelector(`section[data-col="v:p:${d.id(d.project)}"]`);
  // A folder registered from the new-task box opens the same way.
  mkdirSync(join(d.far,'fresh'));writeFileSync(join(d.far,'fresh/a.txt'),'글');
  await drawer(page);
  await page.evaluate(()=>{[...document.querySelectorAll('aside.compose summary')].find(e=>e.innerText.includes('공유 프로젝트')).parentElement.open=true;});
  await press(page,'aside.compose','＋ 프로젝트 추가');
  await page.waitForSelector('aside.compose form');assert.equal(await page.$(dialog),null);
  await press(page,'aside.compose form','취소');await page.waitForSelector('aside.compose form',{hidden:true});
  await press(page,'aside.compose','＋ 프로젝트 추가');await page.waitForSelector('aside.compose form');
  const fields=await page.$$('aside.compose form input.input');
  await fields[0].type('새 프로젝트');await fields[1].type('~/fresh');
  await press(page,'aside.compose form','프로젝트 등록');
  const fresh=()=>d.s.projects(d.me).find(p=>p.name==='새 프로젝트');
  await until(fresh);
  await page.waitForFunction(col=>document.querySelector(`section[data-col="${col}"]`),{polling:100},`v:p:${d.id(fresh().id)}`);
  await shows(page,'.thread','새 프로젝트#1');await usual(page);
  // The page of the command line says what it is when the desk serves it.
  await page.goto(`http://127.0.0.1:${d.port}/collaboration.html`);
  await d.text(page,'러너가 출력한 주소를 그대로 여세요');
  assert.deepEqual(d.errors,[]);
});

const openShared=(page,server,project)=>page.evaluate(detail=>window.dispatchEvent(new CustomEvent('desk-open-shared',{detail})),{server,project});
const toast=(page,wanted,shown=true)=>shows(page,'.toast',wanted,shown);

test('최근 프로젝트가 많아도 연 공유 프로젝트의 컬럼이 스레드 옆에 나온다',{timeout:60_000},async t=>{
  const d=await desk(t,async f=>{
    f.run(f.me,'질문','공유 답변');
    await new Promise(done=>setTimeout(done,1100));
    for(let i=0;i<14;i++){
      const root=join(f.dir,'local'+i);mkdirSync(root);
      f.hub.createTask(f.hub.createProject('프로젝트'+i,root).id,'작업','질문','default','claude');
    }
  }),page=await d.open(columns([all]));hello(d);
  await d.text(page,'프로젝트13'); // The shared answer is older than what the feed shows first.
  await openShared(page,d.collaboration.list()[0].id,d.project);
  const column=`section[data-col="v:p:${d.id(d.project)}"]`;
  await page.waitForSelector(column);await shows(page,'.thread','공유 답변');
  assert.equal(await page.$eval(column,e=>e.nextElementSibling?.classList.contains('thread')||!!document.querySelector('.thread-split')),true);
  assert.deepEqual(d.errors,[]);
});

test('공유 프로젝트를 열 수 없으면 이유를 말하고, 이동을 취소하면 나중에도 열지 않는다',{timeout:90_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'질문','공유 답변')),page=await d.open(columns([all]));hello(d);
  const server=d.collaboration.list()[0].id;
  await d.text(page,'공유 답변');
  // Changes in the permission panel that are not saved.
  await page.evaluate(taskId=>window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId}})),d.task.id);
  await page.waitForSelector('.permission-panel');
  await press(page,'.permission-panel','규칙 추가');await page.waitForSelector('.permission-editor');
  await openShared(page,server,d.project);
  await shows(page,dialog,'저장하지 않은 변경이 있습니다');
  await press(page,dialog,'계속 편집');await page.waitForSelector(dialog,{hidden:true});
  await press(page,'.permission-panel','Whitelist 닫기');await press(page,dialog,'버리고 이동');
  await page.waitForSelector('.permission-panel',{hidden:true});
  // Going there by hand later does not bring the thread that was called off.
  await page.evaluate(()=>document.activeElement?.blur());await page.keyboard.press('F2');
  await page.waitForSelector('section[data-col^="v:p:w:"]');await new Promise(done=>setTimeout(done,1000));
  assert.equal(await page.$('.thread .shared-reply'),null);
  // Discarded, it opens.
  await page.keyboard.press('F1');await page.waitForSelector('section[data-col="all"]');
  await page.evaluate(taskId=>window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId}})),d.task.id);
  await page.waitForSelector('.permission-panel');
  await press(page,'.permission-panel','규칙 추가');await page.waitForSelector('.permission-editor');
  await openShared(page,server,d.project);await press(page,dialog,'버리고 이동');
  await page.waitForSelector('.thread .shared-reply');await page.waitForSelector('section[data-col^="v:p:w:"]');
  // A server of an earlier version never lists its projects.
  await page.setRequestInterception(true);
  page.on('request',r=>{
    if(new URL(r.url()).pathname!=='/api/workspaces')return void r.continue();
    void d.http('/api/workspaces?shared=1').then(({json})=>r.respond({contentType:'application/json',body:JSON.stringify(json.map(s=>({...s,shared:{...s.shared,state:'outdated',connected:false}})))})).catch(()=>{});
  });
  await openShared(page,server,'11111111-1111-4111-8111-111111111111');
  await toast(page,'공유 서버를 업데이트해야 합니다');
  assert.deepEqual(d.errors,[]);
});

test('분리한 창에서 공유 프로젝트를 누르면 메인 창에서 스레드가 열린다',{timeout:60_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'질문','공유 답변')),page=await d.open();hello(d);
  await page.evaluateOnNewDocument(taskId=>{
    window.opened=[];
    window.__AGENT_DESK_WINDOWS__={detach:async()=>{},openMain:async x=>{window.opened.push(x);},sync:async()=>{},close:async()=>{}};
    window.__AGENT_DESK_DETACHED_TASKS__=[];window.__AGENT_DESK_THREAD_WINDOW__={taskId};
  },d.task.id);
  await page.reload({waitUntil:'domcontentloaded'});await d.text(page,'로컬 질문');
  await openShared(page,d.collaboration.list()[0].id,d.project);
  await page.waitForFunction(()=>window.opened.length,{polling:100});
  assert.deepEqual(await page.evaluate(()=>window.opened),[{taskId:d.id(d.thread)}]);
  assert.equal(await page.$eval('.thread',e=>e.dataset.task),d.task.id);
  assert.deepEqual(d.errors,[]);
});

test('서버 폴더로 시작할 때 좁게 공개하는 방법과, 뷰어라서 쓰지 못한 이유를 알려 준다',{timeout:90_000},async t=>{
  engine(t,`process.exit(1);`); // Only its presence matters here; CI has no engine installed.
  const d=await desk(t,undefined,{admin:true}),page=await d.open(columns([all]));hello(d);
  const root=join(d.far,'theirs');mkdirSync(root);
  const theirs=d.s.create('준호의 것',root,other.id,'준호');d.s.change(other,theirs,d.me.id,'민지','Viewer');
  await d.text(page,'로컬 질문');await drawer(page);
  await write(page,'shared-host:~/theirs #write 고쳐 주세요');await enabled(page,post);await page.click(post);
  await shows(page,'.compose','현재 역할이 뷰어라서');
  assert.equal(await page.$eval(input,e=>e.value),'shared-host:~/theirs #write 고쳐 주세요');assert.deepEqual(turns(d),[]);
  await shot(page,'viewer-write');
  await write(page,'@공유 비밀 이야기');await shows(page,'.compose','새 공유 스레드');
  await chooseSelect(page,'.compose select[aria-label="공개 범위"]','private');
  await write(page,'shared-host:~/fresh 작업');
  await shows(page,'.compose','프로젝트를 추가한 뒤 @프로젝트로 시작하세요');
  assert.equal(await page.$('aside.compose form'),null);await shot(page,'narrower');await phone(page,'narrower-phone');
  await press(page,'.compose .preview','프로젝트 추가');
  await page.waitForSelector('aside.compose form input',{visible:true});
  await shows(page,'aside.compose form','공유 프로젝트 추가');
  assert.equal(await page.evaluate(()=>document.activeElement===document.querySelector('aside.compose form input')),true);
  assert.deepEqual(d.errors,[]);
});

const editRule=async(page,taskId)=>{
  await page.evaluate(taskId=>window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId}})),taskId);
  await press(page,'.permission-panel','규칙 추가');await page.waitForSelector('.permission-editor');
  await page.type('.permission-editor label input','git status');
};
const still=ms=>new Promise(done=>setTimeout(done,ms));

test('저장 중에는 이동을 취소할 수 없고, 편집하던 스레드가 삭제돼도 공유 프로젝트를 열 수 있다',{timeout:90_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'질문','공유 답변')),page=await d.open(columns([all]));hello(d);
  const server=d.collaboration.list()[0].id,edit=async taskId=>{
    await page.evaluate(taskId=>window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId}})),taskId);
    await page.waitForSelector('.permission-panel');await press(page,'.permission-panel','규칙 추가');await page.waitForSelector('.permission-editor');
  };
  await d.text(page,'공유 답변');await edit(d.task.id);
  const saves=[];let answer;
  await page.setRequestInterception(true);
  page.on('request',r=>{
    if(r.method()!=='PUT'||!r.url().includes('permission'))return void r.continue();
    saves.push(r.url());answer=()=>r.respond({status:400,contentType:'application/json',body:'{"error":"저장하지 못했습니다"}'});
  });
  await page.type('.permission-editor label input','git status');
  await openShared(page,server,d.project);await press(page,dialog,'저장하고 이동');
  await until(()=>answer);await page.keyboard.press('Escape');
  await new Promise(done=>setTimeout(done,300));assert.ok(await page.$(dialog),'결과가 올 때까지 남는다');
  await answer();await shows(page,'.permission-panel','저장하지 못했습니다');
  assert.equal(saves.length,1);
  // The thread goes, and its unsaved rules with it.
  d.hub.deleteTask(d.task.id);
  await page.waitForSelector('.permission-panel',{hidden:true});
  await openShared(page,server,d.project);
  await page.waitForSelector('.thread .shared-reply');await page.waitForSelector('section[data-col^="v:p:w:"]');
  assert.deepEqual(d.errors.filter(e=>!/400/.test(e)),[]);
});

test('응답이 없는 저장은 저장 중이라고 알리다가 결과를 확인하게 하고, 늦게 적용된 규칙도 보인다',{timeout:90_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'질문','공유 답변')),page=await d.open(columns([all]));hello(d);
  const server=d.collaboration.list()[0].id;
  await d.text(page,'공유 답변');
  // The save's time limit passes when the test says so.
  await page.evaluate(()=>{const set=window.setTimeout;window.setTimeout=(f,ms,...rest)=>{
    if(ms<30_000||ms>60_000)return set(f,ms,...rest);
    window.limits?.push({ms,f});return 0;
  };});
  const saves=[];
  await page.setRequestInterception(true);
  page.on('request',r=>{
    if(r.method()!=='PUT'||!r.url().includes('permission-rules')||saves.length>1)return void r.continue();
    saves.push({path:new URL(r.url()).pathname,id:r.headers()['x-desk-operation-id'],body:JSON.parse(r.postData())});
  });
  const apply=async({path,id,body})=>assert.equal((await d.http(path,{method:'PUT',headers:{'x-desk-operation-id':id},body})).status,200);
  const save=async()=>{
    const {length}=saves;await page.evaluate(()=>{window.limits=[];});
    await openShared(page,server,d.project);await press(page,dialog,'저장하고 이동');
    await until(()=>saves.length>length);
    // Longer than the hub waits for another hub.
    assert.ok(await page.evaluate(()=>window.limits.some(x=>x.ms>40_000)));
    await shows(page,dialog,'저장 중…');
    await page.keyboard.press('Escape');assert.ok(await page.$(dialog));
    await page.evaluate(()=>window.limits.forEach(x=>x.f()));await press(page,dialog,'계속 편집');
    await shows(page,'.permission-panel','요청이 처리됐을 수 있으니');await shows(page,'.permission-panel','접수 결과 확인');
  };
  await editRule(page,d.task.id);await save();
  // It was saved after all. What is shown then is what the hub has.
  await apply(saves[0]);
  await openShared(page,server,d.project);await press(page,dialog,'버리고 이동');
  await page.waitForSelector('.thread .shared-reply');
  await page.evaluate(taskId=>window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId}})),d.task.id);
  await shows(page,'.permission-panel .permission-list','git status');
  await press(page,'.permission-panel','수정');await page.type('.permission-editor label input',' -s');await save();
  // Applied once the panel is closed: the hub tells of it.
  await press(page,'.permission-panel','Whitelist 닫기');await press(page,dialog,'버리고 이동');await page.waitForSelector('.permission-panel',{hidden:true});
  await page.evaluate(taskId=>window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId}})),d.task.id);
  await shows(page,'.permission-panel .permission-list','git status');
  await apply(saves[1]);await shows(page,'.permission-panel .permission-list','git status -s');
  assert.deepEqual(d.errors,[]);
});

test('응답을 받지 못한 저장의 결과를 확인하면, 저장된 것은 그대로 끝나고 그 뒤에 바뀐 것은 되살리지 않는다',{timeout:90_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'질문','공유 답변')),page=await d.open(columns([all]));hello(d);
  await d.text(page,'공유 답변');
  const rules=async items=>{
    const path=`/api/tasks/${d.task.id}/permission-rules`,now=JSON.parse((await d.http(path)).text);
    if(items)assert.equal((await d.http(path,{method:'PUT',body:{rules:{revision:now.revision,items}}})).status,200);
    return now.items.map(r=>r.target);
  };
  // The first is saved and its answer lost; the desk sends once more by itself.
  let lose=0,saved;
  await page.setRequestInterception(true);
  page.on('request',async r=>{
    if(r.method()!=='PUT'||!r.url().includes('permission-rules')||!lose)return void r.continue();
    lose--;if(!saved){saved=true;assert.equal((await d.http(new URL(r.url()).pathname,{method:'PUT',body:JSON.parse(r.postData())})).status,200);}
    await r.abort();
  });
  const save=async times=>{lose=times;saved=false;await press(page,'.permission-panel','변경 저장');};
  const unanswered=()=>shows(page,'.permission-panel','접수 결과 확인'),done=async list=>{
    await page.waitForSelector('.permission-editor',{hidden:true});assert.equal(await page.$('.permission-conflict, .permission-panel [role="alert"]'),null);
    await shows(page,'.permission-panel .permission-list',list[0]);assert.deepEqual(await rules(),list);
  };
  await editRule(page,d.task.id);await save(2);await unanswered();
  await press(page,'.permission-panel','접수 결과 확인');await done(['git status']);
  await press(page,'.permission-panel','수정');await page.type('.permission-editor label input',' -s');await save(1);await done(['git status -s']);
  // Saved, and then deleted on another screen.
  await press(page,'.permission-panel','수정');await page.type('.permission-editor label input',' -b');await save(2);await unanswered();
  await rules([]);
  await press(page,'.permission-panel','접수 결과 확인');await shows(page,'.permission-panel','앞서 저장한 결과를 확인하지 못했습니다');
  await press(page,'.permission-conflict','최신 목록만 쓰기');await page.waitForSelector('.permission-panel .form-actions .primary:disabled');
  assert.equal(await page.$('.permission-rule'),null);assert.deepEqual(await rules(),[]);
});

test('권한 규칙을 고치던 스레드가 삭제되거나 삭제를 기다리면 화면이 막히지 않고, 묻던 이동은 취소된다',{timeout:90_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'질문','공유 답변')),page=await d.open(columns([all]));hello(d);
  const server=d.collaboration.list()[0].id,project=d.hub.createProject('다른 로컬',d.dir),make=n=>d.hub.createTask(project.id,'작업'+n,'할 일 '+n,'default','claude').id;
  const [asked,waiting,kept]=[make(1),make(2),make(3)];
  let removals=[];
  await page.setRequestInterception(true);
  page.on('request',r=>new URL(r.url()).pathname==='/api/removals'?void r.respond({contentType:'application/json',body:JSON.stringify(removals)}):void r.continue());
  await d.text(page,'공유 답변');await d.text(page,'할 일 3');
  const closed=async()=>{await page.waitForSelector('.permission-panel',{hidden:true});await page.waitForSelector('.thread',{hidden:true});};
  // Asked whether to leave, the thread goes: nothing opens by itself later.
  await editRule(page,asked);await openShared(page,server,d.project);await page.waitForSelector(dialog);
  d.hub.deleteTask(asked);await closed();assert.equal(await page.$(dialog),null);
  await page.keyboard.press('F2');await page.waitForSelector('section[data-col^="v:p:"]');await still(700);
  assert.equal(await page.$('.thread'),null);
  await page.keyboard.press('F1');await page.waitForSelector('section[data-col="all"]');
  // Its runner is away, so the deletion waits.
  await editRule(page,waiting);removals=[{id:'removal-1',status:null,taskId:waiting}];await closed();
  // The panel of another thread opens from its menu.
  await page.evaluate(()=>[...document.querySelectorAll('article[data-post]')].find(e=>e.innerText.includes('할 일 3')).click());
  await page.keyboard.press('Enter');await page.waitForSelector(`.thread[data-task="${kept}"]`);
  await page.click('.thread button[aria-label="컬럼 메뉴"]');await page.waitForSelector(menu);
  await page.click('.menu button[aria-label="Whitelist"]');
  await page.waitForSelector('.permission-panel');
  // The runner refused it: the thread is back and can be worked with.
  removals=[{id:'removal-1',status:409,taskId:waiting,error:'거절'}];await toast(page,'저장하지 않은 권한 규칙은 사라졌습니다');await d.text(page,'할 일 2');
  await editRule(page,waiting);await page.waitForSelector('.permission-editor');
  await openShared(page,server,d.project);await press(page,dialog,'버리고 이동');
  await page.waitForSelector('.thread .shared-reply');await page.waitForSelector('.permission-panel',{hidden:true});
  assert.deepEqual(d.errors,[]);
});

test('연결을 기다리는 프로젝트 추가는 다른 일을 시작하면 나중에 열리지 않는다',{timeout:60_000},async t=>{
  const d=await desk(t,undefined,{admin:true}),page=await d.open(columns([all]));hello(d);
  let connected=false;
  await page.setRequestInterception(true);
  page.on('request',r=>{
    if(new URL(r.url()).pathname!=='/api/collaboration'||r.method()!=='GET')return void r.continue();
    void d.http('/api/collaboration').then(({json})=>r.respond({contentType:'application/json',body:JSON.stringify(json.map(l=>({...l,connected})))})).catch(()=>{});
  });
  const links=()=>page.evaluate(()=>window.dispatchEvent(new Event('desk-collaboration-links'))),form='aside.compose form';
  await d.text(page,'로컬 질문');await links();await drawer(page);
  await write(page,'shared-host:~/fresh 작업');
  await press(page,'.compose .preview','프로젝트 추가');await shows(page,'aside.compose details','연결 대기 중');
  // Waiting, it opens by itself.
  connected=true;await links();await page.waitForSelector(form);await press(page,form,'취소');
  connected=false;await links();await shows(page,'aside.compose details','연결 대기 중');
  const after=async(act,opens)=>{
    connected=false;await links();await shows(page,'aside.compose details','연결 대기 중');
    await press(page,'.compose .preview','프로젝트 추가');await act();
    connected=true;await links();
    if(opens){await page.waitForSelector(form);return press(page,form,'취소');}
    await shows(page,'aside.compose details','＋ 프로젝트 추가');
    assert.equal(await page.$(form),null);
  };
  await after(()=>page.click(input),false);
  await after(async()=>{await page.focus(input);await page.keyboard.press('ArrowLeft');},false);
  // Text can come without a key.
  await after(async()=>{await page.focus(input);await page.keyboard.sendCharacter('더');},false);
  assert.equal(await page.evaluate(at=>document.activeElement===document.querySelector(at),input),true);
  // On the way to another app or field, nothing else was started yet.
  await after(async()=>{await page.focus('aside.compose summary');for(const key of ['Shift','Control','Alt','Meta','Tab'])await page.keyboard.press(key);},true);
  await after(async()=>{await page.focus('aside.compose summary');await page.keyboard.press('Tab');await page.focus(input);await page.keyboard.type('a');},false);
  assert.deepEqual(d.errors,[]);
});
