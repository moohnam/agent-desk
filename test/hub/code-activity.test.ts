import {test} from 'node:test';
import assert from 'node:assert/strict';
import {codeIntent, codeCompletion, onlyLooks, resultEvidence, workFolder} from '../../hub/src/code-activity-evidence.ts';

test('code activity recognizes edits and exact commit/PR creation, not reads or mentions',()=>{
 const edit=codeIntent('Edit',{file_path:'/repo/a.ts'},'/repo');
 assert.deepEqual(codeCompletion(edit,false,{}),{kind:'edit',cwd:'/repo',paths:['/repo/a.ts']});
 const commit=codeIntent('Bash',{command:"cd '/repo/with space' && git commit -m 'fix'"},'/repo');
 assert.deepEqual(codeCompletion(commit,false,resultEvidence('[feature abcdef123] fix\n 1 file changed')),{kind:'commit',cwd:'/repo/with space',commit:'abcdef123'});
 const pr=codeIntent('Bash',{command:'gh pr create --title fix',cwd:'/repo'},'/other');
 assert.equal(codeCompletion(pr,false,resultEvidence('https://github.com/me/repo/pull/7\n')).pr,'https://github.com/me/repo/pull/7');
 assert.equal(codeIntent('Bash',{command:'gh pr view 7'},'/repo').kind,'read');
 assert.equal(codeIntent('Read',{file_path:'/repo/a.ts'},'/repo').kind,'read');
 assert.equal(codeCompletion(commit,true,resultEvidence('[feature abcdef123] fix')).kind,'unknown');
 assert.equal(codeCompletion(commit,false,{}).kind,'unknown');
});
test('opaque scripts, mixed commands and ambiguous output cannot invent a result',()=>{
 for(const command of ['python3 fix.py','git status; git commit -m fix','echo "git commit"','git commit -m "$(touch x)"'])
  assert.equal(codeIntent('Bash',{command},'/repo').kind,'unknown');
 const intent=codeIntent('Bash',{command:'git commit -q -m fix'},'/repo');
 assert.equal(codeCompletion(intent,false,{}).kind,'unknown');
 assert.equal(codeCompletion(codeIntent('Bash',{command:'gh pr create'},'/repo'),false,resultEvidence('https://github.com/a/b/pull/1\nhttps://github.com/a/b/pull/2')).kind,'unknown');
 assert.equal(codeIntent('Edit',{changes:[{path:'/repo/a.ts'},{path:'/other/b.ts'}]},'/repo').paths?.length,2);
});

import {mkdtempSync,writeFileSync,rmSync,realpathSync,mkdirSync,symlinkSync,utimesSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {Store} from '../../hub/src/db.ts';
import {Hub} from '../../hub/src/hub.ts';
import {SkillStore} from '../../hub/src/skills.ts';
import {codeActivities} from '../../hub/src/code-activities.ts';
import {commitCommand} from '../../hub/src/code-reflog.ts';
import {taskCodeView} from '../../hub/src/code-view.ts';
import {CodeCollector} from '../../hub/src/runner/code-collector.ts';
import {observedCodeFact} from '../../hub/src/code-activity-location.ts';
import {Runner} from '../../hub/src/runner/runner.ts';
import type {CodeFact} from '../../shared/code-activity.ts';
async function fixture(run:(f:{root:string;hub:Hub;task:string;session:string;git:(...args:string[])=>string;accept:(fact:CodeFact,seq?:number)=>number})=>Promise<void>){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'desk-code-context-'))),db=new Store(':memory:');
 const git=(...args:string[])=>execFileSync('git',['-C',root,...args],{stdio:'pipe'}).toString().trim();
 const hub=new Hub(db,{skills:new SkillStore(join(root,'skills')),runner:()=>({connected:true,id:'test',engines:new Set(['claude']),has:()=>false,handle:()=>{}})});
 try{
  git('init');git('config','user.name','Test');git('config','user.email','test@example.com');
  writeFileSync(join(root,'a.ts'),'before\n');writeFileSync(join(root,'b.ts'),'before\n');git('add','.');git('commit','-m','base');git('remote','add','origin','https://github.com/me/repo.git');
  const project=hub.createProject('test',root),task=hub.createTask(project.id,'context','start','default','claude').id,session=db.latestSession(task)!.id;
  let sequence=0;const accept=(fact:CodeFact,seq=++sequence)=>codeActivities(hub).accept(session,{version:1,epoch:'test',seq,operation:'done:op'+seq,fact});
  await run({root,hub,task,session,git,accept});
 }finally{hub.dispose();db.database.close();rmSync(root,{recursive:true,force:true});}
}
test('thread opening follows edit -> exact commit -> PR -> unknown -> later edit',()=>fixture(async({root,hub,task,git,accept})=>{
 writeFileSync(join(root,'a.ts'),'edited\n');accept({kind:'edit',cwd:root,paths:[join(root,'a.ts')]});
 let view=await taskCodeView(hub,{task_id:task,openingContext:true});
 assert.equal(view.opening?.mode,'working');assert.equal(view.path,'a.ts');assert.match(view.diff!,/\+edited/);
 git('add','a.ts');git('commit','-m','my change');const sha=git('rev-parse','HEAD');accept({kind:'commit',cwd:root,commit:sha});
 git('checkout','--orphan','unrelated');git('rm','-rf','.');writeFileSync(join(root,'other.ts'),'other\n');git('add','.');git('commit','-m','other');
 view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.commit,sha);assert.equal(view.opening?.mode,'commit');
 const detail=await taskCodeView(hub,{task_id:task,openingHandle:view.opening!.handle,path:'a.ts'});assert.match(detail.diff!,/\+edited/);
 await assert.rejects(taskCodeView(hub,{task_id:task,commit:sha}),/커밋을 찾을 수 없습니다/);
 accept({kind:'pr',cwd:root,pr:'https://github.com/me/repo/pull/7'});
 view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.opening?.pr,'https://github.com/me/repo/pull/7');
 accept({kind:'unknown',cwd:root});view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.opening?.mode,'pr');assert.match(view.opening!.notice!,/이후 작업/);
 writeFileSync(join(root,'other.ts'),'next\n');accept({kind:'edit',cwd:root,paths:[join(root,'other.ts')]});
 view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.path,'other.ts');assert.equal(view.opening?.notice,undefined);
}));
test('out of order first delivery cannot reverse completed operation order',()=>fixture(async({root,hub,task,accept})=>{
 const edit={kind:'edit' as const,cwd:root,paths:[join(root,'a.ts')]};
 assert.equal(accept({kind:'pr',cwd:root,pr:'https://github.com/me/repo/pull/8'},2),0);
 assert.equal(accept(edit,1),2);
 assert.equal((await taskCodeView(hub,{task_id:task,openingContext:true})).opening?.mode,'pr');
 assert.equal(accept(edit,1),2);
}));
test('collector survives ack/restart and does not replay completed operation as new',()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-code-collector-'));let collector=new CodeCollector(join(dir,'code.db'));
 try{
  collector.observe('s',{kind:'tool',toolUseId:'edit',name:'Edit',input:{file_path:join(dir,'a.ts')}},dir);
  const receipt=collector.observe('s',{kind:'tool_result',toolUseId:'edit',isError:false,text:''},dir)!;
  assert.equal(receipt.fact.kind,'edit');collector.acknowledge('s',receipt.epoch,receipt.seq);collector.close();collector=new CodeCollector(join(dir,'code.db'));
  assert.equal(collector.observe('s',{kind:'tool_result',toolUseId:'edit',isError:false,text:''},'/repo'),undefined);
  const messages:unknown[]=[];collector.replay(m=>messages.push(m));assert.deepEqual(messages,[]);
 }finally{collector.close();rmSync(dir,{recursive:true,force:true});}
});
test('nested registered worktree and same-file partial commit keep the thread working set',()=>fixture(async({root,hub,task,git,accept})=>{
 const other=join(root,'tmp','feature');git('worktree','add','-b','feature',other);
 writeFileSync(join(other,'a.ts'),'first\n');accept({kind:'edit',cwd:other,paths:[join(other,'a.ts')]});
 let view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.root,other);assert.match(view.diff!,/\+first/);
 execFileSync('git',['-C',other,'add','a.ts']);writeFileSync(join(other,'a.ts'),'remaining\n');execFileSync('git',['-C',other,'commit','-m','partial'],{stdio:'pipe'});
 accept({kind:'commit',cwd:other,commit:execFileSync('git',['-C',other,'rev-parse','HEAD']).toString().trim()});
 writeFileSync(join(other,'b.ts'),'second\n');accept({kind:'edit',cwd:other,paths:[join(other,'b.ts')]});
 view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.path,'b.ts');assert.deepEqual(new Set(view.files.map(f=>f.path)),new Set(['a.ts','b.ts']));
}));
test('unclassified operations cannot erase the last confirmed result after history retention',()=>fixture(async({root,hub,task,accept})=>{
 accept({kind:'pr',cwd:root,pr:'https://github.com/me/repo/pull/12'});
 for(let i=0;i<110;i++)accept({kind:'unknown',cwd:root});
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.opening?.mode,'pr');assert.match(view.opening!.notice!,/이후 작업/);
}));
test('reported work is CAS protected, idempotent and signed with every semantic field',()=>fixture(async({root,hub,task,session})=>{
 const activities=codeActivities(hub),report={section:'code_context',action:'report_work',report_version:1,operation_id:'reported1',expected_activity_revision:'0',worktree:root,kind:'edit',paths:[join(root,'a.ts')]};
 await activities.report(task,session,report,()=>{});const first=activities.revision(task);
 assert.equal((await activities.report(task,session,report,()=>{})).activity_revision,first);
 await assert.rejects(activities.report(task,session,{...report,operation_id:'reported2'},()=>{}),/최근 작업/);
 assert.equal((await taskCodeView(hub,{task_id:task,openingContext:true})).opening?.evidence,'reported');
}));
import {signRequest,verifyRequest,credentialDigest,toolFields} from '../../hub/src/request-proof.ts';
test('report proof binds each new semantic field',()=>{
 const token='a'.repeat(43),args={section:'code_context',action:'report_work',session_id:'s',task_id:'t',report_version:1,operation_id:'op',expected_activity_revision:'1',worktree:'/repo',kind:'edit',paths:['/repo/a.ts'],commit:'a'.repeat(40),pr:'https://github.com/me/repo/pull/1',resolves_operation_ids:['done:op']};
 const proof=signRequest(token,toolFields('desk_settings',args));
 assert.equal(verifyRequest(credentialDigest(token),toolFields('desk_settings',args),proof),true);
 for(const key of Object.keys(args))assert.equal(verifyRequest(credentialDigest(token),toolFields('desk_settings',{...args,[key]:'changed'}),proof),false,key);
});
test('opening handle is task and client scoped and preserves an old commit across later activity',()=>fixture(async({root,hub,task,git,accept})=>{
 const sha=git('rev-parse','HEAD');accept({kind:'commit',cwd:root,commit:sha});
 const view=await taskCodeView(hub,{task_id:task,openingContext:true},false,'client1');
 for(let i=0;i<110;i++)accept({kind:'pr',cwd:root,pr:'https://github.com/me/repo/pull/'+(i+1)});
 const detail=await taskCodeView(hub,{task_id:task,openingHandle:view.opening!.handle,path:'a.ts'},false,'client1');assert.equal(detail.commit,sha);
 await assert.rejects(taskCodeView(hub,{task_id:task,openingHandle:view.opening!.handle,path:'a.ts'},false,'client2'),/유효 기간/);
 await taskCodeView(hub,{task_id:task,openingHandle:view.opening!.handle,releaseOpening:true},false,'client1');
 await assert.rejects(taskCodeView(hub,{task_id:task,openingHandle:view.opening!.handle,path:'a.ts'},false,'client1'),/열어|열기|열리/);
}));
test('one operation in two worktrees asks instead of guessing, and opens the chosen diff',()=>fixture(async({root,hub,task,git,accept})=>{
 const other=join(root,'tmp','second');git('worktree','add','-b','second',other);
 writeFileSync(join(root,'a.ts'),'main edit\n');writeFileSync(join(other,'a.ts'),'second edit\n');
 accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'a.ts'),join(other,'a.ts')]}));
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.opening?.mode,'ambiguous');assert.equal(view.opening?.choices?.length,2);
 const choice=view.opening!.choices!.find(c=>c.label===other)!;
 const selected=await taskCodeView(hub,{task_id:task,openingHandle:view.opening!.handle,openingChoice:choice.id});
 assert.equal(selected.root,other);assert.match(selected.diff!,/\+second edit/);
}));
test('shell newline separators are opaque rather than silently classified as a read',()=>{
 assert.equal(codeIntent('Bash',{command:'git status\ngit commit -m fix'},'/repo').kind,'unknown');
});
test('collector overflow preserves an unknown marker, bounds output and resumes only after ack',()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-code-overflow-'));const collector=new CodeCollector(join(dir,'state'),4);
 try{
  for(let i=0;i<20;i++)collector.observe('s',{kind:'tool_result',toolUseId:'id'+i,isError:false,text:''},dir);
  const messages:any[]=[];collector.replay(m=>messages.push(m));assert.equal(messages.length,4);assert.equal(messages.at(-1).receipt.fact.kind,'unknown');
  collector.acknowledge('s',collector.epoch,4);const after=collector.observe('s',{kind:'tool_result',toolUseId:'after',isError:false,text:''},dir);assert.equal(after?.seq,5);
 }finally{collector.close();rmSync(dir,{recursive:true,force:true});}
});

test('native runner callback records actual file completion and historical duplicates do not change the frontier',()=>fixture(async({root,hub,task,session})=>{
 let emit!:Parameters<NonNullable<NonNullable<ConstructorParameters<typeof Runner>[2]>['start']>>[0]['emit'];
 const activities=codeActivities(hub),messages:any[]=[];
 const runner=new Runner('test',m=>{messages.push(m);if(m.type==='code_activity')activities.accept(session,m.receipt);},{start:options=>{emit=options.emit;return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){}};}});
 try{
  runner.handle({type:'start',sessionId:session,engine:'claude',cwd:root,prompt:'fixture',permissionMode:'default'});
  emit({type:'event',sessionId:session,event:{kind:'tool',toolUseId:'edit1',name:'Edit',input:{file_path:join(root,'a.ts')}}});
  writeFileSync(join(root,'a.ts'),'native callback edit\n');
  emit({type:'event',sessionId:session,event:{kind:'tool_result',toolUseId:'edit1',isError:false,text:'done'}});
  const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.match(view.diff!,/native callback edit/);assert.equal(view.opening?.notice,undefined);
  assert.equal(messages.filter(m=>m.type==='code_activity').length,2);
 }finally{runner.shutdown();}
 const collector=new CodeCollector(':memory:');
 try{
  collector.observe(session,{kind:'tool',toolUseId:'edit',name:'Edit',input:{file_path:join(root,'a.ts')}},root,'child:');
  collector.observe(session,{kind:'tool_result',toolUseId:'edit',isError:false,text:''},root,'child:');
  assert.equal(collector.observe(session,{kind:'tool_result',toolUseId:'edit',isError:false,text:''},root,'child:',true),undefined);
 }finally{collector.close();}
}));
test('collector identity replacement cannot promote a late old result',()=>fixture(async({root,hub,task,session,accept})=>{
 accept({kind:'pr',cwd:root,pr:'https://github.com/me/repo/pull/12'});
 codeActivities(hub).accept(session,{version:1,epoch:'replacement',seq:1,operation:'late',fact:{kind:'pr',cwd:root,pr:'https://github.com/me/repo/pull/1'}});
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.opening?.pr,'https://github.com/me/repo/pull/12');assert.match(view.opening!.notice!,/순서/);
}));
test('markdown edits and non-Git edits open the actual source',()=>fixture(async({root,hub,task,accept})=>{
 writeFileSync(join(root,'note.md'),'# changed markdown\n');accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'note.md')]}));
 const markdown=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(markdown.path,'note.md');assert.match(markdown.diff??markdown.source??'',/changed markdown/);
 rmSync(join(root,'.git'),{recursive:true,force:true});
 writeFileSync(join(root,'a.ts'),'plain folder edit\n');accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'a.ts')]}));
 const plain=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(plain.source,'plain folder edit\n');assert.equal(plain.opening?.mode,'working');
}));
test('deleting the checkout keeps a verified commit readable from the surviving repository',()=>fixture(async({root,hub,task,git,accept})=>{
 const other=join(root,'tmp','checkout');git('worktree','add','-b','checkout',other);
 writeFileSync(join(other,'a.ts'),'checkout commit\n');execFileSync('git',['-C',other,'commit','-am','checkout edit'],{stdio:'pipe'});
 const sha=execFileSync('git',['-C',other,'rev-parse','HEAD']).toString().trim();accept(observedCodeFact({kind:'commit',cwd:other,commit:sha}));
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.commit,sha);
 git('worktree','remove',other);
 const detail=await taskCodeView(hub,{task_id:task,openingHandle:view.opening!.handle,path:'a.ts'});assert.equal(detail.commit,sha);assert.match(detail.diff!,/checkout commit/);
}));

import {DatabaseSync} from 'node:sqlite';
test('collector upgrades an existing receipt database without losing its watermark',()=>{
 const dir=mkdtempSync(join(tmpdir(),'desk-code-migrate-')),path=join(dir,'state'),db=new DatabaseSync(path);
 db.exec("CREATE TABLE stream(session TEXT PRIMARY KEY,seq INTEGER NOT NULL DEFAULT 0,acked INTEGER NOT NULL DEFAULT 0); INSERT INTO stream VALUES('s',5,5)");db.close();
 const collector=new CodeCollector(path);
 try{assert.equal(collector.observe('s',{kind:'tool_result',toolUseId:'next',isError:false,text:''},dir)?.seq,6);}finally{collector.close();rmSync(dir,{recursive:true,force:true});}
});
test('read-only history cannot erase a later unknown barrier',()=>fixture(async({root,hub,task,accept})=>{
 accept({kind:'pr',cwd:root,pr:'https://github.com/me/repo/pull/12'});
 accept({kind:'unknown',cwd:root});
 for(let i=0;i<110;i++)accept({kind:'read',cwd:root});
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});
 assert.equal(view.opening?.mode,'pr');assert.match(view.opening!.notice??'',/이후 작업/);
}));
test('corrected unknown paths survive retention and a later native edit',()=>fixture(async({root,hub,task,session,accept})=>{
 writeFileSync(join(root,'a.ts'),'reported edit\n');
 const activities=codeActivities(hub);accept({kind:'unknown',cwd:root});
 await activities.report(task,session,{section:'code_context',action:'report_work',report_version:1,operation_id:'report-a',resolves_operation_ids:['done:op1'],expected_activity_revision:activities.revision(task),worktree:root,kind:'edit',paths:[join(root,'a.ts')]},()=>{});
 for(let i=0;i<110;i++)accept({kind:'read',cwd:root});
 writeFileSync(join(root,'b.ts'),'native edit\n');accept({kind:'edit',cwd:root,paths:[join(root,'b.ts')]});
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.deepEqual(view.files.map(f=>f.path).sort(),['a.ts','b.ts']);
}));
test('a first late receipt from a replaced session cannot override the current session',()=>fixture(async({root,hub,task,session,accept})=>{
 accept({kind:'pr',cwd:root,pr:'https://github.com/me/repo/pull/1'});
 const current='replacement-session';
 hub.store.createSession({...hub.store.getSession(session)!,id:current,engine_session_id:null,created_at:'2099-01-01T00:00:00.000Z'});
 codeActivities(hub).accept(current,{version:1,epoch:'new',seq:1,operation:'done:current',fact:{kind:'pr',cwd:root,pr:'https://github.com/me/repo/pull/2'}});
 accept({kind:'pr',cwd:root,pr:'https://github.com/me/repo/pull/3'});
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.opening?.pr,'https://github.com/me/repo/pull/2');assert.match(view.opening!.notice??'',/순서/);
}));
import {CodeActivities,validatedTarget} from '../../hub/src/code-activities.ts';
test('transient validation retries automatically and a successful retry keeps operation order',()=>fixture(async({root,hub,task,session})=>{
 let attempts=0;
 const activities=new CodeActivities(hub,async(...args)=>{if(++attempts===1)throw Object.assign(new Error('일시적인 파일 시스템 오류'),{code:'ETIMEDOUT'});return validatedTarget(...args);});
 try{
  activities.accept(session,{version:1,epoch:'retry',seq:1,operation:'done:edit',fact:{kind:'edit',cwd:root,paths:[join(root,'a.ts')]}});
  assert.equal((await activities.opening(task,'test')).mode,'unavailable');
  const before=activities.revision(task);
  const limit=Date.now()+3000;while(attempts<2){assert.ok(Date.now()<limit,'automatic retry did not run');await new Promise(r=>setTimeout(r,20));}
  const view=await activities.opening(task,'test');assert.equal(view.mode,'working');assert.equal(attempts,2);assert.notEqual(view.revision,before);
 }finally{activities.dispose();}
}));
test('validation retry budget survives restart and explicit retry can recover an exhausted result',()=>fixture(async({root,hub,task,session})=>{
 let attempts=0,recovered=false;
 const probe:typeof validatedTarget=async(...args)=>{attempts++;if(!recovered)throw Object.assign(new Error('잠시 사용할 수 없습니다'),{code:'EBUSY'});return validatedTarget(...args);};
 let activities=new CodeActivities(hub,probe);
 try{
  activities.accept(session,{version:1,epoch:'retry',seq:1,operation:'done:edit',fact:{kind:'edit',cwd:root,paths:[join(root,'a.ts')]}});
  assert.equal((await activities.opening(task,'test')).mode,'unavailable');
  for(let i=0;i<3;i++){
   activities.dispose();
   // Simulate downtime passing the saved deadline, without changing the saved retry budget.
   hub.store.database.prepare('UPDATE code_activity_validation SET retry_at=? WHERE retry_at IS NOT NULL').run(Date.now()-1);
   activities=new CodeActivities(hub,probe);
   assert.equal((await activities.opening(task,'test')).mode,'unavailable');
  }
  assert.equal(attempts,4);
  activities.dispose();activities=new CodeActivities(hub,probe);
  await activities.opening(task,'test');assert.equal(attempts,4,'restart must not replenish retries');
  recovered=true;
  assert.equal((await activities.opening(task,'test',false,true)).mode,'working');assert.equal(attempts,5);
 }finally{activities.dispose();}
}));
test('permanent validation failure waits for explicit retry',()=>fixture(async({root,hub,task,session})=>{
 let attempts=0,recovered=false;
 const activities=new CodeActivities(hub,async(...args)=>{attempts++;if(!recovered)throw new Error('작업 폴더가 삭제되었습니다');return validatedTarget(...args);});
 try{
  activities.accept(session,{version:1,epoch:'retry',seq:1,operation:'done:edit',fact:{kind:'edit',cwd:root,paths:[join(root,'a.ts')]}});
  assert.equal((await activities.opening(task,'test')).mode,'unavailable');
  recovered=true;assert.equal((await activities.opening(task,'test')).mode,'unavailable');assert.equal(attempts,1);
  assert.equal((await activities.opening(task,'test',false,true)).mode,'working');
 }finally{activities.dispose();}
}));
import {validCodeFact} from '../../shared/code-activity.ts';
test('creation evidence has a bounded URL size before it leaves an adapter',()=>{
 const pr='https://github.com/'+'a'.repeat(100000)+'/repo/pull/1';
 assert.equal(validCodeFact({kind:'pr',cwd:'/repo',pr}),false);
 assert.equal(resultEvidence(pr).prs,undefined);
});

test('gap-delivered edit remains in cumulative working files',()=>fixture(async({root,hub,task,accept})=>{
 writeFileSync(join(root,'a.ts'),'edit A\n');writeFileSync(join(root,'b.ts'),'edit B\n');
 accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'a.ts')]}),2);
 accept({kind:'read',cwd:root},1);
 accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'b.ts')]}),3);
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});
 assert.deepEqual(view.files.map(f=>f.path).sort(),['a.ts','b.ts']);
}));
test('multi-worktree choice retains previous edits in chosen checkout',()=>fixture(async({root,hub,task,git,accept})=>{
 const other=join(root,'tmp','second');git('worktree','add','-b','second',other);
 writeFileSync(join(root,'a.ts'),'earlier A\n');
 accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'a.ts')]}));
 await taskCodeView(hub,{task_id:task,openingContext:true});
 writeFileSync(join(root,'b.ts'),'new B\n');writeFileSync(join(other,'b.ts'),'other B\n');
 accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'b.ts'),join(other,'b.ts')]}));
 const opening=await taskCodeView(hub,{task_id:task,openingContext:true});
 const choice=opening.opening!.choices!.find(c=>c.label===root)!;
 const view=await taskCodeView(hub,{task_id:task,openingHandle:opening.opening!.handle,openingChoice:choice.id});
 assert.deepEqual(view.files.map(f=>f.path).sort(),['a.ts','b.ts']);
}));
test('commit received after worktree cleanup remains readable',()=>fixture(async({root,hub,task,git,accept})=>{
 const other=join(root,'tmp','checkout');git('worktree','add','-b','checkout',other);
 writeFileSync(join(other,'a.ts'),'checkout commit\n');execFileSync('git',['-C',other,'commit','-am','checkout edit'],{stdio:'pipe'});
 const sha=execFileSync('git',['-C',other,'rev-parse','HEAD']).toString().trim();
 const fact=observedCodeFact({kind:'commit',cwd:other,commit:sha});
 git('worktree','remove',other);
 accept(fact);
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});
 assert.equal(view.opening?.mode,'commit');assert.equal(view.commit,sha);
}));

test('collector restart closes interrupted work before a later confirmed edit',()=>fixture(async({root,hub,task,session})=>{
 const path=join(root,'collector.db');let collector=new CodeCollector(path);
 const accept=(receipt:import('../../shared/code-activity.ts').CodeReceipt|undefined)=>receipt&&codeActivities(hub).accept(session,receipt);
 try{
  accept(collector.observe(session,{kind:'tool',toolUseId:'interrupted',name:'Edit',input:{file_path:join(root,'a.ts')}},root));
  collector.close();collector=new CodeCollector(path);
  collector.replay(message=>{if(message.type==='code_activity')accept(message.receipt);});
  accept(collector.observe(session,{kind:'tool',toolUseId:'new',name:'Edit',input:{file_path:join(root,'b.ts')}},root));
  writeFileSync(join(root,'b.ts'),'new confirmed edit\n');
  accept(collector.observe(session,{kind:'tool_result',toolUseId:'new',isError:false,text:''},root));
  const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.path,'b.ts');assert.equal(view.opening?.notice,undefined);
 }finally{collector.close();}
}));
test('PR received after checkout removal keeps its verified repository scope',()=>fixture(async({root,hub,task,git,accept})=>{
 const other=join(root,'tmp','checkout');git('worktree','add','-b','checkout',other);
 const fact=observedCodeFact({kind:'pr',cwd:other,pr:'https://github.com/me/repo/pull/12'});
 git('worktree','remove',other);accept(fact);
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.opening?.mode,'pr');assert.deepEqual(view.opening?.prRepositories,['me/repo']);
}));

test('workspace aliases preserve edited and deleted paths without following internal symlinks',()=>fixture(async({root,hub,accept,task})=>{
 const alias=join(root,'workspace-alias');symlinkSync(root,alias,'dir');
 const project=hub.createProject('alias',alias),aliasTask=hub.createTask(project.id,'alias','start','default','claude').id;
 const session=hub.store.latestSession(aliasTask)!.id;
 const send=(seq:number,path:string)=>codeActivities(hub).accept(session,{version:1,epoch:'alias',seq,operation:'done:'+seq,fact:observedCodeFact({kind:'edit',cwd:alias,paths:[path]})});
 writeFileSync(join(alias,'a.ts'),'alias edit\n');send(1,join(alias,'a.ts'));
 let view=await taskCodeView(hub,{task_id:aliasTask,openingContext:true});assert.equal(view.opening?.mode,'working');assert.equal(view.path,'a.ts');assert.match(view.diff!,/alias edit/);
 rmSync(join(alias,'b.ts'));send(2,join(alias,'b.ts'));
 view=await taskCodeView(hub,{task_id:aliasTask,openingContext:true});assert.equal(view.opening?.mode,'working');assert.equal(view.path,'b.ts');assert.equal(view.files.find(file=>file.path==='b.ts')?.status,'deleted');
 accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(alias,'a.ts')]}));
 const internal=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(internal.opening?.mode,'unavailable');assert.match(internal.opening!.reason!,/심볼릭 링크/);
}));
test('subdirectory workspace accumulates only actual thread paths, including retained legacy evidence',()=>fixture(async({root,hub,git})=>{
 const cwd=join(root,'src');mkdirSync(join(cwd,'src'),{recursive:true});
 for(const path of ['a.ts','b.ts','src/a.ts'])writeFileSync(join(cwd,path),'base\n');
 git('add','.');git('commit','-m','nested workspace');
 const project=hub.createProject('nested',cwd),task=hub.createTask(project.id,'nested','start','default','claude').id,session=hub.store.latestSession(task)!.id;
 const activities=codeActivities(hub);
 const send=(seq:number,path:string)=>activities.accept(session,{version:1,epoch:'nested',seq,operation:'done:'+seq,fact:observedCodeFact({kind:'edit',cwd,paths:[join(cwd,path)]})});
 writeFileSync(join(cwd,'a.ts'),'thread first\n');send(1,'a.ts');
 await taskCodeView(hub,{task_id:task,openingContext:true});
 writeFileSync(join(cwd,'src/a.ts'),'unrelated edit\n');writeFileSync(join(cwd,'b.ts'),'thread second\n');send(2,'b.ts');
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.deepEqual(view.files.map(file=>file.path).sort(),['a.ts','b.ts']);
 const db=hub.store.database,checkout=String(db.prepare('SELECT checkout FROM code_activity_paths WHERE task=? LIMIT 1').get(task)!.checkout);
 db.prepare('DELETE FROM code_activity_paths WHERE task=?').run(task);
 for(const path of ['a.ts','src/a.ts','b.ts','src/b.ts'])db.prepare('INSERT INTO code_activity_paths VALUES(?,?,?,?)').run(task,checkout,path,1);
 const restarted=new CodeActivities(hub);
 try{const plan=await restarted.opening(task,'migration');assert.deepEqual(plan.paths?.slice().sort(),['a.ts','b.ts']);assert.equal(db.prepare('SELECT count(*) n FROM code_activity WHERE task=?').get(task)!.n,2);}finally{restarted.dispose();}
}));
test('verified PR survives checkout deletion and keeps local selectors usable',()=>fixture(async({root,hub,task,git,accept})=>{
 const other=join(root,'tmp','pr-checkout');git('worktree','add','-b','pr-checkout',other);
 accept(observedCodeFact({kind:'pr',cwd:other,pr:'https://github.com/me/repo/pull/7'}));
 const first=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(first.opening?.worktree,other);
 git('worktree','remove',other);
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.opening?.mode,'pr');assert.equal(view.opening?.worktree,root);
 const metadata=await taskCodeView(hub,{task_id:task,worktree:view.opening?.worktree,metadataOnly:true});assert.ok(metadata.branches?.length);
}));
test('earlier unknown work keeps cumulative files partial through retention, restart and worktree choice',()=>fixture(async({root,hub,task,session,git,accept})=>{
 const other=join(root,'tmp','partial');git('worktree','add','-b','partial',other);
 writeFileSync(join(root,'a.ts'),'opaque first edit\n');accept({kind:'unknown',cwd:root});
 writeFileSync(join(root,'b.ts'),'known edit\n');accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'b.ts')]}));
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.path,'b.ts');assert.deepEqual(view.files.map(file=>file.path),['b.ts']);assert.equal(view.opening?.partial,true);assert.equal(view.opening?.notice,undefined);
 for(let i=0;i<110;i++)accept({kind:'read',cwd:root});
 writeFileSync(join(other,'b.ts'),'other known edit\n');accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'b.ts'),join(other,'b.ts')]}));
 const restarted=new CodeActivities(hub);
 try{
  const plan=await restarted.opening(task,'partial');assert.equal(plan.mode,'ambiguous');assert.equal(plan.partial,true);
  const chosen=await restarted.choose(task,'partial',plan.handle!,plan.choices![0].id);assert.equal(chosen.partial,true);
 }finally{restarted.dispose();}
}));
test('cumulative path truncation remains partial after a later smaller edit',()=>fixture(async({root,hub,task,accept})=>{
 const paths=Array.from({length:1000},(_,i)=>join(root,'file-'+i+'.ts'));
 accept(observedCodeFact({kind:'edit',cwd:root,paths}));
 await codeActivities(hub).opening(task,'limit');
 writeFileSync(join(root,'b.ts'),'after limit\n');accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'b.ts')]}));
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.path,'b.ts');assert.equal(view.opening?.partial,true);
}));
test('a deleted file reached through an external workspace alias keeps its diff',()=>fixture(async({root,hub,task,accept})=>{
 const alias=root+'-alias';symlinkSync(root,alias,'dir');
 try{
  rmSync(join(root,'a.ts'));
  accept(observedCodeFact({kind:'edit',cwd:alias,paths:[join(alias,'a.ts')]}));
  const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.opening?.mode,'working');assert.equal(view.path,'a.ts');assert.equal(view.files[0].status,'deleted');assert.match(view.diff!,/-before/);
 }finally{rmSync(alias);}
}));
test('external workspace aliases do not bypass internal symlink preview restrictions',()=>fixture(async({root,hub,task,accept})=>{
 const alias=root+'-alias';symlinkSync(root,alias,'dir');symlinkSync(root,join(root,'internal-link'),'dir');
 try{
  writeFileSync(join(root,'a.ts'),'edited through internal link\n');
  accept(observedCodeFact({kind:'edit',cwd:alias,paths:[join(alias,'internal-link','a.ts')]}));
  const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.opening?.mode,'unavailable');assert.match(view.opening!.reason!,/심볼릭 링크/);
 }finally{rmSync(alias);}
}));

test('choosing a worktree preserves opening uncertainty and evidence',()=>fixture(async({root,hub,task,git,accept})=>{
 const other=join(root,'tmp','choice-notice');git('worktree','add','-b','choice-notice',other);
 writeFileSync(join(root,'a.ts'),'main edit\n');writeFileSync(join(other,'b.ts'),'other edit\n');
 accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'a.ts'),join(other,'b.ts')]}));
 accept({kind:'unknown',cwd:root});
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.opening?.mode,'ambiguous');assert.match(view.opening!.notice!,/이후 작업/);
 const chosen=await taskCodeView(hub,{task_id:task,openingHandle:view.opening!.handle,openingChoice:view.opening!.choices![0].id});
 assert.equal(chosen.opening?.notice,view.opening!.notice);assert.equal(chosen.opening?.evidence,'native');assert.equal(chosen.opening?.partial,true);
}));
for(const scope of ['direct','external-alias','workspace-alias'] as const)test(`collector burst retains all 105 confirmed files before retention: ${scope}`,()=>fixture(async({root,hub,task,session})=>{
 const alias=scope==='workspace-alias'?join(root,'workspace-alias'):root+'-alias';
 if(scope!=='direct')symlinkSync(root,alias,'dir');
 const cwd=scope==='direct'?root:alias;
 if(scope==='workspace-alias'){
  const project=hub.createProject('alias burst',alias);task=hub.createTask(project.id,'alias burst','start','default','claude').id;session=hub.store.latestSession(task)!.id;
 }
 const collector=new CodeCollector(':memory:');
 try{
  for(let i=0;i<105;i++){
   const path=join(cwd,`burst-${i}.ts`);writeFileSync(path,'confirmed edit\n');
   for(const event of [{kind:'tool' as const,toolUseId:String(i),name:'Edit',input:{file_path:path}},{kind:'tool_result' as const,toolUseId:String(i),isError:false,text:''}]){
    const receipt=collector.observe(session,event,cwd);if(receipt)codeActivities(hub).accept(session,receipt);
   }
  }
  assert.equal(hub.store.database.prepare("SELECT count(*) n FROM code_activity_paths WHERE task=? AND path LIKE '/%'").get(task)!.n,105);
  assert.ok(Number(hub.store.database.prepare('SELECT count(*) n FROM code_activity WHERE task=?').get(task)!.n)<=100);
  const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.files.length,105);assert.equal(view.opening?.partial,undefined);
 }finally{collector.close();if(scope!=='direct')rmSync(alias);}
}));

test('pruning an edit without durable location evidence marks later files partial',()=>fixture(async({root,hub,task,accept})=>{
 accept({kind:'edit',cwd:root,paths:[join(root,'a.ts')]});
 for(let i=0;i<105;i++)accept({kind:'edit',cwd:root,paths:[join(root,'b.ts')]});
 writeFileSync(join(root,'b.ts'),'confirmed later edit\n');accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'b.ts')]}));
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.path,'b.ts');assert.equal(view.opening?.partial,true);
}));
for(const ending of ['close','closed','replace'] as const)test(`runner ends interrupted code work before adapter ${ending}`,()=>fixture(async({root,hub,task,session})=>{
 let emit!:Parameters<NonNullable<NonNullable<ConstructorParameters<typeof Runner>[2]>['start']>>[0]['emit'];
 const activities=codeActivities(hub),messages:import('../../shared/protocol.ts').RunnerToHub[]=[];
 const runner=new Runner('test',m=>{messages.push(m);if(m.type==='code_activity')activities.accept(session,m.receipt);},{start:options=>{emit=options.emit;return {send(){},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval(){},close(){}};}});
 try{
  const start={type:'start' as const,sessionId:session,engine:'claude' as const,cwd:root,prompt:'fixture',permissionMode:'default' as const};runner.handle(start);
  const stale=emit;
  emit({type:'event',sessionId:session,event:{kind:'tool',toolUseId:'interrupted',name:'Edit',input:{file_path:join(root,'a.ts')}}});
  if(ending==='close')runner.handle({type:'close',sessionId:session});
  if(ending==='closed')emit({type:'closed',sessionId:session,busy:true});
  runner.handle(start);
  emit({type:'event',sessionId:session,event:{kind:'tool',toolUseId:'later',name:'Edit',input:{file_path:join(root,'b.ts')}}});
  const before=messages.length;
  stale({type:'closed',sessionId:session,busy:true});stale({type:'event',sessionId:session,event:{kind:'tool_result',toolUseId:'interrupted',isError:false,text:''}});
  assert.equal(messages.length,before,'stale adapter callbacks must not close current work');
  writeFileSync(join(root,'b.ts'),'later confirmed edit\n');emit({type:'event',sessionId:session,event:{kind:'tool_result',toolUseId:'later',isError:false,text:''}});
  const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.path,'b.ts');assert.equal(view.opening?.notice,undefined);assert.equal(view.opening?.partial,true);
  assert.ok(messages.some(m=>m.type==='code_activity'&&m.receipt.operation==='done:interrupted'&&m.receipt.fact.kind==='unknown'));
 }finally{runner.shutdown();}
}));
test('collector closes only bounded pending starts and overflow cannot leave running work',()=>fixture(async({root,hub,task,session})=>{
 const collector=new CodeCollector(':memory:'),activities=codeActivities(hub);
 const accept=(receipt:import('../../shared/code-activity.ts').CodeReceipt|undefined)=>receipt&&activities.accept(session,receipt);
 try{
  for(let i=0;i<40;i++)accept(collector.observe(session,{kind:'tool',toolUseId:'pending-'+i,name:'Edit',input:{file_path:join(root,'a.ts')}},root));
  const before:import('../../shared/protocol.ts').RunnerToHub[]=[];collector.replay(message=>before.push(message));
  assert.equal(before.filter(message=>message.type==='code_activity'&&message.receipt.fact.kind==='running').length,32);
  const ended=collector.finishSession(session);assert.equal(ended.length,32);ended.forEach(accept);
  accept(collector.observe(session,{kind:'tool',toolUseId:'later',name:'Edit',input:{file_path:join(root,'b.ts')}},root));
  writeFileSync(join(root,'b.ts'),'later completion\n');accept(collector.observe(session,{kind:'tool_result',toolUseId:'later',isError:false,text:''},root));
  const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.path,'b.ts');assert.equal(view.opening?.notice,undefined);
 }finally{collector.close();}
}));
test('blocked collector persists bounded close receipts across restart and emits them after ACK',()=>fixture(async({root,hub,task,session})=>{
 const path=join(root,'bounded-code.db'),activities=codeActivities(hub);let collector=new CodeCollector(path,4);
 const accept=(receipt:import('../../shared/code-activity.ts').CodeReceipt|undefined)=>receipt&&activities.accept(session,receipt);
 try{
  for(let i=0;i<40;i++)accept(collector.observe(session,{kind:'tool',toolUseId:'blocked-'+i,name:'Edit',input:{file_path:join(root,'a.ts')}},root));
  assert.deepEqual(collector.finishSession(session),[]);collector.close();collector=new CodeCollector(path,4);
  for(let round=0;round<10;round++){
   const messages:Extract<import('../../shared/protocol.ts').RunnerToHub,{type:'code_activity'}>[]=[];
   collector.replay(message=>{if(message.type==='code_activity')messages.push(message);});assert.ok(messages.length<=4);
   if(!messages.length)break;
   messages.forEach(message=>accept(message.receipt));
   const receipts=collector.acknowledge(session,collector.epoch,messages.at(-1)!.receipt.seq);receipts.forEach(accept);
   assert.ok(round<9,'closure receipts must drain');
  }
  const db=new DatabaseSync(path);
  try{assert.equal(db.prepare('SELECT count(*) n FROM pending').get()!.n,0);assert.equal(db.prepare('SELECT count(*) n FROM output').get()!.n,0);}finally{db.close();}
  accept(collector.observe(session,{kind:'tool',toolUseId:'later',name:'Edit',input:{file_path:join(root,'b.ts')}},root));
  writeFileSync(join(root,'b.ts'),'after unblock\n');accept(collector.observe(session,{kind:'tool_result',toolUseId:'later',isError:false,text:''},root));
  const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(view.path,'b.ts');assert.equal(view.opening?.notice,undefined);assert.equal(view.opening?.partial,true);
 }finally{collector.close();}
}));

test('render resources survive closing the code opening and retain task and owner scope',()=>fixture(async({root,hub,task,git,accept})=>{
 writeFileSync(join(root,'page.html'),'<link href="style.css" rel="stylesheet"><h1>selected</h1>');
 writeFileSync(join(root,'style.css'),'h1{color:blue}');git('add','.');git('commit','-m','document');
 const commit=git('rev-parse','HEAD');accept({kind:'commit',cwd:root,commit});
 const opening=await taskCodeView(hub,{task_id:task,openingContext:true},false,'owner');
 const rendered=await taskCodeView(hub,{task_id:task,openingHandle:opening.opening!.handle,path:'page.html',renderFile:true},false,'owner');
 await taskCodeView(hub,{task_id:task,openingHandle:opening.opening!.handle,releaseOpening:true},false,'owner');
 writeFileSync(join(root,'style.css'),'h1{color:red}');
 const input={task_id:task,renderResource:rendered.rendered!.resource,renderAsset:'style.css'};
 const resource=await taskCodeView(hub,input,false,'owner');
 assert.equal(Buffer.from(resource.rendered!.base64,'base64').toString(),'h1{color:blue}');
 await assert.rejects(taskCodeView(hub,input,false,'other'),{status:410});
 await assert.rejects(taskCodeView(hub,{...input,task_id:'other'},false,'owner'),{status:410});
}));

test('Codex staging and committing in a linked worktree opens its confirmed commit',()=>fixture(async({root,git,hub,task,accept})=>{
 const tree=join(root,'feature');
 git('worktree','add','-b','feature',tree);
 accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'a.ts')]}));
 for(const prefix of ['', 'git diff --check; tail -n 1 log; ', 'git diff --check && ']){
  writeFileSync(join(tree,'b.ts'),prefix+'changed\n');
  writeFileSync(join(tree,'log'),'test summary\n');
  const command=prefix+'git add b.ts && git commit -m "fix: update b"';
  const output=execFileSync('sh',['-c',command],{cwd:tree,encoding:'utf8'});
  const collector=new CodeCollector(':memory:');
  try{
   const input={command:"/bin/zsh -lc '"+command+"'",cwd:tree};
   collector.observe('s',{kind:'tool',name:'Bash',toolUseId:'commit',input},root);
   const result=collector.observe('s',{kind:'tool_result',toolUseId:'commit',isError:false,text:output,codeEvidence:resultEvidence(output)},root)!;
   accept(result.fact);
   collector.observe('s',{kind:'tool',name:'Bash',toolUseId:'stale',input},root);
   const stale=collector.observe('s',{kind:'tool_result',toolUseId:'stale',isError:false,text:'',codeEvidence:{commits:[git('commit-tree','-m','old','HEAD^{tree}')]}},root)!;
   assert.equal(stale.fact.kind,'unknown');
  }finally{collector.close();}
  const view=await taskCodeView(hub,{task_id:task,openingContext:true});
  assert.equal(view.opening?.mode,'commit');
  assert.equal(view.root,tree);
  assert.equal(view.commit,git('-C',tree,'rev-parse','HEAD'));
 }
}));
test('ambiguous staging commands cannot select a different checkout',()=>{
 for(const command of ['git add a && cd /else && git commit -m x','git add a && git -C /else commit -m x','git add a && git commit -m x && git status','git add a; git commit -m x','cd /a && cd /b; git add a && git commit -m x','git add a "&&" git commit -m x','git add a # && git commit -m x']){
  assert.equal(codeIntent('Bash',{command},'/repo').kind,'unknown',command);
 }
});

test('compound commits ignore preview modes and distinguish shell syntax from quoted tokens',()=>{
 for(const preview of ['--dry-run','--short','--porcelain','--long','--dry']){
  assert.equal(codeIntent('Bash',{command:'tail log; git add a && git commit '+preview+' -m fix'},'/repo').kind,'unknown');
 }
 for(const before of ['git status','npm test','tail log','git diff --check'])
  assert.equal(codeIntent('Bash',{command:before+' && git add a && git commit -m fix'},'/repo').kind,'commit');
 assert.equal(codeIntent('Bash',{command:'git commit -am fix # b.ts'},'/repo').kind,'commit');
 for(const option of ['-am fix','--message=fix','-m fix -m body'])
  assert.equal(codeIntent('Bash',{command:'git add a && git commit '+option},'/repo').kind,'commit');
 assert.equal(codeIntent('Bash',{command:'git add b && git commit -m "fix; && work";'},'/repo').kind,'commit');
 assert.equal(codeIntent('Bash',{command:'git -C feature add b && git -C feature commit -m fix'},'/repo').cwd,'/repo/feature');
 assert.equal(codeIntent('Bash',{command:'git -C foo add b && git -C bar commit -m fix'},'/repo').kind,'unknown');
});

test('a branch named after an older short SHA cannot confirm a staged commit',()=>fixture(async({root,git})=>{
 const old=git('rev-parse','--short','HEAD');
 writeFileSync(join(root,'a.ts'),'new\n');
 git('commit','-am','new');
 git('branch',old,'HEAD');
 assert.equal(observedCodeFact({kind:'commit',cwd:root,commit:old}).kind,'unknown');
}));

test('subagent scratch edits outside Git do not mask the thread worktree',()=>fixture(async({root,git,hub,task,accept})=>{
 const tree=join(root,'feature');
 git('worktree','add','-b','feature',tree);
 writeFileSync(join(tree,'a.ts'),'worktree change\n');
 const scratch=realpathSync(mkdtempSync(join(tmpdir(),'desk-review-')));
 const collector=new CodeCollector(':memory:');
 try{
  for(const [id,path] of [['edit',join(tree,'a.ts')],['probe',join(scratch,'probe.ts')]] as const){
   collector.observe('s',{kind:'tool',name:'Edit',toolUseId:id,input:{file_path:path}},root,'agent:review:');
   accept(collector.observe('s',{kind:'tool_result',toolUseId:id,text:'',isError:false},root,'agent:review:')!.fact);
  }
  const view=await taskCodeView(hub,{task_id:task,openingContext:true});
  assert.equal(view.opening?.mode,'working');
  assert.equal(view.root,tree);
  assert.equal(view.path,'a.ts');
  writeFileSync(join(tree,'b.ts'),'second change\n');
  for(const reverse of [false,true]){
   const changes=[{path:join(tree,'b.ts')},{path:join(scratch,'probe.ts')}];
   if(reverse)changes.reverse();
   const toolUseId='mixed-'+reverse;
   collector.observe('s',{kind:'tool',name:'Edit',toolUseId,input:{changes}},root,'agent:review:');
   const {fact}=collector.observe('s',{kind:'tool_result',toolUseId,text:'',isError:false},root,'agent:review:')!;
   assert.deepEqual(fact.paths,[join(tree,'b.ts')]);
   accept(fact);
   const mixed=await taskCodeView(hub,{task_id:task,openingContext:true});
   assert.equal(mixed.root,tree);
   assert.equal(mixed.path,'b.ts');
  }
 }finally{collector.close();rmSync(scratch,{recursive:true,force:true});}
}));

test('existing thread uses verified command worktree despite a stale subagent scratch record',()=>fixture(async({root,git,hub,task,session,accept})=>{
 const feature=join(root,'feature'),review=join(root,'review');
 git('worktree','add','-b','feature',feature);
 git('worktree','add','--detach',review);
 const activities=codeActivities(hub);
 activities.accept(session,{version:1,epoch:'test',seq:1,operation:'done:agent:review:probe',fact:{kind:'edit',cwd:root,paths:[join(root,'..','scratch','probe.ts')],observed:{root,checkout:'old'}}});
 const record=(toolUseId:string,cwd:string,command:string,make?:()=>string[],isError=false)=>{
  hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId,name:'Bash',input:{cwd,command}});
  const commits=make?.();
  hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId,isError,text:'',codeEvidence:{commits}});
 };
 record('bad',review,'python3 fix.py',undefined,true);
 record('script',feature,'python3 fix.py');
 const before=await taskCodeView(hub,{task_id:task,openingContext:true});
 assert.equal(before.root,feature);
 assert.equal(before.opening?.mode,'folder');
 assert.equal(before.opening?.worktree,feature);
 hub.store.setSetting('code_context:'+task,JSON.stringify({worktree:review,revision:'explicit'}));
 assert.equal((await taskCodeView(hub,{task_id:task,openingContext:true})).root,review);
 hub.store.setSetting('code_context:'+task,JSON.stringify({worktree:null,revision:'cleared'}));
 record('review',review,'node --test');
 assert.notEqual((await activities.opening(task,'test')).worktree,review);
 writeFileSync(join(feature,'b.ts'),'commit\n');
 const sub=join(feature,'src');mkdirSync(sub);
 record('commit',sub,'git diff --check; tail log; git add b.ts && git commit -m fix',()=>{git('-C',feature,'commit','-am','fix');return [git('-C',feature,'rev-parse','--short','HEAD')];});
 record('main',root,'node --test');
 const after=await taskCodeView(hub,{task_id:task,openingContext:true});
 assert.equal(after.root,feature);
 assert.equal(after.opening?.worktree,feature);
 assert.equal(after.opening?.mode,'commit');
 assert.equal(after.commit,git('-C',feature,'rev-parse','HEAD'));
 assert.equal(hub.store.database.prepare('SELECT count(*) n FROM code_activity WHERE task=?').get(task)!.n,1);
 const mine=git('-C',feature,'rev-parse','HEAD');
 writeFileSync(join(feature,'b.ts'),'new head\n');git('-C',feature,'commit','-am','other');
 assert.equal((await activities.opening(task,'test')).commit,mine,'a later commit by someone else does not replace it');
 accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'a.ts')]}),2);
 activities.accept(session,{version:1,epoch:'test',seq:3,operation:'done:agent:review:probe2',fact:{kind:'edit',cwd:root,paths:[join(root,'..','scratch','probe.ts')],observed:{root,checkout:'old'}}});
 assert.equal((await activities.opening(task,'test')).worktree,root);
}));

test('worktree fallback respects explicit registration and excludes unregistered folders',()=>fixture(async({root,git,hub,task,session})=>{
 const feature=join(root,'feature');
 git('worktree','add','-b','feature',feature);
 for(const cwd of [join(root,'..'),feature]){
  hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId:cwd,name:'Bash',input:{cwd,command:'python3 fix.py'}});
  hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId:cwd,isError:false,text:''});
  const view=await taskCodeView(hub,{task_id:task,openingContext:true});
  assert.equal(view.root,cwd===feature?feature:root);
 }
 git('worktree','remove',feature);
 git('worktree','add','-b','other',feature);
 assert.equal((await taskCodeView(hub,{task_id:task,openingContext:true})).root,root);
 hub.store.setSetting('code_context:'+task,JSON.stringify({worktree:root,revision:'explicit'}));
 assert.equal((await taskCodeView(hub,{task_id:task,openingContext:true})).root,root);
}));

test('legacy worktree hints follow completion order across concurrent commands',()=>fixture(async({root,git,hub,task,session})=>{
 const feature=join(root,'feature'),review=join(root,'review');
 for(const cwd of [feature,review]){
  git('worktree','add','-b',cwd===feature?'feature':'review',cwd);
  writeFileSync(join(cwd,'b.ts'),cwd+'\n');
  hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId:cwd,name:'Bash',input:{cwd,command:'git add b.ts && git commit -m fix'}});
  git('-C',cwd,'commit','-am','fix');
 }
 for(const cwd of [review,feature]){
  const commits=[git('-C',cwd,'rev-parse','--short','HEAD')];
  hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId:cwd,isError:false,text:'',codeEvidence:{commits}});
 }
 const activity=codeActivities(hub);
 activity.accept(session,{version:1,epoch:'test',seq:1,operation:'start:busy',fact:{kind:'running',cwd:root}});
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});
 assert.equal(view.root,feature);
 assert.match(view.opening!.notice!,/진행 중/);
}));

test('folder hints exclude symlinks and nested repositories inside a registered tree',()=>fixture(async({root,git,hub,task,session})=>{
 const feature=join(root,'feature'),review=join(root,'review'),sub=join(feature,'sub');
 git('worktree','add','-b','feature',feature);git('worktree','add','-b','review',review);
 symlinkSync(review,sub,'dir');
 hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId:'cmd',name:'Bash',input:{cwd:sub,command:'node --test'}});
 hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId:'cmd',isError:false,text:''});
 const open=()=>taskCodeView(hub,{task_id:task,openingContext:true});
 assert.equal((await open()).root,root);
 rmSync(sub);mkdirSync(sub);
 assert.equal((await open()).root,feature);
 git('-C',sub,'init');
 assert.equal((await open()).root,root);
 const other=join(review,'nested');mkdirSync(other);git('-C',other,'init');
 for(const cwd of [feature,sub,other]){
  hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId:cwd,name:'Bash',input:{cwd,command:'node --test'}});
  hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId:cwd,isError:false,text:''});
  assert.equal((await open()).root,feature);
 }
 hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId:'old',name:'Bash',input:{cwd:review,command:'node --test'}});
 hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId:'old',isError:false,text:''});
 git('worktree','remove','--force',review);git('worktree','add','-b','different',review);
 assert.equal((await open()).root,feature);
 mkdirSync(other);
 hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId:'new',name:'Bash',input:{cwd:other,command:'node --test'}});
 hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId:'new',isError:false,text:''});
 assert.equal((await open()).root,root);
}));

test('a literal leading cd names the worktree when the engine records no folder',()=>fixture(async({root,git,hub,task,session})=>{
 const feature=join(root,'feature'),review=join(root,'review tree');
 git('worktree','add','-b','feature',feature);git('worktree','add','-b','review',review);
 let n=0;const record=(command:string,isError=false)=>{
  const toolUseId='claude-'+(++n);
  hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId,name:'Bash',input:{command}});
  hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId,isError,text:''});
 };
 const open=async()=>(await taskCodeView(hub,{task_id:task,openingContext:true})).root;
 for(const command of ['git status','echo x; cd '+feature,'cd feature && ls','cd "$W" && ls','cd ~/feature && ls','(cd '+feature+' && ls)','cd '+feature+' || ls','cd '+feature+'* && ls'])record(command);
 record('cd '+feature+' && false',true);
 assert.equal(await open(),root,'unproven folders are ignored');
 record('cd '+feature+' && python3 fix.py | tail -3');
 record('cd '+root+'; git log');
 assert.equal(await open(),feature);
 record("cd '"+review+"'\nnode --test");
 assert.equal(await open(),root,'two worktrees stay unconfirmed');
}));

test('a commit made after the shell moved is attributed to the worktree at that commit',()=>fixture(async({root,git})=>{
 const feature=join(root,'feature');git('worktree','add','-b','feature',feature);
 writeFileSync(join(feature,'b.ts'),'moved\n');
 const output=git('-C',feature,'commit','-am','moved');
 const collector=new CodeCollector(':memory:');
 try{
  for(const [id,command,kind] of [['plain','git commit -am moved','commit'],['alias','cd ~/feature && git commit -am moved','commit'],['cd','cd '+feature+' && git commit -am moved','commit']] as const){
   collector.observe('s',{kind:'tool',name:'Bash',toolUseId:id,input:{command}},root);
   const {fact}=collector.observe('s',{kind:'tool_result',toolUseId:id,isError:false,text:output,codeEvidence:resultEvidence(output)},root)!;
   assert.equal(fact.kind,kind,id);
   if(kind==='commit')assert.equal(fact.observed?.root,feature);
  }
  git('worktree','add','--detach',join(root,'review'),'feature');
  collector.observe('s',{kind:'tool',name:'Bash',toolUseId:'two',input:{command:'git commit -am moved'}},root);
  assert.equal(collector.observe('s',{kind:'tool_result',toolUseId:'two',isError:false,text:output,codeEvidence:resultEvidence(output)},root)!.fact.kind,'unknown','two worktrees at the commit');
 }finally{collector.close();}
}));

test('scratch files written by the main agent keep the last confirmed worktree, including old records',()=>fixture(async({root,git,hub,task,accept})=>{
 const feature=join(root,'feature');git('worktree','add','-b','feature',feature);
 writeFileSync(join(feature,'a.ts'),'worktree change\n');
 accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(feature,'a.ts')]}));
 const scratch=realpathSync(mkdtempSync(join(tmpdir(),'desk-scratch-'))),path=join(scratch,'note.py');
 const collector=new CodeCollector(':memory:');
 try{
  collector.observe('s',{kind:'tool',name:'Write',toolUseId:'note',input:{file_path:path}},root);
  const {fact}=collector.observe('s',{kind:'tool_result',toolUseId:'note',text:'',isError:false},root)!;
  assert.equal(fact.kind,'unknown');
  for(const next of [fact,observedCodeFact({kind:'edit',cwd:root,paths:[path]})]){
   accept(next);
   const view=await taskCodeView(hub,{task_id:task,openingContext:true});
   assert.equal(view.opening?.mode,'working');assert.equal(view.root,feature);
  }
 }finally{collector.close();rmSync(scratch,{recursive:true,force:true});}
}));

test('folder hints need work in the worktree, not a look at it',()=>fixture(async({root,git,hub,task,session})=>{
 const feature=join(root,'feature'),next=join(root,'next');
 git('worktree','add','-b','feature',feature);git('worktree','add','-b','next',next);
 let n=0;const record=(cwd:string,command:string,make?:()=>string[])=>{
  const toolUseId='look-'+(++n);
  hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId,name:'Bash',input:{cwd,command}});
  const commits=make?.();
  hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId,isError:false,text:'',codeEvidence:{commits}});
 };
 const open=async()=>(await taskCodeView(hub,{task_id:task,openingContext:true})).root;
 record(feature,'git log -3');
 assert.equal(await open(),root,'reading is not work');
 record(feature,'python3 fix.py');
 assert.equal(await open(),feature);
 record(root,'git status');
 assert.equal(await open(),feature,'reading the main folder keeps the worktree');
 record(root,'python3 fix.py');
 assert.equal(await open(),root,'newer work in the main folder wins');
 writeFileSync(join(feature,'b.ts'),'x\n');
 record(feature,'git add b.ts && git commit -m x',()=>{git('-C',feature,'commit','-am','x');return [git('-C',feature,'rev-parse','--short','HEAD')];});
 record(root,'python3 deploy.py');record(root,'cd "$X" && python3 deploy.py');
 assert.equal(await open(),feature,'a verified commit outweighs main folder commands');
 record(next,'python3 fix.py');
 assert.equal(await open(),feature,'the confirmed commit outweighs a command elsewhere');
 later(join(next,'c.ts'),'new\n');
 assert.equal(await open(),next,'changes in the newer worktree come first');
}));

test('folder hints treat a subfolder workspace as its own checkout and resolve aliases',()=>fixture(async({root,git,hub,session,task})=>{
 const sub=join(root,'sub'),feature=join(root,'feature'),alias=root+'-alias';mkdirSync(join(sub,'x'),{recursive:true});
 git('worktree','add','-b','feature',feature);
 const project=hub.createProject('sub',sub),child=hub.createTask(project.id,'context','start','default','claude').id,childSession=hub.store.latestSession(child)!.id;
 let n=0;const record=(s:string,t:string,cwd:string,command:string,make?:()=>string[])=>{
  const toolUseId='sub-'+(++n);
  hub.store.addEvent(s,t,'tool',{kind:'tool',toolUseId,name:'Bash',input:{cwd,command}});
  const commits=make?.();
  hub.store.addEvent(s,t,'tool_result',{kind:'tool_result',toolUseId,isError:false,text:'',codeEvidence:{commits}});
 };
 record(childSession,child,join(sub,'x'),'node --test');
 assert.equal((await codeActivities(hub).opening(child,'o')).worktree,undefined);
 record(childSession,child,sub,'git commit --allow-empty -m next',()=>{git('commit','--allow-empty','-m','next');return [git('rev-parse','--short','HEAD')];});
 const own=await codeActivities(hub).opening(child,'o');
 assert.deepEqual([own.mode,own.worktree,own.commit],['commit',root,git('rev-parse','HEAD')]);
 symlinkSync(root,alias,'dir');
 try{
  record(session,task,join(alias,'feature'),'node --test');
  assert.equal((await codeActivities(hub).opening(task,'o')).worktree,feature);
 }finally{rmSync(alias);}
}));

test('an edit in a linked non-Git workspace is not mistaken for scratch',()=>fixture(async({root,hub})=>{
 const real=realpathSync(mkdtempSync(join(tmpdir(),'desk-plain-'))),link=real+'-link';symlinkSync(real,link,'dir');
 try{
  writeFileSync(join(real,'a.ts'),'x\n');
  const project=hub.createProject('plain',link),task=hub.createTask(project.id,'context','start','default','claude').id,session=hub.store.latestSession(task)!.id;
  codeActivities(hub).accept(session,{version:1,epoch:'test',seq:1,operation:'done:a',fact:observedCodeFact({kind:'edit',cwd:link,paths:[join(real,'a.ts')]},link)});
  const opening=await codeActivities(hub).opening(task,'o');
  assert.equal(opening.mode,'working');assert.deepEqual(opening.paths,['a.ts']);
 }finally{rmSync(link);rmSync(real,{recursive:true,force:true});}
}));

test('folder evidence separates looking around from work and follows a leading cd',()=>{
 for(const command of ['ls','cat a.ts','rg "a; b" src','sed -n 1,5p a.ts','git status && git log -3','git log; git status','cd /a && git log --oneline | head -3','ls x 2>/dev/null || true',
  `/bin/zsh -lc "rg -n 'a|b' web/src 2>/dev/null | head -n 25"`,"/bin/zsh -lc 'git diff | head'"])assert.equal(onlyLooks(command),true,command);
 for(const command of ['python3 fix.py','node --test','sed -i s/a/b/ a.ts','sed -n --in-place p a','sort a -o b','git diff --output=x','sed -n p a > b','find . -name x -delete','cat <<E > a\nx\nE','echo $(rm x)','git worktree add ../x','git log && npm test',"/bin/zsh -lc 'npm test | tail'"])assert.equal(onlyLooks(command),false,command);
 assert.equal(workFolder("/bin/zsh -lc 'cd /a && npm test ci-cd.yml'",'/r',resolve),'/a');
 assert.equal(workFolder("/bin/zsh -lc 'cd ../b && npm test'",'/r/a',resolve),'/r/b');
 assert.equal(workFolder('npm test',undefined,resolve),undefined);
 assert.equal(workFolder("/bin/zsh -lc 'npm test'",'/r',resolve),'/r');
 for(const command of ['cd /a && cd /b && ls','cd /a && if true; then cd /b; fi','cd "$X" && ls','cd ~/a && ls','cd - && ls','timeout 60 bash -c "cd /b && x"','git --no-pager -C /b apply x'])assert.equal(workFolder(command,'/r',resolve),null,command);
 assert.equal(workFolder('cd a && ls',undefined,resolve),null);
 const started=performance.now();workFolder('cd /a\n'+'\n'.repeat(60_000)+'x',undefined,resolve);onlyLooks('\n'.repeat(60_000)+'x');
 assert.ok(performance.now()-started<1000);
});

test('worktree sessions ignore the main checkout and a leading cd beats the recorded folder',()=>fixture(async({root,git,hub})=>{
 const feature=join(root,'feature'),next=join(root,'next');
 git('worktree','add','-b','feature',feature);git('worktree','add','-b','next',next);
 const project=hub.createProject('feature',feature);let n=0;
 const thread=()=>{
  const task=hub.createTask(project.id,'context','start','default','claude').id,session=hub.store.latestSession(task)!.id;
  return {open:async()=>(await taskCodeView(hub,{task_id:task,openingContext:true})).root,
   record:(command:string,cwd?:string,make?:()=>string[])=>{
    const toolUseId='wt-'+(++n);
    hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId,name:'Bash',input:{command,...(cwd&&{cwd})}});
    const commits=make?.();
    hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId,isError:false,text:'',codeEvidence:{commits}});
   }};
 };
 const claude=thread();claude.record('python3 fix.py');claude.record('cd '+root+' && git pull');
 assert.equal(await claude.open(),feature,'the main checkout is never a candidate');
 const codex=thread();codex.record("/bin/zsh -lc 'cd "+next+" && python3 fix.py'",feature);
 assert.equal(await codex.open(),next);
 // A piped or heredoc commit is still confirmed by the worktree now at that commit.
 writeFileSync(join(next,'b.ts'),'x\n');
 const piped=thread();piped.record("git add -A && git commit -F - <<'E' | tail -3\nx\nE",undefined,()=>{git('-C',next,'commit','-am','x');return [git('-C',next,'rev-parse','--short','HEAD')];});
 assert.equal(await piped.open(),next);
}));

test('recorded edits without collected activity count as folder evidence',()=>fixture(async({root,git,hub,task,session})=>{
 const feature=join(root,'feature'),next=join(root,'next');
 git('worktree','add','-b','feature',feature);git('worktree','add','-b','next',next);
 let n=0;const record=(name:string,input:Record<string,unknown>)=>{
  const toolUseId='old-'+(++n);
  hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId,name,input});
  hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId,isError:false,text:''});
 };
 const open=async()=>(await taskCodeView(hub,{task_id:task,openingContext:true})).root;
 record('Bash',{command:'cd '+feature+' && npm test'});
 record('Edit',{file_path:join(root,'a.ts')});
 assert.equal(await open(),root);
 record('Edit','malformed' as unknown as Record<string,unknown>);
 assert.equal(await open(),root);
 const codex=(...paths:string[])=>record('Edit',{file_path:paths.join(', '),changes:paths.map(path=>({path}))});
 codex(join(feature,'a.ts'),join(feature,'b.ts'));
 assert.equal(await open(),feature);
 record('Bash',{command:'git -C '+next+' apply x.patch'});
 assert.equal(await open(),root,'newer work somewhere unreadable');
 codex(join(feature,'a.ts'));
 assert.equal(await open(),feature);
 mkdirSync(join(root,'web'));record('Bash',{command:'cd web && npm run build',cwd:root});
 assert.equal(await open(),root);
 codex(join(feature,'a.ts'),join(next,'a.ts'));
 assert.equal(await open(),root,'one edit across two worktrees');
}));

const quietThread=(hub:Hub,task:string,session:string,root:string)=>{
 let n=0;
 const record=(command:string,options:{ran?:()=>void;isError?:boolean;cwd?:string}={})=>{
  const toolUseId='quiet-'+(++n);
  hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId,name:'Bash',input:{command,...(options.cwd&&{cwd:options.cwd})}});
  options.ran?.();
  hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId,isError:!!options.isError,text:''});
  return toolUseId;
 };
 // Runs the recorded script for real, as an engine whose shell stays in `cwd` does.
 const run=(cwd:string,command:string)=>record(command,{ran:()=>{execFileSync('bash',['-c',command],{cwd,stdio:'pipe'});}});
 const open=async()=>{const view=await taskCodeView(hub,{task_id:task,openingContext:true});return {mode:view.opening?.mode,root:view.root,commit:view.commit,files:view.files.map(file=>file.path),notice:view.opening?.notice};};
 return {record,run,open,root};
};
const later=(path:string,text:string)=>{writeFileSync(path,text);const at=Date.now()/1000+5;utimesSync(path,at,at);};

test('a quiet commit opens in its worktree even when the shell was already there',()=>fixture(async({root,git,hub,task,session})=>{
 const feature=join(root,'feature');git('worktree','add','-b','feature',feature);
 const {run,open}=quietThread(hub,task,session,root);
 run(root,'cd '+root+'; git worktree list');
 writeFileSync(join(feature,'b.ts'),'one\n');
 run(feature,'git add b.ts && git commit -qm "fix: accept \\"quoted\\" approval shape\n\nbody"');
 let view=await open();
 assert.deepEqual([view.mode,view.root,view.commit,view.files],['commit',feature,git('-C',feature,'rev-parse','HEAD'),['b.ts']]);
 assert.equal(view.notice,undefined,'nothing ran after the commit');
 writeFileSync(join(feature,'a.ts'),'two\n');
 run(root,'cd '+feature+"\ngit add -u\ngit commit -qF - <<'E'\n파일을 원하는 앱으로 여는 메뉴 추가\n\n본문\nE");
 view=await open();
 assert.deepEqual([view.mode,view.root,view.commit,view.files],['commit',feature,git('-C',feature,'rev-parse','HEAD'),['a.ts']]);
 run(feature,'git commit -q --amend --no-edit --date=now');
 assert.equal((await open()).commit,git('-C',feature,'rev-parse','HEAD'),'an amended commit keeps its subject');
 git('commit','--allow-empty','-m','base moved');
 run(feature,'git rebase -q '+git('rev-parse','HEAD'));
 assert.equal((await open()).commit,git('-C',feature,'rev-parse','HEAD'),'a rebased commit keeps its subject');
}));

test('commits by others, viewed commits and undone commits are not this thread\'s work',()=>fixture(async({root,git,hub,task,session})=>{
 const feature=join(root,'feature'),other=join(root,'other');
 git('worktree','add','-b','feature',feature);git('worktree','add','-b','other',other);
 const {record,run,open}=quietThread(hub,task,session,root);
 writeFileSync(join(other,'b.ts'),'other\n');
 record('git log -1 && sleep 1; echo "git commit"',{ran:()=>git('-C',other,'commit','-am','someone else fixed this')});
 record('git show '+git('-C',other,'rev-parse','HEAD')+' # someone else fixed this commit');
 assert.deepEqual((await open()).commit,undefined);
 // A short subject is not enough to tell two concurrent commits apart.
 writeFileSync(join(other,'b.ts'),'again\n');
 record('git commit -qam "fix it"; git status',{isError:true,ran:()=>git('-C',other,'commit','-am','fix')});
 assert.equal((await open()).commit,undefined);
 writeFileSync(join(feature,'b.ts'),'mine\n');
 run(feature,'git commit -qam "my own finished change"');
 assert.equal((await open()).commit,git('-C',feature,'rev-parse','HEAD'));
 run(feature,'git reset -q --hard HEAD~1');
 assert.equal((await open()).commit,undefined,'an undone commit');
}));

test('edits after a quiet commit come first, and a later look or main folder command keeps the commit',()=>fixture(async({root,git,hub,task,session,accept})=>{
 const feature=join(root,'feature');git('worktree','add','-b','feature',feature);
 const {record,run,open}=quietThread(hub,task,session,root);
 writeFileSync(join(feature,'a.ts'),'left over\n');const old=Date.now()/1000-60;utimesSync(join(feature,'a.ts'),old,old);
 writeFileSync(join(feature,'b.ts'),'mine\n');
 run(feature,'git add b.ts && git commit -qm "my own finished change"');
 record('cd '+root+' && python3 deploy.py');
 let view=await open();
 assert.deepEqual([view.mode,view.root,view.files],['commit',feature,['b.ts']],'an older leftover change does not hide the commit');
 assert.match(view.notice!,/이후 작업/);
 later(join(feature,'c.ts'),'new\n');
 view=await open();
 assert.deepEqual([view.mode,view.root,view.files],['working',feature,['c.ts']]);
 assert.match(view.notice!,/확인하지 못했습니다/);
}));

test('a quiet commit after a confirmed edit is newer, and a confirmed edit after it wins',()=>fixture(async({root,git,hub,task,session})=>{
 const feature=join(root,'feature');git('worktree','add','-b','feature',feature);
 const {run,open}=quietThread(hub,task,session,root);let seq=0;
 const fact=(operation:string,value:CodeFact)=>codeActivities(hub).accept(session,{version:1,epoch:'test',seq:++seq,operation:'done:'+operation,fact:value});
 const edit=(toolUseId:string,path:string)=>{
  hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId,name:'Edit',input:{file_path:path}});
  hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId,isError:false,text:''});
  fact(toolUseId,observedCodeFact({kind:'edit',cwd:root,paths:[path]}));
 };
 writeFileSync(join(root,'a.ts'),'main edit\n');edit('first',join(root,'a.ts'));
 writeFileSync(join(feature,'b.ts'),'mine\n');
 fact(run(feature,'git add b.ts && git commit -qm "my own finished change"'),{kind:'unknown',cwd:root});
 assert.deepEqual([(await open()).mode,(await open()).root],['commit',feature]);
 edit('second',join(root,'a.ts'));
 assert.deepEqual([(await open()).mode,(await open()).root],['working',root]);
}));

test('work without a commit opens the uncommitted changes of its only worktree as an estimate',()=>fixture(async({root,git,hub,task,session})=>{
 const feature=join(root,'feature');git('worktree','add','-b','feature',feature);
 const {record,open}=quietThread(hub,task,session,root);
 record('cd '+feature+' && python3 fix.py');
 assert.equal((await open()).mode,'folder');
 later(join(feature,'b.ts'),'changed\n');
 const view=await open();
 assert.deepEqual([view.mode,view.root,view.files],['working',feature,['b.ts']]);
 assert.match(view.notice!,/확인하지 못했습니다/);
}));

test('a look-alike commit is not mistaken for this thread\'s, and rewrites of its own are followed',()=>fixture(async({root,git,hub,task,session})=>{
 const feature=join(root,'feature'),other=join(root,'other');
 git('worktree','add','-b','feature',feature);git('worktree','add','-b','other',other);
 const {record,run,open}=quietThread(hub,task,session,root);
 const tick=()=>new Promise(done=>setTimeout(done,1100)); // Git records whole seconds.
 const change=(file:string)=>writeFileSync(join(feature,file),String(performance.now()));
 // Its own command failed while someone else committed a subject that begins the same way.
 record('git commit -qam "fix: menu width on narrow"',{isError:true,ran:()=>git('-C',other,'commit','--allow-empty','-m','fix: menu width')});
 assert.equal((await open()).commit,undefined);
 // Reading a log that mentions a commit.
 const seen='seen';
 hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId:seen,name:'Bash',input:{command:'cat /tmp/other.log'}});
 hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId:seen,isError:false,text:'',codeEvidence:{commits:[git('-C',other,'rev-parse','--short','HEAD')]}});
 assert.equal((await open()).commit,undefined);
 change('a.ts');run(feature,'git -c user.name="A B" commit -qam "docs: update changelog"');
 const mine=git('-C',feature,'rev-parse','HEAD');
 assert.equal((await open()).commit,mine);
 hub.store.addEvent(session,task,'tool',{kind:'tool',toolUseId:'read',name:'Read',input:{file_path:join(feature,'a.ts')}});
 hub.store.addEvent(session,task,'tool_result',{kind:'tool_result',toolUseId:'read',isError:false,text:''});
 assert.equal((await open()).notice,undefined,'reading a file is not later work');
 await tick();
 change('b.ts');git('-C',feature,'add','b.ts');git('-C',feature,'commit','-m','docs: update changelog');
 assert.equal((await open()).commit,mine,'the same subject used again by someone else');
 await tick();
 git('commit','--allow-empty','-m','base moved');
 change('c.ts');git('-C',feature,'add','c.ts');run(feature,'git commit -qm "feat: work to be rebased"');
 await tick();
 git('-C',feature,'pull','-q','--rebase','.',git('branch','--show-current'));
 assert.equal((await open()).commit,git('-C',feature,'rev-parse','HEAD'),'pull --rebase makes it again');
}));

test('a commit stays found after a switch and stash, and an aborted rebase returns to it',()=>fixture(async({root,git,hub,task,session})=>{
 const feature=join(root,'feature'),other=join(root,'other');
 git('worktree','add','-b','feature',feature);git('worktree','add','-b','other',other);
 const {record,run,open}=quietThread(hub,task,session,root);
 writeFileSync(join(feature,'b.ts'),'mine\n');
 run(feature,"git add b.ts && git commit -qm 'handle \\n escapes in names'");
 const mine=git('-C',feature,'rev-parse','HEAD');
 assert.equal((await open()).commit,mine);
 git('commit','--allow-empty','-m','base moved');
 assert.throws(()=>git('-C',feature,'rebase','-x','false',git('rev-parse','HEAD')));
 git('-C',feature,'rebase','--abort');
 assert.equal((await open()).commit,mine,'not the copy the rebase left behind');
 git('-C',feature,'switch','-q','-c','elsewhere','HEAD~1');
 writeFileSync(join(feature,'a.ts'),'dirty\n');git('-C',feature,'stash','-q');
 assert.equal((await open()).commit,mine,'still on its own branch');
 // Only a part of the message, or a path, matches the commit made elsewhere meanwhile.
 for(const [command,subject] of [['git commit -qm "refactor and update docs"','update docs'],['git add x/refactor && git commit -qm "$MSG"','refactor'],['git commit -qm "refactor parser module"','refactor']]){
  record(command,{isError:true,ran:()=>git('-C',other,'commit','--allow-empty','-m',subject)});
  assert.equal((await open()).commit,mine,command);
 }
 for(const command of [
  'git commit -q --allow-empty -m "message with a trailing space "',
  'bash -lc "git commit -q --allow-empty -m \\"message inside double quotes\\""',
  'git -c user.name=X \\\n  commit -q --allow-empty -m "message after a continued line"',
  '(git commit -q --allow-empty -m parenthesized); true',
 ]){
  run(other,command);
  const view=await taskCodeView(hub,{task_id:task,openingContext:true});
  assert.deepEqual([view.commit,view.opening?.estimated],[git('-C',other,'rev-parse','HEAD'),undefined],command);
 }
 // A script edit elsewhere stays in view when a check runs after it.
 record('cd '+feature+' && python3 fix.py');later(join(feature,'a.ts'),'fixed\n');
 const edited=Date.now()/1000+.02;utimesSync(join(feature,'a.ts'),edited,edited);
 await new Promise(done=>setTimeout(done,60));
 record('cd '+feature+' && npm test');
 const view=await open();
 assert.deepEqual([view.mode,view.root,view.files],['working',feature,['a.ts']]);
 run(other,'git commit -q --allow-empty -m standalone');
 assert.equal((await open()).commit,git('-C',other,'rev-parse','HEAD'),'an unquoted one-word message');
}));

test('a commit whose message is not in the command is offered as a guess only in its own folder',()=>fixture(async({root,git,hub,task,session})=>{
 const feature=join(root,'feature');git('worktree','add','-b','feature',feature);
 const {run}=quietThread(hub,task,session,root);
 writeFileSync(join(root,'message'),'subject kept in a file\n');writeFileSync(join(feature,'b.ts'),'mine\n');
 run(root,'cd '+feature+' && git add b.ts && git commit -qF '+join(root,'message'));
 const view=await taskCodeView(hub,{task_id:task,openingContext:true});
 assert.equal(view.commit,git('-C',feature,'rev-parse','HEAD'));
 assert.equal(view.opening?.estimated,true);assert.match(view.opening!.notice!,/만든 커밋인지는 확인하지 못했습니다/);
}));

test('a script edit after a confirmed commit comes first, as after a quiet one',()=>fixture(async({root,git,hub,task,session})=>{
 const feature=join(root,'feature');git('worktree','add','-b','feature',feature);
 const {record,open}=quietThread(hub,task,session,root);
 writeFileSync(join(feature,'b.ts'),'mine\n');git('-C',feature,'add','b.ts');
 const id=record('cd '+feature+' && git commit -m "my own finished change"',{ran:()=>git('-C',feature,'commit','-m','my own finished change')});
 codeActivities(hub).accept(session,{version:1,epoch:'test',seq:1,operation:'done:'+id,fact:{kind:'commit',cwd:feature,commit:git('-C',feature,'rev-parse','HEAD')}});
 assert.deepEqual((await open()).files,['b.ts']);
 const script=record('cd '+feature+' && python3 fix.py');
 codeActivities(hub).accept(session,{version:1,epoch:'test',seq:2,operation:'done:'+script,fact:{kind:'unknown',cwd:feature}});
 later(join(feature,'a.ts'),'fixed\n');
 const view=await open();
 assert.deepEqual([view.mode,view.root,view.files],['working',feature,['a.ts']]);
}));

test('looking for commit commands stays fast on long option lists',()=>{
 const started=performance.now();
 commitCommand('rsync -a --exclude=.git '+Array.from({length:4000},(_,i)=>'--exclude=dir'+i).join(' ')+' a/ b/');
 commitCommand('git '.repeat(30_000));
 assert.ok(performance.now()-started<500);
});
/** The fixture's folder without Git of its own, and independent repositories in it. */
function plainWorkspace(root:string,...names:string[]){
 rmSync(join(root,'.git'),{recursive:true,force:true});
 return names.map(name=>nestedRepo(join(root,name)));
}
function nestedRepo(path:string){
 const git=(...args:string[])=>execFileSync('git',['-C',path,...args],{stdio:'pipe'}).toString().trim();
 mkdirSync(join(path,'rust'),{recursive:true});writeFileSync(join(path,'rust','README.md'),'before\n');writeFileSync(join(path,'rust','lib.rs'),'fn main(){}\n');
 git('init');git('config','user.name','Test');git('config','user.email','test@example.com');git('add','.');git('commit','-m','nested base');
 return {path,git,file:join(path,'rust','README.md')};
}
for(const plain of [true,false])test(`work in a repository inside a workspace ${plain?'without Git':'with its own'} opens there`,()=>fixture(async({root,hub,task,accept})=>{
 const [{path,git,file}]=plain?plainWorkspace(root,'engine'):[nestedRepo(join(root,'engine'))];
 git('remote','add','origin','https://github.com/me/nested.git');
 const open=()=>taskCodeView(hub,{task_id:task,openingContext:true});
 writeFileSync(file,'edited\n');accept(observedCodeFact({kind:'edit',cwd:root,paths:[file]},root));
 let view=await open();
 assert.deepEqual([view.opening?.mode,view.opening?.reason,view.root,view.path],['working',undefined,path,'rust/README.md']);assert.match(view.diff!,/\+edited/);
 // The panel asks for the same folder by its path once it leaves the opened activity.
 const listed=await taskCodeView(hub,{task_id:task,worktree:path});assert.equal(listed.root,path);assert.deepEqual(listed.worktrees?.map(tree=>tree.path),[path]);
 assert.equal((await taskCodeView(hub,{task_id:task,worktree:path,path:'rust/README.md',kind:'tracked'})).root,path);
 assert.equal((await taskCodeView(hub,{task_id:task,worktree:path,path:'rust/lib.rs',sourceView:true})).source,'fn main(){}\n');
 assert.equal((await taskCodeView(hub,{task_id:task,worktree:path,browseFiles:true,directory:'rust'})).root,path);
 git('commit','-am','nested change');const sha=git('rev-parse','HEAD');
 accept(observedCodeFact({kind:'commit',cwd:join(path,'rust'),commit:sha.slice(0,8)},root));
 view=await open();assert.deepEqual([view.opening?.mode,view.commit,view.root],['commit',sha,path]);
 accept(observedCodeFact({kind:'pr',cwd:path,pr:'https://github.com/me/nested/pull/3'},root));
 view=await open();assert.deepEqual([view.opening?.mode,view.opening?.prRepositories,view.root],['pr',['me/nested'],path]);
}));
test('a submodule and a repository inside a linked worktree open as themselves',()=>fixture(async({root,hub,task,git,accept})=>{
 const source=realpathSync(mkdtempSync(join(tmpdir(),'desk-submodule-')));
 try{
  nestedRepo(source);git('-c','protocol.file.allow=always','submodule','add',source,'lib');git('commit','-m','submodule');
  const tree=join(root,'tmp','feature');git('worktree','add','-b','feature',tree);const inner=nestedRepo(join(tree,'inner'));
  for(const path of [join(root,'lib'),inner.path]){
   writeFileSync(join(path,'rust','README.md'),'edited\n');accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(path,'rust','README.md')]},root));
   const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.deepEqual([view.opening?.reason,view.root],[undefined,path]);assert.match(view.diff!,/\+edited/);
  }
 }finally{rmSync(source,{recursive:true,force:true});}
}));
test('one operation across the workspace and several repositories in it offers each of them',()=>fixture(async({root,hub,task,accept})=>{
 const repos=plainWorkspace(root,'one','two'),files=[...repos.map(repo=>repo.file),join(root,'a.ts')];
 for(const file of files)writeFileSync(file,'edited '+file+'\n');
 accept(observedCodeFact({kind:'edit',cwd:root,paths:files},root));
 const {opening}=await taskCodeView(hub,{task_id:task,openingContext:true});
 assert.equal(opening?.mode,'ambiguous');assert.deepEqual(new Set(opening!.choices!.map(choice=>choice.label)),new Set([root,...repos.map(repo=>repo.path)]));
 for(const {id,label} of opening!.choices!){
  const view=await taskCodeView(hub,{task_id:task,openingHandle:opening!.handle,openingChoice:id});
  assert.equal(view.root,label);assert.match(view.diff??view.source!,/edited/);
 }
}));
test('only a repository really inside the workspace opens, and only while it is the recorded one',()=>fixture(async({root,hub,task,accept})=>{
 const [{path,file}]=plainWorkspace(root,'engine'),outside=nestedRepo(realpathSync(mkdtempSync(join(tmpdir(),'desk-outside-'))));
 const reason=async()=>(await taskCodeView(hub,{task_id:task,openingContext:true})).opening?.reason;
 try{
  symlinkSync(outside.path,join(root,'link'));
  for(const worktree of [outside.path,join(root,'link'),path+'/rust',path+'/.git',join(root,'link/../engine/../link')])
   for(const more of [{},{browseFiles:true,directory:''},{path:'rust/lib.rs',sourceView:true}])
    await assert.rejects(taskCodeView(hub,{task_id:task,worktree,...more}),/등록된 worktree만|Git 저장소가 아닙니다/,worktree);
  accept(observedCodeFact({kind:'edit',cwd:root,paths:[outside.file]}));assert.match((await reason())!,/저장소 밖/);
  accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'link','rust','README.md')]}));assert.ok(await reason());
  accept(observedCodeFact({kind:'edit',cwd:root,paths:[file]},root));assert.equal(await reason(),undefined);
  accept(observedCodeFact({kind:'edit',cwd:root,paths:[file]},root));
  rmSync(path,{recursive:true,force:true});nestedRepo(path);
  assert.match((await reason())!,/바뀌었습니다/);
  // Recorded before there was a repository.
  mkdirSync(join(root,'later'));const plain=join(root,'later','README.md');writeFileSync(plain,'plain\n');
  accept(observedCodeFact({kind:'edit',cwd:root,paths:[plain]},root));mkdirSync(join(root,'later','rust'));nestedRepo(join(root,'later'));
  const view=await taskCodeView(hub,{task_id:task,openingContext:true});assert.deepEqual([view.root,view.source],[root,'plain\n']);
 }finally{rmSync(outside.path,{recursive:true,force:true});}
}));
test('an open activity in a nested repository stops when that repository is replaced or removed',()=>fixture(async({root,hub,task,accept})=>{
 const [{path,file}]=plainWorkspace(root,'engine');writeFileSync(file,'edited\n');accept(observedCodeFact({kind:'edit',cwd:root,paths:[file]},root));
 const {opening}=await taskCodeView(hub,{task_id:task,openingContext:true}),again=()=>taskCodeView(hub,{task_id:task,openingHandle:opening!.handle});
 assert.equal((await again()).root,path);
 rmSync(path,{recursive:true,force:true});await assert.rejects(again(),/저장소 폴더가 삭제되었거나 옮겨졌습니다/);
 nestedRepo(path);await assert.rejects(again(),/변경되었습니다/);
}));
for(const nested of [false,true])test(`a cleaned up worktree is named as such, and its commits stay readable${nested?' in a nested repository':''}`,()=>fixture(async f=>{
 const {root,hub,task,accept}=f,repo=nested?plainWorkspace(root,'engine')[0]:{path:root,git:f.git};
 const open=async()=>(await taskCodeView(hub,{task_id:task,openingContext:true}));
 const outside=realpathSync(mkdtempSync(join(tmpdir(),'desk-trees-')));
 try{
  for(const [i,tree] of [join(root,'feature'),...nested?[]:[join(outside,'feature')]].entries())for(const opened of [false,true]){
   repo.git('worktree','add','-b',`feature${i}${opened}`,tree);writeFileSync(join(tree,'new.ts'),'new\n');
   accept(observedCodeFact({kind:'edit',cwd:root,paths:[join(tree,'new.ts')]},root));
   if(opened)assert.equal((await open()).root,tree);
   // Git may still list a folder that was only deleted.
   if(opened)repo.git('worktree','remove','--force',tree);else rmSync(tree,{recursive:true,force:true});
   assert.equal((await open()).opening?.reason,'작업하던 워크트리가 정리되었습니다');
   repo.git('worktree','prune');
   repo.git('worktree','add','-b',`commit${i}${opened}`,tree);
   execFileSync('git',['-C',tree,'commit','--allow-empty','-m','kept'],{stdio:'pipe'});const sha=execFileSync('git',['-C',tree,'rev-parse','HEAD']).toString().trim();
   accept(observedCodeFact({kind:'commit',cwd:tree,commit:sha},root));
   if(opened)assert.equal((await open()).root,tree);
   repo.git('worktree','remove','--force',tree);
   const view=await open();assert.deepEqual([view.opening?.mode,view.commit,view.root],['commit',sha,repo.path]);
  }
 }finally{rmSync(outside,{recursive:true,force:true});}
}));
test('records an older version refused are checked again after an update, and stay refused when the folder did change',()=>fixture(async({root,hub,task,session,accept})=>{
 const refused='마지막 작업 이후 저장소 또는 작업 폴더가 바뀌었습니다',[{file}]=plainWorkspace(root,'engine'),db=hub.store.database;
 const reopen=async(fact:CodeFact,seq:number)=>{
  const before=new CodeActivities(hub,async()=>{throw new Error(refused);});
  before.accept(session,{version:1,epoch:'test',seq,operation:'done:old'+seq,fact});assert.equal((await before.opening(task,'t')).reason,refused);before.dispose();
  assert.equal(db.prepare('SELECT error FROM code_activity WHERE seq=?').get(seq)!.error,refused);
  const after=new CodeActivities(hub);try{return await after.opening(task,'t');}finally{after.dispose();}
 };
 const fact=observedCodeFact({kind:'edit',cwd:root,paths:[file]},root);
 assert.equal((await reopen(fact,1)).mode,'working');
 assert.equal((await reopen({...fact,observed:{...fact.observed!,repo:'["/other",1,2,3]'}},2)).reason,refused);
}));
test('a repository put where a deleted worktree is still registered does not open',()=>fixture(async({root,hub,task,git,accept})=>{
 const outside=realpathSync(mkdtempSync(join(tmpdir(),'desk-stale-'))),tree=join(outside,'tree');
 try{
  git('worktree','add','-b','stale',tree);const live=nestedRepo(join(tree,'inner'));writeFileSync(join(live.path,'rust','lib.rs'),'fn edited(){}\n');
  const requests=[{},{path:'rust/lib.rs',kind:'tracked'},{browseFiles:true,directory:''},{path:'rust/lib.rs',sourceView:true},{href:'rust/lib.rs'}];
  for(const more of requests)assert.equal((await taskCodeView(hub,{task_id:task,worktree:live.path,...more})).root,live.path);
  accept({kind:'edit',cwd:root,paths:[live.file]});const {opening}=await taskCodeView(hub,{task_id:task,openingContext:true});assert.equal(opening?.worktree,live.path);
  rmSync(tree,{recursive:true,force:true});const other=nestedRepo(join(tree,'inner'));
  assert.match(git('worktree','list'),/desk-stale-/);
  for(const more of requests)await assert.rejects(taskCodeView(hub,{task_id:task,worktree:other.path,...more}),/등록된 worktree만/);
  await assert.rejects(taskCodeView(hub,{task_id:task,openingHandle:opening!.handle}),/변경되었습니다/);
  for(const fact of [{kind:'edit',cwd:root,paths:[other.file]},{kind:'commit',cwd:other.path,commit:other.git('rev-parse','HEAD')}] as CodeFact[])for(const recorded of [fact,observedCodeFact(fact,root)]){
   accept(recorded);assert.match((await taskCodeView(hub,{task_id:task,openingContext:true})).opening!.reason!,/등록된 worktree가 사라졌거나/);
  }
 }finally{rmSync(outside,{recursive:true,force:true});}
}));
test('of the folders one operation changed, those that are gone are left out and the rest still opens',()=>fixture(async({root,hub,task,git,accept})=>{
 const outside=realpathSync(mkdtempSync(join(tmpdir(),'desk-several-'))),trees=[join(root,'inside'),join(outside,'one'),join(outside,'two')];
 let windows=0;
 const open=()=>taskCodeView(hub,{task_id:task,openingContext:true},false,'window'+ ++windows),cleaned='작업하던 워크트리가 정리되었습니다';
 const work=()=>{
  for(const [i,tree] of trees.entries()){git('worktree','add','--force','-B','several'+i,tree);writeFileSync(join(tree,'a.ts'),'edited '+tree+'\n');}
  return observedCodeFact({kind:'edit',cwd:root,paths:trees.map(tree=>join(tree,'a.ts'))},root);
 };
 // Git may still list a folder that was only deleted.
 const remove=(tree:string,listed:boolean)=>listed?rmSync(tree,{recursive:true,force:true}):git('worktree','remove','--force',tree);
 try{
  for(const listed of [false,true])for(const kept of trees){
   const fact=work(),[first,second]=trees.filter(tree=>tree!==kept);
   remove(first,listed);accept(fact);
   let {opening}=await open();
   assert.deepEqual([opening?.mode,new Set(opening?.choices?.map(choice=>choice.label)),opening?.estimated],['ambiguous',new Set([second,kept]),true]);assert.match(opening!.notice!,/없어진 곳은 제외/);
   const choice=opening!.choices!.find(choice=>choice.label===kept)!;
   assert.equal((await taskCodeView(hub,{task_id:task,openingHandle:opening!.handle,openingChoice:choice.id},false,'window'+windows)).root,kept);
   remove(second,listed);accept(fact);
   const view=await open();assert.deepEqual([view.opening?.mode,view.root,view.opening?.estimated],['working',kept,true]);assert.match(view.diff!,/\+edited/);assert.match(view.opening!.notice!,/없어진 곳은 제외/);
   remove(kept,listed);accept(fact);
   assert.equal((await open()).opening?.reason,cleaned);
   git('worktree','prune');
  }
  // A folder that did change is not left out, whatever else is gone.
  const fact=work();git('worktree','remove','--force',trees[1]);
  accept({...fact,locations:fact.locations!.map(location=>location.root===trees[2]?{...location,checkout:'["/other",1,2,3]'}:location)});
  assert.match((await open()).opening!.reason!,/식별자를 확인하지 못했습니다|바뀌었습니다/);
  // Refused by a version that did not leave them out.
  const row=()=>hub.store.database.prepare('SELECT id,error FROM code_activity WHERE task=? ORDER BY id DESC LIMIT 1').get(task)!;
  accept(fact);await open();
  hub.store.database.prepare('UPDATE code_activity SET target=NULL,error=? WHERE id=?').run(cleaned,row().id);
  assert.equal((await open()).opening?.reason,cleaned);
  const after=new CodeActivities(hub);try{assert.equal((await after.opening(task,'t')).mode,'ambiguous');}finally{after.dispose();}
 }finally{rmSync(outside,{recursive:true,force:true});}
}));
