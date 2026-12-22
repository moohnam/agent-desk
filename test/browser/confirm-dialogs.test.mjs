import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, extname, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { build } from 'vite';
import { createServer } from 'node:http';
import react from '@vitejs/plugin-react';
import puppeteer from 'puppeteer-core';

// Run the same source components and assertions in Chrome and the installed macOS WebView.
// API responses are isolated fixtures: no real service connection or permission is changed.
for (const stalled of [false,true]) test(stalled ? 'stalled settings release their locks, keep drafts and verify writes without resending' : 'confirmations guard destructive requests and preserve edits in the actual renderer', {timeout:90000}, async () => {
  const root=await mkdtemp(resolve(tmpdir(),'desk-confirm-fixture-'));
  const source=resolve(import.meta.dirname,'../../web/src');
  let report,finish;
  const done=new Promise(resolve=>{finish=resolve;});
  const mutations=[];
  let fail=true, stored='원문';
  const fixture={
    name:'example',description:'예제',files:[{path:'SKILL.md',size:10}],
  };
  const api=(req,res,next)=>{
    const url=new URL(req.url,'http://localhost'),path=url.pathname;
    if(path==='/__desk_ready'){res.writeHead(204,{'x-agent-desk-ready':'1'}).end();return;}
    if(path==='/report'){
      let body='';req.on('data',c=>body+=c);req.on('end',()=>{report=JSON.parse(body);res.end('ok');finish();});return;
    }
    if(path==='/counts'){res.setHeader('content-type','application/json');res.end(JSON.stringify(mutations));return;}
    if(!path.startsWith('/api/'))return next();
    let body=[];
    if(req.method!=='GET'){
      mutations.push({method:req.method,path});
      if(stalled) {
        let input='';req.on('data',c=>input+=c);req.on('end',()=>{
          if(path.includes('/skills/'))stored=JSON.parse(input).content;
          // The write happened, but its acknowledgement arrives after the UI deadline.
          setTimeout(()=>{if(!res.destroyed)res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({disconnected:true}));},1500);
        });return;
      }
      if(path.includes('connectors')||path.endsWith('/peer')||path==='/api/workspaces/shared'){
        if(fail){fail=false;res.writeHead(500,{'content-type':'application/json'}).end(JSON.stringify({error:'시험 오류'}));return;}
        fail=true;body={disconnected:true};
      }
    } else if(path==='/api/skills')body=[fixture];
    else if(path.includes('/skills/example/file'))body={content:stored,path:'SKILL.md',executable:false};
    else if(path==='/api/prompt-templates')body={revision:'r',items:[{id:'a',name:'기존',text:'원문'}]};
    else if(path==='/api/instructions')body={text:'원문',defaults:'기본',revision:'r',editable:true};
    else if(path==='/api/connectors')body=['slack','jira'].map(service=>({service,configured:true,status:'connected',scopes:[]}));
    else if(path==='/api/workspaces/example/ssh-peers')body=[{peerId:'peer',name:'시험 허브',ownerName:'시험',admin:false,revoked:false,fingerprint:'test'}];
    else if(path==='/api/workspaces/shared/deliveries')body=[{id:'failed-input',status:500,path:'/compose',text:'복구할 실패 입력'}];
    else if(path==='/api/workspaces')body=[{id:'shared',name:'공유 시험',url:'http://example.test',workspace_id:'shared',pending:0}];
    else if(path==='/api/settings')body={claude:{},codex:{},agy:{},pi:{}};
    res.setHeader('content-type','application/json');res.end(JSON.stringify(body));
  };
  const main=`import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {SkillsDialog} from '${source}/Skills.tsx';
import {PromptTemplates} from '${source}/PromptTemplates.tsx';
import {InstructionsDialog} from '${source}/InstructionsDialog.tsx';
import {SettingsDialog} from '${source}/SettingsDialog.tsx';
import {NoteEditor} from '${source}/Note.tsx';
import {ConnectorsPanel} from '${source}/Connectors.tsx';
import {SshPeers,WorkspaceConnections,WorkspaceDeliveries} from '${source}/Workspaces.tsx';
import '${source}/styles.css';
localStorage.setItem('agent-desk.editor-mode','emacs');
${stalled ? `const nativeTimeout=window.setTimeout;window.setTimeout=(fn,ms,...args)=>nativeTimeout(fn,ms===15000?500:ms,...args);` : ''}
let show;
function App(){const [kind,setKind]=useState('');show=setKind;const close=()=>setKind('');return <><h1>확인창 격리 검사</h1>{kind==='skills'?<SkillsDialog onClose={close}/>:kind==='templates'?<PromptTemplates onClose={close}/>:kind==='instructions'?<InstructionsDialog onClose={close}/>:kind==='settings'?<SettingsDialog local onClose={close} channels={[]} tasks={new Map()} onChanged={async()=>{}} updates={{targets:[],refreshLatest(){}}}/>:kind==='note'?<NoteEditor onClose={close} post={{id:1,taskId:'test',event:{payload:{text:'원문'}}}}/>:kind==='connectors'?<ConnectorsPanel local/>:kind==='deliveries'?<WorkspaceDeliveries/>:kind==='connections'?<WorkspaceConnections onManagePeers={()=>{}}/>:kind==='peers'?<SshPeers workspaceId="example" onClose={close}/>:<p id="closed">닫힘</p>}</>}
createRoot(document.getElementById('root')).render(<App/>);
(${(stalled?exerciseTimeout:exercise).toString()})(kind=>show(kind));`;
  await writeFile(resolve(root,'index.html'),'<meta charset="utf-8"><div id="root"></div><script type="module" src="/main.jsx"></script>');
  await writeFile(resolve(root,'main.jsx'),main);
  await build({root,configFile:false,plugins:[react()],logLevel:'error',
    resolve:{dedupe:['react','react-dom'],alias:{react:resolve(source,'../../node_modules/react'),'react-dom':resolve(source,'../../node_modules/react-dom')}},
    build:{outDir:resolve(root,'dist'),minify:false}});
  const dist=resolve(root,'dist');
  const server=createServer((req,res)=>api(req,res,async()=>{
    try {
      const pathname=new URL(req.url,'http://localhost').pathname;
      const file=resolve(dist,pathname==='/'?'index.html':'.'+pathname);
      if(!file.startsWith(dist+sep))throw Error('outside fixture');
      res.setHeader('content-type',({'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css'})[extname(file)]??'application/octet-stream');
      res.end(await readFile(file));
    }catch{res.writeHead(404).end();}
  }));
  let browser,child,timer,stderr='';
  try {
    await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});const url=`http://127.0.0.1:${server.address().port}/`;
    if(process.env.DESK_CONFIRM_NATIVE){
      child=spawn(process.env.DESK_CONFIRM_NATIVE,[],{env:{...process.env,AGENT_DESK_URL:url,AGENT_DESK_HOME:resolve(source,'../..'),AGENT_DESK_MANAGED_RUNNERS:'1',AGENT_DESK_UPDATE_CONFIG:resolve(root,'no-update-config.json')},stdio:['ignore','ignore','pipe']});
      child.stderr.on('data',c=>stderr+=c);
      child.on('error',e=>{report={error:e.message};finish();});
      child.on('exit',()=>{if(!report){report={error:'native app exited',stderr};finish();}});
    }else{
      browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),headless:true,pipe:true});
      const page=await browser.newPage();page.on('pageerror',e=>{report={error:e.message};finish();});await page.goto(url);
    }
    await Promise.race([done,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('fixture timed out: '+stderr)),60000);})]);
    assert.equal(report.error,undefined,JSON.stringify(report));
    assert.equal(report.passed.length,stalled?3:11,JSON.stringify(report));
    if(process.env.DESK_CONFIRM_NATIVE)assert.equal(report.native,true);
    console.log(JSON.stringify(report));
  }finally{
    clearTimeout(timer);if(child&&child.exitCode===null){child.kill('SIGTERM');await new Promise(r=>child.once('exit',r));}
    await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(root,{recursive:true,force:true});
  }
});

async function exercise(show) {
  const passed=[];
  const pause=()=>new Promise(r=>setTimeout(r,20));
  const wait=async(fn)=>{for(let i=0;i<250;i++){const v=fn();if(v)return v;await pause();}throw Error('조건 대기 초과: '+fn);};
  const check=(v,m)=>{if(!v)throw Error(m);};
  const q=s=>document.querySelector(s),all=s=>[...document.querySelectorAll(s)];
  const button=(text,scope=document)=>[...scope.querySelectorAll('button')].find(b=>b.textContent.trim()===text);
  const click=async(text,scope=document)=>{const b=await wait(()=>button(text,scope));check(!b.disabled,'버튼 비활성: '+text);b.click();await pause();};
  const edit=async(selector)=>{const e=await wait(()=>q(selector)?.value==='원문'&&!q(selector).disabled&&q(selector));Object.getOwnPropertyDescriptor(e instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(e,'수정한 초안');e.dispatchEvent(new Event('input',{bubbles:true}));await pause();};
  const confirmation=()=>q('[role="dialog"][aria-label="확인"]');
  const decision=async(yes)=>{await wait(confirmation);await click(yes?'확인':'취소',confirmation());await wait(()=>!confirmation());};
  const open=async(kind)=>{show('');await pause();show(kind);await pause();};
  const count=async()=> (await (await fetch('/counts')).json()).length;
  const close=async(title)=>{q('[role="dialog"][aria-label="'+title+'"] > header button').click();await wait(confirmation);};
  const closed=()=>wait(()=>q('#closed'));
  try {
    await wait(()=>q('#closed'));
    await open('skills');await edit('[aria-label="스킬 본문"]');await close('스킬');await decision(false);check(q('textarea').value==='수정한 초안','스킬 초안 유실');await close('스킬');await decision(true);await closed();passed.push('스킬 닫기');
    await open('templates');await edit('[aria-label="템플릿 내용"]');await close('프롬프트 템플릿');await decision(false);check(q('textarea').value==='수정한 초안','템플릿 초안 유실');await close('프롬프트 템플릿');await decision(true);await closed();passed.push('템플릿 닫기');
    await open('templates');await edit('[aria-label="템플릿 내용"]');await click('템플릿 삭제');await decision(false);check(!!q('textarea'),'삭제 취소 실패');const before=await count();await click('템플릿 삭제');await decision(true);check(!q('textarea'),'삭제 확인 실패');check(await count()===before,'로컬 삭제에 저장 요청 발생');passed.push('템플릿 삭제');
    await open('templates');await edit('[aria-label="템플릿 내용"]');await click('최신 목록 다시 불러오기');await decision(false);check(q('textarea').value==='수정한 초안','다시 불러오기 취소');await click('최신 목록 다시 불러오기');await decision(true);await wait(()=>q('textarea')?.value==='원문');passed.push('템플릿 다시 불러오기');
    await open('instructions');await edit('textarea');await close('기본 지침');await decision(false);check(q('textarea').value==='수정한 초안','기본 지침 유실');await close('기본 지침');await decision(true);await closed();passed.push('기본 지침 닫기');
    await open('settings');await click('코드 뷰');all('.settings-row').find(e=>e.querySelector('strong')?.textContent==='프롬프트 템플릿').click();await edit('[aria-label="템플릿 내용"]');await close('설정');await decision(false);check(q('[aria-label="템플릿 내용"]').value==='수정한 초안','설정 초안 유실');await close('설정');await decision(true);await closed();passed.push('설정 닫기');
    await open('note');await edit('[aria-label="메모 글 수정"]');await click('취소');await decision(false);check(q('textarea').value==='수정한 초안','메모 유실');await click('취소');await decision(true);await closed();passed.push('메모 취소');
    for(const [kind,label] of [['connectors','연결 해제'],['peers','연결 권한 취소'],['connections','연결 제거']]){
      await open(kind);await wait(()=>button(label));const before=await count();await click(label);await decision(false);check(await count()===before,kind+' 취소가 요청 전송');await click(label);await decision(true);await wait(()=>document.body.textContent.includes('시험 오류'));check(await count()===before+1,kind+' 중복 요청');await wait(()=>!button(label).disabled);await click(label);await decision(true);await wait(()=>!button(label).disabled);check(await count()===before+2,kind+' 재시도 횟수');passed.push(kind+' 확인/취소/실패 후 재시도');
    }
    await open('deliveries');await click('공유 시험 · 전달 내역 보기');await wait(()=>button('실패한 입력 복사'));
    const clipboardDescriptor=Object.getOwnPropertyDescriptor(navigator,'clipboard'),originalCopy=document.execCommand;
    const copies=[];
    try {
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:undefined});
      document.execCommand=command=>{copies.push({command,text:document.activeElement?.value});return true;};
      await click('실패한 입력 복사');
      check(copies.length===1&&copies[0].command==='copy'&&copies[0].text==='복구할 실패 입력','실패한 입력의 HTTP 복사 대체 경로');
      document.execCommand=()=>false;await click('실패한 입력 복사');
      await wait(()=>document.body.textContent.includes('본문을 복사하지 못했습니다'));
      passed.push('Clipboard API 없는 환경에서 실패 입력 복사와 실패 안내');
    } finally {
      document.execCommand=originalCopy;
      if(clipboardDescriptor)Object.defineProperty(navigator,'clipboard',clipboardDescriptor);else delete navigator.clipboard;
    }
    await fetch('/report',{method:'POST',body:JSON.stringify({native:!!window.__TAURI__,ua:navigator.userAgent,passed})});
  }catch(e){await fetch('/report',{method:'POST',body:JSON.stringify({error:e.message+'\n'+e.stack,passed,text:document.body.textContent.slice(-1800)})});}
}

async function exerciseTimeout(show) {
  const passed=[];
  const pause=()=>new Promise(r=>setTimeout(r,20));
  const q=s=>document.querySelector(s);
  const wait=async(fn)=>{for(let i=0;i<250;i++){const v=fn();if(v)return v;await pause();}throw Error('조건 대기 초과: '+fn);};
  const button=text=>[...document.querySelectorAll('button')].find(e=>e.textContent.trim()===text);
  const click=async text=>{const b=await wait(()=>button(text)&&!button(text).disabled&&button(text));b.click();await pause();};
  const count=async()=> (await(await fetch('/counts')).json()).length;
  const check=(v,m)=>{if(!v)throw Error(m);};
  const open=async kind=>{show('');await pause();show(kind);await pause();};
  try {
    await wait(()=>q('#closed'));
    await open('skills');
    const field=await wait(()=>q('textarea')?.value==='원문'&&!q('textarea').disabled&&q('textarea'));
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'응답이 없어도 보존할 초안');field.dispatchEvent(new Event('input',{bubbles:true}));await pause();
    await click('저장');await wait(()=>button('저장 결과 확인')&&!button('저장 결과 확인').disabled);
    check(await count()===1,'저장 자동 재전송');
    q('[aria-label="스킬"] > header button').click();await wait(()=>q('#closed'));
    await open('skills');await wait(()=>q('textarea'));
    check(q('textarea').value==='응답이 없어도 보존할 초안','닫은 뒤 초안 유실');
    await click('저장 결과 확인');await wait(()=>!button('저장 결과 확인'));
    check(await count()===1,'결과 확인이 쓰기를 재전송');
    await new Promise(r=>setTimeout(r,1550));check(q('textarea').value==='응답이 없어도 보존할 초안','늦은 응답이 상태를 덮음');
    passed.push('저장 타임아웃 초안 복원과 읽기만으로 결과 확인');
    for(const [kind,label] of [['connectors','연결 해제'],['peers','연결 권한 취소']]){
      await open(kind);const before=await count();await click(label);await wait(()=>q('[aria-label="확인"]'));await click('확인');
      await wait(()=>document.body.textContent.includes('요청이 처리됐을 수'));
      await wait(()=>!button(label).disabled);check(await count()===before+1,'시간초과 뒤 자동 재전송');
      await click(kind==='connectors'?'상태 새로고침':'상태 다시 확인');await pause();check(await count()===before+1,'상태 조회가 변경 요청을 보냄');
      if(kind==='peers'){q('[aria-label="공유 러너 허브 승인"] > header button').click();await wait(()=>q('#closed'));}
      passed.push(kind+' 타임아웃 해제와 읽기 재조회');
    }
    await fetch('/report',{method:'POST',body:JSON.stringify({native:!!window.__TAURI__,ua:navigator.userAgent,passed})});
  }catch(e){await fetch('/report',{method:'POST',body:JSON.stringify({error:e.message+'\n'+e.stack,passed,text:document.body.textContent.slice(-1800)})});}
}
