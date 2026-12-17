import test from 'node:test';
import assert from 'node:assert/strict';
import { comparePerformance, compareSummaries } from '../../perf-bench/compare.mts';
import { initialCardProblems } from '../../perf-bench/subagent-render.mts';
const normal = { p95FeedbackMs: 50, maxFrameGapMs: 17, framesOver50ms: 0, motionMs: 280,
  p95MotionMs: 300, p95FirstMotionMs: 50, p95TailMotionMs: 280 };
test('initial subagent rendering accepts a viewport of latest cards and the former full rendering', () => {
  const keys = ['a', 'b', 'c', 'd'];
  assert.deepEqual(initialCardProblems(keys, ['a', 'b'], 'start', true, true), []);
  assert.deepEqual(initialCardProblems(keys, ['c', 'd'], 'end', true, true), []);
  for (const edge of ['start', 'end'] as const)
    assert.deepEqual(initialCardProblems(keys, keys, edge, true, false), []);
});
test('initial subagent rendering rejects old cards, holes, duplicates, a blank viewport and wrong scroll position', () => {
  const keys = ['a', 'b', 'c', 'd'];
  for (const shown of [['b', 'c'], ['a', 'c'], ['a', 'a'], []])
    assert.ok(initialCardProblems(keys, shown, 'start', true, true).length);
  assert.ok(initialCardProblems(keys, ['a', 'b'], 'end', true, true).length);
  assert.deepEqual(initialCardProblems(keys, ['a'], 'start', true, false), ['카드가 최초 화면을 채우지 않음']);
  assert.deepEqual(initialCardProblems(keys, keys, 'start', false, true), ['최신 카드가 최초 화면에 없음']);
});
test('a slow tail cannot hide behind an unchanged median', () => {
  assert.equal(comparePerformance('columns', normal, { ...normal, p95MotionMs: 800 }).passed, false);
  assert.equal(comparePerformance('repeat', normal, { ...normal, p95TailMotionMs: 800 }).passed, false);
  assert.equal(comparePerformance('repeat', normal, { ...normal, p95FirstMotionMs: 200 }).passed, false);
});
test('a phase regression fails the report even when overall metrics pass', () => {
  const baseline = { current: normal, phases: { 'first-pass': normal, return: normal } };
  assert.equal(compareSummaries('columns', baseline, baseline).passed, true);
  const after = { current: normal, phases: { ...baseline.phases, return: { ...normal, p95MotionMs: 800 } } };
  assert.equal(compareSummaries('columns', baseline, after).passed, false);
  assert.throws(() => compareSummaries('columns', baseline, { current: normal, phases: { return: normal } }));
});
test('column animation regressions fail even when focus feedback is unchanged', () => {
  assert.equal(comparePerformance('columns', normal, { ...normal, motionMs: 400 }).passed, false);
  assert.equal(comparePerformance('columns', normal, { ...normal, motionMs: 300 }).passed, true);
});
test('continuous wheel stalls fail even when initial feedback is unchanged', () => {
  assert.equal(comparePerformance('wheel', normal, { ...normal, maxFrameGapMs: 200 }).passed, false);
  assert.equal(comparePerformance('columns', { ...normal, maxFrameGapMs: 67 }, { ...normal, maxFrameGapMs: 67, framesOver50ms: 5 }).passed, false);
});
test('frame jitter tolerance and initial feedback regressions are separate', () => {
  assert.equal(comparePerformance('wheel', normal, { ...normal, maxFrameGapMs: 24, framesOver50ms: 2 }).passed, true);
  assert.equal(comparePerformance('wheel', normal, { ...normal, p95FeedbackMs: 61 }).passed, false);
  assert.throws(() => comparePerformance('wheel', normal, { ...normal, maxFrameGapMs: NaN }));
});
test('thread completion regression still fails', () => {
  assert.equal(comparePerformance('thread', { settledMs: 100 }, { settledMs: 121 }).passed, false);
});
test('a subagent pane regression fails in its own phase, and only the same input compares', () => {
  const open = { openMs: 400, maxFrameGapMs: 100, framesOver50ms: 4 }, older = { pages: 11, posts: 140, p95PageMs: 200 }, visit = { columns: 4, medianVisitMs: 140, p95VisitMs: 150 };
  const live = { sent: 50, latencySamples: 50, p95LatencyMs: 75, maxFrameGapMs: 67, framesOver50ms: 40 };
  const baseline = { current: { openMs: 400, maxFrameGapMs: 100, framesOver50ms: 44 }, phases: { open, visit, older, live } };
  assert.equal(compareSummaries('subagents', baseline, baseline).passed, true);
  assert.equal(compareSummaries('subagents', baseline, { ...baseline, phases: { open, visit: { ...visit, medianVisitMs: 400 }, older, live } }).passed, true);
  assert.throws(() => compareSummaries('subagents', baseline, { ...baseline, phases: { open, visit: { ...visit, columns: 3 }, older, live } }), /입력량/);
  assert.equal(compareSummaries('subagents', baseline, { ...baseline, phases: { open: { ...open, openMs: 600 }, visit, older, live } }).passed, false);
  assert.equal(compareSummaries('subagents', baseline, { ...baseline, phases: { open, visit, older: { ...older, p95PageMs: 400 }, live } }).passed, false);
  assert.equal(compareSummaries('subagents', baseline, { ...baseline, phases: { open, visit, older, live: { ...live, p95LatencyMs: 200 } } }).passed, false);
  assert.throws(() => compareSummaries('subagents', baseline, { ...baseline, phases: { open, visit, older, live: { ...live, sent: 49 } } }), /입력량/);
  // 표시 지연 표본 수가 다르면 그 지표만 비교 불가로 남기고, 다른 지표는 그대로 판정한다.
  const fewer = compareSummaries('subagents', baseline, { ...baseline, phases: { open, visit, older, live: { ...live, latencySamples: 5, p95LatencyMs: 900 } } });
  assert.deepEqual([fewer.passed, 'incomparable' in fewer && fewer.incomparable], [true, ['live.p95LatencyMs']]);
  assert.equal(compareSummaries('subagents', baseline, { ...baseline, phases: { open, visit, older, live: { ...live, latencySamples: 5, framesOver50ms: 90 } } }).passed, false);
  assert.throws(() => compareSummaries('subagents', baseline, { ...baseline, phases: { open, visit, older: { ...older, posts: 139 }, live } }), /입력량/);
});

for (const scenario of ['code-panel', 'code-panel-settled']) test(`${scenario} compares each window operation separately`, () => {
  const baseline = { current: { openMs: 300, fileMs: 100, resizeMs: 80, templatesMs: 70 } };
  assert.equal(compareSummaries(scenario, baseline, baseline).passed, true);
  for (const metric of Object.keys(baseline.current) as (keyof typeof baseline.current)[]) {
    const result = compareSummaries(scenario, baseline, { current: { ...baseline.current, [metric]: baseline.current[metric] * 2 } });
    assert.deepEqual(result.checks.filter(check => !check.passed).map(check => check.metric), [metric]);
  }
});

test('permission and source-picker comparisons detect a regression in each measured action', () => {
  for (const [scenario, names] of [
    ['permission-rules', ['openMs', 'editMs', 'saveMs']],
    ['approval-queue', ['arrivalMs', 'approveMs']],
    ['code-source', ['openMs', 'branchDomMs', 'commitDomMs', 'prDomMs', 'diffMs']],
  ] as const) {
    const before = Object.fromEntries(names.map(key => [key, 100]));
    assert.equal(comparePerformance(scenario, before, before).passed, true);
    for (const key of names)
      assert.equal(comparePerformance(scenario, before, {...before, [key]: 130}).passed, false);
  }
});

test('source search compares DOM latency independently of frame scheduling', () => {
  const base={openMs:30,diffMs:30,branchDomMs:0.5,commitDomMs:0.5,prDomMs:0.5,commitFrameMs:20};
  assert.equal(comparePerformance('code-source',base,{...base,commitFrameMs:200}).passed,true);
  assert.equal(comparePerformance('code-source',base,{...base,commitDomMs:5}).passed,false);
});

test('panel baselines detect a single slow action and retained heap or DOM growth', () => {
  const current={arrivalMs:100,approveMs:120};
  const base={current,worst:{...current},retained:{jsHeapBytes:8*1024*1024,domNodes:4000}};
  assert.equal(compareSummaries('approval-queue',base,base).passed,true);
  for (const changed of [
    {...base,worst:{...current,approveMs:1500}},
    {...base,retained:{...base.retained,jsHeapBytes:58*1024*1024}},
    {...base,retained:{...base.retained,domNodes:40000}},
  ]) assert.equal(compareSummaries('approval-queue',base,changed).passed,false);
  assert.throws(()=>compareSummaries('approval-queue',base,{current}));
});

test('thread-live catches a slower reply even when the overall p95 stays flat', () => {
  const before = {p95FrameMs:130,userMs:130,assistantMs:80};
  assert.equal(comparePerformance('thread-live',before,{...before,assistantMs:125}).passed,false);
  assert.equal(comparePerformance('thread-live',before,{...before,assistantMs:86}).passed,true);
  assert.throws(()=>comparePerformance('thread-live',before,{p95FrameMs:110,userMs:110}));
});

test('thread-live rejects lost visibility and compares visible latency only with complete samples', () => {
  const current={p95FrameMs:100,userMs:100,assistantMs:100,p95VisibleMs:99,samples:20,visibleSamples:20};
  const compare = (change:Partial<typeof current>) => compareSummaries('thread-live',{current},{current:{...current,...change}});
  assert.equal(compare({visibleSamples:19}).passed,false);
  const partial={current:{...current,visibleSamples:19}};
  const result=compareSummaries('thread-live',partial,partial);
  assert.deepEqual('incomparable' in result && result.incomparable,['p95VisibleMs']);
  assert.equal(compare({p95VisibleMs:160}).passed,false);
  assert.equal(compare({p95VisibleMs:101}).passed,true);
  assert.throws(()=>compare({samples:19}));
});
