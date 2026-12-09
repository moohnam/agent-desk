import assert from 'node:assert/strict';
import {test} from 'node:test';
import {pathToken,pathDirectory} from '../../web/src/pathCompletion.ts';
import {codeMask} from '../../shared/tag-syntax.ts';

test('path tokens distinguish the routing folder and body paths at the caret',()=>{
 const token=(text:string,route=true)=>pathToken(text,text.length,route);
 assert.equal(token('@new:server:~/work/s')?.route,true);
 assert.equal(token('@new:/work/s')?.path,'/work/s');
 assert.equal(token('@p inspect ./one and ./two')?.path,'./two');
 assert.equal(token('@p inspect "./space dir/fi')?.path,'./space dir/fi');
 assert.equal(token('@p inspect src/fi')?.path,'src/fi');
 assert.equal(token('https://example.com/file'),null);
 assert.equal(token('@p #claude'),null);
 assert.equal(pathToken('./file.ts',4,false),null);
 assert.deepEqual(pathDirectory('./src/fi','host:~/project'),{directory:'host:~/project/./src/',prefix:'fi',insertPrefix:'./src/'});
 assert.equal(pathDirectory('./src/fi'),null);
 assert.equal(pathDirectory('/usr/lo','host:~/project')?.directory,'host:/usr/');
});


test('quoted path tokens retain the closing delimiter only when it exists at the caret',()=>{
 for(const quote of ['"', "'", '`']){
  const prefix='inspect '+quote+'./sou';
  const closed=pathToken(prefix+quote+' afterwards',prefix.length,false);
  assert.equal(closed?.closedQuote,true);
  assert.equal(closed?.end,prefix.length+1);
  assert.equal(closed?.path,'./sou');
  const open=pathToken(prefix,prefix.length,false);
  assert.equal(open?.closedQuote,false);
  assert.equal(open?.end,prefix.length);
 }
});

for(const quote of ['"', "'", '`']){
 test(`quoted path tokens preserve other quote characters inside ${quote} delimiters`,()=>{
  const inner=['"', "'", '`'].filter(value=>value!==quote).join('');
  const path=`./it${inner}s dir/nes`,prefix='@측정 #new 수정 ';
  const text=prefix+quote+path;
  for(const suffix of ['', ' 이후 설명', quote+' 이후 설명']){
   const closedQuote=suffix.startsWith(quote);
   assert.deepEqual(pathToken(text+suffix,text.length,false),{
    start:prefix.length,end:text.length+(closedQuote?1:0),path,route:false,quote,closedQuote,literalMode:{directory:'code',file:'code'},
   });
  }
 });
}

test('closed quote boundaries, following whitespace and URLs do not become path tokens',()=>{
 for(const quote of ['"', "'", '`']){
  for(const text of [`inspect ${quote}./space dir/file${quote}`,`inspect ${quote}./space dir/file${quote} `,`inspect ${quote}./space dir/file${quote} afterwards`,`inspect ${quote}https://example.com/file`]){
   assert.equal(pathToken(text,text.length,false),null,text);
  }
 }
 for(const text of ['inspect ./file ','https://example.com/file'])assert.equal(pathToken(text,text.length,false),null);
});

test('literal code candidates use the shared code grammar at the replacement range',()=>{
 for(const prefix of ['@측정 수정 `참고 ', '@측정 수정 `참고\n']){
  const text=prefix+'./hel';
  assert.deepEqual(pathToken(text,text.length,false)?.literalMode,{directory:null,file:null},text);
 }
 for(const prefix of ['@측정 수정 ', '@측정 수정 `참고` ', '@측정 수정\n```text\n참고\n```\n']){
  const text=prefix+'./hel';
  assert.deepEqual(pathToken(text,text.length,false)?.literalMode,{directory:'code',file:'code'},text);
 }
 for(const quote of ['"', "'", '`']){
  const text='@측정 수정 '+quote+'./hel'+quote+' 이후 설명';
  const caret=text.indexOf('./hel')+'./hel'.length;
  assert.deepEqual(pathToken(text,caret,false)?.literalMode,{directory:'code',file:'code'},text);
 }
});


test('paths inside existing code keep the surrounding suffix tag literal',()=>{
 const prefix='@측정 수정 `참고 ./hel',text=prefix+' #new 이후 설명`';
 assert.deepEqual(pathToken(text,prefix.length,false)?.literalMode,{directory:'plain',file:'plain'});
});


test('file separator keeps a suffix backtick separate while directory insertion is unsafe',()=>{
 const prefix='./hel',text=prefix+'` #new';
 assert.deepEqual(pathToken(text,prefix.length,false)?.literalMode,{directory:null,file:'code'});
});


test('locally masked replacement is rejected when it exposes a suffix control tag',()=>{
 const prefix='`./hel',text=prefix+' #new`',replacement='`./path`  #new`';
 assert.equal(codeMask(replacement).slice(1,7),'\0'.repeat(6));
 assert.ok(!codeMask(text).includes('#new'));
 assert.ok(codeMask(replacement).includes('#new'));
 assert.deepEqual(pathToken(text,prefix.length,false)?.literalMode,{directory:null,file:null});
});
