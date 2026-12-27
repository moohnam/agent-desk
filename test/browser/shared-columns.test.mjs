import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {join} from 'node:path';
import puppeteer from 'puppeteer-core';
import {fixture,other,until} from '../hub/collaboration-fixture.ts';

// Shared threads in the desk's own columns, with a real hub and a disposable shared server.
const shots=process.env.SHARED_SHOTS;
async function freePort(){
  const server=createServer().listen(0,'127.0.0.1');
  await once(server,'listening');
  const {port}=server.address();
  await new Promise(resolve=>server.close(resolve));
  return port;
}
async function desk(t,seed){
  const f=await fixture(t,{port:await freePort()});
  const local=f.hub.createProject('로컬',join(f.dir,'local')),task=f.hub.createTask(local.id,'로컬 작업','로컬 질문','default','claude');
  await seed?.(f);
  const browser=await puppeteer.launch({headless:true,pipe:true,executablePath:process.env.CHROME_BIN??
    (process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome')});
  t.after(()=>browser.close());
  const id=x=>`w:${f.id}:${x}`,errors=[];
  const open=async(storage={})=>{
    const page=await browser.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror',error=>errors.push(error.message));
    await page.setViewport({width:1400,height:900});
    await page.evaluateOnNewDocument(storage=>{
      if(sessionStorage.seeded)return;
      sessionStorage.seeded='1';
      for(const [key,value] of Object.entries(storage))localStorage.setItem(key,JSON.stringify(value));
    },storage);
    await page.goto('http://127.0.0.1:'+f.port,{waitUntil:'domcontentloaded'});
    return page;
  };
  const text=(page,wanted,shown=true)=>page.waitForFunction((wanted,shown)=>document.body.innerText.includes(wanted)===shown,{polling:100},wanted,shown);
  return {...f,task,id,open,text,errors};
}
const columns=list=>({'agent-desk.columns.v2':list});
const all={id:'all',title:'전체',filter:{}};
const feed=(page,col='all')=>page.$$eval(`section[data-col="${col}"] article[data-post]`,list=>list.map(e=>e.innerText));
const total=(page,wanted,col='all')=>page.waitForFunction((col,wanted)=>{
  const found=/전체 (\d+)/.exec(document.querySelector(`section[data-col="${col}"] .count`)?.title??'')?.[1];
  window.lastCount=found;return Number(found)===wanted;
},{polling:100},col,wanted).catch(async()=>assert.fail(`${col} 개수 ${await page.evaluate(()=>window.lastCount)}, 기대 ${wanted}`));
const shot=async(page,name)=>{
  if(!shots)return;
  mkdirSync(shots,{recursive:true});
  for(const theme of ['light','dark']){
    await page.emulateMediaFeatures([{name:'prefers-color-scheme',value:theme}]);
    await page.screenshot({path:join(shots,`${name}-${theme}.png`)});
  }
  await page.emulateMediaFeatures([]);
};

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
  await page.waitForSelector('.thread .shared-note',{visible:true});
  assert.equal(await page.$('.inline-reply textarea'),null);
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
  await second.waitForSelector('.thread .shared-note');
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
  const bin=realpathSync(mkdtempSync('/tmp/desk-gw-bin-')),{PATH}=process.env;
  writeFileSync(join(bin,'claude'),`#!${process.execPath}
    const fs=require('node:fs'),input=fs.readFileSync(0,'utf8'),at=${JSON.stringify(join(bin,'step'))};
    const step=fs.existsSync(at)?Number(fs.readFileSync(at,'utf8')):0;fs.writeFileSync(at,String(step+1));
    const revision=/"revision":"([a-f0-9]{64})"/.exec(input)?.[1];
    const result=[{action:'edit',path:'빈 파일.txt',revision:'new',text:''},{action:'source',path:'메모.txt'},
      {action:'edit',path:'메모.txt',revision,text:'첫 줄\\r\\n관리자\\u202E\\u200B 확인\\n'}][step];
    console.log(JSON.stringify({session_id:'demo',result:result?JSON.stringify(result):'모두 끝났습니다'}));
  `,{mode:0o755});
  process.env.PATH=bin+':/usr/bin:/bin';
  t.after(()=>{process.env.PATH=PATH;rmSync(bin,{recursive:true,force:true});});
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
  await thread.waitForSelector('.thread .shared-note',{visible:true});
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
