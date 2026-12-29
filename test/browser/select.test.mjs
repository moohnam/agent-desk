import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,writeFile,readFile,rm,mkdir} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import {createServer} from 'node:http';
import {build} from 'vite';
import puppeteer from 'puppeteer-core';

test('shared selects keep controlled values, accessible descriptions, keyboard search and modal focus',{timeout:60000},async()=>{
 const project=resolve(import.meta.dirname,'../..');await mkdir(resolve(project,'tmp'),{recursive:true});
 const root=await mkdtemp(resolve(project,'tmp/select-browser-'));let browser,server;
 try{
 await writeFile(resolve(root,'index.html'),'<div id="root"></div><script type="module" src="/main.tsx"></script>');
 await writeFile(resolve(root,'main.tsx'),`
 import React,{useState} from 'react';import{createRoot}from'react-dom/client';
 import{TemplatePicker}from'${project}/web/src/TemplatePicker.tsx';import{Select}from'${project}/web/src/Select.tsx';import{Modal}from'${project}/web/src/Modal.tsx';import'${project}/web/src/styles.css';
 function App(){const[value,setValue]=useState('a'),[count,setCount]=useState(0),[open,setOpen]=useState(false),[long,setLong]=useState('0'),[disabled,setDisabled]=useState(false),[removed,setRemoved]=useState(false),[locked,setLocked]=useState(false),[size,setSize]=useState(30),[templateSize,setTemplateSize]=useState(2),[managed,setManaged]=useState(0),[letter,setLetter]=useState('a');window.reduceOptions=()=>setSize(2);window.restoreOptions=()=>setSize(30);window.growTemplates=()=>setTemplateSize(12);
 return <><form onSubmit={e=>{e.preventDefault();window.submitted=true;}}><label>짧은 선택<Select value={value} onChange={e=>{setValue(e.target.value);setCount(n=>n+1)}}><option value="a">첫 번째</option><option value="blocked" disabled>금지</option><option value="b">두 번째</option></Select></label><output>{value}:{count}</output></form>
 <label>문자 탐색<Select value={letter} onChange={e=>setLetter(e.target.value)}><option value="a">Alpha</option><option value="blocked" disabled>Bad</option><option value="b">Beta</option><option value="br">Bravo</option><option value="c">Charlie</option></Select></label>
 <TemplatePicker items={Array.from({length:templateSize},(_,i)=>({id:String(i),name:'템플릿 '+i,text:'설명'}))} loading={false} disabled={false} onPick={item=>{window.picked=[...(window.picked??[]),item.id];}} onAdd={()=>{}} onManage={()=>setManaged(n=>n+1)}/><output id="managed">{managed}</output>
 <button id="open" onClick={()=>setOpen(true)}>모달</button>{open&&<Modal title="선택 검증" onClose={()=>setOpen(false)}><fieldset disabled={locked}><label>긴 목록<Select value={long} disabled={disabled} onChange={e=>setLong(e.target.value)}>{Array.from({length:size},(_,i)=><option key={i} value={String(i)} disabled={removed&&i===29} data-description={'항목 설명 '+i}>{'모델 '+i}</option>)}</Select></label></fieldset><button id="lock" onClick={()=>setLocked(v=>!v)}>필드 잠금</button><button id="disabled" onClick={()=>setDisabled(v=>!v)}>비활성</button><button id="removed" onClick={()=>setRemoved(true)}>목록 변경</button><button id="after">다음</button></Modal>}</>}
 createRoot(document.getElementById('root')).render(<App/>);`);
 await build({configFile:false,root,logLevel:'silent',esbuild:{jsx:'automatic'},build:{outDir:'dist'}});
 server=createServer(async(req,res)=>{try{const path=resolve(root,'dist','.'+(req.url==='/'?'/index.html':req.url));if(!path.startsWith(resolve(root,'dist')+sep))throw Error();res.setHeader('content-type',({'.html':'text/html','.js':'text/javascript','.css':'text/css'})[extname(path)]??'text/plain');res.end(await readFile(path));}catch{res.writeHead(404).end();}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true,args:process.platform==='linux'?['--no-sandbox']:[]});
 const page=await browser.newPage();page.setDefaultTimeout(5000);const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.setViewport({width:1000,height:800});await page.goto('http://127.0.0.1:'+server.address().port);
 const cdp=await page.createCDPSession();
 const currentDescription=async()=>{const tree=await cdp.send('Accessibility.getFullAXTree');return tree.nodes.find(n=>n.role?.value==='button'&&n.name?.value==='문자 탐색')?.description?.value;};
 assert.equal(await currentDescription(),'Alpha');await page.focus('button[aria-label="문자 탐색"]');await page.keyboard.press('b');assert.equal(await currentDescription(),'Beta');await page.keyboard.press('b');assert.equal(await currentDescription(),'Bravo');
 await page.click('button[aria-label="문자 탐색"]');await page.keyboard.press('c');assert.equal(await page.evaluate(()=>document.activeElement.textContent),'Charlie');assert.equal(await currentDescription(),'Bravo');await page.keyboard.press('Enter');assert.equal(await currentDescription(),'Charlie');
 await page.click('button[aria-label="문자 탐색"]');await page.keyboard.press('b');await page.keyboard.press('r');assert.equal(await page.evaluate(()=>document.activeElement.textContent),'Bravo');await page.keyboard.press('Escape');assert.equal(await currentDescription(),'Charlie');
 await page.click('button[aria-label="짧은 선택"]');await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');
 await page.waitForFunction(()=>document.querySelector('output').textContent==='b:1');assert.equal(await page.evaluate(()=>window.submitted),undefined);
 await page.click('button[aria-label="짧은 선택"]');await page.click('button[aria-label="짧은 선택"]');assert.equal(await page.$('[role="listbox"]'),null,'the trigger toggles its own picker closed');
 await page.click('button[aria-label="템플릿으로 전송"]');await page.keyboard.press('End');assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'템플릿 관리');await page.keyboard.press('ArrowUp');assert.match(await page.evaluate(()=>document.activeElement.textContent),/템플릿 1/);await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');await page.waitForFunction(()=>document.querySelector('#managed').textContent==='1');
 // A list of actions: only a click or Enter on an option picks, and the same one can be picked again.
 const actions='button[aria-label="템플릿으로 전송"]',picked=()=>page.evaluate(()=>window.picked??[]);
 await page.focus(actions);await page.$eval(actions,e=>e.dispatchEvent(new KeyboardEvent('keydown',{key:'템',bubbles:true,cancelable:true})));assert.equal(await page.$('[role="listbox"]'),null);
 await page.keyboard.down('Enter');await page.waitForSelector('[role="listbox"]');await page.keyboard.down('Enter');await page.keyboard.down('Enter');await page.keyboard.up('Enter');assert.ok(await page.$('[role="listbox"]'),'a held key only opens the list');
 await page.keyboard.press('ArrowDown');await page.keyboard.press('Escape');assert.deepEqual(await picked(),[]);
 for(let i=0;i<2;i++){await page.keyboard.press('ArrowDown');await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');}
 assert.deepEqual(await picked(),['1','1']);assert.equal(await page.$eval(actions,e=>e.textContent),'템플릿으로 전송','nothing stays picked');
 await page.evaluate(()=>window.growTemplates());await page.click('button[aria-label="템플릿으로 전송"]');await page.type('.select-search','일치 없음');await page.keyboard.press('ArrowDown');assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'템플릿 관리');await page.keyboard.press('Space');await page.waitForFunction(()=>document.querySelector('#managed').textContent==='2');
 await page.click('#open');await page.click('button[aria-label="긴 목록"]');await page.evaluate(()=>document.dispatchEvent(new Event('scroll')));assert.ok(await page.$('[role="listbox"]'),'a scroll without anchor movement keeps the picker');await page.type('[aria-label="긴 목록 검색"]','모델 29');await page.keyboard.press('Enter');
 await page.waitForFunction(()=>document.querySelector('button[aria-label="긴 목록"]').textContent.includes('모델 29'));
 await page.click('button[aria-label="긴 목록"]');await page.keyboard.press('Escape');assert.ok(await page.$('[role="dialog"]'));assert.equal(await page.$('[role="listbox"]'),null);
 assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'긴 목록');
 await page.click('button[aria-label="긴 목록"]');await page.$eval('[aria-label="긴 목록 검색"]',el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true})));assert.ok(await page.$('[role="listbox"]'));
 await page.keyboard.press('Escape');await page.click('#removed');await page.click('button[aria-label="긴 목록"]');assert.equal(await page.$eval('[role="option"][aria-selected=true]',e=>e.disabled),true);
 await page.keyboard.press('Escape');await page.click('#disabled');assert.equal(await page.$eval('button[aria-label="긴 목록"]',e=>e.disabled),true);await page.click('#disabled');
 await page.click('button[aria-label="긴 목록"]');await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>document.activeElement.id),'lock');
 await page.click('#lock');assert.equal(await page.$eval('button[aria-label="긴 목록"]',e=>e.matches(':disabled')),true);await page.click('#lock');
 await page.setViewport({width:390,height:844});await page.click('button[aria-label="긴 목록"]');
 assert.ok(await page.$eval('.menu',e=>{const r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight}));
 await page.type('[aria-label="긴 목록 검색"]','모델 29');await page.evaluate(()=>window.reduceOptions());await page.waitForFunction(()=>document.querySelector('button[aria-label="긴 목록"]')?.parentElement.querySelector('select').options.length===2);
 assert.equal(await page.$eval('[aria-label="긴 목록 검색"]',e=>e.value),'모델 29');assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'긴 목록 검색');
 await page.focus('[aria-label="긴 목록 검색"]');for(let i=0;i<'모델 29'.length;i++)await page.keyboard.press('Backspace');await page.waitForFunction(()=>document.querySelectorAll('[role=option]').length===2);await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');assert.match(await page.$eval('button[aria-label="긴 목록"]',e=>e.textContent),/모델 1/);
 await page.click('button[aria-label="긴 목록"]');assert.equal(await page.$('.select-search'),null);await page.keyboard.press('Escape');await page.keyboard.press('Escape');await page.waitForSelector('[role="dialog"]',{hidden:true});
 await page.click('#open');
 await page.evaluate(()=>document.querySelectorAll('#lock,#disabled,#removed,#after').forEach(el=>el.remove()));
 for(const width of [1000,390])for(const size of [2,30]){
  await page.evaluate(size=>size===2?window.reduceOptions():window.restoreOptions(),size);
  await page.setViewport({width,height:844});
  await page.click('button[aria-label="긴 목록"]');await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'닫기','Tab from the last picker wraps to the modal close button');
  assert.equal(await page.$('[role="listbox"]'),null);
  await page.keyboard.down('Shift');await page.keyboard.press('Tab');await page.keyboard.up('Shift');
  assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'긴 목록','Shift+Tab wraps back to the last picker');
  await page.keyboard.press('Enter');await page.keyboard.down('Shift');await page.keyboard.press('Tab');await page.keyboard.up('Shift');
  assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'닫기','Shift+Tab from an open picker returns to the preceding modal control');
 }
 await page.keyboard.press('Escape');await page.waitForSelector('[role="dialog"]',{hidden:true});
 assert.deepEqual(errors,[]);
 }finally{await browser?.close();if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}await rm(root,{recursive:true,force:true});}
});
