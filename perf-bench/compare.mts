export const panelMetrics: Record<string,string[]> = {
  'permission-rules': ['openMs', 'editMs', 'saveMs'],
  'approval-queue': ['arrivalMs', 'approveMs'],
  'code-source': ['openMs', 'branchDomMs', 'commitDomMs', 'prDomMs', 'diffMs'],
};

export function isCodePanelScenario(scenario: string) {
  return scenario === 'code-panel' || scenario === 'code-panel-settled';
}

/** Same-environment comparisons; small absolute tolerances cover frame scheduling jitter. */
export function comparePerformance(scenario: string, before: Record<string, number>, after: Record<string, number>) {
  const metrics = scenario === 'thread-live' ? ['p95FrameMs', 'userMs', 'assistantMs'] : Object.hasOwn(panelMetrics,scenario) ? panelMetrics[scenario] : scenario === 'table-preview' ? ['openMs', 'pageMs', 'graphMs'] : isCodePanelScenario(scenario) ? ['openMs', 'fileMs', 'resizeMs', 'templatesMs'] : scenario === 'thread' ? ['settledMs'] : scenario === 'subagents' ? ['openMs', 'maxFrameGapMs', 'framesOver50ms'] : [
    'p95FeedbackMs', 'maxFrameGapMs', 'framesOver50ms',
    ...(scenario === 'columns' ? ['motionMs', 'p95MotionMs'] : []),
    ...(scenario === 'repeat' ? ['p95FirstMotionMs', 'p95TailMotionMs'] : []),
  ];
  return compareMetrics(metrics, before, after);
}

function compareMetrics(metrics: string[], before: Record<string, number>, after: Record<string, number>) {
  const checks = metrics.map(metric => {
    const previous = before[metric], current = after[metric];
    if (!Number.isFinite(previous) || !Number.isFinite(current) || previous < 0 || current < 0)
      throw new Error(`유효하지 않은 성능 지표: ${metric}`);
    const tolerance = metric.endsWith('DomMs') ? 1 : metric === 'jsHeapBytes' ? 1024*1024 : metric === 'domNodes' ? 100 : metric === 'maxFrameGapMs' ? 8 : metric === 'framesOver50ms' ? 2 : /motion/i.test(metric) || ['p95FrameMs','p95VisibleMs','userMs','assistantMs','openMs', 'fileMs', 'resizeMs', 'templatesMs', 'p95PageMs', 'p95LatencyMs', 'pageMs', 'graphMs','editMs','saveMs','arrivalMs','approveMs','diffMs'].includes(metric) ? 17 : 0;
    const limit = Math.max(previous * 1.2, previous + tolerance);
    return { metric, previous, current, limit, passed: current <= limit };
  });
  return { checks, passed: checks.every(check => check.passed) };
}

type Summary = { worst?: Record<string,number>; retained?: Record<string,number>; current: Record<string, number>; phases?: Record<string, Record<string, number>> };
export function compareSummaries(scenario: string, before: Summary, after: Summary) {
  const overall = comparePerformance(scenario, before.current, after.current);
  if (scenario === 'thread-live') {
    const a = before.current, b = after.current;
    if (!a.samples || a.samples !== b.samples) throw Error('기준 결과와 메시지 수가 다릅니다.');
    for (const row of [a,b]) {
      if (!Number.isInteger(row.visibleSamples) || row.visibleSamples < 1 || row.visibleSamples > row.samples)
        throw Error('화면에 나타난 메시지 수가 유효하지 않습니다.');
    }
    const previous = a.samples - a.visibleSamples, current = b.samples - b.visibleSamples;
    overall.checks.push({metric:'offscreen', previous, current, limit:previous, passed:current<=previous});
    overall.passed &&= current <= previous;
    if (previous || current) return {...overall, incomparable: ['p95VisibleMs']};
    const visible = compareMetrics(['p95VisibleMs'], a, b);
    overall.checks.push(...visible.checks);
    overall.passed &&= visible.passed;
  }
  for (const section of ['worst', 'retained'] as const) {
    const prev=before[section], next=after[section];
    if (!prev && !next) continue;
    if (!prev || !next) throw new Error('기준 결과에 측정 항목이 없습니다: '+section);
    const keys=section==='worst' ? panelMetrics[scenario] : ['jsHeapBytes','domNodes'];
    const comparison=compareMetrics(keys,prev,next);
    overall.checks.push(...comparison.checks.map(check=>({...check,metric:section+'.'+check.metric})));
    overall.passed &&= comparison.passed;
  }
  if (scenario !== 'columns' && scenario !== 'repeat' && scenario !== 'subagents') return overall;
  // 같은 입력량끼리만 비교한다: 보낸 실시간 단계, 읽은 기록 글 수, 방문한 컬럼 수.
  if (scenario === 'subagents') for (const [phase, key] of [['live', 'sent'], ['older', 'posts'], ['visit', 'columns']] as const)
    if (before.phases?.[phase]?.[key] !== after.phases?.[phase]?.[key]) throw new Error(`기준 결과와 입력량이 다릅니다: ${phase}.${key}`);
  // 표시 지연은 보낸 순간 불러온 컬럼의 단계만 표본이 된다. 표본 수가 다르면 그 지표만 비교 불가로 남긴다.
  const incomparable = scenario === 'subagents' && before.phases?.live?.latencySamples !== after.phases?.live?.latencySamples ? ['live.p95LatencyMs'] : [];
  const names = Object.keys(after.phases ?? {});
  if (!names.length || names.length !== Object.keys(before.phases ?? {}).length)
    throw new Error('기준 결과의 측정 단계가 다릅니다.');
  const phases = Object.fromEntries(names.map(phase => {
    if (!before.phases?.[phase]) throw new Error(`기준 결과에 단계가 없습니다: ${phase}`);
    const metrics = scenario === 'columns' ? ['motionMs', 'p95MotionMs'] : scenario === 'subagents'
      // 방문 시간은 표본이 회차당 컬럼 수뿐이고 감속된 프레임 단위로 흔들려 기록만 한다. 방문한 컬럼 수는 입력량으로 맞춘다.
      ? ({ open: ['openMs', 'maxFrameGapMs', 'framesOver50ms'], visit: [], older: ['p95PageMs'],
        live: ['p95LatencyMs', 'maxFrameGapMs', 'framesOver50ms'] } as Record<string, string[]>)[phase]
      : ['p95FirstMotionMs', 'p95TailMotionMs'];
    if (!metrics) throw new Error(`알 수 없는 측정 단계입니다: ${phase}`);
    return [phase, compareMetrics(metrics.filter(metric => !incomparable.includes(`${phase}.${metric}`)), before.phases[phase], after.phases![phase])];
  }));
  return { ...overall, phases, ...(incomparable.length && { incomparable }), passed: overall.passed && Object.values(phases).every(result => result.passed) };
}
