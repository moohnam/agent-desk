import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store, type Session } from '../../hub/src/db.ts';
import { Subagents } from '../../hub/src/subagents.ts';
import { workspaceApi, workspaceRoute } from '../../hub/src/workspace-api.ts';
import type { Hub } from '../../hub/src/hub.ts';
import type { SubagentStatus } from '../../shared/protocol.ts';

function fixture() {
  const store = new Store(':memory:');
  store.database.exec('PRAGMA foreign_keys = OFF');
  const subagents = new Subagents(store, () => {});
  const session = (id: string, task_id = 'task') => ({ id, task_id }) as Session;
  const report = (s: Session, id: string, status: SubagentStatus, type = 'agent') =>
    subagents.report(s, { id, status, type, description: id });
  const event = (s: Session, id: string, sourceId = 'source') =>
    subagents.event(s, id, { kind: 'assistant', text: id, sourceId });
  return { store, subagents, session, report, event };
}

test('task subagent history joins identities, filters commands and running agents, and follows current state', () => {
  const f = fixture();
  try {
    const a = f.session('a'), b = f.session('b'), other = f.session('other', 'other-task');
    for (const status of ['completed', 'failed', 'stopped', 'ended', 'unknown', 'running'] as const) {
      f.report(a, status, status); f.event(a, status); f.event(a, status);
    }
    f.report(b, 'completed', 'running'); f.event(b, 'completed');
    f.report(other, 'completed', 'completed'); f.event(other, 'completed');
    for (const type of ['shell', 'local_bash']) { f.report(a, type, 'completed', type); f.event(a, type); }
    let page = f.subagents.history('task');
    assert.deepEqual(page.events.map(e => e.subagent_id), ['completed', 'failed', 'stopped', 'ended', 'unknown']);
    assert.ok(page.events.every(e => e.session_id === 'a' && e.task_id === 'task'));
    assert.equal(page.more, false);
    const stored = f.store.database.prepare('SELECT count(*) AS n FROM subagent_event').get();
    f.report(a, 'completed', 'running');
    assert.ok(!f.subagents.history('task').events.some(e => e.subagent_id === 'completed'));
    f.report(b, 'completed', 'ended');
    assert.equal(f.subagents.history('task').events.at(-1)?.session_id, 'b');
    f.report(a, 'completed', 'stopped');
    page = f.subagents.history('task');
    assert.equal(page.events.filter(e => e.subagent_id === 'completed').length, 2);
    assert.deepEqual(f.store.database.prepare('SELECT count(*) AS n FROM subagent_event').get(), stored, 'state changes do not copy or delete steps');
    assert.equal(f.subagents.history('other-task').events.length, 1);
    assert.deepEqual(f.subagents.history('missing'), { events: [], more: false });
  } finally { f.store.database.close(); }
});

test('workspace history API shares local and remote routing and pages 30 whole events without duplicates', () => {
  const f = fixture();
  try {
    const s = f.session('a');
    f.report(s, 'agent:a', 'completed');
    for (let i = 0; i < 61; i++) f.event(s, 'agent:a', String(i));
    const hub = { subagents: f.subagents } as Hub;
    const path = '/tasks/task/subagents/history';
    assert.equal(workspaceRoute('GET', path), 'GET /tasks/:id/subagents/history');
    const get = (query = '') => workspaceApi(hub, 'GET', new URL('http://x' + path + query));
    const latest = get();
    assert.equal(latest.status, 200);
    assert.equal(latest.body.events.length, 30); assert.equal(latest.body.more, true);
    const detail = workspaceApi(hub, 'GET', new URL('http://x/tasks/task/subagents/agent%3Aa/events?session=a'));
    assert.deepEqual(detail.body, latest.body);
    const middle = get('?before=' + latest.body.events[0].id).body;
    const oldest = get('?before=' + middle.events[0].id).body;
    assert.equal(middle.events.length, 30); assert.equal(middle.more, true);
    assert.equal(oldest.events.length, 1); assert.equal(oldest.more, false);
    assert.deepEqual([...oldest.events, ...middle.events, ...latest.body.events].map(e => e.id),
      Array.from({ length: 61 }, (_, i) => i + 1));
    assert.deepEqual(get('?before=1').body, { events: [], more: false });
    for (const cursor of ['-1', '0', '1.5', 'NaN', '9007199254740992']) assert.throws(() => get('?before=' + cursor), /before/);
  } finally { f.store.database.close(); }
});

test('preview lists keep identities and recent bodies, older bodies are read only for the requested task', () => {
  const f = fixture();
  try {
    const s = f.session('s');
    const output = 'x'.repeat(4000);
    for (let i=0; i<30; i++) {
      const at=new Date(1_000_000+i).toISOString();
      f.subagents.report(s,{id:'a'+i,status:'completed',type:'agent',description:'A',summary:output},at);
      f.subagents.report(s,{id:'c'+i,status:'running',type:'shell',description:'C',output,command:'cmd'},at);
    }
    const hub = {subagents:f.subagents} as Hub;
    const get = (q:string) => workspaceApi(hub,'GET',new URL('http://desk/tasks/task/subagents'+q)).body;
    const full = get('');
    const preview = get('?view=preview');
    assert.equal(preview.length,60);
    assert.equal(preview.filter((r:{body_deferred?:boolean})=>r.body_deferred).length,44);
    assert.ok(Buffer.byteLength(JSON.stringify(preview)) < Buffer.byteLength(JSON.stringify(full))*0.4);
    assert.equal(preview.find((r:{id:string})=>r.id==='c0').output,undefined);
    assert.equal(preview.find((r:{id:string})=>r.id==='a29').summary,output);
    f.subagents.report(f.session('other','other-task'),{id:'a0',type:'agent',status:'completed',description:'elsewhere',summary:'private'});
    const keys=[['s','c0'],['s','a0'],['other','a0']];
    const rows = get('?'+new URLSearchParams({bodies:JSON.stringify(keys)}));
    assert.equal(rows.length,2);
    assert.equal(rows[0].command,'cmd');assert.equal(rows[0].output,output);assert.equal(rows[1].summary,output);
    assert.throws(()=>get('?bodies=broken'),/목록/);
  } finally { f.store.database.close(); }
});


test('body hashes identify content changes within one millisecond and ignore metadata-only changes',()=>{
  const f=fixture();
  try{
    const session=f.session('s'),at='2026-12-03T00:00:00.000Z';
    let info={id:'target',type:'shell',status:'running' as const,description:'command',command:'old command',output:'old output',summary:'old summary'};
    const hash=()=>f.subagents.bodies('task',[['s','target']])[0].body_hash;
    f.subagents.report(session,info,at);let previous=hash();
    assert.match(previous!,/^[a-f0-9]{64}$/);
    for(const field of ['command','output','summary'] as const){
      info={...info,[field]:'new '+field};f.subagents.report(session,info,at);
      const changed=hash();assert.notEqual(changed,previous,field+' changes the body hash even with an equal timestamp');previous=changed;
    }
    f.subagents.report(session,{...info,description:'renamed command'},'2026-12-03T00:00:01.000Z');
    assert.equal(hash(),previous,'metadata-only updates keep the same content identity');
  }finally{f.store.database.close();}
});
