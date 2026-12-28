import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {other,until} from '../hub/collaboration-fixture.ts';
import {all,columns,desk,engine,feed,shot,total} from './shared-desk.mjs';

test('공유 글이 기존 컬럼과 스레드에 로컬 글과 함께 보인다',{timeout:90_000},async t=>{
  let extra;
  const d=await desk(t,f=>{
    f.run(other,'배포 전에 확인할 목록을 정리해 주세요','확인할 목록입니다.\n\n- 테스트 결과\n- [설정 파일](/etc/hosts)');
    f.run(f.me,'테스트 결과도 넣어 주세요','넣었습니다.');
    extra=f.s.fork(other,f.project,'지정 멤버에게 보이는 작업',undefined,'selected',[f.me.id]);
    f.run(other,'로그 분석을 부탁해요','원인을 찾았습니다.',extra);
  });
  const page=await d.open(columns([all,{id:'shared',title:'',filter:{projectIds:[d.id(d.project)]}}]));
  await d.text(page,'원인을 찾았습니다');
  const posts=await feed(page);
  assert.ok(posts.some(x=>x.includes('로컬 질문'))&&posts.some(x=>x.includes('확인할 목록입니다')));
  assert.ok(posts.some(x=>x.startsWith('준')||x.includes('준호')),'요청한 사람의 이름이 보인다');
  assert.ok(posts.some(x=>/Claude · 나/.test(x))&&posts.some(x=>/Claude · 준호/.test(x)));
  assert.ok(!(await feed(page,'shared')).some(x=>x.includes('로컬 질문')));
  await total(page,6,'shared');
  assert.equal(await page.$$eval('section[data-col="all"] a[href*="hosts"]',list=>list.length),0,'서버의 파일은 이 컴퓨터의 링크가 아니다');
  assert.ok(await page.$('section[data-col="shared"] .shared-badge'));
  await shot(page,'columns');

  // New work of another member arrives in the open page.
  const sent=Date.now();
  d.run(other,'방금 보낸 요청','방금 끝난 답변');
  await d.text(page,'방금 끝난 답변');
  assert.ok(Date.now()-sent<5000,`${Date.now()-sent}ms`);
  await total(page,8,'shared');

  // Its thread opens as any other, without what does not work there.
  await page.evaluate(()=>[...document.querySelectorAll('section[data-col="shared"] article')].find(e=>e.innerText.includes('방금 끝난 답변')).click());
  await page.keyboard.press('Enter');
  await page.waitForSelector('.thread .shared-reply',{visible:true});
  assert.match(await page.$eval('.thread',e=>e.innerText),/프로젝트 전체/);
  await page.waitForFunction(()=>document.querySelectorAll('.thread article[data-post]').length===6);
  assert.equal(await page.$('.thread [aria-label="코드뷰 열기"]'),null);
  const before=d.farDb.prepare('SELECT count(*) AS n FROM turns').get().n;
  for(const key of ['s','b','r'])await page.keyboard.press(key);
  assert.equal(d.farDb.prepare('SELECT count(*) AS n FROM turns').get().n,before);
  await shot(page,'thread');
  await page.click('.thread-details-toggle');
  await page.waitForFunction(()=>document.querySelector('.thread')?.innerText.includes('공유 서버 shared-host'));
  await shot(page,'thread-details');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // Search asks the shared server's threads with the local ones; from a thread it starts with that one.
  const found=async query=>{
    await page.waitForSelector('[aria-label="검색어"]',{visible:true});
    await page.$eval('[aria-label="검색어"]',e=>{e.focus();e.select();});
    await page.keyboard.type(query);
  };
  await page.keyboard.press('/');
  await found('원인을 찾았습니다');
  await page.waitForFunction(()=>[...document.querySelectorAll('section[data-col="search"] article')].some(e=>e.innerText.includes('원인을 찾았습니다')));
  await shot(page,'search');
  await found('로컬 질문');
  await page.waitForFunction(()=>[...document.querySelectorAll('section[data-col="search"] article')].some(e=>e.innerText.includes('로컬 질문')));
  assert.deepEqual(d.errors,[]);
});

test('옛 공유 글이 로컬 글과 섞여도 끝까지 이어서 불러오고 개수가 맞다',{timeout:90_000},async t=>{
  const d=await desk(t,f=>{
    f.farDb.exec('BEGIN');
    for(let i=0;i<500;i++)f.run(i%2?other:f.me,`옛 요청 ${i}`,`옛 답변 ${i}`);
    f.farDb.exec('COMMIT');
    // Half were written before the server kept times.
    f.farDb.exec('UPDATE timeline SET at=NULL WHERE seq<=250');
  });
  // The page opens before the server is ready: older posts still load once it is.
  d.slow(1500);
  const page=await d.open(columns([all]));
  await d.text(page,'로컬 질문');
  assert.equal((await feed(page)).length,1);
  d.slow(0);
  await d.text(page,'옛 답변 499');
  await total(page,1001);
  const seen=new Set();
  for(let i=0;i<400&&seen.size<1001;i++){
    for(const id of await page.$$eval('section[data-col="all"] article[data-post]',list=>list.map(e=>e.dataset.post)))seen.add(id);
    await page.$eval('section[data-col="all"] .feed',e=>{e.scrollTop=e.scrollHeight;});
    await new Promise(resolve=>setTimeout(resolve,40));
  }
  assert.equal(seen.size,1001);
  await d.text(page,'시각 모름');
  await shot(page,'old-posts');
  assert.deepEqual(d.errors,[]);
});

test('회수된 스레드는 모든 창에서 바로 사라지고 다시 허용하면 돌아온다',{timeout:90_000},async t=>{
  let secret;
  const d=await desk(t,f=>{
    f.run(f.me,'남는 글','남는 답변');
    secret=f.s.fork(other,f.project,'회수할 작업');
    f.run(other,'회수할 질문','회수할 답변',secret);
  });
  const access=(visibility,version)=>d.s.setAccess(other,d.project,secret,visibility,[],version);
  const page=await d.open(columns([all])),second=await d.open();
  for(const p of [page,second]){await d.text(p,'회수할 답변');await total(p,5);}
  await second.evaluate(()=>[...document.querySelectorAll('article')].find(e=>e.innerText.includes('회수할 답변')).click());
  await second.keyboard.press('Enter');
  await second.waitForSelector('.thread .shared-reply');
  access('private',1);
  for(const p of [page,second])await d.text(p,'회수할',false);
  await shot(second,'revoked');
  await total(page,3);
  access('project',2);
  await d.text(page,'회수할 답변');await total(page,5);

  // Taken away while the page was not connected: gone when it is again, with its count.
  d.offline(true);
  await page.waitForFunction(async()=>{const [s]=await (await fetch('/api/workspaces?shared=1')).json();return !s.shared.connected;},{polling:200});
  await d.text(page,'회수할 답변');
  access('private',3);
  d.offline(false);
  await d.text(page,'회수할',false);await total(page,3);
  await d.text(page,'남는 답변');
  access('project',4);
  await d.text(page,'회수할 답변');await total(page,5);
  assert.deepEqual(d.errors,[]);
});

test('처음에 받지 못한 공유 글은 서버가 돌아오면 저절로 나온다',{timeout:60_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'늦게 오는 질문','늦게 오는 답변'));
  d.offline(true);
  const page=await d.open(columns([all]));
  await d.text(page,'로컬 질문');
  await page.click('[aria-label="실행 위치 필터"]');
  await page.waitForSelector('[role="dialog"] [aria-label="실행 위치 필터"]',{visible:true});
  await page.click('[role="dialog"] [aria-label="실행 위치 필터"]');
  await d.text(page,'공유 서버 연결을 기다리고 있습니다');
  await shot(page,'server-waiting');
  await page.keyboard.press('Escape');await page.keyboard.press('Escape');
  await d.text(page,'늦게 오는',false);
  d.offline(false);
  await d.text(page,'늦게 오는 답변');await total(page,3);
  assert.deepEqual(d.errors,[]);
});

test('공유 스레드의 초안은 허브 재시작과 연결 끊김에는 남고, 접근이 끝나면 지워진다',{timeout:90_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'질문','공유 답변')),key='reply:'+d.id(d.thread);
  const page=await d.open({...columns([all]),'agent-desk.drafts.v1':{[key]:{taskId:d.id(d.thread),value:{text:'아직 보내지 않은 글'},at:Date.now()},drawer:{value:'새 작업 초안',at:Date.now()}}});
  const drafts=()=>page.evaluate(()=>Object.keys(JSON.parse(localStorage.getItem('agent-desk.drafts.v1')??'{}')).toSorted());
  await d.text(page,'공유 답변');
  const pause=()=>new Promise(resolve=>setTimeout(resolve,1500));
  await pause();assert.deepEqual(await drafts(),['drawer',key]);
  d.offline(true);
  await d.restart();
  await page.reload({waitUntil:'domcontentloaded'});
  await d.text(page,'로컬 질문');await pause();
  assert.deepEqual(await drafts(),['drawer',key],'서버가 준비되기 전');
  d.offline(false);
  await d.text(page,'공유 답변');await pause();
  assert.deepEqual(await drafts(),['drawer',key]);
  // Signing in again is not the end of access.
  d.farDb.exec('DELETE FROM ssh_session');
  await pause();await pause();
  assert.deepEqual(await drafts(),['drawer',key]);
  d.farDb.exec('UPDATE workspace_peer SET revoked=1;DELETE FROM ssh_session');
  await d.text(page,'공유 답변',false);
  await page.waitForFunction(()=>!localStorage.getItem('agent-desk.drafts.v1')?.includes('reply:'),{polling:100});
  assert.deepEqual(await drafts(),['drawer']);
  assert.deepEqual(d.errors,[]);
});

test('내 요청의 변경은 보이지 않는 문자까지 보고 허용한다',{timeout:90_000},async t=>{
  // An engine of this computer that edits two files in turn, without a model.
  engine(t,`const at=dir+'/step',step=fs.existsSync(at)?Number(fs.readFileSync(at,'utf8')):0;fs.writeFileSync(at,String(step+1));
    const revision=/"revision":"([a-f0-9]{64})"/.exec(input)?.[1];
    answer([{action:'edit',path:'빈 파일.txt',revision:'new',text:''},{action:'source',path:'메모.txt'},
      {action:'edit',path:'메모.txt',revision,text:'첫 줄\\r\\n관리자\\u202E\\u200B 확인\\n'}][step]??'모두 끝났습니다');`);
  const d=await desk(t,f=>writeFileSync(join(f.far,'project','메모.txt'),'첫 줄\n관리자 확인\n'));
  const page=await d.open(columns([all]));
  await page.waitForFunction(async id=>(await fetch(`/api/workspaces/${id}/state`)).ok,{polling:200},d.id('').split(':')[1]);
  const sent=await d.http(`${d.base}/tasks/${d.thread}/messages`,{method:'POST',headers:{'x-desk-operation-id':randomUUID()},
    body:{text:'파일을 고쳐 주세요',engine:'claude',write:true,write_epoch:(await d.http(d.base+'/state')).json.projects[0].shared.write_epoch,shown_write:true}});
  assert.equal(sent.status,200,sent.text);
  const card=()=>page.$eval('.shared-change',e=>e.innerText);
  const allow=()=>page.click('.queue-row.detail .yes');
  await d.text(page,'새 빈 파일이 생깁니다');
  assert.match(await card(),/빈 파일\.txt/);
  await shot(page,'approval-new-file');
  await allow();
  await d.text(page,'U+202E');
  assert.match(await card(),/첫 줄\\r/);assert.match(await card(),/관리자U\+202EU\+200B 확인/);
  assert.ok(existsSync(join(d.far,'project','빈 파일.txt')));
  assert.equal(readFileSync(join(d.far,'project','메모.txt'),'utf8'),'첫 줄\n관리자 확인\n','허용하기 전');
  await shot(page,'approval-edit');
  await page.click('.queue-row.detail .no');
  await page.waitForFunction(()=>!document.querySelector('.shared-change'),{polling:100});
  assert.equal(readFileSync(join(d.far,'project','메모.txt'),'utf8'),'첫 줄\n관리자 확인\n');
  assert.deepEqual(d.errors,[]);
});

test('늦게 온 스레드의 글은 이미 열린 컬럼과 스레드 화면에 저절로 채워진다',{timeout:60_000},async t=>{
  let slow;const arrived=Promise.withResolvers();
  const d=await desk(t,f=>{
    f.run(f.me,'먼저 온 질문','먼저 온 답변');
    slow=f.s.fork(other,f.project,'느린 작업');
    f.run(other,'느린 질문','느린 답변',slow);
    const read=f.s.thread.bind(f.s);
    f.s.thread=(actor,project,thread,after)=>thread===slow?arrived.promise.then(()=>read(actor,project,thread,after)):read(actor,project,thread,after);
  });
  const only={id:'slow',title:'느린 작업',filter:{taskIds:[d.id(slow)]}};
  const page=await d.open(columns([all,only])),thread=await d.open();
  for(const p of [page,thread]){await d.text(p,'먼저 온 답변');await total(p,3);await total(p,0,'slow');}
  await thread.bringToFront();
  await thread.click('section[data-col="slow"] .task-key');
  await thread.waitForSelector('.thread .shared-reply',{visible:true});
  await d.text(thread,'글을 불러오지 못했습니다');
  assert.equal((await thread.$$('.thread article[data-post]')).length,0);
  await shot(thread,'thread-waiting');
  arrived.resolve();
  await thread.waitForFunction(()=>document.querySelectorAll('.thread article[data-post]').length===2,{polling:100});
  await d.text(thread,'글을 불러오지 못했습니다',false);
  await total(page,5);await total(page,2,'slow');
  assert.ok((await feed(page)).some(x=>x.includes('느린 답변'))&&(await feed(page,'slow')).some(x=>x.includes('느린 답변')));
  assert.deepEqual(d.errors,[]);
});

/** Neither the page nor what it saved shows anything of the shared server. */
const nothingLeft=async(page,secrets)=>{
  await page.waitForFunction(secrets=>secrets.every(x=>!document.body.innerText.includes(x)&&!document.body.innerHTML.includes(x)),{polling:100},secrets)
    .catch(async()=>assert.fail(await page.evaluate(secrets=>secrets.filter(x=>document.body.innerHTML.includes(x)).join()+document.body.innerText,secrets)));
  await page.waitForFunction(secrets=>secrets.every(x=>!JSON.stringify(localStorage).includes(x)),{polling:100},secrets)
    .catch(async()=>assert.fail(await page.evaluate(()=>JSON.stringify(localStorage))));
};
test('서버 연결을 해제하면 모든 창의 컬럼, 열린 스레드, 고정한 제목에서 공유 글이 사라진다',{timeout:90_000},async t=>{
  let own;
  const d=await desk(t,f=>{own=f.s.fork(f.me,f.project,'비밀 제목');f.run(f.me,'비밀 질문','비밀 답변',own);});
  const pinned={id:'pin',title:'비밀 제목',filter:{taskIds:[d.id(own)]}};
  const page=await d.open({...columns([all,pinned]),'agent-desk.drafts.v1':{['reply:'+d.id(own)]:{taskId:d.id(own),value:{text:'비밀 초안'},at:Date.now()},drawer:{value:'로컬 초안',at:Date.now()}}});
  const second=await d.open();
  for(const p of [page,second])await d.text(p,'비밀 답변');
  await second.bringToFront();
  await second.click('section[data-col="pin"] .task-key');
  await second.waitForFunction(()=>document.querySelector('.thread')?.innerText.includes('비밀 답변'),{polling:100});
  const ended=await d.http('/api/collaboration/'+d.id('').split(':')[1],{method:'POST',body:{action:'disconnect'}});
  assert.equal(ended.status,200,ended.text);
  for(const p of [page,second]){
    await nothingLeft(p,['비밀']);
    await d.text(p,'로컬 질문');await total(p,1);await total(p,0,'pin');
    assert.match(await p.$eval('section[data-col="pin"] h2',e=>e.title),/^볼 수 없는 공유 스레드/);
    assert.equal(await p.$('.thread'),null);
  }
  assert.ok(await page.evaluate(()=>localStorage.getItem('agent-desk.drafts.v1').includes('로컬 초안')));
  await shot(page,'disconnected');
  assert.deepEqual(d.errors,[]);
});

test('접근이 거절된 순간 상태 조회가 실패해도 공유 글이 바로 사라진다',{timeout:90_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'비밀 질문','비밀 답변')),page=await d.open(columns([all]));
  await d.text(page,'비밀 답변');
  await page.evaluate(()=>{const real=window.fetch;window.fetch=(url,init)=>/\/api\/workspaces\/[^/]+\/state/.test(String(url))?Promise.reject(new TypeError('끊김')):real(url,init);});
  d.farDb.exec('UPDATE workspace_peer SET revoked=1;DELETE FROM ssh_session');
  await nothingLeft(page,['비밀']);
  await total(page,1);
  await new Promise(resolve=>setTimeout(resolve,3000));
  await nothingLeft(page,['비밀']);
  assert.deepEqual(d.errors,[]);
});

test('접근이 거절됐다가 돌아오면 열려 있던 컬럼과 스레드에 새로고침 없이 다시 보인다',{timeout:90_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'비밀 질문','비밀 답변')),page=await d.open(columns([all])),thread=await d.open(columns([all]));
  for(const p of [page,thread])await d.text(p,'비밀 답변');
  await thread.evaluate(()=>[...document.querySelectorAll('section[data-col="all"] article')].find(e=>e.innerText.includes('비밀 답변')).click());
  await thread.keyboard.press('Enter');
  await thread.waitForSelector('.thread .shared-reply',{visible:true});
  // Twice: what the first return left behind must not hide the second.
  for(let i=0;i<2;i++){
    d.farDb.exec('UPDATE workspace_peer SET revoked=1;DELETE FROM ssh_session');
    for(const p of [page,thread])await nothingLeft(p,['비밀']);
    await total(page,1);
    d.farDb.exec('UPDATE workspace_peer SET revoked=0');
    for(const p of [page,thread])await d.text(p,'비밀 답변');
    await total(page,3);
  }
  assert.deepEqual(d.errors,[]);
});
test('컬럼 대화상자에서 비운 이름은 공유 이름을 저장하지 않는다',{timeout:90_000},async t=>{
  let own;
  const d=await desk(t,f=>{own=f.s.fork(f.me,f.project,'비밀 제목');f.run(f.me,'비밀 질문','비밀 답변',own);});
  const page=await d.open(columns([all,{id:'project',title:'임시',filter:{projectIds:[d.id(d.project)]}},{id:'pin',title:'임시',filter:{taskIds:[d.id(own)]}}]));
  const saved=()=>page.evaluate(()=>JSON.parse(localStorage.getItem('agent-desk.columns.v2')).map(c=>c.title));
  const head=col=>page.$eval(`section[data-col="${col}"] h2`,e=>e.title.replace(/ \(더블클릭.*/,''));
  const save=async col=>{
    await page.click(`section[data-col="${col}"] [aria-label="컬럼 메뉴"]`);
    await page.waitForFunction(()=>[...document.querySelectorAll('button.item')].some(e=>e.innerText.includes('작업·필터 편집')),{polling:100});
    await page.evaluate(()=>[...document.querySelectorAll('button.item')].find(e=>e.innerText.includes('작업·필터 편집')).click());
    await page.waitForSelector('[role=dialog] form');
    await page.$eval('[role=dialog] input[placeholder^="비우면"]',e=>e.select());await page.keyboard.press('Backspace');
    await page.evaluate(()=>[...document.querySelectorAll('[role=dialog] button')].find(e=>e.innerText==='저장').click());
    await page.waitForFunction(()=>!document.querySelector('[role=dialog]'),{polling:100});
  };
  await d.text(page,'비밀 답변');
  await save('project');await save('pin');
  await page.waitForFunction(()=>!localStorage.getItem('agent-desk.columns.v2').includes('임시'),{polling:100});
  assert.deepEqual(await saved(),['전체','','']);
  assert.deepEqual([await head('project'),await head('pin')],['공유','비밀 제목']);
  d.farDb.exec('UPDATE workspace_peer SET revoked=1;DELETE FROM ssh_session');
  await nothingLeft(page,['비밀']);
  assert.deepEqual([await head('project'),await head('pin')],['볼 수 없는 공유 프로젝트','볼 수 없는 공유 스레드']);
  // Saved as it is while it cannot be seen, it gets no other name.
  await save('project');await save('pin');
  assert.deepEqual(await saved(),['전체','','']);
  d.farDb.exec('UPDATE workspace_peer SET revoked=0');
  await d.text(page,'비밀 답변');
  assert.deepEqual([await head('project'),await head('pin')],['공유','비밀 제목']);
  assert.deepEqual(d.errors,[]);
});
test('회수된 스레드의 제목은 고정한 컬럼에도 남지 않고, 복구되면 다시 보인다',{timeout:60_000},async t=>{
  let thread;
  const d=await desk(t,f=>{thread=f.s.fork(other,f.project,'비밀 제목');f.run(other,'비밀 질문','비밀 답변',thread);});
  const page=await d.open(columns([all,{id:'pin',title:'비밀 제목',filter:{taskIds:[d.id(thread)]}},{id:'mine',title:'내가 붙인 이름',filter:{taskIds:[d.id(thread)]}}]));
  const head=(col='pin')=>page.$eval(`section[data-col="${col}"] h2`,e=>e.title.replace(/ \(더블클릭.*/,''));
  await d.text(page,'비밀 답변');
  assert.equal(await head(),'비밀 제목');
  await page.waitForFunction(()=>!localStorage.getItem('agent-desk.columns.v2').includes('비밀'),{polling:100});
  d.s.setAccess(other,d.project,thread,'private',[],1);
  await nothingLeft(page,['비밀']);
  assert.equal(await head(),'볼 수 없는 공유 스레드');
  await d.text(page,'삭제된 작업',false);
  assert.equal(await head('mine'),'내가 붙인 이름');
  await shot(page,'pinned-revoked');
  d.s.setAccess(other,d.project,thread,'project',[],2);
  await d.text(page,'비밀 답변');
  assert.equal(await head(),'비밀 제목');
  assert.deepEqual(d.errors,[]);
});

test('이전 글을 불러오는 중에 늦은 스레드가 와도 공유 글과 로컬 글이 빠지거나 겹치지 않는다',{timeout:120_000},async t=>{
  let slow;const arrived=Promise.withResolvers();
  const d=await desk(t,f=>{
    slow=f.s.fork(other,f.project,'느린 작업');
    f.farDb.exec('BEGIN');for(let i=0;i<200;i++)f.run(other,`느린 질문 ${i}`,`느린 답변 ${i}`,slow);f.farDb.exec('COMMIT');
    f.farDb.exec("UPDATE timeline SET at="+Date.parse('2026-01-01T00:00:00Z'));
    const read=f.s.thread.bind(f.s);
    f.s.thread=(actor,project,thread,after)=>thread===slow?arrived.promise.then(()=>read(actor,project,thread,after)):read(actor,project,thread,after);
    const add=f.store.database.prepare("INSERT INTO event(session_id,task_id,ts,kind,payload_json) SELECT session_id,task_id,?,'user',? FROM event WHERE task_id=? LIMIT 1");
    const [{id}]=f.store.database.prepare('SELECT id FROM task').all();
    for(let i=0;i<300;i++)add.run(new Date(Date.parse('2026-06-01T00:00:00Z')+i*1000).toISOString(),JSON.stringify({text:'로컬 글 '+i}),id);
  });
  const page=await d.open();
  await page.evaluateOnNewDocument(()=>{
    const real=window.fetch;window.held=[];
    window.fetch=async(url,init)=>{
      const r=await real(url,init),q=new URL(String(url),location.href);
      if(q.pathname==='/api/feed'&&!q.searchParams.get('before_ts').startsWith('9999')&&!window.released){window.waiting=true;await new Promise(done=>window.held.push(done));}
      return r;
    };
  });
  await page.evaluate(list=>localStorage.setItem('agent-desk.columns.v2',JSON.stringify(list)),[all]);
  await page.reload({waitUntil:'domcontentloaded'});
  await d.text(page,'로컬 글 299');
  const down=()=>page.$eval('section[data-col="all"] .feed',e=>{e.scrollTop=e.scrollHeight;});
  await until(async()=>{await down();return page.evaluate(()=>window.waiting);});
  arrived.resolve();
  await total(page,701);
  await new Promise(resolve=>setTimeout(resolve,1000));
  await page.evaluate(()=>{window.released=true;for(const done of window.held)done();});
  const seen=new Map();
  for(let i=0;i<500&&seen.size<701;i++){
    for(const [id,text] of await page.$$eval('section[data-col="all"] article[data-post]',list=>list.map(e=>[e.dataset.post,e.innerText])))seen.set(id,text);
    await down();await new Promise(resolve=>setTimeout(resolve,30));
  }
  const count=pattern=>new Set([...seen.values()].map(x=>pattern.exec(x)?.[0]).filter(Boolean)).size;
  assert.deepEqual([count(/느린 (질문|답변) \d+/),count(/로컬 글 \d+/),seen.size],[400,300,701]);
  const twice=await page.$$eval('section[data-col="all"] article[data-post]',list=>list.length-new Set(list.map(e=>e.dataset.post)).size);
  assert.equal(twice,0);
  assert.deepEqual(d.errors,[]);
});

test('좁은 창의 공유 스레드에는 코드뷰로 가는 메뉴가 없다',{timeout:60_000},async t=>{
  const d=await desk(t,f=>f.run(f.me,'질문','공유 답변')),page=await d.open(columns([all]));
  await d.text(page,'공유 답변');
  await page.click('.compose [aria-label="닫기"]');
  const open=async text=>{
    await page.setViewport({width:1400,height:900});
    await page.waitForSelector('section[data-col="all"] article');
    await page.evaluate(text=>[...document.querySelectorAll('section[data-col="all"] article')].find(e=>e.innerText.includes(text)).click(),text);
    await page.keyboard.press('Enter');
    await page.waitForFunction(text=>document.querySelector('.thread')?.innerText.includes(text),{polling:100},text);
    await page.setViewport({width:390,height:800});
    await page.waitForFunction(()=>document.querySelector('.thread .thread-details-toggle')&&!document.querySelector('.thread [aria-label="컬럼 메뉴"]'),{polling:100});
  };
  await open('공유 답변');
  await page.click('.thread [aria-label="스레드 더보기"]');
  await page.waitForFunction(()=>document.querySelector('.mobile-thread-menu')?.innerText.includes('멤버 및 권한'),{polling:100});
  assert.equal(await page.$eval('.mobile-thread-menu',e=>e.innerText.includes('코드뷰')),false);
  await page.keyboard.press('Escape');
  await shot(page,'narrow-thread');
  await open('로컬 질문');
  await page.click('.thread [aria-label="스레드 더보기"]');
  await page.waitForFunction(()=>document.querySelector('.mobile-thread-menu')?.innerText.includes('코드뷰'),{polling:100});
  assert.deepEqual(d.errors,[]);
});
