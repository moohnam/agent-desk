import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

// Exercise the built App: the selected deck post belongs to A, while the queue
// can select B or the connection request. Assert the request actually sent.
test('response queue keeps mouse, keyboard and modal actions on their intended target', { timeout: 180000 }, async t => {
  const data = interactionData(24, 'short');
  const dist = resolve(import.meta.dirname, '../../web/dist');
  const mutations = [];
  const streams = new Set();
  const approval = (id, task_id, command, created_at) => ({ id, task_id, session_id: `s${task_id}`, tool_name: 'Bash', input: { command }, status: 'pending', created_at });
  const approvals = [approval('apA', 't9', 'echo A', '2026-01-02T00:00:00Z'), approval('apB', 't2', 'echo B', '2026-01-03T00:00:00Z')];
  const request = { id: 'r1', linkId: 'w1', workspaceName: '공유 러너', name: 'hub-x', ownerName: 'kim', fingerprint: 'SHA256:x', created_at: '2026-01-01T00:00:00Z' };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    if (path === '/api/streams') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"source":"","connected":true}\n\n');
      streams.add(res); req.on('close', () => streams.delete(res));
      return;
    }
    if (path.startsWith('/api/')) {
      if (req.method === 'POST') mutations.push(path);
      let body = data(url) ?? [];
      if (path === '/api/state') body = { ...body, tasks: body.tasks.map(task => ({ ...task, source: 'app' })), approvals };
      if (path === '/api/workspaces/ssh-requests') body = [request];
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
    const scenario = async (name, exercise) => t.test(name, async () => {
      mutations.length = 0;
      const context = await browser.createBrowserContext();
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(15000);
        await page.setViewport({ width: 1600, height: 900 });
        await page.goto(`http://127.0.0.1:${server.address().port}`);
        await page.waitForSelector('.queue-row');
        await page.keyboard.press('k');
        // The newest task is t9; selecting one of its posts gives the deck A.
        await page.waitForFunction(() => Number(document.querySelector('.post.selected')?.getAttribute('data-post')) >= 217);
        await exercise(page);
      } finally { await context.close(); }
    });
    const selected = (page, text) => page.waitForFunction(text => document.querySelector('.queue-row.selected .tool')?.textContent.includes(text), {}, text);
    const selectB = async page => {
      await page.keyboard.press('a'); await selected(page, 'hub-x');
      await page.keyboard.press('j'); await selected(page, 'echo A');
      await page.keyboard.press('j'); await selected(page, 'echo B');
    };
    const resolved = async (page, expected) => {
      await page.waitForFunction(() => document.querySelector('.post.selected'));
      for (let attempt = 0; attempt < 100 && mutations.length < expected.length; attempt++) await new Promise(r => setTimeout(r, 10));
      assert.deepEqual(mutations, expected);
    };
    const leftQueue = page => page.waitForFunction(() => !document.querySelector('.queue.focused') && !document.activeElement?.closest('.queue-dock'));

    await scenario('keyboard y resolves B while the deck still selects A', async page => {
      await selectB(page);
      await page.keyboard.press('y');
      await resolved(page, ['/api/approvals/apB']);
    });
    await scenario('closing a denial dialog preserves the selected queue B target', async page => {
      await selectB(page);
      await page.keyboard.press('n');
      await page.waitForSelector('[role="dialog"][aria-label="거절 사유"]');
      await page.keyboard.press('Escape');
      await page.waitForSelector('[role="dialog"]', { hidden: true });
      await selected(page, 'echo B');
      await page.keyboard.press('y');
      await resolved(page, ['/api/approvals/apB']);
    });
    await scenario('mouse approval resolves B and leaves the next y on deck A', async page => {
      await page.click('.queue-row[data-queue-index="2"] .yes');
      await leftQueue(page);
      await resolved(page, ['/api/approvals/apB']);
      await page.keyboard.press('y');
      await resolved(page, ['/api/approvals/apB', '/api/approvals/apA']);
    });
    await scenario('Tab to a row button selects its B target', async page => {
      await selectB(page);
      await page.keyboard.press('Escape'); await leftQueue(page);
      await page.keyboard.press('Tab');
      await page.waitForFunction(() => document.activeElement?.matches('.queue-row[data-queue-index="2"] .yes'));
      await selected(page, 'echo B');
      await page.keyboard.press('y');
      await resolved(page, ['/api/approvals/apB']);
    });
    for (const key of ['Escape', 'q', 'a']) await scenario(`${key} releases a focused queue button before deck y`, async page => {
      await selectB(page);
      await page.keyboard.press('Tab');
      await page.waitForFunction(() => document.activeElement?.matches('.queue-row[data-queue-index="2"] .yes'));
      await page.keyboard.press(key); await leftQueue(page);
      await page.keyboard.press('y');
      await resolved(page, ['/api/approvals/apA']);
    });
    for (const open of ['keyboard-row', 'keyboard-button', 'mouse-button']) {
      for (const close of ['Escape', 'close-button']) await scenario(`${open} connection dialog closed by ${close} keeps deck y`, async page => {
        if (open === 'mouse-button') await page.click('.queue-row[data-queue-index="0"] .yes');
        else {
          await page.keyboard.press('a'); await selected(page, 'hub-x');
          if (open === 'keyboard-button') {
            await page.keyboard.press('Tab');
            await page.waitForFunction(() => document.activeElement?.matches('.queue-row[data-queue-index="0"] .yes'));
          }
          await page.keyboard.press('Enter');
        }
        await page.waitForSelector('[role="dialog"][aria-label="공유 러너 허브 승인"]');
        if (close === 'Escape') await page.keyboard.press('Escape');
        else await page.click('[role="dialog"] button[aria-label="닫기"]');
        await page.waitForSelector('[role="dialog"]', { hidden: true });
        await leftQueue(page);
        await page.keyboard.press('y');
        await resolved(page, ['/api/approvals/apA']);
      });
    }
  } finally {
    for (const stream of streams) stream.end();
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
