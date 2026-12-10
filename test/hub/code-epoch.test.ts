import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../../hub/src/db.ts';
import {Hub} from '../../hub/src/hub.ts';
import {SkillStore} from '../../hub/src/skills.ts';
import {codeActivities,disposeCodeActivities} from '../../hub/src/code-activities.ts';
import {RemoteAgent} from '../../hub/src/runner/remote-agent.ts';
import {RemoteJournal} from '../../hub/src/runner/remote-journal.ts';
import {observedCodeFact} from '../../hub/src/code-activity-location.ts';
import {CodeCollector} from '../../hub/src/runner/code-collector.ts';

test('epoch handshake survives restart, seals old stream and accepts later completions',async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'epoch-'))),store=new Store(':memory:');
 const hub=new Hub(store,{skills:new SkillStore(join(root,'skills')),runner:()=>({connected:true,id:'test',engines:new Set(['claude']),has:()=>false,handle:()=>{}})});
 try{
  const project=hub.createProject('test',root),task=hub.createTask(project.id,'context','start','default','claude').id,session=store.latestSession(task)!.id;
  let activities=codeActivities(hub);
  const receipt=(epoch:string,seq:number)=>({version:1 as const,epoch,seq,operation:'done:'+seq,fact:{kind:'unknown' as const,cwd:root}});
  writeFileSync(join(root,'a.ts'),'old');writeFileSync(join(root,'b.ts'),'new');
  assert.equal(activities.accept(session,{...receipt('old',1),fact:observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'a.ts')]})}),1);
  assert.equal(activities.accept(session,receipt('new',1)),0,'unconfirmed new epoch must not be ACK-dropped');
  const challenge=activities.epochChallenge(session,'new')!;assert.ok(challenge);
  disposeCodeActivities(hub);activities=new (activities.constructor as typeof import('../../hub/src/code-activities.ts').CodeActivities)(hub);
  assert.deepEqual(activities.epochChallenge(session,'new'),challenge);
  assert.equal(activities.confirmEpoch({...challenge,type:'code_activity_epoch_confirm',challenge:'wrong',seq:2}),undefined);
  assert.equal(activities.confirmEpoch({...challenge,type:'code_activity_epoch_confirm',seq:2}),2);
  const uncertain=await activities.opening(task,'test');
  assert.match(uncertain.notice!,/이후 작업/);
  assert.equal(activities.accept(session,receipt('new',1)),2);
  assert.equal(activities.accept(session,{...receipt('new',3),fact:observedCodeFact({kind:'edit',cwd:root,paths:[join(root,'b.ts')]})}),3);
  const recovered=await activities.opening(task,'test');assert.equal(recovered.paths?.[0],'b.ts');assert.equal(recovered.notice,undefined);
  assert.equal(activities.confirmEpoch({...challenge,type:'code_activity_epoch_confirm',seq:9}),3,'duplicate response cannot move the baseline');
  assert.equal(activities.accept(session,receipt('old',20)),20);
  assert.equal(activities.epochChallenge(session,'old'),undefined);
  assert.equal(store.database.prepare("SELECT count(*) n FROM code_activity WHERE epoch='new' AND seq>0 AND seq<3").get()!.n,0);
 }finally{hub.dispose();store.database.close();rmSync(root,{recursive:true,force:true});}
});

test('RemoteJournal and RemoteAgent apply collector sync, handshake and ACK after session ended',()=>{
 const root=mkdtempSync(join(tmpdir(),'epoch-remote-')),path=join(root,'journal.db');
 const collector=new CodeCollector(path+'.receipts.code');
 // Runner derives the collector path from its receipt path.
 const receipt=collector.observe('ended',{kind:'tool_result',toolUseId:'work',isError:false,text:''},root)!;
 collector.close();
 const journal=new RemoteJournal(path),agent=new RemoteAgent(journal,'runner',join(root,'skills'));
 try{
  journal.receive([{seq:1,value:{type:'code_activity_sync',sessionId:'ended'}}]);agent.pump();
  assert.equal(journal.events().filter(e=>e.value.type==='event').length,0,'sync must not require a live engine');
  journal.receive([{seq:2,value:{type:'code_activity_epoch_check',sessionId:'ended',previousEpoch:'old',epoch:receipt.epoch,challenge:'challenge'}}]);agent.pump();
  const confirmation=journal.events().find(e=>e.value.type==='code_activity_epoch_confirm')?.value;
  assert.ok(confirmation&&confirmation.type==='code_activity_epoch_confirm');assert.equal(confirmation.seq,receipt.seq);
  journal.receive([{seq:3,value:{type:'code_activity_ack',sessionId:'ended',epoch:receipt.epoch,seq:receipt.seq}}]);agent.pump();
  const before=journal.lastEvent;
  journal.receive([{seq:4,value:{type:'code_activity_sync',sessionId:'ended'}}]);agent.pump();
  assert.equal(journal.lastEvent,before,'ACK must clear the ended session collector outbox');
 }finally{agent.runner.shutdown();journal.close();rmSync(root,{recursive:true,force:true});}
});

test('hub journal delivery retries the same challenge and ACKs a restored collector',()=>{
 const root=mkdtempSync(join(tmpdir(),'epoch-hub-')),store=new Store(':memory:');
 let say!:(message:import('../../shared/protocol.ts').RunnerToHub)=>void;
 const commands:import('../../shared/protocol.ts').HubToRunner[]=[];
 const hub=new Hub(store,{skills:new SkillStore(join(root,'skills')),runner:onMessage=>{say=onMessage;return {connected:true,id:'test',engines:new Set(['claude']),has:()=>false,handle:command=>{commands.push(command);}};}});
 try{
  const project=hub.createProject('test',root),task=hub.createTask(project.id,'context','start','default','claude').id,sessionId=store.latestSession(task)!.id;
  const receipt=(epoch:string,seq:number)=>({version:1 as const,epoch,seq,operation:'done:'+seq,fact:{kind:'unknown' as const,cwd:root}});
  say({type:'code_activity',sessionId,receipt:receipt('old',1)});
  say({type:'code_activity',sessionId,receipt:receipt('new',1)});
  const check=commands.at(-1)!;assert.equal(check.type,'code_activity_epoch_check');
  say({type:'code_activity',sessionId,receipt:receipt('new',1)});assert.deepEqual(commands.at(-1),check);
  assert.ok(check.type==='code_activity_epoch_check');
  say({...check,type:'code_activity_epoch_confirm',seq:1});
  assert.deepEqual(commands.at(-1),{type:'code_activity_ack',sessionId,epoch:'new',seq:1});
  say({type:'code_activity',sessionId,receipt:receipt('new',2)});
  assert.deepEqual(commands.at(-1),{type:'code_activity_ack',sessionId,epoch:'new',seq:2});
 }finally{hub.dispose();store.database.close();rmSync(root,{recursive:true,force:true});}
});
