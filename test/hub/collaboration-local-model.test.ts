import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {piRun} from '../../hub/src/collaboration/pi.ts';
import {LocalProblem,personalModel} from '../../hub/src/collaboration/runner.ts';
import {REMOVALS,removeLike} from './locked-folder.ts';

/** A local model server with a Pi registration of its own, and a Pi that prints `answers`. */
async function fixture(t:TestContext,provider:'omlx'|'lmstudio'){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-local-model-'))),cwd=join(dir,'link','model');
  for(const path of [cwd,join(dir,'home')])mkdirSync(path,{recursive:true});
  const asked:string[]=[],state={loaded:[] as {id:string;config?:{context_length:number}}[]};
  const server=createServer((req,res)=>{
    asked.push(`${req.method} ${req.url}`);
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify(provider==='omlx'?{data:[{id:'one'}]}
      :{models:[{type:'llm',key:'one',max_context_length:32768,loaded_instances:state.loaded}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  writeFileSync(join(dir,'home','models.json'),JSON.stringify({providers:{[provider]:{baseUrl:`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    models:[{id:'one',contextWindow:32768,maxTokens:4096}]}}}));
  const saved={PI_CODING_AGENT_DIR:process.env.PI_CODING_AGENT_DIR,PI_BIN:process.env.PI_BIN};
  Object.assign(process.env,{PI_CODING_AGENT_DIR:join(dir,'home'),PI_BIN:join(dir,'pi')});
  const folders=new Set<string>();
  t.after(()=>{
    for(const [name,value] of Object.entries(saved))if(value===undefined)delete process.env[name];else process.env[name]=value;
    server.closeAllConnections();server.close();
    for(const path of [dir,...folders])rmSync(path,{recursive:true,force:true});
  });
  const answers=(...messages:[stopReason:string,text:string,errorMessage?:string][])=>{
    writeFileSync(join(dir,'out'),[{type:'session',id:'native'},...messages.map(([stopReason,text,errorMessage])=>
      ({type:'message_end',message:{role:'assistant',content:text?[{type:'text',text}]:[],stopReason,errorMessage}}))].map(m=>JSON.stringify(m)+'\n').join(''));
    writeFileSync(join(dir,'pi'),`#!/bin/sh\npwd > '${join(dir,'cwd')}'\ncat > /dev/null\ncat '${join(dir,'out')}'\n`,{mode:0o755});
  };
  const ask=async()=>{
    try{return (await personalModel(cwd)('pi',undefined,'x',new AbortController().signal)).output;}
    finally{folders.add(readFileSync(join(dir,'cwd'),'utf8').trim());}
  };
  /** The model entry a run would give to Pi. */
  const entry=async()=>{
    const run=await piRun(cwd,undefined,{},{});
    folders.add(run.cwd);
    try{
      assert.equal(run.args[run.args.indexOf('--model')+1],'one');
      return JSON.parse(readFileSync(join(run.env.PI_CODING_AGENT_DIR!,'models.json'),'utf8')).providers[provider].models[0];
    }finally{run.cleanup();}
  };
  return {dir,answers,ask,entry,state,asked};
}

for(const how of REMOVALS)test(`Pi의 임시 폴더를 지우지 못해도 정상 답을 돌려주고, 로그인 값은 남기지 않는다 (${how})`,async t=>{
  const {answers,ask,dir}=await fixture(t,'omlx'),script=join(dir,'pi');
  answers(['stop','답변']);
  removeLike(t,how);
  // Leaves something in its home that cannot be removed.
  writeFileSync(script,readFileSync(script,'utf8')+`echo "$HOME" > '${join(dir,'left')}'\nfor n in a z; do mkdir "$HOME/$n"; touch "$HOME/$n/file"; chmod 500 "$HOME/$n"; done\n`);
  try{assert.equal(await ask(),'답변');}
  finally{
    const home=readFileSync(join(dir,'left'),'utf8').trim();
    const left=readdirSync(home,{recursive:true}).map(String).sort();
    for(const name of ['a','z'])chmodSync(join(home,name),0o700);
    rmSync(home,{recursive:true});
    assert.deepEqual(left,['a','a/file','z','z/file'],'지우지 못하는 것만 남는다');
  }
});

test('Pi의 마지막 답이 끝까지 나왔을 때만 완료로 본다',async t=>{
  const {answers,ask}=await fixture(t,'omlx');
  answers(['stop','답변']);
  assert.equal(await ask(),'답변');
  answers(['length','{"action":"edit","path":"a","text":"잘린']);
  await assert.rejects(ask(),e=>e instanceof LocalProblem&&/출력 한도/.test(e.message)&&!e.message.includes('잘린'));
  answers(['stop','먼저 한 말'],['length','잘린']);
  await assert.rejects(ask(),/출력 한도/);
  answers(['aborted','멈춘']);
  await assert.rejects(ask(),e=>e instanceof LocalProblem&&/끝내지 못했습니다/.test(e.message));
  answers(['stop','먼저 한 말'],['error','','서버 꺼짐']);
  await assert.rejects(ask(),/처리하지 못했습니다.*서버 꺼짐/);
  // Pi compacts a session that grew too long and answers again by itself.
  answers(['error','','context length exceeded'],['stop','복구한 답']);
  assert.equal(await ask(),'복구한 답');
});

test('LM Studio 모델은 요청에 쓰는 이름으로 이미 올라와 있을 때만 쓴다',async t=>{
  const {entry,state,asked}=await fixture(t,'lmstudio');
  const at=(id:string,context_length:number)=>({id,config:{context_length}});
  await assert.rejects(entry(),/one 모델을 먼저 올려 주세요/);
  // Asking by a name that is not loaded could load a second copy.
  state.loaded=[at('one:2',32768)];
  await assert.rejects(entry(),/다른 이름\(one:2\)/);
  state.loaded=[at('one',32768)];
  assert.deepEqual([(await entry()).contextWindow,(await entry()).maxTokens],[32768,4096]);
  state.loaded=[at('one:2',2048),at('one',8192)];
  const {contextWindow,maxTokens}=await entry();
  assert.deepEqual([contextWindow,maxTokens],[8192,2048],'요청을 받을 모델의 컨텍스트만 따른다');
  assert.deepEqual([...new Set(asked)],['GET /api/v1/models'],'모델을 올리거나 내리지 않는다');
});
