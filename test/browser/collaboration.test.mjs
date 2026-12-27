import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,realpathSync,rmSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {createServer as http} from 'node:http';
import {interactionData} from '../../perf-bench/interaction-data.mjs';
import {join} from 'node:path';
import puppeteer from 'puppeteer-core';
import {publicKey} from '../../hub/src/ssh-signature.ts';
import {requestMembership} from '../../hub/src/collaboration/client.ts';
import {WorkspaceAuth} from '../../hub/src/collaboration/auth.ts';
import {Collaboration} from '../../hub/src/collaboration/service.ts';
import {workspaceServer} from '../../hub/src/collaboration/server.ts';
import {aliasClient} from '../../hub/src/collaboration/aliases.ts';

async function listen(server){
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return String(server.address().port);
}

test('SSH agent → personal runner → browser → approved workspace edit', {timeout:60000},async t=>{
  const root=realpathSync(mkdtempSync('/tmp/desk-ws-'));
  const key=join(root,'id'),dir=join(root,'project');
  mkdirSync(dir);
  const db=new DatabaseSync(':memory:');
  const hubDb=new DatabaseSync(':memory:');
  const env={HOME:root,PATH:root+':/usr/bin:/bin',SSH_AUTH_SOCK:join(root,'agent')};
  execFileSync('ssh-keygen',['-q','-t','ed25519','-N','','-f',key],{env});
  const agent=execFileSync('ssh-agent',['-a',env.SSH_AUTH_SOCK,'-s'],{env,encoding:'utf8'});
  let child,browser,server;
  t.after(async()=>{
    child?.kill();
    await browser?.close();
    server?.close();server?.closeAllConnections();
    process.kill(Number(agent.match(/SSH_AGENT_PID=(\d+)/)[1]));
    db.close();hubDb.close();rmSync(root,{recursive:true,force:true});
  });
  execFileSync('ssh-add',['-q',key],{env});
  const auth=new WorkspaceAuth(db),s=new Collaboration(db);
  const owner=await auth.enroll('민지',readFileSync(key+'.pub','utf8'),()=>{});
  const project=s.create('테스트',dir,owner,'민지');
  const port=await listen(server=workspaceServer(s,auth,{admin:owner,ownerName:'민지',home:root,data:join(root,'local')}));
  const data=interactionData(24,'short');
  let leaked=false;
  let managed=false,failBrowse=false;
  const link={id:'test',workspace:auth.ssh.workspaceId,port,address:'test-server',connected:true,admin:true,projects:[{id:project,name:'테스트'}]};
  const hubCall=aliasClient(hubDb,async input=>{
    const result=await fetch('http://127.0.0.1:'+ui+'/rpc',{method:'POST',body:JSON.stringify(input),
      headers:{'content-type':'application/json',authorization:'Bearer '+runnerSecret}});
    const data=await result.json();
    if(!result.ok)throw Object.assign(Error(data.error),{status:result.status});
    return data;
  });
  const desk=http(async(req,res)=>{
    if(req.headers.authorization||req.url==='/rpc')leaked=true;
    const url=new URL(req.url,'http://127.0.0.1');
    if(url.pathname==='/api/collaboration')return res.end(JSON.stringify(managed?[link]:[]));
    if(url.pathname==='/api/collaboration/test'){
      let body='';
      for await(const part of req)body+=part;
      if(failBrowse&&JSON.parse(body).action==='browse')return res.writeHead(413).end(JSON.stringify({error:'목록 오류'}));
      try{return res.end(JSON.stringify(await hubCall(JSON.parse(body))));}
      catch(error){return res.writeHead(error.status??500).end(JSON.stringify({error:error.message}));}
    }
    if(url.pathname==='/api/streams'){
      res.writeHead(200,{'content-type':'text/event-stream'});
      return res.write('data: {"source":"","connected":true}\n\n');
    }
    if(url.pathname.startsWith('/api/'))return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(data(url)??[]));
    const file=url.pathname==='/'?'index.html':url.pathname;
    if(file!=='index.html'&&!/^\/assets\/[\w.-]+\.(css|js)$/.test(file))return res.writeHead(404).end();
    res.writeHead(200,{'content-type':file.endsWith('js')?'text/javascript':file.endsWith('css')?'text/css':'text/html'});
    res.end(readFileSync(join(import.meta.dirname,'../../web/dist',file)));
  });
  const deskPort=await listen(desk);
  t.after(()=>{desk.close();desk.closeAllConnections();});
  const free=createServer(),ui=await listen(free);
  await new Promise(resolve=>free.close(resolve));
  writeFileSync(join(root,'codex'),`#!${process.execPath}
    if(process.argv[2]==='debug'){console.log('{"models":[{"slug":"fake"}]}');process.exit();}
    const input=require('node:fs').readFileSync(0,'utf8');
    const body=JSON.parse(input.slice(input.lastIndexOf(String.fromCharCode(10))+1));
    const text=body.inheritedRequests?.[0]?.text==='남은 테스트 추가'&&body.currentRequest.text==='초안'&&!body.currentRequest.write
      ?'이전 요청과 새 요청 수신 완료':input.includes('currentRequest')?JSON.stringify({action:'edit',path:'demo',revision:'new',text:'approved'}):'수정 완료';
    console.log(JSON.stringify({type:'thread.started',thread_id:'test-session'}));
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));
  `,{mode:0o700});
  writeFileSync(join(root,'claude'),`#!${process.execPath}
    require('node:fs').readFileSync(0,'utf8');
    console.log(JSON.stringify({session_id:'shared-demo',result:'완료'}));
  `,{mode:0o700});
  child=spawn(process.execPath,[join(import.meta.dirname,'../../hub/src/collaboration/cli.ts'),'runner',
    join(root,'local'),auth.ssh.workspaceId,key+'.pub',port,ui,deskPort],{env,stdio:['ignore','pipe','inherit']});
  const url=await Promise.race([once(child.stdout,'data').then(([b])=>String(b).trim().split(' ').at(-1)),
    once(child,'exit').then(()=>{throw Error('러너가 종료됐습니다');})]);
  const runnerSecret=new URL(url).hash.slice(1);
  browser=await puppeteer.launch({headless:true,pipe:true,executablePath:process.env.CHROME_BIN??
    (process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome')});
  const page=await browser.newPage();
  await page.goto('http://127.0.0.1:'+deskPort);
  await page.waitForSelector('[aria-label="실행 위치 필터"]',{visible:true});
  await page.click('[aria-label="실행 위치 필터"]');
  await page.waitForFunction(()=>document.body.innerText.includes('공유 작업공간 열기'));
  await page.evaluate(()=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='공유 작업공간 열기').click());
  const field='.ws-pair input[type=password]';
  await page.waitForSelector(field,{visible:true});
  await page.type(field,url.replace(':'+ui+'/',':'+deskPort+'/'));
  await page.keyboard.press('Enter');
  await page.waitForSelector('.ws-pair [role=alert]');
  assert.equal(leaked,false);
  await page.$eval(field,el=>el.value='');
  await page.type(field,url);
  await page.keyboard.press('Enter');
  await page.waitForSelector('footer textarea',{visible:true});
  await page.type('footer textarea','#write 새 파일');
  await page.click('footer .primary');
  await page.waitForFunction(()=>document.body.innerText.includes('실행 확인'));
  assert.equal(s.file({id:owner,device:'test'},project,'demo').revision,'new');
  await page.evaluate(()=>Array.from(document.querySelectorAll('footer button')).find(b=>b.textContent==='허용').click());
  await page.waitForFunction(()=>document.body.innerText.includes('수정 완료'));
  assert.equal(readFileSync(join(dir,'demo'),'utf8'),'approved');
  assert.equal(leaked,false);
  assert.ok(await page.$eval('.ws-shell',el=>el.getBoundingClientRect().bottom<=innerHeight));
  await page.goto(url);
  await page.waitForFunction(()=>document.body.innerText.includes('수정 완료'));
  assert.equal(s.state({id:owner,device:'test'},project).turns.length,1);

  mkdirSync(join(dir,'nested'));
  for(let i=0;i<101;i++)writeFileSync(join(dir,'nested',String(i).padStart(3,'0')),'contents');
  managed=true;
  failBrowse=true;
  await page.goto('http://127.0.0.1:'+deskPort);
  await page.waitForSelector('[aria-label="실행 위치 필터"]',{visible:true});
  const openDrawer=async()=>{
    if(!await page.$('aside.compose'))await page.click('button[aria-label="새 작업"]');
    await page.waitForSelector('aside.compose details summary');
    await page.evaluate(()=>Array.from(document.querySelectorAll('aside.compose summary')).find(el=>el.textContent.includes('공유 프로젝트')).parentElement.open=true);
  };
  const add=async()=>page.evaluate(()=>Array.from(document.querySelectorAll('aside.compose button')).find(el=>el.textContent.includes('프로젝트 추가')).click());
  await openDrawer();
  await add();
  const form='aside.compose form:has(input[placeholder="~/projects/demo"])';
  await page.waitForSelector(form,{visible:true});
  assert.equal(await page.$('[aria-modal=true]'),null);
  await page.click(form+' button[type=button]');
  await page.waitForSelector(form,{hidden:true});
  await page.evaluate(()=>Array.from(document.querySelectorAll('aside.compose button')).find(el=>el.textContent==='테스트').click());
  await page.waitForSelector('.deck-space .ws-grid .thread',{visible:true});
  assert.equal(await page.$('[aria-modal=true]'),null);
  const click=async label=>{
    await page.waitForFunction(text=>Array.from(document.querySelectorAll('.ws-grid button')).some(b=>b.textContent===text),{timeout:5000},label);
    await page.evaluate(text=>Array.from(document.querySelectorAll('.ws-grid button')).find(b=>b.textContent===text).click(),label);
  };
  await page.waitForFunction(()=>document.body.innerText.includes('목록 오류')&&document.body.innerText.includes('수정 완료'));
  await page.type('footer textarea','초안');
  failBrowse=false;
  await click('파일 새로고침');
  await click('nested/');
  await click('다음 페이지');
  await click('100');
  await page.waitForFunction(()=>document.body.innerText.includes('contents'));
  assert.equal(await page.$eval('footer textarea',el=>el.value),'초안');
  await click('이전 페이지');
  await click('000');
  const peer={id:'peer',device:'other'};
  s.change({id:owner,device:'test'},project,peer.id,'동료','Editor');
  const thread=s.state(peer,project).threads[0].id;
  const prior=s.submit(peer,project,{thread,key:'previous',text:'#write 남은 테스트 추가',engine:'claude'});
  const running=s.claim(peer,project,thread,0,prior.seq);
  await click('인수 준비');
  await page.waitForFunction(()=>document.querySelector('footer').innerText.includes('남은 테스트 추가'));
  assert.equal(s.state(peer,project).turns.at(-1).state,'running');
  s.change({id:owner,device:'test'},project,peer.id,'','Owner');
  s.change(peer,project,owner,'','Viewer');
  await page.waitForFunction(()=>document.querySelector('.ws-grid aside').innerText.includes('Viewer'));
  assert.equal(await page.$eval('footer .primary',el=>el.disabled),true);
  s.change(peer,project,owner,'','Editor');
  await page.waitForSelector('footer .primary:enabled');
  await click('중단하고 인수');
  await page.waitForFunction(()=>document.querySelector('footer').innerText.includes('종료 확인 중'));
  const incoming=s.state(peer,project).turns.at(-1);
  assert.equal(incoming.takeover,prior.seq);
  assert.equal(incoming.write,false);
  assert.equal(incoming.text,'초안');
  s.stopped(peer,prior.seq,running.lease);
  await page.waitForFunction(()=>document.body.innerText.includes('이전 요청과 새 요청 수신 완료'));

  writeFileSync(join(root,'codex'),`#!${process.execPath}\nprocess.exit(1);`,{mode:0o700});
  await page.type('footer textarea','실행 실패');
  await page.click('footer .primary');
  await page.waitForFunction(()=>document.body.innerText.includes('나에게만 표시 · Codex 모델 목록을'),{timeout:8000});
  assert.equal(JSON.stringify(s.state(peer,project,thread)).includes('모델 목록'),false);

  const viewer={id:'viewer',device:'third'};
  s.change(peer,project,viewer.id,'참관인','Viewer');
  const create='section[aria-label="새 스레드"]';
  const access='[aria-label="스레드 공개 범위"][aria-modal=true]';
  const scope='button[title="스레드 공개 범위"]';
  const submitDialog=async(selector,label)=>{
    await page.$eval(selector,(dialog,text)=>Array.from(dialog.querySelectorAll('button')).find(b=>b.textContent===text).click(),label);
    await page.waitForSelector(selector,{hidden:true,timeout:5000});
  };
  const waitScope=label=>page.waitForFunction((selector,text)=>document.querySelector(selector)?.textContent===text,{timeout:5000},scope,label);
  await click('새 스레드');
  await page.waitForSelector(create,{visible:true});
  await page.type(create+' input[aria-label="스레드 이름"]','공개 범위 테스트');
  await page.click(create+' input[value=private]');
  await page.type('footer textarea','보존할 초안');
  const changes=[];
  const watch=req=>{
    if(req.url().endsWith('/api/collaboration/test')&&req.postData()){
      const action=JSON.parse(req.postData()).action;
      if(['createThread','access'].includes(action))changes.push(action);
    }
  };
  page.on('request',watch);
  const cancelled=new Promise(resolve=>page.once('dialog',async d=>{await d.dismiss();resolve();}));
  await page.click(create+' .primary');
  await cancelled;
  assert.equal(await page.$eval('footer textarea',el=>el.value),'보존할 초안');
  assert.ok(await page.$(create));
  page.once('dialog',d=>d.accept());
  await submitDialog(create,'만들기');
  await waitScope('나만 보기');
  page.off('request',watch);
  assert.deepEqual(changes,['createThread']);
  assert.equal(s.state(peer,project).threads.some(t=>t.id===thread),true);
  const seesThread=actor=>s.state(actor,project).threads.some(t=>t.title==='공개 범위 테스트');
  assert.equal(seesThread(peer),false);

  await page.click(scope);
  await page.waitForSelector(access,{visible:true});
  await page.click(access+' input[value=selected]');
  const checkbox=access+' input[type=checkbox][aria-label="동료"]';
  await page.click(checkbox);
  await submitDialog(access,'저장');
  await waitScope('지정 멤버 1명');
  assert.equal(seesThread(peer),true);
  assert.equal(seesThread(viewer),false);
  await page.click(scope);
  await page.waitForSelector(checkbox+':checked');
  await page.click(access+' input[value=project]');
  await submitDialog(access,'저장');
  await waitScope('프로젝트 전체');
  assert.equal(seesThread(viewer),true);

  const peerThread=s.fork(peer,project,'동료의 스레드');
  await click(`#${s.state(peer,project).threads.find(t=>t.id===peerThread).number} · 동료의 스레드`);
  await page.waitForFunction(()=>document.querySelector('.ws-grid .thread-head')?.innerText.includes('동료의 스레드'));
  await page.click(scope);
  await page.waitForSelector(access+' input[type=radio]:disabled');
  assert.equal(await page.$(access+' input:enabled'),null);
  assert.equal(await page.$eval(access,dialog=>Array.from(dialog.querySelectorAll('button')).some(b=>b.textContent==='저장')),false);
  await page.keyboard.press('Escape');
  await page.waitForSelector(access,{hidden:true});
  const inherited=s.fork({id:owner,device:'test'},project,'공개 범위 상속',peerThread);
  await click(`↳ #${s.state(peer,project).threads.find(t=>t.id===inherited).number} · 공개 범위 상속`);
  await page.waitForFunction(()=>document.querySelector('.ws-grid .thread-head h2')?.textContent==='공개 범위 상속');
  await waitScope('프로젝트 전체');
  await page.click(scope);
  await page.waitForSelector(access+' input[value=project]:checked:enabled');
  s.setAccess(peer,project,peerThread,'selected',[owner],1);
  await page.waitForSelector(access+' input[value=selected]:checked:disabled',{timeout:6000});
  s.setAccess(peer,project,peerThread,'project',[],2);
  await page.waitForSelector(access+' input[value=project]:checked:enabled',{timeout:6000});
  await page.keyboard.press('Escape');
  await page.waitForSelector(access,{hidden:true});
  await page.type('.ws-grid footer textarea','이 스레드 전용 초안');
  s.setAccess(peer,project,peerThread,'private',[],3);
  await page.waitForFunction(()=>document.querySelector('.ws-grid .thread-head h2')?.textContent==='일반');
  assert.equal(await page.$eval('.ws-grid footer textarea',el=>el.value),'');
  assert.equal(await page.$eval('.ws-grid aside',el=>el.innerText.includes('동료의 스레드')),false);

  await page.click('[data-close-shared]');
  await openDrawer();
  await add();
  await page.waitForSelector(form,{visible:true});
  const fields=await page.$$(form+' input.input');
  await fields[0].type('새 프로젝트');
  await fields[1].type('~/demo2');
  await page.click(form+' input[type=checkbox]');
  await page.click(form+' .primary');
  await page.waitForSelector(form,{hidden:true,timeout:5000});
  await page.waitForSelector('.ws-grid');
  await page.click('[data-close-shared]');
  await openDrawer();
  await add();
  await page.waitForSelector(form,{visible:true});
  assert.equal(await page.$eval(form+' input[type=checkbox]',el=>el.checked),false);
  assert.ok(s.projects({id:owner,device:'test'}).some(p=>p.name==='새 프로젝트'));

  await page.click(form+' button[type=button]');
  mkdirSync(join(root,'quick'));
  await page.type('aside.compose textarea','@보고서:test-server:~/quick #claude #auto **작업 시작**');
  await page.waitForSelector('.cmp-actions .primary:enabled',{timeout:5000});
  await page.click('.cmp-actions .primary');
  await page.waitForSelector('.ws-grid .thread-content .post.user .md strong',{timeout:8000});
  assert.equal(await page.$eval('.ws-grid .post.user strong',el=>el.textContent),'작업 시작');
  assert.ok(await page.$eval('.ws-shell',el=>el.textContent.includes('보고서')));
  assert.ok(await page.$eval('.ws-grid .ws-item',el=>el.textContent.includes('#1')));
  assert.ok(s.projects({id:owner,device:'test'}).some(p=>p.name==='quick'),'서버 프로젝트 이름은 폴더명을 유지한다');
  assert.equal(await page.$('[aria-modal=true]'),null);
  assert.equal(await page.$eval('footer select[aria-label="엔진"]',el=>el.value),'claude');
  await click('멤버 및 권한');
  await page.waitForSelector('[aria-modal=true]');
  await page.evaluate(()=>Array.from(document.querySelectorAll('[aria-modal=true] button')).find(el=>el.textContent==='초대 링크 만들기').click());
  const invite=await page.waitForSelector('input[aria-label="초대 링크"]',{timeout:5000});
  assert.ok(await invite.evaluate(el=>el.value.includes('/#shared/')));
  // The applicant has a separate local Desk and key. Only the transport is replaced by loopback.
  const guestKey=join(root,'guest');
  execFileSync('ssh-keygen',['-q','-t','ed25519','-N','','-f',guestKey],{env});
  execFileSync('ssh-add',['-q',guestKey],{env});
  const guest=publicKey(readFileSync(guestKey+'.pub','utf8'));
  const prev=process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK=env.SSH_AUTH_SOCK;
  t.after(()=>{if(prev===undefined)delete process.env.SSH_AUTH_SOCK;else process.env.SSH_AUTH_SOCK=prev;});
  const applicant=await browser.newPage();
  let applications=0;
  await applicant.setRequestInterception(true);
  applicant.on('request',async req=>{
    const path=new URL(req.url()).pathname;
    const json=value=>req.respond({contentType:'application/json',body:JSON.stringify(value)});
    if(path==='/api/workspaces/ssh-keys')return json([{fingerprint:guest.fingerprint,comment:'신청용'}]);
    if(path!=='/api/collaboration')return req.continue();
    if(req.method()==='GET')return json([]);
    applications++;
    const args=JSON.parse(req.postData());
    assert.equal(args.address,'test-server');
    assert.equal(args.fingerprint,guest.fingerprint);
    assert.equal(args.action,'joinRequest');
    return json(await requestMembership({port:Number(port)},args.workspace,guest.key,args.token,args.name,args.project));
  });
  await applicant.goto(await invite.evaluate(el=>el.value));
  const joinDialog='[aria-label="공유 프로젝트 초대"]';
  await applicant.waitForSelector(joinDialog+' input[placeholder]:enabled',{timeout:5000});
  assert.equal(applications,0);
  assert.equal(new URL(applicant.url()).hash,'');
  await applicant.type(joinDialog+' input[placeholder]','test-server');
  await applicant.type(joinDialog+' input:not([placeholder])','철수');
  await applicant.click(joinDialog+' .primary');
  await applicant.waitForFunction(()=>document.body.innerText.includes('참여를 신청했습니다'),{timeout:5000});
  assert.equal(applications,1);
  assert.equal(auth.ssh.peers().some(p=>p.fingerprint===guest.fingerprint),false);
  await page.bringToFront();
  await page.waitForFunction(()=>document.querySelector('[aria-modal=true]')?.innerText.includes('철수'),{timeout:10000});
  await page.evaluate(()=>Array.from(document.querySelectorAll('[aria-modal=true] button')).find(el=>el.textContent==='Viewer로 승인').click());
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('.ws-members .ws-row')).some(el=>el.innerText.includes('철수')&&el.innerText.includes('Viewer')),{timeout:6000});
  const guestId=auth.ssh.peers().find(p=>p.fingerprint===guest.fingerprint).peerId;
  const quick=s.projects({id:owner,device:'test'}).find(item=>item.name==='quick');
  assert.equal(s.member(quick.id,guestId).role,'Viewer');
  assert.throws(()=>s.member(project,guestId));
  await applicant.close();
  await page.keyboard.press('Escape');
  await page.waitForSelector('[aria-modal=true]',{hidden:true});
  assert.ok(await page.$('.ws-grid'));
  await page.type('.ws-grid footer textarea','남겨둘 초안');
  page.once('dialog',dialog=>dialog.dismiss());
  await page.click('[data-close-shared]');
  assert.equal(await page.$eval('.ws-grid footer textarea',el=>el.value),'남겨둘 초안');
  page.once('dialog',dialog=>dialog.accept());
  await page.keyboard.press('Escape');
  await page.waitForSelector('.ws-shell',{hidden:true});
  await page.click('button[aria-label="새 작업"]');
  await page.waitForSelector('aside.compose textarea',{visible:true});
  await page.type('aside.compose textarea','test-server:~/quick #claude 두 번째 작업');
  await page.waitForSelector('.cmp-actions .primary:enabled');
  await page.click('.cmp-actions .primary');
  await page.waitForFunction(()=>document.querySelector('.ws-grid .ws-item[aria-current=true]')?.textContent.includes('#2'));
  assert.ok(await page.$eval('.ws-shell',el=>el.textContent.includes('보고서')),'이름 없는 주소 입력도 저장된 별칭을 유지한다');
  assert.deepEqual(s.state({id:owner,device:'test'},quick.id).threads.map(t=>t.number),[1,2]);
});
