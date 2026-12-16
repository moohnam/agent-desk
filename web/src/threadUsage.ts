import type { EngineUsage } from '../../shared/api.ts';
import type { UsageTarget } from '../../shared/runner-usage.ts';

// The runner labels AGY buckets with the provider's group name and a normalized window.
// Don't guess a group from a next-turn alias or an unfamiliar provider label.
export function agyUsageGroup(model: string | undefined) {
  if (model && /^gemini-[a-z0-9]/i.test(model)) return 'Gemini Models';
  if (model && /^(claude|gpt)-[a-z0-9]/i.test(model)) return 'Claude and GPT models';
}

export function threadWindows(value: EngineUsage, model: string | undefined) {
  if (value.engine === 'agy') {
    const group = agyUsageGroup(model);
    if (!group) return [];
    return value.windows.filter(w => w.usedPercent !== null && w.applicability === undefined
      && (w.label === group + ' · 5시간' || w.label === group + ' · 주간'));
  }
  if (value.engine === 'pi') return [];
  // Account-wide limits remain valid without a started event in the loaded history.
  return value.windows.filter(w => w.usedPercent !== null && (w.applicability === 'all'
    || (w.applicability === 'opus' || w.applicability === 'sonnet')
      && value.engine === 'claude' && !!model && new RegExp(`(?:^|[-/])${w.applicability}(?:$|[-/])`, 'i').test(model)));
}
/** Claude sometimes omits the 5-hour window; name it instead of silently dropping the row. */
export function missingWindows(value: EngineUsage) {
  return value.engine === 'claude' && !value.windows.some(w => w.label === '5시간' && w.usedPercent !== null) ? ['5시간'] : [];
}
export function threadUsageTarget(targets: UsageTarget[], source: string, runner: string) {
  const matches = targets.filter(t => (t.source ?? '') === source && t.runnerId === runner);
  return matches.length === 1 ? matches[0] : undefined;
}
