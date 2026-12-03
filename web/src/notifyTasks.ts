import type { TaskView } from './types.ts';

export type TaskNotificationSnapshot = { status: string; highestAsk: number; latestInput: number; turnAsks: Set<number> };
type Task = Pick<TaskView, 'status' | 'pending_ask' | 'pending_asks' | 'last_event'>;
const busy = (status: string) => status === 'running' || status === 'waiting';

/** Keep unanswered questions across turns, but only this turn's questions suppress its completion. */
export function taskNotificationTransition(task: Task, before?: TaskNotificationSnapshot, latestInput = 0) {
  const pending = task.pending_asks ?? (task.pending_ask ? [task.pending_ask] : []);
  // Event IDs increase within a task. Falling back from answered B to older A is not a new question,
  // including on older servers that only expose pending_ask.
  const asked = before ? pending.filter(ask => ask.event_id > before.highestAsk) : [];
  latestInput = Math.max(latestInput, before?.latestInput ?? 0, task.last_event?.kind === 'user' ? task.last_event.id : 0);
  const newInput = latestInput > (before?.latestInput ?? 0);
  const turnAsks = new Set(!before || newInput || (!busy(before.status) && busy(task.status)) ? [] : before.turnAsks);
  // #now can start the next input without an observable idle -> running transition.
  for (const ask of before ? asked : busy(task.status) ? pending : []) {
    if (ask.event_id > latestInput) turnAsks.add(ask.event_id);
  }
  const event = task.last_event as { kind?: string; payload?: { state?: string } | null } | null;
  const interrupted = event?.kind === 'status' && (event.payload?.state === 'interrupted' || event.payload?.state === 'closed');
  const done = !!before && busy(before.status) && (task.status === 'idle' || task.status === 'done')
    && !pending.some(ask => turnAsks.has(ask.event_id)) && !interrupted;
  return {
    snapshot: { status: task.status, latestInput, highestAsk: Math.max(before?.highestAsk ?? 0, ...pending.map(ask => ask.event_id)), turnAsks },
    asked, done,
  };
}
