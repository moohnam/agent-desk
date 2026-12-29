// What sits beside each other on a phone may not cover or cut its neighbour: the counts of the top bar, the reply box.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

const dist = resolve(import.meta.dirname, '../../web/dist');
// `usual`: only running and waiting. Otherwise all but the drafts have a count, and one draft is kept.
let browser, stream, server, waiting = 2, busy = 2, usual = false;
const channel = { id: 'news', name: '새 소식', source: 'push', feed_url: null, enabled: true, created_at: '', updated_at: '', last_checked_at: null, last_success_at: null, last_error: null, next_poll_at: null, read_through_id: 0, latest_entry_id: 0, unread_count: 0, conversation_task_id: null };
before(async () => {
  const data = interactionData(24, 'short');
  server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/streams') { stream = res; res.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: {"source":"","connected":true}\n\n'); return; }
    if (url.pathname.startsWith('/api/')) {
      let body = data(url) ?? [];
      if (url.pathname === '/api/state') {
        const now = new Date().toISOString(), [first] = body.tasks;
        const more = (status, at) => Array.from({ length: busy }, (_, i) => ({ ...first, id: `${status}${at}${i}`, seq: 100 + i, source: 'app', status, updated_at: at, last_event: { ...first.last_event, ts: at } }));
        if (usual) body = { ...body, tasks: body.tasks.map(t => ({ ...t, status: 'done' })) };
        body = { ...body, channels: [channel], client: { local: false }, tasks: [...body.tasks.map(t => ({ ...t, source: 'app' })), ...more('running', now), ...usual ? [] : [...more('running', '2026-01-01T00:00:00Z'), ...more('error', now)]],
          approvals: Array.from({ length: waiting }, (_, i) => ({ id: 'a' + i, task_id: 't9', session_id: 's9', tool_name: 'Bash', input: { command: 'npm test' }, status: 'pending', created_at: now, queue_order: i })) };
      }
      const thread = /^\/api\/tasks\/t(\d)\/events$/.exec(url.pathname);
      if (thread) body = { events: data.data[Number(thread[1])], more: false };
      if (url.pathname === '/api/code-view') body = { root: '/benchmark', head: 'a'.repeat(40), files: [{ path: 'a.ts', status: 'modified' }], path: 'a.ts', diff: '@@ -1 +1 @@\n-a\n+b\n', worktrees: [], commits: [], branches: [],
        opening: { version: 1, revision: '1', handle: 'h', mode: 'working', worktree: '/benchmark' } };
      if (url.pathname === '/api/updates') body = { ...body, targets: [] };
      if (url.pathname === '/api/settings') body = { ...body, pi: { model: null, effort: null } };
      if (url.pathname === '/api/channels') body = [channel];
      if (url.pathname === '/api/channels/news/entries') body = { entries: [], more: false, total: 0 };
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

async function open(t, viewport, theme = 'light', queue = waiting) {
  const draft = !usual;
  const context = await browser.createBrowserContext(); t.after(() => context.close());
  const page = await context.newPage(); page.setDefaultTimeout(7000);
  page.on('pageerror', e => console.error(e.message)); await page.setViewport(viewport);
  await page.evaluateOnNewDocument((theme, draft) => {
    localStorage.setItem('agent-desk.theme', theme); localStorage.setItem('agent-desk.composeOpen', '0');
    if (draft) localStorage.setItem('agent-desk.drafts.v1', JSON.stringify({ 'reply:t3': { taskId: 't3', value: { text: '쓰던 글' }, at: Date.now() } }));
  }, theme, draft);
  await page.goto(`http://127.0.0.1:${server.address().port}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.post'); if (queue) await page.waitForSelector('.queue-row.detail');
  return page;
}
const phone = (width, height = 844) => ({ width, height, isMobile: true, hasTouch: true });
const box = (page, selector) => page.$eval(selector, e => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
const apart = (a, b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
/** What of `selector` a finger would not reach at its middle, or that is off the screen. */
const covered = (page, selector) => page.$$eval(selector, all => all.filter(e => e.getClientRects().length).filter(e => {
  const r = e.getBoundingClientRect(); return !e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
}).map(e => e.getAttribute('aria-label') ?? e.className));
const BAR = '.brand button, .attn .chip, .top-actions > .btn';
const thread = async page => {
  await page.click('.queue-row.detail [aria-label="스레드 열기"]'); await page.waitForSelector('.thread .reply-box textarea');
  await page.click('[aria-label="응답 대기 접기"]'); await page.waitForSelector('.queue-launcher');
};

const lines = page => page.evaluate(() => new Set([...document.querySelectorAll('.attn .chip:not(.zero), .top-actions > .btn')].filter(e => e.getClientRects().length).map(e => e.offsetTop)).size);
/** Every part of the bar is whole, apart from the others and within reach. */
async function whole(page, width) {
  const parts = await page.evaluate(() => [...document.querySelectorAll('.brand, .conns, .attn .chip > *, .top-actions > .btn')].filter(e => e.getClientRects().length).map(e => {
    const r = e.getBoundingClientRect(); return { name: e.parentElement.className + ' ' + (e.getAttribute('aria-label') ?? e.tagName), left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  }));
  parts.forEach((a, i) => {
    assert.ok(a.left >= 0 && a.right <= width, `${a.name}: 화면 밖`);
    for (const b of parts.slice(i + 1)) assert.ok(apart(a, b), `${a.name} / ${b.name}`);
  });
  assert.ok(await page.$eval('.attn', e => e.scrollWidth <= e.clientWidth), '숨은 상태');
  const bar = await box(page, '.topbar');
  assert.ok(parts.every(p => p.bottom <= bar.bottom));
  assert.ok((await box(page, '.deck')).top >= bar.bottom);
  return parts;
}
for (const width of [360, 390, 430]) test(`${width}px 폰의 상단 막대는 평소에 한 줄이고, 상태가 많으면 두 줄이 되어도 모두 누를 수 있다`, { timeout: 30000 }, async t => {
  usual = true; t.after(() => { usual = false; });
  for (const [count, shown] of [[2, 2], [0, 0]]) {
    waiting = busy = count;
    const page = await open(t, phone(width), 'light', count);
    await page.waitForFunction(n => document.querySelectorAll('.attn .chip:not(.zero)').length === n, {}, shown);
    assert.equal(await page.$$eval('.attn .chip', all => all.filter(e => e.getClientRects().length).length), shown, '0인 상태는 숨긴다');
    assert.equal(await lines(page), 1);
    await whole(page, width); assert.deepEqual(await covered(page, BAR), []);
  }
  usual = false;
  for (const count of [2, 24]) {
    waiting = busy = count;
    const page = await open(t, phone(width));
    await page.waitForFunction(n => document.querySelector('.attn .stall b')?.textContent === String(n), {}, count);
    assert.equal(await lines(page), 2);
    assert.ok((await whole(page, width)).filter(p => p.name.startsWith('chip')).length === 10);
    assert.deepEqual(await covered(page, BAR), []);
  }
});

test('폰에서 고른 상태와 펼친 응답 대기는 개수가 0이 되면 함께 사라지고, 화면은 그대로 쓸 수 있다', { timeout: 30000 }, async t => {
  usual = true; waiting = 1; busy = 0; t.after(() => { usual = false; });
  const page = await open(t, phone(390)), wait = '.attn .chip.wait';
  await page.focus(wait); await page.keyboard.press('Enter'); await page.waitForSelector('.queue-row.detail:focus');
  await page.focus(wait);
  stream.write(`data: ${JSON.stringify({ source: '', message: { type: 'approval', approval: { id: 'a0', task_id: 't9', session_id: 's9', tool_name: 'Bash', input: {}, status: 'allowed' } } })}\n\n`);
  await page.waitForSelector(wait, { hidden: true }); await page.waitForSelector('.queue-dock', { hidden: true });
  assert.deepEqual(await covered(page, BAR), []);
  await page.click('[aria-label="검색 열기"]'); await page.waitForSelector('.search-float input');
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
    assert.deepEqual(await covered(page, '.reply-box .attach, .reply-box textarea, .reply-box .reply-tools .primary'), [], label);
  };
  await clear('한 줄', 844);
  await page.setViewport(phone(390, 480)); await clear('키보드', 480);
  await page.type('.reply-box textarea', '첫 줄\n둘째 줄\n셋째 줄\n넷째 줄');
  await page.waitForSelector('.reply-box .multiline'); await clear('여러 줄과 키보드', 480);
  await page.setViewport(phone(390)); await clear('여러 줄', 844);
  // Opened, it lies over the screen as before; the feed keeps the folded one floating at its corner.
  await page.click('.queue-launcher'); await page.waitForSelector('.queue');
  assert.equal(await page.$eval('.queue-dock', e => getComputedStyle(e).position), 'absolute');
  await page.click('[aria-label="응답 대기 접기"]'); await page.click('[aria-label="스레드 닫기"]');
  await page.waitForSelector('.thread', { hidden: true });
  assert.equal(await page.$eval('.queue-dock', e => getComputedStyle(e).position), 'absolute');
});

// The bar takes two lines at 390px, and one at 700px.
for (const [width, count] of [[390, 2], [700, 1]]) test(`폰의 상단 막대가 ${count}줄이어도 펼친 응답 대기와 토스트가 덮지 않는다`, { timeout: 30000 }, async t => {
  waiting = 24; busy = 2;
  const page = await open(t, phone(width, 664));
  await page.waitForFunction(() => document.querySelectorAll('.queue-row').length === 24);
  const bar = await box(page, '.topbar');
  assert.equal(await lines(page), count);
  assert.deepEqual(await covered(page, BAR + ', [aria-label="응답 대기 접기"]'), []);
  assert.ok((await box(page, '.queue')).top >= bar.bottom);
  await page.click('[aria-label="응답 대기 접기"]'); await page.waitForSelector('.queue-launcher');
  await page.click('.top-actions [aria-label="알림"]'); await page.waitForSelector('.toast');
  // A tap goes through a toast: here it counts as something in the way.
  await page.addStyleTag({ content: '.toast { pointer-events: auto !important; animation: none !important; }' });
  assert.deepEqual(await covered(page, '.toast'), []); assert.deepEqual(await covered(page, BAR), []);
  const toast = await box(page, '.toast');
  assert.ok(toast.top >= bar.bottom && toast.left >= 0 && toast.right <= width);
});

test('창이 아주 낮아도 스크롤하면 첫 요청을 승인하거나 거절할 수 있고, 보통 높이에서는 목록만 스크롤한다', { timeout: 30000 }, async t => {
  waiting = busy = 2;
  const page = await open(t, phone(390, 340)), buttons = '.queue-row.detail .acts button';
  assert.ok((await box(page, '.queue')).top >= (await box(page, '.topbar')).bottom);
  assert.ok(await page.$eval('.queue', e => e.scrollHeight > e.clientHeight));
  // As a finger would, not by script: what is cut off can be scrolled by script alone.
  const queue = await box(page, '.queue');
  await page.mouse.move(queue.left + 40, queue.top + 20); await page.mouse.wheel({ deltaY: 1000 });
  await page.waitForFunction(() => { const e = document.querySelector('.queue'); return e.scrollTop > 0 && e.scrollTop + e.clientHeight >= e.scrollHeight - 1; });
  assert.ok((await page.$$(buttons)).length >= 2); assert.deepEqual(await covered(page, buttons), []);
  waiting = 24;
  for (const height of [664, 844]) {
    const usualHeight = await open(t, phone(390, height));
    await usualHeight.waitForFunction(() => document.querySelectorAll('.queue-row').length === 24);
    assert.deepEqual(await usualHeight.evaluate(() => ['.queue', '.queue-list'].map(s => { const e = document.querySelector(s); return e.scrollHeight > e.clientHeight; })), [false, true]);
  }
});

test('폰의 채널 대화에서도 접힌 응답 대기가 입력란을 가리지 않고, 아래 안전 영역은 한 번만 비운다', { timeout: 30000 }, async t => {
  waiting = busy = 2;
  const page = await open(t, phone(390));
  await (await page.createCDPSession()).send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 34 } });
  await page.click('.top-actions [aria-label^="설정"]');
  for (const name of ['외부 연동', '구독·수신 채널 관리', '컬럼에서 열기'])
    await (await page.waitForFunction(name => [...document.querySelectorAll('[role=dialog] button')].find(e => e.textContent.includes(name)), {}, name)).evaluate(e => e.click());
  await page.waitForSelector('.channel-tabs'); await page.click('.channel-tabs [role=tab]:nth-child(2)'); await page.waitForSelector('.channel-chat-compose textarea');
  const padding = () => page.$eval('.channel-chat-compose', e => getComputedStyle(e).paddingBottom);
  assert.equal(await padding(), '44px');
  await page.click('[aria-label="응답 대기 접기"]'); await page.waitForSelector('.queue-launcher');
  assert.equal(await padding(), '10px');
  assert.deepEqual(await covered(page, '.channel-chat-compose textarea, .channel-chat-compose .reply-tools .primary, .queue-launcher'), []);
  const launcher = await box(page, '.queue-launcher');
  assert.ok(apart(await box(page, '.channel-chat-compose'), launcher) && launcher.bottom === 844 - 34 - 6, JSON.stringify(launcher));
});

for (const theme of ['light', 'dark']) test(`넓은 화면의 응답 대기는 왼쪽 아래에 그대로 있고 코드 뷰 머리말의 버튼은 모양이 같다 (${theme})`, { timeout: 30000 }, async t => {
  waiting = busy = 2;
  const page = await open(t, { width: 1280, height: 800 }, theme);
  await thread(page);
  const launcher = await box(page, '.queue-launcher');
  assert.deepEqual([launcher.left, launcher.bottom], [12, 788]);
  waiting = 24;
  const full = await open(t, { width: 1280, height: 800 }, theme);
  await full.waitForFunction(() => document.querySelectorAll('.queue-row').length === 24);
  const queue = await box(full, '.queue');
  assert.deepEqual([queue.top, queue.bottom], [64, 788]);
  await page.click('[aria-label="코드뷰"]'); await page.waitForSelector('[aria-label="최근 작업 열기"]');
  await page.mouse.move(0, 0);
  const looks = await page.$$eval('.code-panel header button', all => all.map(e => { const s = getComputedStyle(e); return [s.borderTopWidth, s.backgroundColor, s.borderRadius, s.color].join(' '); }));
  assert.equal(looks.length, 4);
  assert.deepEqual([...new Set(looks)], [looks[0]]);
  assert.match(looks[0], /^0px rgba\(0, 0, 0, 0\)/);
});
