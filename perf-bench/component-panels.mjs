import assert from 'node:assert/strict';
import {codePanelResponse} from './code-panel.mjs';
import {rendererMemory} from './memory.mjs';

const sourceUrl = 'https://github.com/example/bench/pull/73';
const command = i => 'echo benchmark-' + i;
const approval = i => ({
  id:'bench-'+i, task_id:'t0', session_id:'s0', tool_name:'Bash', input:{command:command(i)},
  status:'pending', created_at:'2026-01-01T00:00:00Z', queue_order:i+1,
});
async function readBody(req) {
  let body='';
  for await (const chunk of req) body+=chunk;
  return JSON.parse(body);
}

export function componentFixture(scenario, mock) {
  const streams = new Set(), decisions = [];
  let rules = Array.from({length:80}, (_,i)=>({id:'rule-'+i, scope:'thread', scopeId:'t0', engines:'*',
    kind:'command', runnerId:'runner', target:command(i), match:'exact', cwd:'/benchmark'}));
  let approvals=[], saves=0;
  const publish = item => {
    assert.ok(streams.size, '연결된 SSE가 없습니다');
    for(const res of streams) res.write('data: '+JSON.stringify({source:'',message:{type:'approval',approval:item}})+'\n\n');
  };
  return {
    connect(res) { streams.add(res); res.on('close',()=>streams.delete(res)); },
    arrive() { approvals=Array.from({length:20},(_,i)=>approval(i)); const start=Date.now(); approvals.forEach(publish); return start; },
    decisions,
    verifySave() { assert.equal(saves,1); assert.equal(rules.find(r=>r.id==='rule-0')?.target,'echo edited'); },
    async response(req,url) {
      const path=url.pathname;
      if(path==='/api/state') return {...mock(url),approvals};
      if(scenario==='permission-rules' && req.method==='GET' && path==='/api/tasks/t0/mcp-consents') return [];
      if(path==='/api/tasks/t0/permission-rules' && scenario==='permission-rules') {
        if(req.method==='PUT') {
          const {rules:next}=await readBody(req);
          assert.equal(next.items.length,80);
          assert.equal(next.items.find(r=>r.id==='rule-0')?.target,'echo edited');
          rules=next.items; saves++;
        }
        return {revision:'v'+(1+saves),items:rules,taskId:'t0',projectId:'p',runnerId:'runner',cwd:'/benchmark'};
      }
      if(path.startsWith('/api/approvals/') && req.method==='POST') {
        const input=await readBody(req);
        decisions.push({path,input});
        assert.deepEqual(decisions,[{path:'/api/approvals/bench-0',input:{allow:true}}]);
        approvals=approvals.slice(1); publish({...approval(0),status:'allowed'});
        return {ok:true};
      }
      if(scenario==='code-source') {
        if(path==='/api/github/login' && req.method==='GET') return {pending:false};
        if(path==='/api/github/prs' && req.method==='POST') {
          assert.deepEqual(await readBody(req),{repo:'example/bench'});
          return {items:Array.from({length:100},(_,i)=>({number:i+1,title:i===72?'리뷰 측정 전용':i===73?'리뷰 측정 전시':'측정 변경 '+(i+1)}))};
        }
        if(path==='/api/github/accounts') return {accounts:[{login:'bench',active:true,valid:true}],environmentToken:false};
        if(path==='/api/github/diff') {
          assert.deepEqual(await readBody(req),{url:sourceUrl,login:'bench'});
          return {diff:'+bench-pr-73'};
        }
      }
      const body=await codePanelResponse(req,url,mock.data[0]);
      if(scenario==='code-source' && path==='/api/code-view' && body)
        return {...body,githubRepo:'example/bench',branches:[{ref:'refs/heads/main',id:'1'.repeat(40)},{ref:'refs/heads/bench',id:'3'.repeat(40)},{ref:'refs/heads/bncs',id:'4'.repeat(40)}],
          commits:[{id:'2'.repeat(40),subject:'측정 커밋'},{id:'2223'+'0'.repeat(36),subject:'대조 커밋'}]};
      return body;
    },
  };
}

// 관측기를 먼저 설치하고 브라우저가 완료 시각을 확정한 뒤 결과만 읽는다.
export async function measurePanelStep(page, step, action, expected={}) {
  await page.evaluate(({step,expected})=>{
    const all = selector => document.querySelectorAll(selector);
    const first = selector => document.querySelector(selector);
    function ready() {
      switch(step) {
        case 'arrival':
        case 'approve':
          return all('.queue-row').length===expected.count &&
            first('.queue-row.detail .mono')?.textContent===expected.command;
        case 'rules': return all('.permission-rule').length===80;
        case 'edit': return first('.permission-editor label input')?.value==='echo benchmark-0';
        case 'save': return !first('.permission-editor') && all('.permission-rule').length===80 &&
          [...all('.permission-rule strong')].some(e=>e.textContent==='echo edited');
        case 'picker': return all('[data-source="pr"]').length===100 && !!first('[data-source="commit"]') && !!first('[data-source="branch"]');
        case 'diff': return first('[aria-label="PR 변경 내용"]')?.textContent==='+bench-pr-73';
        default: throw new Error('알 수 없는 측정 단계 '+step);
      }
    }
    delete window.panelTiming;
    function start(at) {
      const check=()=>{
        if(ready()) requestAnimationFrame(()=>{
          if(ready()) window.panelTiming={start:at,end:performance.now(),origin:performance.timeOrigin};
          else check();
        });
        else requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    }
    if(step==='arrival') start(null);
    else {
      const event='click';
      const listener=e=>{
        document.removeEventListener(event,listener,true);
        start(e.timeStamp);
      };
      document.addEventListener(event,listener,true);
    }
  },{step,expected});
  const sentAt=await action();
  await page.waitForFunction(()=>!!window.panelTiming,{timeout:10000});
  const {start,end,origin}=await page.evaluate(()=>window.panelTiming);
  return step==='arrival' ? origin+end-sentAt : end-start;
}

// 결과 목록의 DOM 갱신과 브라우저 프레임 대기를 독립적으로 측정한다.
export async function measureSearch(page, query, kind, value, label) {
  await page.evaluate(({query,kind,value,label})=>{
    const input=document.querySelector('[aria-label="비교 대상 검색"]');
    const matchingRow=()=>{
      const buttons=document.querySelectorAll('.code-source-results button');
      return document.querySelector('[aria-label="비교 대상 검색"]')?.value===query && buttons.length===1 &&
        buttons[0].dataset.source===kind && buttons[0].dataset.value===value &&
        buttons[0].textContent===label ? buttons[0] : null;
    };
    delete window.searchTiming;
    function onInput(event) {
      if(input.value!==query)return;
      input.removeEventListener('input',onInput,true);
      const start=event.timeStamp;
      let dom;
      const observe=()=>{
        if(matchingRow())dom??=performance.now();
        else dom=undefined;
      };
      const observer=new MutationObserver(observe);
      observer.observe(document.body,{subtree:true,childList:true,attributes:true,characterData:true});
      queueMicrotask(observe); // 마지막 입력 전에 이미 한 행으로 좁혀졌을 수도 있다.
      function visible() {
        const row=matchingRow();
        return row?.checkVisibility({visibilityProperty:true,opacityProperty:true}) &&
          row.getBoundingClientRect().height>0;
      }
      function frame() {
        observe();
        if(dom===undefined || !visible()){requestAnimationFrame(frame);return;}
        const confirmedDom=dom;
        const firstFrame=performance.now();
        // 같은 프레임에서 앱이 뒤이어 등록한 rAF 콜백의 DOM 변경도 확인한다.
        requestAnimationFrame(()=>setTimeout(()=>{
          observe();
          if(dom!==confirmedDom || !visible()){requestAnimationFrame(frame);return;}
          observer.disconnect();
          window.searchTiming={domMs:dom-start,frameMs:firstFrame-start};
        },0));
      }
      requestAnimationFrame(frame);
    }
    input.addEventListener('input',onInput,true);
  },{query,kind,value,label});
  await page.locator('[aria-label="비교 대상 검색"]').fill(query);
  const timing=await page.waitForFunction(()=>window.searchTiming,{timeout:10000}).catch(async error=>{
    if(error.name!=='TimeoutError')throw error;
    const observed=await page.evaluate(()=>{
      const rows=document.querySelectorAll('.code-source-results button');
      return {count:rows.length,rows:Array.from(rows).slice(0,3).map(row=>({
        kind:row.dataset.source,value:row.dataset.value,label:row.textContent,
        visible:row.checkVisibility({visibilityProperty:true,opacityProperty:true}) && row.getBoundingClientRect().height>0,
      }))};
    });
    throw new Error(`코드 선택기 검색 시간 초과. 검색어 ${JSON.stringify(query)}, 기대 ${JSON.stringify({kind,value,label})}, 관측 ${JSON.stringify(observed)}`,{cause:error});
  });
  try {return await timing.jsonValue();} finally {await timing.dispose();}
}

export async function measureComponent(page,scenario,fixture) {
  if(scenario==='approval-queue') {
    const arrivalMs=await measurePanelStep(page,'arrival',()=>fixture.arrive(),{count:20,command:command(0)});
    const approveMs=await measurePanelStep(page,'approve',()=>page.click('.queue-row.detail .yes'),{count:19,command:command(1)});
    assert.deepEqual(fixture.decisions,[{path:'/api/approvals/bench-0',input:{allow:true}}]);
    return {arrivalMs,approveMs};
  }
  await page.click('section[data-col="c0"] [data-post]');
  if(scenario==='permission-rules') {
    const open=async()=>{
      await page.click('.thread-head [aria-label="컬럼 메뉴"]');
      await page.waitForSelector('.menu [aria-label="Whitelist"]');
      await page.click('.menu [aria-label="Whitelist"]');
    };
    const openMs=await measurePanelStep(page,'rules',open);
    const editMs=await measurePanelStep(page,'edit',()=>page.click('.permission-rule button'));
    await page.locator('.permission-editor label input').fill('echo edited');
    const saveMs=await measurePanelStep(page,'save',()=>page.click('.permission-body > .form-actions .primary'));
    fixture.verifySave();
    await page.click('[aria-label="Whitelist 닫기"]');
    const [response]=await Promise.all([page.waitForResponse(r=>r.request().method()==='GET' && r.url().endsWith('/t0/permission-rules')),open()]);
    assert.equal((await response.json()).items.find(r=>r.id==='rule-0')?.target,'echo edited');
    await page.waitForFunction(()=>[...document.querySelectorAll('.permission-rule strong')].some(e=>e.textContent==='echo edited'));
    fixture.verifySave();
    return {openMs,editMs,saveMs};
  }
  await page.click('[aria-label="코드뷰"]');
  await page.waitForSelector('nav[aria-label="작업 폴더 파일"] [title="src"]');
  const openMs=await measurePanelStep(page,'picker',()=>page.click('[aria-label="변경 기준"]'));
  const branch=await measureSearch(page,'branch: bnch','branch','refs/heads/bench','bench (로컬)');
  const commit=await measureSearch(page,'commit: 2222','commit','2'.repeat(40),'22222222 · 측정 커밋');
  const pr=await measureSearch(page,'pr: 리뷰전용','pr',sourceUrl,'#73 · 리뷰 측정 전용');
  const diffMs=await measurePanelStep(page,'diff',()=>page.click('.code-source-results button'));
  return {openMs,diffMs,branchDomMs:branch.domMs,commitDomMs:commit.domMs,prDomMs:pr.domMs,
    branchFrameMs:branch.frameMs,commitFrameMs:commit.frameMs,prFrameMs:pr.frameMs};
}

export async function paneMemoryCycles(timedPage,columns,historyId,agents,cpu) {
  const context=await timedPage.browser().createBrowserContext();
  try {
    const page=await context.newPage();
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.setViewport(timedPage.viewport());
    const cdp=await page.createCDPSession();
    await cdp.send('Emulation.setCPUThrottlingRate',{rate:cpu});
    const url=new URL(timedPage.url());
    url.searchParams.set('memory-only','1');
    await page.goto(url.href);
    await page.waitForSelector('section[data-col="c0"] [data-post]');
    await page.click('section[data-col="c0"] [data-post]');
    await page.waitForFunction(n=>document.querySelectorAll('.sa-chip').length===n,{},agents);
    const beforeOpenMemory=await rendererMemory(cdp);
    const closedMemory=[];
    for(let i=0;i<3;i++) {
      await page.keyboard.press('b');
      await page.waitForFunction((keys,id)=>{
        const shown=[...document.querySelectorAll('.subagent-panel [data-column]')].map(e=>e.dataset.column).sort();
        return shown.join()===keys.join() && !!document.querySelector(`.subagent-panel [data-column="history"] [data-post="${id}"]`);
      },{timeout:10000},columns,historyId);
      await page.click('[aria-label="서브 에이전트 창 닫기"]');
      await page.waitForSelector('.subagent-panel',{hidden:true});
      closedMemory.push(await rendererMemory(cdp));
    }
    assert.deepEqual(errors,[]);
    return {beforeOpenMemory,closedMemory};
  } finally { await context.close(); }
}
