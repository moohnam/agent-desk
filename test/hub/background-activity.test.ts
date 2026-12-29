import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CodexActivity} from '../../hub/src/runner/codex-activity.ts';
import {CodexCommands} from '../../hub/src/runner/codex-commands.ts';
import {AgyActivity} from '../../hub/src/runner/agy-activity.ts';
import {Runner} from '../../hub/src/runner/runner.ts';
import {sessionBlockers} from '../../hub/src/runtime-control.ts';
import {inBackground,statusLabel,stalledMinutes,taskRunning} from '../../web/src/format.ts';
import type {BackgroundTask,RunnerToHub,SubagentInfo} from '../../shared/protocol.ts';
import type {TaskView} from '../../web/src/types.ts';

const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(interval=60000){
  let children:any[]=[],terminals:any[]=[],fail=false;
  const requests:string[]=[],out:BackgroundTask[][]=[];
  const monitor=new CodexActivity(async(method)=>{
    requests.push(method);if(fail)throw Error('offline');
    if(method==='thread/list')return {data:children,nextCursor:null};
    if(method==='thread/read')return {thread:{id:'child',status:{type:'notLoaded'}}};
    return {data:terminals,nextCursor:null};
  },tasks=>out.push(tasks),interval);
  return {monitor,requests,out,set:(c:any[],t:any[]=[])=>{children=c;terminals=t;},fail:(v:boolean)=>{fail=v;},last:()=>out.at(-1)!};
}

test('Codex waits for initial native inventory, and stops polling when all work is finished',async()=>{
  const f=fixture(10);try{
    f.monitor.start('root');assert.equal(f.last()[0].state,'unknown');await flush();assert.deepEqual(f.last(),[]);
    const count=f.requests.length;await new Promise(r=>setTimeout(r,30));assert.equal(f.requests.length,count);
  }finally{f.monitor.stop();}
});

test('child execution and background terminals survive parent completion; finished child processes are not running',async()=>{
  const f=fixture();try{
    f.monitor.start('root');await flush();
    f.set([{id:'child',status:{type:'active'},agentNickname:'worker'}]);
    f.monitor.notification('thread/started',{thread:{id:'child',parentThreadId:'root',status:{type:'active'}}});
    assert.ok(f.last().some(t=>t.id==='agent:child'));
    f.monitor.notification('turn/completed',{threadId:'root'});await flush();
    assert.equal(f.last().filter(t=>t.type==='local_agent').length,1);
    f.set([{id:'child',status:{type:'idle'}}],[{processId:'12',command:'sleep 30'}]);
    f.monitor.notification('thread/status/changed',{threadId:'child',status:{type:'idle'}});f.monitor.refresh();await flush();
    assert.ok(f.last().every(t=>t.type==='shell'));assert.equal(f.last().length,2);
    f.set([{id:'child',status:{type:'idle'}}]);f.monitor.refresh();await flush();assert.deepEqual(f.last(),[]);
  }finally{f.monitor.stop();}
});

test('unknown/unrelated thread events cannot leak into the task and failed reads cannot declare idle',async()=>{
  const f=fixture();try{
    f.monitor.start('root');await flush();
    f.monitor.notification('thread/started',{thread:{id:'stranger',parentThreadId:'elsewhere',status:{type:'active'}}});
    f.monitor.notification('item/started',{threadId:'stranger',item:{type:'commandExecution',id:'x',status:'inProgress'}});
    assert.deepEqual(f.last(),[]);
    f.fail(true);f.monitor.refresh();await flush();assert.equal(f.last()[0].state,'unknown');
    f.fail(false);f.monitor.refresh();await flush();assert.deepEqual(f.last(),[]);
  }finally{f.monitor.stop();}
});

test('closed ephemeral children are forgotten and messaging a parent or stranger does not adopt it',async()=>{
  let reads=0;const out:BackgroundTask[][]=[];
  const m=new CodexActivity(async method=>{if(method==='thread/read'){reads++;throw Error('not found');}return {data:[],nextCursor:null};},t=>out.push(t),60000);
  try{
    m.start('root');await flush();
    m.notification('thread/started',{thread:{id:'child',parentThreadId:'root',status:{type:'active'}}});
    m.notification('item/completed',{threadId:'child',item:{type:'collabAgentToolCall',tool:'sendMessage',receiverThreadIds:['root','stranger'],agentsStates:{root:{status:'running'},stranger:{status:'running'}}}});
    assert.deepEqual(out.at(-1)!.map(t=>t.id),['agent:child']);
    m.notification('thread/closed',{threadId:'child'});m.refresh();await flush();
    assert.equal(reads,0);assert.deepEqual(out.at(-1),[]);
  }finally{m.stop();}
});

test('an older snapshot cannot clear a newly started subagent, and close ignores late results',async()=>{
  let release!:(value:any)=>void;
  const out:BackgroundTask[][]=[];
  const m=new CodexActivity(async(method)=>method==='thread/list'?new Promise(r=>{release=r;}):{data:[],nextCursor:null},x=>out.push(x),60000);
  try{
    m.start('root');m.notification('item/completed',{threadId:'root',item:{type:'collabAgentToolCall',tool:'spawnAgent',receiverThreadIds:['child'],agentsStates:{child:{status:'running'}}}});
    release({data:[],nextCursor:null});await flush();assert.ok(out.at(-1)!.some(t=>t.id==='agent:child'));
    m.refresh();const count=out.length;m.stop();release({data:[],nextCursor:null});await flush();assert.equal(out.length,count);
  }finally{m.stop();}
});

test('last child completion keeps the restart guard until its terminal inventory arrives',async()=>{
  let hold=false,release!:(value:any)=>void;const out:BackgroundTask[][]=[];
  const m=new CodexActivity(async method=>{
    if(method==='thread/list')return {data:[{id:'child',status:{type:'idle'}}],nextCursor:null};
    if(hold)return new Promise(r=>{release=r;});return {data:[],nextCursor:null};
  },tasks=>out.push(tasks));
  try{
    m.start('root');await flush();
    m.notification('thread/status/changed',{threadId:'child',status:{type:'active'}});
    hold=true;const before=out.length;
    m.notification('thread/status/changed',{threadId:'child',status:{type:'idle'}});await flush();
    assert.ok(out.slice(before).every(tasks=>tasks.length>0));
    hold=false;release({data:[{processId:'alive',command:'sleep 30'}],nextCursor:null});await flush();
    assert.ok(out.at(-1)!.some(t=>t.type==='shell'));
  }finally{m.stop();}
});

test('AGY unfinished tools remain unknown after a parent result until their terminal update',()=>{
  let tasks:BackgroundTask[]=[];const activity=new AgyActivity(t=>{tasks=t;});
  activity.acpTool({toolCallId:'cmd',name:'run_command',status:'in_progress'});
  activity.parentResult();assert.equal(tasks[0].state,'unknown');
  activity.acpTool({toolCallId:'cmd',status:'completed'});assert.equal(tasks.length,0);
});

test('polling can resume for late activity after a previous polling cycle became idle',async()=>{
  const f=fixture(10);try{
    f.set([{id:'child',status:{type:'active'}}]);f.monitor.start('root');await flush();
    f.set([]);await new Promise(r=>setTimeout(r,30));assert.equal(f.last().length,0);
    const count=f.requests.length;
    f.set([{id:'late',status:{type:'active'}}]);
    f.monitor.notification('thread/started',{thread:{id:'late',parentThreadId:'root',status:{type:'active'}}});
    await new Promise(r=>setTimeout(r,30));assert.ok(f.requests.length>count);
  }finally{f.monitor.stop();}
});

test('the same activity keeps UI running, blocks replacement and survives reconnect/idle reaping',async()=>{
  let emit!:(m:RunnerToHub)=>void;let closed=0;
  const runner=new Runner('test',()=>{},{idleMs:20,receiptPath:':memory:',start:opts=>{emit=opts.emit;return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){closed++;}};}});
  runner.handle({type:'start',sessionId:'s',engine:'codex',cwd:'/tmp',prompt:'test',permissionMode:'default'});
  const activity=[{id:'child',type:'local_agent',description:'worker'}];
  emit({type:'background',sessionId:'s',tasks:activity});emit({type:'busy',sessionId:'s',busy:false});
  await new Promise(r=>setTimeout(r,40));assert.equal(closed,0);assert.deepEqual(runner.snapshot()[0].background,activity);
  assert.ok(sessionBlockers(runner.snapshot()).includes('백그라운드 작업'));
  const task={status:'done',source:'app',background:activity,pending_questions:0,pending_approvals:0} as unknown as TaskView;
  assert.equal(inBackground(task),true);assert.equal(statusLabel(task),'백그라운드 실행 중');
  assert.equal(taskRunning(task),true);assert.equal(taskRunning({...task,background:[]}),false);
  const unknown={...task,background:activity.map(t=>({...t,state:'unknown' as const}))};
  assert.equal(taskRunning(unknown),true);assert.equal(statusLabel(unknown),'작업 상태 확인 필요');
  assert.equal(stalledMinutes({...task,status:'running',last_event:{ts:'2000-01-01'} as any}),null);
  emit({type:'background',sessionId:'s',tasks:[]});assert.deepEqual(sessionBlockers(runner.snapshot()),[]);
  await new Promise(r=>setTimeout(r,40));assert.equal(closed,1);
});

test('ordinary foreground commands keep restart protection but never become background command rows',async()=>{
  const f=fixture();try{
    f.monitor.start('root');await flush();
    f.monitor.notification('item/started',{threadId:'root',item:{type:'commandExecution',id:'call',processId:'p',command:'long foreground',status:'inProgress'}});
    assert.equal(f.last().filter(t=>t.type==='shell').length,0);
    assert.ok(f.last().some(t=>t.type==='tool'),'execution guard is retained');
    f.monitor.notification('item/completed',{threadId:'root',item:{type:'commandExecution',id:'call',processId:'p',command:'long foreground',status:'completed',exitCode:0}});await flush();
    assert.equal(f.last().filter(t=>t.type==='shell').length,0);
    f.monitor.notification('item/completed',{threadId:'root',item:{type:'commandExecution',id:'call2',processId:'bg',command:'background',status:'completed',exitCode:null}});
    assert.equal(f.last().filter(t=>t.type==='shell').length,1);
    f.set([],[{processId:'bg',command:'background'}]);f.monitor.refresh();await flush();
    assert.equal(f.last().filter(t=>t.type==='shell').length,1,'snapshot keeps the same process identity');
    f.set([]);f.monitor.refresh();await flush();assert.equal(f.last().filter(t=>t.type==='shell').length,0);
  }finally{f.monitor.stop();}
});

function commandFixture(named=true){
  let terminals:any[]=[];const out:BackgroundTask[][]=[],reports:SubagentInfo[]=[];
  const commands=new CodexCommands('s',m=>{if(m.type==='subagent')reports.push(m.subagent);},5);
  const monitor=new CodexActivity(async method=>method==='thread/list'?{data:[],nextCursor:null}
    :method==='thread/read'?{thread:{id:'child',status:{type:'active'}}}:{data:terminals,nextCursor:null},
    tasks=>out.push(tasks),60000,undefined,commands);
  const say=(method:string,p:object={},threadId='root')=>monitor.notification(method,{threadId,turnId:'t',...p});
  const command=(id:string,extra:object={})=>({item:{type:'commandExecution',id,processId:'p-'+id,command:`/bin/zsh -lc 'run ${id}'`,status:'inProgress',exitCode:null,...extra}});
  return {monitor,reports,say,command,list:(...ids:string[])=>{terminals=ids.map(id=>({...(named&&{itemId:id}),processId:'p-'+id,command:'run '+id}));},
    refresh:async()=>{monitor.refresh();await flush();await flush();},last:()=>out.at(-1)!};
}

test('Codex: a listed command the turn waits for is no background command, before or after it ends',async()=>{
  const f=commandFixture();try{
    f.monitor.start('root');await flush();
    f.say('item/started',f.command('fg'));f.list('fg');await f.refresh();
    assert.deepEqual(f.last().map(t=>t.type),['tool'],'it only guards a restart');
    f.say('item/commandExecution/outputDelta',{itemId:'fg',delta:'text'});
    // One finished response and no later one: the call may still be waited for.
    f.say('thread/tokenUsage/updated');await f.refresh();
    f.say('item/completed',f.command('fg',{status:'completed',exitCode:0,aggregatedOutput:'text'}));
    f.say('turn/completed');f.list();await f.refresh();
    assert.deepEqual(f.reports,[]);assert.ok(f.last().every(t=>t.type==='status'));
  }finally{f.monitor.stop();}
});

test('Codex: a background command is reported with its output as it runs and how it ended',async t=>{
  const f=commandFixture();try{
    f.monitor.start('root');await flush();
    f.say('item/started',f.command('bg'));f.list('bg');
    f.say('thread/tokenUsage/updated');f.say('item/started',{item:{type:'agentMessage',id:'m'}});
    assert.equal(f.reports.length,1);
    assert.deepEqual([f.reports[0].id,f.reports[0].status,f.reports[0].background,f.reports[0].toolUseId,f.reports[0].command],['command:root:p-bg:bg','running',true,'bg','run bg']);
    await f.refresh();assert.deepEqual(f.last().map(t=>[t.id,t.type]),[['command:root:p-bg:bg','shell']]);
    f.say('item/commandExecution/outputDelta',{itemId:'bg',delta:'하나\n'});
    await t.waitFor(()=>assert.equal(f.reports.at(-1)?.output,'하나\n'));
    const count=f.reports.length;await new Promise(r=>setTimeout(r,30));assert.equal(f.reports.length,count,'no change, no report');
    f.say('item/completed',f.command('bg',{status:'failed',exitCode:3,aggregatedOutput:'하나\n둘\n'}));
    assert.deepEqual([f.reports.at(-1)?.status,f.reports.at(-1)?.output,f.reports.at(-1)?.summary],['failed','하나\n둘\n','종료 코드 3']);
  }finally{f.monitor.stop();}
});

test('Codex: a command that outlives its turn is in the background, and one that leaves the list unannounced has ended',async()=>{
  const f=commandFixture();try{
    f.monitor.start('root');await flush();
    f.say('item/started',f.command('bg'));f.list('bg');await f.refresh();
    assert.equal(f.reports.length,0);
    f.say('item/commandExecution/outputDelta',{itemId:'bg',delta:'x'.repeat(20000)+'end'});
    f.say('turn/completed');await flush();await f.refresh();
    assert.equal(f.reports.at(-1)?.status,'running');assert.equal(f.last()[0].type,'shell');
    f.list();await f.refresh();
    assert.equal(f.reports.at(-1)?.status,'ended');
    assert.ok(f.reports.at(-1)!.output!.endsWith('end')&&f.reports.at(-1)!.output!.length<=4002);
  }finally{f.monitor.stop();}
});

test("Codex: a subagent's command names the subagent, and a stranger's is not reported",async()=>{
  const f=commandFixture();try{
    f.monitor.start('root');await flush();
    f.say('thread/started',{thread:{id:'child',parentThreadId:'root',status:{type:'active'}}});
    for(const thread of ['child','stranger']){
      f.say('item/started',f.command('c'),thread);f.say('item/commandExecution/terminalInteraction',{itemId:'c',stdin:''},thread);
    }
    assert.deepEqual(f.reports.map(r=>[r.id,r.parentId,r.toolUseId]),[['command:child:p-c:c','agent:child',undefined]]);
  }finally{f.monitor.stop();}
});

test('Codex: word of the end that comes after the command left the list still tells how it ended',async()=>{
  const f=commandFixture();try{
    f.monitor.start('root');await flush();
    f.say('item/started',f.command('a'));f.list('a');f.say('item/commandExecution/terminalInteraction',{itemId:'a'});
    f.list();await f.refresh();assert.equal(f.reports.at(-1)?.status,'ended');
    const failed=(id:string)=>f.command(id,{status:'failed',exitCode:3,aggregatedOutput:'FINAL'});
    f.say('item/completed',failed('a'));
    assert.deepEqual([f.reports.at(-1)?.id,f.reports.at(-1)?.status,f.reports.at(-1)?.output,f.reports.at(-1)?.summary],['command:root:p-a:a','failed','FINAL','종료 코드 3']);
    const count=f.reports.length;f.say('item/completed',failed('a'));assert.equal(f.reports.length,count,'once');
    // Not proven before its turn ended: that it outlived the turn is the proof, with or without a list in between.
    for(const listed of [true,false]){
      const id='late'+listed;f.say('item/started',f.command(id));f.say('turn/completed',{turn:{status:'completed'}});
      if(listed)await f.refresh();
      f.say('item/completed',failed(id));
      assert.deepEqual([f.reports.at(-1)?.id,f.reports.at(-1)?.status,f.reports.at(-1)?.output],[`command:root:p-${id}:${id}`,'failed','FINAL']);
    }
    // An interrupted turn did not wait for its foreground command.
    const before=f.reports.length;f.say('item/started',f.command('cut'));f.say('turn/completed',{turn:{status:'interrupted'}});await f.refresh();
    f.say('item/completed',failed('cut'));assert.equal(f.reports.length,before);
  }finally{f.monitor.stop();}
});

test('Codex: usage reported twice in one response proves nothing',async()=>{
  const f=commandFixture();try{
    f.monitor.start('root');await flush();
    f.say('item/started',f.command('fg'));f.say('thread/tokenUsage/updated');f.say('thread/tokenUsage/updated');
    f.say('item/completed',f.command('fg',{status:'completed',exitCode:0,aggregatedOutput:'x'}));
    assert.deepEqual(f.reports,[]);
  }finally{f.monitor.stop();}
});

test('Codex: a process number used again names another command',async()=>{
  const f=commandFixture();try{
    f.monitor.start('root');await flush();
    f.say('thread/started',{thread:{id:'child',parentThreadId:'root',status:{type:'active'}}});
    for(const id of ['one','two']){
      f.say('item/started',f.command(id,{processId:'7'}),'child');f.say('item/commandExecution/terminalInteraction',{itemId:id},'child');
      if(id==='one')f.say('item/completed',f.command(id,{processId:'7',status:'completed',exitCode:0,aggregatedOutput:id}),'child');
    }
    assert.deepEqual(f.reports.filter(r=>!r.output||r.status!=='running').map(r=>[r.id,r.status]),
      [['command:child:7:one','running'],['command:child:7:one','completed'],['command:child:7:two','running']]);
    assert.deepEqual(f.last().filter(t=>t.id.startsWith('command:')).map(t=>t.id),['command:child:7:two']);
  }finally{f.monitor.stop();}
});

test('Codex: a later turn does not change how the turn of an earlier command ended',async()=>{
  const f=commandFixture();try{
    f.monitor.start('root');await flush();
    const end=(status:string)=>f.say('turn/completed',{turn:{status}}),done=(id:string)=>f.say('item/completed',f.command(id,{status:'failed',exitCode:3,aggregatedOutput:'FINAL'}));
    f.say('item/started',f.command('cut'));end('interrupted');end('completed');done('cut');
    assert.equal(f.reports.length,0);
    f.say('item/started',f.command('kept'));end('completed');end('interrupted');done('kept');
    assert.deepEqual([f.reports.at(-1)?.id,f.reports.at(-1)?.status],['command:root:p-kept:kept','failed']);
  }finally{f.monitor.stop();}
});

test('Codex: a command listed again after it left the list is the same one, running again',async()=>{
  for(const named of [true,false]){
    const f=commandFixture(named);try{
      f.monitor.start('root');await flush();
      f.say('item/started',f.command('a'));f.say('item/commandExecution/terminalInteraction',{itemId:'a'});
      f.list();await f.refresh();assert.equal(f.reports.at(-1)?.status,'ended');
      f.list('a');await f.refresh();
      assert.deepEqual([f.reports.at(-1)?.id,f.reports.at(-1)?.status],['command:root:p-a:a','running']);
      assert.deepEqual(f.last().map(t=>[t.id,t.type]),[['command:root:p-a:a','shell']]);
      f.say('item/completed',f.command('a',{status:'completed',exitCode:0,aggregatedOutput:'done'}));
      assert.deepEqual([f.reports.at(-1)?.status,f.reports.at(-1)?.output],['completed','done']);
    }finally{f.monitor.stop();}
  }
});

test('Codex: commands pushed out by the limit keep their ids, and one still waited for is no background command',async()=>{
  const f=commandFixture();try{
    f.monitor.start('root');await flush();
    for(let i=0;i<=600;i++)f.say('item/started',f.command('c'+i)); // c0 is forgotten, c1 and later are kept as late.
    f.list('c0','c1');await f.refresh();
    assert.deepEqual(f.last().map(t=>[t.id,t.type]),[['command:root:p-c0:c0','shell'],['command:root:p-c1:c1','tool']]);
    assert.equal(f.reports.length,0);
    f.say('turn/completed',{turn:{status:'completed'}});await flush();await f.refresh();
    assert.deepEqual([f.reports.at(-1)?.id,f.reports.at(-1)?.status],['command:root:p-c1:c1','running']);
  }finally{f.monitor.stop();}
});
