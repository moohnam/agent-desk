import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {resolve} from 'node:path';

test('Claude warns on unclassified limits and safely retries personal quota interruptions once',()=>{
  const driver=`
import assert from 'node:assert/strict';
import {mock} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const messages=[],usageLimits=[],delivered=[];let publish,holdResult;const instances=[];
mock.module('@anthropic-ai/claude-agent-sdk',{namedExports:{query(input){
  let finish;
  const instance={options:input.options,closed:false};
  if(input.options.canUseTool)instances.push(instance);
  void(async()=>{for await(const message of input.prompt){delivered.push([input.options.resume,message.message.content]);if(input.options.forkSession&&holdResult)await holdResult.promise;}})();
  return instance.adapter={
    setPermissionMode:async()=>{},setModel:async()=>{},supportedModels:async()=>[],applyFlagSettings:async()=>{},
    interrupt:async()=>{},close(){instance.closed=true;finish?.({done:true});},
    [Symbol.asyncIterator](){return {next:()=>new Promise(resolve=>{
      finish=resolve;if(input.options.canUseTool)instance.publish=publish=value=>resolve({value,done:false});
    })};},
  };
}}});
const {startClaude}=await import(${JSON.stringify(new URL('../../hub/src/runner/claude.ts',import.meta.url).href)});
const engine=startClaude({sessionId:'fixture',cwd:'/private/tmp',prompt:'first',permissionMode:'default',
  onUsageLimit:(...args)=>usageLimits.push(args),emit:message=>messages.push(message)});
const send=async message=>{publish(message);await tick();};
const limit=async info=>send({type:'rate_limit_event',rate_limit_info:info});
const warnings=()=>messages.filter(m=>m.type==='event'&&m.event.kind==='status'&&m.event.state==='warning');
const reset=Math.floor(Date.now()/1000)+600;
await tick();
await limit({status:'rejected',isUsingOverage:false,overageInUse:false,overageEnabled:false,resetsAt:reset,utilization:1.2,authorization:'secret-token',message:'usage limit reached'});
assert.equal(warnings().length,1,'unclassified rejection must explain why no account switch occurred');
assert.deepEqual(warnings()[0].event.detail,{
  message:'Claude 요청이 제한되었지만 개인 사용 한도인지 확인할 수 없습니다. 계정은 자동 변경하지 않았습니다.',
  reason:'claude_quota_unclassified',status:'rejected',resetsAt:reset,utilization:1.2,
});
assert.deepEqual(usageLimits,[]);
await limit({status:'rejected'});
engine.send('steer',[],true);await tick();
await limit({status:'rejected'});
await send({type:'result',subtype:'success',is_error:false,num_turns:0});
await limit({status:'rejected'});
assert.equal(warnings().length,1,'steering and background notices do not begin a new turn');
await send({type:'result',subtype:'success',is_error:false,num_turns:1});
engine.send('second');await tick();
await limit({status:'rejected',overageEnabled:true});
assert.equal(warnings().length,2,'the next completed-turn boundary allows a new warning');
assert.deepEqual(warnings()[1].event.detail,{
  message:'Claude 요청이 제한되었지만 개인 사용 한도인지 확인할 수 없습니다. 계정은 자동 변경하지 않았습니다.',
  reason:'claude_quota_unclassified',status:'rejected',
});
await send({type:'result',subtype:'error_during_execution',is_error:true,num_turns:1,errors:['You have hit your usage limit. Try another account.']});
for(const info of [
  {status:'allowed'},{status:'allowed_warning'},
  {status:'rejected',limitScope:'group_pool'},{status:'rejected',limitScope:'service'},
  {status:'rejected',errorCode:'credits_required'},
  ...['overage','seven_day_overage_included'].map(rateLimitType=>({status:'rejected',rateLimitType})),
  ...['allowed','allowed_warning','rejected'].map(overageStatus=>({status:'rejected',overageStatus})),
  {status:'rejected',isUsingOverage:true},{status:'rejected',overageInUse:true},
  {status:'rejected',overageDisabledReason:'out_of_credits'},
])await limit(info);
await send({type:'assistant',parent_tool_use_id:null,message:{content:[{type:'text',text:'Usage limit reached. API rate limit, group pool and account quota are mixed.'}]}});
assert.equal(warnings().length,2);
assert.deepEqual(usageLimits,[],'unstructured SDK text must not trigger account exhaustion');
await limit({status:'rejected',rateLimitType:'five_hour',resetsAt:reset});
assert.deepEqual(usageLimits,[[reset*1000,false]],'known personal quota retains its callback');
assert.equal(warnings().length,2);
engine.close();
await tick();
const {Runner}=await import(${JSON.stringify(new URL('../../hub/src/runner/runner.ts',import.meta.url).href)});
const {AccountProfiles}=await import(${JSON.stringify(new URL('../../hub/src/runner/account-profiles.ts',import.meta.url).href)});
const root=mkdtempSync(join(tmpdir(),'claude-quota-warning-'));
let runner;
try{
  const profiles=new AccountProfiles(join(root,'profiles'),join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
  const a=profiles.create('A'),b=profiles.create('B');
  await profiles.check(a.id);await profiles.check(b.id);
  profiles.setPriority(a.id,1);profiles.setAutoSwitch(true);
  const output=[];
  runner=new Runner('fixture',message=>output.push(message),{profiles,start:startClaude,receiptPath:join(root,'receipts.db')});
  runner.handle({type:'start',sessionId:'runner-fixture',engine:'claude',cwd:root,prompt:'first',permissionMode:'default'});
  await tick();
  const before=profiles.view();
  await limit({status:'rejected',resetsAt:reset});
  await send({type:'result',subtype:'error_during_execution',is_error:true,num_turns:1});
  await tick();
  assert.equal(output.filter(m=>m.type==='event'&&m.event.kind==='status'&&m.event.state==='warning').length,1);
  assert.equal(profiles.selected('runner-fixture'),a.id);
  assert.deepEqual(profiles.view(),before,'unclassified rejection does not mark any profile exhausted');
  assert.equal(profiles.available(a.id),true);
  assert.equal(profiles.available(b.id),true);
  assert.equal(output.some(m=>m.type==='closed'),false,'no account-switch shutdown occurs');
  await runner.shutdown();runner=undefined;
  const reject=async(progress=false,mode='')=>{
    await send({type:'system',subtype:'init',session_id:'history',model:'opus'});
    if(progress)await send({type:'assistant',parent_tool_use_id:null,message:{content:[{type:'tool_use',id:'call',name:'Read',input:{}}]}});
    const quota=()=>limit({status:'rejected',rateLimitType:'five_hour',resetsAt:reset});
    if(!mode.startsWith('late'))await quota();
    if(mode==='controls'){
      runner.handle({type:'set_mode',sessionId:mode,permissionMode:'default'});
      runner.handle({type:'set_model',sessionId:mode,model:'opus'});
    }
    if(mode==='duplicate')runner.handle({type:'send',sessionId:mode,text:'first',requestInputId:mode});
    const content=mode==='mixed'?[{type:'tool_use',id:'call',name:'Read',input:{}}]:[{type:'text',text:'limited'}];
    await send({type:'assistant',error:'rate_limit',parent_tool_use_id:null,message:{content}});
    await send({type:'result',subtype:'success',is_error:true,num_turns:progress?2:1});
    if(mode==='lateCancel')runner.handle({type:'interrupt',sessionId:mode});
    if(mode.startsWith('late'))await quota();
    await tick();await tick();
  };
  for(const mode of ['retry','continue','queued','interrupt','disabled','followup','late','lateCancel','controls','duplicate','mixed']){
    const store=new AccountProfiles(join(root,mode),join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
    for(const name of ['A','B','C'])await store.check(store.create(name).id);
    store.setAutoSwitch(mode!=='disabled');
    runner=new Runner(mode,message=>output.push(message),{profiles:store,start:startClaude,receiptPath:join(root,mode+'.db')});
    delivered.length=0;
    const sessionId=mode;
    runner.handle({type:'start',sessionId,requestInputId:mode==='duplicate'?mode:undefined,engine:'claude',cwd:root,prompt:'first',permissionMode:'default'});
    await tick();await tick();
    if(mode==='followup'){
      await send({type:'result',subtype:'success',is_error:false,num_turns:1});
      runner.handle({type:'send',sessionId,text:'new request'});await tick();
    }
    if(mode==='queued'||mode==='interrupt'){
      await limit({status:'rejected',rateLimitType:'five_hour',resetsAt:reset});
      runner.handle({type:'send',sessionId,text:'replacement'});
      if(mode==='interrupt')runner.handle({type:'interrupt',sessionId});
    }
    await reject(mode==='continue',mode);
    const expected=mode==='continue'||mode==='mixed'?'이어서 진행해주세요.':mode==='queued'?'replacement':mode==='followup'?'new request':'first';
    if(mode==='disabled'||mode==='interrupt'||mode==='lateCancel')assert.equal(delivered.length,1,mode);
    else {
      assert.equal(delivered.length,mode==='followup'?3:2,mode);
      if(mode==='continue'||mode==='mixed'){
        assert.equal(delivered.at(-1)[0],'history');
        assert.match(delivered.at(-1)[1],/데스크 계정 전환/);
        assert.ok(delivered.at(-1)[1].endsWith(expected));
      } else assert.deepEqual(delivered.at(-1),['history',expected],mode);
      if(mode==='retry'||mode==='continue'){
        await reject();
        assert.equal(delivered.length,2,'do not repeat an automatic retry');
      }
    }
    await runner.shutdown();runner=undefined;
  }
  for (const mode of ['recoveryRaceLoop','agentPending','agentRepeated','agentBefore','agentNoSnapshot','agentMixed','agentStarted','agentLate','agentDenied','agentFailed','agentOnly','agentLoop','toggleLoop','disableLoop','slowLoop','autoLoop','loginLoop','probeLoop','ambientLoop','recoveredLoop','interruptLoop','currentLoop','partial','mixedLoss','cancelUnread','disableUnread','beforeResult','removed','allRemoved','drain','pending','stop','unsupported','newFailure','oldFailure','disableAfter','pendingApproval','throw','completedEarly']) {
    const store=new AccountProfiles(join(root,mode),join(root,'original'),async()=>({loggedIn:true,authMethod:'claude.ai'}));
    for(const name of ['A','B'])await store.check(store.create(name).id);
    store.setAutoSwitch(true);
    const sessionId=mode;
    output.length=delivered.length=instances.length=0;
    holdResult=(mode==='drain'||mode.endsWith('Unread'))?Promise.withResolvers():undefined;
    runner=new Runner(mode,m=>output.push(m),{profiles:store,start:opts=>{
      if (mode==='throw' && opts.fork) throw Error('startup failed');
      return startClaude(opts);
    },receiptPath:join(root,mode+'.db')});
    const post=async(i,m)=>{instances[i].publish(m);await tick()};
    const done={type:'result',subtype:'success',is_error:false,num_turns:1};
    const task={task_id:'cmd',run_id:'r2',task_type:mode==='unsupported'?'other':mode==='agentOnly'?'local_agent':'local_bash',description:'slow',ambient:false};
    const background=tasks=>({type:'system',subtype:'background_tasks_changed',tasks});
    const notice={type:'system',subtype:'task_notification',task_id:'cmd',run_id:'r2',status:'completed',summary:'actual result'};
    runner.handle({type:'start',sessionId,engine:'claude',cwd:root,prompt:'first',permissionMode:'default',subagents:true});
    await tick();await tick();
    if(!['agentLate','agentBefore','agentNoSnapshot','agentMixed','agentStarted'].includes(mode))await post(0,background([task]));
    if(['agentPending','agentRepeated','agentBefore','agentNoSnapshot','agentMixed','agentStarted','agentLate','agentDenied','agentFailed'].includes(mode)){
      const agent={task_id:'worker',run_id:'agent-run',task_type:'local_agent',description:'build check',ambient:false};
      const nested={...task,parent_task_id:'worker'};
      await post(0,{type:'system',subtype:'task_started',...agent,tool_use_id:'invoke',prompt:'check board CI',is_backgrounded:true});
      if(mode==='agentMixed')await post(0,{type:'system',subtype:'task_started',...agent,task_id:'main',subagent_type:'main-session',is_backgrounded:true});
      if(mode!=='agentNoSnapshot'&&mode!=='agentMixed')await post(0,background(['agentLate','agentBefore','agentNoSnapshot','agentMixed','agentStarted'].includes(mode)?[agent]:[agent,nested]));
      if(mode==='agentBefore'||mode==='agentNoSnapshot'||mode==='agentMixed')await post(0,{type:'system',subtype:'task_started',...nested,tool_use_id:'bash',is_backgrounded:true});
      const terminal={type:'system',subtype:'task_updated',task_id:'cmd',run_id:'r2',patch:{status:'completed'}};
      if(mode==='agentBefore'||mode==='agentNoSnapshot')mock.timers.enable({apis:['setTimeout']});
      if(mode==='agentBefore')await post(0,terminal);
      if(mode==='agentRepeated'){
        mock.timers.enable({apis:['setTimeout']});
        await post(0,terminal);
        await post(0,background([agent,nested]));
      }
      await limit({status:'rejected',rateLimitType:'five_hour',resetsAt:reset});
      runner.handle({type:'send',sessionId,text:'continue once'});
      await reject(true);
      if(mode==='agentMixed'){
        assert.equal(instances.length,1,'do not switch with a background main session');
        await post(0,{...notice,task_id:'main',run_id:'agent-run'});
        await tick();await tick();
      }
      assert.equal(instances.length,2);
      assert.equal(instances[0].closed,false);
      assert.ok(instances[1].options.forkSession);
      if(mode==='agentStarted') {
        await post(0,{type:'system',subtype:'task_started',...nested,tool_use_id:'bash',is_backgrounded:true});
        const late={...agent,task_id:'late',run_id:'late-run'};
        await post(0,{type:'assistant',parent_tool_use_id:'late-invoke',message:{content:[{type:'tool_use',name:'SubagentHandback',input:{message:'late actual answer'},id:'late-answer'}]}});
        await post(0,{...late,type:'system',subtype:'task_started',tool_use_id:'late-invoke',is_backgrounded:true});
        await post(0,{...notice,task_id:'late',run_id:'late-run',summary:'sent'});
      }
      if(mode==='agentLate'){
        await post(0,background([]));
        await post(0,background([agent,nested]));
        await post(0,background([agent,nested]));
        assert.deepEqual(runner.snapshot()[0].background.map(t=>t.id),['worker','cmd']);
      }
      assert.match(delivered[1][1],/check board CI/);
      assert.ok(delivered[1][1].endsWith('continue once'));
      await post(0,{type:'assistant',parent_tool_use_id:'invoke',message:{content:[{type:'tool_use',name:'SubagentHandback',input:{message:(mode==='agentLate'?'x'.repeat(4200):'')+'board is ready'},id:'answer'}]}});
      if(mode==='agentDenied'){
        const denied=await instances[0].options.hooks.PreToolUse[0].hooks[0]({hook_event_name:'PreToolUse',tool_name:'SubagentHandback',tool_input:{},tool_use_id:'answer'});
        assert.equal(denied.hookSpecificOutput.permissionDecision,'deny');
        await post(0,{type:'user',parent_tool_use_id:'invoke',message:{content:[{type:'tool_result',tool_use_id:'answer',is_error:true,content:'denied'}]}});
      }
      const status=mode==='agentFailed'?'failed':'completed';
      const finished={...notice,task_id:'worker',run_id:'agent-run',status,summary:mode==='agentPending'?'sent':'actual terminal notice'};
      if(mode==='agentBefore') {
        mock.timers.tick(5100);await tick();
        assert.deepEqual(runner.snapshot()[0].background.map(t=>t.id),['worker','cmd'],'keep listening while the parent runs');
      }
      if(mode==='agentNoSnapshot')await post(0,terminal);
      await post(1,{...finished,status:'stopped'});
      await post(0,finished);await post(0,finished);
      assert.equal(instances[0].closed,false);
      if(mode==='agentNoSnapshot'||mode==='agentRepeated'){
        mock.timers.tick(5100);await tick();await post(1,done);
        assert.equal(instances[0].closed,true);
        assert.match(delivered[2][1],/"missing":true/);
        assert.equal(delivered[2][1].split('board is ready').length,2);
        mock.timers.reset();runner.shutdown();runner=undefined;continue;
      }
      if(mode==='agentBefore')mock.timers.reset();
      await post(0,notice);await post(1,done);
      assert.equal(instances[0].closed,true);
      assert.equal(delivered.length,3);
      if(mode==='agentStarted')assert.match(delivered[2][1],/late actual answer/);
      else if(mode==='agentLate')assert.match(delivered[2][1],/중략.*board is ready/);
      else if(mode==='agentPending'||mode==='agentBefore'||mode==='agentMixed')assert.equal(delivered[2][1].split('board is ready').length,2);
      else {assert.doesNotMatch(delivered[2][1],/board is ready/);assert.match(delivered[2][1],/actual terminal notice/);}
      assert.match(delivered[2][1],/actual result/);
      assert.equal(output.filter(m=>m.type==='subagent'&&m.subagent.id==='worker'&&m.subagent.status===status).length,1);
      runner.shutdown();runner=undefined;continue;
    }
    if(mode.endsWith('Loop')){
      const disable=mode==='disableLoop'||mode==='toggleLoop';
      const slow=mode==='slowLoop'||disable;
      const automatic=mode==='autoLoop'||mode==='recoveryRaceLoop'||slow;
      const currentFirst=mode==='currentLoop'||mode==='agentLoop'||automatic;
      // Measure both recovery deadlines from this scenario, independent of earlier cases.
      const reset=Math.floor(Date.now()/1000)+600;
      const delay=slow?598000:currentFirst?900000:30000;
      const second={...task,task_id:'second',run_id:'r3',task_type:mode==='agentLoop'?'local_agent':'local_bash'};
      await post(0,background([task,second,...(mode==='ambientLoop'?[{...task,task_id:'watch',ambient:true}]:[])]));
      if(mode!=='ambientLoop'){
        mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
        store.markExhausted(store.view().profiles.find(p=>p.name==='B').id,Date.now()+delay);
      }
      await limit({status:'rejected',rateLimitType:'five_hour',resetsAt:reset});
      if(!automatic)runner.handle({type:'send',sessionId,text:'continue once'});
      await reject(true);
      if(mode==='recoveryRaceLoop'){
        mock.timers.setTime(Date.now()+601000);
        runner.handle({type:'send',sessionId,text:'new instruction'});
        await tick();mock.timers.tick(1);await tick();
        await post(0,done);await tick();await tick();
        assert.deepEqual(delivered.map(x=>x[1]),['first','new instruction']);
        mock.timers.reset();runner.shutdown();runner=undefined;continue;
      }
      if(mode!=='ambientLoop'){
        assert.equal(instances.length,1);
        if(mode==='loginLoop'){
          const id=store.create('C').id;
          runner.handle({type:'account_profiles',sessionId:'settings',request:{action:'check',id}});
          await tick();await tick();await tick();
          assert.equal(instances.length,2);
          assert.equal(store.selected(sessionId),id);
        }
        if(slow)store.check=async()=>{
          if(disable){
            runner.handle({type:'send',sessionId,text:'during check'});
            runner.handle({type:'account_profiles',sessionId:'settings',request:{action:'autoSwitch',enabled:false}});
            if(mode==='toggleLoop')runner.handle({type:'account_profiles',sessionId:'settings',request:{action:'autoSwitch',enabled:true}});
          }
          mock.timers.tick(3000);
        };
        if(mode==='probeLoop')store.check=async()=>{
          await limit({status:'rejected',rateLimitType:'seven_day',resetsAt:reset+3600});
          throw Error('login failed');
        };
        if(mode==='autoLoop'){
          runner.handle({type:'set_mode',sessionId,permissionMode:'default'});
          runner.handle({type:'set_model',sessionId,model:'opus'});
        }
        if(mode==='interruptLoop')runner.handle({type:'interrupt',sessionId});
        mock.timers.tick(Math.min(delay+1,601000));await tick();await tick();await tick();
        if(mode==='probeLoop'){
          assert.equal(delivered.length,1);
          assert.equal(instances.length,1);
          mock.timers.tick(601000);await tick();await tick();
          assert.equal(delivered.length,1);
          mock.timers.tick(3600000);await tick();await tick();
        }
        mock.timers.reset();
        if(mode==='probeLoop'||mode==='interruptLoop'||currentFirst){
          assert.equal(instances.length,1);
          assert.equal(instances[0].closed,false);
          assert.equal(delivered.length,mode==='interruptLoop'?1:2);
          if(mode==='currentLoop')assert.equal(delivered[1][1],'continue once');
          if(disable)assert.equal(delivered[1][1],'during check');
          else if(automatic){
            assert.equal(delivered[1][1],'이어서 진행해주세요.');
            await reject(true);
            assert.equal(delivered.length,2);
          }
          runner.shutdown();runner=undefined;continue;
        }
      }
      assert.equal(instances.length,2,mode);
      assert.equal(instances[0].closed,false);
      assert.equal(delivered.length,2);
      assert.ok(delivered[1][1].endsWith('continue once'));
      assert.match(delivered[1][1],/"runningCount":2/);
      await post(0,notice);
      await post(0,{...notice,task_id:'second',run_id:'r3',summary:'second result'});
      await post(1,done);
      assert.equal(delivered.length,3);
      assert.match(delivered[2][1],/second result/);
      assert.match(delivered[2][1],/actual result/);
      runner.shutdown();runner=undefined;continue;
    }
    if(mode==='partial'||mode==='mixedLoss'){
      await post(0,{type:'system',subtype:'task_started',task_id:'agent',task_type:'local_agent',description:'review',prompt:'inspect changes'});
      await post(0,{...notice,task_id:'agent',status:'failed',summary:'interrupted review'});
      await post(0,background([task,{...task,task_id:'second',run_id:'r3'}]));
      await reject(true);
      assert.match(delivered[1][1],/inspect changes/);
      assert.match(delivered[1][1],/interrupted review/);
      assert.match(delivered[1][1],/second/);
      await post(1,{type:'system',subtype:'init',session_id:'fork-id',model:'opus'});
      const abort=new AbortController();
      const permission=instances[1].options.canUseTool('Bash',{command:'pwd'},{signal:abort.signal,toolUseID:'run'});
      assert.equal(output.at(-1).type,'approval_request');
      abort.abort();
      assert.equal((await permission).behavior,'deny');
      const fresh={...task,task_type:'local_agent',run_id:'r5',description:'new agent'};
      await post(1,{type:'system',subtype:'task_started',...fresh,is_backgrounded:true});
      await post(1,{type:'system',subtype:'task_started',task_id:'child',parent_task_id:'cmd',task_type:'local_agent',run_id:'child-run',description:'child'});
      assert.ok(output.some(m=>m.type==='subagent'&&m.subagent.id==='child'&&m.subagent.parentId==='cmd@r5'));
      await post(1,background([task,fresh]));
      assert.deepEqual(runner.snapshot()[0].background.map(t=>t.id),['cmd','second','cmd@r5']);
      await post(1,{...notice,run_id:'r5',summary:'new result'});
      assert.ok(output.some(m=>m.type==='subagent'&&m.subagent.id==='cmd@r5'&&m.subagent.summary==='new result'));
      await post(1,background([]));
      await post(1,done);
      await post(0,notice);await post(0,notice);
      if(mode==='mixedLoss'){
        instances[0].adapter.close();await tick();await tick();
        assert.match(delivered[2][1],/actual result/);
        assert.ok(output.some(m=>m.event?.state==='warning'&&m.event.detail.message.includes('실행 기록')));
        runner.shutdown();runner=undefined;continue;
      }
      await new Promise(resolve=>setTimeout(resolve,300));
      assert.equal(delivered.length,3);
      assert.match(delivered[2][1],/actual result/);
      assert.equal(instances[0].closed,false);
      assert.deepEqual(runner.snapshot()[0].background.map(t=>t.id),['second']);
      await post(0,{...notice,task_id:'second',run_id:'r3',summary:'SECOND RESULT'});
      assert.equal(delivered.length,3);
      await post(1,done);await tick();
      assert.equal(delivered.length,4);
      assert.match(delivered[3][1],/SECOND RESULT/);
      assert.doesNotMatch(delivered[3][1],/actual result/);
      runner.shutdown();runner=undefined;continue;
    }
    if(mode==='removed'||mode==='allRemoved'||mode==='beforeResult'){
      const gate=Promise.withResolvers(), check=store.check.bind(store);
      store.check=async id=>{await gate.promise;return check(id)};
      await post(0,background([task,{...task,task_id:'second',run_id:'r3'}]));
      if (mode==='beforeResult') {
        await limit({status:'rejected',rateLimitType:'five_hour',resetsAt:reset});
        await post(0,background([task]));
      }
      await reject(true);
      if(mode!=='beforeResult')await post(0,background(mode==='removed'?[task]:[]));
      gate.resolve();await tick();await tick();
      assert.equal(instances[0].closed,false);
      await post(0,{...notice,task_id:'second',run_id:'r3',summary:'SECOND RESULT'});
      await post(0,notice);await post(1,done);
      assert.equal(delivered.length,3);
      assert.match(delivered[2][1],/SECOND RESULT/);
      assert.match(delivered[2][1],/actual result/);
      runner.shutdown();runner=undefined;continue;
    }
    if(mode==='completedEarly'){
      await post(0,background([task,{...task,task_id:'agent',task_type:'local_agent'}]));
      await post(0,{type:'system',subtype:'task_started',...task,is_backgrounded:true});
      await post(0,notice);
      await post(0,background([task]));
    }
    if(mode==='pendingApproval')void instances[0].options.canUseTool('Read',{}, {signal:new AbortController().signal,toolUseID:'read'});
    if(mode==='pending'){
      await limit({status:'rejected',rateLimitType:'five_hour',resetsAt:reset});
      runner.handle({type:'send',sessionId,text:'latest'});
    }
    await reject(true);
    if(mode==='unsupported'||mode==='pendingApproval'){
      assert.equal(instances.length,1);assert.equal(instances[0].closed,false);
      runner.shutdown();runner=undefined;continue;
    }
    if(mode==='throw'){
      assert.equal(instances[0].closed,false);
      await post(0,notice);
      assert.equal(output.filter(m=>m.type==='subagent'&&m.subagent.status==='completed').length,1);
      runner.shutdown();runner=undefined;continue;
    }
    assert.equal(instances.length,2,mode);
    if(mode==='completedEarly'){
      await post(1,done);await tick();
      assert.equal(output.filter(m=>m.type==='subagent'&&m.subagent.status==='completed').length,1);
      assert.match(delivered[2][1],/actual result/);
      runner.shutdown();runner=undefined;continue;
    }
    const [old,next]=instances;
    assert.ok(next.options.forkSession);assert.equal(next.options.resume,'history');
    assert.notEqual(old.options.env.CLAUDE_CONFIG_DIR,next.options.env.CLAUDE_CONFIG_DIR);
    assert.ok(delivered[1][1].endsWith(mode==='pending'?'latest':'이어서 진행해주세요.'));
    const hook=(client,name)=>client.options.hooks.PreToolUse[0].hooks[0]({hook_event_name:'PreToolUse',tool_name:name,tool_input:{},tool_use_id:'x'});
    assert.equal((await hook(old,'Read')).hookSpecificOutput.permissionDecision,'deny');
    assert.deepEqual(await hook(next,'Bash'),{});
    assert.deepEqual(await hook(next,'Read'),{});
    await post(1,{...notice,status:'stopped',reason:'worker_restart'});
    await post(1,{type:'system',subtype:'init',session_id:'fork-id',model:'opus'});
    await post(1,background([]));
    assert.deepEqual(runner.snapshot()[0].background.map(t=>t.id),['cmd']);
    await post(0,{...notice,run_id:'r1'});
    await post(0,{type:'system',subtype:'init',session_id:'stale'});
    assert.equal(old.closed,false);
    assert.deepEqual(output.filter(m=>m.type==='engine_session').map(m=>m.engineSessionId),['history','fork-id']);
    if(mode==='stop')runner.handle({type:'interrupt',sessionId});
    if(mode==='disableAfter')runner.handle({type:'account_profiles',sessionId:'settings',request:{action:'autoSwitch',enabled:false}});
    if(mode==='newFailure'){await post(1,done);next.adapter.close();await tick();
      runner.handle({type:'send',sessionId,text:'after failure'});
      assert.equal(instances.length,2);assert.equal(old.closed,false);}
    if(mode==='oldFailure'){old.adapter.close();await tick();}
    else {
      await post(0,background([]));
      await post(0,notice);
      assert.equal(old.closed,true);
      if(mode==='drain')assert.deepEqual(await hook(next,'Bash'),{});
      assert.equal(output.filter(m=>m.type==='subagent'&&m.subagent.status==='completed').length,1);
    }
    if(mode==='newFailure'){
      await tick();await tick();
      assert.deepEqual(delivered.at(-1),['fork-id','after failure']);
    } else assert.equal(delivered.length,2,'wait for interactive turn');
    if(mode!=='newFailure'){
      await post(1,done);await tick();
      if(holdResult){
        assert.equal(delivered.length,2);
        assert.deepEqual(await hook(next,'Bash'),{});
        assert.equal(runner.snapshot()[0].busy,true);
        if(mode==='cancelUnread')runner.handle({type:'interrupt',sessionId});
        if(mode==='disableUnread')runner.handle({type:'account_profiles',sessionId:'settings',request:{action:'autoSwitch',enabled:false}});
        await tick();holdResult.resolve();await tick();
        if(mode.endsWith('Unread')){
          assert.equal(delivered.length,2,mode);
          assert.equal(runner.snapshot()[0].busy,false);
          runner.handle({type:'send',sessionId,text:'manual'});
          await tick();
          assert.deepEqual(delivered[2],['history','manual']);
          runner.shutdown();runner=undefined;continue;
        }
      }
      const resumed=mode==='agentOnly'||mode==='pending'||mode==='drain';
      assert.equal(delivered.length,resumed?3:2,mode);
      if(resumed)assert.match(delivered[2][1],/actual result/);
      assert.deepEqual(await hook(next,'Bash'),{});
    }
    runner.shutdown();runner=undefined;
  }
}finally{
  await runner?.shutdown();
  rmSync(root,{recursive:true,force:true});
}
`;
  const result=spawnSync(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',driver],{
    cwd:resolve(import.meta.dirname,'../..'),encoding:'utf8',timeout:15000,
  });
  assert.equal(result.status,0,result.stderr||String(result.error));
});
