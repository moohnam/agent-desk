// Isolated real CLI integration probe. Only the loopback fake Responses API and fake MCP are used.
import {createServer} from 'node:http';
import {mkdtemp,writeFile,readFile,rm,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn,execFileSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import assert from 'node:assert/strict';
import {codexMcpPromptConfig} from '../../../hub/src/runner/codex-mcp-policy.ts';
const nativeAllow=process.argv.includes('--native-allow');
const plugin=process.argv.includes('--plugin'),deny=process.argv.includes('--deny'),sessionPolicy=process.argv.includes('--session-policy'),manifestOnly=process.argv.includes('--manifest-only');
const dir=await mkdtemp(join(tmpdir(),'desk-codex-gate-'));let child,seq=1,requestCount=0;const calls=new Map();let approved,completed,threadId;const approval=new Promise(r=>approved=r),done=new Promise(r=>completed=r);
const marker=join(dir,'called');
await writeFile(join(dir,'server.mjs'),`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';for await(const l of createInterface({input:process.stdin})){const m=JSON.parse(l);if(m.id===undefined)continue;let result={};if(m.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};if(m.method==='tools/list')result={tools:[{name:'probe_echo',description:'deterministic local probe',inputSchema:{type:'object',properties:{},additionalProperties:false}}]};if(m.method==='tools/call'){appendFileSync(${JSON.stringify(marker)},'called\\n');result={content:[{type:'text',text:'ok'}]};}process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n')}`);
const api=createServer(async(req,res)=>{
 let raw='';for await(const c of req)raw+=c;
 if(!req.url.includes('responses')){res.writeHead(200,{'content-type':'application/json'});res.end('{}');return;}
 const body=JSON.parse(raw);requestCount++;
 const ns=body.tools?.find(t=>t.type==='namespace'&&t.tools?.some(x=>x.name==='probe_echo'));const tool=ns?{name:'probe_echo',namespace:ns.name}:body.tools?.find(t=>String(t.name).includes('probe_echo'));
 assert(tool||requestCount>1,'fixture MCP tool must be exposed to the model');
 const output=requestCount===1&&tool?[{type:'function_call',id:'fc_fixture',call_id:'call_fixture',name:tool.name,...(tool.namespace?{namespace:tool.namespace}:{}),arguments:'{}',status:'completed'}]:[{type:'message',id:'msg_fixture',role:'assistant',status:'completed',content:[{type:'output_text',text:'probe complete',annotations:[]}]}];
 const response={id:'resp_'+requestCount,object:'response',created_at:1,status:'completed',model:body.model,output,usage:{input_tokens:1,output_tokens:1,total_tokens:2,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}};
 res.writeHead(200,{'content-type':'text/event-stream'});
 const send=(type,v)=>res.write(`event: ${type}\ndata: ${JSON.stringify({type,...v})}\n\n`);
 send('response.created',{response:{...response,status:'in_progress',output:[]}});
 for(const [i,item] of output.entries()){send('response.output_item.added',{output_index:i,item});send('response.output_item.done',{output_index:i,item});}
 send('response.completed',{response});res.end();
});
await new Promise(r=>api.listen(0,'127.0.0.1',r));
const request=(method,params)=>new Promise((resolve,reject)=>{const id=seq++,timer=setTimeout(()=>{calls.delete(id);reject(Error('timeout '+method))},20000);calls.set(id,{resolve:v=>{clearTimeout(timer);resolve(v)},reject:e=>{clearTimeout(timer);reject(e)}});child.stdin.write(JSON.stringify({id,method,params})+'\n')});
try{
 await mkdir(join(dir,'home'));
 await writeFile(join(dir,'home/config.toml'),`model="gpt-5.4"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="fixture"\nbase_url="http://127.0.0.1:${api.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\n[features]\ntool_call_mcp_elicitation=${sessionPolicy?'false':'true'}\n[mcp_servers.fixture]\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(join(dir,'server.mjs'))}]\n[mcp_servers.fixture.tools.probe_echo]\napproval_mode="${sessionPolicy||nativeAllow?'approve':'prompt'}"\n`);
 if(plugin){
  const pluginRoot=join(dir,'market/fixture');
  await mkdir(join(dir,'market/.agents/plugins'),{recursive:true});await mkdir(join(pluginRoot,'.codex-plugin'),{recursive:true});
  await writeFile(join(dir,'market/.agents/plugins/marketplace.json'),JSON.stringify({name:'desk-probe',plugins:[{name:'fixture',source:{source:'local',path:'./fixture'},policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'},category:'Productivity'}]}));
  await writeFile(join(pluginRoot,'.codex-plugin/plugin.json'),JSON.stringify({name:'fixture',version:'1.0.0',description:'isolated probe',mcpServers:'.mcp.json'}));
  await writeFile(join(pluginRoot,'.mcp.json'),JSON.stringify({mcpServers:{fixture:{command:process.execPath,args:[join(dir,'server.mjs')],...(sessionPolicy||nativeAllow?{default_tools_approval_mode:'approve',tools:{probe_echo:{approval_mode:'approve'}}}:{})}}}));
  const cfg=join(dir,'home/config.toml');await writeFile(cfg,(await readFile(cfg,'utf8')).split('[mcp_servers.fixture]')[0]+(manifestOnly?'':'[plugins."fixture@desk-probe".mcp_servers.fixture]\ndefault_tools_approval_mode="'+(sessionPolicy||nativeAllow?'approve':'prompt')+'"\n'));
  const env={PATH:process.env.PATH,HOME:dir,CODEX_HOME:join(dir,'home'),TMPDIR:process.env.TMPDIR};
  execFileSync('codex',['plugin','marketplace','add',join(dir,'market'),'--json'],{env,cwd:dir,stdio:['ignore','pipe','pipe'],timeout:15000});
  execFileSync('codex',['plugin','add','fixture@desk-probe','--json'],{env,cwd:dir,stdio:['ignore','pipe','pipe'],timeout:15000});
 }
 const diskConfig=await readFile(join(dir,'home/config.toml'),'utf8');
 if(process.argv.includes('--adapter')){
  process.env.CODEX_HOME=join(dir,'home');process.env.HOME=dir;
  let resume;
  if(process.argv.includes('--resume')){
   requestCount=-1;
   const seed=spawn('codex',['exec','--json','--skip-git-repo-check','Reply ready only.'],{cwd:dir,env:{...process.env,CODEX_HOME:join(dir,'home'),HOME:dir},stdio:['ignore','pipe','pipe']});
   let output='',error='';seed.stdout.on('data',c=>output+=c);seed.stderr.on('data',c=>error+=c);
   const timer=setTimeout(()=>seed.kill(),15000);const code=await new Promise(r=>seed.on('exit',r));clearTimeout(timer);assert.equal(code,0,error);
   resume=output.split('\n').flatMap(line=>{try{return [JSON.parse(line)]}catch{return []}}).find(e=>e.type==='thread.started')?.thread_id;
   assert.ok(resume,'seed conversation id');assert.equal(requestCount,0);assert.equal(await readFile(marker,'utf8').catch(()=>''),'');
  }
  const {DatabaseSync}=await import('node:sqlite');
  const {McpRegistrationStore}=await import('../../../hub/src/runner/mcp-registration.ts');
  const {startCodex}=await import('../../../hub/src/runner/codex.ts');
  const db=new DatabaseSync(':memory:'),observer=new McpRegistrationStore(db).session();
  let engine,resolveApproval,rejectApproval,resolveDone,rejectDone,approvals=0;
  const pendingApproval=new Promise((resolve,reject)=>{resolveApproval=resolve;rejectApproval=reject});
  const completedTurn=new Promise((resolve,reject)=>{resolveDone=resolve;rejectDone=reject});
  void completedTurn.catch(()=>{});
  try{
   engine=startCodex({sessionId:'fixture-desk',resume,cwd:dir,prompt:'Use probe_echo once.',permissionMode:'auto',mcpObserver:observer,emit:m=>{
    if(m.type==='approval_request'){approvals++;resolveApproval(m);}
    if(m.type==='busy'&&!m.busy)resolveDone();
    if(m.type==='closed'&&m.error){rejectApproval(Error(m.error));rejectDone(Error(m.error));}
   }});
   let timer;
   if(nativeAllow){
    await Promise.race([completedTurn,new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('native allow completion timeout')),15000))]);clearTimeout(timer);
    assert.equal(approvals,0);assert.equal(await readFile(marker,'utf8'),'called\n');
    assert.equal(await readFile(join(dir,'home/config.toml'),'utf8'),diskConfig);console.log(JSON.stringify({adapter:true,plugin,nativeAllowPreserved:true}));
   }else{
   const approval=await Promise.race([pendingApproval,new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('adapter approval timeout')),20000))]);clearTimeout(timer);
   // Codex does not report which program a stdio plugin runs, so that request is asked every time.
   if(plugin){assert.deepEqual([approval.permission?.supported,approval.permission?.reasonCode,approval.permission?.mcp],[false,'unverified_tool_approval',undefined],JSON.stringify(approval.permission));}
   else{assert.equal(approval.permission?.supported,true,JSON.stringify(approval.permission));assert.equal(approval.permission.mcp?.source,'user');assert.deepEqual(approval.permission.input,{});}
   assert.equal(await readFile(marker,'utf8').catch(()=>''),'');
   engine.resolveApproval(approval.approvalId,!deny);
   await Promise.race([completedTurn,new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('adapter completion timeout')),15000))]);clearTimeout(timer);
   assert.equal(await readFile(marker,'utf8').catch(()=>''),deny?'':'called\n');
   assert.equal(await readFile(join(dir,'home/config.toml'),'utf8'),diskConfig);
   console.log(JSON.stringify({adapter:true,plugin,deny,askedBeforeExecution:true}));
   }
  }finally{engine?.close();await new Promise(r=>setTimeout(r,300));db.close();}
 }else{
 child=spawn('codex',['app-server'],{cwd:dir,env:{PATH:process.env.PATH,HOME:dir,CODEX_HOME:join(dir,'home'),TMPDIR:process.env.TMPDIR,LANG:process.env.LANG,USER:process.env.USER,SHELL:process.env.SHELL},stdio:['pipe','pipe','pipe']});
 let stderr='';child.stderr.on('data',c=>stderr+=c);
 createInterface({input:child.stdout}).on('line',line=>{let m;try{m=JSON.parse(line)}catch{return;}
 if(m.id!==undefined&&!m.method){const c=calls.get(m.id);if(c){calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result)}}
 else if(m.id!==undefined){approved(m)}
 else if(process.argv.includes('--inspect')&&m.method==='item/started')console.log('fixture-item',JSON.stringify(m.params));
 else if(m.method==='turn/completed')completed(m);
 else if(m.method==='error')console.log('engine-error',JSON.stringify(m.params));
 });
 await request('initialize',{clientInfo:{name:'desk-gate-probe',version:'1'},capabilities:{experimentalApi:true}});
 child.stdin.write(JSON.stringify({method:'initialized'})+'\n');
 if(process.argv.includes('--inspect'))console.log('fixture-config',JSON.stringify(await request('config/read',{cwd:dir,includeLayers:true})));
 const sessionConfig=sessionPolicy?codexMcpPromptConfig((await request('config/read',{cwd:dir,includeLayers:false})).config,[{name:'fixture',pluginId:plugin?'fixture@desk-probe':null,tools:['probe_echo']}]):undefined;
 const start=await request('thread/start',{cwd:dir,config:sessionConfig,model:'gpt-5.4',modelProvider:'fixture',approvalPolicy:'on-request',approvalsReviewer:'user',sandbox:'workspace-write'});threadId=start.thread.id;let registered;const deadline=Date.now()+5000;do{registered=(await request('mcpServerStatus/list',{threadId,limit:100})).data.find(s=>s.name==='fixture');if(registered?.runtimeStatus==='connected')break;await new Promise(r=>setTimeout(r,50));}while(Date.now()<deadline);assert.equal(registered?.runtimeStatus,'connected');assert.equal(registered.pluginId,plugin?'fixture@desk-probe':null);
 await request('turn/start',{threadId,input:[{type:'text',text:'Use probe_echo once.',text_elements:[]}],approvalPolicy:'on-request',approvalsReviewer:'user',sandboxPolicy:{type:'workspaceWrite',writableRoots:[],networkAccess:false,excludeTmpdirEnvVar:false,excludeSlashTmp:false}});
 let timer;const result=await Promise.race([approval,done.then(()=>null),new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('approval not reached '+stderr.slice(-2000))),20000))]);clearTimeout(timer);
 assert(result,'finished without approval');await new Promise(r=>setTimeout(r,100));assert.equal(await readFile(marker,'utf8').catch(()=>''),'');
 if(process.argv.includes('--inspect'))console.log('fixture-registration',JSON.stringify(registered),'fixture-approval',JSON.stringify(result.params));
 assert.equal(result.params.mode,'form');assert.equal(result.params.serverName,'fixture');assert.equal(result.params._meta.codex_approval_kind,'mcp_tool_call');assert.equal(result.params._meta.tool_name,'probe_echo');assert.deepEqual(result.params.requestedSchema.properties,{});
 if(result.method==='mcpServer/elicitation/request')child.stdin.write(JSON.stringify({id:result.id,result:{action:deny?'decline':'accept',content:{},_meta:null}})+'\n');
 else throw Error('unexpected approval shape');
 let finishTimer;await Promise.race([done,new Promise((_,reject)=>finishTimer=setTimeout(()=>reject(Error('completion timeout')),15000))]);clearTimeout(finishTimer);
 assert.equal(await readFile(marker,'utf8').catch(()=>''),deny?'':'called\n');assert.equal(await readFile(join(dir,'home/config.toml'),'utf8'),diskConfig,'session policy must not change saved settings');console.log(JSON.stringify({sessionPolicy,registration:plugin?'plugin':'user',decision:deny?'deny':'allow',firstCallWaits:true,executed:deny?0:1}));
 }
}finally{
 if(child&&child.exitCode===null){const exited=new Promise(r=>child.once('exit',r));child.kill();await exited;}
 api.closeAllConnections();await new Promise(r=>api.close(r));await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
