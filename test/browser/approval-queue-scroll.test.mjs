import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, extname, sep } from 'node:path';
import { createServer } from 'node:http';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import puppeteer from 'puppeteer-core';

// Exercise the source component with real Chrome wheel, touch and native scrollbar input.
// The fixture controls suggestion changes independently of React batching and the network.
test('approval queue preserves user scrolling and resumes automatic tracking after idle input', { timeout: 90000 }, async t => {
  const root = await mkdtemp(resolve(tmpdir(), 'desk-queue-scroll-'));
  const source = resolve(import.meta.dirname, '../../web/src');
  await writeFile(resolve(root, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script type="module" src="/main.jsx"></script>');
  await writeFile(resolve(root, 'main.jsx'), `
import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {ApprovalQueue} from '${source}/ApprovalQueue.tsx';
import '${source}/styles.css';
const tasks=new Map([['task',{id:'task',title:'스크롤 회귀',project_name:'검사',project_id:'project',engine:'claude'}]]);
const rows=Array.from({length:60},(_,i)=>({kind:'approval',id:'approval-'+i,task_id:'task',created_at:'2026-01-01T00:00:00Z',approval:{id:'approval-'+i,task_id:'task',tool_name:'Bash',input:{command:'echo '+i},created_at:'2026-01-01T00:00:00Z'}}));
function App(){
  const [state,setState]=useState({items:rows,suggestedId:'approval-12'});
  const [focus,setFocus]=useState(-1);
  window.queueFixture={
    suggest:i=>flushSync(()=>setState(s=>({...s,suggestedId:'approval-'+i}))),
    remove:ids=>flushSync(()=>setState(s=>({...s,items:s.items.filter(r=>!ids.includes(Number(r.id.slice(9))))}))),
  };
  return <ApprovalQueue {...state} tasks={tasks} visibleCount={state.items.length} focus={focus} onFocus={setFocus} onAllow={()=>{}} onDeny={()=>{}} onOpen={()=>{}}/>;
}
createRoot(document.getElementById('root')).render(<App/>);`);
  await build({ root, configFile: false, plugins: [react()], logLevel: 'error',
    resolve: { dedupe: ['react', 'react-dom'], alias: { react: resolve(source, '../../node_modules/react'), 'react-dom': resolve(source, '../../node_modules/react-dom') } },
    build: { outDir: resolve(root, 'dist'), minify: false } });
  const dist = resolve(root, 'dist');
  const server = createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      const file = resolve(dist, pathname === '/' ? 'index.html' : '.' + pathname);
      if (!file.startsWith(dist + sep)) throw Error('outside fixture');
      res.setHeader('content-type', ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' })[extname(file)] ?? 'application/octet-stream');
      res.end(await readFile(file));
    } catch { res.writeHead(404).end(); }
  });
  let browser;
  const settle = page => page.evaluate(() => new Promise(resolve => {
    // Native track page-scrolling can animate after mouseup, and touch can retain momentum.
    let last = -1, stable = 0, frames = 0;
    const tick = () => {
      const top = document.querySelector('.queue-list').scrollTop;
      stable = top === last ? stable + 1 : 0; last = top;
      if (++frames > 120 || stable >= 8) resolve(); else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));
  const view = page => page.$eval('.queue-list', el => {
    const rect = el.getBoundingClientRect(), row = el.querySelector('[data-suggested]')?.getBoundingClientRect();
    return { top: el.scrollTop, gutter: el.offsetWidth - el.clientWidth,
      visible: !!row && row.top >= rect.top - 1 && row.bottom <= rect.bottom + 1,
      trace: window.queueScrollTrace };
  });
  const bar = page => page.$eval('.queue-list', el => {
    const r = el.getBoundingClientRect(), gutter = el.offsetWidth - el.clientWidth;
    const track = el.clientHeight, thumb = track * el.clientHeight / el.scrollHeight;
    return { x: r.right - gutter / 2, y: r.bottom - 25,
      thumbY: r.top + (track - thumb) * el.scrollTop / (el.scrollHeight - el.clientHeight) + thumb / 2 };
  });
  const center = page => page.$eval('.queue-list', el => {
    const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  const withPage = async run => {
    const page = await browser.newPage();
    try {
      page.setDefaultTimeout(5000);
      if (process.env.QUEUE_SCROLL_TRACE) await page.evaluateOnNewDocument(() => {
        window.queueScrollTrace = [];
        const record = label => window.queueScrollTrace.push([label, Math.round(performance.now()), document.querySelector('.queue-list')?.scrollTop]);
        for (const type of ['wheel', 'scroll', 'pointerdown', 'pointerup', 'pointercancel']) window.addEventListener(type, () => record(type), true);
        const native = Element.prototype.scrollIntoView;
        Element.prototype.scrollIntoView = function (...args) { record('follow:' + this.querySelector('.mono')?.textContent); return native.apply(this, args); };
      });
      await page.setViewport({ width: 1600, height: 700, hasTouch: true });
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.waitForSelector('.queue-row[data-suggested]');
      // Reserve a real scrollbar gutter on platforms whose default scrollbar is an overlay.
      await page.addStyleTag({ content: '.queue-list::-webkit-scrollbar{width:16px}.queue-list::-webkit-scrollbar-thumb{background:#888}.queue-list::-webkit-scrollbar-track{background:#ddd}' });
      await settle(page);
      assert.equal((await view(page)).visible, true, 'initial suggestion is visible');
      await run(page);
    } finally { await page.close(); }
  };
  try {
    await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
    browser = await puppeteer.launch({ executablePath: process.env.CHROME_BIN ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'),
      headless: true, pipe: true, ignoreDefaultArgs: ['--hide-scrollbars'], args: ['--disable-background-networking'] });
    for (const method of ['track click', 'thumb drag']) await t.test(method + ' retains the position after a suggestion change', () => withPage(async page => {
      const before = await view(page), p = await bar(page);
      assert.ok(before.gutter > 0, 'fixture has a native scrollbar');
      if (method === 'track click') await page.mouse.click(p.x, p.y);
      else { await page.mouse.move(p.x, p.thumbY); await page.mouse.down(); await page.mouse.move(p.x, p.thumbY + 80, { steps: 5 }); await page.mouse.up(); }
      await settle(page);
      const moved = await view(page);
      assert.notEqual(moved.top, before.top, 'native scrollbar input moved the list');
      await page.evaluate(() => window.queueFixture.suggest(55)); await settle(page);
      assert.equal((await view(page)).top, moved.top, 'suggestion update preserves native scrollbar position: ' + JSON.stringify(await view(page)));
    }));
    await t.test('a native wheel and synchronous suggestion change preserve the user movement', () => withPage(async page => {
      const p = await center(page); await page.mouse.move(p.x, p.y);
      const before = await view(page);
      await page.evaluate(() => window.addEventListener('wheel', () => window.queueFixture.suggest(45), { once: true }));
      await page.mouse.wheel({ deltaY: 120 }); await settle(page);
      const moved = await view(page);
      assert.ok(moved.top > before.top && moved.top <= before.top + 125, 'wheel delta survives the simultaneous suggestion update: ' + JSON.stringify({ before, moved }));
      await page.evaluate(() => window.queueFixture.suggest(55)); await settle(page);
      assert.equal((await view(page)).top, moved.top, 'later suggestion also respects the wheel');
    }));
    await t.test('touch scrolling retains its final position', () => withPage(async page => {
      const p = await center(page), before = await view(page);
      await page.touchscreen.touchStart(p.x, p.y);
      for (let i = 1; i <= 8; i++) await page.touchscreen.touchMove(p.x, p.y - 160 * i / 8);
      await page.touchscreen.touchEnd(); await settle(page);
      const moved = await view(page); assert.ok(moved.top > before.top, 'touch moved the list');
      await page.evaluate(() => window.queueFixture.suggest(55)); await settle(page);
      assert.equal((await view(page)).top, moved.top, 'suggestion preserves touch movement');
    }));
    for (const end of ['outside release', 'pointer cancel']) await t.test(end + ' without scrolling does not retain stale input', () => withPage(async page => {
      const p = await page.$eval('.queue-list', el => { const r = el.getBoundingClientRect(); return { x: r.left + 2, y: r.top + r.height / 2 }; });
      await page.evaluate(() => window.addEventListener('pointerdown', e => { window.queuePointerId = e.pointerId; }, { once: true }));
      await page.mouse.move(p.x, p.y); await page.mouse.down();
      await page.mouse.move(p.x + 900, p.y);
      if (end === 'pointer cancel') await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: window.queuePointerId, bubbles: true })));
      else await page.mouse.up();
      await settle(page);
      const before = await view(page);
      await page.evaluate(() => window.queueFixture.remove([0, 1, 2, 3])); await settle(page);
      assert.notEqual((await view(page)).top, before.top, 'native anchoring changed scrollTop');
      await page.evaluate(() => window.queueFixture.suggest(55)); await settle(page);
      assert.equal((await view(page)).visible, true, 'automatic tracking resumes after idle input');
      // A cancellation must clear the pending gesture on its own, before any later mouseup.
      if (end === 'pointer cancel') await page.mouse.up();
    }));
    await t.test('anchoring during a press and clamping after removal keep automatic tracking', () => withPage(async page => {
      const p = await page.$eval('.queue-list', el => { const r = el.getBoundingClientRect(); return { x: r.left + 2, y: r.top + r.height / 2 }; });
      await page.mouse.move(p.x, p.y); await page.mouse.down();
      await page.evaluate(() => window.queueFixture.remove([0, 1, 2, 3])); await settle(page);
      await page.mouse.move(p.x + 900, p.y); await page.mouse.up(); await settle(page);
      await page.evaluate(() => window.queueFixture.suggest(55)); await settle(page);
      assert.equal((await view(page)).visible, true, 'anchor adjustment during a press is not manual movement');
      await page.evaluate(() => window.queueFixture.remove(Array.from({ length: 40 }, (_, i) => i + 20))); await settle(page);
      await page.evaluate(() => window.queueFixture.suggest(4)); await settle(page);
      assert.equal((await view(page)).visible, true, 'clamping after row removal is not manual movement');
    }));
    await t.test('a wheel against the boundary does not suppress automatic tracking', () => withPage(async page => {
      await page.evaluate(() => window.queueFixture.suggest(0)); await settle(page);
      // nearest leaves the list's 4px padding above row zero; reach the actual boundary.
      await page.$eval('.queue-list', el => { el.scrollTop = 0; }); await settle(page);
      const p = await center(page); await page.mouse.move(p.x, p.y);
      await page.mouse.wheel({ deltaY: -120 }); await settle(page);
      assert.equal((await view(page)).top, 0, 'wheel could not move the list');
      await page.evaluate(() => window.queueFixture.suggest(55)); await settle(page);
      assert.equal((await view(page)).visible, true, 'boundary wheel preserves automatic tracking: ' + JSON.stringify(await view(page)));
    }));
    await t.test('a canceled native wheel does not count as movement', () => withPage(async page => {
      const p = await center(page); await page.mouse.move(p.x, p.y);
      const before = await view(page);
      await page.evaluate(() => window.addEventListener('wheel', e => e.preventDefault(), { once: true, passive: false }));
      await page.mouse.wheel({ deltaY: 120 }); await settle(page);
      assert.equal((await view(page)).top, before.top, 'canceled wheel did not move the list');
      await page.evaluate(() => window.queueFixture.suggest(55)); await settle(page);
      assert.equal((await view(page)).visible, true, 'canceled wheel preserves automatic tracking');
    }));
  } finally {
    await browser?.close(); server.closeAllConnections(); await new Promise(r => server.close(r)); await rm(root, { recursive: true, force: true });
  }
});
