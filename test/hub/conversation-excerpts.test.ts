import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../../hub/src/db.ts';
import { readMessage, searchMessages } from '../../hub/src/conversation-tools.ts';

function fixture() {
  const db = new Store(':memory:');
  const ts = '2026-11-15T00:00:00.000Z';
  db.createProject({ id: 'p', name: 'p', root_path: '/test', created_at: ts });
  db.createTask({ id: 't', project_id: 'p', title: '대화', status: 'idle', checkpoint_md: null,
    created_by: 'user', created_at: ts, updated_at: ts });
  return db;
}

test('검색 문법으로 일치한 원문 주변을 발췌한다', t => {
  const db = fixture();
  t.after(() => db.database.close());
  const prefix = 'İ'.repeat(1000) + '\r\n';
  db.addEvent('session', 't', 'assistant', { text: prefix + '  PRODUCTION 배포 완료  ' });
  for (const query of ['production', '"production 배포"', '없음 | production', '^production', '완료$', "'prd",
    '!staging production', '배포 production', '^"production 배포 완료"$']) {
    const [row] = searchMessages(db, { query }).results;
    assert.ok(row.excerpt.includes('PRODUCTION 배포 완료'), query);
    assert.equal(row.truncated, true);
  }
});

test('발췌와 원문의 페이지 경계에서 이모지를 온전히 유지한다', t => {
  const db = fixture();
  t.after(() => db.database.close());
  const text = '가'.repeat(500) + '🌿' + '가'.repeat(79) + 'marker' + '가'.repeat(233) + '🔍끝';
  db.addEvent('session', 't', 'user', { text });
  const [result] = searchMessages(db, { query: 'marker' }).results;
  assert.ok(result.excerpt.isWellFormed() && result.excerpt.includes('marker'));
  db.addEvent('session', 't', 'assistant', { text: 'ending' + '가'.repeat(313) + '🔍끝' });
  assert.ok(searchMessages(db, {query: 'ending'}).results[0].excerpt.isWellFormed());
  const original = '가'.repeat(7999) + '🔍끝';
  const event = db.addEvent('session', 't', 'user', { text: original });
  const args = { task_id: 't', event_id: event.id };
  const first = readMessage(db, args);
  assert.equal(first.next_offset, 7999);
  assert.match(first.message_version, /^[a-f0-9]{64}$/);
  assert.throws(() => readMessage(db, { ...args, offset: first.next_offset }), /message_version/);
  const continuation = { ...args, message_version: first.message_version };
  const rest = readMessage(db, { ...continuation, offset: first.next_offset });
  assert.equal(first.text + rest.text, original);
  assert.equal(rest.message_version, first.message_version);
  assert.throws(() => readMessage(db, { ...continuation, offset: 8000 }), /문자 경계/);
  db.updateUserEvent('t', event.id, '2026-12-09T00:00:00.000Z', { text: original.slice(0, -1) + '새' });
  assert.throws(() => readMessage(db, { ...continuation, offset: first.next_offset }), /원문이 변경.*처음부터 다시 읽으세요/);
  const edited = '수정한 짧은 원문';
  db.updateUserEvent('t', event.id, '2026-12-09T00:00:00.000Z', { text: edited });
  assert.throws(() => readMessage(db, { ...continuation, offset: first.next_offset }), /원문이 변경.*처음부터 다시 읽으세요/);
  const restarted = readMessage(db, args);
  assert.equal(restarted.text, edited);
  assert.equal(restarted.next_offset, null);
  assert.notEqual(restarted.message_version, first.message_version);
});

test('검색 한 번으로 같은 작업의 50개 메시지와 현재 제목을 가져온다', t => {
  const db = fixture();
  t.after(() => db.database.close());
  for (let i = 0; i < 50; i++) db.addEvent('s','t','user',{text:'공통 검색어'});
  const prepare = t.mock.method(db.database, 'prepare');
  const page = searchMessages(db,{query:'공통 검색어',limit:50});
  assert.equal(page.results.length,50);
  assert.ok(page.results.every(row=>row.task_title==='대화'));
  assert.equal(prepare.mock.callCount(),1);
  db.database.prepare('UPDATE task SET title=? WHERE id=?').run('새 제목','t');
  assert.equal(searchMessages(db,{query:'공통 검색어',limit:1}).results[0].task_title,'새 제목');
});

test('인계 시각의 오프셋과 소수초 표기가 달라도 실제 시각과 ID로 페이지를 넘긴다', t => {
  const db = fixture();
  t.after(() => db.database.close());
  const timestamps=['2026-12-01T00:00:00Z','2026-12-01T09:00:00+09:00',
    '2026-12-01T00:00:00.500Z','2026-11-30T23:59:59-04:00'];
  db.importEvents('s','t', timestamps.map(ts=>({ts,kind:'user',payload:{text:'시각 테스트'}})));
  const expected=[timestamps[3],timestamps[2],timestamps[1],timestamps[0]];
  let before: ReturnType<typeof searchMessages>['next_before']=null;
  for(const ts of expected){
    const result=searchMessages(db,{query:'시각 테스트',limit:1,before:before??undefined});
    assert.equal(result.results[0].ts,ts);
    before=result.next_before;
  }
  assert.equal(before,null);
});

test('소문자 t와 ±HHMM 인계 시각은 원문을 보존하고 같은 순간을 ID순으로 넘긴다', t => {
  const db = fixture();
  t.after(() => db.database.close());
  const times = [
    '2026-12-01T00:00:00.0001Z',
    '2026-12-01T09:00:00.00010+09:00',
    '2026-12-01t00:00:00.0001Z',
    '2026-12-01T09:00:00.0001+0900',
    '2026-11-30t20:30:00.0001-0330',
  ];
  const newer = '2026-12-01t09:00:00.0002+0900';
  const older = '2026-11-30T23:59:59Z';
  db.importEvents('s', 't', [...times, older, newer].map(ts => ({ ts, kind: 'user', payload: { text: '시간대' } })));
  for (const scope of [{}, { task_id: 't' }, { project_id: 'p' }]) {
    let before: ReturnType<typeof searchMessages>['next_before'] = null;
    for (const ts of [newer, ...times.toReversed(), older]) {
      const page = searchMessages(db, { query: '시간대', ...scope, limit: 1, before: before ?? undefined });
      assert.deepEqual(page.results.map(row => row.ts), [ts]);
      before = page.next_before;
    }
    assert.equal(before, null);
  }
});

test('초를 생략한 인계 시각도 압축 오프셋과 날짜 경계를 처리한다', t => {
  const db = fixture();
  t.after(() => db.database.close());
  const times = ['2026-11-30T23:59:59Z', '2026-12-01T00:00Z',
    '2026-12-01T09:00+09:00', '2026-12-01t09:00+0900', '2026-11-30T20:30-0330'];
  db.importEvents('s', 't', times.map(ts => ({ ts, kind: 'user', payload: { text: '분단위' } })));
  for (const scope of [{}, { task_id: 't' }, { project_id: 'p' }]) {
    let before: ReturnType<typeof searchMessages>['next_before'] = null;
    for (const ts of times.toReversed()) {
      const page = searchMessages(db, { query: '분단위', ...scope, limit: 1, before: before ?? undefined });
      assert.equal(page.results[0].ts, ts);
      before = page.next_before;
    }
    assert.equal(before, null);
  }
});

test('인계된 1ms 미만 시각을 반올림하지 않고 동시각은 ID로 페이지를 넘긴다', t => {
  const db = fixture();
  t.after(() => db.database.close());
  const timestamps = [
    '2026-12-01T00:00:01Z',
    '2026-12-01T00:00:00.9999Z',
    '2026-12-01T00:00:00.0009Z',
    '2026-12-01T00:00:00.0001Z',
    '2026-12-01T00:00:00.00010Z',
    '2026-12-01T09:00:00.000900+09:00',
    `2026-12-01T00:00:00.${'0'.repeat(150)}1Z`,
    '2026-12-01T00:00:00Z',
  ];
  db.importEvents('s','t',timestamps.map(ts => ({ts,kind:'user',payload:{text:'정밀 시각'}})));
  const expected = [timestamps[0],timestamps[1],timestamps[5],timestamps[2],timestamps[4],timestamps[3],timestamps[6],timestamps[7]];
  let before: ReturnType<typeof searchMessages>['next_before'] = null;
  for (const ts of expected) {
    const page = searchMessages(db,{query:'정밀 시각',limit:1,before:before??undefined});
    assert.equal(page.results[0].ts,ts);
    before = page.next_before;
  }
  assert.equal(before,null);
});

test('잘못된 원본 시각도 그대로 커서로 돌려받아 모든 페이지를 넘긴다', t => {
  const db = fixture();
  t.after(() => db.database.close());
  const timestamps = ['invalid', '', '잘못된 시각'.repeat(30), ' '.repeat(200), '2026-12-01T00:00:00Z'];
  const events = timestamps.map(ts => db.addEvent('s','t','user',{text:'원본 시각'},ts));
  let before: ReturnType<typeof searchMessages>['next_before'] = null;
  for (const event of events.toReversed()) {
    const page = searchMessages(db,{query:'원본 시각',limit:1,before:before??undefined});
    assert.equal(page.results[0].event_id,event.id);
    assert.equal(page.results[0].ts,event.ts);
    before = page.next_before;
    // The cursor must remain usable after its event is deleted.
    db.deleteUserEvent('t',event.id);
  }
  assert.equal(before,null);
  for (const ts of [undefined,null,1,{},[]]) {
    assert.throws(() => searchMessages(db,{query:'원본 시각',before:{ts,event_id:1}}),/before.ts/);
  }
});

test('작업과 프로젝트별 검색은 각 작업의 일치한 페이지까지만 본문을 검사한다', t => {
  const db = fixture();
  t.after(() => db.database.close());
  const ts = '2026-12-09T00:00:00Z';
  db.createTask({ id: 'other', project_id: 'p', title: '다른 작업', status: 'idle',
    checkpoint_md: null, created_by: 'user', created_at: ts, updated_at: ts });
  for (let i = 0; i < 1000; i++)
    db.addEvent('session', i % 2 ? 't' : 'other', 'user', { text: '회의' }, ts);
  let checks = 0;
  db.database.function('desk_search_match', (body, query) => {
    checks++;
    return body === query ? 1 : 0;
  });
  for (const scope of [{ task_id: 't' }, { project_id: 'p' }]) {
    const count = 'task_id' in scope ? 1 : 2;
    const args = { query: '회의', limit: 10, ...scope };
    checks = 0;
    const first = searchMessages(db, args);
    assert.equal(first.results.length, 10);
    assert.ok(checks <= 11 * count, String(checks));
    checks = 0;
    const next = searchMessages(db, { ...args, before: first.next_before });
    assert.equal(next.results.length, 10);
    assert.ok(checks <= 12 * count, String(checks));
    assert.ok(next.results[0].event_id < first.results[9].event_id);
  }
});

test('문자열 본문에 없는 메타데이터를 대화로 반환하지 않는다', t => {
  const db = fixture();
  t.after(() => db.database.close());
  db.addEvent('session', 't', 'assistant', { toolName: 'metadataOnly' });
  db.addEvent('session', 't', 'assistant', { text: { field: 'metadataOnly' } });
  for (const scope of [{}, { project_id: 'p' }, { task_id: 't' }])
    assert.deepEqual(searchMessages(db, { query: 'metadataOnly', ...scope }).results, []);
});

test('쓰는 중인 글에만 표시가 붙고, 턴이 끝나면 사라진다', t => {
  const db = fixture();
  t.after(() => db.database.close());
  const say = (streamId: string, more = {}) => db.addEvent('session', 't', 'assistant', { text: '답 ' + streamId, streamId, revision: 1, ...more });
  const marks = (id: number) => {
    const read = readMessage(db, { task_id: 't', event_id: id }) as Record<string, unknown>;
    const found = searchMessages(db, { query: '답' }).results.find(row => row.event_id === id) as Record<string, unknown>;
    assert.equal('incomplete' in read, 'incomplete' in found);
    return 'incomplete' in read ? read.incomplete : null;
  };
  const whole = db.addEvent('session', 't', 'assistant', { text: '답' });
  assert.deepEqual(Object.keys(readMessage(db, { task_id: 't', event_id: whole.id })),
    ['task_id', 'event_id', 'kind', 'ts', 'message_version', 'text', 'next_offset']);
  assert.deepEqual(Object.keys(searchMessages(db, { query: '답' }).results[0]),
    ['task_id', 'task_title', 'event_id', 'kind', 'ts', 'excerpt', 'truncated']);
  assert.equal(marks(say('done', { streamComplete: true }).id), null);
  for (const [state, detail] of [['turn_done'], ['interrupted'], ['closed'], ['error', { subtype: 'failed' }], ['error', { reason: 'session_lost' }]] as const) {
    // As left by a hub that did not close replies.
    const open = say(state + JSON.stringify(detail));
    assert.equal(marks(open.id), true);
    db.addEvent('session', 't', 'status', { state: 'warning' });
    db.addEvent('session', 't', 'status', { state: 'error', detail: { message: '대기 입력 전달 실패' } });
    db.addEvent('another', 't', 'status', { state, detail });
    assert.equal(marks(open.id), true, 'neither a warning, a failed follow-up nor another session ends it');
    db.addEvent('session', 't', 'status', { state, detail });
    assert.equal(marks(open.id), null, state);
  }
});

test('나눠 읽는 동안 글이 늘면 처음부터 다시 읽게 하고, 쓰는 중이면 완성을 기다리라고 알린다', t => {
  const db = fixture();
  t.after(() => db.database.close());
  const payload = (text: string, more = {}) => ({ text, streamId: 's', revision: 1, ...more });
  const event = db.addEvent('session', 't', 'assistant', payload('가'.repeat(9000)));
  const args = { task_id: 't', event_id: event.id }, first = readMessage(db, args);
  assert.deepEqual([first.next_offset, first.incomplete], [8000, true]);
  const next = { ...args, offset: 8000, message_version: first.message_version };
  db.updateAssistantEvent(event.id, payload('가'.repeat(9100)));
  assert.throws(() => readMessage(db, next), /쓰는 중.*완성된 뒤.*처음부터/);
  db.updateAssistantEvent(event.id, payload('가'.repeat(9200), { streamComplete: true }));
  assert.throws(() => readMessage(db, next), /원문이 변경되었습니다/);
  const again = readMessage(db, args);
  assert.equal(readMessage(db, { ...next, message_version: again.message_version }).text.length, 1200);
  // Finishing without a change of text leaves what was read valid.
  const same = db.addEvent('session', 't', 'assistant', payload('나'.repeat(9000)));
  const half = readMessage(db, { task_id: 't', event_id: same.id });
  db.updateAssistantEvent(same.id, payload('나'.repeat(9000), { streamComplete: true }));
  const rest = readMessage(db, { task_id: 't', event_id: same.id, offset: 8000, message_version: half.message_version });
  assert.deepEqual([rest.text.length, rest.next_offset, 'incomplete' in rest], [1000, null, false]);
});
