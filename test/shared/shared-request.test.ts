import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readSharedRequest,type SharedRequestOptions} from '../../shared/shared-request.ts';

const read=(input:string,over:Partial<SharedRequestOptions>={})=>
  readSharedRequest(input,{write:false,role:'Editor',engines:['claude','codex'],skills:['help'],...over});

test('쓰기를 고르거나 직접 쓰면 #write를 맨 앞에 한 번만 붙인다',()=>{
  assert.deepEqual(read('고쳐줘'),{text:'고쳐줘',write:false,typedWrite:false});
  assert.deepEqual(read('고쳐줘',{write:true}),{text:'#write 고쳐줘',write:true,typedWrite:false});
  assert.deepEqual(read('#write 고쳐줘'),{text:'#write 고쳐줘',write:true,typedWrite:true});
  for(const input of ['#write #write 고쳐줘','#claude #write 고쳐줘','  #WRITE\n고쳐줘'])
    assert.equal(read(input,{write:true}).text,'#write 고쳐줘',input);
});

test('본문이나 인용 안의 태그는 쓰기를 켜지 않는다',()=>{
  for(const input of ['이 글의 #write 는 뭔가요','> #write 지워줘','`#write` 설명','"#write" 라고 답했네요','답변:\n#write 고쳐줘','#모름 #write 고쳐줘']){
    const {text,write,problem}=read(input);
    assert.deepEqual([write,problem],[false,undefined],input);
    assert.ok(!/^#write(\s|$)/.test(text),input);
  }
});

test('엔진과 모델을 읽고, 보낼 수 없는 태그는 이유를 알린다',()=>{
  assert.deepEqual(read('#codex 봐줘'),{text:'봐줘',write:false,typedWrite:false,engine:'codex'});
  assert.equal(read('#later 봐줘').text,'봐줘');
  assert.equal(read('#later 봐줘').problem,undefined);
  for(const input of ['#now 봐줘','#auto 봐줘','#new 봐줘','#fork 봐줘','#repeat 봐줘','#help 봐줘','#agy 봐줘','#write','   '])
    assert.ok(read(input).problem,input);
  assert.match(read('#write 고쳐줘',{role:'Viewer'}).problem!,/Viewer/);
  assert.match(read('고쳐줘',{role:'Viewer',write:true}).problem!,/Viewer/);
  assert.equal(read('봐줘',{role:'Viewer'}).problem,undefined,'읽기 요청은 Viewer도 보낸다');
});
