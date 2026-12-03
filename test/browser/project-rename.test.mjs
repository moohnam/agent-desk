import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

test('project menu renames, retains rejected input, synchronizes another window and survives reload', { timeout: 30000 }, async () => {
  const data = interactionData(2, 'short'), dist = resolve(import.meta.dirname, '../../web/dist');
  const state = data(new URL('http://x/api/state')), project = state.projects[0];
  const streams = new Set();
  const writes = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/streams') {
      streams.add(res); res.on('close', () => streams.delete(res));
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: {"source":"","connected":true}\n\n'); return;
    }
    if (url.pathname.startsWith('/api/')) {
      let body = data(url) ?? [];
      if (url.pathname === '/api/updates') body = { ...body, targets: [] };
      if (url.pathname === '/api/projects/p' && req.method === 'PATCH') {
        let text = ''; for await (const chunk of req) text += chunk;
        const input = JSON.parse(text); writes.push(input);
        if (input.name === 'taken') { res.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ error: '이미 사용 중인 프로젝트 이름입니다' })); return; }
        project.name = input.name;
        for (const task of state.tasks) task.project_name = project.name;
        body = project;
        for (const stream of streams) stream.write(`data: ${JSON.stringify({ source: '', message: { type: 'project', project } })}\n\n`);
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body)); return;
    }
    try {
      const file = resolve(dist, url.pathname === '/' ? 'index.html' : '.' + url.pathname);
      if (!file.startsWith(dist + sep)) throw Error();
      res.writeHead(200, { 'content-type': { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[extname(file)] ?? 'application/octet-stream' }).end(await readFile(file));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); let browser;
  try {
    browser = await puppeteer.launch({ executablePath: process.env.CHROME_BIN ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'), headless: true, pipe: true, args: ['--disable-background-networking'] });
    const pages = await Promise.all([browser.newPage(), browser.newPage()]);
    for (const page of pages) {
      page.on('pageerror', error => { throw error; }); await page.bringToFront(); page.setDefaultTimeout(5000); await page.setViewport({ width: 1440, height: 1000 });
      await page.goto(`http://127.0.0.1:${server.address().port}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[aria-label="컬럼 메뉴"]'); await page.keyboard.press('F2');
      await page.waitForFunction(() => [...document.querySelectorAll('h2')].some(e => e.textContent.includes('측정')), { polling: 50 });
    }
    const [page, other] = pages;
    await page.bringToFront(); await page.click('[aria-label="컬럼 메뉴"]');
    await page.$$eval('.menu button', buttons => buttons.find(b => b.textContent === '프로젝트 이름 바꾸기').click());
    const field = '[aria-label="프로젝트 이름"]';
    await page.waitForSelector(field);
    await page.focus(field); await page.keyboard.down(process.platform === 'darwin' ? 'Meta' : 'Control'); await page.keyboard.press('a'); await page.keyboard.up(process.platform === 'darwin' ? 'Meta' : 'Control'); await page.keyboard.type('taken'); await page.keyboard.press('Enter');
    await page.waitForSelector('[role="alert"]');
    assert.equal(await page.$eval(field, e => e.value), 'taken');
    await page.focus(field); await page.keyboard.down(process.platform === 'darwin' ? 'Meta' : 'Control'); await page.keyboard.press('a'); await page.keyboard.up(process.platform === 'darwin' ? 'Meta' : 'Control'); await page.keyboard.type('새이름'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('[aria-label="프로젝트 이름"]'), { polling: 50 });
    for (const view of pages) await view.waitForFunction(() => [...document.querySelectorAll('h2')].some(e => e.textContent.includes('새이름')), { polling: 50 });
    await other.reload({ waitUntil: 'domcontentloaded' });
    await other.waitForFunction(() => [...document.querySelectorAll('h2')].some(e => e.textContent.includes('새이름')), { polling: 50 });
    assert.deepEqual(writes, [{ name: 'taken' }, { name: '새이름' }]);
    assert.equal(project.root_path, '/benchmark');
  } finally { await browser?.close(); server.closeAllConnections(); await new Promise(r => server.close(r)); }
});
