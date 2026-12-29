import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import puppeteer from 'puppeteer-core';
import {fixture} from '../hub/collaboration-fixture.ts';
import {freePort} from '../hub/free-port.ts';

// Shared threads in the desk's own columns, with a real hub and a disposable shared server.
const shots=process.env.SHARED_SHOTS;
export async function desk(t,seed,options){
  const f=await fixture(t,{port:await freePort(),...options});
  const local=f.hub.createProject('로컬',join(f.dir,'local')),task=f.hub.createTask(local.id,'로컬 작업','로컬 질문','default','claude');
  await seed?.(f);
  const browser=await puppeteer.launch({headless:true,pipe:true,args:['--host-resolver-rules=MAP *.local 127.0.0.1'],executablePath:process.env.CHROME_BIN??
    (process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome')});
  t.after(async()=>{
    const {stdio}=browser.process();
    // Chrome starts GoogleUpdater, which outlives it holding its output pipes; our ends would keep this process waiting for it.
    try{await browser.close();}finally{for(const stream of stdio)stream?.destroy();}
  });
  const id=x=>`w:${f.id}:${x}`,errors=[];
  const open=async(storage={})=>{
    const page=await browser.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror',error=>errors.push(error.message));
    await page.setViewport({width:1400,height:900});
    await page.evaluateOnNewDocument(storage=>{
      if(sessionStorage.seeded)return;
      sessionStorage.seeded='1';
      for(const [key,value] of Object.entries(storage))localStorage.setItem(key,JSON.stringify(value));
    },storage);
    await page.goto('http://127.0.0.1:'+f.port,{waitUntil:'domcontentloaded'});
    return page;
  };
  const text=(page,wanted,shown=true)=>page.waitForFunction((wanted,shown)=>document.body.innerText.includes(wanted)===shown,{polling:100},wanted,shown);
  return {...f,task,id,open,text,errors};
}
export const columns=list=>({'agent-desk.columns.v2':list});
export const all={id:'all',title:'전체',filter:{}};
export const feed=(page,col='all')=>page.$$eval(`section[data-col="${col}"] article[data-post]`,list=>list.map(e=>e.innerText));
export const total=(page,wanted,col='all')=>page.waitForFunction((col,wanted)=>{
  const found=/전체 (\d+)/.exec(document.querySelector(`section[data-col="${col}"] .count`)?.title??'')?.[1];
  window.lastCount=found;return Number(found)===wanted;
},{polling:100},col,wanted).catch(async()=>assert.fail(`${col} 개수 ${await page.evaluate(()=>window.lastCount)}, 기대 ${wanted}`));
export const shot=async(page,name)=>{
  if(!shots)return;
  mkdirSync(shots,{recursive:true});
  for(const theme of ['light','dark']){
    await page.emulateMediaFeatures([{name:'prefers-color-scheme',value:theme}]);
    await page.screenshot({path:join(shots,`${name}-${theme}.png`)});
  }
  await page.emulateMediaFeatures([]);
};
/** A `claude` of this computer that runs `script` without a model; it starts with its input in `input`. */
export function engine(t,script){
  const bin=realpathSync(mkdtempSync('/tmp/desk-gw-bin-')),{PATH}=process.env;
  writeFileSync(join(bin,'claude'),`#!${process.execPath}
    const fs=require('node:fs'),input=fs.readFileSync(0,'utf8'),dir=${JSON.stringify(bin)};
    const answer=result=>console.log(JSON.stringify({session_id:'demo',result:typeof result==='string'?result:JSON.stringify(result)}));
    ${script}`,{mode:0o755});
  process.env.PATH=bin+':/usr/bin:/bin';
  t.after(()=>{process.env.PATH=PATH;rmSync(bin,{recursive:true,force:true});});
  return bin;
}
/** Whether the button in the input says that the request writes: a pencil, or else an eye. */
export const writes=(page,on,at)=>page.waitForFunction((at,on)=>{const e=document.querySelector(at);
  return e?.getAttribute('aria-pressed')===String(on)&&e.ariaLabel.endsWith(on?': 쓰기':': 읽기 전용')&&e.title.startsWith(on?'쓰기: ':'읽기 전용: ')&&!!e.querySelector(on?'.lucide-pencil':'.lucide-eye');},{polling:100},at,on)
  .catch(async()=>assert.fail(`${at}: ${await page.evaluate(at=>document.querySelector(at)?.outerHTML,at)}, 기대 ${on?'쓰기':'읽기 전용'}`));
