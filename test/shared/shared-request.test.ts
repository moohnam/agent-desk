import {test} from 'node:test';
import assert from 'node:assert/strict';
import {requestText,writeRequested} from '../../shared/collaboration.ts';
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

test('코드 속 태그는 글로 남고, 보낸 글도 쓰기를 요청하지 않는다',()=>{
  for(const [input,text] of [['    #write rm','    #write rm'],['\t#write rm','\t#write rm'],['#claude\n\n    #write 예시','    #write 예시'],['\n\n    #write 예시\n','    #write 예시'],
    ['    #now 예시','    #now 예시'],['    #codex 예시','    #codex 예시'],['#later\n\n    #opus','    #opus'],['```\n#write rm\n```','```\n#write rm\n```']]){
    const {write,problem,engine,model,text:sent}=read(input);
    assert.deepEqual([write,problem,model,sent],[false,undefined,undefined,text],input);
    assert.equal(engine,input.startsWith('#claude')?'claude':undefined);
    assert.equal(writeRequested(sent),false,input);
  }
  // Inline code after a tag has no indent to keep.
  for(const [input,text] of [['#claude `npm test` 돌려줘','`npm test` 돌려줘'],['#claude    `#write` 설명','`#write` 설명'],['#write  `a.ts` 고쳐줘','#write `a.ts` 고쳐줘']])
    assert.equal(read(input).text,text,input);
  // Chosen beside the send button, code is sent as code.
  const chosen=read('    #write 예시',{write:true}).text;
  assert.equal(chosen,'#write\n\n    #write 예시');
  assert.equal(requestText(chosen),'    #write 예시');
  assert.equal(requestText('#write 고쳐줘'),'고쳐줘');
});

test('어떤 글이든 서버가 읽는 권한은 화면에 보인 권한과 같다',()=>{
  const parts=['#write','#claude','#later','#now','#모름',' ','    ','\t','\n','\n\n','\r\n','`','```','> ','- ','$$','글','\u00a0','\u200b','{','#'];
  let seed=7;
  const next=(n:number)=>(seed=seed*48271%2147483647)%n;
  for(let i=0;i<20_000;i++){
    const input=Array.from({length:1+next(7)},()=>parts[next(parts.length)]).join('');
    for(const write of [false,true]){
      const result=read(input,{write});
      if(!result.problem)assert.equal(writeRequested(result.text),result.write,JSON.stringify(input));
    }
  }
});

test('너무 긴 글은 이유를 알리고 멈추지 않는다',()=>{
  assert.match(read('#write '+'가'.repeat(30_000)).problem!,/64KiB/);
});
