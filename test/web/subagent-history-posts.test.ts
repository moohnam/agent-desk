import assert from 'node:assert/strict';
import {test} from 'node:test';
import {subagentHistoryPosts} from '../../web/src/subagentHistory.ts';
import type {Subagent} from '../../shared/api.ts';
import type {HubEvent} from '../../web/src/types.ts';
import type {SDKMessage} from '@anthropic-ai/claude-agent-sdk';
import {subagentTracker} from '../../hub/src/runner/claude.ts';
import {Store, type Session} from '../../hub/src/db.ts';
import {Subagents} from '../../hub/src/subagents.ts';
test('common history preserves source attribution and orphan tools in chronological feed cards',()=>{
 const agents=['a','b'].map(id=>({id,session_id:'s',task_id:'t',type:'agent',status:'completed',description:id,detailed:true,created_at:'2026-01-01T00:00:00Z',updated_at:'2026-01-01T00:00:10Z'})) as Subagent[];
 const e=(id:number,subagent_id:string,kind:string,payload:any)=>({id,subagent_id,session_id:'s',task_id:'t',kind,payload,ts:`2026-01-01T00:00:0${id}Z`}) as HubEvent;
 const rows=subagentHistoryPosts(agents,[e(1,'a','tool',{name:'Read',toolUseId:'x'}),e(2,'b','assistant',{text:'B answer'}),e(3,'a','tool_result',{toolUseId:'x',text:'A tool output'})]);
 const tool=rows.find(r=>r.agent.id==='a'&&!r.summary)!;
 assert.deepEqual(tool.post.activity.map(e=>e.id),[1,3]);
 assert.equal(rows.find(r=>r.agent.id==='b'&&!r.summary)!.post.activity.length,0);
 assert.deepEqual(rows.map(r=>r.post.event.ts),rows.map(r=>r.post.event.ts).sort().reverse());
 assert.equal(rows.filter(r=>r.summary).length,0);
 assert.ok(rows.every(r=>r.showStatus));
 assert.equal(subagentHistoryPosts(agents,[]).length,0);
 assert.deepEqual(subagentHistoryPosts(agents,[],true).map(r=>r.agent.id).sort(),['a','b']);
 assert.deepEqual(subagentHistoryPosts(agents,[],'s/a').map(r=>r.agent.id),['a']);
 assert.equal(subagentHistoryPosts([{...agents[0],status:'failed'}],[])[0].compact,true);
});


test('Claude tracker long handback suppresses only its duplicate clipped history summary',()=>{
 const store=new Store(':memory:');
 store.database.exec('PRAGMA foreign_keys=OFF');
 try {
  const subagents=new Subagents(store,()=>{}), session={id:'s',task_id:'t'} as Session;
  const track=subagentTracker('s',message=>{
   if(message.type==='subagent')subagents.report(session,message.subagent);
   if(message.type==='subagent_event')subagents.event(session,message.subagentId,message.event);
  });
  const sdk=(message:Record<string,unknown>)=>message as unknown as SDKMessage;
  const text='긴 답변 시작 '+'가'.repeat(9000)+' 끝';
  track(sdk({type:'system',subtype:'task_started',task_id:'a',tool_use_id:'call',description:'조사',task_type:'local_agent'}));
  track(sdk({type:'assistant',parent_tool_use_id:'call',message:{content:[{type:'tool_use',id:'h',name:'SubagentHandback',input:{message:text}}]}}));
  track(sdk({type:'system',subtype:'task_notification',task_id:'a',status:'completed',summary:'delivered',output_file:''}));
  const agents=subagents.list('t'), events=subagents.history('t').events as HubEvent[];
  assert.equal(text.length,9010);
  assert.equal(agents[0].summary,text.slice(0,4000)+'\n…(truncated)','exercise the real tracker summary clipping contract');
  const rows=subagentHistoryPosts(agents,events);
  assert.equal(rows.filter(row=>row.post.event.payload.text?.startsWith('긴 답변 시작')).length,1,'only the complete answer is shown');
  assert.equal(rows.find(row=>!row.summary)!.post.event.payload.text,text);
  assert.equal(rows.some(row=>row.summary),false);
  assert.equal(rows.at(0)?.showStatus,true);
  assert.equal(subagentHistoryPosts(agents,[]).find(row=>row.summary)!.post.event.payload.text,agents[0].summary,'a page without the original answer keeps the summary');
  for(const summary of ['검증 실패로 종료했습니다.',text.slice(0,4000),text.slice(0,4000)+'\n별도 종료 사유']){
   const independent=agents.map(agent=>({...agent,status:'failed' as const,summary}));
   assert.equal(subagentHistoryPosts(independent,events).find(row=>row.summary)!.post.event.payload.text,summary,'independent completion reasons and unmarked prefixes are retained');
  }
  const note='상세 기록 복구 안내';
  const withNote=agents.map(agent=>({...agent,detailNote:note}));
  assert.equal(subagentHistoryPosts(withNote,events).find(row=>row.summary)!.post.event.payload.text,note,'deduplication preserves independent detail notes');
 } finally {store.database.close();}
});

test('missing Codex instruction appears once only after all history is known',()=>{
 const agent={id:'agent:child',session_id:'s',detailed:true,status:'completed',updated_at:'2026-01-01'} as Subagent;
 const event=(kind:string,id:number)=>({id,kind,session_id:'s',subagent_id:agent.id,ts:'2026-01-01',payload:{text:'내용'}} as unknown as HubEvent);
 const notices=(events:HubEvent[],complete:boolean,codex=true)=>subagentHistoryPosts([agent],events,complete,codex)
   .filter(r=>r.post.event.payload.text?.includes('지시 원문'));
 assert.equal(notices([event('assistant',1),event('assistant',2)],true).length,1);
 assert.equal(notices([event('assistant',2)],false).length,0);
 assert.equal(notices([event('assistant',2)],true,false).length,0);
 assert.equal(notices([event('user',1),event('assistant',2)],true).length,0);
});


test('large status snapshots defer summary Post creation until a visible row is requested',()=>{
 let bodyBuilds=0;
 const agents=Array.from({length:2000},(_,index)=>({
  id:String(index),session_id:'s',get task_id(){bodyBuilds++;return 't';},
  type:'agent',status:'completed',description:String(index),detailed:true,
  summary:'완료한 조사 결과 '.repeat(1000),created_at:'2026-01-01T00:00:00Z',
  updated_at:new Date(Date.UTC(2026,0,1)+index*1000).toISOString(),
 })) as Subagent[];
 const rows=subagentHistoryPosts(agents,[]);
 assert.equal(rows.length,2000);
 assert.equal(bodyBuilds,0,'sorting the full status index does not construct any summary Post');
 assert.equal(rows[0].agent.id,'1999');
 const latest=rows[0].post;
 assert.equal(bodyBuilds,1,'only a requested summary constructs its Post');
 assert.equal(rows[0].post,latest,'repeated access reuses the constructed Post');
 assert.equal(bodyBuilds,1);
 const deferred=subagentHistoryPosts([{...agents[0],summary:undefined,body_deferred:true}],[]);
 assert.equal(deferred.length,1,'a deferred summary remains reachable in the lightweight index');
 assert.equal(deferred[0].compact,false);
 assert.match(deferred[0].post.event.payload.text,/종료 요약을 불러오는 중/);
});
