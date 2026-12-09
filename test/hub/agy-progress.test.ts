import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

for (const streaming of [true, false]) test('AGY preserves text across steer and message boundaries, streaming=' + streaming, () => {
  const dir = mkdtempSync(join(tmpdir(),'agy-progress-'));
  try {
    const cli = join(dir,'agy');
    writeFileSync(cli, `#!/usr/bin/env node
import {createInterface} from 'node:readline';
import {writeFileSync} from 'node:fs';
const reply=(id,result)=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
const chunk=(text,messageId)=>console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'native',update:{sessionUpdate:'agent_message_chunk',messageId,content:{type:'text',text}}}}));
let original;
for await(const line of createInterface({input:process.stdin})){
  const r=JSON.parse(line);
  if(r.id==='text-ready' && r.error?.code===-32601){writeFileSync('ready','');continue;}
  if(r.method!=='session/prompt'){reply(r.id,r.method==='session/new'?{sessionId:'native'}:{protocolVersion:1});continue;}
  if(!original){
    original=r.id; chunk('검토를 ','one'); chunk('시작','one');
    // The reply proves the adapter consumed the preceding chunks before steering flushes them.
    console.log(JSON.stringify({jsonrpc:'2.0',id:'text-ready',method:'test/text-ready'}));
    ${streaming ? "setTimeout(()=>chunk('했습니다.','one'),650);" : ''}
  } else if(r.params.prompt[0].text==='next'){
    chunk('다음 ','four');
    chunk('이전 원본 말미','one');
    chunk('이전 추가 지시 말미','three');
    chunk('대답','four');
    reply(r.id,{stopReason:'end_turn'});
  } else {
    chunk('이어서','one');
    chunk('**작성','two'); chunk(' 중**','two');
    reply(original,{stopReason:'end_turn'});
    chunk('마쳤습니다.','three');
    const finished=id=>({jsonrpc:'2.0',id,result:{stopReason:'end_turn'}});
    const stale={jsonrpc:'2.0',method:'session/update',params:{sessionId:'native',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'종료 뒤 출력'}}}};
    process.stdout.write([finished(r.id),stale].map(v=>JSON.stringify(v)).join('\\n')+'\\n');
    setTimeout(()=>chunk('늦은 이전 출력','three'),25);
  }
}
`,{mode:0o755});
    const adapter = new URL('../../hub/src/runner/agy.ts',import.meta.url).href;
    const run = spawnSync(process.execPath,['--input-type=module','-e',`
import {startAgy} from ${JSON.stringify(adapter)};
import {existsSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import assert from 'node:assert/strict';
const posts=[]; let done=0;
const engine=startAgy({sessionId:'test',cwd:process.cwd(),prompt:'begin',permissionMode:'default',assistantStreaming:${streaming},emit(m){
  if(m.event?.kind==='assistant') posts.push(m.event);
  if(m.event?.state==='turn_done') done++;
}});
try {
  while(!existsSync('ready')) await wait(5);
  if(${streaming}) {
    while(posts.length<2) await wait(5);
    assert.equal(posts[0].text,'검토를 시작');
    assert.equal(posts[0].streamId,posts[1].streamId);
    assert.deepEqual(posts.map(p=>p.revision),[1,2]);
  }
  else assert.equal(posts.length,0);
  engine.send('continue',undefined,true);
  engine.send('next');
  while(done<2) await wait(5);
  await wait(300);
  assert.deepEqual(posts.map(p=>p.text),['검토를 시작',...(${streaming}?['검토를 시작했습니다.','검토를 시작했습니다.']:[]),'이어서','**작성 중**','마쳤습니다.','다음 대답']);
  if(${streaming}) {
    assert.equal(posts[2].streamComplete,true);
    assert.equal(posts[2].streamId,posts[0].streamId);
    assert.equal(posts[2].revision,3);
    assert.equal(posts[3].streamId,undefined);
  }
  else assert.ok(posts.every(p=>p.streamId===undefined));
} finally {engine.close();}
`],{cwd:dir,env:{...process.env,AGY_BIN:cli},encoding:'utf8',timeout:10000});
    assert.equal(run.status,0, run.stderr || String(run.error));
  } finally {rmSync(dir,{recursive:true,force:true});}
});
