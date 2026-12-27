import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPosts, matches, mergeEvents } from '../../web/src/posts.ts';
import type { EventKind, HubEvent, TaskView } from '../../web/src/types.ts';

let nextId = 1;
const ev = (kind: EventKind, payload: Record<string, any>, task_id = 't1'): HubEvent =>
  ({ id: nextId++, session_id: `s-${task_id}`, task_id, ts: '2026-10-29T10:00:00.000Z', kind, payload });

test('tool calls and routine status attach to the post before them', () => {
  const posts = buildPosts([
    ev('user', { text: '해 줘' }),
    ev('tool', { toolUseId: 'u1', name: 'Bash', input: {} }),
    ev('tool_result', { toolUseId: 'u1', isError: false, text: 'ok' }),
    ev('assistant', { text: '했어요' }),
    ev('status', { state: 'turn_done', detail: { num_turns: 1 } }),
  ]);
  assert.deepEqual(posts.map((p) => [p.kind, p.activity.length]), [['user', 2], ['assistant', 1]]);
});

test('an approval decision folds into its request; warnings and errors are alerts', () => {
  const posts = buildPosts([
    ev('approval', { approvalId: 'a1', toolName: 'Bash', input: {}, decision: 'pending' }),
    ev('approval', { approvalId: 'a1', toolName: 'Bash', decision: 'allowed' }),
    ev('status', { state: 'warning', detail: { message: '경고' } }),
    ev('status', { state: 'error', detail: { message: '실패' } }),
  ]);
  assert.deepEqual(posts.map((p) => p.kind), ['approval', 'alert', 'alert']);
});

test('posts of different tasks do not take each other\'s activity', () => {
  const posts = buildPosts([
    ev('user', { text: 'a' }, 't1'),
    ev('user', { text: 'b' }, 't2'),
    ev('tool', { toolUseId: 'u1', name: 'Read', input: {} }, 't1'),
  ]);
  assert.deepEqual(posts.map((p) => [p.taskId, p.activity.length]), [['t1', 1], ['t2', 0]]);
});

test('one reply resolves the whole async question batch without changing another task', () => {
  const questions = [{ title: '환경?', options: ['개발'] }, { title: '시점?', options: ['내일'] }];
  const other = ev('assistant', { text: '다른 질문', questions }, 't2');
  const ask = ev('assistant', { text: '두 질문', questions });
  const reply = ev('user', { text: '1. 개발\n\n2. 내일' });
  const posts = buildPosts([other, ask, reply]);
  assert.equal(posts[0].resolution, undefined);
  assert.equal(posts[1].resolution, reply);
  assert.equal(posts[1].event.payload.questions.length, 2);
});

test('merging keeps id order, drops duplicates and caps to the newest', () => {
  const [a, b, c, d] = [1, 2, 3, 4].map((id) => ({ ...ev('user', { text: String(id) }), id }));
  assert.deepEqual(mergeEvents([a, b], [c, d]).map((e) => e.id), [1, 2, 3, 4]);
  assert.deepEqual(mergeEvents([a, c], [b, c, d], 3).map((e) => e.id), [2, 3, 4]);
});

test('merging a page already held keeps the same objects, unless it brings a cut event whole', () => {
  const [a, b] = [1, 2].map((id) => ({ ...ev('tool', { name: 'Bash', clipped: true }), id }));
  const held = [a, b];
  assert.equal(mergeEvents(held, [{ ...a }, { ...b }]), held);
  const whole = { ...ev('tool', { name: 'Bash' }), id: 2 };
  const merged = mergeEvents(held, [{ ...a }, whole]);
  assert.equal(merged[0], a);
  assert.equal(merged[1], whole);
  assert.equal(mergeEvents([whole], [b])[0], whole);
});

test('merging notes keeps the latest revision even if an older page arrives whole', () => {
  const original = ev('user', { text: 'first', revision: 0 });
  const latest = { ...original, payload: { text: 'last…', revision: 2, clipped: true } };
  const whole = { ...original, payload: { text: 'last version', revision: 2 } };
  assert.equal(mergeEvents([original], [latest])[0], latest);
  assert.equal(mergeEvents([latest], [original])[0], latest);
  assert.equal(mergeEvents([latest], [whole])[0], whole);
});

test('moving an older note to its edit time replaces it without duplicating the post', () => {
  const original = { ...ev('user', { text: 'first', revision: 0 }), ts: '2026-01-01' };
  const next = { ...ev('user', { text: 'second', revision: 0 }), ts: '2026-01-02' };
  const edited = { ...original, edited_at: '2026-01-03', payload: { text: 'first revised', revision: 1 } };
  assert.deepEqual(mergeEvents([original, next], [edited]), [next, edited]);
});

test('a column filter matches by task, kind, status and text', () => {
  const [post] = buildPosts([ev('assistant', { text: 'Fixed the build' })]);
  const task = { id: 't1', project_id: 'p1', status: 'done', title: 'CI' } as TaskView;
  assert.ok(matches({ taskIds: ['t1'], kinds: ['assistant'], statuses: ['done'], query: 'build' }, post, task));
  assert.ok(!matches({ statuses: ['running'] }, post, task));
  assert.ok(!matches({ query: 'ci' }, post, task), 'only what the post says is searched, not its task title');
  assert.ok(!matches({ query: 'deploy' }, post, task));
  assert.ok(!matches({ query: 'fxd bld' }, post, task), 'plain words are found as written');
  assert.ok(matches({ query: "'fxd 'bld" }, post, task), 'fuzzy terms, all required');
  assert.ok(matches({ query: 'deploy | ^fixed' }, post, task), 'alternatives and a line prefix');
});


test('an explicit async reply resolves only its question while ordinary messages close every pending question', () => {
  const questions = [{ title: '방향', options: ['A', 'B'] }];
  const a = ev('assistant', { text: '첫 질문', questions });
  const b = ev('assistant', { text: '둘째 질문', questions });
  const explicit = ev('user', { text: 'A', async_question_id: a.id });
  const posts = buildPosts([a, b, explicit]);
  assert.equal(posts[0].resolution, explicit);
  assert.equal(posts[1].resolution, undefined);
  const generic = ev('user', { text: '다음으로' });
  const closed = buildPosts([a, b, generic]);
  assert.equal(closed[0].resolution, generic);
  assert.equal(closed[1].resolution, generic);
  const missing = buildPosts([a, b, { ...explicit, payload: { ...explicit.payload, async_question_id: 999999 } }]);
  assert.ok(missing.slice(0, 2).every(post => !post.resolution));
});


test('explicit question answers override a watermark without closing other questions', () => {
  const a=ev('assistant',{text:'A',questions:[{title:'A'}]});
  const b=ev('assistant',{text:'B',questions:[{title:'B'}]});
  const answer=ev('user',{text:'B 답',async_question_id:b.id,async_question_watermark:a.id});
  const posts=buildPosts([a,b,answer]);
  assert.equal(posts.find(p=>p.id===a.id)!.resolution,undefined);
  assert.equal(posts.find(p=>p.id===b.id)!.resolution?.id,answer.id);
});


test('question resolution uses IDs without changing timestamp display order',()=>{
 const a=ev('assistant',{text:'A',questions:[{title:'A'}]});
 const reply=ev('user',{text:'답'});
 const future=ev('assistant',{text:'B',questions:[{title:'B'}]});
 const ordered=[future,reply,a];
 const posts=buildPosts(ordered);
 assert.deepEqual(posts.map(p=>p.id),ordered.map(e=>e.id));
 assert.equal(posts.find(p=>p.id===a.id)!.resolution?.id,reply.id);
 assert.equal(posts.find(p=>p.id===future.id)!.resolution,undefined);
});

test('nonobject payloads are warnings and cannot resolve questions',()=>{
 const ask=ev('assistant',{text:'A',questions:[{title:'A'}]});
 for(const payload of [null,false,0,'text',[]]) {
  const posts=buildPosts([ask,ev('user',payload as any)]);
  assert.equal(posts[0].resolution,undefined);
  assert.equal(posts[1].kind,'alert');
 }
});

test('a consent grant marks its tool once, and a rule saved by hand is not an automatic grant', () => {
  const mcpConsent = { name: 'desk', source: 'desk', generation: 1, tool: 'read' }, savedRules = { rules: [], revision: 'r', at: 'now' };
  const call = (id: string, payload: object) => ev('approval', { approvalId: id, toolName: 'mcp__desk', decision: 'allowed', toolUseId: id, ...payload });
  const posts = buildPosts([
    ev('user', { text: '해 줘' }),
    ev('tool', { toolUseId: 'auto', name: 'mcp__desk__read', input: {} }),
    call('auto', { mcpConsent }),
    ev('tool', { toolUseId: 'saved', name: 'mcp__desk__read', input: {} }),
    ev('approval', { approvalId: 'saved', toolName: 'mcp__desk', input: {}, decision: 'pending' }),
    call('saved', { savedRules }),
    ev('tool', { toolUseId: 'older', name: 'mcp__desk__read', input: {} }),
    ev('approval', { approvalId: 'older', toolName: 'mcp__desk', input: {}, decision: 'pending' }),
    call('older', { whitelist: savedRules }),
    ev('approval', { approvalId: 'waited', toolName: 'mcp__desk', input: {}, decision: 'pending' }),
    call('waited', { mcpConsent }),
  ]);
  assert.deepEqual(posts.map(p => p.kind), ['user', 'approval', 'approval', 'approval']);
  assert.equal(posts[1].activity[0].payload.whitelist, undefined, 'an older rule saved from its card');
  assert.deepEqual(posts[0].activity.map(e => [e.kind, e.payload.mcpConsent, e.payload.whitelist]),
    [['tool', mcpConsent, undefined], ['tool', undefined, undefined]]);
  assert.deepEqual(posts.slice(1).map(p => [p.resolution?.payload.savedRules, p.resolution?.payload.mcpConsent]),
    [[savedRules, undefined], [undefined, undefined], [undefined, mcpConsent]]);
});
