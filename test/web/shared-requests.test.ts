import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AGY_REASON,choosesWrite,myRunning,sharedPlan} from '../../web/src/sharedPlan.ts';
import {sharedTarget} from '../../web/src/sharedTarget.ts';
import {sharedOutcome} from '../../web/src/notifyTasks.ts';
import type {SharedEngines} from '../../shared/collaboration.ts';

const editor={role:'Editor' as const,write_epoch:3},viewer={role:'Viewer' as const,write_epoch:3};
const engines:SharedEngines={engineChoice:true,engines:[
  {engine:'codex',label:'Codex',available:false,reason:'없음',modelShared:true,models:[]},
  {engine:'claude',label:'Claude',available:true,modelShared:true,models:[{id:'opus-1',label:'Opus',efforts:['low'],isDefault:true}]},
  {engine:'pi',label:'Pi',available:true,modelShared:false,models:[{id:'local',label:'로컬',efforts:[]}]}]};
const plan=(text:string,choice={},project:typeof editor|typeof viewer=editor)=>sharedPlan(text,choice,project,{engines});

test('쓰기 선택은 고른 때의 권한에서만 살아 있고, #write는 그 요청에만 적용된다',()=>{
  assert.equal(choosesWrite({},editor),false);
  assert.equal(choosesWrite({write_epoch:3},editor),true);
  assert.equal(choosesWrite({write_epoch:2},editor),false);
  assert.equal(choosesWrite({write_epoch:3},viewer),false);
  const read=plan('봐 주세요'),write=plan('고쳐 주세요',{write_epoch:3}),typed=plan('#write 고쳐 주세요');
  assert.deepEqual([read.write,read.body.shown_write,read.body.write_epoch],[false,false,undefined]);
  assert.deepEqual([write.write,write.body.write,write.body.write_epoch,write.body.shown_write],[true,true,3,true]);
  assert.deepEqual([typed.write,typed.typedWrite,typed.body.write,typed.body.shown_write],[true,true,false,true]);
  assert.match(plan('#write 고쳐 주세요',{},viewer).problem!,/Viewer/);
  assert.equal(plan('본문 속 #write 는 글이다').write,false);
});

test('태그가 다른 엔진을 고르면 옆에서 고른 모델은 쓰지 않는다',()=>{
  const tagged=plan('#pi 봐 주세요',{engine:'claude',model:'opus-1',effort:'low',last:{engine:'claude',model:'opus-1'}});
  assert.deepEqual([tagged.engine,tagged.model,tagged.effort,tagged.tagged,tagged.changed],['pi',undefined,undefined,true,true]);
  assert.match(tagged.problem!,/Pi에서 사용할 모델/);
  assert.equal(plan('봐 주세요').engine,'claude','쓸 수 있는 첫 엔진');
  assert.equal(plan('봐 주세요',{engine:'codex'}).problem,'없음');
  assert.match(plan('#agy 봐 주세요').problem!,/사용할 수 없습니다/);
  assert.match(AGY_REASON,/개인 MCP/);
  assert.ok(sharedPlan('글',{},editor,{}).problem,'엔진을 알기 전에는 보내지 않는다');
  assert.equal(sharedPlan('글',{model:'opus-1'},editor,{engines:{...engines,engineChoice:false}}).body.model,undefined);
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
