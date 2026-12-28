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
    runInNewContext(code, { exports, require: (name: string) => name === 'react' ? {} : { workspaceKey: (key: string) => key }, setTimeout: () => 1, clearTimeout() {}, Date,
      addEventListener: (name: string, fn: (event: any) => void) => { on[name] = fn; },
      localStorage: { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value); all.forEach(w => w !== window && (w as typeof window).missed.push(value)); } } });
    all.push(window);
    return { hear: window.hear, save: exports.flushDrafts, read: () => exports.getDraft('reply:t')?.text,
      write: (text: string) => exports.setDraft('reply:t', { text }, { taskId: 't', empty: !text }) };
  };
  return { open, stored: () => JSON.parse(items.get('agent-desk.drafts.v1') ?? '{}')['reply:t']?.value.text };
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
