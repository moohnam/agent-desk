// The phone's feed can show one card per task, from the ⋯ button beside its title.
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

const MORE = '[data-col="phone"] [aria-label="전체 더보기"]', MENU = '[role="menu"][aria-label="전체 더보기"]', ITEM = `${MENU} [role="menuitemcheckbox"]`;
const PC_COLUMNS = [{ id: 'mine', title: '내 컬럼', filter: {} }, { id: 'two', title: '둘째', filter: { taskIds: ['t9'] }, byTask: true }];
let browser;
before(async () => { browser = await puppeteer.launch({ timeout: 45000, executablePath: process.env.CHROME_BIN ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'), headless: true, pipe: true, args: process.platform === 'linux' ? ['--no-sandbox'] : [] }); }, { timeout: 60000 });
after(async () => {
  const child = browser?.process();
  try { await browser?.close(); }
  finally {
    // A pipe left open by the exited browser would keep this process, and the test run, from ending.
    if (child && (child.exitCode !== null || child.signalCode !== null)) for (const stream of child.stdio) stream?.destroy();
  }
});

async function fixture({ feedSize = 40, width = 390, height = 844, pc } = {}) {
  const data = interactionData(feedSize, 'short'), dist = resolve(import.meta.dirname, '../../web/dist'), streams = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/streams') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('retry: 200\n\ndata: {"source":"","connected":true}\n\n');
      streams.push(res); req.on('close', () => streams.splice(streams.indexOf(res), 1)); return;
    }
    if (url.pathname.startsWith('/api/')) {
      let body = data(url) ?? [];
      if (url.pathname === '/api/state') body = { ...body, tasks: body.tasks.map(t => ({ ...t, pending_asks: [] })) };
      const thread = /^\/api\/tasks\/([^/]+)\/events$/.exec(url.pathname);
      if (thread) body = { events: data.data[Number(thread[1].slice(1))], more: false };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body)); return;
    }
    try {
      const file = resolve(dist, url.pathname === '/' ? 'index.html' : '.' + url.pathname);
      if (!file.startsWith(dist + sep)) throw Error();
      res.writeHead(200, { 'content-type': { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[extname(file)] ?? 'application/octet-stream' }).end(await readFile(file));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const stop = async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); };
  let context;
  try {
    context = await browser.createBrowserContext();
    const page = await context.newPage(); page.setDefaultTimeout(7000);
    await page.setViewport(pc ? { width: 1400, height } : { width, height, hasTouch: true, isMobile: true });
    await page.evaluateOnNewDocument(columns => {
      if (!localStorage.getItem('agent-desk.columns.v2')) localStorage.setItem('agent-desk.columns.v2', columns);
    }, JSON.stringify(pc ?? PC_COLUMNS));
    await page.goto(`http://127.0.0.1:${server.address().port}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(`[data-col="${pc?.[0].id ?? 'phone'}"] .post`);
    const push = () => { for (const message of data.next()) for (const s of streams) s.write(`data: ${JSON.stringify({ source: '', message })}\n\n`); };
    return { page, push, close: async () => { try { await context.close(); } finally { await stop(); } } };
  } catch (error) { await context?.close(); await stop(); throw error; }
}
const count = (page, value) => page.waitForFunction(v => document.querySelector('[data-col="phone"] .feed-head .count')?.textContent.endsWith(v), {}, value);
const cards = page => page.$$eval('[data-col="phone"] .post', n => n.length);
const box = (page, selector) => page.$eval(selector, e => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; });
const toggle = async page => { await page.tap(MORE); await page.waitForSelector(ITEM); await page.tap(ITEM); await page.waitForSelector(MENU, { hidden: true }); };

test('the phone feed groups by task from its own menu, and keeps that after a reload', { timeout: 40000 }, async () => {
  const f = await fixture();
  try {
    const { page } = f;
    await count(page, '400');
    assert.equal(await page.$eval(MORE, e => e.getAttribute('aria-expanded')), 'false');
    await page.tap(MORE); await page.waitForSelector(ITEM);
    assert.equal(await page.$eval(MORE, e => e.getAttribute('aria-expanded')), 'true');
    assert.deepEqual(await page.$$eval(`${MENU} *`, n => n.map(e => [e.tagName, e.textContent])), [['BUTTON', '작업별로 묶어 보기']], 'only what works on a phone');
    assert.equal(await page.$eval(ITEM, e => e.getAttribute('aria-checked')), 'false');
    // Closes from the button, from outside, and with Escape, without grouping.
    await page.tap(MORE); await page.waitForSelector(MENU, { hidden: true });
    await page.tap(MORE); await page.waitForSelector(MENU);
    await page.touchscreen.tap(60, 700); await page.waitForSelector(MENU, { hidden: true });
    if (await page.$('.thread')) await page.tap('[aria-label="스레드 닫기"]');
    await page.tap(MORE); await page.waitForSelector(MENU);
    await page.keyboard.press('Escape'); await page.waitForSelector(MENU, { hidden: true });
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '전체 더보기');
    await count(page, '400');

    await toggle(page); await count(page, '10');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-col="phone"] .post'); await count(page, '10');
    await page.tap(MORE); await page.waitForSelector(`${ITEM}[aria-checked="true"]`);
    await page.tap(ITEM); await count(page, '400');
  } finally { await f.close(); }
});

test('the grouped phone feed loads older tasks, takes new posts and keeps its place around a thread', { timeout: 40000 }, async () => {
  const f = await fixture();
  try {
    const { page } = f;
    await toggle(page); await count(page, '10');
    // The first page holds only the newest five tasks.
    await new Promise(r => setTimeout(r, 500));
    assert.equal(await cards(page), 5);
    await page.$eval('[data-col="phone"] .feed', e => e.scrollTo(0, e.scrollHeight));
    await page.waitForFunction(() => document.querySelectorAll('[data-col="phone"] .post').length === 10);
    assert.equal(await cards(page), 10, 'one card per task, older ones loaded');
    assert.match(await page.$eval('[data-col="phone"] .feed-head .count', e => e.title), /불러온 작업 10개 \/ 전체 10개/);

    const place = await page.$eval('[data-col="phone"] .feed', e => { e.scrollTo(0, 200); return e.scrollTop; });
    assert.ok(place > 100, 'the feed scrolls');
    await new Promise(r => setTimeout(r, 200));
    const target = await page.$$eval('[data-col="phone"] .group .ctx', n => { const i = n.findIndex(e => e.getBoundingClientRect().top > 150); n[i].setAttribute('data-target', ''); return n[i].textContent; });
    await page.tap('[data-target]'); await page.waitForSelector('.thread-content');
    await page.tap('[aria-label="스레드 닫기"]'); await page.waitForSelector('.thread-content', { hidden: true });
    assert.ok(Math.abs(await page.$eval('[data-col="phone"] .feed', e => e.scrollTop) - place) <= 2, `returned to its place (${target})`);

    await page.$eval('[data-col="phone"] .feed', e => e.scrollTo(0, 0));
    f.push(); // the oldest task, t0
    await page.waitForFunction(() => document.querySelector('[data-col="phone"] .group .ctx')?.textContent.includes('측정 작업 0'));
    await count(page, '10'); assert.equal(await cards(page), 10, 'the new post replaces its task\'s card');
  } finally { await f.close(); }
});

test('the phone menu fits narrow screens and leaves the PC columns alone', { timeout: 40000 }, async () => {
  const f = await fixture({ width: 320 });
  try {
    const { page } = f;
    for (const grouped of [false, true]) {
      if (grouped) await toggle(page);
      await count(page, grouped ? '10' : '400');
      const [title, size, more] = await Promise.all(['h2', '.count', '.phone-feed-action'].map(s => box(page, `[data-col="phone"] .feed-head ${s}`)));
      // Every character of the title shows, whatever the font's width (CI has no Korean font).
      const cut = await page.$eval('[data-col="phone"] .feed-head h2', h2 => {
        const walk = document.createTreeWalker(h2, NodeFilter.SHOW_TEXT), out = [];
        for (let n; (n = walk.nextNode());) for (let i = 0; i < n.length; i++) {
          const range = document.createRange(); range.setStart(n, i); range.setEnd(n, i + 1);
          const r = range.getBoundingClientRect();
          for (let e = n.parentElement; ; e = e.parentElement) {
            const b = e.getBoundingClientRect();
            // Letter spacing may leave a pixel outside; a hidden character is cut by far more, or wrapped below.
            if (getComputedStyle(e).overflow !== 'visible' && (r.left < b.left - 1 || r.right > b.right + 1 || r.top >= b.bottom || r.bottom <= b.top)) { out.push(n.data[i]); break; }
            if (e === h2) break;
          }
        }
        return { text: h2.textContent, out };
      });
      assert.deepEqual(cut, { text: '전체', out: [] });
      assert.ok(title.width > 0 && title.right <= size.left && size.right <= more.left && more.right <= 320, JSON.stringify({ title, size, more }));
      assert.ok(more.width >= 44 && more.height >= 44, JSON.stringify(more));
    }
    await page.tap(MORE); await page.waitForSelector(ITEM);
    const menu = await box(page, MENU), item = await box(page, ITEM);
    assert.ok(menu.left >= 0 && menu.right <= 320 && menu.bottom <= 844 && item.height >= 44, JSON.stringify({ menu, item }));

    const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('agent-desk.columns.v2')));
    const before = await stored();
    await page.setViewport({ width: 1400, height: 900 });
    await page.waitForSelector('[data-col="mine"] .post');
    assert.equal(await page.$(MENU), null, 'a menu does not outlive its layout');
    assert.deepEqual(await stored(), before);
    await page.waitForFunction(() => document.querySelector('[data-col="mine"] .count')?.textContent.endsWith('400'));
    await page.setViewport({ width: 390, height: 844, hasTouch: true, isMobile: true });
    await page.waitForSelector('[data-col="phone"] .post'); await count(page, '10');
    assert.equal(await page.$('[role="menu"]'), null);
    assert.deepEqual(await stored(), before);

    // Search on a phone has its own header, without the menu.
    await page.tap('[aria-label="검색 열기"]'); await page.waitForSelector('.search-float input');
    assert.equal(await page.$('.search-float .phone-feed-action'), null);
  } finally { await f.close(); }
});

/**
 * Drags the phone's feed up and holds before lifting, so no momentum follows. Chrome on Linux and Android
 * takes a tap during momentum as "stop scrolling" only, on any page: the button under it gets no click.
 * Returns false, without touching, when the feed is already at its bottom (nothing would report the end).
 */
async function drag(page) {
  const rest = await page.evaluateHandle(() => {
    const feed = document.querySelector('[data-col="phone"] .feed');
    return feed.scrollTop + feed.clientHeight < feed.scrollHeight - 1 && { done: new Promise(r => feed.addEventListener('scrollend', r, { once: true })) };
  });
  if (!await rest.jsonValue()) return false;
  const touch = await page.touchscreen.touchStart(180, 480);
  for (let y = 440; y >= 120; y -= 40) await touch.move(180, y);
  await new Promise(r => setTimeout(r, 100)); await touch.move(180, 119); await touch.end();
  await rest.evaluate(async r => { await r.done; }); await rest.dispose();
  return true;
}
const top = (page, col) => page.$eval(`[data-col="${col}"] .feed`, e => e.scrollTop);
const drawn = (page, col) => page.$$eval(`[data-col="${col}"] .post`, n => n.length);
const settle = () => new Promise(r => setTimeout(r, 400));

test('grouping a phone feed read far down starts at its top, and older tasks still load', { timeout: 40000 }, async () => {
  const f = await fixture({ height: 600 });
  try {
    const { page } = f;
    for (let i = 0; i < 6; i++) await drag(page);
    assert.ok(await top(page, 'phone') > 1000);
    await toggle(page); await count(page, '10'); await settle();
    assert.equal(await top(page, 'phone'), 0);
    assert.equal(await cards(page), 5);
    while (await cards(page) < 10 && await drag(page));
    await page.waitForFunction(() => document.querySelectorAll('[data-col="phone"] .post').length === 10); // dragging on loads the older tasks
    await toggle(page); await count(page, '400'); await settle();
    assert.equal(await top(page, 'phone'), 0);
  } finally { await f.close(); }
});

for (const by of ['wheel', 'keyboard']) test(`grouping a PC column read far down starts at its top, and older tasks load by ${by}`, { timeout: 40000 }, async () => {
  const f = await fixture({ height: 600, pc: [{ id: 'mine', title: '내 컬럼', filter: {} }, { id: 'other', title: '둘째', filter: {} }] });
  try {
    const { page } = f;
    const wheel = async (col, n) => {
      const r = await box(page, `[data-col="${col}"] .feed`); await page.mouse.move(r.left + 100, r.top + 200);
      for (let i = 0; i < n; i++) { await page.mouse.wheel({ deltaY: 400 }); await new Promise(r => setTimeout(r, 120)); }
    };
    const selected = () => page.$$eval('[data-col="mine"] .post.selected', n => n.map(e => [Number(e.dataset.post), e.getBoundingClientRect().top >= e.closest('.feed').getBoundingClientRect().top, e.getBoundingClientRect().top < innerHeight]));
    const newest = () => page.$eval('[data-col="mine"] .post', e => Number(e.dataset.post));
    await wheel('other', 4); await settle();
    const other = await top(page, 'other');
    assert.ok(other > 500);
    if (by === 'wheel') await wheel('mine', 6);
    await page.keyboard.type('gg');
    for (let i = 0; i < 12; i++) await page.keyboard.press('j');
    await settle();
    assert.ok(await top(page, 'mine') > 300);

    await page.keyboard.press('v');
    await page.waitForFunction(() => document.querySelector('[data-col="mine"] .count')?.textContent.endsWith('10')); await settle();
    assert.equal(await top(page, 'mine'), 0);
    assert.equal(await drawn(page, 'mine'), 5);
    assert.deepEqual(await selected(), [[await newest(), true, true]], 'the selection is the top card, in view');
    assert.equal(await page.$eval('.column.focused', e => e.dataset.col), 'mine');
    assert.equal(await top(page, 'other'), other, 'other columns stay');

    if (by === 'wheel') await wheel('mine', 4);
    else for (let i = 0; i < 12; i++) { await page.keyboard.press('j'); await new Promise(r => setTimeout(r, 100)); }
    assert.equal(await drawn(page, 'mine'), 10);

    // The other way: back to every post.
    await page.keyboard.type('gg'); await settle(); await page.keyboard.press('j'); await settle();
    const [[second]] = await selected();
    assert.notEqual(second, await newest());
    await page.keyboard.press('v');
    await page.waitForFunction(() => document.querySelector('[data-col="mine"] .count')?.textContent.endsWith('400')); await settle();
    assert.equal(await top(page, 'mine'), 0);
    assert.deepEqual(await selected(), [[await newest(), true, true]], 'its own card is now far below, so the top one is selected');
    assert.equal(await top(page, 'other'), other);
  } finally { await f.close(); }
});
