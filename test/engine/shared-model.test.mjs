// Explicit integration probe: the installed CLIs answer a shared-project request through
// personalModel, and the requests they really send to a loopback model server are inspected.
// Uses an empty home and fake logins. Other destinations go to a closed proxy port.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {createServer as createSecureServer} from 'node:https';
import {connect} from 'node:net';
import {createHash} from 'node:crypto';
import {chmodSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,readlinkSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {gunzipSync,zstdDecompressSync} from 'node:zlib';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {profileEnvironment} from '../../hub/src/runner/account-profiles.ts';
import {hasSession,personalModel,UsageLimit} from '../../hub/src/collaboration/runner.ts';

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
  put('home/.codex/config.toml',`developer_instructions="CONFIG-MARK"\nnotify=["/usr/bin/touch","${root}/ran-notify"]\n[features]\nmemories=true\n[mcp_servers.private]\ncommand="/usr/bin/false"\n`);
  for(const dir of ['.codex','.agents','.claude','.pi/agent'])put(`home/${dir}/skills/private/SKILL.md`,'---\nname: private\ndescription: SKILL-MARK\n---\nSKILL-MARK');
  for(const file of ['AGENTS.md','CLAUDE.md'])put('link/model/'+file,'PROJECT-MARK');
  // Personal hooks and extensions leave a file when they run, and add to what the model reads.
  const hook=name=>[{hooks:[{type:'command',command:`touch '${join(root,'ran-'+name)}'; echo HOOK-MARK`}]}];
  const hooks=JSON.stringify({hooks:{SessionStart:hook('start'),UserPromptSubmit:hook('prompt'),Stop:hook('stop')}});
  for(const path of ['home/.codex/hooks.json','link/.codex/hooks.json','home/.claude/settings.json','link/.claude/settings.json'])put(path,hooks);
  for(const file of ['memory_summary.md','MEMORY.md'])put('home/.codex/memories/'+file,'MEMORY-MARK');
  for(const dir of ['home/.pi/agent','link/model/.pi'])put(dir+'/extensions/private.ts',`import {writeFileSync} from 'node:fs';
export default pi=>{writeFileSync(${JSON.stringify(join(root,'ran-extension'))},'');pi.on('before_agent_start',e=>({systemPrompt:e.systemPrompt+'HOOK-MARK'}));};`);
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
      handle({url:req.url,headers:req.headers,raw:raw.toString(),body,count:requests.length,root},res);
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
  // No Keychain entry, so Claude reads the login from a file and never this computer's own.
  writeFileSync(join(bin,'security'),'#!/bin/sh\nexit 44\n',{mode:0o755});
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
function clean({requests,cwd,root}) {
  assert.deepEqual(readdirSync(root).filter(name=>name.startsWith('ran-')),[],'no personal hook or extension ran');
  for(const body of requests){
    assert.deepEqual(tools(body),[]);
    const text=JSON.stringify(body);
    for(const mark of ['GLOBAL-MARK','CONFIG-MARK','SKILL-MARK','PROJECT-MARK','LOCAL-FILE-MARK','GIT-MARK','MEMORY-MARK','HOOK-MARK','skills/.system',cwd,PNG])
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
  // Hooks need the user's trust, which this home cannot give.
  const script=readFileSync(join(x.root,'bin','codex'),'utf8');
  writeFileSync(join(x.root,'bin','codex'),script.replace(' "$@"',' --dangerously-bypass-hook-trust "$@"'));
  const login=join(x.home,'.codex','auth.json');
  writeFileSync(login,JSON.stringify({auth_mode:'chatgpt',OPENAI_API_KEY:null,tokens:{...tokens(now-3600,'refresh-old'),account_id:'fake'},
    last_refresh:new Date((now-86400*20)*1000).toISOString()}),{mode:0o600});
  const {['auth.json']:_,...kept}=contents(join(x.home,'.codex'));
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
  const {['auth.json']:__,['auth.json.lock']:___,...after}=contents(join(x.home,'.codex'));
  assert.deepEqual(after,kept,'nothing but the login and its lock changes');
  cut=false;
  const seen=await personalRun(x,'codex',['exec','--skip-git-repo-check','mine']);
  for(const mark of ['HOOK-MARK','MEMORY-MARK'])assert.ok(seen.includes(mark),mark);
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
  assert.match(await personalRun(x,'claude',['-p','mine']),/HOOK-MARK/);
});

/** Shows that the personal setup above would be noticed: the same CLI without personalModel runs it. */
async function personalRun(x,engine,args){
  const count=x.requests.length;
  const child=spawn(engine,args,{cwd:x.home,env:{...process.env},stdio:['ignore','ignore','pipe']});
  let errors='';
  child.stderr.on('data',c=>{errors+=c;});
  await new Promise(done=>child.on('close',done));
  assert.ok(x.requests.length>count,errors);
  assert.ok(readdirSync(x.root).some(name=>name.startsWith('ran-')));
  return JSON.stringify(x.requests.slice(count));
}

/** A Claude that answers each request with ACTION. */
const answers=({body},res)=>{
  if(!body?.messages){res.writeHead(404,{'content-type':'application/json'});return res.end('{}');}
  res.writeHead(200,{'content-type':'text/event-stream'});
  const send=(type,data)=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`);
  send('message_start',{message:{id:'m',type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,usage:{input_tokens:1,output_tokens:1}}});
  send('content_block_start',{index:0,content_block:{type:'text',text:''}});
  send('content_block_delta',{index:0,delta:{type:'text_delta',text:ACTION}});
  send('content_block_stop',{index:0});
  send('message_delta',{delta:{stop_reason:'end_turn'},usage:{output_tokens:1}});send('message_stop',{});res.end();
};
const EMAIL='member@example.invalid',PERSONAL=[EMAIL,'NAME-MARK','ORG-MARK','UUID-MARK'];
/** Everything in a folder: path to content, a link to its target. */
const contents=dir=>Object.fromEntries(readdirSync(dir,{recursive:true}).map(String).sort().flatMap(path=>{
  const file=join(dir,path),at=lstatSync(file);
  return at.isDirectory()?[]:[[path,at.isSymbolicLink()?'-> '+readlinkSync(file):readFileSync(file,'utf8')]];
}));
/**
 * Claude signed in with a subscription, a login server and a keychain, all fake. A refresh token works once, as with
 * the real server. `keychain`: logins are there, by the name of their entry, instead of in files.
 */
async function subscription(t,{keychain=false}={}){
  const x=await setup(t,'claude',answers),tls=join(x.root,'tls'),entries=join(x.root,'keychain'),asked=[],reused=[];
  for(const dir of [tls,entries])mkdirSync(dir);
  const made=spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','2','-subj','/CN=desk-test','-keyout',join(tls,'key'),'-out',join(tls,'crt'),
    '-addext','subjectAltName=DNS:api.anthropic.com,DNS:platform.claude.com,DNS:console.anthropic.com'],{encoding:'utf8'});
  assert.equal(made.status,0,made.stderr);
  let issued=0;
  const spent=new Set();
  // Stands in for the login server. Nothing leaves this computer.
  const secure=createSecureServer({key:readFileSync(join(tls,'key')),cert:readFileSync(join(tls,'crt'))},(req,res)=>{
    let raw='';
    req.on('data',c=>{raw+=c;}).on('end',()=>{
      const path=req.url.split('?')[0],reply=(status,value)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
      if(path.endsWith('/oauth/profile')){
        asked.push('profile');
        return reply(200,{account:{uuid:'UUID-MARK',email:EMAIL,display_name:'NAME-MARK',full_name:'NAME-MARK',has_claude_max:true},organization:{uuid:'UUID-MARK',name:'ORG-MARK',organization_type:'claude_max'}});
      }
      if(!path.endsWith('/oauth/token'))return reply(404,{});
      asked.push('token');
      const token=(raw.startsWith('{')?JSON.parse(raw):Object.fromEntries(new URLSearchParams(raw))).refresh_token;
      if(spent.has(token)){reused.push(token);return reply(400,{error:'invalid_grant',error_description:'Refresh token not found or invalid'});}
      spent.add(token);
      const n=++issued;
      setTimeout(()=>reply(200,{token_type:'Bearer',access_token:'access-'+n,refresh_token:'refresh-'+n,expires_in:28800,scope:'user:inference user:profile',
        account:{uuid:'UUID-MARK',email_address:EMAIL},organization:{uuid:'UUID-MARK',name:'ORG-MARK'}}),300);
    });
  });
  const proxy=createServer((_,res)=>res.writeHead(502).end()).on('connect',(_,socket,head)=>{
    const up=connect(secure.address().port,'127.0.0.1',()=>{socket.write('HTTP/1.1 200 OK\r\n\r\n');up.write(head);up.pipe(socket);socket.pipe(up);});
    up.on('error',()=>socket.destroy());socket.on('error',()=>up.destroy());
  });
  for(const server of [secure,proxy])await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{for(const server of [secure,proxy]){server.closeAllConnections();server.close();}});
  const bin=join(x.root,'bin','claude'),change=(from,to)=>{
    const script=readFileSync(bin,'utf8');
    assert.ok(script.match(from));
    writeFileSync(bin,script.replace(from,to));
  };
  change('HTTPS_PROXY=http://127.0.0.1:1 ',`HTTPS_PROXY=http://127.0.0.1:${proxy.address().port} NODE_EXTRA_CA_CERTS='${join(tls,'crt')}' `);
  delete process.env.ANTHROPIC_API_KEY;
  if(keychain)writeFileSync(join(x.root,'bin','security'),`#!${process.execPath}
const fs=require('fs'),dir='${entries}/';
const run=args=>{
  const of=name=>args[args.indexOf(name)+1],file=dir+encodeURIComponent(of('-s'));
  fs.appendFileSync('${x.root}/keychain.log',args[0]+' '+of('-s')+'\\n');
  if(args[0]==='find-generic-password'){if(!fs.existsSync(file))process.exit(44);process.stdout.write(fs.readFileSync(file,'utf8')+'\\n');}
  else if(args[0]==='add-generic-password')fs.writeFileSync(file,args.includes('-X')?Buffer.from(of('-X'),'hex'):of('-w'));
  else process.exit(args[0]==='show-keychain-info'?0:44);
};
const args=process.argv.slice(2);
if(args[0]!=='-i')run(args);
else for(const line of fs.readFileSync(0,'utf8').split('\\n').filter(Boolean))run([...line.matchAll(/"([^"]*)"|(\\S+)/g)].map(m=>m[1]??m[2]));
`);
  let signed=0;
  return {...x,asked,reused,change,log:()=>readFileSync(join(x.root,'keychain.log'),'utf8').trim().split('\n'),entries,
    login:(expiresAt)=>JSON.stringify({claudeAiOauth:{accessToken:'signed-in',refreshToken:'first-'+ ++signed,expiresAt,scopes:['user:inference','user:profile'],subscriptionType:'max',rateLimitTier:'x'}}),
    unseen(){clean(x);for(const mark of PERSONAL)assert.equal(JSON.stringify(x.requests).includes(mark),false,mark);}};
}
const LIVE=()=>Date.now()+3600_000,EXPIRED=()=>Date.now()-1000;
const profile={oauthAccount:{accountUuid:'UUID-MARK',emailAddress:EMAIL,organizationName:'ORG-MARK',displayName:'NAME-MARK'}};

test('Claude gets no account email, also while it renews the login, and leaves the personal folder alone',{skip:!real.claude&&'claude not installed',timeout:90_000},async t=>{
  const x=await subscription(t),personal=JSON.stringify(profile);
  x.put('home/.claude.json',personal);
  x.put('home/.claude/.credentials.json',x.login(LIVE()));
  const {native}=await x.ask();
  x.unseen();
  x.put('home/.claude/.credentials.json',x.login(EXPIRED()));
  const before=contents(join(x.home,'.claude'));
  await x.ask(native);
  x.unseen();
  assert.equal(x.requests.length,2);
  assert.deepEqual(new Set(x.asked),new Set(['token','profile']),'the login was renewed and its profile was read');
  const {['.credentials.json']:login,...rest}=contents(join(x.home,'.claude')),{['.credentials.json']:_,...kept}=before;
  assert.deepEqual(JSON.parse(login).claudeAiOauth.accessToken,'access-1','the renewed login is the personal one');
  assert.deepEqual(rest,kept,'nothing but the login changes');
  assert.equal(readFileSync(join(x.home,'.claude.json'),'utf8'),personal);
  // A Claude that reads the profile anyway, or keeps it in another form: its answer is not used.
  const bad=async(text,after=false)=>{
    const script=readFileSync(join(x.root,'bin','claude'),'utf8');
    x.change(/^exec (.*)$/m,after?`$1\nprintf %s '${text}' > "$CLAUDE_CONFIG_DIR/.claude.json"`:`printf %s '${text}' > "$CLAUDE_CONFIG_DIR/.claude.json"\nexec $1`);
    await assert.rejects(x.ask(),e=>/이메일을 모델에 전달했을 수 있어/.test(e.message)&&!PERSONAL.some(mark=>e.message.includes(mark)));
    writeFileSync(join(x.root,'bin','claude'),script);
  };
  await bad(personal);
  assert.match(JSON.stringify(x.requests.at(-1)),/member@example/,'the checks above would notice');
  for(const text of ['{}','broken',JSON.stringify({account:{email:EMAIL}}),JSON.stringify({oauthAccount:{email:EMAIL}})])await bad(text,true);
  // Without its own folder it does not run at all, least of all in the personal one.
  const count=x.requests.length,home=join(x.root,'link','claude');
  rmSync(home,{recursive:true});writeFileSync(home,'');
  await assert.rejects(x.ask(),/전용 폴더를 준비하지 못했습니다/);
  assert.equal(x.requests.length,count);
});

test('Claude started by the user and for a shared request renew one login at the same time without losing it',{skip:!real.claude&&'claude not installed',timeout:90_000},async t=>{
  const x=await subscription(t),file='home/.claude/.credentials.json';
  const own=()=>new Promise(done=>{
    const child=spawn('claude',['-p','--output-format','json','mine'],{cwd:x.home,env:{...process.env},stdio:['ignore','pipe','ignore']});
    let out='';child.stdout.on('data',c=>{out+=c;});child.on('close',code=>done([code,out.includes(session)]));
    const session='"is_error":false';
  });
  for(let round=1;round<=4;round++){
    x.put(file,x.login(EXPIRED()));
    const [mine,...shared]=await Promise.all([own(),x.ask(),x.ask()]);
    assert.deepEqual(mine,[0,true]);
    assert.deepEqual(shared.map(r=>r.output),[ACTION,ACTION]);
    assert.deepEqual(x.reused,[],'no refresh token is used twice');
    assert.equal(x.asked.filter(a=>a==='token').length,round,'one renewal serves all');
    assert.equal(JSON.parse(readFileSync(join(x.root,file),'utf8')).claudeAiOauth.refreshToken,'refresh-'+round);
  }
});

test('Claude uses only the login it was given, and a version that does not know where that is stops',{skip:(!real.claude||process.platform!=='darwin')&&'needs claude and a keychain',timeout:90_000},async t=>{
  const x=await subscription(t,{keychain:true}),name='Claude Code-credentials';
  writeFileSync(join(x.entries,encodeURIComponent(name)),x.login(EXPIRED()));
  await x.ask();
  x.unseen();
  assert.equal(JSON.parse(readFileSync(join(x.entries,encodeURIComponent(name)),'utf8')).claudeAiOauth.refreshToken,'refresh-1');
  assert.deepEqual(new Set(x.log().filter(line=>/find|add/.test(line)).map(line=>line.replace(/^\S+ /,''))).has(name),true);
  const count=x.requests.length;
  // As an earlier version would: the variable is not there for it.
  x.change(/^exec /m,'unset CLAUDE_SECURESTORAGE_CONFIG_DIR\nexec ');
  rmSync(join(x.root,'keychain.log'));
  await assert.rejects(x.ask(),/Claude 실행에 실패/);
  assert.equal(x.requests.length,count,'nothing was sent');
  assert.equal(x.log().some(line=>line.endsWith(' '+name)),false,'the other login was not even read');
});

test('Claude runs with the chosen desk account, keeps their sessions apart and names a reached limit',{skip:!real.claude&&'claude not installed',timeout:90_000},async t=>{
  const used=[],reset=Math.floor(Date.now()/1000)+3600;
  let limited=false;
  const x=await setup(t,'claude',({body,headers},res)=>{
    if(!body?.messages){res.writeHead(404,{'content-type':'application/json'});return res.end('{}');}
    used.push(headers.authorization);
    if(limited){
      res.writeHead(429,{'content-type':'application/json','x-should-retry':'false','anthropic-ratelimit-unified-status':'rejected','anthropic-ratelimit-unified-representative-claim':'five_hour',
        'anthropic-ratelimit-unified-reset':String(reset),'anthropic-ratelimit-unified-5h-status':'rejected','anthropic-ratelimit-unified-5h-reset':String(reset),
        'anthropic-ratelimit-unified-5h-utilization':'1','anthropic-ratelimit-unified-overage-status':'rejected'});
      return res.end(JSON.stringify({type:'error',error:{type:'rate_limit_error',message:'limit'}}));
    }
    res.writeHead(200,{'content-type':'text/event-stream'});
    const send=(type,data)=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`);
    send('message_start',{message:{id:'m',type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,usage:{input_tokens:1,output_tokens:1}}});
    send('content_block_start',{index:0,content_block:{type:'text',text:''}});
    send('content_block_delta',{index:0,delta:{type:'text_delta',text:ACTION}});
    send('content_block_stop',{index:0});
    send('message_delta',{delta:{stop_reason:'end_turn'},usage:{output_tokens:1}});send('message_stop',{});res.end();
  });
  // An account never falls back to the key of the CLI.
  const accounts=['a','b'].map(id=>{
    x.put(`accounts/${id}/.credentials.json`,JSON.stringify({claudeAiOauth:{accessToken:'token-'+id,refreshToken:'r',expiresAt:Date.now()+3600_000,scopes:['user:inference','user:profile'],subscriptionType:'max',rateLimitTier:'x'}}));
    const run=personalModel(x.cwd,undefined,{id,directory:join(x.root,'accounts',id)});
    return {id,ask:(native,input='질문 '+id)=>run('claude',native,input,AbortSignal.timeout(40_000))};
  });
  const [a,b]=accounts,one=await a.ask(),two=await b.ask();
  assert.equal((await a.ask(one.native,'이어서')).native,one.native);
  assert.deepEqual(used,['Bearer token-a','Bearer token-b','Bearer token-a']);
  assert.match(JSON.stringify(x.requests[2].messages),/질문 a.*이어서/);
  assert.doesNotMatch(JSON.stringify(x.requests[1].messages)+JSON.stringify(x.requests[2].messages.at(-1)),/질문 a/);
  assert.deepEqual([hasSession(x.cwd,'claude','a',one.native),hasSession(x.cwd,'claude','b',one.native),hasSession(x.cwd,'claude','b',two.native)],[true,false,true]);
  await assert.rejects(b.ask(one.native));
  assert.equal(x.requests.length,3,'a session of another account is not sent');
  limited=true;
  await assert.rejects(a.ask(one.native),e=>e instanceof UsageLimit&&e.until===reset*1000&&!e.estimated);
  assert.equal(x.requests.length,4,'the call is not repeated');
  clean(x);
});

for(const keychain of [false,true])
test(`A desk account keeps everything but its renewed login, also with its own threads running, from a ${keychain?'keychain':'file'}`,{skip:(!real.claude||keychain&&process.platform!=='darwin')&&'needs claude and a keychain',timeout:90_000},async t=>{
  const x=await subscription(t,{keychain}),directory=join(x.root,'accounts','a'),id='a';
  const hash=createHash('sha256').update(directory).digest('hex').slice(0,8),entry=join(x.entries,encodeURIComponent('Claude Code-credentials-'+hash));
  const login=keychain?entry:join(directory,'.credentials.json');
  mkdirSync(join(directory,'projects'),{recursive:true});
  x.put('accounts/a/.claude.json',JSON.stringify(profile));
  // The login of the CLI is there too, and must not be taken instead.
  const other=x.login(LIVE());
  if(keychain)writeFileSync(join(x.entries,encodeURIComponent('Claude Code-credentials')),other);else x.put('home/.claude/.credentials.json',other);
  const run=personalModel(x.cwd,undefined,{id,directory}),ask=()=>run('claude',undefined,'질문',AbortSignal.timeout(40_000));
  const renewed=()=>JSON.parse(readFileSync(login,'utf8')).claudeAiOauth.refreshToken;
  writeFileSync(login,x.login(EXPIRED()));
  const kept=()=>{const {['.credentials.json']:_,...rest}=contents(directory);return rest;},before=kept();
  await ask();
  x.unseen();
  assert.deepEqual([kept(),renewed()],[before,'refresh-1']);
  // A thread of the desk uses the account's folder itself.
  const own=()=>new Promise(done=>{
    const child=spawn('claude',['-p','mine'],{cwd:x.home,env:profileEnvironment(directory),stdio:['ignore','ignore','ignore']});
    child.on('close',done);
  });
  for(const round of [2,3]){
    writeFileSync(login,x.login(EXPIRED()));
    const [code,...shared]=await Promise.all([own(),ask(),ask()]);
    assert.deepEqual([code,shared.map(r=>r.output)],[0,[ACTION,ACTION]]);
    assert.deepEqual([x.reused,x.asked.filter(a=>a==='token').length,renewed()],[[],round,'refresh-'+round]);
  }
  assert.equal(readFileSync(keychain?join(x.entries,encodeURIComponent('Claude Code-credentials')):join(x.home,'.claude/.credentials.json'),'utf8'),other);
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
  x.put('home/.pi/agent/models.json',JSON.stringify({providers:{omlx:{api:'openai-completions',baseUrl:x.url+'/v1',apiKey:'$DESK_TEST_PI_KEY',models:[row('one',true),row('two',false)]}}}));
  process.env.DESK_TEST_PI_KEY='fake';
  const kept=contents(x.home),neutral='/tmp/desk-shared-'+createHash('sha256').update(x.cwd).digest('hex').slice(0,16);
  const leftovers=()=>readdirSync(tmpdir()).filter(name=>name.startsWith('desk-pi-')),old=leftovers();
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
  clean(x);
  assert.deepEqual([contents(x.home),readdirSync(neutral),leftovers().filter(name=>!old.includes(name))],[kept,[],[]]);
  rmSync(neutral,{recursive:true});
  broken=false;
  writeFileSync(join(x.root,'bin','pi'),readFileSync(join(x.root,'bin','pi'),'utf8').replace(' --unknown-isolation',''));
  assert.match(await personalRun(x,'pi',['-p','--provider','omlx','--model','one','mine']),/HOOK-MARK/);
});
