import {test} from 'node:test';
import assert from 'node:assert/strict';
import {myRunning,sharedPlan} from '../../web/src/sharedPlan.ts';
import {writeTagEdit} from '../../web/src/writeTag.ts';
import {readSharedRequest} from '../../shared/shared-request.ts';
import {parseComposeTarget} from '../../shared/compose.ts';
import {sharedTarget} from '../../web/src/sharedTarget.ts';
import {sharedOutcome} from '../../web/src/notifyTasks.ts';
import type {SharedEngines} from '../../shared/collaboration.ts';

const editor={role:'Editor' as const},viewer={role:'Viewer' as const};
const engines:SharedEngines={engineChoice:true,engines:[
  {engine:'codex',label:'Codex',available:false,reason:'없음',modelShared:true,models:[]},
  {engine:'claude',label:'Claude',available:true,modelShared:true,models:[{id:'opus-1',label:'Opus',efforts:['low'],isDefault:true}]},
  {engine:'pi',label:'Pi',available:true,modelShared:false,models:[{id:'local',label:'로컬',efforts:[]}]}]};
const plan=(text:string,choice={},project:typeof editor|typeof viewer=editor)=>sharedPlan(text,choice,project,{engines});

test('쓰기는 글 맨 앞의 #write로만 되고, 이 기기에 남은 예전 쓰기 선택은 읽지 않는다',()=>{
  const old={write_epoch:3} as object,read=plan('고쳐 주세요',old),typed=plan('#write 고쳐 주세요');
  assert.deepEqual([read.write,read.body.shown_write],[false,false]);
  assert.deepEqual([typed.write,typed.body.shown_write],[true,true]);
  for(const {body} of [read,typed])assert.ok(!('write' in body)&&!('write_epoch' in body));
  assert.match(plan('#write 고쳐 주세요',{},viewer).problem!,/Viewer/);
  for(const text of ['본문 속 #write 는 글이다','    #write 코드','`#write` 고쳐','> #write 고쳐'])assert.equal(plan(text).write,false,text);
});

/** The hub's rules for what the page sends, from `adapter.ts`. */
const asHub=({body}:ReturnType<typeof plan>)=>{
  const read=readSharedRequest(body.text,{write:false,role:'Editor',engines:['codex','claude','pi']});
  const engine=read.engine??body.engine,same=engine===body.engine&&read.model===undefined;
  return [engine,read.model??(same?body.model:undefined),read.effort??(same?body.effort:undefined),read.write];
};
test('태그로 고른 엔진·모델·강도는 이어지고, 허브도 화면이 보인 것과 같게 읽는다',()=>{
  const kept={engine:'claude' as const,model:'opus-1',effort:'low'};
  const at=(text:string,choice={})=>{const x=plan(text,choice);assert.deepEqual(asHub(x),[x.engine,x.model,x.effort,x.write],text);return [x.engine,x.model,x.effort];};
  assert.deepEqual(at('봐 주세요',kept),['claude','opus-1','low']);
  assert.deepEqual(at('#write 고쳐 주세요',kept),['claude','opus-1','low']);
  assert.deepEqual(at('#high 봐 주세요',kept),['claude','opus-1','high']);
  assert.deepEqual(at('#haiku 봐 주세요',kept),['claude','haiku','low'],'모델만 바꾸면 강도는 남는다');
  assert.deepEqual(at('#write #haiku\n\n    코드',kept),['claude','haiku','low']);
  assert.deepEqual(at('#codex 봐 주세요',kept),['codex',undefined,undefined],'다른 엔진에는 앞의 모델과 강도를 쓰지 않는다');
  assert.deepEqual(at('#sol #ultra 봐 주세요',kept),['codex','sol','ultra']);
  assert.equal(plan('봐 주세요',kept).tagged,false);assert.equal(plan('#high 봐 주세요',kept).tagged,true);
  assert.equal(plan('#pi 봐 주세요',{last:{engine:'claude',model:'opus-1'}}).changed,true);
  assert.equal(plan('봐 주세요').engine,'claude','쓸 수 있는 첫 엔진');
  assert.equal(plan('봐 주세요',{engine:'codex'}).problem,'없음');
  assert.match(plan('#agy 봐 주세요').problem!,/사용할 수 없습니다/);
  assert.ok(sharedPlan('글',{},editor,{}).problem,'엔진을 알기 전에는 보내지 않는다');
  assert.equal(sharedPlan('글',{model:'opus-1'},editor,{engines:{...engines,engineChoice:false}}).body.model,undefined);
});

test('Pi는 설정의 모델과 강도만 쓰고, 예전에 고른 값은 보내지 않는다',()=>{
  const old={engine:'pi' as const,model:'local',effort:'high'},unset=plan('봐 주세요',old);
  assert.deepEqual([unset.body.model,unset.body.effort,unset.model],[undefined,undefined,undefined]);
  assert.match(unset.problem!,/설정 → 에이전트 실행/);
  const [codex,claude,pi]=engines.engines,ready={...engines,engines:[codex,claude,{...pi,models:[{...pi.models[0],isDefault:true}]}]};
  assert.equal(sharedPlan('봐 주세요',old,editor,{engines:ready}).problem,undefined);
  assert.match(sharedPlan('#high 봐 주세요',old,editor,{engines:ready}).problem!,/설정 → 에이전트 실행에서만/);
});

test('권한 버튼은 맨 앞의 #write만 넣고 빼며, 켰다 끄면 원래 글이 된다',()=>{
  const writes=(body:string)=>plan(body).write;
  const press=(text:string,body=text)=>{const e=writeTagEdit(text,body,writes);return e?text.slice(0,e.from)+e.insert+text.slice(e.to):text;};
  for(const text of ['','고쳐 주세요','  들여 쓴 글','\n\n글','#opus #high 고쳐','#없는태그 고쳐','본문 속 #write 는 글','`#write` 고쳐','    #write 코드','```\n#write\n```\n고쳐','> #write 인용']){
    const on=press(text);
    assert.equal(writes(on),true,text);assert.equal(press(on),text);
    // What the server gets is the same request, now with the right to write.
    const sent=(t:string)=>readSharedRequest(t,{write:true,role:'Editor',engines:['claude']}).text.replace(/^#write\s+/,'');
    assert.equal(sent(on),sent(text),text);
  }
  const off:[string,string][]=[['#write',''],['#opus #write 고쳐','#opus 고쳐'],['#write #write 고쳐','고쳐'],['#opus #write\n고쳐 #write 는','#opus\n고쳐 #write 는'],
    ['#WRITE `#write` 고쳐','`#write` 고쳐'],['#write\n\n    코드','    코드']];
  for(const [text,wanted] of off)assert.equal(press(text),wanted);
  // In the new work drawer it goes after the project or folder, wherever that is.
  const drawer:[string,string,string][]=[['@공유 할 일',' 할 일','@공유 #write 할 일'],['#opus @공유 할 일','#opus  할 일','#opus @공유 #write 할 일'],
    ['@공유#3\n할 일','\n할 일','@공유#3 #write\n할 일'],['host:~/quick 할 일','할 일','host:~/quick #write 할 일']];
  for(const [text,body,wanted] of drawer){
    assert.equal(press(text,body),wanted);
    const now=wanted.startsWith('host')?'#write 할 일':parseComposeTarget(wanted).text;
    assert.equal(writes(now),true,wanted);assert.equal(press(wanted,now),text);
  }
  assert.equal(press('@공유',''),'@공유 #write ');assert.equal(press('#write @공유 고쳐','#write  고쳐'),'@공유 고쳐');
});

test('중단할 수 있는 것은 실행 중인 내 요청뿐이다',()=>{
  const r=(seq:number,author:string,state:string)=>({seq,author,state,engine:'claude',write:false}) as never;
  assert.equal(myRunning({requests:[r(1,'b','running'),r(2,'a','queued')]},'a'),undefined);
  assert.equal(myRunning({requests:[r(1,'a','running'),r(2,'b','queued')]},'a')?.seq,1);
  assert.equal(myRunning({requests:[r(1,'b','running')]},undefined),undefined);
});

test('이름만으로는 모든 목록이 도착하고 하나로 정해질 때만 공유 프로젝트로 보낸다',()=>{
  const mine={id:'p1',name:'공유'},far={id:'w:s:p2',name:'공유',shared:{}},sources=[{id:'s',name:'서버',shared:{state:'ready'}}];
  const at=(text:string,projects:object[],available:string[],target?:string)=>sharedTarget(text,{projects:projects as never,
    tasks:[{id:'w:s:t',project_id:'w:s:p2',seq:3}] as never,target,sources:sources as never,available:new Set(available)}) as any;
  assert.equal(at('@공유 해 줘',[far],['','s']).project,far);
  assert.equal(at('@공유 해 줘',[far],['','s']).body.trim(),'해 줘');
  assert.equal(at('@공유#3 해 줘',[far],['','s']).task.id,'w:s:t');
  assert.match(at('@공유#4 해 줘',[far],['','s']).problem,/없습니다/);
  assert.match(at('@공유 해 줘',[far],['s']).problem,/아직/);
  assert.match(at('@공유 해 줘',[mine,far],['','s']).problem,/같은 이름/);
  assert.equal(at('@공유 해 줘',[mine],['']),undefined);
  assert.equal(at('@공유 해 줘',[mine,far],['s'],'s').project,far);
  assert.equal(at('@공유 해 줘',[mine,far],['','s'],''),undefined);
  assert.match(at('@없음 해 줘',[mine,far],['','s'],'s').problem,/없습니다/);
  assert.match(at('@공유 #note 메모',[far],['','s']).problem,/메모/);
  assert.equal(at('@공유 #write 고쳐',[far],['','s']).body.trim(),'#write 고쳐');
});

test('알림은 내 요청의 완료와 실패만 고른다',()=>{
  const e=(kind:string,shared:object,state?:string)=>({kind,payload:{state,shared}}) as never;
  assert.deepEqual(sharedOutcome(e('assistant',{seq:1,mine:true})),{seq:1,failed:false});
  assert.deepEqual(sharedOutcome(e('status',{seq:1,mine:true},'error')),{seq:1,failed:true});
  assert.equal(sharedOutcome(e('status',{seq:1,mine:true},'interrupted')),undefined);
  assert.equal(sharedOutcome(e('assistant',{seq:1})),undefined);
  assert.equal(sharedOutcome(null),undefined);
});

test('접수됐을 수 있는 요청의 ID는 사용자가 새 요청이라고 할 때까지 바뀌지 않는다',async t=>{
  // Drafts save themselves when the page closes.
  const had=globalThis.addEventListener;
  globalThis.addEventListener??=()=>{};t.after(()=>{globalThis.addEventListener=had;});
  const {forgetOperation,beginOperation,refuseOperation,editOperation}=await import('../../web/src/sharedSend.ts');
  const send=(text:string)=>beginOperation('send',text),refuse=(unsure:boolean)=>refuseOperation('send',unsure);
  // Surely refused: the same text keeps the ID once, for the thread that may have been made.
  const first=send('글');
  assert.equal(first.unsure,false);
  refuse(false);assert.deepEqual(send('글'),{id:first.id,unsure:false,edited:false});
  refuse(false);const second=send('글');assert.notEqual(second.id,first.id);
  refuse(false);const other=send('다른 글');assert.notEqual(other.id,second.id);
  // No answer: however often it is refused then, and whatever is written, the ID stays.
  for(const text of ['다른 글','다른 글','고친 글','다른 글']){
    assert.deepEqual(send(text),{id:other.id,unsure:true,edited:false});
    refuse(true);
  }
  // Written again: from then on the same text may be meant as another request.
  editOperation('send');
  for(let i=0;i<2;i++)assert.deepEqual(send('다른 글'),{id:other.id,unsure:true,edited:true});
  forgetOperation('send');
  assert.notEqual(send('다른 글').id,other.id);
  forgetOperation('send');
});

test('선택을 300개까지만 기억해도 쓰던 글이 있는 스레드의 선택은 남긴다',async t=>{
  const had=globalThis.addEventListener,storage=Object.getOwnPropertyDescriptor(globalThis,'localStorage'),items=new Map<string,string>();
  globalThis.addEventListener??=()=>{};
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:(key:string)=>items.get(key)??null,setItem:(key:string,value:string)=>void items.set(key,value)}});
  t.after(()=>{globalThis.addEventListener=had;if(storage)Object.defineProperty(globalThis,'localStorage',storage);else delete (globalThis as {localStorage?:unknown}).localStorage;});
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {getSharedChoice,setSharedChoice}=await import('../../web/src/sharedChoice.ts'),{changeSharedDraft}=await import('../../web/src/sharedDraft.ts');
  const chosen={engine:'claude' as const,model:'opus-1',last:{engine:'claude' as const,model:'opus-1'}};
  for(const id of ['w:s:written','w:s:sent']){setSharedChoice(id,chosen);changeSharedDraft(id,{text:'쓰던 글'});}
  changeSharedDraft('w:s:sent',{text:''});
  for(let i=0;i<301;i++){t.mock.timers.tick(1);setSharedChoice('w:s:'+i,{engine:'codex'});}
  assert.partialDeepStrictEqual(getSharedChoice('w:s:written'),chosen);
  assert.deepEqual(getSharedChoice('w:s:sent'),{});
  assert.deepEqual(getSharedChoice('w:s:0'),{});assert.equal(getSharedChoice('w:s:300').engine,'codex');
  assert.equal(Object.keys(JSON.parse(items.get('agent-desk.sharedChoices.v1')!)).length,301);
  changeSharedDraft('w:s:written',{text:''});
});

test('저장 공간이 가득 차도 다른 스레드에서 고르는 순간 앞의 선택이 풀리지 않는다',async t=>{
  const had=globalThis.addEventListener,storage=Object.getOwnPropertyDescriptor(globalThis,'localStorage');let full=true,saved='{}';
  globalThis.addEventListener??=()=>{};
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>saved,setItem:(_:string,value:string)=>{if(full)throw Error('quota');saved=value;}}});
  t.after(()=>{globalThis.addEventListener=had;if(storage)Object.defineProperty(globalThis,'localStorage',storage);else delete (globalThis as {localStorage?:unknown}).localStorage;});
  const {getSharedChoice,setSharedChoice}=await import('../../web/src/sharedChoice.ts');
  setSharedChoice('w:s:full-a',{engine:'codex'});setSharedChoice('w:s:full-b',{engine:'pi'});
  assert.equal(getSharedChoice('w:s:full-a').engine,'codex');
  full=false;setSharedChoice('w:s:full-b',{engine:'claude'});
  assert.deepEqual(['a','b'].map(id=>JSON.parse(saved)['w:s:full-'+id].engine),['codex','claude']);
});

test('보내는 동안에는 같은 입력란에서 다시 보내지 않고, 실패해도 풀린다',async()=>{
  const {isSending,sendOnce}=await import('../../web/src/sending.ts');
  let release=()=>{},runs=0;
  const first=sendOnce('a',()=>{runs++;return new Promise<string>(resolve=>{release=()=>resolve('끝');});});
  assert.equal(isSending('a'),true);assert.equal(isSending('b'),false);
  assert.equal(await sendOnce('a',async()=>{runs++;}),undefined);
  assert.equal(await sendOnce('b',async()=>'다른 입력란'),'다른 입력란');
  release();assert.equal(await first,'끝');assert.equal(runs,1);
  await assert.rejects(sendOnce('a',async()=>{throw Error('실패');}),/실패/);
  await assert.rejects(sendOnce('a',()=>{throw Error('시작 전 실패');}),/시작 전/);
  assert.equal(isSending('a'),false);
});

test('응답이 오래 없으면 풀어 주되, 늦은 응답이 올 때까지 이미 보냈을 수 있음을 남긴다',async()=>{
  const {isSending,sendWithin,markUnanswered}=await import('../../web/src/sending.ts');
  const late:Promise<unknown>[]=[],keep=(done:Promise<unknown>)=>{late.push(done);};
  await sendWithin('w',50,async()=>{},keep);assert.equal(late.length,0);assert.equal(isSending('w'),false);
  let answer=()=>{},ended=false;
  await sendWithin('w',5,()=>new Promise<void>(resolve=>{answer=resolve;}).then(()=>{ended=true;}),done=>{markUnanswered('w',done);keep(done);});
  assert.equal(isSending('w'),false);assert.equal(late.length,1);assert.equal(ended,false);
  // Sent again: an answer to the first one does not free the second.
  let second=()=>{};
  const again=sendWithin('w',1000,()=>new Promise<void>(resolve=>{second=resolve;}),keep);
  answer();await late[0];assert.equal(ended,true);assert.equal(isSending('w'),true);
  second();await again;assert.equal(isSending('w'),false);
});
