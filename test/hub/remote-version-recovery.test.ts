import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,writeFileSync,readFileSync,existsSync,realpathSync,rmSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
const root=resolve(import.meta.dirname,'../..');
const moduleAt=(path:string)=>pathToFileURL(join(root,path)).href;
import {RemoteJournal} from '../../hub/src/runner/remote-journal.ts';
import {controlRequest} from '../../hub/src/runtime-control.ts';
import {Hub} from '../../hub/src/hub.ts';
import {Store} from '../../hub/src/db.ts';
import {SkillStore} from '../../hub/src/skills.ts';
import {RUNTIME_VERSION} from '../../hub/src/runtime-version.ts';
for(const mismatch of ['426','legacy-reply']) test(`remote ${mismatch} preserves durable work through controlled update and executes once after matching reconnect`, {timeout:60000}, async()=>{
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'pr29-recovery-'))), db=join(dir,'remote.db'), socket=join(dir,'control.sock'), capture=join(dir,'calls.jsonl'), finish=join(dir,'finish');
 const shaA='a'.repeat(40),shaB=RUNTIME_VERSION!;let exchanges=0,successful=0,rejectMatched=false;
 const store=new Store(join(dir,'hub.db'));const hub=new Hub(store,{skills:new SkillStore(join(dir,'hub-skills')),runner:()=>({connected:true,id:'local',engines:new Set(['codex']),has:()=>false,handle:()=>{}})});
 const peer=hub.remotes.register('mock-host').runner.id;
 const server=createServer(async(req,res)=>{let data='';for await(const c of req)data+=c;const input=JSON.parse(data);exchanges++;
   if(input.release!==shaB || rejectMatched){res.writeHead(mismatch==='426'?426:200);res.end(JSON.stringify({eventAck:0,commands:[]}));return;}
   try {const reply=hub.atomic(()=>hub.remotes.exchange(peer,input));successful++;res.setHeader('content-type','application/json');res.end(JSON.stringify(reply));}catch(error){const e=error as {status?:number;message?:string};res.writeHead(e.status??500);res.end(JSON.stringify({error:e.message}));}
 });
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 const url=`http://127.0.0.1:${(server.address() as any).port}/`;
 let j=new RemoteJournal(db);j.bind(url,peer);
 const initial={version:1 as const,release:shaB,journalId:j.id,commandAck:0,events:[],more:false,sessions:[],engines:['codex'],skillSnapshot:true};
 hub.atomic(()=>hub.remotes.exchange(peer,initial));
 const task=hub.compose(`@remote:mock-host:${dir} #codex saved input`);
 const sessionId=store.latestSession(task.id)!.id;
 const commands=hub.atomic(()=>hub.remotes.exchange(peer,initial)).commands;assert.equal(commands.length,1);j.receive(commands);
 j.emit({type:'event',sessionId,event:{kind:'status',state:'warning',detail:{message:'saved output'}}});
 const journalId=j.id;j.close();
 const token=join(dir,'token'),cli=join(dir,'fake-codex'),preload=join(dir,'preload.mjs');
 writeFileSync(token,'fixture-token',{mode:0o600});
 // Disable model discovery only: the real remote entry, journal, adapter, and control server run.
 writeFileSync(preload,`import {Runner} from '${moduleAt('hub/src/runner/runner.ts')}'; Runner.prototype.startModelRefresh=function(){};`);
 writeFileSync(cli,`#!${process.execPath}\nimport {appendFileSync,existsSync} from 'node:fs';import {createInterface} from 'node:readline';
const write=m=>console.log(JSON.stringify(m));
for await(const line of createInterface({input:process.stdin})){const r=JSON.parse(line);appendFileSync(process.env.TEST_CAPTURE,line+'\\n');if(r.id==null)continue;
const result=r.method.startsWith('thread/')?{thread:{id:'fixture-thread'}}:r.method==='turn/start'?{turn:{id:'fixture-turn'}}:{};write({id:r.id,result});
if(r.method==='turn/start'){const timer=setInterval(()=>{if(!existsSync(process.env.TEST_FINISH))return;clearInterval(timer);write({method:'turn/completed',params:{threadId:'fixture-thread',turn:{id:'fixture-turn',status:'completed'}}});},30);}
}`,{mode:0o755});
 let child:any,errors='';
 const start=(sha:string)=>{errors='';child=spawn(process.execPath,['--import',preload,join(root,'hub/src/runner/remote.ts')],{cwd:dir,env:{PATH:`${dirname(process.execPath)}:/usr/bin:/bin`,HOME:dir,AGENT_DESK_RELEASE_SHA:sha,AGENT_DESK_UPDATE_SOCKET:socket,AGENT_DESK_UPDATE_OWNER:'fixture-owner',AGENT_DESK_HUB_URL:url,AGENT_DESK_RUNNER_ID:peer,AGENT_DESK_REMOTE_TOKEN_FILE:token,AGENT_DESK_REMOTE_DB:db,AGENT_DESK_DB:join(dir,'unused.db'),AGENT_DESK_SKILLS_HOME:join(dir,'skills'),CODEX_BIN:cli,TEST_CAPTURE:capture,TEST_FINISH:finish},stdio:['ignore','ignore','pipe']});child.stderr.on('data',(b:any)=>errors+=b);};
 const wait=async(fn:()=>boolean|Promise<boolean>)=>{const deadline=Date.now()+10000;while(!await fn()){assert.equal(child.exitCode,null,errors);if(Date.now()>deadline)throw Error('timeout '+errors);await delay(30);}};
 const calls=()=>existsSync(capture)?readFileSync(capture,'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s)):[];
 try {
   start(shaA);await wait(()=>exchanges>0&&errors.includes(mismatch==='426'?'426':'버전이 다르거나'));
   assert.equal(calls().filter(c=>c.method==='turn/start').length,0,'mismatch must not execute persisted command');
   const state=await controlRequest(socket,{action:'status'});
   assert.equal(state.status.reasons.length,0,'durable-only pending work must permit version recovery');
   const prepared=await controlRequest(socket,{action:'prepare',instance:state.status.instance});assert.equal(prepared.ok,true,JSON.stringify(prepared));
   const exited=once(child,'exit');assert.equal((await controlRequest(socket,{action:'stop',instance:state.status.instance,lease:prepared.lease})).ok,true);await exited;
   j=new RemoteJournal(db);assert.equal(j.id,journalId);assert.equal(j.hasUndeliveredCommands,true);assert.equal(j.next()?.seq,1);assert.equal(j.events()[0].seq,1);assert.equal(j.eventAck,0);j.close();
   start(shaB);await wait(()=>calls().filter(c=>c.method==='turn/start').length===1);
   rejectMatched=true;await wait(()=>errors.includes(mismatch==='426'?'426':'버전이 다르거나'));
   const busy=await controlRequest(socket,{action:'status'});
   assert.ok(busy.status.reasons.includes('실행 중인 턴'));
   assert.equal((await controlRequest(socket,{action:'prepare',instance:busy.status.instance})).ok,false,'version mismatch must not permit stopping active work');
   writeFileSync(finish,'done');rejectMatched=false;await wait(()=>successful>=3 && store.getTask(task.id)?.status==='done');
   assert.equal(calls().filter(c=>c.method==='turn/start').length,1,'repeated exchanges must not replay command');
   assert.equal(store.listEvents(task.id).some((e:{payload:unknown})=>(e.payload as any).detail?.reason==='session_lost'),false,'pending ACK must not lose the session before startup');
   assert.notEqual(store.getTask(task.id)?.status,'error','restored task must survive first empty snapshot');
   const stopped=once(child,'exit');child.kill('SIGTERM');await stopped;
   j=new RemoteJournal(db);assert.equal(j.hasUndeliveredCommands,false);assert.equal(j.commandAck,1);assert.ok(j.eventAck>=1);j.close();
 } finally {if(child&&child.exitCode===null){const exited=once(child,'exit');child.kill('SIGTERM');await exited;}server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));hub.dispose();store.database.close();rmSync(dir,{recursive:true,force:true});}
});
