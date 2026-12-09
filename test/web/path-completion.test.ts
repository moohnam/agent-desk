import assert from 'node:assert/strict';
import {test} from 'node:test';
import {pathToken,pathDirectory} from '../../web/src/pathCompletion.ts';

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
