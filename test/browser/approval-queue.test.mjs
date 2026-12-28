import {chooseSelect} from './select-control.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

// Exercise the built App and assert request URLs and bodies, rather than only focus styling.
// The deck belongs to B, while the oldest pending request belongs to A, even under a location filter.
test('response queue always sends shortcuts to its global first request and keeps direct actions explicit', { timeout: 180000 }, async t => {
  const data = interactionData(24, 'short');
  const dist = resolve(import.meta.dirname, '../../web/dist');
  const mutations = [];
  const streams = new Set();
  let failNextApproval = null;
  let acceptNextApproval = null;
  let nextQueueOrder = 2;
  const approval = (id, task_id, command, created_at) => ({ id, task_id, session_id: `s${task_id}`, tool_name: 'Bash', input: { command }, status: 'pending', created_at, queue_order: nextQueueOrder++ });
  const approvals = [approval('apA', 't2', 'echo A', '2026-01-02T00:00:00Z'), approval('apB', 't9', 'echo B', '2026-01-03T00:00:00Z')];
  const request = { id: 'r1', linkId: 'w1', workspaceName: '공유 러너', name: 'hub-x', ownerName: 'kim', fingerprint: 'SHA256:x', created_at: '2026-01-01T00:00:00Z', queue_order: 1 };
  let snapshotApprovals = approvals;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    if (path === '/api/streams') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"source":"","connected":true}\n\n');
      streams.add(res); req.on('close', () => streams.delete(res));
      return;
    }
    if (path === '/__fixture/snapshot' && req.method === 'POST') {
      let raw=''; for await (const chunk of req) raw+=chunk;
      snapshotApprovals = JSON.parse(raw);
      for (const stream of streams) stream.write('data: {"source":"","connected":true}\n\n');
      res.writeHead(204).end(); return;
    }
    if (path === '/__fixture/push' && req.method === 'POST') {
      let raw=''; for await (const chunk of req) raw+=chunk;
      for (const stream of streams) stream.write(`data: ${JSON.stringify({source:'',message:JSON.parse(raw)})}\n\n`);
      res.writeHead(204).end(); return;
    }
    if (path.startsWith('/api/')) {
      if (req.method === 'POST') {
        let raw = ''; for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : null;
        // Opening a thread can also read its account list via POST.
        const readsProfiles = /^\/api\/tasks\/[^/]+\/account-profiles$/.test(path) && body?.action === 'list';
        if (!readsProfiles) mutations.push({path, body});
        if (path === acceptNextApproval) {
          acceptNextApproval = null;
          res.writeHead(202, {'content-type':'application/json'}).end(JSON.stringify({shared_pending:true,operation_id:'fixture-pending'}));
          return;
        }
        if (path === failNextApproval?.path) {
          const {status} = failNextApproval;
          failNextApproval = null;
          res.writeHead(status, {'content-type':'application/json'}).end(JSON.stringify({error:'fixture approval failure'}));
          return;
        }
      }
      let body = data(url) ?? [];
      if (path === '/api/state') body = { ...body, tasks: body.tasks.map(task => ({ ...task, source: 'app', ...(task.id === 't2' ? {runner_id:'remote-1'} : {}) })), approvals: snapshotApprovals };
      if (path === '/api/workspaces/ssh-requests') body = req.headers['x-desk-workspace'] ? [request] : [];
      if (path === '/api/workspaces/w1/ssh-peers') body = [];
      if (path === '/api/runners') body = [{id:'remote-1',address:'runner-1'}];
      if (path === '/api/prompt-templates') body = { revision: 'initial', items: [] };
      if (path === '/api/updates') body = { ...body, targets: [] };
      const events = /^\/api\/tasks\/t(\d+)\/events$/.exec(path);
      if (events) body = { events: data.data[Number(events[1])], more: false };
      if (req.method === 'POST' && path.startsWith('/api/approvals/')) body = { ok: true };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      return;
    }
    try {
      const file = resolve(dist, '.' + (path === '/' ? '/index.html' : path));
      if (!file.startsWith(dist + sep)) throw Error('outside fixture');
      const bytes = await readFile(file);
      res.writeHead(200, { 'content-type': { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[extname(file)] ?? 'application/octet-stream' }).end(bytes);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
  let browser;
  try {
    browser = await puppeteer.launch({ executablePath: process.env.CHROME_BIN ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'), headless: true, pipe: true, args: ['--disable-background-networking'] });
    const scenario = async (name, exercise, workspace = false) => t.test(name, async () => {
      mutations.length = 0;
      nextQueueOrder = 4;
      snapshotApprovals = approvals;
      const context = await browser.createBrowserContext();
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        await page.setViewport({ width: 1600, height: 900, hasTouch:true });
        if (workspace) await page.setExtraHTTPHeaders({'x-desk-workspace':'1'});
        await page.goto(`http://127.0.0.1:${server.address().port}`);
        await page.waitForSelector('.queue-row');
        // The feed is a separate request and can arrive after the queue; k has nothing to select until then.
        await page.waitForSelector('.column.focused .post');
        await page.keyboard.press('k');
        await page.waitForFunction(() => Number(document.querySelector('.post.selected')?.getAttribute('data-post')) >= 217);
        await exercise(page);
      } finally { failNextApproval = null; acceptNextApproval = null; await context.close(); }
    });
    const push = (page,message) => page.evaluate(async message => {
      await fetch('/__fixture/push',{method:'POST',body:JSON.stringify(message)});
    },message);
    const fillQueue = async page => {
      for (let i = 0; i < 40; i++) await push(page, {type:'approval',approval:approval(`apLater${i}`,'t9',`echo later ${i}`,'2026-02-01T00:00:00Z')});
      await page.waitForFunction(() => document.querySelectorAll('.queue-row').length === 42);
    };
    const row = index => `.queue-row[data-queue-index="${index}"]`;
    const active = page => page.waitForSelector('.queue.focused');
    const leftQueue = page => page.waitForFunction(() => !document.querySelector('.queue.focused') && !document.activeElement?.closest('.queue-dock'));
    const resolved = async expected => {
      for (let attempt = 0; attempt < 100 && mutations.length < expected.length; attempt++) await new Promise(r => setTimeout(r, 10));
      // Even an empty expectation must observe the async fetch/render work triggered by
      // the key. Otherwise a forbidden POST arriving on the next tick passes unnoticed.
      await new Promise(r => setTimeout(r, 120));
      assert.deepEqual(mutations, expected);
    };
    // Keep the 450ms boundary deterministic even if CI takes longer between CDP
    // calls. Only the app's elapsed-time reads change; browser/network work runs.
    const freezeClock = page => page.evaluate(() => {
      window.__queueTestNow = performance.now();
      Object.defineProperty(performance, 'now', {configurable:true,value:() => window.__queueTestNow});
    });
    const advanceClock = (page, ms) => page.evaluate(ms => { window.__queueTestNow += ms; }, ms);
    const afterResponse = page => advanceClock(page, 450);
    const snapshot = (page, items) => page.evaluate(async items => {
      await fetch('/__fixture/snapshot',{method:'POST',body:JSON.stringify(items)});
    },items);
    const firstVisible = page => page.evaluate(() => {
      const first = document.querySelector('.queue-row.detail');
      const panel = document.querySelector('.queue');
      if (!first || !panel) return false;
      const rect = first.getBoundingClientRect(), bounds = panel.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return rect.top >= Math.max(0, bounds.top) && rect.bottom <= Math.min(innerHeight, bounds.bottom)
        && first.contains(hit);
    });
    const allow = id => ({path:`/api/approvals/${id}`,body:{allow:true}});
    const deny = (id, message) => ({path:`/api/approvals/${id}`,body:{allow:false,...(message ? {message} : {})}});
    const denyDialog = '[role="dialog"][aria-label="거절 사유"]';
    const connectionDialog = '[role="dialog"][aria-label="공유 러너 허브 승인"]';
    const closeDialog = async (page, selector, method) => {
      if (method === 'Escape') await page.keyboard.press('Escape');
      else await page.click(`${selector} button[aria-label="닫기"]`);
      await page.waitForSelector(selector, {hidden:true});
    };

    await scenario('only the global first request has details; later requests have one-line identity and direct buttons', async page => {
      assert.equal(await page.$$eval('.queue-row.detail', rows => rows.length), 1);
      assert.match(await page.$eval(`${row(0)} .tool`, el => el.textContent), /echo A/);
      assert.equal(await page.$(`${row(1)} .tool`), null);
      assert.match(await page.$eval(`${row(1)} .queue-summary`, el => el.textContent), /Bash.*echo B/);
      assert.match(await page.$eval(`${row(1)} .queue-summary`, el => el.title), /echo B/);
      assert.match(await page.$eval(`${row(1)} .where`, el => el.textContent), /측정 작업 9/);
      assert.ok(await page.$(`${row(1)} .qtag`));
      assert.ok(await page.$(`${row(1)} .queue-location`));
      assert.ok(await page.$(`${row(1)} .yes`));
      assert.ok(await page.$(`${row(1)} .no`));
      assert.equal(await page.$eval(`${row(1)} .yes`, el => el.tabIndex), -1);
    });
    for (const enter of ['a', 'chip', 'chip-Enter', 'chip-Space', 'lower-row', 'lower-button', 'Tab']) {
      await scenario(`${enter} enters queue mode but y still approves global A`, async page => {
        if (enter === 'a') await page.keyboard.press('a');
        else if (enter === 'chip') await page.click('.attn .wait');
        else if (enter.startsWith('chip-')) { await page.focus('.attn .wait'); await page.keyboard.press(enter.slice(5)); }
        else if (enter === 'lower-row') { await page.keyboard.press('a'); await page.click(row(1)); }
        else if (enter === 'lower-button') await page.focus(`${row(1)} .yes`);
        else { await page.focus(row(0)); await page.keyboard.press('Tab'); }
        await active(page);
        for (const key of ['j','j','k','ArrowDown','ArrowUp']) await page.keyboard.press(key);
        await page.keyboard.press('y');
        await resolved([allow('apA')]);
      });
    }
    await scenario('the execution-location filter changes counts but never queue ordering or shortcut target', async page => {
      await page.click('button[aria-label="실행 위치 필터"]');
      await chooseSelect(page,'select[aria-label="실행 위치 필터"]','local');
      await page.keyboard.press('Escape');
      assert.equal(await page.$eval('.attn .wait b', el => el.textContent), '1');
      assert.match(await page.$eval(`${row(0)} .tool`, el => el.textContent), /echo A/);
      await page.keyboard.press('a');
      await page.keyboard.press('y');
      await resolved([allow('apA')]);
    });
    await scenario('n denies global A after clicking lower B and moving with j/k', async page => {
      await page.keyboard.press('a'); await page.click(row(1));
      await page.keyboard.press('j'); await page.keyboard.press('k');
      await page.keyboard.press('n');
      await page.waitForSelector(denyDialog);
      await page.type(`${denyDialog} textarea`, '맨 위 요청 거절');
      await page.click(`${denyDialog} .danger`);
      await resolved([deny('apA','맨 위 요청 거절')]);
    });
    for (const method of ['mouse','touch']) await scenario(`${method} directly approves lower B`, async page => {
      if (method === 'mouse') await page.click(`${row(1)} .yes`);
      else await page.tap(`${row(1)} .yes`);
      await leftQueue(page);
      await resolved([allow('apB')]);
      await page.keyboard.press('y');
      await resolved([allow('apB')]);
    });
    await scenario('a direct lower-row denial sends B and preserves its reason', async page => {
      await page.click(`${row(1)} .no`);
      await page.waitForSelector(denyDialog);
      assert.match(await page.$eval(`${denyDialog} .quote`, el => el.textContent), /Bash.*echo B/s);
      assert.match(await page.$eval(`${denyDialog} .deny-target`, el => el.textContent), /echo B/);
      await page.type(`${denyDialog} textarea`, '하위 요청 거절');
      await page.click(`${denyDialog} .danger`);
      await resolved([deny('apB','하위 요청 거절')]);
    });
    for (const key of ['Enter','Space']) for (const button of ['yes','no']) {
      await scenario(`${key} cannot directly activate a lower ${button} button`, async page => {
        await page.focus(`${row(1)} .${button}`);
        await page.keyboard.press(key);
        assert.equal(await page.$(denyDialog), null);
        await resolved([]);
        await page.keyboard.press('y');
        await resolved([allow('apA')]);
      });
    }
    for (const method of ['Escape','close-button']) await scenario(`closing a queue denial with ${method} returns y to global A`, async page => {
      await page.keyboard.press('a'); await page.keyboard.press('n');
      await page.waitForSelector(denyDialog);
      await closeDialog(page, denyDialog, method);
      await page.keyboard.press('y');
      await resolved([allow('apA')]);
    });
    for (const key of ['Escape','q','a']) await scenario(`${key} leaves a queue button and restores deck B shortcuts`, async page => {
      await page.keyboard.press('a'); await page.keyboard.press('Tab');
      await page.keyboard.press(key); await leftQueue(page);
      await page.keyboard.press('y');
      await resolved([allow('apB')]);
    });
    for (const [open,region] of [['r','.reply-box'],['i','.compose']]) await scenario(`the response chip takes focus from ${region} and y approves A without editing the draft`, async page => {
      await page.keyboard.press(open);
      const input=`${region} textarea, ${region} [data-desk-input]`;
      await page.waitForSelector(input);
      await page.keyboard.type('draft');
      const before=await page.$eval(input,el=>el.value ?? el.textContent);
      await page.click('.attn .wait');
      await page.waitForSelector('.queue-row.detail:focus');
      await page.keyboard.press('y');
      await resolved([allow('apA')]);
      assert.equal(await page.$eval(input,el=>el.value ?? el.textContent),before);
    });
    await scenario('the response chip and a consistently toggle queue mode', async page => {
      const expected=[];
      for (const [open,close] of [['chip','chip'],['a','chip'],['chip','a']]) {
        if (open === 'chip') await page.click('.attn .wait'); else await page.keyboard.press(open);
        await active(page);
        if (close === 'chip') await page.click('.attn .wait'); else await page.keyboard.press(close);
        await leftQueue(page);
        await page.keyboard.press('y');
        if (!expected.length) expected.push(allow('apB'));
        await resolved(expected);
      }
    });
    for (const method of ['Escape','close-button']) await scenario(`closing a direct lower denial with ${method} restores deck B`, async page => {
      await page.click(`${row(1)} .no`);
      await page.waitForSelector(denyDialog);
      await closeDialog(page,denyDialog,method);
      await leftQueue(page);
      await page.keyboard.press('y');
      await resolved([allow('apB')]);
    });
    await scenario('thread shortcuts keep the thread B target after queue mode ends', async page => {
      await page.click(`${row(1)} [aria-label="스레드 열기"]`);
      await page.waitForSelector('.thread[data-task="t9"] [data-post="217"]');
      await page.click('.thread[data-task="t9"] [data-post="217"]');
      await page.keyboard.press('a'); await page.keyboard.press('Escape');
      await page.keyboard.press('y');
      await resolved([allow('apB')]);
    });
    await scenario('window reactivation and Tab do not move the queue shortcut target to B', async page => {
      await page.keyboard.press('a');
      const other = await page.browserContext().newPage();
      await other.bringToFront(); await page.bringToFront(); await other.close();
      await page.focus(row(0)); await page.keyboard.press('Tab');
      await page.focus(`${row(1)} .yes`);
      await page.keyboard.press('y');
      await resolved([allow('apA')]);
    });
    for (const key of ['y','n','Enter']) await scenario(`a late older request stays behind A without delaying ${key}`, async page => {
      await page.keyboard.press('a'); await page.keyboard.press('Tab');
      await page.waitForSelector(`${row(0)} .yes:focus`);
      await freezeClock(page);
      await push(page,{type:'approval',approval:approval('apOlder','t0','echo oldest','2026-01-01T00:00:00Z')});
      await page.waitForFunction(()=>document.querySelectorAll('.queue-row').length === 3);
      assert.equal(await page.$eval('.queue-row.detail .mono',el=>el.textContent),'echo A');
      assert.match(await page.$eval(`${row(2)} .queue-summary`,el=>el.textContent),/echo oldest/);
      assert.equal(await firstVisible(page), true);
      if (key === 'Enter') await page.focus(row(0));
      await page.keyboard.press(key);
      if (key === 'n') {
        await page.waitForSelector(denyDialog);
        await page.click(`${denyDialog} .danger`);
        await resolved([deny('apA')]);
      } else if (key === 'Enter') {
        await page.waitForSelector('.thread[data-task="t2"] [data-post]');
        await resolved([]);
      } else await resolved([allow('apA')]);
    });
    await scenario('wheel scrolling and late older arrivals keep the original first request visible', async page => {
      await page.keyboard.press('a');
      await fillQueue(page);
      const list = await page.$('.queue-list'), bounds = await list.boundingBox();
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await page.mouse.wheel({deltaY:900});
      await page.waitForFunction(() => document.querySelector('.queue-list').scrollTop > 0);
      assert.equal(await firstVisible(page), true);
      await freezeClock(page);
      await push(page, {type:'approval',approval:approval('apOlder','t0','echo oldest','2026-01-01T00:00:00Z')});
      await page.waitForFunction(() => document.querySelectorAll('.queue-row').length === 43);
      assert.equal(await page.$eval('.queue-row.detail .mono',el=>el.textContent),'echo A');
      assert.equal(await firstVisible(page), true);
      await page.keyboard.press('y');
      await resolved([allow('apA')]);
    });
    await scenario('a reordered snapshot preserves authoritative receipt order and actual shortcut target', async page => {
      await page.keyboard.press('a');
      const late = approval('apOlder','t0','echo oldest','2026-01-01T00:00:00Z');
      await push(page,{type:'approval',approval:late});
      await page.waitForFunction(() => document.querySelectorAll('.queue-row').length === 3);
      const stateRead = page.waitForResponse(response => new URL(response.url()).pathname === '/api/state');
      await snapshot(page,[late,approvals[1],approvals[0]]);
      await stateRead;
      await page.waitForFunction(() => document.querySelectorAll('.queue-row').length === 3);
      assert.deepEqual(await page.$$eval('.queue-row',rows=>rows.map(row=>(row.querySelector('.mono') ?? row.querySelector('.queue-summary')).textContent)),['echo A','Bash echo B','Bash echo oldest']);
      await page.keyboard.press('y');
      await resolved([allow('apA')]);
    });
    await scenario('a long request on a short viewport keeps its title, actions and later requests visible', async page => {
      await page.setViewport({width:1100,height:500,hasTouch:true});
      await page.keyboard.press('a');
      for (const approval of approvals) await push(page,{type:'approval',approval:{...approval,status:'allowed'}});
      await push(page, {type:'approval',approval:{...approval('apLong','t0','','2026-01-01T00:00:00Z'),tool_name:'desk_request',input:{to:'테스트 동료',description:Array.from({length:30}, (_, i) => `${i + 1}. 확인할 요청 본문입니다. 충분히 긴 설명을 읽고 처리합니다.`).join('\n\n')}}});
      for (let i = 0; i < 12; i++) await push(page, {type:'approval',approval:approval(`apShortViewport${i}`,'t9',`echo later ${i}`,`2026-03-${String(i + 1).padStart(2,'0')}T00:00:00Z`)});
      await page.waitForFunction(() => document.querySelectorAll('.queue-row').length === 13);
      await page.waitForSelector('.queue-row.detail .request-message');
      assert.equal(await firstVisible(page), true);
      assert.equal(await page.$eval('.queue-list', el => el.clientHeight > 0 && el.scrollHeight > el.clientHeight), true);
      for (const selector of ['.queue-head','.queue-row.detail .where','.queue-row.detail .acts']) {
        assert.equal(await page.$eval(selector, el => {
          const rect = el.getBoundingClientRect(), panel = document.querySelector('.queue').getBoundingClientRect();
          return rect.top >= Math.max(0,panel.top) && rect.bottom <= Math.min(innerHeight,panel.bottom);
        }), true, `${selector} must remain visible in the short viewport`);
      }
      await resolved([]);
    });
    await scenario('rapid approvals stay locked and the 450ms guard starts at the response, before head replacement', async page => {
      await page.keyboard.press('a');
      await freezeClock(page);
      const twice = () => page.evaluate(() => {
        for (let i = 0; i < 2; i++) window.dispatchEvent(new KeyboardEvent('keydown', {key:'y',bubbles:true,cancelable:true}));
      });
      await twice();
      await resolved([allow('apA')]);
      await afterResponse(page);
      await twice();
      await resolved([allow('apA')]);
      await push(page, {type:'approval',approval:{...approvals[0],status:'allowed'}});
      await page.waitForFunction(() => document.querySelector('.queue-row.detail .mono')?.textContent === 'echo B');
      await twice();
      await resolved([allow('apA'),allow('apB')]);
    });
    for (const key of ['y','n']) await scenario(`a response blocks ${key} on the new first request until exactly 450ms`, async page => {
      await page.keyboard.press('a');
      await freezeClock(page);
      await page.keyboard.press('y');
      await resolved([allow('apA')]);
      await advanceClock(page,200);
      await push(page,{type:'approval',approval:{...approvals[0],status:'allowed'}});
      await page.waitForFunction(()=>document.querySelector('.queue-row.detail .mono')?.textContent==='echo B');
      for (const elapsed of [0,249]) {
        await advanceClock(page,elapsed);
        await page.keyboard.press(key);
        assert.equal(await page.$(denyDialog),null);
        await resolved([allow('apA')]);
      }
      await advanceClock(page,1);
      await page.keyboard.press(key);
      if (key==='n') { await page.waitForSelector(denyDialog); await page.click(`${denyDialog} .danger`); }
      await resolved([allow('apA'),key==='y'?allow('apB'):deny('apB')]);
    });
    for (const status of [500,409]) await scenario(`a failed HTTP ${status} approval immediately allows an explicit retry`, async page => {
      failNextApproval = {path:'/api/approvals/apA',status};
      await page.keyboard.press('a');
      await freezeClock(page);
      await page.keyboard.press('y');
      await page.waitForFunction(() => document.querySelector('.toast')?.textContent === 'fixture approval failure');
      await resolved([allow('apA')]);
      await page.keyboard.press('y');
      await resolved([allow('apA'),allow('apA')]);
      await afterResponse(page);
      await page.keyboard.press('y');
      await resolved([allow('apA'),allow('apA')]);
    });
    await scenario('a shared approval accepted with HTTP 202 stays locked beyond the response guard', async page => {
      acceptNextApproval = '/api/approvals/apA';
      await page.keyboard.press('a');
      await freezeClock(page);
      const accepted=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/approvals/apA');
      await page.keyboard.press('y');
      assert.equal((await accepted).status(),202);
      await resolved([allow('apA')]);
      await afterResponse(page);
      for (const key of ['y','n']) await page.keyboard.press(key);
      assert.equal(await page.$(denyDialog),null);
      await page.click(`${row(0)} .yes`);
      await advanceClock(page,1000);
      await page.keyboard.press('y');
      await resolved([allow('apA')]);
    });
    for (const queueMode of [false,true]) for (const button of ['yes','no']) await scenario(`the first-row ${button} button shares the response guard with queue mode ${queueMode ? 'on' : 'off'}`, async page => {
      await fillQueue(page);
      if (queueMode) await page.keyboard.press('a');
      await freezeClock(page);
      const first = await page.$(`${row(0)} .yes`), bounds = await first.boundingBox();
      const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
      await page.mouse.click(x,y);
      await resolved([allow('apA')]);
      await advanceClock(page,200);
      await push(page, {type:'approval',approval:{...approvals[0],status:'allowed'}});
      await page.waitForFunction(() => document.querySelector('.queue-row.detail .mono')?.textContent === 'echo B');
      assert.equal(await page.$('.queue.focused') !== null, queueMode);
      if (button === 'yes') {
        assert.equal(await page.evaluate(({x,y}) => !!document.elementFromPoint(x,y)?.closest('.queue-row.detail .yes'), {x,y}), true);
        await page.mouse.click(x,y);
      } else await page.click(`${row(0)} .no`);
      assert.equal(await page.$(denyDialog),null);
      await resolved([allow('apA')]);
      await advanceClock(page,249);
      await page.click(`${row(0)} .${button}`);
      assert.equal(await page.$(denyDialog),null);
      await resolved([allow('apA')]);
      await advanceClock(page,1);
      await page.click(`${row(0)} .${button}`);
      if (button === 'no') { await page.waitForSelector(denyDialog); await page.click(`${denyDialog} .danger`); }
      await resolved([allow('apA'),button==='yes'?allow('apB'):deny('apB')]);
    });
    await scenario('double clicking a compact approval button submits exactly one explicit request', async page => {
      await freezeClock(page);
      await page.click(`${row(1)} .yes`,{count:2});
      await resolved([allow('apB')]);
      assert.equal(await page.$('.thread'),null);
      assert.equal(await page.$('.queue.focused'),null);
    });
    for (const button of ['yes','no']) await scenario(`a compact-row ${button} action cannot spill to the row replacing its coordinates`, async page => {
      await freezeClock(page);
      const third=approval('apC','t0','echo C','2026-01-04T00:00:00Z');
      await push(page,{type:'approval',approval:third});
      await page.waitForFunction(()=>document.querySelectorAll('.queue-row').length===3);
      const bounds=await (await page.$(`${row(1)} .${button}`)).boundingBox();
      const x=bounds.x+bounds.width/2,y=bounds.y+bounds.height/2;
      await page.mouse.click(x,y);
      if(button==='no') { await page.waitForSelector(denyDialog); await page.click(`${denyDialog} .danger`); }
      const expected=[button==='yes'?allow('apB'):deny('apB')];
      await resolved(expected);
      await push(page,{type:'approval',approval:{...approvals[1],status:button==='yes'?'allowed':'denied'}});
      await page.waitForFunction(()=>document.querySelectorAll('.queue-row').length===2);
      // The second physical click of a double-click may land on the next row.
      await page.mouse.move(x,y);
      await page.mouse.down({clickCount:2});
      await page.mouse.up({clickCount:2});
      assert.equal(await page.$(denyDialog),null);
      assert.equal(await page.$('.thread'),null);
      await resolved(expected);
      await advanceClock(page,449);
      await page.click(`${row(1)} .${button}`);
      assert.equal(await page.$(denyDialog),null);
      await resolved(expected);
      await advanceClock(page,1);
      await page.click(`${row(1)} .${button}`);
      if(button==='no') { await page.waitForSelector(denyDialog); await page.click(`${denyDialog} .danger`); }
      await resolved([...expected,button==='yes'?allow('apC'):deny('apC')]);
    });
    for (const button of ['yes','no']) await scenario(`the guard survives an empty queue before B arrives and blocks its ${button} action`, async page => {
      await page.keyboard.press('a');
      await push(page,{type:'approval',approval:{...approvals[1],status:'allowed'}});
      await page.waitForFunction(()=>document.querySelectorAll('.queue-row').length===1);
      await freezeClock(page);
      await page.keyboard.press('y');
      await resolved([allow('apA')]);
      await push(page,{type:'approval',approval:{...approvals[0],status:'allowed'}});
      await page.waitForSelector('.queue-row',{hidden:true});
      const fresh=approval('apFreshB','t9','echo fresh B','2025-01-01T00:00:00Z');
      await push(page,{type:'approval',approval:fresh});
      await page.waitForFunction(()=>document.querySelector('.queue-row.detail .mono')?.textContent==='echo fresh B');
      await page.click(`${row(0)} .${button}`);
      assert.equal(await page.$(denyDialog),null);
      await resolved([allow('apA')]);
      await afterResponse(page);
      await page.click(`${row(0)} .${button}`);
      if(button==='no') { await page.waitForSelector(denyDialog); await page.click(`${denyDialog} .danger`); }
      await resolved([allow('apA'),button==='yes'?allow('apFreshB'):deny('apFreshB')]);
    });
    await scenario('a stale denial dialog never submits for a settled request or its replacement', async page => {
      await page.keyboard.press('a');
      await page.keyboard.press('n');
      await page.waitForSelector(denyDialog);
      await page.type(`${denyDialog} textarea`,'지나간 요청');
      await push(page,{type:'approval',approval:{...approvals[0],status:'allowed'}});
      await page.waitForFunction(()=>document.querySelector('.queue-row.detail .mono')?.textContent==='echo B');
      await page.click(`${denyDialog} .danger`);
      const warning = await page.waitForSelector(`${denyDialog} [role=alert]`);
      assert.match(await warning.evaluate(el => el.textContent), /이미 처리되었거나 종료된 요청/);
      assert.equal(await page.$eval(`${denyDialog} textarea`, el => el.value), '지나간 요청');
      await resolved([]);
      await closeDialog(page,denyDialog,'Escape');
      await page.click(`${row(0)} .yes`);
      await resolved([allow('apB')]);
    });
    for (const key of ['s','r','o','Space']) await scenario(`queue mode consumes ${key} without changing or commanding the selected deck post`, async page => {
      const selected = () => page.$eval('.post.selected', el => ({id:el.dataset.post,classes:el.className,height:el.getBoundingClientRect().height}));
      const before = await selected();
      await page.keyboard.press('a');
      await page.keyboard.press(key);
      await resolved([]);
      await active(page);
      assert.equal(await page.$('.reply-box'), null);
      assert.deepEqual(await selected(), before);
    });
    for (const pending of [true, false, 'workspace', 'failed']) await t.test(`native queue navigation waits for initial state (pending=${pending})`, async () => {
      mutations.length = 0;
      snapshotApprovals = pending === true ? approvals : [];
      const context = await browser.createBrowserContext();
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        if (pending === 'workspace') await page.setExtraHTTPHeaders({'x-desk-workspace':'1'});
        await page.evaluateOnNewDocument((workspace, fail) => {
          const fetch = window.fetch.bind(window);
          const gate = Promise.withResolvers();
          window.fetch = async (input, init) => {
            if (fail && String(input).includes('/api/workspaces/ssh-requests')) return new Response(null,{status:500});
            if (String(input).includes(workspace ? '/api/workspaces/ssh-requests' : '/api/state')) await gate.promise;
            return fetch(input, init);
          };
          window.__AGENT_DESK_WINDOWS__ = {
            sync: async () => {
              window.dispatchEvent(new CustomEvent('desk-main-open', {detail:{queue:true}}));
              if (!workspace) gate.resolve();
              else window.releaseWorkspace = gate.resolve;
            }
          };
        }, pending === 'workspace', pending === 'failed');
        await page.goto(`http://127.0.0.1:${server.address().port}`);
        if (pending === 'workspace') {
          await page.waitForSelector('.post');
          await page.evaluate(() => window.releaseWorkspace());
          await active(page);
          await page.waitForSelector('.queue-row.workspace');
        } else if (pending === 'failed') {
          await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('목록을 확인하지 못했습니다'));
          await leftQueue(page);
        } else if (pending) {
          await active(page);
          // The key pressed twice in a thread's own window must not decide the first request here.
          await page.keyboard.press('y');
          await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('응답 대기를 방금 열었습니다. 잠시 뒤 다시 눌러 주세요'));
          await resolved([]);
          await new Promise(done => setTimeout(done, 500));
          await page.keyboard.press('y');
          await resolved([allow('apA')]);
        } else {
          await page.waitForFunction(() => document.querySelector('.toast')?.textContent === '응답 대기가 없습니다.');
          await push(page,{type:'approval',approval:approvals[0]});
          await page.waitForSelector('.queue-row');
          await leftQueue(page);
        }
      } finally { snapshotApprovals = approvals; mutations.length = 0; await context.close(); }
    });
    for (const dialog of [false,true]) await scenario(`empty queue restores thread focus without taking it from a dialog (dialog=${dialog})`, async page => {
      await page.keyboard.press('Enter');
      await page.waitForSelector('.thread-feed .post.selected');
      await page.focus('.thread-feed');
      const selected = () => page.$eval('.thread-feed .post.selected', el => el.dataset.post);
      const before = await selected();
      await page.keyboard.press('a');
      await page.waitForSelector('.queue-row.detail:focus');
      const draft = denyDialog + ' textarea';
      if (dialog) {
        await page.keyboard.press('n');
        await page.waitForSelector(draft);
        await page.type(draft, '거절 초안');
      }
      for (const item of approvals) await push(page,{type:'approval',approval:{...item,status:'allowed'}});
      await page.waitForSelector('.attn .wait:disabled');
      await leftQueue(page);
      const focus = dialog ? draft : '.thread-feed';
      assert.ok(await page.$(focus + ':focus'));
      await push(page,{type:'approval',approval:approvals[0]});
      await page.waitForSelector('.queue-row');
      assert.ok(await page.$(focus + ':focus'));
      assert.equal(await selected(),before);
      if (dialog) assert.equal(await page.$eval(draft, el => el.value),'거절 초안');
      else {
        await page.keyboard.press('k');
        await page.waitForFunction(id => {
          const next = document.querySelector('.thread-feed .post.selected')?.dataset.post;
          return next && next !== id;
        }, {}, before);
      }
      await resolved([]);
    });
    await scenario('the last removal restores the selected deck post and new arrivals do not reclaim focus', async page => {
      const selected = () => page.$eval('.post.selected', el => el.dataset.post);
      const original = await selected();
      await page.keyboard.press('a');
      await active(page);
      await push(page,{type:'approval',approval:{...approvals[0],status:'allowed'}});
      await page.waitForFunction(()=>document.querySelectorAll('.queue-row').length===1);
      await active(page);
      await push(page,{type:'approval',approval:{...approvals[1],status:'allowed'}});
      await page.waitForSelector('.attn .wait:disabled');
      await leftQueue(page);
      assert.equal(await selected(),original);
      for (const item of approvals) await push(page,{type:'approval',approval:item});
      await page.waitForFunction(()=>document.querySelectorAll('.queue-row').length===2);
      await leftQueue(page);
      await page.keyboard.press('y');
      await resolved([allow('apB')]);
    });
    await scenario('automatic return protects deck y/n for the remainder of 450ms', async page => {
      await page.keyboard.press('a');
      await push(page,{type:'approval',approval:{...approvals[1],status:'allowed'}});
      await page.waitForFunction(()=>document.querySelectorAll('.queue-row').length===1);
      await freezeClock(page);
      await page.keyboard.press('y');
      await resolved([allow('apA')]);
      await advanceClock(page,100);
      await push(page,{type:'approval',approval:{...approvals[0],status:'allowed'}});
      await page.waitForSelector('.attn .wait:disabled');
      const fresh=approval('apFreshB','t9','echo fresh B','2026-02-01T00:00:00Z');
      await push(page,{type:'approval',approval:fresh});
      await page.waitForSelector('.queue-row');
      await leftQueue(page);
      await advanceClock(page,349);
      await page.keyboard.press('n');
      assert.equal(await page.$(denyDialog),null);
      await page.keyboard.press('y');
      await resolved([allow('apA')]);
      await advanceClock(page,1);
      await page.keyboard.press('y');
      await resolved([allow('apA'),allow('apFreshB')]);
    });
    for (const open of ['Enter','mouse']) for (const close of ['Escape','close-button']) {
      await scenario(`${open} opens the oldest connection request; ${close} restores deck B`, async page => {
        if (open === 'mouse') await page.click(`${row(0)} .yes`);
        else { await page.keyboard.press('a'); await page.keyboard.press('j'); await page.keyboard.press(open); }
        await page.waitForSelector(connectionDialog);
        await resolved([]);
        await closeDialog(page, connectionDialog, close);
        await leftQueue(page);
        await page.keyboard.press('y');
        await resolved([allow('apB')]);
      }, true);
    }
    for (const approve of [true,false]) await scenario(`connection management sends its explicit ${approve ? 'approval' : 'denial'} to the connection API`, async page => {
      await page.keyboard.press('a');
      for (const key of ['y','n']) { await page.keyboard.press(key); await resolved([]); assert.equal(await page.$(connectionDialog),null); }
      await page.keyboard.press('Enter');
      await page.waitForSelector(connectionDialog);
      await page.$eval(connectionDialog, (dialog, text) => [...dialog.querySelectorAll('.field-group button')].find(button => button.textContent === text).click(), approve ? '승인' : '거절');
      await resolved([{path:'/api/workspaces/w1/ssh-requests/r1',body:{approve}}]);
    }, true);
  } finally {
    for (const stream of streams) stream.end();
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
