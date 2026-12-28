// What sits beside each other on a phone may not cover or cut its neighbour: the counts of the top bar, the reply box.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

const dist = resolve(import.meta.dirname, '../../web/dist');
let browser, server, waiting = 2, busy = 2;
before(async () => {
  const data = interactionData(24, 'short');
  server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/streams') { res.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: {"source":"","connected":true}\n\n'); return; }
    if (url.pathname.startsWith('/api/')) {
      let body = data(url) ?? [];
      if (url.pathname === '/api/state') {
        const now = new Date().toISOString(), [first] = body.tasks;
        const more = (status, at) => Array.from({ length: busy }, (_, i) => ({ ...first, id: `${status}${at}${i}`, seq: 100 + i, source: 'app', status, updated_at: at, last_event: { ...first.last_event, ts: at } }));
        body = { ...body, client: { local: false }, tasks: [...body.tasks.map(t => ({ ...t, source: 'app' })), ...more('running', now), ...more('running', '2026-01-01T00:00:00Z'), ...more('error', now)],
          approvals: Array.from({ length: waiting }, (_, i) => ({ id: 'a' + i, task_id: 't9', session_id: 's9', tool_name: 'Bash', input: { command: 'npm test' }, status: 'pending', created_at: now, queue_order: i })) };
      }
      const thread = /^\/api\/tasks\/t(\d)\/events$/.exec(url.pathname);
      if (thread) body = { events: data.data[Number(thread[1])], more: false };
      if (url.pathname === '/api/code-view') body = { root: '/benchmark', head: 'a'.repeat(40), files: [{ path: 'a.ts', status: 'modified' }], path: 'a.ts', diff: '@@ -1 +1 @@\n-a\n+b\n', worktrees: [], commits: [], branches: [],
        opening: { version: 1, revision: '1', handle: 'h', mode: 'working', worktree: '/benchmark' } };
      if (url.pathname === '/api/prompt-templates') body = { revision: 'initial', items: [] };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body)); return;
    }
    try {
      const file = resolve(dist, url.pathname === '/' ? 'index.html' : '.' + url.pathname);
      if (!file.startsWith(dist + sep)) throw Error();
      res.writeHead(200, { 'content-type': { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[extname(file)] ?? 'application/octet-stream' }).end(await readFile(file));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  browser = await puppeteer.launch({ timeout: 45000, executablePath: process.env.CHROME_BIN ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'), headless: true, pipe: true, args: process.platform === 'linux' ? ['--no-sandbox'] : [] });
}, { timeout: 60000 });
after(async () => {
  const child = browser?.process();
  try { await browser?.close(); }
  finally {
    if (child && (child.exitCode !== null || child.signalCode !== null)) for (const stream of child.stdio) stream?.destroy();
    server?.closeAllConnections(); server?.close();
  }
});

async function open(t, viewport, theme = 'light') {
  const context = await browser.createBrowserContext(); t.after(() => context.close());
  const page = await context.newPage(); page.setDefaultTimeout(7000);
  page.on('pageerror', e => console.error(e.message)); await page.setViewport(viewport);
  await page.evaluateOnNewDocument(theme => {
    localStorage.setItem('agent-desk.theme', theme); localStorage.setItem('agent-desk.composeOpen', '0');
    localStorage.setItem('agent-desk.drafts.v1', JSON.stringify({ 'reply:t3': { taskId: 't3', value: { text: '쓰던 글' }, at: Date.now() } }));
  }, theme);
  await page.goto(`http://127.0.0.1:${server.address().port}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.post'); await page.waitForSelector('.queue-row.detail');
  return page;
}
const phone = (width, height = 844) => ({ width, height, isMobile: true, hasTouch: true });
const box = (page, selector) => page.$eval(selector, e => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
const apart = (a, b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
const thread = async page => {
  await page.click('.queue-row.detail [aria-label="스레드 열기"]'); await page.waitForSelector('.thread .reply-box textarea');
  await page.click('[aria-label="응답 대기 접기"]'); await page.waitForSelector('.queue-launcher');
};

for (const width of [360, 390, 430]) for (const count of [2, 24]) test(`${width}px 폰의 상단 막대는 ${count}개씩이어도 겹치거나 잘리지 않는다`, { timeout: 30000 }, async t => {
  waiting = busy = count;
  const page = await open(t, phone(width));
  await page.waitForFunction(n => document.querySelector('.attn .stall b')?.textContent === String(n), {}, count);
  const parts = await page.evaluate(() => [...document.querySelectorAll('.brand, .attn .chip > *, .top-actions > .btn')].filter(e => e.getClientRects().length).map(e => {
    const r = e.getBoundingClientRect(); return { name: e.parentElement.className + ' ' + (e.getAttribute('aria-label') ?? e.tagName), left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  }));
  assert.ok(parts.filter(p => p.name.startsWith('chip')).length >= 9);
  parts.forEach((a, i) => {
    assert.ok(a.left >= 0 && a.right <= width, `${a.name}: 화면 밖`);
    for (const b of parts.slice(i + 1)) assert.ok(apart(a, b), `${a.name} / ${b.name}`);
  });
  assert.ok(await page.$eval('.attn', e => e.scrollWidth <= e.clientWidth), '숨은 상태');
  const bar = await box(page, '.topbar');
  assert.ok(parts.every(p => p.bottom <= bar.bottom));
  assert.ok((await box(page, '.deck')).top >= bar.bottom);
});

test('폰의 스레드에서 접힌 응답 대기는 한 줄·여러 줄 입력란과 키보드가 올라온 화면에서도 입력란을 가리지 않는다', { timeout: 40000 }, async t => {
  waiting = busy = 2;
  const page = await open(t, phone(390));
  await thread(page);
  const clear = async (label, height) => {
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const reply = await box(page, '.reply-box'), launcher = await box(page, '.queue-launcher');
    assert.ok(apart(reply, launcher), label);
    assert.ok(launcher.bottom <= height && reply.top > 0, label + ': 화면 밖');
    for (const selector of ['.reply-box .attach', '.reply-box textarea', '.reply-box .reply-tools .primary'])
      assert.ok(await page.$eval(selector, e => { const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); }), `${label}: ${selector}`);
  };
  await clear('한 줄', 844);
  await page.setViewport(phone(390, 480)); await clear('키보드', 480);
  await page.type('.reply-box textarea', '첫 줄\n둘째 줄\n셋째 줄\n넷째 줄');
  await page.waitForSelector('.reply-box .multiline'); await clear('여러 줄과 키보드', 480);
  await page.setViewport(phone(390)); await clear('여러 줄', 844);
  // Opened, it lies over the screen as before; the feed keeps the folded one floating at its corner.
  await page.click('.queue-launcher'); await page.waitForSelector('.queue');
  assert.equal(await page.$eval('.queue-dock', e => getComputedStyle(e).position), 'fixed');
  await page.click('[aria-label="응답 대기 접기"]'); await page.click('[aria-label="스레드 닫기"]');
  await page.waitForSelector('.thread', { hidden: true });
  assert.equal(await page.$eval('.queue-dock', e => getComputedStyle(e).position), 'fixed');
});

for (const theme of ['light', 'dark']) test(`넓은 화면의 응답 대기는 왼쪽 아래에 그대로 있고 코드 뷰 머리말의 버튼은 모양이 같다 (${theme})`, { timeout: 30000 }, async t => {
  waiting = busy = 2;
  const page = await open(t, { width: 1280, height: 800 }, theme);
  await thread(page);
  const launcher = await box(page, '.queue-launcher');
  assert.deepEqual([launcher.left, launcher.bottom], [12, 788]);
  await page.click('[aria-label="코드뷰"]'); await page.waitForSelector('[aria-label="최근 작업 열기"]');
  await page.mouse.move(0, 0);
  const looks = await page.$$eval('.code-panel header button', all => all.map(e => { const s = getComputedStyle(e); return [s.borderTopWidth, s.backgroundColor, s.borderRadius, s.color].join(' '); }));
  assert.equal(looks.length, 4);
  assert.deepEqual([...new Set(looks)], [looks[0]]);
  assert.match(looks[0], /^0px rgba\(0, 0, 0, 0\)/);
});
