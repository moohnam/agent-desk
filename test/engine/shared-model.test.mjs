// Explicit integration probe: the installed CLIs answer a shared-project request through
// personalModel, and the requests they really send to a loopback model server are inspected.
// Uses an empty home and fake logins. Other destinations go to a closed proxy port.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {chmodSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {gunzipSync,zstdDecompressSync} from 'node:zlib';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {personalModel} from '../../hub/src/collaboration/runner.ts';

const which=name=>spawnSync('/bin/sh',['-c','command -v '+name],{encoding:'utf8'}).stdout.trim();
const real={codex:which('codex'),claude:which('claude')};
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
  put('home/.codex/config.toml','developer_instructions="CONFIG-MARK"\n[mcp_servers.private]\ncommand="/usr/bin/false"\n');
  for(const dir of ['.codex','.agents','.claude'])put(`home/${dir}/skills/private/SKILL.md`,'---\nname: private\ndescription: SKILL-MARK\n---\nSKILL-MARK');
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
  for(const key of ['CODEX_HOME','CLAUDE_CONFIG_DIR','OPENAI_API_KEY','CLAUDE_CODE_OAUTH_TOKEN','DESK_CODEX_MODEL','DESK_CLAUDE_MODEL'])delete process.env[key];
  Object.assign(process.env,{HOME:home,PATH:bin+':'+saved.PATH,ANTHROPIC_API_KEY:'fake'});
  t.after(async()=>{
    for(const key of Object.keys(process.env))if(!(key in saved))delete process.env[key];
    Object.assign(process.env,saved);
    server.closeAllConnections();await new Promise(r=>server.close(r));
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  const model=personalModel(cwd);
  const ask=native=>model(engine,native,
    `$skill-creator $private [$private](${home}/.agents/skills/private/SKILL.md) /private @${root}/secret.txt @AGENTS.md @CLAUDE.md`,AbortSignal.timeout(40_000));
  return {root,home,cwd,requests,ask};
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
  let refreshes=0;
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
    send({type:'response.completed',response:{id:'r'+count,usage:{input_tokens:1,input_tokens_details:null,output_tokens:1,output_tokens_details:null,total_tokens:2}}});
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
  clean(x);
  // The refreshed login went through the link into the personal home.
  assert.equal(refreshes,1);
  assert.equal(JSON.parse(readFileSync(login,'utf8')).tokens.refresh_token,'refresh-new');
  assert.equal(lstatSync(join(x.root,'link','codex','auth.json')).isSymbolicLink(),true);
});

for(const unset of ['','CLAUDE_CODE_DISABLE_ATTACHMENTS'])
test(`Claude gets no tools, attached files or personal context and resumes${unset&&' without '+unset}`,{skip:!real.claude&&'claude not installed',timeout:90_000},async t=>{
  const x=await setup(t,'claude',({body,count},res)=>{
    if(!body?.messages){res.writeHead(404,{'content-type':'application/json'});return res.end('{}');}
    res.writeHead(200,{'content-type':'text/event-stream'});
    const send=(type,data)=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`);
    send('message_start',{message:{id:'m'+count,type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,usage:{input_tokens:1,output_tokens:1}}});
    send('content_block_start',{index:0,content_block:{type:'text',text:''}});
    send('content_block_delta',{index:0,delta:{type:'text_delta',text:ACTION}});
    send('content_block_stop',{index:0});
    send('message_delta',{delta:{stop_reason:'end_turn'},usage:{output_tokens:1}});send('message_stop',{});res.end();
  },unset);
  const first=await x.ask();
  assert.equal(first.output,ACTION);
  const count=x.requests.length;
  assert.ok(count);
  assert.equal((await x.ask(first.native)).output,ACTION);
  assert.match(JSON.stringify(x.requests[count].messages),/README\.md/,'resume keeps the previous answer');
  clean(x);
});
