import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

test('분리 창에서 파일은 해당 스레드 창에, 승인 대기열과 포크는 메인 창에 연다', {timeout: 60000}, async () => {
  const data = interactionData(8, 'short');
  data.data[9].at(-1).payload.text = '[작업 소스](/benchmark/sample.ts) · [설계 문서](/benchmark/guide.md)';
  data.data[8].at(-1).payload.text = '[다른 작업 소스](/benchmark/other.ts)';
  const dist = resolve(import.meta.dirname, '../../web/dist');
  const operations = [];
  const streams = new Set();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    if (path === '/api/streams') {
      streams.add(res);
      res.on('close', () => streams.delete(res));
      res.writeHead(200, {'content-type':'text/event-stream'});
      res.write('data: {"source":"","connected":true}\n\n');
      return;
    }
    if (path.startsWith('/api/')) {
      let body = data(url) ?? [];
      if (path === '/api/state') body.tasks = body.tasks.map(t => ({...t, source:'app'}));
      const events = /^\/api\/tasks\/t(\d+)\/events$/.exec(path);
      if (path === '/api/code-view') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const { task_id, href } = JSON.parse(raw);
        const name = task_id === 't8' ? 'other.ts' : 'sample.ts';
        if (href === '/benchmark/' + name) body = {
          root:'/benchmark', head:null, files:[{path:name,status:'unchanged'}], path:name,
          source:'// 스레드 파일 ' + task_id + '/' + name, git:true,
        };
      }
      if (path === '/api/preview' && req.method === 'POST') body = {
        kind:'markdown', name:'guide.md', url:'/_preview/guide/guide.md', text:'분리된 창의 문서 본문',
      };
      if (events) body = {events:data.data[Number(events[1])], more:false};
      if (path.endsWith('/context-fork') || path.endsWith('/reset')) {
        operations.push(path);
        body = path.endsWith('/context-fork') ? {task_id:'t1'} : {queued:false};
      }
      res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify(body));
      return;
    }
    const file = resolve(dist, '.' + (path === '/' ? '/index.html' : path));
    if (!file.startsWith(dist + sep)) return res.writeHead(404).end();
    try {
      res.writeHead(200, {'content-type':{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(file)] ?? 'application/octet-stream'}).end(await readFile(file));
    } catch { res.end(); }
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  let browser;
  try {
    browser = await puppeteer.launch({executablePath: process.env.CHROME_BIN ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'), headless:true, pipe:true});
    const main = await browser.newPage();
    const child = await browser.newPage();
    const mainTargets = [];
    const detaches = [];
    let source;
    const root = 'http://127.0.0.1:' + server.address().port;
    for (const page of [main, child]) {
      page.on("pageerror", error => console.error(error.message));
      page.setDefaultTimeout(8000);
      await page.setViewport({width:1440, height:900});
      await page.exposeFunction('openMainWindow', async target => {
        mainTargets.push(target);
        await main.evaluate(detail => dispatchEvent(new CustomEvent('desk-main-open',{detail})), target);
      });
      await page.exposeFunction('separateWindow', async target => { detaches.push(target); source = target;
        if (target.fileHref) await child.evaluate(detail => dispatchEvent(new CustomEvent('desk-thread-open',{detail})), target); });
      await page.evaluateOnNewDocument(childWindow => {
        window.__AGENT_DESK_WINDOWS__ = {detach:window.separateWindow,openMain:window.openMainWindow,sync:async()=>{},close:async()=>{window.closeCalls=(window.closeCalls??0)+1;}};
        window.__AGENT_DESK_DETACHED_TASKS__ = [];
        if (childWindow) window.__AGENT_DESK_THREAD_WINDOW__ = {taskId:'t9', referencesVisible:true};
        localStorage.setItem('agent-desk.composeOpen', '0');
        localStorage.setItem('agent-desk.threadFloat', '1');
      }, page === child);
    }
    await main.bringToFront();
    await main.goto(root + '/?openTask=t9', {waitUntil:'domcontentloaded'});
    await main.waitForSelector('.thread[data-task="t9"] .post');
    const optionO = page => page.evaluate(() => !document.activeElement.dispatchEvent(
      new KeyboardEvent('keydown', {key:'ø',code:'KeyO',altKey:true,bubbles:true,cancelable:true})));
    await main.keyboard.press('r');
    await main.waitForSelector('.thread textarea:focus');
    assert.equal(await optionO(main), false);
    await main.keyboard.press('Escape');
    assert.equal(await optionO(main), true);
    await main.waitForSelector('.thread[data-task="t9"]', {hidden:true});
    assert.equal(detaches.length, 1);
    assert.equal(source.taskId, 't9');
    detaches.length = 0;
    await main.goto(root + '/?openTask=t9', {waitUntil:'domcontentloaded'});
    const pin = await main.waitForSelector('.thread [aria-label="이 글 고정"]');
    await pin.click();
    await main.waitForSelector('.thread-references:not([inert]) [data-reference]');
    await (await main.waitForSelector('.thread [aria-label="컬럼 메뉴"]')).click();
    await main.click('::-p-text(새 창으로 분리)');
    await main.waitForSelector('.thread[data-task="t9"]', {hidden:true});
    assert.equal(source.taskId,'t9');
    assert.equal(source.referencesVisible,true);
    await main.evaluate(() => { window.__AGENT_DESK_DETACHED_TASKS__ = ['t9']; dispatchEvent(new CustomEvent('desk-notification-open',{detail:{task:'t9'}})); });
    await main.waitForFunction(() => !document.querySelector('.thread'));
    await child.bringToFront();
    await child.goto(root, {waitUntil:'domcontentloaded'});
    await child.waitForSelector('.thread[data-task="t9"] .post');
    await child.waitForSelector('.thread-references:not([inert]) [data-reference]');
    const pressF=async mod=>{await child.keyboard.down(mod);await child.keyboard.press('KeyF');await child.keyboard.up(mod);};
    await child.click('.thread .post .body');
    await pressF('Control');
    assert.equal(await child.$('.pin-find'),null);
    await pressF('Shift');
    await child.waitForSelector('[aria-label="고정창 원래 크기로"]');
    await pressF('Control');
    await child.waitForSelector('.pin-find input');
    const needle=await child.$eval('.reference-body .body',el=>el.textContent.trim().slice(0,5));
    assert.ok(needle);
    await child.keyboard.sendCharacter(needle);
    await child.waitForFunction(()=>document.querySelector('.pin-find span')?.textContent.startsWith('1/'));
    await child.keyboard.press('Escape');
    await child.keyboard.press('Escape');
    await child.waitForSelector('[aria-label="고정창 전체 화면으로 확대"]');
    assert.equal(await optionO(child), false);
    await child.keyboard.press('Escape');
    await child.waitForSelector('.thread-references:not([inert])', {hidden:true});
    await child.keyboard.press('Escape');
    assert.equal(await child.evaluate(()=>window.closeCalls??0),0);
    await child.focus('.reply-box textarea');
    await child.keyboard.press('Escape');
    await child.keyboard.press('Escape');
    assert.equal(await child.evaluate(()=>window.closeCalls??0),0);
    await child.keyboard.press('k');
    await child.waitForFunction(() => {
      const posts = [...document.querySelectorAll('.thread [data-post]')];
      return posts.some((el,i) => i < posts.length - 1 && el.classList.contains('selected'));
    });
    const originalPost = await child.$eval('.thread .post.selected', el => el.dataset.post);
    await child.evaluate(()=>dispatchEvent(new CustomEvent('desk-thread-open',{detail:{taskId:'t9'}})));
    assert.equal(await child.$eval('.thread .post.selected', el=>el.dataset.post),originalPost);
    assert.equal(detaches.length,2);
    assert.equal(await child.$('.topbar'), null);
    await child.keyboard.press('q');
    assert.equal(await child.evaluate(()=>window.closeCalls),1);
    await main.bringToFront();
    const fileLink = await main.waitForSelector('.deck a[href*="sample.ts"]');
    await fileLink.click();
    await child.bringToFront();
    await child.waitForFunction(() => document.querySelector('.code-panel')?.textContent.includes('t9/sample.ts'));
    assert.equal(await main.$('.thread'), null);
    const codeWidth = () => child.$eval('.code-panel', el => el.clientWidth);
    const splitWidth = await codeWidth();
    await child.click('[aria-label="코드뷰 전체 화면으로 확대"]');
    await child.waitForSelector('[aria-label="코드뷰 원래 크기로"]');
    assert.ok(await codeWidth() > splitWidth);
    await child.keyboard.press('Escape');
    await child.waitForSelector('[aria-label="코드뷰 전체 화면으로 확대"]');
    assert.equal(await codeWidth(), splitWidth);
    await child.focus('.thread-feed');
    await pressF('Shift');
    await child.waitForSelector('[aria-label="코드뷰 원래 크기로"]');
    assert.ok(await child.evaluate(()=>document.activeElement?.matches('.code-panel')));
    await pressF('Shift');
    await child.waitForSelector('[aria-label="코드뷰 전체 화면으로 확대"]');
    await child.click('[aria-label="코드 창 닫기"]');
    await main.bringToFront();
    await main.click('.deck a[href*="guide.md"]');
    await child.bringToFront();
    await child.waitForFunction(() => document.querySelector('.document-card')?.textContent.includes('분리된 창의 문서 본문'));
    assert.equal(await main.$('.thread'), null);
    assert.equal(await optionO(child), false);
    await child.click('.pinned-pane:not(.reading-hidden) [aria-label="고정한 글 창 닫기"]');
    await child.keyboard.press('a');
    await main.bringToFront();
    await main.waitForFunction(() => document.querySelector('.toast')?.textContent === '응답 대기가 없습니다.');
    assert.equal(await main.$('.queue-dock'), null);
    assert.equal(mainTargets.at(-1).queue,true);
    await main.keyboard.press('Escape');
    // In an editor "a" must still be ordinary text.
    await child.bringToFront();
    const input = await child.waitForSelector('.reply-box textarea');
    await input.type('a');
    assert.equal(await input.evaluate(e => e.value), 'a');
    assert.equal(mainTargets.length,1);
    const confirm = async () => {
      await child.click('[aria-label="컨텍스트 재구성"]');
      await child.click('::-p-text(직접 쓰기)');
      await child.type('.handoff textarea', '이어갈 내용');
      await child.click('::-p-text(다음: 최종 확인)');
      await child.waitForSelector('[aria-label="새 세션에 전달할 메시지"]');
    };
    await confirm();
    await child.click('.handoff .reply-tools .btn:not(.primary)');
    await main.waitForSelector('.thread[data-task="t1"]');
    assert.equal(mainTargets.at(-1).taskId,'t1');
    assert.ok(await child.$('.thread[data-task="t9"]'));
    await confirm();
    await child.click('.handoff .reply-tools .primary');
    await child.waitForSelector('.handoff',{hidden:true});
    assert.deepEqual(operations,['/api/tasks/t9/context-fork','/api/tasks/t9/reset']);
    assert.equal(mainTargets.length,2);
    assert.ok(await child.$('.thread[data-task="t9"]'));

    await child.bringToFront();
    await child.keyboard.press('/');
    const search = await child.waitForSelector('[aria-label="검색어"]');
    await search.focus();
    await search.evaluate(input=>input.select());
    await child.keyboard.type('other');
    await (await child.waitForSelector('.search-float a[href*="other.ts"]')).click();
    await main.bringToFront();
    await main.waitForFunction(() => document.querySelector('.thread[data-task="t8"]') &&
      document.querySelector('.code-panel')?.textContent.includes('t8/other.ts'));
    assert.equal(mainTargets.at(-1).fileHref,'/benchmark/other.ts');
    assert.equal(await child.$('.code-panel'),null);
    await child.bringToFront();
    await child.click('[aria-label="검색 닫기"]');
    const ts = new Date().toISOString();
    const endpoint = id => ({workspace_id:'local',task_id:id,title:id,label:id});
    const approval = {id:'desk-recurring',task_id:'t9',session_id:'session',tool_name:'desk_request',status:'pending',created_at:ts,
      input:{description:'후속 문의를 보내도 될까요?',request_pair:{from:endpoint('t9'),to:endpoint('t1'),can_grant:true}}};
    const event = {id:90001,task_id:'t9',session_id:'session',kind:'approval',ts,
      payload:{approvalId:approval.id,toolName:approval.tool_name,input:approval.input,decision:'pending'}};
    for (const message of [{type:'approval',approval},{type:'event',event}]) {
      for (const stream of streams) stream.write('data: ' + JSON.stringify({source:'',message}) + '\n\n');
    }
    const followup = '[aria-label="일정 기간 전송 허용"]';
    const row = '.thread [data-post="90001"]';
    const dialog = '[role=dialog]' + followup;
    await child.waitForSelector(row + ' button' + followup);
    assert.ok(await child.$eval(row, el=>el.textContent.includes('후속 문의를 보내도 될까요?')));
    await child.click(row + ' button' + followup);
    await child.waitForSelector(dialog + ' time');
    await child.keyboard.press('Escape');
    await child.waitForSelector(dialog,{hidden:true});
    const decision = child.waitForRequest(r=>r.method()==='POST' && r.url().endsWith('/api/approvals/desk-recurring'));
    await child.click(row + ' button.yes');
    assert.deepEqual(JSON.parse((await decision).postData()), {allow:true});
    assert.equal(mainTargets.length,3);
    const edit = {...approval, id:'edit-test',tool_name:'Edit',input:{file_path:'/benchmark/sample.ts',old_string:'before-edit',new_string:'after-edit'}};
    for (const message of [{type:'approval',approval:edit},{type:'event',event:{...event,id:90002,
      payload:{approvalId:edit.id,toolName:edit.tool_name,input:edit.input,decision:'pending'}}}]) {
      for (const stream of streams) stream.write('data: ' + JSON.stringify({source:'',message}) + '\n\n');
    }
    const editRow = '.thread [data-post="90002"]';
    await child.waitForSelector(editRow + ' button.no');
    assert.match(await child.$eval(editRow,el=>el.innerText),/before-edit[\s\S]*after-edit/);
    await child.click(editRow+' button.no');
    await child.waitForSelector('[role=dialog]');
    await child.keyboard.press('Escape');
    await child.waitForSelector('[role=dialog]',{hidden:true});
    await child.keyboard.press('a');
    await main.bringToFront();
    await main.waitForSelector('.queue.focused');
    assert.deepEqual(mainTargets.at(-1),{queue:true});
    await (await main.waitForSelector('.queue-row button' + followup)).click();
    await main.waitForSelector(dialog + ' time');
  } finally {
    await browser?.close(); server.closeAllConnections(); await new Promise(ok=>server.close(ok));
  }
});
