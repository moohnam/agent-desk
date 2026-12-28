import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { confirmedMissingTask, keepTaskDraft } from '../../web/src/draftRetention.ts';

const remote = 'w:remote-runner:task';
const draft = {taskId:remote,value:'unsent',at:1};
const state = (overrides:Record<string,unknown>={}) => ({
  tasks:new Map<string,unknown>(),questions:new Map<string,unknown>(),approvals:new Map<string,unknown>(),
  gone:new Set<string>(),availableSources:new Set<string>(['']),...overrides,
});

test('cold-start remote outage retains every task draft until that source returns',()=>{
  const offline=state();
  for(const key of [`reply:${remote}`,`handoff:${remote}`,'question:w:remote-runner:question','ask:w:remote-runner:approval'])
    assert.equal(keepTaskDraft(key,draft,offline),true,key);
  const back=state({availableSources:new Set(['','remote-runner'])});
  for(const key of [`reply:${remote}`,`handoff:${remote}`,'question:w:remote-runner:question','ask:w:remote-runner:approval'])
    assert.equal(keepTaskDraft(key,draft,back),false,key);
});

test('link gap retains old plain drafts; explicit removal prunes them',()=>{
  const old={...draft,taskId:'old-task'};
  const gap=state();
  for(const key of ['reply:old-task','handoff:old-task','question:old-question','ask:old-approval'])
    assert.equal(keepTaskDraft(key,old,gap),true,key);
  const removed=state({gone:new Set(['old-task'])});
  assert.equal(keepTaskDraft('reply:old-task',old,removed),false);
  assert.equal(keepTaskDraft('handoff:old-task',old,removed),false);
  assert.equal(confirmedMissingTask('old-task',false,new Set([''])),false);
  assert.equal(confirmedMissingTask(remote,false,new Set([''])),false);
  assert.equal(confirmedMissingTask(remote,false,new Set(['remote-runner'])),true);
});

test('a successful source preserves active drafts and clears answered questions or deleted tasks',()=>{
  const active=state({tasks:new Map([[remote,{}]]),availableSources:new Set(['','remote-runner'])});
  assert.equal(keepTaskDraft(`reply:${remote}`,draft,active),true);
  assert.equal(keepTaskDraft('question:w:remote-runner:question',draft,active),false);
  assert.equal(keepTaskDraft('ask:w:remote-runner:approval',draft,active),false);
  const waiting=state({...active,questions:new Map([['w:remote-runner:question',{}]])});
  assert.equal(keepTaskDraft('question:w:remote-runner:question',draft,waiting),true);
  const offline=state({tasks:new Map([[remote,{}]])});
  assert.equal(keepTaskDraft('question:w:remote-runner:question',draft,offline),true);
});

test('a shared thread keeps its draft while access may return, and loses it with its server',()=>{
  const shared=new Set(['remote-runner']),back=new Set(['','remote-runner']);
  const revoked=state({shared,gone:new Set([remote]),availableSources:back});
  assert.equal(keepTaskDraft(`reply:${remote}`,draft,revoked),true);
  assert.equal(keepTaskDraft('question:w:remote-runner:question',draft,revoked),false);
  assert.equal(keepTaskDraft(`reply:${remote}`,draft,state({shared,availableSources:new Set([''])})),true,'로그인 유효 기간만 끝난 경우');
  assert.equal(keepTaskDraft(`reply:${remote}`,draft,state({ended:shared})),false);
  assert.equal(keepTaskDraft('reply:local',{...draft,taskId:'local'},state({ended:shared,tasks:new Map([['local',{}]])})),true);
});

/** Windows of one browser. A window hears of the others' writes only when the test says so. */
function windows() {
  const items = new Map<string, string>(), all: { hear: () => void }[] = [];
  const code = ts.transpileModule(readFileSync(new URL('../../web/src/drafts.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const open = () => {
    const exports: Record<string, any> = {}, on: Record<string, (event: any) => void> = {}, missed: (string | null)[] = [];
    const window = { hear: () => { for (const newValue of missed.splice(0)) on.storage({ key: 'agent-desk.drafts.v1', newValue }); }, missed };
    runInNewContext(code, { exports, require: (name: string) => name === 'react' ? { useRef: (current: unknown) => ({ current }), useEffect: (run: () => void) => run() } : { workspaceKey: (key: string) => key }, setTimeout: () => 1, clearTimeout() {}, Date,
      addEventListener: (name: string, fn: (event: any) => void) => { on[name] = fn; },
      localStorage: { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value); all.forEach(w => w !== window && (w as typeof window).missed.push(value)); } } });
    all.push(window);
    return { ...exports as typeof import('../../web/src/drafts.ts'), hear: window.hear, save: exports.flushDrafts, read: () => exports.getDraft('reply:t')?.text,
      write: (text: string) => exports.setDraft('reply:t', { text }, { taskId: 't', empty: !text }) };
  };
  return { open, stored: () => JSON.parse(items.get('agent-desk.drafts.v1') ?? '{}')['reply:t']?.value.text, items };
}
test('한 창에서 보낸 글을 비워도 다른 창에서 막 고친 글은 두 창과 저장소에 남는다', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const start = () => { const w = windows(), sent = w.open(), other = w.open(); sent.write('보낸 글'); sent.save(); other.hear(); t.mock.timers.tick(1000); return { w, sent, other }; };
  // The other window saved before, or after, the sent text is dropped here.
  for (const first of ['other', 'sent'] as const) {
    const { w, sent, other } = start();
    other.write('보낸 글 더'); sent.write('');
    if (first === 'other') { other.save(); sent.save(); } else { sent.save(); other.save(); }
    sent.hear(); other.hear();
    assert.deepEqual([w.stored(), sent.read(), other.read()], ['보낸 글 더', '보낸 글 더', '보낸 글 더'], first);
  }
  // Nothing was written elsewhere: it is gone from both.
  const { w, sent, other } = start();
  sent.write(''); sent.save(); other.hear();
  assert.deepEqual([w.stored(), sent.read(), other.read()], [undefined, undefined, undefined]);
});
test('다른 창이 저장해도 내용이 같은 초안은 같은 객체로 남고, 그 뒤 고친 글은 여전히 가려낸다', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const w = windows(), one = w.open(), other = w.open(), told: unknown[] = [];
  one.setDraft('reply:t', { text: '글', line: { path: 'a.ts', line: 3 } }, { taskId: 't', empty: false }); one.save(); other.hear();
  const kept = one.getDraft('reply:t');
  one.useDraftSync('reply:t', value => told.push(value));
  t.mock.timers.tick(1000);
  other.setDraft('reply:u', { text: '다른 스레드' }, { taskId: 'u', empty: false }); other.save(); one.hear();
  assert.equal(one.getDraft('reply:t'), kept);
  // Written and put back there: only its time is new, and with it nothing counts as written elsewhere.
  const same = { text: '글', line: { path: 'a.ts', line: 3 } };
  other.write('글!'); other.setDraft('reply:t', same, { taskId: 't', empty: false }); other.save(); one.hear();
  assert.equal(one.getDraft('reply:t'), kept); assert.deepEqual(told, []);
  assert.equal(one.draftsWithPrefix('reply:t')[0].at, Date.now());
});
test('보낸 글을 비우다 다른 창의 글을 되살리면 입력란에는 되살린 글을 알린다', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const w = windows(), sent = w.open(), other = w.open(); let shown: any = { text: '보낸 글' };
  sent.write('보낸 글'); sent.save(); other.hear(); t.mock.timers.tick(1000);
  sent.useDraftSync('reply:t', value => { shown = value; });
  other.write('보낸 글 더'); other.save();
  sent.setSharedDraft('reply:t', null, { empty: true, now: true });
  assert.deepEqual([shown?.text, sent.read(), w.stored()], ['보낸 글 더', '보낸 글 더', '보낸 글 더']);
  // The same content given again is heard as the value given: a thumbnail is drawn when its bytes come.
  const again = { text: '보낸 글 더' }; sent.setSharedDraft('reply:t', again, { taskId: 't', empty: false }); assert.equal(shown, again);
});
test('되살리는 것은 입력란에 새로 쓴 글뿐이고, 요청 기록과 같은 글은 되살리지 않는다', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const after = (key: string, value: unknown, theirs: unknown) => {
    const w = windows(), sent = w.open(), other = w.open(), set = (at: typeof sent, value: unknown, shared?: object) => at.setDraft(key, value, { empty: false, shared });
    set(sent, value); sent.save(); other.hear(); t.mock.timers.tick(1000);
    set(other, theirs, { audience: { visibility: 'project', users: [] } }); other.save();
    sent.setDraft(key, null, { empty: true }); sent.save(); other.hear();
    // Copied: the windows' objects are of another realm.
    return [sent.getDraft(key), JSON.parse(w.items.get('agent-desk.drafts.v1')!)[key]?.value, other.getDraft(key)].map(value => value && JSON.parse(JSON.stringify(value)));
  };
  const gone = [undefined, undefined, undefined], all = (value: unknown) => [value, value, value];
  assert.deepEqual(after('shared-send:t', { text: '글', id: '1', unsure: true }, { text: '다른 글', id: '1', unsure: true, edited: true }), gone);
  assert.deepEqual(after('images:reply:t', [{ id: '1' }], [{ id: '1' }, { id: '2' }]), gone);
  assert.deepEqual(after('drawer', '보낸 글', '보낸 글'), gone, '함께 고른 것만 다른 경우');
  assert.deepEqual(after('drawer', '보낸 글', '보낸 글 더'), all('보낸 글 더'));
  for (const key of ['reply:t', 'channel-chat:c']) assert.deepEqual(after(key, { text: '보낸 글' }, { text: '보낸 글 더' }), all({ text: '보낸 글 더' }), key);
  assert.deepEqual(after('note-edit:t:1', '보낸 글', '보낸 글 더'), all('보낸 글 더'));
});
