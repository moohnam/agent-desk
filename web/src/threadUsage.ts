import type { EngineUsage } from '../../shared/api.ts';
import type { UsageTarget } from '../../shared/runner-usage.ts';

/** Unknown/legacy meters cannot safely be attributed to a thread's model. */
export function threadWindows(value: EngineUsage, model: string | undefined) {
  // Codex account-wide limits do not depend on seeing a started event in the current page.
  if (value.engine === 'codex') return value.windows.filter(w => w.usedPercent !== null && w.applicability === 'all');
  if (!model || value.engine === 'agy') return [];
  return value.windows.filter(w => w.usedPercent !== null && (w.applicability === 'all'
    || (w.applicability === 'opus' || w.applicability === 'sonnet')
      && value.engine === 'claude' && new RegExp(`(?:^|[-/])${w.applicability}(?:$|[-/])`, 'i').test(model)));
}
/** Claude sometimes omits the 5-hour window; name it instead of silently dropping the row. */
export function missingWindows(value: EngineUsage) {
  return value.engine === 'claude' && !value.windows.some(w => w.label === '5시간' && w.usedPercent !== null) ? ['5시간'] : [];
}
export function threadUsageTarget(targets: UsageTarget[], source: string, runner: string) {
  const matches = targets.filter(t => (t.source ?? '') === source && t.runnerId === runner);
  return matches.length === 1 ? matches[0] : undefined;
}
