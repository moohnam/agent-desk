import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, resolve, extname, sep } from 'node:path';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { createServer } from 'node:http';
import puppeteer from 'puppeteer-core';

const require = createRequire(import.meta.url);
test('editor grips remember adjusted heights only when enabled, across reopening and reload', {timeout:60000}, async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'desk-editor-height-'));
  const source = resolve(import.meta.dirname, '../../web/src');
  await writeFile(resolve(root, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script type="module" src="/main.jsx"></script>');
  await writeFile(resolve(root, 'main.jsx'), `import React,{useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ResizableEditor} from '${source}/Compose.tsx';
import {SettingsDialog} from '${source}/SettingsDialog.tsx';
import {HandoffPanel,setHandoff,useHandoff,updateHandoff} from '${source}/Handoff.tsx';
import {NoteEditor} from '${source}/Note.tsx';
import '${source}/styles.css';
const state={open:true,stage:'edit',picked:[],summary:'정리본',feedback:'',appendix:false,next:'',final:null,after:null};
setHandoff('task',state);
const task={id:'task',status:'idle',engine:'codex',queued:[]};
const raw=Storage.prototype.setItem;window.heightWrites=0;Storage.prototype.setItem=function(k,v){if(k==='agent-desk.editor-height')window.heightWrites++;return raw.call(this,k,v);};
function Reply(){const ref=useRef(null);return <div className="reply-box"><ResizableEditor inputRef={ref} rows={2}>{({id,rows})=><div className="cmp-field"><textarea ref={ref} id={id} className="input" rows={rows}/></div>}</ResizableEditor></div>}
function App(){const [view,setView]=useState('reply'),[settings,setSettings]=useState(false),[second,setSecond]=useState(false);window.second=setSecond;const handoff=useHandoff('task');window.select=setView;window.settings=setSettings;window.stage=stage=>updateHandoff('task',{stage});return <><div id="editor">{view==='reply'?<Reply/>:view==='handoff'?<HandoffPanel task={task} state={handoff} events={[]} onError={console.error} onDone={()=>{}}/>:view==='note'?<NoteEditor post={{id:1,taskId:'task',event:{payload:{text:'메모'}}}} onClose={()=>setView('')}/>:null}</div>{second&&<div id="second"><Reply/></div>}{settings&&<SettingsDialog local channels={[]} tasks={new Map()} floatingThread onClose={()=>setSettings(false)} onChanged={async()=>{}} updates={{targets:[],refreshLatest(){}}}/>}</>}
createRoot(document.getElementById('root')).render(<App/>);`);
  let browser, server;
  try {
    await build({root, configFile:false, plugins:[react()], logLevel:'error', resolve:{dedupe:['react','react-dom'],alias:{react:dirname(require.resolve('react/package.json')),'react-dom':dirname(require.resolve('react-dom/package.json'))}}, build:{outDir:resolve(root,'dist')}});
    const dist = resolve(root,'dist');
    server = createServer(async (req,res) => {
      try {
        const path = new URL(req.url,'http://localhost').pathname;
        if(path.startsWith('/api/')) { res.setHeader('content-type','application/json');res.end('[]');return; }
        const file = resolve(dist,path==='/'?'index.html':'.'+path);
        if(!file.startsWith(dist+sep))throw Error('outside fixture');
        res.setHeader('content-type',({'.html':'text/html','.js':'text/javascript','.css':'text/css'})[extname(file)]??'application/octet-stream');
        res.end(await readFile(file));
      } catch { res.writeHead(404).end(); }
    });
    await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
    browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
    const page=await browser.newPage();page.setDefaultTimeout(5000);
    await page.setViewport({width:1000,height:1200});
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const input='#editor textarea',grip='#editor .compose-height-grip';
    const rows=()=>page.$eval(input,e=>e.rows);
    const reopen=async view=>{await page.evaluate(()=>window.select(''));await page.waitForSelector(input,{hidden:true});await page.evaluate(view=>window.select(view),view);await page.waitForSelector(input);};
    const key=async key=>{await page.focus(grip);await page.keyboard.press(key);};
    const toggle=async enabled=>{
      await page.evaluate(()=>window.settings(true));
      const checkbox='[aria-label="조절한 입력창 높이 기억"]';
      await (await page.waitForSelector('.settings-nav [data-section="input"]')).click();
      await page.waitForSelector(checkbox);
      assert.equal(await page.$eval(checkbox,e=>e.checked),!enabled);
      await page.click(checkbox);
      await page.evaluate(()=>window.settings(false));
      await page.waitForSelector(checkbox,{hidden:true});
    };
    await page.waitForSelector(input);assert.equal(await rows(),2);
    await key('ArrowUp');await key('ArrowUp');assert.equal(await rows(),4);
    assert.equal(await page.evaluate(()=>localStorage.getItem('agent-desk.editor-height')),null);
    await toggle(true);assert.equal(await rows(),4,'enabling retains an already enlarged editor');
    await reopen('reply');assert.equal(await rows(),4);
    await page.reload();await page.waitForSelector(input);assert.equal(await rows(),4,'first mount after reload reuses the saved height');
    await toggle(false);
    assert.equal(await rows(),4,'forgetting a restored height leaves the open editor unchanged');
    assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('agent-desk.editor-height')).rows),{});
    await page.evaluate(()=>window.second(true));await page.waitForSelector('#second textarea');
    await toggle(true);assert.equal(await rows(),4,'reenabling keeps the height of the still-open editor');
    assert.equal(await page.$eval('#second textarea',e=>e.rows),2,'another open reply keeps its own height');
    await page.reload();await page.waitForSelector(input);assert.equal(await rows(),4,'the current height was persisted again');
    await toggle(false);
    await reopen('reply');assert.equal(await rows(),2);
    await toggle(true);assert.equal(await rows(),2,'enabling again does not revive a forgotten height');
    await key('ArrowUp');await key('ArrowUp');
    const writes=await page.evaluate(()=>window.heightWrites);
    const box=await (await page.$(grip)).boundingBox();
    await page.mouse.move(box.x+20,box.y+5);await page.mouse.down();
    await page.mouse.move(box.x+20,box.y-35);await page.mouse.move(box.x+21,box.y-35);await page.mouse.up();
    assert.equal(await rows(),6);assert.equal(await page.evaluate(()=>window.heightWrites),writes+1,'identical row results do not repeat storage writes');
    await toggle(false);await key('ArrowUp');assert.equal(await rows(),7);
    await reopen('reply');assert.equal(await rows(),2,'disabled option keeps the normal initial size on reopen');
    await toggle(true);assert.equal(await rows(),2,'reenabling remembers the open editor, not a previous closed one');
    await key('Home');assert.equal(await rows(),2);await reopen('reply');assert.equal(await rows(),2);
    await toggle(false);await key('ArrowUp');
    await reopen('handoff');await toggle(true);
    await reopen('reply');assert.equal(await rows(),2,'a closed reply is not captured when enabling from handoff');
    for(const view of ['handoff','note']) {
      await reopen(view);
      assert.equal(await page.$eval(grip,e=>e.parentElement.firstElementChild===e),true,view+' has its grip above the text');
      assert.equal(await page.$eval(input,e=>getComputedStyle(e).resize),'none');
      if(view==='handoff'){
        assert.equal(await rows(),12);await key('ArrowDown');assert.equal(await rows(),11);
        await page.evaluate(()=>window.stage('confirm'));await page.waitForSelector('[aria-label="새 세션에 전달할 메시지"]');assert.equal(await rows(),11);
        await reopen('reply');assert.equal(await rows(),2,'handoff height does not change reply height');
        await reopen('handoff');assert.equal(await rows(),11);
      }
    }
  } finally {
    await browser?.close();server?.closeAllConnections();if(server)await new Promise(resolve=>server.close(resolve));
    await rm(root,{recursive:true,force:true});
  }
});
