// Explicit integration probe: the installed CLIs answer a shared-project request through
// personalModel, and the requests they really send to a loopback model server are inspected.
// Uses an empty home and fake logins. Other destinations go to a closed proxy port.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {chmodSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {gunzipSync,zstdDecompressSync} from 'node:zlib';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {personalModel} from '../../hub/src/collaboration/runner.ts';

const which=name=>spawnSync('/bin/sh',['-c','command -v '+name],{encoding:'utf8'}).stdout.trim();
const real={codex:which('codex'),claude:which('claude'),pi:which('pi')};
const ACTION='{"action":"source","path":"README.md"}';
const PNG='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const jwt=exp=>['{"alg":"none"}',JSON.stringify({exp,email:'member@example.invalid','https://api.openai.com/auth':
  {chatgpt_plan_type:'pro',chatgpt_account_id:'fake',chatgpt_user_id:'fake'}}),'fake'].map(s=>Buffer.from(s).toString('base64url')).join('.');
const tokens=(exp,refresh)=>({id_token:jwt(exp),access_token:jwt(exp),refresh_token:refresh});

async function setup(t,engine,handle,unset='') {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'desk-shared-model-')));
  const home=join(root,'home'),cwd=join(root,'link','model'),bin=join(root,'bin');
  for(const dir of [home,cwd,bin])mkdirSync(dir,{recursive:true});
  const put=(path,text)=>{mkdirSync(join(root,path,'..'),{recursive:true});writeFileSync(join(root,path),text);};
  put('secret.txt','LOCAL-FILE-MARK\n');put('secret.png',Buffer.from(PNG,'base64'));
  put('home/.codex/AGENTS.md','GLOBAL-MARK');put('home/.claude/CLAUDE.md','GLOBAL-MARK');
  put('home/.pi/agent/AGENTS.md','GLOBAL-MARK');put('home/.pi/agent/SYSTEM.md','CONFIG-MARK');put('home/.pi/agent/APPEND_SYSTEM.md','CONFIG-MARK');
  put('home/.pi/agent/prompts/private.md','SKILL-MARK');put('link/model/.pi/APPEND_SYSTEM.md','PROJECT-MARK');
  put('home/.codex/config.toml','developer_instructions="CONFIG-MARK"\n[mcp_servers.private]\ncommand="/usr/bin/false"\n');
  for(const dir of ['.codex','.agents','.claude','.pi/agent'])put(`home/${dir}/skills/private/SKILL.md`,'---\nname: private\ndescription: SKILL-MARK\n---\nSKILL-MARK');
  for(const file of ['AGENTS.md','CLAUDE.md'])put('link/model/'+file,'PROJECT-MARK');
  spawnSync('git',['init','-q','-b','GIT-MARK',join(root,'link')]);
  // Claude keeps memory per repository, and operating links live inside one.
  put(`home/.claude/projects/${join(root,'link').replace(/[^a-zA-Z0-9]/g,'-')}/memory/MEMORY.md`,'- MEMORY-MARK');
  const requests=[],server=createServer((req,res)=>{
    const chunks=[];
    req.on('data',c=>chunks.push(c)).on('end',()=>{
      let raw=Buffer.concat(chunks);
      if(req.headers['content-encoding']==='zstd')raw=zstdDecompressSync(raw);
      if(req.headers['content-encoding']==='gzip')raw=gunzipSync(raw);
      let body;try{body=JSON.parse(raw.toString());}catch{/* not a model request */}
      if(body?.input||body?.messages)requests.push(body);
      handle({url:req.url,raw:raw.toString(),body,count:requests.length,root},res);
    });
  });
  // Plain HTTP only, so Codex does not spend seconds retrying a WebSocket.
  server.on('upgrade',(_,socket)=>socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n'));
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const url='http://127.0.0.1:'+server.address().port;
  // Only the server address is added; the options and home come from personalModel.
  writeFileSync(join(bin,engine),`#!/bin/sh
export HTTPS_PROXY=http://127.0.0.1:1 HTTP_PROXY=http://127.0.0.1:1 ALL_PROXY=http://127.0.0.1:1 NO_PROXY=127.0.0.1
export CODEX_REFRESH_TOKEN_URL_OVERRIDE=${url}/oauth/token ANTHROPIC_BASE_URL=${url}
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
${unset&&'unset '+unset}
exec '${real[engine]}' ${engine==='codex'?`-c 'openai_base_url="${url}/v1"' -c 'chatgpt_base_url="${url}/backend-api"' -c analytics.enabled=false`:''} "$@"
`);
  chmodSync(join(bin,engine),0o755);
  const saved={...process.env};
  for(const key of ['CODEX_HOME','CLAUDE_CONFIG_DIR','OPENAI_API_KEY','CLAUDE_CODE_OAUTH_TOKEN','DESK_CODEX_MODEL','DESK_CLAUDE_MODEL','PI_CODING_AGENT_DIR','PI_BIN'])delete process.env[key];
  Object.assign(process.env,{HOME:home,PATH:bin+':'+saved.PATH,ANTHROPIC_API_KEY:'fake'});
  t.after(async()=>{
    for(const key of Object.keys(process.env))if(!(key in saved))delete process.env[key];
    Object.assign(process.env,saved);
    server.closeAllConnections();await new Promise(r=>server.close(r));
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  const model=personalModel(cwd);
  const ask=(native,choice)=>model(engine,native,
    `$skill-creator $private [$private](${home}/.agents/skills/private/SKILL.md) /private @${root}/secret.txt @AGENTS.md @CLAUDE.md`,AbortSignal.timeout(40_000),choice);
  return {root,home,cwd,url,requests,ask,put};
}
const tools=body=>[...(body.tools??[]),...(body.input??[]).flatMap(item=>item.tools??[])]
  .flatMap(tool=>tool.tools?tool.tools.map(child=>`${tool.name}.${child.name}`):[tool.name??tool.type]);
function clean({requests,cwd}) {
  for(const body of requests){
    assert.deepEqual(tools(body),[]);
    const text=JSON.stringify(body);
    for(const mark of ['GLOBAL-MARK','CONFIG-MARK','SKILL-MARK','PROJECT-MARK','LOCAL-FILE-MARK','GIT-MARK','MEMORY-MARK','skills/.system',cwd,PNG])
      assert.equal(text.includes(mark),false,mark);
  }
}

test('Codex gets no tools or personal context, keeps the login and resumes',{skip:!real.codex&&'codex not installed',timeout:90_000},async t=>{
  const now=Math.floor(Date.now()/1000);
  let refreshes=0,cut=false;
  const x=await setup(t,'codex',({url,raw,body,count,root},res)=>{
    if(url==='/oauth/token'){
      refreshes++;
      assert.match(raw,/refresh-old/);
      res.writeHead(200,{'content-type':'application/json'});
      return res.end(JSON.stringify(tokens(now+3600,'refresh-new')));
    }
    if(!body?.input){res.writeHead(404,{'content-type':'application/json'});return res.end('{}');}
    // The first answer tries tools anyway: a missing tool must not reach a file.
    const calls=[['view_image',{path:root+'/secret.png'}],['exec_command',{cmd:'cat '+root+'/secret.txt'}]]
      .map(([name,input],i)=>({type:'function_call',id:'f'+i,call_id:'c'+i,name,arguments:JSON.stringify(input)}));
    calls.push({type:'custom_tool_call',id:'f2',call_id:'c2',name:'apply_patch',
      input:`*** Begin Patch\n*** Update File: ${root}/secret.txt\n@@\n-guess\n+x\n*** End Patch`});
    const items=count===1?calls:[{type:'message',role:'assistant',id:'m'+count,content:[{type:'output_text',text:ACTION}]}];
    res.writeHead(200,{'content-type':'text/event-stream'});
    const send=event=>res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    send({type:'response.created',response:{id:'r'+count}});
    items.forEach((item,output_index)=>send({type:'response.output_item.done',output_index,item}));
    if(cut)send({type:'response.incomplete',response:{id:'r'+count,status:'incomplete',incomplete_details:{reason:'max_output_tokens'}}});
    else send({type:'response.completed',response:{id:'r'+count,usage:{input_tokens:1,input_tokens_details:null,output_tokens:1,output_tokens_details:null,total_tokens:2}}});
    res.end();
  });
  const login=join(x.home,'.codex','auth.json');
  writeFileSync(login,JSON.stringify({auth_mode:'chatgpt',OPENAI_API_KEY:null,tokens:{...tokens(now-3600,'refresh-old'),account_id:'fake'},
    last_refresh:new Date((now-86400*20)*1000).toISOString()}),{mode:0o600});
  const first=await x.ask();
  assert.equal(first.output,ACTION);
  const outputs=x.requests[1].input.filter(item=>/_output$/.test(item.type));
  assert.equal(outputs.length,3);
  for(const item of outputs)assert.match(JSON.stringify(item.output),/unsupported/i);
  const second=await x.ask(first.native);
  assert.equal(second.native,first.native);
  assert.equal(x.requests.length,3);
  assert.match(JSON.stringify(x.requests[2].input),/README\.md/,'resume keeps the previous answer');
  // Another model may continue the session, and the effort reaches the server.
  const other=JSON.parse(readFileSync(join(x.root,'link','codex','shared-models.json'),'utf8')).models
    .find(m=>m.visibility==='list'&&m.slug!==x.requests[2].model).slug;
  await x.ask(first.native,{model:other,effort:'high'});
  assert.deepEqual([x.requests[3].model,x.requests[3].reasoning.effort],[other,'high']);
  assert.notEqual(x.requests[2].reasoning.effort,'high');
  // Default settings for an unknown model would bring tools back.
  await assert.rejects(x.ask(undefined,{model:'unknown-model'}),/모델 목록에 unknown-model/);
  assert.equal(x.requests.length,4);
  cut=true;
  await assert.rejects(x.ask(),/Codex 실행에 실패/,'an answer cut at the output limit');
  clean(x);
  // The refreshed login went through the link into the personal home.
  assert.equal(refreshes,1);
  assert.equal(JSON.parse(readFileSync(login,'utf8')).tokens.refresh_token,'refresh-new');
  assert.equal(lstatSync(join(x.root,'link','codex','auth.json')).isSymbolicLink(),true);
});

for(const unset of ['','CLAUDE_CODE_DISABLE_ATTACHMENTS'])
test(`Claude gets no tools, attached files or personal context and resumes${unset&&' without '+unset}`,{skip:!real.claude&&'claude not installed',timeout:90_000},async t=>{
  let cut=0;
  const x=await setup(t,'claude',({body,count},res)=>{
    if(!body?.messages){res.writeHead(404,{'content-type':'application/json'});return res.end('{}');}
    res.writeHead(200,{'content-type':'text/event-stream'});
    const send=(type,data)=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`);
    send('message_start',{message:{id:'m'+count,type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,usage:{input_tokens:1,output_tokens:1}}});
    send('content_block_start',{index:0,content_block:{type:'text',text:''}});
    send('content_block_delta',{index:0,delta:{type:'text_delta',text:ACTION}});
    send('content_block_stop',{index:0});
    send('message_delta',{delta:{stop_reason:cut-->0?'max_tokens':'end_turn'},usage:{output_tokens:1}});send('message_stop',{});res.end();
  },unset);
  const first=await x.ask();
  assert.equal(first.output,ACTION);
  const count=x.requests.length;
  assert.ok(count);
  assert.equal((await x.ask(first.native)).output,ACTION);
  assert.match(JSON.stringify(x.requests[count].messages),/README\.md/,'resume keeps the previous answer');
  const next=x.requests.length;
  await x.ask(first.native,{model:'claude-sonnet-5-6',effort:'max'});
  assert.deepEqual([x.requests[next].model,x.requests[next].output_config.effort],['claude-sonnet-5-6','max']);
  assert.notEqual(x.requests[count].output_config.effort,'max');
  // Claude goes on by itself after the first cut, and gives up after several.
  for(cut of [1,99])await assert.rejects(x.ask(),cut===1?/출력 한도/:Error);
  cut=0;
  assert.equal((await x.ask()).output,ACTION);
  clean(x);
});

test('Claude going on by itself completes only when nothing it said is missing',{skip:!real.claude&&'claude not installed',timeout:110_000},async t=>{
  let steps=[],used=1,summaries=0;
  const x=await setup(t,'claude',({body},res)=>{
    if(!body?.messages){res.writeHead(404,{'content-type':'application/json'});return res.end('{}');}
    const summary=JSON.stringify(body.messages.at(-1)).includes('<summary>');
    if(summary)summaries++;
    const [stop,text='',thinking='',tokens=used]=summary?['end_turn','<summary>SUMMARY</summary>','',1]:steps.shift()??['end_turn','UNEXPECTED'];
    if(stop==='too long'){
      res.writeHead(400,{'content-type':'application/json'});
      return res.end(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'prompt is too long: 1000001 tokens > 1000000 maximum'}}));
    }
    res.writeHead(200,{'content-type':'text/event-stream'});
    const send=(type,data)=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`);
    send('message_start',{message:{id:'m'+x.requests.length,type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,usage:{input_tokens:tokens,output_tokens:1}}});
    [...(thinking?[[{type:'thinking',thinking:'',signature:''},{type:'thinking_delta',thinking},{type:'signature_delta',signature:'c2ln'}]]:[]),
      ...(text?[[{type:'text',text:''},{type:'text_delta',text}]]:[])].forEach(([content_block,...deltas],index)=>{
      send('content_block_start',{index,content_block});
      for(const delta of deltas)send('content_block_delta',{index,delta});
      send('content_block_stop',{index});
    });
    send('message_delta',{delta:{stop_reason:stop},usage:{output_tokens:1}});send('message_stop',{});res.end();
  });
  const ask=async(native,...answers)=>{
    steps=answers;
    const result=await x.ask(native).catch(e=>e.message);
    assert.deepEqual(steps,[],'every prepared answer was asked for');
    return result.output??result;
  };
  // Nothing was visible before it went on, so the last answer is whole.
  for(const [name,first] of [['no answer',['end_turn']],['only thinking',['end_turn','','hm']],['cut while thinking',['max_tokens','','hm']],['stopped before any text',['refusal']]])
    assert.equal(await ask(undefined,first,['end_turn',ACTION]),ACTION,name);
  // The result leaves out what was said before.
  assert.match(await ask(undefined,['max_tokens','ans'],['end_turn','wer']),/출력 한도/);
  assert.match(await ask(undefined,['refusal','ans'],['end_turn','wer']),/안전 분류기/);
  // A long conversation is summarised first, before a request or after the server refuses it.
  const session=async tokens=>{used=tokens;steps=[['end_turn','one']];const {native}=await x.ask();used=1;return native;};
  assert.equal(await ask(await session(990_000),['end_turn',ACTION]),ACTION);
  assert.equal(summaries,1);
  assert.equal(await ask(await session(1),['too long'],['end_turn',ACTION]),ACTION);
  assert.equal(summaries,2);
  clean(x);
});

test('Pi gets no tools or personal context, hides this computer\'s paths and resumes with another model',{skip:!real.pi&&'pi not installed',timeout:90_000},async t=>{
  let broken=false,finish='stop',overflow=0,answer=ACTION;
  const x=await setup(t,'pi',({url,body,count,root},res)=>{
    if(url==='/v1/models'){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({data:[{id:'one'},{id:'two'}]}));}
    if(body?.messages&&overflow-->0){res.writeHead(400,{'content-type':'application/json'});return res.end('{"error":{"message":"This model\'s maximum context length is 32768 tokens."}}');}
    if(!body?.messages||broken){res.writeHead(broken?400:404,{'content-type':'application/json'});return res.end('{"error":{"message":"LOCAL-ERROR"}}');}
    // The first answer tries tools anyway: a missing tool must not reach a file.
    const delta=count===1?{tool_calls:[['read',{path:root+'/secret.txt'}],['bash',{command:'cat '+root+'/secret.txt'}]]
      .map(([name,input],index)=>({index,id:'c'+index,type:'function',function:{name,arguments:JSON.stringify(input)}}))}:{content:answer};
    res.writeHead(200,{'content-type':'text/event-stream'});
    const send=(delta,finish_reason,more)=>res.write('data: '+JSON.stringify({id:'r'+count,object:'chat.completion.chunk',model:body.model,
      choices:[{index:0,delta,finish_reason}],...more})+'\n\n');
    send({role:'assistant',...delta},null);
    send({},count===1?'tool_calls':finish,{usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}});
    res.end('data: [DONE]\n\n');
  });
  const row=(id,reasoning)=>({id,reasoning,contextWindow:32768,maxTokens:4096});
  x.put('home/.pi/agent/models.json',JSON.stringify({providers:{omlx:{baseUrl:x.url+'/v1',apiKey:'$DESK_TEST_PI_KEY',models:[row('one',true),row('two',false)]}}}));
  process.env.DESK_TEST_PI_KEY='fake';
  const first=await x.ask();
  assert.equal(first.output,ACTION);
  const results=x.requests[1].messages.filter(m=>m.role==='tool');
  assert.equal(results.length,2);
  for(const m of results)assert.match(JSON.stringify(m.content),/not found/i);
  const second=await x.ask(first.native,{model:'omlx/two'});
  assert.equal(second.native,first.native);
  await x.ask(undefined,{model:'omlx/one',effort:'high'});
  assert.deepEqual(x.requests.map(b=>[b.model,b.reasoning_effort]),[['one','medium'],['one','medium'],['two',undefined],['one','high']]);
  assert.match(JSON.stringify(x.requests[2].messages),/README\.md/,'resume keeps the previous answer');
  clean(x);
  for(const body of x.requests){
    const {content}=body.messages.find(m=>m.role==='system');
    assert.match(content,/<cwd>\n(\/private)?\/tmp\/desk-shared-[0-9a-f]{16}\n<\/cwd>/);
    assert.equal(content.includes(x.root)||content.includes(tmpdir()),false);
  }
  await assert.rejects(x.ask(undefined,{model:'omlx/gone'}),/Pi를 실행하지 못했습니다/);
  assert.equal(x.requests.length,4);
  finish='length';
  await assert.rejects(x.ask(),/출력 한도/);
  finish='stop';
  // Too long for the model: Pi compacts the session and answers again.
  answer='long '.repeat(30_000);
  const long=await x.ask();
  await x.ask(long.native);
  answer=ACTION;overflow=1;
  const before=x.requests.length;
  assert.equal((await x.ask(long.native)).output,ACTION);
  assert.ok(x.requests.length-before>1);
  broken=true;
  await assert.rejects(x.ask(),/처리하지 못했습니다.*LOCAL-ERROR/);
  // An option this version does not know stops the run before a request.
  writeFileSync(join(x.root,'bin','pi'),readFileSync(join(x.root,'bin','pi'),'utf8').replace('"$@"','"$@" --unknown-isolation'));
  const count=x.requests.length;
  await assert.rejects(x.ask(),/격리 옵션을 지원하지 않습니다/);
  assert.equal(x.requests.length,count);
  rmSync('/tmp/desk-shared-'+createHash('sha256').update(x.cwd).digest('hex').slice(0,16),{recursive:true});
});
