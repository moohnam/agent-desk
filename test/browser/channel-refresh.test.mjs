import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import puppeteer from 'puppeteer-core';
import { interactionData } from '../../perf-bench/interaction-data.mjs';

const body = `## 본문 제목

**강조** [상대 기사](../next) [루트](/root) [앵커](#part) [외부](https://other.example/page)

[로컬](file:///tmp/a.md) [앱](agent-desk://open) [문서](lectern://doc/a) [자료](akb://a) [실행](javascript:alert%281%29) [데이터](data:text/plain,hello)

![사진](./image.png)

<img src="https://tracking.example/pixel" onerror="window.rawExecuted=true">

| 항목 | 값 |
| --- | --- |
| 값 | 1 |

~~~js
const x = 1;
~~~

` + '긴 문단입니다. '.repeat(120);

test('RSS refresh preserves reading state and renders external Markdown safely', { timeout: 60000 }, async () => {
  const data = interactionData(1, 'short'), dist = resolve(import.meta.dirname, '../../web/dist');
  let channel = { id: 'rss', name: 'RSS 테스트', source: 'feed', feed_url: 'https://feed.example/news/feed.xml', enabled: true,
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', last_checked_at: null, last_success_at: null,
    last_error: null, latest_entry_id: 40, read_through_id: 0, unread_count: 40 };
  const entry = id => ({ id, channel_id: 'rss', external_id: String(id), title: `기사 ${id}`, body,
    url: id === 39 ? null : 'https://article.example/posts/story', author: '작성자', published_at: null, received_at: '2026-01-01T00:00:00Z' });
  const streams = new Set(); let entryLoads = 0, refreshes = 0, finish, started;
  const send = message => { for (const stream of streams) stream.write('data: ' + JSON.stringify({ source: '', message }) + '\n\n'); };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/streams') {
      streams.add(res); req.on('close', () => streams.delete(res));
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: {"source":"","connected":true}\n\n'); return;
    }
    if (url.pathname.startsWith('/api/')) {
      let result = data(url) ?? [];
      if (url.pathname === '/api/state') result = { ...result, channels: [channel] };
      if (url.pathname === '/api/channels') result = [channel];
      if (url.pathname === '/api/channels/rss/entries') { entryLoads++; result = { entries: Array.from({ length: 40 }, (_, i) => entry(40 - i)), more: false, total: 40 }; }
      if (url.pathname === '/api/channels/rss/refresh') {
        refreshes++; await new Promise(r => { finish = r; started?.(); }); result = channel;
        if (channel.last_error === 'HTTP 오류') { res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: channel.last_error })); return; }
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result)); return;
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
    const page = await browser.newPage(); page.setDefaultTimeout(5000); await page.setViewport({ width: 1440, height: 900 });
    const errors = [], requests = []; page.on('pageerror', e => errors.push(e.message)); page.on('request', r => requests.push(r.url()));
    await page.evaluateOnNewDocument(() => localStorage.setItem('agent-desk.columns.v2', JSON.stringify([{ id: 'rss-col', channelId: 'rss', title: 'RSS 테스트', filter: {} }])));
    await page.goto(`http://127.0.0.1:${server.address().port}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-entry="40"]');
    assert.ok(await page.$('[aria-label="채널 새로고침"]'), '채널 새로고침 버튼');
    assert.ok(await page.$('[data-entry="40"] .md strong'), 'Markdown 강조');
    assert.equal(await page.$eval('[data-entry="40"] a[href="https://article.example/next"]', e => e.target), '_blank');
    assert.ok(await page.$('[data-entry="39"] a[href="https://feed.example/next"]'));
    assert.ok(await page.$('[data-entry="40"] a[href="https://article.example/posts/story#part"]'));
    assert.equal(await page.$$eval('.channel-body a', es => es.some(e => !/^https?:/.test(e.href))), false);
    assert.equal(await page.$('.channel-body img'), null);
    assert.equal(requests.some(url => /tracking\.example|article\.example.*image\.png/.test(url)), false);
    await page.click('[data-entry="40"] .more');
    await page.click('[data-entry="40"] .channel-pick input');
    await page.$eval('[data-entry="40"]', e => e.click());
    await page.$eval('.channel-column > .feed', e => { e.scrollTop = 250; e.dispatchEvent(new Event('scroll')); });
    const top = await page.$eval('.channel-column > .feed', e => e.scrollTop), loads = entryLoads;
    const refresh = '[aria-label="채널 새로고침"]';
    const startRefresh = async () => {
      const requested = new Promise(r => { started = r; });
      await page.$eval(refresh, e => { e.click(); e.click(); });
      await requested;
      await page.waitForFunction(s => document.querySelector(s)?.disabled, {}, refresh);
    };
    await startRefresh(); assert.equal(refreshes, 1);
    channel = { ...channel, last_checked_at: '2026-12-15T01:02:03Z', last_success_at: '2026-12-15T01:02:03Z' };
    send({ type: 'channel_entry', entry: entry(41) }); send({ type: 'channel', channel }); finish();
    await page.waitForFunction(s => !document.querySelector(s)?.disabled, {}, refresh);
    assert.equal(entryLoads, loads); assert.equal(await page.$eval('.channel-column > .feed', e => e.scrollTop), top);
    assert.ok(await page.$('[data-entry="40"].selected')); assert.ok(await page.$('[data-entry="40"] .channel-pick input:checked'));
    assert.equal(await page.$('[data-entry="40"] .channel-body.clamp'), null);
    await page.waitForFunction(() => document.querySelector('.channel-checked')?.title.includes('2026'));
    assert.ok(await page.$('.channel-new')); assert.match(await page.$eval('.channel-checked', e => e.title), /2026/);
    for (const failure of ['수집 오류', 'HTTP 오류']) {
      await startRefresh(); channel = { ...channel, last_error: failure }; finish();
      await page.waitForFunction(text => document.body.textContent.includes(text), {}, failure);
      assert.equal(entryLoads, loads); assert.ok(await page.$('[data-entry="40"].selected'));
    }
    await page.waitForFunction(s => !document.querySelector(s)?.disabled, {}, refresh);
    await startRefresh();
    channel = { ...channel, enabled: false, last_error: null }; send({ type: 'channel', channel });
    await page.waitForFunction(s => document.querySelector(s)?.disabled, {}, refresh);
    await page.waitForFunction(() => document.querySelector('.channel-tools')?.textContent.includes('일시 중지'));
    channel = { ...channel, last_error: '중지 뒤 늦은 오류' }; finish();
    await page.waitForResponse(r => r.url().endsWith('/rss/refresh'));
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await page.evaluate(() => document.body.textContent.includes('중지 뒤 늦은 오류')), false);
    channel = { ...channel, enabled: true, last_error: null }; send({ type: 'channel', channel });
    await page.waitForFunction(s => !document.querySelector(s)?.disabled, {}, refresh);
    await page.click('[aria-label="채널 안에서 검색"]');
    await page.type('.channel-column input[type="search"], .channel-column .search-head input', '기사');
    await page.waitForFunction(() => document.querySelector('.channel-column input')?.value === '기사');
    await startRefresh();
    channel = { ...channel, last_error: null }; finish();
    await page.waitForFunction(s => !document.querySelector(s)?.disabled, {}, refresh);
    assert.equal(await page.$eval('.channel-column input', e => e.value), '기사');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[aria-label="채널 컬럼 닫기"]');
    await startRefresh();
    await page.click('[aria-label="채널 컬럼 닫기"]');
    await page.waitForSelector('.channel-column', { hidden: true });
    channel = { ...channel, last_error: '화면 이탈 뒤 늦은 오류' }; finish();
    await page.waitForResponse(r => r.url().endsWith('/rss/refresh'));
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await page.evaluate(() => document.body.textContent.includes('화면 이탈 뒤 늦은 오류')), false);
    channel = { ...channel, last_error: null };
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-entry="40"]');
    await startRefresh();
    send({ type: 'channel_removed', channel_id: 'rss' });
    await page.waitForSelector('.channel-column', { hidden: true });
    channel = { ...channel, last_error: '삭제 뒤 늦은 오류' }; finish();
    await page.waitForResponse(r => r.url().endsWith('/rss/refresh'));
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.equal(await page.evaluate(() => document.body.textContent.includes('삭제 뒤 늦은 오류')), false);
    channel = { ...channel, source: 'bot', last_error: null };
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-entry="40"]');
    assert.equal(await page.$('[aria-label="채널 새로고침"]'), null);
    assert.equal(await page.$('[data-entry="40"] .channel-body strong'), null);
    assert.equal(await page.$eval('[data-entry="40"] .channel-body', e => e.textContent), body);
    assert.deepEqual(errors, []);
  } finally { finish?.(); await browser?.close(); for (const stream of streams) stream.end(); await new Promise(r => server.close(r)); }
});
