import { workspaceUsage } from '../../hub/src/runner/usage-probe.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../../hub/src/db.ts';
import { Hub } from '../../hub/src/hub.ts';
import { SkillStore } from '../../hub/src/skills.ts';
import { RemoteJournal } from '../../hub/src/runner/remote-journal.ts';
import { RemoteAgent } from '../../hub/src/runner/remote-agent.ts';
import type { RunnerPort } from '../../hub/src/runner/client.ts';
import type { StartOptions } from '../../hub/src/runner/engine.ts';
import type { HubToRunner, RunnerToHub } from '../../shared/protocol.ts';
import type { RemoteExchange } from '../../shared/remote.ts';
import { remoteLocation } from '../../shared/remote.ts';
import { catalogModelName } from '../../shared/compose.ts';
import type { StatusPayload } from '../../shared/events.ts';
import type { EngineUsage } from '../../shared/api.ts';

function setup() {
  const dir=mkdtempSync(join(tmpdir(),'desk-remote-'));
  const store=new Store(join(dir,'hub.db'));
  let localSay!: (m:RunnerToHub)=>void;
  const localSent:HubToRunner[]=[];
  const local:RunnerPort={connected:true,id:'local-test',engines:new Set(['codex']),has:()=>true,handle:m=>{localSent.push(m);}};
  const skills=new SkillStore(join(dir,'hub-skills'));
  skills.create('parent','fixture');
  skills.writeFile('parent','SKILL.md','---\nname: parent\ndescription: fixture\n---\nUse #child when needed.');
  skills.create('child','child fixture');
  const makeHub=()=>new Hub(store,{skills,runner:onMessage=>{localSay=onMessage;return local;},graceMs:60_000});
  const hub=makeHub();
  const registered=hub.remotes.register('moohnam@ws20');
  store.database.prepare('UPDATE remote_runner SET skill_snapshot=1 WHERE id=?').run(registered.runner.id);
  const journal=new RemoteJournal(join(dir,'runner.db'));
  const starts:StartOptions[]=[],sent:string[]=[];
  const agent=new RemoteAgent(journal,registered.runner.id,join(dir,'remote-skills'),opts=>{
    starts.push(opts);opts.emit({type:'engine_session',sessionId:opts.sessionId,engineSessionId:'engine-'+starts.length});
    opts.emit({type:'busy',sessionId:opts.sessionId,busy:true});
    return {send:text=>{sent.push(text);opts.emit({type:'busy',sessionId:opts.sessionId,busy:true});},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval:()=>{},close:()=>{}};
  });
  function request():RemoteExchange {
    const events=journal.events();
    return {version:1,journalId:journal.id,commandAck:journal.commandAck,events,more:journal.lastEvent>(events.at(-1)?.seq??journal.eventAck),sessions:agent.runner.snapshot(),engines:['codex'],skillSnapshot:true};
  }
  function exchange(target=hub) {
    const input=request();
    const reply=target.atomic(()=>target.remotes.exchange(registered.runner.id,input));
    journal.acknowledge(reply.eventAck,input.events.at(-1)?.seq??journal.eventAck);
    journal.receive(reply.commands);agent.pump();return reply;
  }
  function finish() { starts.at(-1)!.emit({type:'busy',sessionId:starts.at(-1)!.sessionId,busy:false}); }
  function cleanup() { for(const s of agent.runner.snapshot())agent.runner.handle({type:'close',sessionId:s.sessionId});hub.remotes.close();journal.close();store.database.close();rmSync(dir,{recursive:true,force:true}); }
  return {hub,store,dir,skills,makeHub,registered,journal,starts,sent,agent,localSent,localSay:(m:RunnerToHub)=>localSay(m),request,exchange,finish,cleanup};
}

test('runner usage is isolated, shares simultaneous requests and keeps the last reading offline', async () => {
  const t = setup();
  try {
    const id = t.registered.runner.id;
    const remote = (usageReports?: RemoteExchange['usageReports'], more = false) => t.hub.atomic(() =>
      t.hub.remotes.exchange(id, { ...t.request(), usageReports, more }));
    remote();
    assert.deepEqual(await t.hub.remotes.readUsage(id, 'codex', false), { status: 'unsupported' });
    assert.equal(remote().usageRequests, undefined);
    remote([], true);
    t.localSay({ type: 'hello', runnerId: 'local-test', host: 'host', capabilities: { engines: ['codex'], usage: true }, sessions: [] });
    assert.equal(t.hub.remotes.usageTargets(true).find(target => target.id === 'local')?.runnerId, 'local-test');
    const local = workspaceUsage(t.hub.remotes, true, {runner:'local-test',engine:'codex',refresh:false});
    const fromRemote = t.hub.remotes.readUsage(id, 'codex', false);
    assert.equal(t.hub.remotes.readUsage(id, 'codex', true), fromRemote);
    const cmd = t.localSent.at(-1)!;
    assert.equal(cmd.type, 'refresh_usage');
    if (cmd.type !== 'refresh_usage') throw new Error('missing local probe');
    const [request] = remote([], true).usageRequests!;
    assert.notEqual(request.requestId, cmd.request.requestId);
    const meter = (usedPercent: number): EngineUsage => ({
      engine: 'codex', plan: 'test', fetchedAt: new Date().toISOString(), windows: [{ label: '5시간', usedPercent, resetsAt: null }],
    });
    const localValue = meter(9), remoteValue = meter(82);
    t.localSay({ type: 'usage', sessionId: cmd.sessionId, report: { requestId: cmd.request.requestId, value: localValue } });
    assert.equal(remote([{ requestId: cmd.request.requestId, value: localValue }]).usageRequests?.[0].requestId, request.requestId);
    assert.equal(remote([{ requestId: request.requestId, value: remoteValue }]).usageRequests, undefined);
    assert.deepEqual(await local, { status: 'ready', value: localValue });
    assert.deepEqual(await fromRemote, { status: 'ready', value: remoteValue });
    t.hub.remotes.rotate(id);
    assert.deepEqual(await t.hub.remotes.readUsage(id, 'codex', false), { status: 'offline', value: remoteValue });
    assert.equal(t.hub.remotes.list()[0].pending, 0);
    t.localSay({ type: 'hello', runnerId: 'replacement', host: 'host', capabilities: { engines: ['codex'], usage: true }, sessions: [] });
    assert.throws(() => workspaceUsage(t.hub.remotes, true, {runner:'local-test',engine:'codex',refresh:false}), /등록되지 않은/);
  } finally { t.cleanup(); }
});

test('remote profile usage keeps concurrent accounts separate and rejects legacy CLI replies', async () => {
  const t=setup();
  try {
    const id=t.registered.runner.id;
    const exchange=(usageReports:NonNullable<RemoteExchange['usageReports']>=[])=>t.hub.atomic(()=>t.hub.remotes.exchange(id,{...t.request(),engines:['claude'],usageReports}));
    exchange();
    const ids=['11111111-1111-1111-1111-111111111111','22222222-2222-2222-2222-222222222222'];
    const pending=ids.map(profile=>t.hub.remotes.readUsage(id,'claude',false,profile));
    const requests=exchange().usageRequests!;
    assert.deepEqual(requests.map(r=>r.profileId),ids);
    const value:EngineUsage={engine:'claude',plan:null,fetchedAt:new Date().toISOString(),windows:[{label:'5시간',usedPercent:35,resetsAt:null,applicability:'all'}]};
    exchange([{requestId:requests[1].requestId,profileId:ids[1],value}]);
    exchange([{requestId:requests[0].requestId,value}]);
    assert.equal((await pending[0]).status,'unsupported');
    assert.deepEqual(await pending[1],{status:'ready',profileId:ids[1],value});
    t.hub.remotes.rotate(id);
    assert.equal((await t.hub.remotes.readUsage(id,'claude',false,ids[0])).value,undefined);
    assert.deepEqual(await t.hub.remotes.readUsage(id,'claude',false,ids[1]),{status:'offline',profileId:ids[1],value});
  } finally {t.cleanup();}
});

test('only an explicitly named new remote project creates a missing directory on its runner', () => {
  const t = setup();
  try {
    t.exchange();
    const path = join(t.dir, 'nested', 'project');
    const task = t.hub.compose(`@fresh:moohnam@ws20:${path} #codex start`);
    assert.equal(existsSync(path), false);
    assert.ok(t.exchange().commands.some(({ value }) => value.type === 'start' && value.createDirectory));
    assert.equal(t.starts[0].cwd, realpathSync(path));
    t.exchange();
    assert.ok(t.store.listEvents(task.id).some(event => event.kind === 'status' && (event.payload as { state: string }).state === 'mkdir'));

    t.agent.runner.handle({ type: 'close', sessionId: t.starts[0].sessionId });
    t.exchange();
    rmSync(path, { recursive: true });
    const existing = t.hub.compose(`@fresh:moohnam@ws20:${path} #codex again`);
    assert.ok(t.exchange().commands.some(({ value }) => value.type === 'start' && !value.createDirectory));
    t.exchange();
    assert.equal(existsSync(path), false);
    assert.equal(t.store.getTask(existing.id)?.status, 'error');

    t.hub.createProject('registered', `moohnam@ws20:${t.dir}/absent/../nested`);
    const registered = t.hub.compose('@registered #codex start');
    t.exchange(); t.exchange();
    assert.equal(existsSync(join(t.dir, 'absent')), false);
    assert.equal(t.store.getTask(registered.id)?.status, 'error');

    const file = join(t.dir, 'file');
    writeFileSync(file, 'content');
    const collision = t.hub.compose(`@collision:moohnam@ws20:${file} #codex start`);
    t.exchange(); t.exchange();
    assert.equal(readFileSync(file, 'utf8'), 'content');
    assert.equal(t.store.getTask(collision.id)?.status, 'error');
    assert.equal(t.starts.length, 1);
  } finally { t.cleanup(); }
});

test('remote paths identify a machine and directory without shell evaluation',()=>{
  assert.deepEqual(remoteLocation('moohnam@ws20:~/project'),{address:'moohnam@ws20',path:'~/project'});
  assert.deepEqual(remoteLocation('ws20:~/project'),{address:'ws20',path:'~/project'});
  assert.deepEqual(remoteLocation('ws20:/srv/project'),{address:'ws20',path:'/srv/project'});
  assert.equal(remoteLocation('/local/project'),null);
  assert.equal(remoteLocation('relative/path'),null);
  assert.equal(remoteLocation('./ws20:~/project'),null);
  assert.equal(remoteLocation('../ws20:~/project'),null);
  assert.equal(remoteLocation('~/ws20:~/project'),null);
  assert.throws(()=>remoteLocation('-o@host:/tmp'));
  assert.throws(()=>remoteLocation('-o:/tmp'));
  assert.throws(()=>remoteLocation('user@host:relative'));
  assert.throws(()=>remoteLocation('ws20:relative'));
});

test('a host-only project path selects its registered account and pins it across new registrations',()=>{
  const t=setup();try{
    const task=t.hub.compose(`@remote:ws20:${t.dir} #codex start`);
    const project=t.store.getProject(task.project_id)!;
    assert.equal(project.root_path,`moohnam@ws20:${t.dir}`);
    assert.equal(t.store.latestSession(task.id)!.runner_id,t.registered.runner.id);
    assert.equal(task.runner_label,'moohnam@ws20','registered address identifies an offline remote runner');
    assert.equal(t.localSent.length,0);
    t.exchange();t.exchange();assert.equal(t.starts[0].cwd,t.dir);
    t.finish();t.exchange();
    t.hub.remotes.register('another@ws20');
    const next=t.hub.compose('@remote #new #codex same registered account');
    assert.equal(t.store.latestSession(next.id)!.runner_id,t.registered.runner.id);
    t.exchange();assert.equal(t.starts.length,2);assert.equal(t.localSent.length,0);
    const explicit=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex explicit`);
    assert.equal(explicit.project_id,project.id);
    assert.equal(t.store.listProjects().length,1);
  }finally{t.cleanup();}
});

test('unknown, malformed and ambiguous host paths never start work locally',()=>{
  const t=setup();try{
    assert.throws(()=>t.hub.compose(`@unknown:missing-host:${t.dir} #codex start`),/먼저 등록/);
    assert.throws(()=>t.hub.compose('@bad:ws20:relative #codex start'),/원격 경로/);
    const other=t.hub.remotes.register('another@ws20').runner;
    // An online peer must not win over another account merely because that one is offline.
    t.store.database.prepare('UPDATE remote_runner SET last_seen=? WHERE id=?').run(new Date().toISOString(),t.registered.runner.id);
    assert.throws(()=>t.hub.compose(`@ambiguous:ws20:${t.dir} #codex start`),/러너가 여러 개/);
    assert.throws(()=>t.hub.compose(`@wrong:unknown@ws20:${t.dir} #codex start`),/먼저 등록/);
    assert.equal(t.store.listProjects().length,0);assert.equal(t.store.listTasks().length,0);
    assert.equal(t.localSent.length,0);
    const task=t.hub.compose(`@explicit:another@ws20:${t.dir} #codex start`);
    assert.equal(t.store.latestSession(task.id)!.runner_id,other.id);
    assert.equal(t.localSent.length,0);
  }finally{t.cleanup();}
});

test('runner registration and direct project creation accept host-only addresses',()=>{
  const t=setup();try{
    const peer=t.hub.remotes.register('build-server').runner;
    const project=t.hub.createProject('host-only',`build-server:${t.dir}`);
    assert.equal(project.root_path,`build-server:${t.dir}`);
    const task=t.hub.compose('@host-only #codex start');
    assert.equal(t.store.latestSession(task.id)!.runner_id,peer.id);
    const reply=t.hub.atomic(()=>t.hub.remotes.exchange(peer.id,{version:1,journalId:'bare-host-fixture',commandAck:0,events:[],more:false,sessions:[],engines:['codex']}));
    assert.equal(reply.commands[0].value.type,'start');
    if(reply.commands[0].value.type==='start')assert.equal(reply.commands[0].value.cwd,t.dir);
    const another=t.hub.remotes.register('another@build-server').runner;
    const next=t.hub.compose('@host-only #new #codex still the named runner');
    assert.equal(t.store.latestSession(next.id)!.runner_id,peer.id);
    const named=t.hub.compose(`@named:build-server:${t.dir} #codex exact name`);
    assert.equal(t.store.latestSession(named.id)!.runner_id,peer.id);
    const account=t.hub.compose(`@account:another@build-server:${t.dir} #codex explicit account`);
    assert.equal(t.store.latestSession(account.id)!.runner_id,another.id);
    assert.throws(()=>t.hub.compose(`@wrong-account:unknown@build-server:${t.dir} #codex start`),/먼저 등록/);
    assert.equal(t.localSent.length,0);
    const aliasProject=t.hub.createProject('alias-api',`ws20:${t.dir}`);
    assert.equal(aliasProject.root_path,`moohnam@ws20:${t.dir}`);
  }finally{t.cleanup();}
});

test('remote project starts on its registered runner; skills and session owner stay remote',()=>{
  const t=setup();try{
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex #parent start`);
    assert.equal(t.localSent.length,0);
    const session=t.store.latestSession(task.id)!;
    assert.equal(session.runner_id,t.registered.runner.id);
    assert.equal(t.hub.taskView(t.store.getTask(task.id)!).delivery_pending,1);
    t.exchange();assert.equal(t.starts.length,1);assert.equal(t.starts[0].cwd,t.dir);
    assert.notEqual(t.starts[0].skillsHome,t.skills.home);
    assert.ok(t.starts[0].skillSnapshotHome);
    assert.ok(new SkillStore(t.starts[0].skillSnapshotHome).get('child'));
    t.exchange();assert.equal(t.hub.remotes.list()[0].pending,0);
    assert.equal(t.store.latestSession(task.id)!.engine_session_id,'engine-1');
  }finally{t.cleanup();}
});

test('remote command keeps the accepted skill version while delivery waits',()=>{
  const t=setup();try{
    t.skills.writeFile('child','scripts/run.sh','#!/bin/sh\necho one\n',true);
    t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex #parent start`);
    t.skills.writeFile('child','scripts/run.sh','#!/bin/sh\necho two\n',true);
    const command=t.exchange().commands.find(item=>item.value.type==='start')?.value;
    assert.equal(command?.type,'start');
    if(command?.type==='start')assert.match(command.skillSnapshot?.files.find(f=>f.name==='child'&&f.path==='scripts/run.sh')?.content??'',/echo one/);
    assert.ok(t.starts[0].skillSnapshotHome);
    assert.match(readFileSync(join(t.starts[0].skillSnapshotHome!,'skills','child','scripts','run.sh'),'utf8'),/echo one/);
  }finally{t.cleanup();}
});

test('an old remote runner accepts plain work but cannot receive pinned skill commands',()=>{
  const t=setup();try{
    const old=t.hub.remotes.register('old@ws20');
    const plain=t.hub.compose(`@old:old@ws20:${t.dir} #codex plain`);
    assert.equal(t.store.latestSession(plain.id)?.runner_id,old.runner.id);
    assert.throws(()=>t.hub.compose(`@old:old@ws20:${t.dir} #codex #parent pinned`),/고정 스킬 버전/);
    assert.equal(t.store.listTasks().filter(task=>task.project_id===plain.project_id).length,1);
    const pinned=t.hub.compose(`@new:moohnam@ws20:${t.dir} #codex #parent pinned`);
    const oldExchange={...t.request(),skillSnapshot:false};
    const reply=t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,oldExchange));
    assert.deepEqual(reply.commands,[]);
    assert.equal(t.hub.remotes.pendingFor(t.store.latestSession(pinned.id)!.id),0);
    assert.throws(()=>t.hub.sendMessage(pinned.id,'#parent next'),/고정 스킬 버전/);
    t.exchange();
    assert.equal(t.starts.length,0);
    t.hub.sendMessage(pinned.id,'#parent next');
    t.exchange();
    assert.equal(t.starts.length,1);
  }finally{t.cleanup();}
});

test('a queued skill input stays queued across an old remote exchange and drains after an upgrade',()=>{
  const t=setup();try{
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex plain`);
    t.exchange();t.exchange();
    t.hub.sendMessage(task.id,'#parent queued');
    assert.equal(t.store.queued({taskId:task.id}).length,1);
    t.finish();
    const input={...t.request(),skillSnapshot:false};
    const old=t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,input));
    assert.deepEqual(old.commands,[]);
    assert.equal(t.store.queued({taskId:task.id}).length,1);
    t.exchange();
    assert.equal(t.store.queued({taskId:task.id}).length,0);
    t.exchange();
    assert.deepEqual(t.sent,['queued']);
  }finally{t.cleanup();}
});

test('an incompatible queued start and dependent user input do not block other sessions',()=>{
  const t=setup();try{
    const exchange=(instructions:boolean)=>t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,{...t.request(),instructions}));
    exchange(true);
    const task=t.hub.withInstructions('접수 당시 사용자 지침',()=>t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex start`));
    const session=t.store.latestSession(task.id)!;
    t.hub.remotes.handle({type:'send',sessionId:session.id,text:'dependent'});
    const unaffected=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex unaffected`);
    const delivered=exchange(false);
    assert.deepEqual(delivered.commands.map(({value})=>value.type === 'start' ? value.sessionId : null),[t.store.latestSession(unaffected.id)!.id]);
    assert.equal(t.hub.remotes.pendingFor(session.id),0);
    assert.equal(t.store.getTask(task.id)?.status,'error');
    assert.ok(t.store.listEvents(task.id).some(event=>event.kind==='status' && (event.payload as StatusPayload).detail?.reason==='remote_feature_unsupported'));
    t.journal.receive(delivered.commands);t.agent.pump();
    t.exchange();
    assert.equal(t.starts.length,1);
    assert.equal(t.starts[0].prompt,'unaffected');
    assert.deepEqual(t.sent,[]);
    assert.deepEqual(exchange(true).commands,[]);
  }finally{t.cleanup();}
});

test('a previously offered incompatible command is recorded as uncertain and is never replayed after upgrade',()=>{
  const t=setup(); try {
    const exchange=(instructions:boolean)=>t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,{...t.request(),instructions}));
    exchange(true);
    const task=t.hub.withInstructions('사용자 지침',()=>t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex start`));
    const [offered]=exchange(true).commands; // No runner ACK yet.
    const [barrier]=exchange(false).commands;
    assert.equal(barrier.value.type,'close');
    assert.ok(barrier.seq>offered.seq);
    assert.equal(t.hub.remotes.list()[0].pending,0);
    assert.ok(t.store.listEvents(task.id).some(event=>event.kind==='status' && (event.payload as StatusPayload).detail?.reason==='remote_delivery_uncertain'));
    t.journal.receive([barrier]);t.agent.pump();
    assert.equal(t.journal.commandAck,barrier.seq);
    assert.deepEqual(exchange(true).commands,[]);
  }finally{t.cleanup();}
});

test('a rejected model change blocks dependent replies and preserves an independent approval mode change',()=>{
  const t=setup(); try {
    const id=t.registered.runner.id;
    const exchange=(modelCatalogs?: RemoteExchange['modelCatalogs'])=>t.hub.atomic(()=>t.hub.remotes.exchange(id,{...t.request(),modelCatalogs}));
    exchange({});
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex start`);
    t.journal.receive(exchange({}).commands);t.agent.pump();
    t.finish();exchange({});
    const session=t.store.latestSession(task.id)!;
    const model=catalogModelName('codex','modern');
    t.store.database.prepare('UPDATE remote_runner SET last_seen=NULL WHERE id=?').run(id);
    t.store.updateSession(session.id,{model});
    t.hub.remotes.handle({type:'set_model',sessionId:session.id,model},{model:session.model,effort:session.effort});
    t.hub.remotes.handle({type:'set_mode',sessionId:session.id,permissionMode:'default'});
    t.hub.sendMessage(task.id,'dependent');
    assert.equal(t.store.queued({taskId:task.id}).length,1);
    const reply=exchange();
    assert.deepEqual(reply.commands.map(command=>command.value.type),['set_mode']);
    assert.equal(t.store.latestSession(task.id)?.model,session.model);
    assert.equal(t.store.queued({taskId:task.id}).length,0);
    assert.equal(t.store.getTask(task.id)?.status,'error');
    assert.throws(()=>t.hub.remotes.handle({type:'set_model',sessionId:session.id,model}),/실제 모델 ID 선택/);
  } finally { t.cleanup(); }
});

test('a rejected skill steer leaves an earlier ordinary reply and a compatible model command intact',()=>{
  const t=setup(); try {
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex start`);
    t.exchange();t.exchange();
    const session=t.store.latestSession(task.id)!;
    t.hub.sendMessage(task.id,'ordinary reply');
    t.hub.sendMessage(task.id,'#parent #now steer');
    t.hub.remotes.handle({type:'set_model',sessionId:session.id,model:'sol'},{model:session.model,effort:session.effort});
    const reply=t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,{...t.request(),skillSnapshot:false}));
    assert.deepEqual(reply.commands.map(item=>item.value.type),['set_model']);
    assert.deepEqual(t.store.queued({taskId:task.id}).map(item=>item.text),['ordinary reply']);
  } finally { t.cleanup(); }
});

test('remote Codex skill steering preserves the message and leaves skill paths to the remote adapter',()=>{
  const t=setup();try{
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex initial`);
    t.exchange();t.exchange();
    assert.equal(t.agent.runner.snapshot()[0].busy,true);
    t.hub.sendMessage(task.id,'#parent 이어서 진행 #now');
    const command=t.exchange().commands.find(c=>c.value.type==='send')!.value;
    assert.equal(command.type,'send');
    if(command.type!=='send')throw new Error('expected send command');
    assert.equal(command.text,'이어서 진행');
    assert.deepEqual(command.skills,['parent']);
    assert.equal(command.steer,true);
    assert.ok(!command.text.includes(t.skills.home));
    assert.ok(!command.text.includes('[데스크 스킬]'));
    assert.deepEqual(t.sent,['이어서 진행']);
    assert.equal(t.localSent.length,0);
  }finally{t.cleanup();}
});

test('offline input is retained, output replayed once, and later turns keep their order',()=>{
  const t=setup();try{
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex start`);
    t.exchange();t.exchange();
    t.store.database.prepare('UPDATE remote_runner SET last_seen=NULL').run();
    const receipt:{queued_id?:string}={};
    t.hub.sendMessage(task.id,'second',false,receipt);t.hub.sendMessage(task.id,'third');
    assert.ok(receipt.queued_id);assert.equal(t.store.queued().length,2);
    t.starts[0].emit({type:'event',sessionId:t.starts[0].sessionId,event:{kind:'assistant',text:'offline result'}});
    t.finish();
    const input=t.request();
    // Lose the HTTP response after the hub commits, then retry the identical request.
    t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,input));
    t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,input));
    assert.equal(t.store.listEvents(task.id).filter(e=>e.kind==='assistant').length,1);
    assert.equal(t.store.queued().length,1,'an unacknowledged send still counts as busy');
    t.exchange();assert.deepEqual(t.sent,['second']);
    t.exchange();t.finish();t.exchange();assert.deepEqual(t.sent,['second','third']);
    assert.equal(t.starts.length,1,'same surviving session, not a new CLI process');
  }finally{t.cleanup();}
});

test('a hub restart preserves commands and never marks another runner session lost',()=>{
  const t=setup();let next:Hub|undefined;try{
    const localTask=t.hub.compose(`@local:${t.dir} #codex local`);
    const remoteTask=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex remote`);
    t.hub.remotes.close();next=t.makeHub();
    t.exchange(next);t.exchange(next);
    assert.equal(t.starts.length,1);
    assert.equal(t.store.getTask(localTask.id)!.status,'running');
    t.localSay({type:'hello',runnerId:'local-test',host:'test',capabilities:{engines:['codex'],close:true},sessions:[]});
    assert.equal(t.store.getTask(remoteTask.id)!.status,'running');
    assert.equal(t.store.getTask(localTask.id)!.status,'error');
  }finally{next?.remotes.close();t.cleanup();}
});

test('a remote session closed idle on a waiting card stays waiting across later reports',()=>{
  const t=setup();
  try{
    const id=t.registered.runner.id;
    const target=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex 대상`);t.exchange();t.finish();t.exchange();
    const asker=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #new #codex 묻기`);t.exchange();
    const session=t.store.latestSession(asker.id)!.id;
    const request=t.hub.requests.request({to:target.id,text:'확인',fromTaskId:asker.id});
    t.finish();t.exchange();
    t.starts.at(-1)!.emit({type:'closed',sessionId:session,reason:'idle',busy:false});
    const report=()=>{const input={...t.request(),sessions:[]};const reply=t.hub.atomic(()=>t.hub.remotes.exchange(id,input));t.journal.acknowledge(reply.eventAck,input.events.at(-1)?.seq??t.journal.eventAck);};
    report();report();
    assert.equal(t.store.getTask(asker.id)!.status,'waiting');
    assert.equal(t.store.getApproval(request.approval_id!)!.status,'pending');
    assert.equal(t.store.listEvents(asker.id).some(e=>(e.payload as StatusPayload).detail?.reason==='session_lost'),false);
  }finally{t.cleanup();}
});

test('a missing remote session settles its running question while pending starts stay protected',()=>{
  const t=setup();try{
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex first`);t.exchange();t.exchange();
    const asker=t.hub.external.attachExternal({title:'asker',summary:'question',cwd:t.dir});
    const question=t.hub.requests.request({to:task.id,text:'status?',fromTaskId:asker.id});
    t.hub.resolveApproval(question.approval_id!,true);
    t.exchange();t.exchange();
    assert.equal(t.store.getRequest(question.id)?.status,'running');
    const missing={...t.request(),sessions:[]};
    t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,missing));
    assert.equal(t.store.getRequest(question.id)?.status,'failed');
    assert.equal(t.store.getTask(task.id)?.status,'error');
    const pending=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex second`);
    const beforeStart={...t.request(),sessions:[]};
    t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,beforeStart));
    assert.equal(t.store.getTask(pending.id)?.status,'running');
  }finally{t.cleanup();}
});

test('runner receipts survive restart, duplicates execute once, and ambiguous dispatch is not repeated',()=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-inbox-'));const path=join(dir,'runner.db');
  let journal=new RemoteJournal(path);
  const command:HubToRunner={type:'start',sessionId:'fixture',engine:'codex',cwd:dir,prompt:'start',permissionMode:'default'};
  try{
    journal.receive([{seq:1,value:command}]);const id=journal.id;journal.close();journal=new RemoteJournal(path);
    assert.equal(journal.id,id);assert.equal(journal.commandAck,1);
    let starts=0;
    const make=()=>new RemoteAgent(journal,'remote-test',join(dir,'skills'),()=>{starts++;return {send:()=>{},interrupt:async()=>{},setMode:async()=>{},setModel:async()=>{},resolveApproval:()=>{},close:()=>{}};});
    let agent=make();agent.pump();journal.receive([{seq:1,value:command}]);agent.pump();assert.equal(starts,1);
    journal.receive([{seq:2,value:{...command,sessionId:'ambiguous'}}]);journal.dispatching(2);
    journal.close();journal=new RemoteJournal(path);agent=make();agent.pump();assert.equal(starts,1);
    assert.ok(journal.events().some(e=>e.value.type==='event'&&JSON.stringify(e.value).includes('자동 재실행하지 않았습니다')));
    journal.bind('https://hub.example/','runner-a');assert.throws(()=>journal.bind('https://hub.example/','runner-b'));
  }finally{journal.close();rmSync(dir,{recursive:true,force:true});}
});

test('runner credentials and event/snapshot ownership are isolated; gaps and changed journals are refused',()=>{
  const t=setup();try{
    const a=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex remote`);
    const b=t.hub.compose(`@local:${t.dir} #codex local`);
    assert.ok(t.hub.remotes.accepts(t.registered.runner.id,t.registered.token));
    assert.ok(!t.hub.remotes.accepts(t.registered.runner.id,'wrong'));
    const sid=t.store.latestSession(b.id)!.id;
    const bad={...t.request(),events:[{seq:1,value:{type:'busy' as const,sessionId:sid,busy:false}}]};
    assert.throws(()=>t.hub.remotes.exchange(t.registered.runner.id,bad),/다른/);
    const own=t.store.latestSession(a.id)!.id;
    assert.throws(()=>t.hub.remotes.exchange(t.registered.runner.id,{...t.request(),events:[{seq:2,value:{type:'busy',sessionId:own,busy:false}}]}),/이벤트 1/);
    t.exchange();assert.throws(()=>t.hub.remotes.exchange(t.registered.runner.id,{...t.request(),journalId:'new-db'}),/DB가 바뀌었/);
    assert.throws(()=>t.hub.remotes.exchange(t.registered.runner.id,{...t.request(),commandAck:999}),/형식/);
  }finally{t.cleanup();}
});

test('HTTP runner token cannot manage the desk; a real remote process keeps running through failed exchanges', {timeout:25000}, async()=>{
  const { createHttpServer }=await import('../../hub/src/http.ts');
  const { HttpError }=await import('../../hub/src/errors.ts');
  const { spawn }=await import('node:child_process');
  const { once }=await import('node:events');
  const { writeFileSync,readFileSync,existsSync }=await import('node:fs');
  const { dirname, resolve }=await import('node:path');
  const t=setup();
  let blocked=false;
  const original=t.hub.remotes.exchange.bind(t.hub.remotes);
  t.hub.remotes.exchange=(id,input)=>{if(blocked)throw new HttpError(503,'simulated offline');return original(id,input);};
  const access={isLocal:()=>false,hostAllowed:()=>true,matches:()=>false,identify:()=>null} as unknown as import('../../hub/src/access.ts').Access;
  const server=createHttpServer(t.hub,access,t.dir);
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base=`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const peer=t.registered.runner.id;
  const tokenFile=join(t.dir,'remote-token'), capture=join(t.dir,'cli.jsonl'),release=join(t.dir,'release');
  const cli=join(t.dir,'fake-codex');
  writeFileSync(tokenFile,t.registered.token,{mode:0o600});
  writeFileSync(cli,`#!/usr/bin/env node
import {appendFileSync,existsSync} from 'node:fs';
import {createInterface} from 'node:readline';
const write=m=>console.log(JSON.stringify(m));
let count=0;
for await(const line of createInterface({input:process.stdin})){
 const r=JSON.parse(line);appendFileSync(process.env.TEST_CAPTURE,line+'\\n');if(r.id==null)continue;
 const result=r.method.startsWith('thread/')?{thread:{id:'remote-cli-thread'}}:r.method==='turn/start'?{turn:{id:'turn-'+(++count)}}:{};
 write({id:r.id,result});
 if(r.method==='turn/start'){
   const id=result.turn.id, text=r.params.input.filter(i=>i.type==='text').map(i=>i.text).join(' ');
   const timer=setInterval(()=>{if(!existsSync(process.env.TEST_RELEASE))return;clearInterval(timer);
     write({method:'item/completed',params:{threadId:'remote-cli-thread',item:{type:'agentMessage',text:'finished '+text}}});
     write({method:'turn/completed',params:{threadId:'remote-cli-thread',turn:{id,status:'completed'}}});
   },20);
 }
}
`,{mode:0o755});
  let errors='';
  const child=spawn(process.execPath,[resolve('hub/src/runner/remote.ts')],{cwd:t.dir,env:{
    // This standalone fixture must not inherit the calling daemon's managed control socket or credentials.
    PATH:`${dirname(process.execPath)}:/usr/bin:/bin`,HOME:t.dir,
    AGENT_DESK_HUB_URL:base,AGENT_DESK_RUNNER_ID:peer,AGENT_DESK_REMOTE_TOKEN_FILE:tokenFile,
    AGENT_DESK_REMOTE_DB:join(t.dir,'process.db'),AGENT_DESK_DB:join(t.dir,'unused.db'),
    AGENT_DESK_SKILLS_HOME:join(t.dir,'process-skills'),CODEX_BIN:cli,TEST_CAPTURE:capture,TEST_RELEASE:release},stdio:['ignore','ignore','pipe']});
  child.stderr.on('data',b=>{errors+=b.toString();});
  const wait=async(check:()=>boolean)=>{const until=Date.now()+9000;while(!check()){assert.equal(child.exitCode,null,errors);if(Date.now()>until)throw Error('remote process timeout: '+errors);await new Promise(r=>setTimeout(r,40));}};
  try{
    const auth={authorization:`Bearer ${t.registered.token}`,'content-type':'application/json'};
    assert.equal((await fetch(base+'/api/state',{headers:auth})).status,401);
    assert.equal((await fetch(base+`/api/runners/${peer}/exchange`,{method:'POST',headers:{...auth,authorization:'Bearer wrong'},body:'{}'})).status,401);
    assert.equal((await fetch(base+`/api/runners/other/exchange`,{method:'POST',headers:auth,body:'{}'})).status,401);
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex first`);
    await wait(()=>existsSync(capture)&&readFileSync(capture,'utf8').includes('turn/start'));
    blocked=true;t.store.database.prepare('UPDATE remote_runner SET last_seen=NULL').run();
    t.hub.sendMessage(task.id,'second');assert.equal(t.store.queued().length,1);
    writeFileSync(release,'finish');
    await new Promise(r=>setTimeout(r,1300));
    assert.equal(t.store.listEvents(task.id).filter(e=>e.kind==='assistant').length,0,'offline result is not yet at hub');
    blocked=false;
    await wait(()=>t.store.listEvents(task.id).filter(e=>e.kind==='assistant').length===2);
    const text=t.store.listEvents(task.id).filter(e=>e.kind==='assistant').map(e=>(e.payload as {text:string}).text);
    assert.deepEqual(text,['finished first','finished second']);
    const calls=readFileSync(capture,'utf8').trim().split('\n').map(line=>JSON.parse(line));
    assert.equal(calls.filter(r=>r.method==='thread/start').length,1);
    assert.equal(calls.filter(r=>r.method==='turn/start').length,2);
    const rotated=t.hub.remotes.rotate(peer);
    writeFileSync(tokenFile,rotated.token,{mode:0o600});
    await wait(()=>t.hub.remotes.list()[0].connected);
    assert.equal(readFileSync(capture,'utf8').split('thread/start').length-1,1,'token reload does not restart the CLI');
  }finally{
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([once(child,'exit'),new Promise(r=>{timer=setTimeout(r,11000);})]);
      clearTimeout(timer);
      if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL');
    }
    server.closeAllConnections();server.close();t.cleanup();
  }
});

test('deleting an offline task cancels its pending start; token rotation preserves the delivery DB binding',()=>{
  const t=setup();try{
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex never start`);
    t.hub.deleteTask(task.id);t.exchange();assert.equal(t.starts.length,0);
    const changed=t.hub.remotes.rotate(t.registered.runner.id);
    assert.equal(t.hub.remotes.accepts(t.registered.runner.id,t.registered.token),false);
    assert.equal(t.hub.remotes.accepts(t.registered.runner.id,changed.token),true);
    t.exchange();assert.equal(t.starts.length,0);
  }finally{t.cleanup();}
});

test('one process owns a runner journal and invalid commands are not receipted',()=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-lease-')),path=join(dir,'state.db');
  const a=new RemoteJournal(path),b=new RemoteJournal(path);
  try{
    a.claim();assert.throws(()=>b.claim(),/이미 실행/);
    assert.throws(()=>b.receive([{seq:1,value:{type:'send',sessionId:'x',text:42} as unknown as HubToRunner}]));
    assert.equal(b.commandAck,0);
  }finally{b.close();a.close();rmSync(dir,{recursive:true,force:true});}
});

test('multi-page offline reports finish before new commands are sent and preserve source timestamps',()=>{
  const t=setup();try{
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex first`);t.exchange();t.exchange();
    t.store.database.prepare('UPDATE remote_runner SET last_seen=NULL').run();
    t.hub.sendMessage(task.id,'after backlog');
    for(let i=0;i<100;i++)t.starts[0].emit({type:'event',sessionId:t.starts[0].sessionId,event:{kind:'assistant',text:'report '+i}});
    t.finish();
    const input=t.request();assert.equal(input.more,true);input.events[0].created_at='2026-11-08T00:00:00.000Z';
    const reply=t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,input));
    assert.equal(reply.commands.length,0);assert.equal(t.store.queued().length,1);
    t.journal.acknowledge(reply.eventAck,input.events.at(-1)!.seq);
    assert.equal(t.store.listEvents(task.id).find(e=>e.kind==='assistant')!.ts,'2026-11-08T00:00:00.000Z');
    t.exchange();assert.deepEqual(t.sent,['after backlog']);
    assert.equal(t.store.listEvents(task.id).filter(e=>e.kind==='assistant').length,100);
  }finally{t.cleanup();}
});

test('a failed outbox commit rolls back the accepted message and task together',()=>{
  const t=setup();try{
    t.store.database.exec("CREATE TEMP TRIGGER fail_delivery BEFORE INSERT ON remote_command BEGIN SELECT RAISE(ABORT, 'test disk failure'); END");
    assert.throws(()=>t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex first`),/test disk failure/);
    assert.equal(t.store.listTasks().length,0);assert.equal(t.store.listProjects().length,0);
    assert.equal(t.hub.busy.size,0);
    t.store.database.exec('DROP TRIGGER fail_delivery');
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex first`);t.exchange();t.exchange();t.finish();t.exchange();
    const count=t.store.listEvents(task.id).length;
    t.store.database.exec("CREATE TEMP TRIGGER fail_delivery BEFORE INSERT ON remote_command BEGIN SELECT RAISE(ABORT, 'test disk failure'); END");
    assert.throws(()=>t.hub.sendMessage(task.id,'must not vanish'),/test disk failure/);
    assert.equal(t.store.listEvents(task.id).length,count);
  }finally{t.cleanup();}
});

test('an offline answer resolves the known question and an offline reset waits for the surviving session',()=>{
  const t=setup();try{
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex first`);t.exchange();t.exchange();
    const sid=t.starts[0].sessionId;
    t.starts[0].emit({type:'approval_request',sessionId:sid,approvalId:'question-id',toolName:'AskUserQuestion',input:{questions:[{question:'Which?',options:[]}]}});
    t.exchange();t.store.database.prepare('UPDATE remote_runner SET last_seen=NULL').run();
    const receipt:{answered?:boolean}={};t.hub.sendMessage(task.id,'my answer',false,receipt);
    assert.equal(receipt.answered,true);assert.equal(t.store.queued().length,0);
    assert.equal(t.store.getApproval('question-id')!.status,'allowed');
    t.hub.resetContext(task.id,'new context');assert.equal(t.store.queued().length,1);
    assert.equal(t.store.latestSession(task.id)!.id,sid);
    t.exchange();t.exchange();t.finish();t.exchange();
    assert.equal(t.starts.length,2);assert.notEqual(t.starts[1].sessionId,sid);
    assert.equal(t.store.latestSession(task.id)!.runner_id,t.registered.runner.id);
  }finally{t.cleanup();}
});

test('a reply before the pending remote start is received queues behind that first turn',()=>{
  const t=setup();try{
    t.exchange();
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex first`);
    t.hub.sendMessage(task.id,'immediate-follow-up');
    assert.equal(t.store.queued({taskId:task.id}).length,1);
    t.exchange();t.exchange();
    assert.equal(t.starts.length,1);assert.equal(t.sent.length,0);
    t.finish();t.exchange();
    assert.deepEqual(t.sent,['immediate-follow-up']);assert.equal(t.starts.length,1);
  }finally{t.cleanup();}
});

test('a queued remote follow-up does not become uncertain on an unrelated runner event', async () => {
  const t=setup();
  try {
    t.exchange();
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex start`);
    const start=t.exchange().commands[0].value;
    assert.ok(start.type==='start');
    t.finish();t.exchange();
    const project=t.hub.createProject('local',t.dir);
    const target=t.hub.createTask(project.id,'target','test','default','codex');
    const {signRequest,toolFields}=await import('../../hub/src/request-proof.ts');
    const args={session_id:'engine-1',to:target.id,question:'질문'};
    const r=t.hub.requests.request({sessionId:args.session_id,to:args.to,text:args.question,
      resumeProof:signRequest(start.requestCredential,toolFields('desk_request',args))});
    t.hub.resolveApproval(r.approval_id!,false);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(t.hub.requests.resumeState(r.id),'sent');
    t.journal.emit({type:'event',sessionId:start.sessionId,event:{kind:'assistant',text:'이전 작업의 기록'}});
    const delivery=t.exchange().commands.filter(c=>c.value.type==='send' && c.value.requestInputId===r.id);
    assert.equal(delivery.length,1);
    assert.equal(t.hub.requests.resumeState(r.id),'sent');
    assert.ok(!t.store.listEvents(task.id).some(e=>(e.payload as StatusPayload).state==='warning'));
    t.exchange();
    assert.equal(t.hub.requests.resumeState(r.id),'received');
  } finally {t.agent.runner.shutdown();t.cleanup();}
});


test('a remote asker goes on past its waiting send card, which is then sent once', async () => {
  const t=setup();
  try {
    t.exchange();
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex start`);
    const start=t.exchange().commands[0].value;
    assert.ok(start.type==='start');
    t.exchange();
    const project=t.hub.createProject('local',t.dir);
    const {signRequest,toolFields}=await import('../../hub/src/request-proof.ts');
    const [first,second]=['하나','둘'].map(question=>{
      const args={session_id:'engine-1',to:t.hub.createTask(project.id,question,'test','default','codex').id,question};
      return t.hub.requests.request({sessionId:args.session_id,to:args.to,text:question,
        resumeProof:signRequest(start.requestCredential,toolFields('desk_request',args))});
    });
    t.finish();t.exchange();
    t.hub.sendMessage(task.id,'기다리지 않을 글');
    t.exchange();t.exchange();
    assert.deepEqual(t.sent,['기다리지 않을 글']);
    t.hub.resolveApproval(first.approval_id!,false);
    t.finish();t.exchange();
    await new Promise(resolve=>setImmediate(resolve));
    t.exchange();t.exchange();
    assert.equal(t.hub.requests.resumeState(first.id),'received');
    assert.equal(t.sent.length,2);
    t.finish();t.exchange();
    assert.equal(t.store.getTask(task.id)?.status,'waiting');
    assert.equal(t.store.getApproval(second.approval_id!)?.status,'pending');
    const to=second.to_session_id,sends=()=>t.localSent.filter(c=>(c.type==='send'||c.type==='start')&&c.sessionId===to).length,before=sends();
    t.hub.resolveApproval(second.approval_id!,true);
    t.exchange();
    assert.equal(t.store.getTask(task.id)?.status,'done');
    assert.ok(['running','queued'].includes(t.store.getRequest(second.id)!.status));
    assert.ok(sends()-before<=1);
  } finally {t.cleanup();}
});

test('approval receipt uses the legacy event envelope and cannot block later remote output',()=>{
 const t=setup();
 try {
  t.exchange();
  const task=t.hub.compose(`@compat:moohnam@ws20:${t.dir} #codex fixture`);
  t.exchange();t.exchange();
  const start=t.starts[0],sessionId=start.sessionId;
  start.emit({type:'approval_request',sessionId,approvalId:'compat-approval',toolName:'fixture',input:{}});
  t.exchange();t.hub.resolveApproval('compat-approval',true);t.exchange();
  start.emit({type:'busy',sessionId,busy:false});
  const input=t.request();
  const receipt=input.events.find(e=>e.value.type==='event'&&e.value.event.kind==='status'&&e.value.event.detail?.phase==='approval_resolved');
  assert.ok(receipt);
  assert.equal(receipt.value.type,'event');
  if(receipt.value.type!=='event'||receipt.value.event.kind!=='status')throw Error('missing receipt');
  // 164d38a accepts generic status events; unknown request_receipt phases are ignored.
  assert.equal(receipt.value.event.state,'request_receipt');
  assert.equal(receipt.value.event.detail?.id,undefined,'must not reuse agent-request receipt IDs');
  assert.equal(receipt.value.event.detail?.approvalId,'compat-approval');
  const busy=input.events.find(e=>e.seq>receipt.seq&&e.value.type==='busy');assert.ok(busy);
  const reply=t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,input));
  assert.equal(reply.eventAck,input.events.at(-1)!.seq);
  const duplicate=t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,input));
  assert.equal(duplicate.eventAck,reply.eventAck);
  assert.equal(t.store.getTask(task.id)?.status,'done');
  assert.equal(t.store.approvalDelivery('compat-approval',sessionId),undefined);
  assert.equal(t.store.listEvents(task.id).filter(e=>e.kind==='status'&&(e.payload as StatusPayload).state==='request_receipt').length,0);
 }finally{t.cleanup();}
});

test('invalid subagent optional fields cannot poison remote journal delivery; replayed source steps deduplicate',()=>{
  const t=setup();try{
    t.exchange();
    const task=t.hub.compose(`@fixture:moohnam@ws20:${t.dir} #codex start`);
    t.exchange();t.exchange();
    const opts=t.starts[0],sessionId=opts.sessionId;
    assert.equal(opts.subagents,true);
    opts.emit({type:'subagent',sessionId,subagent:{id:'a',type:'local_agent',description:'child',status:'running',summary:{bad:true}}} as any);
    opts.emit({type:'subagent',sessionId,subagent:{id:'a',type:'local_agent',description:'child',status:'running',background:true}});
    const event={kind:'assistant' as const,text:'native child answer',sourceId:'turn/item/text'};
    opts.emit({type:'subagent_event',sessionId,subagentId:'a',event});
    opts.emit({type:'subagent_event',sessionId,subagentId:'a',event});
    opts.emit({type:'busy',sessionId,busy:false});
    const input=t.request();const reply=t.exchange();
    assert.equal(reply.eventAck,input.events.at(-1)!.seq);
    assert.equal(t.journal.events().length,0);
    assert.equal(t.store.getTask(task.id)?.status,'done');
    assert.equal(t.hub.subagents.events(task.id,sessionId,'a').events.length,1);
    assert.equal(t.store.listEvents(task.id).some(e=>(e.payload as any).text==='native child answer'),false,'child details never enter parent feed');
    t.exchange();assert.equal(t.hub.subagents.events(task.id,sessionId,'a').events.length,1);
  }finally{t.cleanup();}
});

test('managed remote resume restores only the same session original subagent tool links',()=>{
  const t=setup();try{
    t.exchange();
    t.hub.compose(`@fixture:moohnam@ws20:${t.dir} #codex start`);t.exchange();t.exchange();
    const {sessionId,emit}=t.starts[0];
    emit({type:'subagent',sessionId,subagent:{id:'child',type:'local_agent',description:'child',status:'completed',toolUseId:'original-call'}});
    t.exchange();
    t.agent.runner.handle({type:'close',sessionId});t.exchange();
    t.hub.remotes.handle({type:'start',sessionId,engine:'codex',cwd:`moohnam@ws20:${t.dir}`,prompt:'followup',resume:'engine-1',permissionMode:'auto'});
    t.exchange();t.exchange();
    assert.deepEqual(t.starts[1].subagentLinks?.map(({id,toolUseId})=>({id,toolUseId})),[{id:'child',toolUseId:'original-call'}]);
    assert.equal(t.starts[1].subagentLinks?.[0].info?.status,'completed');
    t.agent.runner.handle({type:'close',sessionId});t.exchange();
    t.hub.remotes.handle({type:'start',sessionId,engine:'codex',cwd:`moohnam@ws20:${t.dir}`,prompt:'fork',resume:'engine-1',fork:true,permissionMode:'auto'});
    t.exchange();t.exchange();
    assert.equal(t.starts[2].subagentLinks,undefined,'a fork must not adopt the old child ownership');
  }finally{t.cleanup();}
});


test('remote journal replays a corrected input boundary once across a lost exchange reply', () => {
  const t=setup();
  try {
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex initial`);
    t.exchange();t.exchange();
    const session=t.store.latestSession(task.id)!;
    t.hub.sendMessage(task.id,'next #now');
    const input=t.store.lastEventOf(task.id,'user')!;
    const command=t.exchange().commands.find(c=>c.value.type==='send')!.value;
    assert.equal(command.type,'send');
    if(command.type!=='send')throw new Error('missing send');
    assert.equal(command.inputEventId,input.id);
    assert.equal((input.payload as {continues_turn:boolean}).continues_turn,true);
    t.starts.at(-1)!.emit({type:'busy',sessionId:session.id,busy:true,inputEventId:input.id});
    t.finish();
    const request=t.request();
    const first=t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,request));
    assert.equal(t.hub.taskView(t.store.getTask(task.id)!).last_turn_input_id,input.id);
    const second=t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,request));
    assert.equal(second.eventAck,first.eventAck);
    assert.equal(t.hub.taskView(t.store.getTask(task.id)!).last_turn_input_id,input.id);
    assert.equal((t.store.lastEventOf(task.id,'user')!.payload as {continues_turn:boolean}).continues_turn,false);
  } finally {t.cleanup();}
});


test('invalid optional turn IDs cannot block valid remote state or later output',()=>{
 const t=setup();try{
  const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex initial`);t.exchange();t.exchange();
  const session=t.store.latestSession(task.id)!;
  const boundary=t.hub.taskView(t.store.getTask(task.id)!).last_turn_input_id;
  for(const busy of [true,false])for(const inputEventId of [0,-1,'bad',null,1.5])
   t.starts.at(-1)!.emit({type:'busy',sessionId:session.id,busy,inputEventId} as unknown as RunnerToHub);
  t.starts.at(-1)!.emit({type:'event',sessionId:session.id,event:{kind:'assistant',text:'after invalid metadata'}});
  const input=t.request();const reply=t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,input));
  assert.equal(reply.eventAck,input.events.at(-1)!.seq);
  assert.equal((t.store.lastEventOf(task.id,'assistant')!.payload as {text:string}).text,'after invalid metadata');
  assert.equal(t.hub.taskView(t.store.getTask(task.id)!).last_turn_input_id,boundary);
  assert.equal(t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,input)).eventAck,reply.eventAck);
 }finally{t.cleanup();}
});


test('unsent mode commands coalesce per session while offered retries remain immutable',()=>{
 const t=setup();
 try {
  const a=t.hub.compose(`@a:moohnam@ws20:${t.dir}/a #codex 시작`);
  const b=t.hub.compose(`@b:moohnam@ws20:${t.dir}/b #codex 시작`);
  const sid=t.store.latestSession(a.id)!.id;
  const bid=t.store.latestSession(b.id)!.id;
  const modes=(id:string)=>t.store.database.prepare("SELECT seq,payload FROM remote_command WHERE session_id=? AND kind='set_mode' ORDER BY seq").all(id) as {seq:number,payload:string}[];
  for(let i=0;i<10;i++)t.hub.sendMessage(a.id,'#auto');
  assert.equal(modes(sid).length,1);
  t.hub.sendMessage(b.id,'#ask');
  t.hub.sendMessage(a.id,'#auto #ask');
  assert.equal(modes(sid).length,1);
  assert.equal(JSON.parse(modes(sid)[0].payload).permissionMode,'default');
  assert.equal(modes(bid).length,1);
  // Offer a batch but drop the response/ACK. Its old payload must remain byte-for-byte replayable.
  const reply=t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,t.request()));
  const offered=modes(sid)[0];
  assert.ok(reply.commands.some(c=>c.seq===offered.seq));
  t.hub.sendMessage(a.id,'#auto');t.hub.sendMessage(a.id,'#ask');t.hub.sendMessage(a.id,'#auto');
  assert.equal(modes(sid).length,2);
  assert.deepEqual(modes(sid)[0],offered);
  assert.equal(JSON.parse(modes(sid)[1].payload).permissionMode,'auto');
  // Acknowledging delivery allows a later explicit retry to remain a new command.
  const ack=reply.commands.at(-1)!.seq;
  t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,{...t.request(),commandAck:ack}));
  const retry=modes(sid)[0];
  t.hub.sendMessage(a.id,'#auto');
  assert.equal(modes(sid).length,2);
  assert.deepEqual(modes(sid)[0],retry);
 }finally{t.cleanup();}
});


test('mode coalescing preserves a mode needed by an intervening execution command',()=>{
 const t=setup();
 try {
  const task=t.hub.compose(`@ordered:moohnam@ws20:${t.dir}/ordered #codex 시작`);
  const sid=t.store.latestSession(task.id)!.id;
  const mode=(permissionMode:'auto'|'default')=>t.hub.atomic(()=>t.hub.remotes.handle({type:'set_mode',sessionId:sid,permissionMode}));
  mode('auto');
  t.hub.atomic(()=>t.hub.remotes.handle({type:'send',sessionId:sid,text:'A',steer:false}));
  mode('auto');mode('default');
  const commands=t.store.database.prepare('SELECT payload FROM remote_command WHERE session_id=? ORDER BY seq').all(sid).map(r=>JSON.parse(r.payload as string));
  assert.deepEqual(commands.slice(1).map(c=>c.type==='set_mode'?c.permissionMode:c.type),['auto','send','default']);

 }finally{t.cleanup();}
});
test('profile metadata commands reach remote runners without an engine session and cannot cross runners',async()=>{
 const t=setup();
 try{
  const id=t.registered.runner.id;
  const exchange=()=>{
   const input={...t.request(),accountProfiles:true as const};
   const reply=t.hub.atomic(()=>t.hub.remotes.exchange(id,input));
   t.journal.acknowledge(reply.eventAck,input.events.at(-1)?.seq??t.journal.eventAck);
   t.journal.receive(reply.commands);t.agent.pump();
  };
  assert.throws(()=>t.hub.remotes.profileOperation(id,{action:'list'}));
  exchange();
  const {requestId}=t.hub.remotes.profileOperation(id,{action:'list'});
  t.hub.remotes.acceptProfiles({requestId,error:'wrong runner'},'other');
  assert.equal('pending' in t.hub.remotes.profileResult(requestId),true);
  exchange();await new Promise(r=>setTimeout(r,5));exchange();
  const report=t.hub.remotes.profileResult(requestId);
  assert('view' in report && Array.isArray(report.view?.profiles));assert.equal(t.starts.length,0);
 }finally{t.cleanup();}
});

for(const offered of [false,true])test(`losing profile support rejects ${offered?'offered':'unoffered'} metadata without blocking ordinary work`,()=>{
 const t=setup();try{
  const id=t.registered.runner.id;
  const exchange=(accountProfiles?:true)=>t.hub.atomic(()=>t.hub.remotes.exchange(id,{...t.request(),modelCatalogs:{},connectorMcp:true,instructions:true,accountProfiles}));
  exchange(true);
  const {requestId}=t.hub.remotes.profileOperation(id,{action:'list'});
  const previous=offered?exchange(true).commands[0]:undefined;
  const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex unaffected`);
  const reply=exchange();
  assert.equal(reply.commands.some(c=>c.value.type==='account_profiles'),false,'an old runner must never receive the unknown command');
  const report=t.hub.remotes.profileResult(requestId);
  assert('error' in report);assert.match(report.error??'',/지원하지/);
  if(offered){
   assert.match(report.error??'',/실행 여부/);
   assert.ok(reply.commands.some(c=>c.value.type==='close'&&c.seq>previous!.seq));
  }else assert.doesNotMatch(report.error??'',/실행 여부/);
  t.journal.receive(reply.commands);t.agent.pump();
  assert.equal(t.starts.length,1);assert.equal(t.starts[0].sessionId,t.store.latestSession(task.id)!.id);
  assert.equal(t.journal.commandAck,reply.commands.at(-1)!.seq);
  assert.deepEqual(exchange(true).commands,[],'an upgrade cannot replay the discarded account operation');
 }finally{t.cleanup();}
});

test('an older profile-capable runner can take ordinary work after a pending auto-switch setting',()=>{
 const t=setup();
 try {
  const id=t.registered.runner.id;
  const exchange=(autoSwitch?:true)=>t.hub.atomic(()=>t.hub.remotes.exchange(id,{
    ...t.request(),accountProfiles:true,accountAutoSwitch:autoSwitch,
    modelCatalogs:{},instructions:true,connectorMcp:true,skillSnapshot:true
  }));
  exchange(true);
  const {requestId}=t.hub.remotes.profileOperation(id,{action:'autoSwitch',enabled:true});
  const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex unaffected`);
  const reply=exchange();
  assert(!reply.commands.some(c=>c.value.type==='account_profiles'),'older parser cannot consume autoSwitch');
  assert(reply.commands.some(c=>c.value.type==='start' && c.value.sessionId===t.store.latestSession(task.id)?.id));
  t.journal.receive(reply.commands);t.agent.pump();
  assert.deepEqual(t.starts.map(start=>start.sessionId),[t.store.latestSession(task.id)?.id]);
  const result=t.hub.remotes.profileResult(requestId);
  assert('error' in result);assert.match(result.error??'',/자동 전환/);
  assert.throws(()=>t.hub.remotes.profileOperation(id,{action:'autoSwitch',enabled:false}),/자동 전환/);
 }finally{t.cleanup();}
});

test('remote AGY steering checks the connected runner and preserves ordinary sends after a downgrade',()=>{
  const t=setup();
  try {
    const task=t.hub.compose(`@remote:ws20:${t.dir} #agy initial`);
    t.exchange();t.exchange();
    assert.throws(()=>t.hub.sendMessage(task.id,'immediate #now'),/AGY 현재 턴/);
    const id=t.registered.runner.id;
    t.hub.atomic(()=>t.hub.remotes.exchange(id,{...t.request(),agySteering:true}));
    t.hub.sendMessage(task.id,'immediate #now');
    const sessionId=t.store.latestSession(task.id)!.id;
    t.hub.remotes.handle({type:'send',sessionId,text:'ordinary'});
    const reply=t.exchange();
    assert.deepEqual(reply.commands.filter(c=>c.value.type==='send').map(c=>c.value.type==='send'&&c.value.text),['ordinary']);
  } finally {t.cleanup();}
});


for(const offered of [false,true])test(`AGY forks recheck capability after downgrade (${offered?'offered':'unoffered'})`,()=>{
  const t=setup();
  try {
    const parent=t.hub.compose(`@remote:ws20:${t.dir} #agy initial`);
    t.exchange();t.exchange();
    const id=t.registered.runner.id;
    const exchange=(agyFork?:true)=>t.hub.atomic(()=>t.hub.remotes.exchange(id,{...t.request(),engines:['codex','agy'],agyFork}));
    const tasks=t.store.listTasks().length,pending=t.hub.remotes.pendingFor(t.store.latestSession(parent.id)!.id);
    assert.throws(()=>t.hub.sendMessage(parent.id,'#fork child'),/AGY.*#fork.*업데이트/);
    assert.equal(t.store.listTasks().length,tasks);
    assert.equal(t.hub.remotes.pendingFor(t.store.latestSession(parent.id)!.id),pending);
    exchange(true);
    const child=t.hub.sendMessage(parent.id,'#fork child');
    const sessionId=t.store.latestSession(child)!.id;
    const prior=offered?exchange(true).commands.find(c=>c.value.type!=='auth'&&c.value.sessionId===sessionId):undefined;
    if(offered){assert.equal(prior?.value.type,'start');assert.equal(prior?.value.type==='start'&&prior.value.fork,true);}
    const ordinary=t.hub.compose(`@ordinary:ws20:${t.dir}/ordinary #agy ordinary`);
    const reply=exchange();
    assert.equal(reply.commands.some(c=>c.value.type!=='auth'&&c.value.sessionId===sessionId),false);
    assert.ok(reply.commands.some(c=>c.value.type==='start'&&c.value.sessionId===t.store.latestSession(ordinary.id)!.id));
    assert.equal(t.hub.remotes.pendingFor(sessionId),0);
    const rejection=t.store.listEvents(child).find(e=>JSON.stringify(e.payload).includes('대화 복제(#fork)'));
    assert.ok(rejection);
    assert.equal(JSON.stringify(rejection.payload).includes('실행 여부'),offered);
    if(offered)assert.ok(reply.commands.some(c=>c.value.type==='close'&&c.seq>prior!.seq));
    assert.equal(exchange(true).commands.some(c=>c.value.type!=='auth'&&c.value.sessionId===sessionId),false,'an upgrade cannot replay a rejected fork');
  } finally {t.cleanup();}
});

test('remote replies wake successful polls, batch bursts and preserve journal order', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const journal = new RemoteJournal(':memory:');
  t.after(() => journal.close());
  const reply = () => journal.emit({type:'event',sessionId:'s',event:{kind:'assistant',text:'답변'}});
  let polls = 0;
  const wait = () => journal.waitForPoll(journal.eventAck,1000).then(()=>++polls);
  const first = wait();
  journal.emit({type:'busy',sessionId:'s',busy:true});
  t.mock.timers.tick(600);
  await Promise.resolve();
  assert.equal(polls,0);
  reply();
  t.mock.timers.tick(49);
  reply();
  await Promise.resolve();
  assert.equal(polls,0);
  t.mock.timers.tick(1);
  await first;
  assert.deepEqual(journal.events().map(e=>e.seq),[1,2,3]);
  reply(); // arrives while sending the first three
  journal.acknowledge(3,3);
  const second = wait();
  t.mock.timers.tick(50);
  await second;
  journal.acknowledge(4,4);
  const idle = wait();
  t.mock.timers.tick(999);
  await Promise.resolve();
  assert.equal(polls,2);
  t.mock.timers.tick(1);
  await idle;
});

test('skill delivery uses the selected snapshot on remote start and follow-up',()=>{
  const t=setup();
  try {
    const save=(mode:string,body:string)=>t.skills.writeFile('parent','SKILL.md',
      `---\nname: parent\ndescription: fixture\ndesk-delivery: ${mode}\n---\n${body}`);
    save('auto','initial instructions');
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex before #parent start`);
    save('inline','follow #child if needed');
    t.exchange();t.exchange();
    assert.equal(t.starts[0].prompt,'before "initial instructions" start');
    assert.equal(t.starts[0].skills,undefined);
    t.hub.sendMessage(task.id,'#parent second');
    save('file','replaced');
    t.finish();t.exchange();t.exchange();
    assert.match(t.sent[0],/follow #child if needed/);
    assert.doesNotMatch(t.sent[0],/replaced|child fixture|desk-delivery:/);
    assert.ok(t.sent[0].endsWith('second'));
  } finally {t.cleanup();}
});

test('a reply written while the remote hub is away keeps one place; what was offered never changes',()=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-remote-reply-')),path=join(dir,'runner.db');
  let journal=new RemoteJournal(path);
  try {
    const say=(text:string,revision:number,more={},sessionId='s')=>journal.emit({type:'event',sessionId,event:{kind:'assistant',text,streamId:'44444444-4444-4444-8444-444444444444',revision,...more}});
    const held=()=>journal.events().map(e=>[e.seq,e.value.type==='event'&&e.value.event.kind==='assistant'?e.value.event.text:e.value.type]);
    say('하나',1);journal.emit({type:'busy',sessionId:'s',busy:true});say('다른 세션',1,{},'other');say('하나 둘',2);
    assert.deepEqual(held(),[[1,'하나 둘'],[2,'busy'],[3,'다른 세션']]);
    // That exchange may have reached the hub although its answer was lost.
    say('셋',3);say('넷',4);
    journal.emit({type:'busy',sessionId:'s',busy:false});say('전체',5,{streamComplete:true});
    assert.deepEqual(held(),[[1,'하나 둘'],[2,'busy'],[3,'다른 세션'],[4,'전체'],[5,'busy']]);
    assert.equal(journal.lastEvent,5,'no sequence is skipped: the hub refuses a gap');
    journal.close();journal=new RemoteJournal(path);
    say('재시작 뒤',2,{},'other');
    assert.deepEqual(held().slice(2),[[3,'다른 세션'],[4,'전체'],[5,'busy'],[6,'재시작 뒤']]);
    journal.acknowledge(6,6);assert.deepEqual(held(),[]);
  } finally {journal.close();rmSync(dir,{recursive:true,force:true});}
});

test('what a running command prints while the remote hub is away keeps one place, before how it ended',()=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-remote-command-')),journal=new RemoteJournal(join(dir,'runner.db'));
  try {
    const say=(id:string,status:'running'|'completed',output?:string,type='local_bash')=>journal.emit({type:'subagent',sessionId:'s',subagent:{id,type,description:id,status,background:true,toolUseId:'call-'+id,output}});
    const held=()=>journal.events().map(e=>e.value.type==='subagent'?[e.value.subagent.id,e.value.subagent.status,e.value.subagent.output]:e.value.type);
    say('a','running');say('a','running','1');say('b','running','x');say('a','running','2');say('a','running','3');say('a','completed','4');
    assert.deepEqual(held(),[['a','running',undefined],['a','running','3'],['b','running','x'],['a','completed','4']]);
    say('b','running','y');say('b','running','z');
    assert.deepEqual(held().slice(3),[['a','completed','4'],['b','running','z']],'what was offered never changes');
    say('agent','running','p','local_agent');say('agent','running','q','local_agent');assert.equal(held().length,7,'only commands');
    journal.acknowledge(7,7);say('b','running','later');assert.deepEqual(held(),[['b','running','later']]);
  } finally {journal.close();rmSync(dir,{recursive:true,force:true});}
});

test('a remote reply cut short by lost exchanges reaches the hub whole and once',()=>{
  const t=setup();
  try {
    const task=t.hub.compose(`@remote:moohnam@ws20:${t.dir} #codex 시작`),session=t.store.latestSession(task.id)!.id;
    t.exchange();t.exchange();
    const say=(text:string,revision:number,more={})=>t.starts[0].emit({type:'event',sessionId:session,event:{kind:'assistant',text,streamId:'44444444-4444-4444-8444-444444444444',revision,...more}});
    say('하나',1);t.request();say('하나 둘',2);say('하나 둘 셋',3);
    const input=t.request();t.hub.atomic(()=>t.hub.remotes.exchange(t.registered.runner.id,input)); // The answer is lost.
    say('하나 둘 셋 넷',4);say('전체',5,{streamComplete:true});
    t.exchange();t.exchange();
    assert.deepEqual(t.store.listEvents(task.id).filter(e=>e.kind==='assistant').map(e=>e.payload),
      [{kind:'assistant',text:'전체',streamId:'44444444-4444-4444-8444-444444444444',revision:5,streamComplete:true}]);
  } finally {t.cleanup();}
});
