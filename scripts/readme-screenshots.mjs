#!/usr/bin/env node
// Takes the README's pictures: npm run build && node scripts/readme-screenshots.mjs [name…]
//
// The page is the real build in web/dist. Only what the hub would answer is made up here, so a picture can be taken
// again after the interface changes. Nothing is read from this computer's desk, and Chrome starts with an empty profile.
// Every project, path and conversation below is fictional. This repository is public: keep it that way.
import {createServer} from 'node:http';
import {mkdir,readFile,stat} from 'node:fs/promises';
import {extname,join,resolve,sep} from 'node:path';
import puppeteer from 'puppeteer-core';
import {interactionData} from '../perf-bench/interaction-data.mjs';

const root=resolve(import.meta.dirname,'..'),dist=join(root,'web/dist'),out=join(root,'docs/screenshots');
const now=Date.now(),ago=minutes=>new Date(now-minutes*60_000).toISOString();

const projects=['todo-app','weather-api','blog'].map((name,i)=>({id:name,name,root_path:'~/projects/'+name,created_at:ago(60*24*(30-i))}));
const OPUS='claude-opus-5-5',SONNET='claude-sonnet-5-5',GPT='gpt-6.1-sol';

/** `log`: [minutes ago, kind, payload]. A string payload is the text of a message. */
const threads=[
  {id:'login',project:'todo-app',seq:12,title:'로그인이 풀리는 오류 수정',engine:'claude',model:OPUS,status:'waiting',mode:'default',log:[
    [16,'user','새로고침하면 로그인이 풀려요. 원인을 찾아서 고치고 시험도 추가해 주세요.'],
    [15,'tool',{name:'Read',input:{file_path:'src/auth/session.ts'},result:'export function loadSession() { … }'}],
    [14,'tool',{name:'Bash',input:{command:'npm test -- auth'},result:'1 failed, 11 passed'}],
    [12,'assistant','원인을 찾았습니다. 만료 시각을 **초 단위**로 저장하는데, 읽을 때는 **밀리초**와 비교합니다. 그래서 새로고침할 때마다 만료된 세션으로 판단합니다.\n\n`session.ts`에서 단위를 맞추겠습니다.'],
    [9,'tool',{name:'Edit',input:{file_path:'src/auth/session.ts'},result:'수정했습니다'}],
    [6,'tool',{name:'Bash',input:{command:'npm test -- auth'},result:'14 passed'}],
    [4,'assistant','수정했습니다. 새로고침해도 로그인이 유지됩니다.\n\n- 만료 시각을 밀리초로 통일했습니다.\n- 만료 1분 전에 세션을 갱신합니다.\n- 시험 2개를 추가했고 **14개 모두 통과**했습니다.\n\n이제 변경을 커밋하겠습니다.'],
    [3,'approval',{approvalId:'commit',toolName:'Bash',input:{command:'git commit -am "로그인 수정"',description:'고친 파일 3개를 커밋하기'}}],
  ]},
  {id:'filter',project:'todo-app',seq:11,title:'완료한 할 일 숨기기',engine:'codex',model:GPT,status:'done',mode:'auto',log:[
    [52,'user','완료한 할 일을 숨기는 버튼을 목록 위에 넣어 주세요.'],
    [47,'tool',{name:'Edit',input:{file_path:'src/TodoList.tsx'},result:'수정했습니다'}],
    [41,'assistant','목록 위에 **완료 숨기기** 버튼을 넣었습니다. 선택은 브라우저에 저장되어 다시 열어도 유지됩니다.\n\n관련 시험 8개가 통과했습니다.'],
  ]},
  {id:'cache',project:'weather-api',seq:8,title:'예보 응답 캐시 추가',engine:'codex',model:GPT,status:'running',mode:'auto',log:[
    [11,'user','같은 도시를 여러 번 조회하면 느립니다. 예보 응답을 10분 동안 캐시해 주세요.'],
    [10,'tool',{name:'Read',input:{file_path:'src/forecast.py'},result:'def forecast(city): …'}],
    [8,'assistant','요청마다 외부 예보 서버를 호출하고 있습니다. 도시와 날짜를 키로 삼아 10분 동안 보관하겠습니다.\n\n| 조회 | 지금 | 캐시 적용 |\n|---|---:|---:|\n| 첫 번째 | 820ms | 815ms |\n| 두 번째 | 790ms | **4ms** |'],
    [5,'tool',{name:'Edit',input:{file_path:'src/forecast.py'},result:'수정했습니다'}],
    [2,'assistant','캐시를 적용했습니다. 이제 10분이 지나면 새로 받아 오는지 시험하고 있습니다.'],
    [1,'tool',{name:'Bash',input:{command:'pytest tests/test_forecast.py'}}],
  ]},
  {id:'city',project:'weather-api',seq:7,title:'없는 도시를 조회할 때 안내',engine:'claude',model:SONNET,status:'done',mode:'auto',log:[
    [75,'user','없는 도시 이름을 보내면 500 오류가 납니다. 알아보기 쉬운 안내로 바꿔 주세요.'],
    [68,'tool',{name:'Edit',input:{file_path:'src/errors.py'},result:'수정했습니다'}],
    [63,'assistant','없는 도시는 `404`와 함께 “도시를 찾을 수 없습니다”를 돌려줍니다. 철자가 비슷한 도시가 있으면 함께 제안합니다.\n\n```json\n{ "error": "도시를 찾을 수 없습니다", "suggestions": ["부산"] }\n```'],
  ]},
  {id:'tags',project:'blog',seq:5,title:'태그별 글 목록 만들기',engine:'codex',model:GPT,status:'done',mode:'auto',log:[
    [9,'user','태그를 누르면 그 태그의 글만 보이는 페이지를 만들어 주세요.'],
    [2.5,'assistant',{text:'태그 페이지를 만들었습니다. 글이 많은 태그를 어떻게 나눌지 정해 주세요.',questions:[{title:'글이 많을 때 어떻게 보여 줄까요?',options:['10개씩 페이지 나누기','아래로 내리면 이어서 불러오기']}]}],
  ]},
  {id:'dark',project:'blog',seq:4,title:'어두운 테마의 코드 색 조정',engine:'claude',model:OPUS,status:'running',mode:'auto',log:[
    [22,'user','어두운 테마에서 코드 블록의 주석이 잘 안 보여요. 대비를 높여 주세요.'],
    [18,'tool',{name:'Read',input:{file_path:'styles/code.css'},result:'.comment { color: #5c6370 }'}],
    [14,'assistant','주석 색의 대비가 **2.9:1**로 권장 기준인 4.5:1보다 낮습니다. 배경은 그대로 두고 주석과 문자열 색만 밝게 바꾸겠습니다.'],
    [4,'tool',{name:'Edit',input:{file_path:'styles/code.css'},result:'수정했습니다'}],
    [3.5,'assistant','주석의 대비를 **5.8:1**로 높였습니다. 글 12개를 열어 다른 색도 확인하고 있습니다.'],
    [0.5,'tool',{name:'Bash',input:{command:'npm run check:contrast'}}],
  ]},
  {id:'rss',project:'blog',seq:3,title:'RSS 날짜 형식 수정',engine:'claude',model:SONNET,status:'done',mode:'auto',log:[
    [130,'user','RSS 구독기에서 글 날짜가 하루씩 밀려 보여요.'],
    [121,'assistant','날짜에 시간대가 빠져 있어 구독기가 UTC로 읽었습니다. `+0900`을 넣어 고쳤고, 최근 글 5개의 날짜가 맞는지 확인했습니다.'],
  ]},
];

let id=0;
const events=threads.flatMap(t=>[[t.log[0][0],'status',{state:'started',detail:{model:t.model}}],...t.log].flatMap(([minutes,kind,raw])=>{
  const base={task_id:t.id,session_id:'s-'+t.id,ts:ago(minutes)};
  if(kind==='tool'){
    const {result,...tool}=raw,toolUseId=`tool-${t.id}-${minutes}`;
    return [{...base,kind,payload:{kind,toolUseId,...tool}},
      ...result?[{...base,kind:'tool_result',payload:{kind:'tool_result',toolUseId,isError:false,text:result}}]:[]];
  }
  if(kind==='approval')return [{...base,kind,payload:{...raw,decision:'pending'}}];
  return [{...base,kind,payload:typeof raw==='string'?{text:raw}:raw}];
})).sort((a,b)=>a.ts.localeCompare(b.ts)).map(e=>({...e,id:++id}));
const eventsOf=task=>events.filter(e=>e.task_id===task);

const approvals=events.filter(e=>e.kind==='approval').map(e=>({id:e.payload.approvalId,task_id:e.task_id,session_id:e.session_id,
  tool_name:e.payload.toolName,input:e.payload.input,status:'pending',created_at:e.ts,queue_order:1,
  permission:{version:1,engine:'claude',method:'canUseTool',supported:true,kind:'command',lifetime:'once',cwd:'~/projects/todo-app',command:['git','commit','-am','로그인 수정']}}));
const tasks=threads.map(t=>{
  const own=eventsOf(t.id),last=own.at(-1);
  const asks=own.filter(e=>e.payload.questions).map(e=>({event_id:e.id,text:e.payload.questions[0].title,ts:e.ts,queue_order:2}));
  return {id:t.id,project_id:t.project,project_name:t.project,title:t.title,seq:t.seq,engine:t.engine,status:t.status,permission_mode:t.mode,
    source:'app',live:t.status!=='done',model:null,effort:null,runner_id:'local',runner_label:'이 컴퓨터',runner_connected:true,checkpoint_md:null,created_by:'user',
    created_at:own[0].ts,updated_at:last.ts,last_event:{...last,payload:null},pending_approvals:approvals.filter(a=>a.task_id===t.id).length,
    pending_questions:0,pending_asks:asks,pending_ask:asks[0]??null,queued:[],background:[]};
});

/** Lines as `git diff` prints them after the header, which is counted here. */
function hunk(old,next,text){
  const lines=text.replace(/^\n|\n$/g,'').split('\n').map(line=>line||' '),count=other=>lines.filter(line=>line[0]!==other).length;
  return `@@ -${old},${count('+')} +${next},${count('-')} @@\n${lines.join('\n')}\n`;
}
const diffs={
  'src/auth/session.ts':hunk(1,1,`
 import { storage } from '../storage';
 
 const KEY = 'todo.session';
+const RENEW_BEFORE = 60_000; // 만료 1분 전
 
 export interface Session {
   userId: string;
   token: string;
-  expiresAt: number; // 초
+  expiresAt: number; // 밀리초
 }`)+hunk(14,15,`
 export function saveSession(user: User, token: string, ttl: number) {
-  const expiresAt = Math.floor(Date.now() / 1000) + ttl;
+  const expiresAt = Date.now() + ttl * 1000;
   storage.set(KEY, { userId: user.id, token, expiresAt });
 }
 
 export function loadSession(): Session | null {
   const session = storage.get<Session>(KEY);
   if (!session) return null;
-  return session.expiresAt > Date.now() ? session : null;
+  if (session.expiresAt <= Date.now()) {
+    storage.remove(KEY);
+    return null;
+  }
+  return session;
+}
+
+/** 곧 만료되면 새 토큰을 받아 저장합니다. */
+export async function renewSession(session: Session) {
+  if (session.expiresAt - Date.now() > RENEW_BEFORE) return session;
+  const { user, token, ttl } = await api.renew(session.token);
+  saveSession(user, token, ttl);
+  return loadSession();
 }`),
  'src/App.tsx':hunk(22,22,`
 export function App() {
-  const [session] = useState(loadSession);
+  const [session, setSession] = useState(loadSession);
+
+  useEffect(() => {
+    if (session) void renewSession(session).then(setSession);
+  }, []);
+
   if (!session) return <Login />;`),
  'test/session.test.ts':hunk(31,31,`
   expect(loadSession()).toBeNull();
 });
+
+test('새로고침해도 로그인이 유지된다', () => {
+  saveSession(user, 'token', 3600);
+  expect(loadSession()?.userId).toBe(user.id);
+});
+
+test('만료가 가까우면 세션을 갱신한다', async () => {
+  saveSession(user, 'old', 30);
+  expect((await renewSession(loadSession()!))?.token).toBe('new');
+});`),
};
const files=Object.entries(diffs).map(([path,diff])=>{
  const count=sign=>diff.split('\n').filter(line=>line[0]===sign).length;
  return {path,status:'modified',additions:count('+'),deletions:count('-')};
});
const HEAD='4f1c9ae27b60d8351e94c07fa2b5d6183ce7094b';
const codeView=input=>{
  const view={root:'~/projects/todo-app',git:true,head:HEAD,files,worktrees:[],
    commits:[{id:HEAD,subject:'완료한 할 일 숨기기'}],
    branches:[{ref:'refs/heads/fix/login-session',id:HEAD},{ref:'refs/heads/main',id:HEAD}]};
  if(input.openingContext)view.opening={version:1,revision:'1',handle:'example',mode:'working',worktree:view.root,evidence:'native'};
  return input.path?{...view,path:input.path,diff:diffs[input.path]}:view;
};

// A phone reaches the desk over the network, and is not shown what only this computer may do.
let local=true;
const listed=interactionData(1,'short'),unknown=new Set();
function answer(url,input){
  const path=url.pathname,list=name=>(url.searchParams.get(name)??'').split(',').filter(Boolean);
  if(path==='/api/state')return {projects,tasks,approvals,questions:[],channels:[],runner:{connected:true},client:{local}};
  if(path==='/api/feed'||path==='/api/feed/count'){
    const ids=list('task'),inProjects=list('project'),before=Number(url.searchParams.get('cursor_id')??Infinity);
    const found=events.filter(e=>(!ids.length||ids.includes(e.task_id))&&(!inProjects.length||inProjects.includes(tasks.find(t=>t.id===e.task_id).project_id)));
    if(path==='/api/feed')return found.filter(e=>e.id<before);
    const posts=found.filter(e=>['user','assistant','approval'].includes(e.kind));
    return {posts:posts.length,tasks:new Set(posts.map(e=>e.task_id)).size};
  }
  const thread=/^\/api\/tasks\/(\w+)\/(\S+)$/.exec(path);
  if(thread?.[2]==='events')return {events:eventsOf(thread[1]),more:false};
  if(thread?.[2]==='subagents')return [];
  if(path==='/api/code-view')return codeView(input);
  if(path==='/api/prompt-templates')return {revision:'initial',items:[]};
  if(path==='/api/updates')return {phase:'idle',targets:[]};
  if(path==='/api/github/accounts')return {accounts:[],environmentToken:false};
  return listed(url);
}
const TYPES={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css'};
const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/api/streams'){res.writeHead(200,{'content-type':'text/event-stream'}).write('data: {"source":"","connected":true}\n\n');return;}
  if(url.pathname.startsWith('/api/')){
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=answer(url,raw?JSON.parse(raw):{});
    if(body===undefined)unknown.add(`${req.method} ${url.pathname}`);
    res.writeHead(body===undefined?404:200,{'content-type':'application/json'}).end(JSON.stringify(body??{error:'예시에 없는 요청입니다'}));return;
  }
  try{
    const file=resolve(dist,'.'+(url.pathname==='/'?'/index.html':url.pathname));
    if(!file.startsWith(dist+sep))throw Error();
    res.writeHead(200,{'content-type':TYPES[extname(file)]??'application/octet-stream'}).end(await readFile(file));
  }catch{res.writeHead(404).end();}
});

const columns=projects.map(p=>({id:p.id,title:p.name,filter:{projectIds:[p.id]}}));
const fold=page=>page.click('[aria-label="응답 대기 접기"]');
/** From the first request waiting for an answer. */
const openThread=async page=>{
  await page.click('.queue-row.detail [aria-label="스레드 열기"]');
  await page.waitForSelector('.thread .thread-content [data-post]');
  await fold(page);
};
const desk={width:1180,height:760,open:fold};
const shots={
  'desk-light':{...desk,theme:'light'},
  'desk-dark':{...desk,theme:'dark'},
  approval:{theme:'light',width:1000,height:700,columns:columns.slice(1,2),saved:{'agent-desk.columnWidths':'{"weather-api":420}'},
    open:openThread},
  code:{theme:'light',width:1280,height:800,saved:{'agent-desk.threadSplit':'36'},open:async page=>{
    await openThread(page);
    await page.click('[aria-label="코드뷰"]');
    await page.waitForSelector('[aria-label="파일 diff"] .add');
  }},
  phone:{theme:'light',width:430,height:880,phone:true},
};

const wanted=process.argv.slice(2);
for(const name of wanted)if(!shots[name])throw Error(`모르는 그림입니다: ${name} (${Object.keys(shots).join(', ')})`);
await mkdir(out,{recursive:true});
await new Promise(done=>server.listen(0,'127.0.0.1',done));
const browser=await puppeteer.launch({headless:true,pipe:true,args:['--disable-background-networking'],executablePath:process.env.CHROME_BIN??
  (process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome')});
try{
  for(const [name,shot] of Object.entries(shots)){
    if(wanted.length&&!wanted.includes(name))continue;
    local=!shot.phone;
    const context=await browser.createBrowserContext(),page=await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on('pageerror',error=>{console.error(name,error.message);process.exitCode=1;});
    await page.setViewport({width:shot.width,height:shot.height,deviceScaleFactor:2,...shot.phone&&{isMobile:true,hasTouch:true}});
    await page.evaluateOnNewDocument(saved=>{for(const [key,value] of Object.entries(saved))localStorage.setItem(key,value);},
      {'agent-desk.theme':shot.theme,'agent-desk.composeOpen':'0','agent-desk.columns.v2':JSON.stringify(shot.columns??columns),...shot.saved});
    await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('.post');
    await shot.open?.(page);
    // Nothing under the pointer is lit.
    await page.mouse.move(0,0);
    await page.evaluate(()=>document.fonts.ready);
    await new Promise(done=>setTimeout(done,800));
    const path=join(out,name+'.png');
    await page.screenshot({path});
    console.log(`${path} ${shot.width*2}×${shot.height*2} ${Math.round((await stat(path)).size/1024)}KB`);
    await context.close();
  }
}finally{await browser.close();server.closeAllConnections();server.close();}
if(unknown.size)console.log('예시에 없어 404로 답한 요청:',[...unknown].join(', '));
