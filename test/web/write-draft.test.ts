import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sharedPlan} from '../../web/src/sharedPlan.ts';
import {writeDraft} from '../../web/src/writeDraft.ts';
import type {SharedEngines} from '../../shared/collaboration.ts';

const engines:SharedEngines={engineChoice:true,engines:[
  {engine:'claude',label:'Claude',available:true,modelShared:true,models:[{id:'claude-opus-9',label:'Opus 9',efforts:['low','high'],isDefault:true},{id:'claude-haiku-9',label:'Haiku 9',efforts:['low']}]},
  {engine:'codex',label:'Codex',available:true,modelShared:true,models:[{id:'gpt-6.1-sol',label:'Sol',efforts:['low','high'],isDefault:true}]}]};
const read=(text:string)=>sharedPlan(text,{},{role:'Editor'},{engines}),put=(request:string,draft:string)=>writeDraft(request,draft,read).text;
const quote='```text\n#codex 인용\n```',ask='#write 고쳐 주세요\n\n'+quote;

test('쓰기 템플릿을 넣으면 초안 맨 앞의 태그도 새 요청의 맨 앞으로 옮긴다',()=>{
  assert.equal(put(ask,''),ask+'\n');
  assert.equal(put(ask,'쓰던 글'),ask+'\n\n쓰던 글');
  assert.equal(put(ask,'#codex 쓰던 글 '),`#write #codex 고쳐 주세요\n\n${quote}\n\n쓰던 글 `);
  assert.equal(put(ask,'#write #low 쓰던 글'),`#write #low 고쳐 주세요\n\n${quote}\n\n쓰던 글`,'#write는 하나만 남는다');
  assert.equal(put(ask,'#WRITE\r\n#haiku\r\n쓰던 글'),`#write #haiku 고쳐 주세요\n\n${quote}\n\n쓰던 글`);
  assert.equal(put(ask,'#low'),`#write #low 고쳐 주세요\n\n${quote}\n`,'태그만 쓴 초안');
  assert.equal(put('#write\n\n'+quote,'#low\n\n    #high 코드'),`#write #low\n\n${quote}\n\n    #high 코드`,'코드는 코드로 남는다');
  assert.equal(put(ask,'본문 #codex 는 글'),ask+'\n\n본문 #codex 는 글');
  const {text,caret}=writeDraft(ask,'#low 쓰던 글',read);assert.equal(text.slice(caret),'\n\n쓰던 글');
  // Of each kind the last tag counts, as it did in the draft.
  for(const [request,draft,effort] of [['#write #low 봐요','#high #low 글','low'],['#high #write #low 봐요','#low 글','low'],['#write #high 봐요','#opus 글','high']]){
    const plan=read(put(request,draft));assert.deepEqual([plan.write,plan.effort,plan.problem],[true,effort,undefined],request+draft);
  }
});

test('템플릿과 초안이 다른 엔진, 모델이나 강도를 고르면 합치지 않고 이유를 말한다',()=>{
  assert.throws(()=>put('#write #claude 봐요','#codex 글'),/서로 다른 엔진을/);
  assert.throws(()=>put('#write #haiku 봐요','#codex 글'),/서로 다른 엔진을/);
  assert.throws(()=>put('#write #haiku 봐요','#opus 글'),/서로 다른 모델을/);
  assert.throws(()=>put('#write #high 봐요','#low 글'),/서로 다른 추론 강도를/);
  assert.throws(()=>put('#write #high 봐요','#claude-haiku-9 글'),/합칠 수 없습니다/,'함께 쓸 수 없는 모델과 강도');
  // Its own fault stays with the draft, where the box says so.
  assert.equal(put(ask,'#now 글'),`#write #now 고쳐 주세요\n\n${quote}\n\n글`);
});

test('초안에 있던 문제는 쓰기 템플릿과 합쳐도 사라지지 않는다',()=>{
  for(const draft of ['#later {내일 9시} 글','#repeat:{+1h} 글','#write #later {내일 9시} 글'])
    assert.throws(()=>put(ask,draft),/초안을 먼저 고친 뒤 .*예약할 수 없습니다/,draft);
  // A thread whose engine cannot run is no fault of the draft, and the template may choose another.
  const off=(text:string)=>sharedPlan(text,{engine:'pi'},{role:'Editor'},{engines});
  assert.ok(off('글').problem);assert.equal(writeDraft('#write #claude 봐요','글',off).text,'#write #claude 봐요\n\n글');
});
