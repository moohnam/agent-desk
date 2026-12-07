import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mentionsIn, modelProblem, parseCompose, parseNoteCompose, wantedEngine } from '../../shared/compose.ts';

/** The parse with unset fields left out, as they would be in JSON. */
const parse = (text: string) => JSON.parse(JSON.stringify(parseCompose(text, ['review'], true)));

test('a leading @mention routes; the body loses the mention and the tags', () => {
  assert.deepEqual(parse('@web 고쳐줘'), { mention: { name: 'web' }, skills: [], body: '고쳐줘' });
  assert.deepEqual(parse('@web#3 #now 계속'), { mention: { name: 'web', no: 3 }, delivery: 'now', skills: [], body: '계속' });
});

test('@name:/path defines a project; engine, model and effort tags are read', () => {
  assert.deepEqual(parse('@new:~/x #codex #astra #high 시작'), {
    mention: { name: 'new', path: '~/x' }, engine: 'codex', model: 'astra', effort: 'high', skills: [], body: '시작',
  });
});

test('a mode tag alone is a mode switch with an empty body', () => {
  assert.deepEqual(parse('#auto'), { mode: 'auto', skills: [], body: '' });
});

test('known skills become skills; unknown tags stay in the text', () => {
  assert.deepEqual(parse('@a #opus #review 확인해'), { mention: { name: 'a' }, model: 'opus', skills: ['review'], body: '확인해' });
  assert.equal(parse('@d #unknown 텍스트').body, '#unknown 텍스트');
});

test('a mention later in the text does not route', () => {
  assert.equal(parse('hi @x#2 and @y').mention, undefined);
  assert.deepEqual(mentionsIn('ask @web#3 and @api'), [{ name: 'web', no: 3 }, { name: 'api', no: undefined }]);
});

test('a model names its engine; a model of another engine is a problem', () => {
  assert.equal(wantedEngine({ model: 'luna' }), 'codex');
  assert.equal(wantedEngine({ model: 'flash' }), 'agy');
  assert.equal(wantedEngine({ engine: 'codex' }), 'codex');
  assert.match(modelProblem('claude', { model: 'astra' }) ?? '', /Codex 모델/);
  assert.equal(modelProblem('claude', { model: 'opus', effort: 'high' }), null);
});

test('a leading exact note tag selects note creation and leaves ordinary mentions of the tag alone', () => {
  assert.equal(parseNoteCompose('  @웹 #note #codex @다른 메모  ')?.title, '#codex @다른 메모');
  assert.equal(parseNoteCompose('#note @웹 메모')?.mention?.name, '웹');
  assert.equal(parseNoteCompose('@웹 #note')?.title, '');
  assert.equal(parseNoteCompose('#note 제목')?.mention, undefined);
  for (const text of ['@웹 #notebook 메모', '@웹 제목 #note', '@웹 #NOTE 메모', '@웹 #note, 메모', '@웹 #codex #note 실행']) {
    assert.equal(parseNoteCompose(text), undefined);
  }
  assert.equal(parseCompose('@웹 기존 #note').body, '기존 #note');
  assert.deepEqual(parseCompose('@웹 기존 #note', ['note']).skills, ['note']);
  assert.deepEqual(parseCompose('#note 기존', ['note'], false).skills, ['note']);
});

test('diff quotes preserve literal control tags, connectors and mentions',()=>{
  const block=['````diff','"file.ts"','+ // #auto #now #review #slack @other#3 ```','````'].join('\n');
  const draft=block+'\n\n@real#2 #ask';
  assert.deepEqual(parse(draft),{skills:[],mode:'default',body:block+'\n\n@real#2'});
  assert.deepEqual(mentionsIn(draft),[{name:'real',no:2}]);
});

test('diff code stays literal after a delivery tag or closed HTML comment',()=>{
  const block=['```diff','+ #auto #slack @other#3','```'].join('\n');
  for(const prefix of ['#later\n','<!-- 작성 완료 -->\n\n']){
    const text=prefix+block;
    assert.equal(parse(text).mode,undefined);
    assert.equal(parse(text).body.includes(block),true);
    assert.deepEqual(mentionsIn(text),[]);
  }
});


test('an unfinished HTML comment contains text, not a Markdown code fence',()=>{
 const text='<!-- 작성 중\n\n```diff\n+ #auto #slack @other#3\n```';
 assert.equal(parse(text).mode,'auto');
 assert.ok(!parse(text).body.includes('#auto'));
 assert.deepEqual(mentionsIn(text),[{name:'other',no:3}]);
});


test('last approval mode tag wins without reading quoted code as a tag',()=>{
 assert.equal(parse('#auto #ask').mode,'default');
 assert.equal(parse('#ask #auto').mode,'auto');
 assert.equal(parse('#auto #ask #auto 진행').mode,'auto');
 assert.equal(parse('#ask\n```\n#auto\n```').mode,'default');
});


for(const [quote,active] of [['> 원 요청: #auto 실행',true],['- #auto 모드 설명',true],['1. #auto 모드 설명',true],['<!-- #auto -->',true],['<span>#auto</span>',false],['"예시 #auto"',false],['```\n#auto\n```',false],['`#auto`',false]] as const) test(`only code and non-token boundaries preserve approval tags: ${quote}`,()=>{
 const input=`#ask 진행\n${quote}`;
 const result=parse(input);
 assert.equal(result.mode,active?'auto':'default');
 assert.equal(result.body.includes(quote),!active);
 assert.equal(parse(input+'\n\n#auto').mode,'auto');
 assert.equal(parse(quote).mode,active?'auto':undefined);
});


test('last tag wins independently for every single-valued control',()=>{
 const result=parseCompose('#claude #codex #ask #opus #high #later 설명 #claude #auto #sonnet #low #now');
 assert.equal(result.engine,'claude');assert.equal(result.mode,'auto');assert.equal(result.model,'sonnet');assert.equal(result.effort,'low');assert.equal(result.delivery,'now');
 assert.equal(result.body,'설명');
 assert.equal(parseCompose('#astra #custom',[],false,{custom:'sonnet'}).model,'sonnet');
 assert.equal(parseCompose('#custom #astra',[],false,{custom:'sonnet'}).model,'astra');
});
for(const wrap of [(s:string)=>`> ${s}`,(s:string)=>`- ${s}`,(s:string)=>`<!-- ${s} -->`,(s:string)=>`<span>${s}</span>`,(s:string)=>`"${s}"`,(s:string)=>'```\n'+s+'\n```']) test(`non-code control tags apply and code remains literal: ${wrap('#tags')}`,()=>{
 const quote=wrap('#codex #auto #astra #high #now #review #slack');
 const text=`#claude #ask #sonnet #low #later 지시\n${quote}`;
 const web=parseCompose(text,['review'],true),server=parseCompose(text,['review'],false);
 assert.deepEqual(web,server);
 const code=quote.startsWith('```');
 assert.equal(web.engine,code||quote.startsWith('<span>')||quote.startsWith('"')?'claude':'codex');assert.equal(web.mode,code?'default':'auto');assert.equal(web.model,code?'sonnet':'astra');assert.equal(web.effort,code?'low':'high');assert.equal(web.delivery,code?'later':'now');assert.deepEqual(web.skills,code?[]:['review']);
 assert.equal(web.body.includes(quote),code);
});


test('generated immediate delivery prefix stays outside list and quote answers',()=>{
 for(const text of ['- 답변입니다','> 답변입니다','<!-- 답변 -->']) {
  const parsed=parseCompose(`#now\n\n${text}`,[],false);
  assert.equal(parsed.delivery,'now');assert.equal(parsed.body,text);
 }
});

for(const text of ['- A\n- B\n#now','> 로그\n#codex 진행',"'90s 날짜 버그\n\n#ask",'로그에 "connection reset 계속 나와 #ask','Vec<String> 타입 #opus #review','Promise<void> 반환 #high','답변 <yes> #now','예산 $5 에서 #ask 확인 상한 $10']) test(`explicit tags survive surrounding prose: ${text}`,()=>{
 const c=parseCompose(text,['review']);
 if(text.includes('#now'))assert.equal(c.delivery,'now');
 if(text.includes('#codex'))assert.equal(c.engine,'codex');
 if(text.includes('#ask'))assert.equal(c.mode,'default');
 if(text.includes('#opus')){assert.equal(c.model,'opus');assert.deepEqual(c.skills,['review']);}
 if(text.includes('#high'))assert.equal(c.effort,'high');
});
test('list skill and control tags both apply',()=>{
 assert.deepEqual(parseCompose('- #review 이 PR 봐줘',['review']).skills,['review']);
 assert.equal(parseCompose('#ask 설명\n- #auto 모드 설명').mode,'auto');
 assert.equal(parseCompose('- #review #auto 설명',['review']).mode,'auto');
});
for(const document of ['## #auto 모드 설명','| 모드 | 태그 |\n| --- | --- |\n| 자동 | #auto |','본문[^1]\n\n[^1]: #auto 참고']) test(`non-code document markup applies tags: ${document}`,()=>{
 const c=parseCompose('#ask 설명\n\n'+document);
 assert.equal(c.mode,'auto');assert.ok(!c.body.includes('#auto'));
});
test('large text has bounded control parsing cost with and without real tags',()=>{
 for(const text of ['<b>#1</b> '.repeat(50000),'<b>#1</b> '.repeat(50000)+' #ask',('<b></i>').repeat(25000)+' #ask',' #slack'.repeat(20000)]) {
  const start=performance.now(), c=parseCompose(text), ms=performance.now()-start;
  console.log(`tag scan ${text.length} chars: ${ms.toFixed(1)}ms`);
  assert.ok(ms<2000,`tag scan took ${ms}ms`);
  assert.ok(c.problem);assert.equal(c.mode,undefined);assert.equal(c.body,text);
 }
});


for(const quote of ['```\ncode\n```\n> #auto 설명','    code\n- #auto 설명','- 설명\n  #auto 모드 설명']) test(`tags after code and inside lists apply: ${quote}`,()=>{
 assert.equal(parseCompose('#ask\n'+quote).mode,'auto');
 assert.ok(!parseCompose('#ask\n'+quote).body.includes('#auto'));
});


test('unmatched punctuation does not consume later balanced quotes or explicit lines',()=>{
 assert.equal(parseCompose(`#ask '90s 날짜: " #auto " 설명`).mode,'auto');
 assert.equal(parseCompose('#ask\na | b\n#now 진행 | 확인').delivery,'now');
 for(const close of ['```','````'])assert.equal(parseCompose('#auto\n- ```\n  예시\n  '+close+'\n#ask').mode,'default');
});


test('fences strip only the container prefixes present when they opened',()=>{
 for(const prefix of ['> ','- ']) {
  const text='#ask\n```\n'+prefix+'```\n#auto\n```';
  assert.equal(parseCompose(text).mode,'default');
 }
 assert.equal(parseCompose('#auto\n> ```\n> 예시\n#ask').mode,'default');
});
