import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventKind } from '../../shared/events.ts';
import { Store } from '../../hub/src/db.ts';
import { buildPosts } from '../../web/src/posts.ts';
import type { HubEvent } from '../../web/src/types.ts';

const TS = '2026-10-29T10:00:00.000Z';

test('existing events keep their original time when a note gets an edit time', () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-note-time-'));
  const path = join(dir, 'desk.db');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE event (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, task_id TEXT NOT NULL,
    ts TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL);`);
  old.prepare('INSERT INTO event VALUES (1, ?, ?, ?, ?, ?)').run('note', 'note', TS, 'user', '{"text":"원문","revision":0}');
  old.close();
  try {
    const store = new Store(path);
    try {
      const [first] = store.eventsByIds('note', [1]);
      assert.equal(first.ts, TS);
      assert.equal(first.edited_at, undefined);
      const editedAt = '2026-11-23T09:00:00.000Z';
      store.updateUserEvent('note', 1, editedAt, { text: '수정', revision: 1 });
      assert.deepEqual(store.eventsByIds('note', [1]), [{ ...first, edited_at: editedAt, payload: { text: '수정', revision: 1 } }]);
    } finally { store.database.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('project numbers survive moves, old rows, rollback and database reopen without reusing an old address', () => {
  const dir=mkdtempSync(join(tmpdir(),'desk-move-number-')),path=join(dir,'desk.db');
  let s=new Store(path);
  const task=(id:string,project_id:string)=>({id,project_id,title:id,status:'idle' as const,checkpoint_md:null,
    created_by:'me',created_at:TS,updated_at:TS});
  try {
    s.createProject({id:'source',name:'source',root_path:dir,created_at:TS});
    s.createProject({id:'target',name:'target',root_path:dir,created_at:TS});
    // Simulate rows inserted before number reservations existed, including imported records.
    s.database.prepare('INSERT INTO task(id,project_id,title,status,created_by,created_at,updated_at,seq) VALUES (?,?,?,?,?,?,?,?)')
      .run('old','source','old','idle','me',TS,TS,9);
    s.database.prepare('INSERT INTO task(id,project_id,title,status,created_by,created_at,updated_at,seq) VALUES (?,?,?,?,?,?,?,?)')
      .run('occupied','target','occupied','idle','me',TS,TS,5);
    s.database.exec('SAVEPOINT move_test');
    assert.equal(s.moveTask('old','target').seq,6);
    s.database.exec('ROLLBACK TO move_test; RELEASE move_test');
    assert.equal(s.getTask('old')?.project_id,'source');
    assert.equal(s.moveTask('old','target').seq,6);
    assert.equal(s.taskBySeq('source',9),undefined);
    s.database.close();s=new Store(path);
    assert.equal(s.createTask(task('new-source','source')).seq,10);
    assert.equal(s.createTask(task('new-target','target')).seq,7);
    assert.equal(s.moveTask('old','source').seq,11);
    assert.equal(s.taskBySeq('target',6),undefined);
    assert.equal(s.createTask(task('later-target','target')).seq,8);
  }finally{s.database.close();rmSync(dir,{recursive:true,force:true});}
});

test('old task rows gain a persistent title revision with the same column order as fresh stores', () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-title-migrate-'));
  const path = join(dir, 'desk.db');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE task (id TEXT PRIMARY KEY, project_id TEXT, title TEXT, status TEXT,
    checkpoint_md TEXT, created_by TEXT, created_at TEXT, updated_at TEXT, seq INTEGER);
    INSERT INTO task VALUES ('old','project','자동 제목','done',NULL,'local','${TS}','${TS}',1);`);
  old.close();
  try {
    const migrated = new Store(path), fresh = new Store(':memory:');
    const columns = (db: Store) => (db.database.prepare('PRAGMA table_info(task)').all() as { name: string }[]).map(c => c.name);
    assert.deepEqual(columns(migrated), columns(fresh), 'remote transfer compares complete task rows in column order');
    assert.equal(migrated.taskTitleRevision('old'), 0);
    migrated.setTaskTitle('old', '수동 제목', true);
    migrated.setTaskTitle('old', '수동 제목', true);
    assert.equal(migrated.taskTitleRevision('old'), 2);
    migrated.database.close(); fresh.database.close();
    const reopened = new Store(path);
    assert.equal(reopened.taskTitleRevision('old'), 2);
    reopened.database.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A store with one project and one task (and its session) per id in `tasks`. */
function store(tasks = ['t1']) {
  const s = new Store(':memory:');
  s.createProject({ id: 'p1', name: 'web', root_path: '/tmp/web', created_at: TS });
  for (const id of tasks) {
    s.createTask({ id, project_id: 'p1', title: id, status: 'running', checkpoint_md: null, created_by: 'me', created_at: TS, updated_at: TS });
    s.createSession({
      id: `s-${id}`, task_id: id, engine: 'claude', engine_session_id: null, cwd: '/tmp/web', source: 'app', status: 'running',
      runner_id: 'r', created_at: TS, permission_mode: 'default', model: null, effort: null,
    });
  }
  return s;
}

/** One of each event shape a task records, posts and the events that fold into them. */
const EVENTS: [EventKind, Record<string, unknown>][] = [
  ['user', { text: '해 줘' }],
  ['status', { kind: 'status', state: 'started', detail: {} }],
  ['tool', { kind: 'tool', toolUseId: 'u1', name: 'Bash', input: {} }],
  ['tool_result', { kind: 'tool_result', toolUseId: 'u1', isError: false, text: 'ok' }],
  ['approval', { approvalId: 'a1', toolName: 'Bash', input: {}, decision: 'pending' }],
  ['approval', { approvalId: 'a1', toolName: 'Bash', decision: 'allowed' }],
  ['assistant', { kind: 'assistant', text: '했어요' }],
  ['status', { kind: 'status', state: 'warning', detail: { message: '경고' } }],
  ['status', { kind: 'status', state: 'turn_done', detail: { num_turns: 2 } }],
  ['question', { questionId: 'q1', text: '어느 쪽?', decision: 'pending' }],
  ['question', { questionId: 'q1', decision: 'answered', answer: '왼쪽' }],
  ['status', { kind: 'status', state: 'error', detail: { message: '실패' } }],
  ['status', { kind: 'status', state: 'interrupted' }],
  ['status', { kind: 'status', state: 'queue_dropped', detail: { message: '버림', texts: ['x'] } }],
  ['status', { kind: 'status', state: 'mode', detail: { mode: 'auto' } }],
  ['update', { text: '진행 상황' }],
];

test('the hub counts as posts exactly the events the web makes posts of', () => {
  const s = store();
  for (const [kind, payload] of EVENTS) s.addEvent('s-t1', 't1', kind, payload);
  const events = s.listFeed() as unknown as HubEvent[];
  assert.equal(events.length, EVENTS.length);
  assert.equal(s.countFeed().posts, buildPosts(events).length);
});

test('feed filters narrow by task and by search text', () => {
  const s = store(['t1', 't2']);
  s.addEvent('s-t1', 't1', 'user', { text: 'alpha' });
  s.addEvent('s-t2', 't2', 'user', { text: 'beta' });
  s.addEvent('s-t2', 't2', 'assistant', { kind: 'assistant', text: 'alpha too' });
  assert.deepEqual(s.listFeed(100, undefined, { taskIds: ['t2'] }).map((e) => e.task_id), ['t2', 't2']);
  assert.deepEqual(s.listFeed(100, undefined, { q: 'alpha' }).map((e) => (e.payload as { text: string }).text), ['alpha', 'alpha too']);
  assert.deepEqual({ ...s.countFeed({ q: 'alpha' }) }, { posts: 2, tasks: 2 });
});

test('search text matches only what posts say, in fzf extended syntax', () => {
  const s = store(['배포작업', 't2']);
  s.addEvent('s-배포작업', '배포작업', 'user', { text: '로그를 확인해 주세요' });
  s.addEvent('s-t2', 't2', 'assistant', { text: '배포가 실패했습니다\n원인: 권한 부족' });
  s.addEvent('s-t2', 't2', 'assistant', { text: '롤백을 마쳤습니다' });
  s.addEvent('s-t2', 't2', 'assistant', { text: '배포\n실패' });
  const texts = (q: string) => s.listFeed(100, undefined, { q }).map((e) => (e.payload as { text: string }).text).sort();
  assert.deepEqual(texts('배포작업'), [], 'a word only in the task title finds nothing');
  assert.deepEqual(texts('배실'), [], 'a plain word is found as written');
  assert.deepEqual(texts("'배실"), ['배포가 실패했습니다\n원인: 권한 부족'], 'fuzzy letters in order within one line');
  assert.deepEqual(texts('"배포가 실패"'), ['배포가 실패했습니다\n원인: 권한 부족'], 'a quoted phrase');
  assert.deepEqual(texts('^원인'), ['배포가 실패했습니다\n원인: 권한 부족'], 'a line prefix');
  assert.deepEqual(texts('마쳤습니다$ | ^실패$'), ['롤백을 마쳤습니다', '배포\n실패'], 'alternatives, a suffix and a whole line');
  assert.deepEqual(texts('배포 !권한'), ['배포\n실패'], 'all terms, one negated');
  assert.deepEqual({ ...s.countFeed({ q: '배포 || 롤백' }) }, { posts: 3, tasks: 1 });
  // A number too large for a JS number reaches the matcher as text instead of failing every search.
  s.addEvent('s-t2', 't2', 'assistant', { text: 9007199254740993 });
  assert.deepEqual(texts('마쳤습니다$'), ['롤백을 마쳤습니다']);
  // Routine status events say nothing, so an all-negative query does not fill a page with them.
  s.addEvent('s-t2', 't2', 'status', { state: 'running' });
  s.addEvent('s-t2', 't2', 'status', {});
  s.addEvent('s-t2', 't2', 'status', { state: null });
  s.addEvent('s-t2', 't2', 'status', { state: 'error', detail: { message: '배포 중단' } });
  const states = s.listFeed(100, undefined, { q: '!zzz' }).filter((e) => e.kind === 'status').map((e) => (e.payload as { state: string }).state);
  assert.deepEqual(states, ['error']);
});

test('a task-scoped search finds unloaded imported history and excludes the same phrase in another task', () => {
  const s = store(['t1', 't2']);
  s.importEvents('s-t1', 't1', Array.from({ length: 600 }, (_, i) => ({
    ts: TS, kind: 'assistant', payload: { text: i === 0 ? '과거 검색 표식' : `최근 대화 ${i}` },
  })));
  s.addEvent('s-t2', 't2', 'assistant', { text: '과거 검색 표식' });
  assert.ok(!s.listEvents('t1').some((e) => (e.payload as { text: string }).text === '과거 검색 표식'));
  const filter = { taskIds: ['t1'], q: '과거 검색 표식' };
  const results = s.listFeed(1000, undefined, filter);
  assert.equal(results.length, 1);
  assert.equal(results[0].task_id, 't1');
  assert.equal((results[0].payload as { text: string }).text, '과거 검색 표식');
  assert.deepEqual({ ...s.countFeed(filter) }, { posts: 1, tasks: 1 });
});

test('thread history pages through all dates without dropping records at the 500-event boundary', () => {
  const s = store();
  s.importEvents('s-t1', 't1', Array.from({ length: 1200 }, (_, i) => ({
    ts: i < 600 ? '2026-10-22T10:00:00Z' : '2026-11-02T10:00:00Z', kind: 'assistant', payload: { text: `post-${i}` },
  })));
  const ids: number[] = [];
  let before: number | undefined;
  const sizes: number[] = [];
  do {
    const page = s.listEvents('t1', 500, undefined, before);
    sizes.push(page.length);
    ids.unshift(...page.map((e) => e.id));
    before = page[0].id;
  } while (s.hasEventsBefore('t1', before));
  assert.deepEqual(sizes, [500, 500, 200]);
  assert.equal(new Set(ids).size, 1200);
  assert.deepEqual(ids, s.listEvents('t1', 1200).map((e) => e.id));
  assert.equal(s.listEvents('t1', 1200)[0].ts, '2026-10-22T10:00:00Z');
});

test('deleting a task removes its events, sessions and the requests it asked', () => {
  const s = store(['t1', 't2']);
  s.addEvent('s-t1', 't1', 'user', { text: 'x' });
  s.createRequest({
    id: 'r1', from_task_id: 't1', from_session_id: 's-t1', to_task_id: 't2', to_session_id: 's-t2', text: '?', status: 'approval',
    answer: null, approval_id: null, queued_id: null, prompt_event_id: null, created_at: TS, answered_at: null,
  });
  s.deleteTasks(['t1']);
  assert.equal(s.getTask('t1'), undefined);
  assert.deepEqual(s.listSessions('t1'), []);
  assert.deepEqual(s.listEvents('t1'), []);
  assert.equal(s.getRequest('r1'), undefined);
  assert.ok(s.getTask('t2'));
});

test('task numbers count up per project', () => {
  const s = store(['t1', 't2']);
  assert.deepEqual([s.getTask('t1')?.seq, s.getTask('t2')?.seq], [1, 2]);
  assert.equal(s.taskBySeq('p1', 2)?.id, 't2');
});


test('time cursor pages delayed runner events and equal timestamps without gaps',()=>{
  const s=store();
  try {
    const late=s.addEvent('s-t1','t1','user',{text:'new'},'2026-11-10T00:00:01.000Z');
    const a=s.addEvent('s-t1','t1','user',{text:'a'},'2026-11-10T00:00:00.000Z');
    const b=s.addEvent('s-t1','t1','user',{text:'b'},a.ts);
    assert.deepEqual(s.listFeed(2,undefined,{}, {ts:'9999-12-31T23:59:59.999Z',id:Number.MAX_SAFE_INTEGER}).map(e=>e.id),[b.id,late.id]);
    assert.deepEqual(s.listFeed(2,undefined,{}, {ts:b.ts,id:b.id}).map(e=>e.id),[a.id]);
    assert.equal(s.listFeed(2,undefined,{}, {ts:b.ts,id:0}).length,0);
    assert.deepEqual(s.listFeed(2,undefined,{}, {ts:b.ts,id:Number.MAX_SAFE_INTEGER}).map(e=>e.id),[a.id,b.id]);
  }finally{s.database.close();}
});

test('ordinary feed filters do not validate large unrelated tool bodies', () => {
 const store=new Store(':memory:');
 try {
  store.createProject({id:'p',name:'p',root_path:'/tmp',created_at:TS});
  store.createTask({id:'t',project_id:'p',title:'task',status:'done',checkpoint_md:null,created_by:'test',created_at:TS,updated_at:TS});
  store.addEvent('s','t','user',{text:'hello'});
  for(let i=0;i<20;i++)store.addEvent('s','t','tool_result',{text:'x'.repeat(50000)});
  let largeValidations=0;
  store.database.function('json_valid',{deterministic:true},value=>{
   const raw=String(value);if(raw.length>40000)largeValidations++;
   try {JSON.parse(raw);return 1;} catch {return 0;}
  });
  assert.equal(store.listFeed(100,undefined,{kinds:['user']}).length,1);
  assert.equal(store.listFeed(100,undefined,{q:'hello'}).length,1);
  assert.equal(largeValidations,0,'unrelated tool bodies are filtered before JSON validation');
  store.database.prepare('INSERT INTO event(session_id,task_id,ts,kind,payload_json) VALUES(?,?,?,?,?)').run('s','t',TS,'tool_result','broken');
  assert.equal(store.listFeed(100,undefined,{q:'손상된 기록'}).length,1,'warning searches still discover damaged tool rows');
 } finally {store.database.close();}
});
