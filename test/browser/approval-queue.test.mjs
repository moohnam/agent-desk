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
  const approval = (id, task_id, command, created_at) => ({ id, task_id, session_id: `s${task_id}`, tool_name: 'Bash', input: { command }, status: 'pending', created_at });
  const approvals = [approval('apA', 't2', 'echo A', '2026-01-02T00:00:00Z'), approval('apB', 't9', 'echo B', '2026-01-03T00:00:00Z')];
  const request = { id: 'r1', linkId: 'w1', workspaceName: '공유 러너', name: 'hub-x', ownerName: 'kim', fingerprint: 'SHA256:x', created_at: '2026-01-01T00:00:00Z' };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    if (path === '/api/streams') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"source":"","connected":true}\n\n');
      streams.add(res); req.on('close', () => streams.delete(res));
      return;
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
        if (path === failNextApproval) {
          failNextApproval = null;
          res.writeHead(503, {'content-type':'application/json'}).end(JSON.stringify({error:'fixture approval failure'}));
          return;
        }
      }
      let body = data(url) ?? [];
      if (path === '/api/state') body = { ...body, tasks: body.tasks.map(task => ({ ...task, source: 'app', ...(task.id === 't2' ? {runner_id:'remote-1'} : {}) })), approvals };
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
      const context = await browser.createBrowserContext();
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        await page.setViewport({ width: 1600, height: 900, hasTouch:true });
        if (workspace) await page.setExtraHTTPHeaders({'x-desk-workspace':'1'});
        await page.goto(`http://127.0.0.1:${server.address().port}`);
        await page.waitForSelector('.queue-row');
        await page.keyboard.press('k');
        await page.waitForFunction(() => Number(document.querySelector('.post.selected')?.getAttribute('data-post')) >= 217);
        await exercise(page);
      } finally { failNextApproval = null; await context.close(); }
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
    const afterFirstChange = page => advanceClock(page, 450);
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
      await page.select('select[aria-label="실행 위치 필터"]','local');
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
    for (const key of ['y','n','Enter']) await scenario(`an older SSE arrival takes real focus from a row button before ${key}`, async page => {
      await page.keyboard.press('a'); await page.keyboard.press('Tab');
      await page.waitForSelector(`${row(0)} .yes:focus`);
      await freezeClock(page);
      await push(page,{type:'approval',approval:approval('apOlder','t0','echo oldest','2026-01-01T00:00:00Z')});
      await page.waitForFunction(()=>document.querySelector('.queue-row.detail .mono')?.textContent==='echo oldest');
      await page.waitForSelector('.queue-row.detail:focus');
      assert.equal(await firstVisible(page), true);
      await page.keyboard.press(key);
      if (key === 'n') {
        assert.equal(await page.$(denyDialog), null);
        await resolved([]);
        await afterFirstChange(page);
        await page.keyboard.press(key);
        await page.waitForSelector(denyDialog);
        await page.click(`${denyDialog} .danger`);
        await resolved([deny('apOlder')]);
      } else {
        if (key === 'Enter') {
          await page.waitForSelector('.thread[data-task="t0"] [data-post]');
          await resolved([]);
          await page.click('.thread[data-task="t0"] [data-post]');
          await page.keyboard.press('y');
        } else {
          await resolved([]);
          await afterFirstChange(page);
          await page.keyboard.press(key);
        }
        await resolved([allow('apOlder')]);
      }
    });
    await scenario('wheel scrolling later requests and an older SSE arrival keep the real first request visible', async page => {
      await page.keyboard.press('a');
      await fillQueue(page);
      const list = await page.$('.queue-list'), bounds = await list.boundingBox();
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await page.mouse.wheel({deltaY:900});
      await page.waitForFunction(() => document.querySelector('.queue-list').scrollTop > 0);
      assert.equal(await firstVisible(page), true, 'the first request must remain inside the visible panel after a real wheel event');
      await freezeClock(page);
      await push(page, {type:'approval',approval:approval('apOlder','t0','echo oldest','2026-01-01T00:00:00Z')});
      await page.waitForFunction(() => document.querySelector('.queue-row.detail .mono')?.textContent === 'echo oldest');
      assert.equal(await firstVisible(page), true, 'the replacement first request must be visible without another click');
      await page.keyboard.press('y');
      await resolved([]);
      await afterFirstChange(page);
      await page.keyboard.press('y');
      await resolved([allow('apOlder')]);
    });
    await scenario('a long request on a short viewport keeps its title, actions and later requests visible', async page => {
      await page.setViewport({width:1100,height:500,hasTouch:true});
      await page.keyboard.press('a');
      await push(page, {type:'approval',approval:{...approval('apLong','t0','','2026-01-01T00:00:00Z'),tool_name:'desk_request',input:{to:'테스트 동료',description:Array.from({length:30}, (_, i) => `${i + 1}. 확인할 요청 본문입니다. 충분히 긴 설명을 읽고 처리합니다.`).join('\n\n')}}});
      for (let i = 0; i < 12; i++) await push(page, {type:'approval',approval:approval(`apShortViewport${i}`,'t9',`echo later ${i}`,`2026-03-${String(i + 1).padStart(2,'0')}T00:00:00Z`)});
      await page.waitForFunction(() => document.querySelectorAll('.queue-row').length === 15);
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
    await scenario('rapid approvals cannot submit the same id twice or spill into a newly first request', async page => {
      await page.keyboard.press('a');
      const twice = () => page.evaluate(() => {
        for (let i = 0; i < 2; i++) window.dispatchEvent(new KeyboardEvent('keydown', {key:'y',bubbles:true,cancelable:true}));
      });
      await twice();
      await resolved([allow('apA')]);
      // A successful HTTP response is not the authoritative removal event. Its id
      // stays locked while the server still exposes the pending request.
      await twice();
      await resolved([allow('apA')]);
      await freezeClock(page);
      await push(page, {type:'approval',approval:{...approvals[0],status:'allowed'}});
      await page.waitForFunction(() => document.querySelector('.queue-row.detail .mono')?.textContent === 'echo B');
      await twice();
      await page.keyboard.press('n');
      assert.equal(await page.$(denyDialog), null);
      await resolved([allow('apA')]);
      await advanceClock(page, 449);
      await twice();
      await resolved([allow('apA')]);
      await advanceClock(page, 1);
      await twice();
      await resolved([allow('apA'),allow('apB')]);
    });
    await scenario('a failed approval unlocks its id for an explicit retry while success stays locked', async page => {
      failNextApproval = '/api/approvals/apA';
      await page.keyboard.press('a');
      await page.keyboard.press('y');
      await page.waitForFunction(() => document.querySelector('.toast')?.textContent === 'fixture approval failure');
      await resolved([allow('apA')]);
      await page.keyboard.press('y');
      await resolved([allow('apA'),allow('apA')]);
      await page.keyboard.press('y');
      await resolved([allow('apA'),allow('apA')]);
    });
    for (const queueMode of [false,true]) await scenario(`the same mouse coordinates cannot approve the replacement first request with queue mode ${queueMode ? 'on' : 'off'}`, async page => {
      await fillQueue(page);
      if (queueMode) await page.keyboard.press('a');
      assert.equal(await page.$('.queue.focused') !== null, queueMode);
      await freezeClock(page);
      const button = await page.$(`${row(0)} .yes`), bounds = await button.boundingBox();
      const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
      await page.mouse.click(x,y);
      await resolved([allow('apA')]);
      await push(page, {type:'approval',approval:{...approvals[0],status:'allowed'}});
      await page.waitForFunction(() => document.querySelector('.queue-row.detail .mono')?.textContent === 'echo B');
      assert.equal(await page.$('.queue.focused') !== null, queueMode);
      assert.equal(await page.evaluate(({x,y}) => !!document.elementFromPoint(x,y)?.closest('.queue-row.detail .yes'), {x,y}), true);
      await advanceClock(page,200);
      await page.mouse.click(x,y);
      await resolved([allow('apA')]);
      await advanceClock(page,250);
      await page.mouse.click(x,y);
      await resolved([allow('apA'),allow('apB')]);
    });
    await scenario('a first-row replacement guard leaves explicit compact-row actions available', async page => {
      await page.keyboard.press('a');
      await freezeClock(page);
      await push(page, {type:'approval',approval:approval('apOlder','t0','echo oldest','2026-01-01T00:00:00Z')});
      await page.waitForFunction(() => document.querySelector('.queue-row.detail .mono')?.textContent === 'echo oldest');
      await page.click(`${row(2)} .yes`);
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
    for (const exit of ['a','chip']) await scenario(`an emptied active queue can be closed with ${exit}, then its chip is disabled`, async page => {
      await page.keyboard.press('a');
      for (const id of ['apA','apB']) await push(page,{type:'approval',approval:{id,task_id:id==='apA'?'t2':'t9',status:'allowed'}});
      await page.waitForSelector('.queue-row',{hidden:true});
      await active(page);
      assert.equal(await page.$eval('.attn .wait',el=>el.disabled),false);
      if (exit === 'chip') await page.click('.attn .wait'); else await page.keyboard.press(exit);
      await page.waitForSelector('.queue-dock',{hidden:true});
      await page.waitForSelector('.attn .wait:disabled');
      await resolved([]);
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
