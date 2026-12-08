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
  let approvals=[];
  const publish = item => {
    assert.ok(streams.size, '연결된 SSE가 없습니다');
    for(const res of streams) res.write('data: '+JSON.stringify({source:'',message:{type:'approval',approval:item}})+'\n\n');
  };
  return {
    connect(res) { streams.add(res); res.on('close',()=>streams.delete(res)); },
    arrive() { approvals=Array.from({length:20},(_,i)=>approval(i)); approvals.forEach(publish); },
    decisions,
    async response(req,url) {
      const path=url.pathname;
      if(path==='/api/state') return {...mock(url),approvals};
      if(path==='/api/tasks/t0/permission-rules' && scenario==='permission-rules') {
        if(req.method==='PUT') {
          const {rules:next}=await readBody(req);
          assert.equal(next.items.length,80);
          assert.equal(next.items.find(r=>r.id==='rule-0')?.target,'echo edited');
          rules=next.items;
        }
        return {revision:'v'+(req.method==='PUT'?2:1),items:rules,taskId:'t0',projectId:'p',runnerId:'runner',cwd:'/benchmark'};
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
          return {items:Array.from({length:100},(_,i)=>({number:i+1,title:i===72?'리뷰 측정 전용':'측정 변경 '+(i+1)}))};
        }
        if(path==='/api/github/accounts') return {accounts:[{login:'bench',active:true,valid:true}],environmentToken:false};
        if(path==='/api/github/diff') {
          assert.deepEqual(await readBody(req),{url:sourceUrl,login:'bench'});
          return {diff:'+bench-pr-73'};
        }
      }
      const body=await codePanelResponse(req,url,mock.data[0]);
      if(scenario==='code-source' && path==='/api/code-view' && body)
        return {...body,githubRepo:'example/bench',branches:[{ref:'refs/heads/main',id:'1'.repeat(40)},{ref:'refs/heads/bench',id:'3'.repeat(40)}],
          commits:[{id:'2'.repeat(40),subject:'측정 커밋'}]};
      return body;
    },
  };
}

// 시작은 브라우저 입력 시각(SSE는 송신 직전), 종료는 기대 DOM 확인 후 다음 프레임이다.
async function time(page,event,action,ready,...args) {
  await page.evaluate(event=>{
    window.panelBenchStart=event ? null : performance.now();
    if(event) document.addEventListener(event,e=>{window.panelBenchStart=e.timeStamp;},{once:true,capture:true});
  },event);
  const displayed = page.waitForFunction(ready,{timeout:10000,polling:'raf'},...args)
    .then(async handle => {
      await handle.dispose();
      return page.evaluate(()=>new Promise((resolve,reject)=>requestAnimationFrame(()=>{
        if (window.panelBenchStart == null) reject(new Error('시작 입력이 관측되지 않았습니다'));
        else resolve(performance.now()-window.panelBenchStart);
      })));
    });
  const [duration] = await Promise.all([displayed, action()]);
  return duration;
}

export async function measureComponent(page,scenario,fixture) {
  if(scenario==='approval-queue') {
    const arrivalMs=await time(page,null,()=>fixture.arrive(),()=>document.querySelectorAll('.queue-row').length===20 &&
      document.querySelector('.queue-row.detail .mono')?.textContent==='echo benchmark-0');
    const approveMs=await time(page,'click',()=>page.click('.queue-row.detail .yes'),()=>document.querySelectorAll('.queue-row').length===19 &&
      document.querySelector('.queue-row.detail .mono')?.textContent==='echo benchmark-1');
    assert.deepEqual(fixture.decisions,[{path:'/api/approvals/bench-0',input:{allow:true}}]);
    return {arrivalMs,approveMs};
  }
  await page.click('section[data-col="c0"] [data-post]');
  if(scenario==='permission-rules') {
    const openMs=await time(page,'click',()=>page.click('button[aria-label="Whitelist"]'),()=>document.querySelectorAll('.permission-rule').length===80);
    const editMs=await time(page,'click',()=>page.click('.permission-rule button'),()=>document.querySelector('.permission-editor label input')?.value==='echo benchmark-0');
    await page.locator('.permission-editor label input').fill('echo edited');
    const saveMs=await time(page,'click',()=>page.click('.permission-body > .form-actions .primary'),()=>
      document.querySelectorAll('.permission-rule').length===80 && !document.querySelector('.permission-editor') && [...document.querySelectorAll('.permission-rule strong')].some(e=>e.textContent==='echo edited'));
    return {openMs,editMs,saveMs};
  }
  await page.click('[aria-label="코드 변경 보기"]');
  await page.waitForSelector('.code-line.add');
  const openMs=await time(page,'click',()=>page.click('[aria-label="변경 기준"]'),()=>document.querySelectorAll('[data-source="pr"]').length===100 &&
    !!document.querySelector('[data-source="commit"]') && !!document.querySelector('[data-source="branch"]'));
  const search = (query, kind, value) => time(page,'input',
    () => page.locator('[aria-label="비교 대상 검색"]').fill(query),
    (kind,value) => {
      const buttons=document.querySelectorAll('.code-source-results button');
      return buttons.length===1 && buttons[0].dataset.source===kind && buttons[0].dataset.value===value;
    },kind,value);
  const branchSearchMs=await search('branch: bnch','branch','refs/heads/bench');
  const commitSearchMs=await search('commit: 2222','commit','2'.repeat(40));
  const searchMs=await search('pr: 리뷰전용','pr',sourceUrl);
  const diffMs=await time(page,'click',()=>page.click('.code-source-results button'),()=>document.querySelector('[aria-label="PR 변경 내용"]')?.textContent==='+bench-pr-73');
  return {openMs,branchSearchMs,commitSearchMs,searchMs,diffMs};
}

export async function paneMemoryCycles(page,cdp,columns) {
  const closed=[];
  for(let i=0;i<3;i++) {
    await page.click('[aria-label="서브 에이전트 창 닫기"]');
    await page.waitForSelector('.subagent-panel',{hidden:true});
    closed.push(await rendererMemory(cdp));
    if(i<2) {
      await page.keyboard.press('b');
      await page.waitForFunction(keys=>{
        const shown=[...document.querySelectorAll('.subagent-panel [data-column]')].map(e=>e.dataset.column).sort();
        return shown.join()===keys.join() && !!document.querySelector('.subagent-panel [data-history-key]');
      },{timeout:10000},columns);
    }
  }
  return closed;
}
