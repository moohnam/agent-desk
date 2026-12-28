import { mergeEvents, mergeTaskEvents } from '../../web/src/posts.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api } from '../../web/src/api.ts';
import { reportNoteChange, visibleNoteEvents } from '../../web/src/noteEvents.ts';
import { compareEvents, composeSource, discoverSources, endedSources, eventId, getPeers, requestOrigin, sharedSource, sourceConnected, legacyTaskId, mapEvent, mapMessage, mapState, scopeId, sourceFilter, splitId } from '../../web/src/federation.ts';
import type { DeskState, HubEvent } from '../../web/src/types.ts';

const event=(id:number,ts='2026-11-10T00:00:00.000Z'):HubEvent=>({id,ts,task_id:'task',session_id:'session',kind:'assistant',payload:{text:'hello'}});
const state=():DeskState=>({projects:[{id:'project',name:'same',root_path:'/tmp/project',created_at:''}],tasks:[{id:'task',project_id:'project',seq:1,title:'task',status:'done',checkpoint_md:null,created_by:'me',created_at:'',updated_at:'',project_name:'same',engine:'claude',permission_mode:'default',model:null,effort:null,live:false,source:'app',last_event:event(1),pending_approvals:1,pending_questions:1,pending_ask:{event_id:1,text:'ask',ts:''},queued:[{id:'queue',text:'later',created_at:''}],background:[]}],approvals:[{id:'approval',task_id:'task',session_id:'session',status:'pending',tool_name:'Bash',input:{},created_at:''}],questions:[{id:'question',task_id:'task',session_id:'session',status:'pending',text:'?',answer:null,created_at:'',answered_at:null}],runner:{connected:true}});

test('source identities isolate tasks, events, approvals, questions and queues without changing local IDs',()=>{
 const input=state();input.tasks[0].runner_id='runner';input.tasks[0].runner_label='person@worker';
 const a=mapState('a',1,input),b=mapState('b',2,input);
 assert.notEqual(a.tasks[0].id,b.tasks[0].id);assert.notEqual(a.tasks[0].last_event!.id,b.tasks[0].last_event!.id);
 assert.equal(a.tasks[0].runner_id,scopeId('a','runner'));assert.equal(a.tasks[0].runner_label,'person@worker');
 assert.equal(a.tasks[0].pending_ask!.event_id,eventId(1,1));assert.equal(a.tasks[0].queued[0].id,scopeId('a','queue'));
 assert.equal(a.approvals[0].task_id,a.tasks[0].id);assert.equal(a.questions[0].id,scopeId('a','question'));
 const e=mapEvent('a',1,{...event(1),kind:'approval',payload:{approvalId:'approval',answers:'question'}});
 assert.equal(e.payload.approvalId,a.approvals[0].id);assert.equal(e.payload.answers,a.questions[0].id);
 assert.equal(mapMessage('a',1,{type:'runner',connected:false}),null);
 assert.deepEqual(splitId(a.tasks[0].id),['a','task']);assert.deepEqual(splitId('w:a:one\ntwo'),['a','one\ntwo']);assert.equal(mapState('',0,state()).tasks[0].last_event!.id,1);
 assert.equal(sourceFilter('a',{taskIds:['task']}),null);assert.equal(sourceFilter('',{taskIds:[]}),null);
 assert.deepEqual(sourceFilter('b',{taskIds:[a.tasks[0].id,b.tasks[0].id],q:'find'}),{taskIds:['task'],q:'find'});
 assert.throws(()=>composeSource('@same hello',[...state().projects,...a.projects]),/여러 작업공간/);
 assert.equal(composeSource('@same hello',a.projects),'a');assert.equal(composeSource('#claude @same hello',a.projects),'a');assert.equal(composeSource('@same hello',a.projects,''),'');
});

test('renaming a shared task routes to its source and scopes the returned task', async () => {
 const original=globalThis.fetch;
 const source='rename-source', id=scopeId(source,'task');
 const requests:{path:string;method:string;body:any;operation:string|null}[]=[];
 globalThis.fetch=async(input,init)=>{
   const path=String(input);
   if(path.startsWith('/api/workspaces?'))return Response.json([{id:source,view_index:3,name:'workspace',url:'',workspace_id:'uuid',pending:0}]);
   requests.push({path,method:init?.method??'GET',body:JSON.parse(String(init?.body)),operation:new Headers(init?.headers).get('x-desk-operation-id')});
   return Response.json({...state().tasks[0],title:'새 제목',title_revision:1});
 };
 try {
   const updated=await api.renameTask(id,'새 제목');
   assert.equal(updated.id,id);
   assert.equal(updated.project_id,scopeId(source,'project'));
   assert.equal(updated.title,'새 제목');
   assert.equal(updated.title_revision,1);
   assert.deepEqual(requests.map(r=>[r.path,r.method,r.body.title]),[[`/api/workspaces/${source}/tasks/task`,'PATCH','새 제목']]);
   assert.ok(requests[0].operation,'shared writes use a stable operation ID');
 }finally{globalThis.fetch=original;}
});

test('task moves stay in their workspace and map the returned task without changing execution context', async () => {
 const original=globalThis.fetch,source='move-source';
 const requests:{path:string;body:any;operation:string|null}[]=[];
 globalThis.fetch=async(input,init)=>{
  const path=String(input);
  if(path.startsWith('/api/workspaces?'))return Response.json([{id:source,view_index:32,name:'workspace'}]);
  requests.push({path,body:JSON.parse(String(init?.body)),operation:new Headers(init?.headers).get('x-desk-operation-id')});
  return Response.json({...state().tasks[0],project_id:'destination',project_name:'destination',seq:7,cwd:'worker:/original'});
 };
 try {
  await discoverSources(true);
  const moved=await api.moveTask(scopeId(source,'task'),scopeId(source,'destination'));
  assert.equal(moved.id,scopeId(source,'task'));
  assert.equal(moved.project_id,scopeId(source,'destination'));
  assert.equal(moved.cwd,'worker:/original');
  assert.equal(moved.queued[0].id,scopeId(source,'queue'));
  assert.deepEqual(requests.map(r=>[r.path,r.body]),[[`/api/workspaces/${source}/tasks/task/move`,{project_id:'destination'}]]);
  assert.ok(requests[0].operation);
  assert.throws(()=>api.moveTask(scopeId(source,'task'),'local-project'),/같은 작업공간/);
  assert.throws(()=>api.moveTask('local-task',scopeId(source,'destination')),/같은 작업공간/);
  assert.throws(()=>api.moveTask(scopeId(source,'task'),scopeId('other','destination')),/같은 작업공간/);
  assert.equal(requests.length,1);
 }finally{globalThis.fetch=original;}
});

test('shared note edits preserve the newest snapshot during a stale history read and deletion', async () => {
 const source = 'note-source';
 const index = 31;
 const taskId = scopeId(source, 'task');
 const original = { ...event(19), kind: 'user' as const, payload: { text: 'before #now', revision: 0 } };
 const edited = { ...original, payload: { text: 'after #slack', revision: 1 } };
 const [entered, started] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
 const restoreFetch = globalThis.fetch;
 const writes: string[] = [];
 globalThis.fetch = async (input, init) => {
   const path = String(input);
   if (path.startsWith('/api/workspaces?')) return Response.json([{ id: source, view_index: index, name: 'workspace' }]);
   if (path.endsWith('/events')) {
     entered.resolve();
     await started.promise;
     return Response.json({ events: [original], more: false });
   }
   writes.push(path);
   return Response.json(init?.method === 'PATCH' ? edited : { ok: true });
 };
 try {
   await discoverSources(true);
   const pending = api.events(taskId);
   await entered.promise;
   await api.editNote(taskId, eventId(index, original.id), edited.payload.text);
   started.resolve();
   const page = await pending;
   assert.deepEqual(page.events, [mapEvent(source, index, edited)]);
   const scopedEventId = eventId(index, original.id);
   assert.equal(await api.cutNote(taskId, scopedEventId, 1, async () => false), false);
   assert.equal(writes.length, 1);
   assert.equal(await api.cutNote(taskId, scopedEventId, 1, async () => true), true);
   const delayed = mapMessage(source, index, { type: 'event_updated', event: edited });
   assert.equal(delayed?.type, 'event_updated');
   if (delayed?.type === 'event_updated') reportNoteChange(delayed);
   assert.deepEqual(visibleNoteEvents(page.events), []);
   assert.deepEqual(visibleNoteEvents([original]), [original], 'the local event ID is independent');
   const notePath = `/api/workspaces/${source}/tasks/task/notes/${original.id}`;
   assert.deepEqual(writes, [notePath, `${notePath}/cut`]);
 } finally {
   started.resolve();
   globalThis.fetch = restoreFetch;
 }
});

test('migrated remote records appear once, old task links resolve, and offline snapshots respect removal',async()=>{
 const original=globalThis.fetch;
 const source='remote-runner', task='moved-task', project='moved-project';
 const row={id:source,view_index:4,name:'remote',url:'',workspace_id:'uuid',pending:0,
   legacy_task_ids:[task],legacy_project_ids:[project],legacy_approval_ids:[],legacy_question_ids:[]};
 let offline=false;
 const calls:string[]=[];
 globalThis.fetch=async(input)=>{
   const path=String(input),url=new URL(path,'http://desk');calls.push(path);
   if(path.startsWith('/api/workspaces?'))return Response.json([row]);
   const remote=url.pathname.startsWith(`/api/workspaces/${source}/`);
   const route=url.pathname.replace(remote?`/api/workspaces/${source}`:'/api','');
   if(remote&&offline)throw Error('offline');
   if(route==='/state') {
     if(!remote)return Response.json({...state(),projects:[],tasks:[],approvals:[],questions:[]});
     const value=state();value.projects[0].id=project;value.tasks[0].id=task;value.tasks[0].project_id=project;
     value.tasks[0].last_event={...event(11),task_id:task};value.approvals=[];value.questions=[];
     return Response.json(value);
   }
   if(route==='/feed')return Response.json(remote?[{...event(11),task_id:task}]:[]);
   if(route==='/compose')return Response.json({...state().tasks[0],id:task,project_id:project});
   return Response.json({ok:true});
 };
 try {
   await discoverSources(true);
   assert.equal(legacyTaskId(task),scopeId(source,task));
   const first=await api.state();
   assert.deepEqual(first.availableSources?.sort(),['','remote-runner']);
   assert.deepEqual(first.projects.map(p=>p.id),[scopeId(source,project)]);
   assert.deepEqual(first.tasks.map(t=>t.id),[scopeId(source,task)]);
   assert.deepEqual((await api.feed()).map(e=>e.id),[eventId(4,11)]);
   assert.equal((await api.compose('@same hello')).id,scopeId(source,task));
   assert.ok(calls.at(-1)!.startsWith(`/api/workspaces/${source}/compose`));
   await api.send(scopeId(source,task),'hello');
   assert.ok(calls.at(-1)!.startsWith(`/api/workspaces/${source}/tasks/${task}/messages`));
   offline=true;
   const unavailable=await api.state();
   assert.equal(unavailable.tasks[0].runner_connected,false);
   assert.deepEqual(unavailable.availableSources,['']);
   api.remember(source,{type:'removed',taskIds:[scopeId(source,task)],projectIds:[scopeId(source,project)]});
   const removed=await api.state();
   assert.deepEqual(removed.tasks,[]);assert.deepEqual(removed.projects,[]);
 }finally{globalThis.fetch=original;}
});

test('unified API pages equal timestamps without gaps, routes writes and keeps offline SSE updates',async()=>{
 const original=globalThis.fetch;const calls:{path:string;body:any;method:string}[]=[];
 let offline=false;let duringState:(()=>void)|undefined;
 let remoteProjectName='same',remoteProjectDeleted=false;
 let remoteStateGate:Promise<void>|undefined,remoteStateEntered:(()=>void)|undefined;
 const sourceRows=[{id:'a',view_index:1,name:'remote',url:'',workspace_id:'uuid',pending:0}];
 const data=[event(1),event(2),event(3,'2026-11-10T00:00:01.000Z')];
 globalThis.fetch=async(input,init)=>{
   const path=String(input),url=new URL(path,'http://desk');
   const remote=path.startsWith('/api/workspaces/a/');const route=url.pathname.replace(remote?'/api/workspaces/a':'/api','');
   const body=init?.body?JSON.parse(String(init.body)):undefined;
   calls.push({path,body,method:init?.method??'GET'});
   if(path.startsWith('/api/workspaces?'))return Response.json(sourceRows);
   if(remote&&offline)throw Error('offline');
   if(route==='/state'){
     if(remote){duringState?.();if(remoteStateGate){remoteStateEntered?.();await remoteStateGate;}const value=state();value.projects=remoteProjectDeleted?[]:[{...value.projects[0],name:remoteProjectName}];return Response.json(value);}
     return Response.json(state());
   }
   if(route==='/feed'){
     const ts=url.searchParams.get('before_ts')!,id=Number(url.searchParams.get('cursor_id'));
     return Response.json(data.filter(e=>e.ts<ts||e.ts===ts&&e.id<id).slice(-Number(url.searchParams.get('limit'))));
   }
   if(route==='/feed/count')return Response.json({posts:3,tasks:1});
   if(route==='/tasks/task/events')return Response.json({events:[event(1)],more:false});
   if(route==='/tasks/task/messages')return Response.json({task_id:'task',queued_id:'queue'});
   if(route==='/compose')return Response.json(state().tasks[0]);
   return Response.json({ok:true});
 };
 try{
   await discoverSources(true);const s=await api.state();assert.equal(s.tasks.length,2);assert.equal(s.approvals.length,2);
   const found:HubEvent[]=[];let before:HubEvent|undefined;
   for(let i=0;i<4;i++){const page=await api.feed(2,before);found.push(...page);if(!page.length)break;before=page[0];}
   assert.deepEqual(found.map(e=>e.id).sort((a,b)=>a-b),[1,2,3,eventId(1,1),eventId(1,2),eventId(1,3)]);
   assert.deepEqual([...found].sort(compareEvents).map(e=>e.id),[1,2,eventId(1,1),eventId(1,2),3,eventId(1,3)]);
   const start=calls.length;assert.deepEqual(await api.feed(2,undefined,{taskIds:[]}),[]);assert.equal(calls.length,start);
   await api.feed(2,undefined,{taskIds:['w:a:task']});assert.equal(calls.at(-1)!.path.includes('/workspaces/a/feed?'),true);
   await api.events('w:a:task',{before:eventId(1,4),ids:[eventId(1,1)]});assert.match(calls.at(-1)!.path,/ids=1&before=4/);
   assert.deepEqual(await api.send('w:a:task','reply'),{task_id:'w:a:task',queued_id:'w:a:queue'});
   await api.sendQueuedNow('w:a:task','w:a:queue');assert.equal(calls.at(-1)!.path,'/api/workspaces/a/tasks/task/queue/queue/send');
   await api.open('/tmp/report.html','w:a:task');assert.equal(calls.at(-1)!.path,'/api/workspaces/a/open');assert.deepEqual(calls.at(-1)!.body,{href:'/tmp/report.html',task_id:'task'});
   await assert.rejects(api.sendChannel('local-channel',{text:'summarize',project_id:'w:a:project'}),/같은 허브/);
   await api.resolve('w:a:approval',true);assert.equal(calls.at(-1)!.path,'/api/workspaces/a/approvals/approval');
   await api.answer('w:a:question','answer');assert.equal(calls.at(-1)!.path,'/api/workspaces/a/questions/question');
   await api.requestHandoff('w:a:task',{picked:[eventId(1,2)]});assert.deepEqual(calls.at(-1)!.body.picked,[2]);
   assert.throws(()=>api.compose('@same hello'),/여러 작업공간/);
   assert.equal((await api.compose('@same hello','a')).id,'w:a:task');
   remoteProjectName='deleted-shared';await api.state();remoteProjectDeleted=true;
   api.remember('a',{type:'removed',taskIds:[scopeId('a','task')],projectIds:[scopeId('a','project')]});
   await api.compose('@deleted-shared:/tmp/recreated-shared');
   assert.equal(calls.at(-1)!.path,'/api/compose');
   const newTask={...s.tasks[1],id:'w:a:new'};
   duringState=()=>api.remember('a',{type:'task',task:newTask});await api.state();duringState=undefined;offline=true;
   const disconnected=await api.state();assert.ok(disconnected.tasks.some(t=>t.id==='w:a:new'&&t.runner_connected===false));
   assert.ok(!disconnected.projects.some(p=>p.name==='deleted-shared'));
   await api.compose('@deleted-shared:/tmp/recreated-shared');assert.equal(calls.at(-1)!.path,'/api/compose');
   await assert.rejects(api.feed(2,event(3)),/offline/); // Failed paging must remain retryable, not mark the end.
   assert.equal((await api.feed(2)).length,2); // Local feed remains useful.
   offline=false;
   let enterRemote!:()=>void,releaseRemote!:()=>void;
   const entered=new Promise<void>(resolve=>{enterRemote=resolve;});
   remoteStateGate=new Promise<void>(resolve=>{releaseRemote=resolve;});remoteStateEntered=enterRemote;
   const pendingState=api.state();await entered;
   api.remember('',{type:'removed',taskIds:['task'],projectIds:['project']});
   releaseRemote();const afterLocalRemoval=await pendingState;
   remoteStateGate=undefined;remoteStateEntered=undefined;
   assert.ok(!afterLocalRemoval.projects.some(p=>p.id==='project'));
   assert.ok(! (await api.state()).projects.some(p=>p.id==='project'));
 }finally{globalThis.fetch=original;}
});

test('local authority outage preserves known local IDs while a live shared source remains readable',async()=>{
 const original=globalThis.fetch;
 let localFailure=0;
 const sourceRows=[{id:'a',view_index:1,name:'remote',url:'',workspace_id:'uuid',pending:0}];
 globalThis.fetch=async(input)=>{
   const path=String(input),url=new URL(path,'http://desk');
   if(path.startsWith('/api/workspaces?'))return Response.json(sourceRows);
   const remote=url.pathname.startsWith('/api/workspaces/a/');
   const route=url.pathname.replace(remote?'/api/workspaces/a':'/api','');
   if(!remote&&localFailure&&['/state','/feed','/feed/count'].includes(route))
     return Response.json({error:'로컬 작업공간 연결 끊김'},{status:localFailure});
   if(route==='/state')return Response.json(state());
   if(route==='/feed')return Response.json([event(remote?1:2)]);
   if(route==='/feed/count')return Response.json({posts:1,tasks:1});
   return Response.json({ok:true});
 };
 try{
   await discoverSources(true);
   const before=await api.state();
   assert.deepEqual(before.tasks.map(task=>task.id).sort(),['task','w:a:task']);
   localFailure=503;
   const disconnected=await api.state();
   assert.ok(disconnected.unavailableSources?.includes(''));
   assert.deepEqual(disconnected.tasks.map(task=>task.id).sort(),['task','w:a:task']);
   assert.equal(disconnected.tasks.find(task=>task.id==='task')?.runner_connected,false);
   assert.notEqual(disconnected.tasks.find(task=>task.id==='w:a:task')?.runner_connected,false);
   assert.deepEqual((await api.feed()).map(post=>post.id),[eventId(1,1)]);
   assert.deepEqual(await api.feedCount({}),{posts:1,tasks:1});
   for(const status of [401,403]){
     localFailure=status;
     await assert.rejects(api.state(),/로컬 작업공간 연결 끊김/);
     await assert.rejects(api.feed(),/글을 불러오지 못했습니다|로컬 작업공간 연결 끊김/);
     await assert.rejects(api.feedCount({}),/글 수를 불러오지 못했습니다|로컬 작업공간 연결 끊김/);
   }
   localFailure=0;
   const restored=await api.state();
   assert.ok(!restored.unavailableSources?.includes(''));
   assert.deepEqual(restored.tasks.map(task=>task.id).sort(),['task','w:a:task']);
   assert.equal(restored.tasks.find(task=>task.id==='task')?.runner_connected,undefined);
 }finally{globalThis.fetch=original;}
});


test('thread pagination keeps ID order when a disconnected runner reports older timestamps later',()=>{
 const earlier=event(1,'2026-11-10T00:00:01.000Z'),delayed=event(2,'2026-11-09T00:00:00.000Z');
 assert.deepEqual(mergeEvents([],[earlier,delayed]).map(e=>e.id),[2,1]);
 assert.deepEqual(mergeTaskEvents([],[earlier,delayed]).map(e=>e.id),[1,2]);
 assert.deepEqual(mergeTaskEvents([delayed],[earlier]).map(e=>e.id),[1,2]);
});

test('a failed remote feed marks a partial newest page without discarding local posts',async()=>{
 const original=globalThis.fetch;
 let remoteFailure=true;
 const sourceRows=[{id:'a',view_index:1,name:'remote',url:'',workspace_id:'uuid',pending:0}];
 globalThis.fetch=async(input)=>{
   const path=String(input),url=new URL(path,'http://desk');
   if(path.startsWith('/api/workspaces?'))return Response.json(sourceRows);
   if(url.pathname.endsWith('/feed')){
     if(path.startsWith('/api/workspaces/a/'))return remoteFailure
       ? Response.json({error:'temporary'},{status:503}) : Response.json([event(2)]);
     return Response.json([event(1)]);
   }
   return Response.json({ok:true});
 };
 try{
   await discoverSources(true);
   const partial=await api.feedPage();
   assert.equal(partial.complete,false);
   assert.equal(partial.events.map(e=>e.id).join(','),'1');
   assert.equal((await api.feed()).map(e=>e.id).join(','),'1','the existing partial-results API remains usable');
   remoteFailure=false;
   const recovered=await api.feedPage();
   assert.equal(recovered.complete,true);
   assert.equal(recovered.events.map(e=>e.id).join(','),`1,${eventId(1,2)}`);
 }finally{globalThis.fetch=original;}
});

test('state publishes a fast workspace while preserving a pending workspace and its live updates', async () => {
 const original=globalThis.fetch;
 const source='progress-state';let release:()=>void=()=>{},entered:()=>void=()=>{};
 let wait:Promise<void>|undefined;
 const remoteEntered=new Promise<void>(r=>{entered=r;});
 globalThis.fetch=async input=>{
   const path=String(input);
   if(path.startsWith('/api/workspaces?'))return Response.json([{id:source,view_index:8,name:'remote',url:'',workspace_id:'uuid',pending:0}]);
   if(path.includes('/workspaces/')){entered();await wait;}
   const value=state();value.tasks[0].id='progress-task';value.tasks[0].runner_connected=true;
   return Response.json(value);
 };
 try {
   await discoverSources(true);await api.state();
   wait=new Promise<void>(r=>{release=r;});
   const partial:DeskState[]=[];
   let progress:()=>void=()=>{};const ready=new Promise<void>(r=>{progress=r;});
   const pending=api.state(s=>{partial.push(s);progress();});
   await remoteEntered;await ready;
   assert.deepEqual(partial[0].availableSources,['']);
   assert.deepEqual(partial[0].unavailableSources,[],'still loading is not a disconnection');
   assert.equal(partial[0].tasks.find(t=>t.id===scopeId(source,'progress-task'))?.runner_connected,true);
   const live={...state().tasks[0],id:scopeId(source,'live-progress-task')};
   api.remember(source,{type:'task',task:live});
   release();const complete=await pending;
   assert.ok(complete.tasks.some(t=>t.id===live.id));
   assert.equal(complete.availableSources?.length,2);
 }finally{release();globalThis.fetch=original;}
});

test('a fast remote state does not wait for the local authority', async () => {
 const original=globalThis.fetch;let release:()=>void=()=>{};
 const gate=new Promise<void>(r=>{release=r;});
 globalThis.fetch=async input=>{
   if(String(input).startsWith('/api/workspaces?'))return Response.json([{id:'fast-remote',view_index:9,name:'remote',url:'',workspace_id:'uuid',pending:0}]);
   if(String(input)==='/api/state')await gate;
   return Response.json(state());
 };
 try {
   await discoverSources(true);
   let first:DeskState|undefined,progress:()=>void=()=>{};const ready=new Promise<void>(r=>{progress=r;});
   const pending=api.state(s=>{first=s;progress();});await ready;
   assert.deepEqual(first?.availableSources,['fast-remote']);
   assert.ok(first?.tasks.some(t=>t.id===scopeId('fast-remote','task')));
   release();await pending;
 }finally{release();globalThis.fetch=original;}
});

test('newest feed publishes partial results and suppresses late progress after cancellation', async () => {
 const original=globalThis.fetch;let release:()=>void=()=>{};
 let gate=new Promise<void>(r=>{release=r;});
 globalThis.fetch=async input=>{
   if(String(input).startsWith('/api/workspaces?'))return Response.json([{id:'slow-feed',view_index:10,name:'remote',url:'',workspace_id:'uuid',pending:0}]);
   if(String(input).includes('/workspaces/')){await gate;return Response.json([event(2)]);}
   return Response.json([event(1)]);
 };
 try {
   await discoverSources(true);
   const controller=new AbortController();const seen:{events:HubEvent[];complete:boolean}[]=[];
   let progress:()=>void=()=>{};const ready=new Promise<void>(r=>{progress=r;});
   const pending=api.feedPage(200,undefined,{},controller.signal,page=>{seen.push(page);progress();});
   await ready;
   assert.deepEqual(seen[0].events.map(e=>e.id),[1]);assert.equal(seen[0].complete,false);
   controller.abort();release();
   await assert.rejects(pending,{name:'AbortError'});
   assert.equal(seen.length,1,'an old request cannot write into a different column');
   gate=Promise.resolve();const complete=await api.feedPage(200);
   assert.equal(complete.complete,true);
   assert.deepEqual(complete.events.map(e=>e.id),[1,eventId(10,2)]);
 }finally{release();globalThis.fetch=original;}
});


test('async questions and answers scope their identities and route answers to the native event', async () => {
 const input=state();input.tasks[0].pending_asks=[{event_id:1,text:'A',ts:''},{event_id:2,text:'B',ts:''}];
 assert.deepEqual(mapState('async-source',3,input).tasks[0].pending_asks?.map(q=>q.event_id),[eventId(3,1),eventId(3,2)]);
 assert.equal(mapEvent('async-source',3,{...event(4),kind:'user',payload:{text:'yes',async_question_id:1}}).payload.async_question_id,eventId(3,1));
 const original=globalThis.fetch, requests:{path:string;body:unknown}[]=[];
 globalThis.fetch=async(input,init)=>{
   const path=String(input);
   if(path.startsWith('/api/workspaces?'))return Response.json([{id:'async-source',view_index:3,name:'workspace',url:'',workspace_id:'uuid',pending:0}]);
   requests.push({path,body:JSON.parse(String(init?.body))});
   return Response.json({task_id:'task',queued_id:'queue'});
 };
 try {
   await discoverSources(true);
   await api.answerAsync(scopeId('async-source','task'),eventId(3,1),'yes');
   assert.deepEqual(requests,[{path:'/api/workspaces/async-source/tasks/task/async-answers',body:{event_id:1,text:'yes'}}]);
 }finally{globalThis.fetch=original;}
});

test('question reservations and input boundary retain source event identity', () => {
 const input=state();input.tasks[0].last_user_message_id=5;input.tasks[0].last_turn_input_id=1;
 input.tasks[0].queued=[{id:'q',text:'reply',created_at:'',async_question_id:2,async_question_watermark:4,async_question_ids:[2,3]}];
 const task=mapState('reservation-source',3,input).tasks[0];
 assert.equal(task.last_user_message_id,eventId(3,5));
 assert.equal(task.last_turn_input_id,eventId(3,1));
 assert.deepEqual(task.queued[0].async_question_ids,[eventId(3,2),eventId(3,3)]);
 assert.equal(task.queued[0].async_question_id,eventId(3,2));
 assert.equal(task.queued[0].async_question_watermark,eventId(3,4));
});

test('a project rename scopes the returned ID and refreshes cached names for mention routing while offline', async () => {
 const original = globalThis.fetch;
 const source = 'project-rename';
 let offline = false;
 const calls: string[] = [];
 globalThis.fetch = async (input, init) => {
   const path = new URL(String(input), 'http://desk').pathname; calls.push(path);
   if (path === '/api/workspaces') return Response.json([{ id: source, name: 'rename', workspace_id: 'rename-workspace', view_index: 91 }]);
   if (path === '/api/state') return Response.json({ ...state(), projects: [], tasks: [], approvals: [], questions: [] });
   if (offline) throw Error('offline');
   if (path.endsWith('/state')) return Response.json(state());
   if (init?.method === 'PATCH') return Response.json({ ...state().projects[0], name: 'after' });
   if (path.endsWith('/compose')) return Response.json(state().tasks[0]);
   return Response.json([]);
 };
 try {
   await discoverSources(true); await api.state();
   const project = await api.renameProject(scopeId(source, 'project'), 'after');
   assert.equal(project.id, scopeId(source, 'project'));
   assert.equal(calls.at(-1), `/api/workspaces/${source}/projects/project`);
   const mapped = mapMessage(source, 91, { type: 'project', project: { ...project, id: 'project' } })!;
   assert.equal(mapped.type === 'project' && mapped.project.id, project.id);
   api.remember(source, mapped);
   await api.compose('@after hello');
   assert.equal(calls.at(-1), `/api/workspaces/${source}/compose`);
   offline = true;
   const cached = await api.state();
   assert.equal(cached.projects.find(p => p.id === project.id)?.name, 'after');
   assert.equal(cached.tasks.find(t => t.project_id === project.id)?.project_name, 'after');
 } finally { globalThis.fetch = original; }
});


test('only an explicit local compose selection sends its workspace choice to the gateway', async () => {
 const original=globalThis.fetch;
 const calls:{path:string;headers:Headers}[]=[];
 globalThis.fetch=async(input,init)=>{
   const path=String(input);
   if(path.startsWith('/api/workspaces?'))return Response.json([]);
   calls.push({path,headers:new Headers(init?.headers)});
   if(path==='/api/state')return Response.json(state());
   return Response.json(state().tasks[0]);
 };
 try {
   await discoverSources(true);await api.state();
   await api.compose('@same hello');
   assert.equal(calls.at(-1)!.headers.get('x-desk-workspace'),null);
   await api.compose('@same hello','');
   assert.equal(calls.at(-1)!.path,'/api/compose');
   assert.equal(calls.at(-1)!.headers.get('x-desk-workspace'),'local');
 }finally{globalThis.fetch=original;}
});


test('shared question watermarks preserve the zero boundary and source identity',()=>{
 for(const watermark of [0,1,100]) {
  const e=mapEvent('remote',2,{...event(200),kind:'user',payload:{text:'reply',async_question_watermark:watermark}});
  assert.equal(e.payload.async_question_watermark,eventId(2,1)+watermark-1);
 }
});

test('a shared server that is not ready holds nothing back, is no target for new work, and shows nothing once refused', async () => {
 const original=globalThis.fetch,source='shared-server';
 let shared:object={state:'loading',connected:true,checked_at:null};
 const asked:string[]=[];
 let refused=false,lost=false;
 globalThis.fetch=async input=>{
   const url=new URL(String(input),'http://desk'),path=url.pathname;
   if(path==='/api/workspaces')return url.searchParams.get('shared')==='1'
     ? Response.json([{id:source,view_index:95,name:'예시 서버',url:'',workspace_id:'x',pending:0,shared}]):Response.json([]);
   if(path.startsWith('/api/workspaces/')){
     asked.push(path);
     if(lost)throw new TypeError('끊김');
     if(refused)return Response.json({error:'접근이 거절됐습니다'},{status:403});
     return Response.json(path.endsWith('/state')?state():path.endsWith('/count')?{posts:3,tasks:1}:[event(9)]);
   }
   return Response.json(path==='/api/state'?state():path.endsWith('/count')?{posts:1,tasks:1}:[event(1)]);
 };
 try {
   await discoverSources(true);
   assert.deepEqual(getPeers(),[]);
   assert.equal(sharedSource(scopeId(source,'task'))?.name,'예시 서버');
   const before=await api.feedPage(10,undefined,{});
   assert.deepEqual([before.complete,before.events.map(e=>e.id)],[true,[1]]);
   assert.deepEqual(await api.feedCount({}),{posts:1,tasks:1});
   assert.deepEqual((await api.state()).unavailableSources,[source]);
   assert.deepEqual(asked,[],'준비되기 전에는 묻지 않는다');
   // Its stream opened: everything is there.
   sourceConnected(source,true);
   assert.equal(sharedSource(scopeId(source,'x'))!.shared!.state,'ready');
   assert.deepEqual((await api.feedPage(10,undefined,{})).events.map(e=>splitId(e.task_id)[0]).toSorted(),['',source]);
   assert.deepEqual(await api.feedCount({}),{posts:4,tasks:2});
   assert.equal((await api.state()).tasks.length,2);
   assert.throws(()=>composeSource('@same hello',[...state().projects,...mapState(source,95,state()).projects]),/여러 작업공간/);
   // The desk's own form never sends to a shared server, by name or by choice.
   assert.throws(()=>composeSource('@same hello',mapState(source,95,state()).projects),/공유 프로젝트에 보낼/);
   assert.throws(()=>composeSource('hello',[],source),/공유 프로젝트에 보낼/);
   refused=true;shared={state:'denied',connected:false,checked_at:null};
   sourceConnected(source,false);await discoverSources(true);
   assert.deepEqual((await api.state()).tasks.map(t=>t.id),['task']);
   // Its last state was read before the refusal, and it cannot be asked again.
   refused=false;shared={state:'ready',connected:true,checked_at:null};
   await discoverSources(true);assert.equal((await api.state()).tasks.length,2);
   lost=true;shared={state:'denied',connected:false,checked_at:null};
   await discoverSources(true);
   for(const read of [await api.state(),await api.state(undefined,source)])
     assert.ok(![...read.tasks,...read.projects,...read.approvals,...read.questions].some(x=>x.id.startsWith('w:')));
   lost=false;shared={state:'ready',connected:true,checked_at:null};
   await discoverSources(true);assert.equal((await api.state()).tasks.length,2,'접근이 돌아오면 다시 보인다');
 }finally{globalThis.fetch=original;}
});

test('a shared server taken away or refused is remembered as ended across a reload, one waiting is not',async()=>{
 const original=globalThis.fetch,saved=new Map<string,string>();
 Object.assign(globalThis,{localStorage:{getItem:(k:string)=>saved.get(k)??null,setItem:(k:string,v:string)=>{saved.set(k,v);},removeItem:(k:string)=>{saved.delete(k);}}});
 let rows:object[]=[];
 const link=(id:string,state:string)=>({id,view_index:96,name:id,url:'',workspace_id:id,pending:0,shared:{state,connected:false,checked_at:null}});
 globalThis.fetch=async()=>Response.json(rows);
 try{
   rows=[link('gone','ready'),link('kept','loading'),link('refused','ready')];
   await discoverSources(true);
   // Those of the tests above are gone too.
   const ended=()=>[...endedSources()].filter(id=>id!=='shared-server').toSorted();
   assert.deepEqual(ended(),[]);
   assert.deepEqual(JSON.parse(saved.get('agent-desk.sharedSources')!).toSorted(),['gone','kept','refused']);
   rows=[link('kept','loading'),link('refused','denied')];
   await discoverSources(true);
   assert.deepEqual(ended(),['gone','refused']);
   rows.push(link('gone','loading'));
   await discoverSources(true);
   assert.deepEqual(ended(),['refused'],'다시 연결하면 끝난 서버가 아니다');
 }finally{globalThis.fetch=original;delete (globalThis as {localStorage?:unknown}).localStorage;}
});

test('whose request it is follows from its workspace, and is unknown while that is not listed',async()=>{
 const original=globalThis.fetch;let listed:unknown[]=[];
 globalThis.fetch=async()=>Response.json(listed);
 const row=(id:string,view_index:number,shared?:string)=>({id,view_index,name:id,url:'',workspace_id:id,pending:0,...(shared&&{shared:{state:shared,connected:false,checked_at:null}})});
 const kinds=()=>['task',scopeId('peer','task'),scopeId('server','task')].map(requestOrigin);
 try{
   await discoverSources(true);
   assert.deepEqual(kinds(),['own','unknown','unknown']);
   for(const state of ['loading','ready','outdated']){
     listed=[row('peer',1),row('server',2,state)];await discoverSources(true);
     assert.deepEqual(kinds(),['own','own','shared']);
   }
   listed=[row('peer',1),row('server',2,'denied')];await discoverSources(true);
   assert.deepEqual(kinds(),['own','own','unknown']);
   listed=[];await discoverSources(true);
   assert.deepEqual(kinds(),['own','unknown','unknown']);
 }finally{globalThis.fetch=original;}
});
