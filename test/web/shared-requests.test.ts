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

test('거절된 요청은 글이 같으면 권한을 바꿔도 같은 ID를 쓰고, 다시 거절되면 새 ID를 쓴다',async t=>{
  // Drafts save themselves when the page closes.
  const had=globalThis.addEventListener;
  globalThis.addEventListener??=()=>{};t.after(()=>{globalThis.addEventListener=had;});
  const {forgetOperation,operationFor,refuseOperation}=await import('../../web/src/sharedSend.ts');
  const send=(text:string,options:string)=>operationFor('send',text,text+options);
  const first=send('글','쓰기');
  assert.equal(send('글','쓰기'),first,'응답을 잃은 요청');
  const other=send('글','읽기');
  assert.notEqual(other,first,'이미 접수됐을 수 있는 요청과 내용이 다르다');
  refuseOperation('send');
  assert.equal(send('글','쓰기'),other);
  assert.notEqual(send('다른 글','쓰기'),other);
  forgetOperation('send');
  const again=send('글','쓰기');
  refuseOperation('send');assert.equal(send('글','쓰기'),again);
  refuseOperation('send');assert.notEqual(send('글','쓰기'),again);
  forgetOperation('send');
});
