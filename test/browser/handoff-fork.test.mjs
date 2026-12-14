import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import puppeteer from 'puppeteer-core';

// Serve only the current source component: this regression needs no application build or live hub.
test('handoff keeps fork drafts on unsupported hubs and supports both fork and existing restart', { timeout: 30000 }, async () => {
  const repo = resolve(import.meta.dirname, '../..');
  await mkdir(resolve(repo, 'tmp'), { recursive: true });
  const root = await mkdtemp(resolve(repo, 'tmp/handoff-browser-'));
  const writes = [];
  let quoteReads = 0;
  let releaseReset;
  const resetResponse = new Promise(resolve => { releaseReset = resolve; });
  let rejectFork = true, loseResponse = false, sharedPending = false;
  const fixture = `import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {HandoffPanel,getHandoff,setHandoff,useHandoff} from ${JSON.stringify(resolve(repo, 'web/src/Handoff.tsx'))};
const initial={open:true,stage:'confirm',picked:[17],summary:'작업 정리',feedback:'',appendix:true,next:'이어서 진행',final:null,after:null};
const task={id:'source',title:'원래 작업',engine:'codex',status:'running',source:'app',queued:[]};
if(!getHandoff('source'))setHandoff('source',initial);
function App(){const state=useHandoff('source');const [error,setError]=useState('');const [done,setDone]=useState(null);
return <><button onClick={()=>{setHandoff('source',initial);setDone(null);setError('')}}>다시 열기</button>
{state&&!state.open&&<button onClick={()=>setHandoff('source',{...state,open:true})}>패널 열기</button>}
{state?.open&&<HandoffPanel task={task} state={state} events={[]} onError={setError} onDone={(message,id)=>setDone({message,id})}/>}
<div role="alert">{error}</div><output>{JSON.stringify(done)}</output></>};
createRoot(document.getElementById('root')).render(<App/>);`;
  await writeFile(resolve(root, 'main.tsx'), fixture);
  await writeFile(resolve(root, 'index.html'), '<div id="root"></div><script type="module" src="/main.tsx"></script>');
  const server = await createServer({
    root, configFile: false, logLevel: 'error', plugins: [react(), {
      name: 'handoff-api-fixture', configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url.startsWith('/api/')) return next();
          if (req.method === 'GET' && req.url.includes('/events')) {
            quoteReads++;
            res.writeHead(loseResponse ? 503 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ events: [{ id: 17, kind: 'user', payload: { text: '선택한 원문' } }] }));
            return;
          }
          let text = ''; for await (const chunk of req) text += chunk;
          writes.push({ path: req.url, body: JSON.parse(text), id: req.headers['x-desk-operation-id'] });
          if (req.url.endsWith('/reset')) await resetResponse;
          if (loseResponse) { req.socket.destroy(); return; }
          if (sharedPending) { res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ shared_pending: true, operation_id: req.headers['x-desk-operation-id'] })); return; }
          if (req.url.endsWith('/context-fork') && rejectFork) {
            res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: '이 허브는 재구성 포크를 지원하지 않습니다' })); return;
          }
          res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify(req.url.endsWith('/context-fork') ? { task_id: 'forked' } : { queued: true }));
        });
      },
    }], server: { host: '127.0.0.1', port: 0, fs: { allow: [repo] } },
  });
  let browser;
  try {
    await server.listen();
    browser = await puppeteer.launch({ executablePath: process.env.CHROME_BIN ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'), headless: true, pipe: true, args: ['--disable-background-networking'] });
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('textarea');
    const click = label => page.$$eval('button', (buttons, text) => buttons.find(b => b.textContent.trim() === text).click(), label);
    const restartDisabled = () => page.$$eval('button', buttons => buttons.find(b => b.textContent === '재구성').disabled);
    assert.equal(await page.$('select'), null);
    assert.deepEqual(await page.$$eval('.reply-tools .btn', buttons => buttons.map(b => b.textContent.trim())), ['포크', '재구성']);
    await page.waitForFunction(() => document.querySelector('textarea')?.value.includes('선택한 원문'));
    const final = await page.$eval('textarea', e => e.value);
    await click('포크');
    await page.waitForFunction(() => document.querySelector('[role="alert"]').textContent.includes('지원하지 않습니다'));
    assert.equal(await page.$eval('textarea', e => e.value), final);
    assert.equal(await restartDisabled(), false);
    assert.deepEqual(writes.map(w => w.path), ['/api/tasks/source/context-fork'], 'unsupported fork never falls back to reset');
    rejectFork = false; loseResponse = true;
    await click('포크');
    await page.waitForFunction(() => document.querySelector('[role="alert"]').textContent.includes('fetch'));
    const lostId = writes.at(-1).id;
    const readsBeforeReload = quoteReads;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('textarea');
    assert.equal(await restartDisabled(), true);
    assert.equal(await page.$eval('textarea', e => e.value), final);
    assert.equal(quoteReads, readsBeforeReload, '재확인에는 제출 시점의 원문을 사용한다');
    loseResponse = false;
    await click('포크 결과 다시 확인');
    await page.waitForFunction(() => document.querySelector('output').textContent.includes('forked'));
    assert.equal(writes.at(-1).id, lostId, 'lost acknowledgement reuses the persisted operation ID');
    assert.equal(await page.$('textarea'), null, 'successful fork clears the draft');
    assert.equal(writes.at(-1).body.text, final);
    await click('다시 열기');
    await page.waitForSelector('textarea');
    sharedPending = true;
    await page.waitForFunction(() => document.querySelector('textarea')?.value.includes('선택한 원문'));
    await click('포크');
    await page.waitForFunction(() => document.querySelector('output').textContent.includes('자동 전달'));
    assert.equal(await page.$('textarea'), null, 'durably accepted shared input clears the draft');
    sharedPending = false;
    await click('다시 열기');
    await page.waitForSelector('textarea');
    await page.waitForFunction(() => document.querySelector('textarea')?.value.includes('선택한 원문'));
    await click('재구성');
    await page.waitForFunction(() => document.querySelector('textarea').readOnly);
    await page.click('[aria-label="패널 닫기"]');
    await click('패널 열기');
    await page.waitForSelector('textarea');
    assert.equal(await page.$eval('textarea', e => e.readOnly), true);
    assert.equal(await page.$$eval('.reply-tools .btn', buttons => buttons.every(b => b.disabled)), true);
    releaseReset();
    await page.waitForFunction(() => document.querySelector('output').textContent.includes('대기열에서 취소'));
    assert.equal(writes.at(-1).path, '/api/tasks/source/reset');
    assert.equal(writes.filter(w => w.path.endsWith('/reset')).length, 1);
  } finally {
    releaseReset();
    await browser?.close(); await server.close(); await rm(root, { recursive: true, force: true });
  }
});
