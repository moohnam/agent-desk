import type { HubEvent, TaskView } from './types.ts';

/** How a request of mine to a shared thread ended, when this post says so and I did not stop it myself. */
export function sharedOutcome(event: Pick<HubEvent, 'kind' | 'payload'> | null | undefined): { seq: number; failed: boolean } | undefined {
  const shared = event?.payload?.shared, failed = event?.kind === 'status' && event.payload?.state === 'error';
  return shared?.mine && (failed || event?.kind === 'assistant') ? { seq: shared.seq, failed } : undefined;
}

export type TaskNotificationSnapshot = { status: string; highestAsk: number; latestInput: number; turnAsks: Set<number>;
  /** Its end was told while a card for sending a desk_request still waited; answering that card ends nothing more. */ told: boolean };
type Task = Pick<TaskView, 'status' | 'pending_ask' | 'pending_asks' | 'last_event' | 'last_user_message_id' | 'last_turn_input_id'>;
const busy = (status: string) => status === 'running' || status === 'waiting';

/**
 * Which cards their task has already waited on. One the state brings just before its task's own change is new:
 * the task is not back at it. Those there at the first look count as old.
 */
export function waitedCards(cards: Iterable<{ id: string; task_id: string }>, status: (taskId: string) => string | undefined, before?: Set<string>) {
  return new Set([...cards].filter(card => !before || before.has(card.id) || status(card.task_id) === 'waiting').map(card => card.id));
}
/**
 * Keep unanswered questions across turns, but only this turn's questions suppress its completion.
 * `oldCards`: all the task waits on is cards for sending a desk_request it waited on before (`waitedCards`).
 */
export function taskNotificationTransition(task: Task, before?: TaskNotificationSnapshot, latestInput = 0, oldCards = false) {
  const pending = task.pending_asks ?? (task.pending_ask ? [task.pending_ask] : []);
  // Event IDs increase within a task. Falling back from answered B to older A is not a new question,
  // including on older servers that only expose pending_ask.
  const asked = before ? pending.filter(ask => ask.event_id > before.highestAsk) : [];
  latestInput = Math.max(task.last_user_message_id ?? 0, latestInput, before?.latestInput ?? 0, task.last_event?.kind === 'user' ? task.last_event.id : 0);
  const newInput = latestInput > (before?.latestInput ?? 0);
  const turnAsks = new Set(!before || newInput || (!busy(before.status) && busy(task.status)) ? [] : before.turnAsks);
  // #now can start the next input without an observable idle -> running transition.
  for (const ask of before ? asked : busy(task.status) ? pending : []) {
    if (ask.event_id > latestInput) turnAsks.add(ask.event_id);
  }
  if (task.last_turn_input_id !== undefined) {
    turnAsks.clear();
    for (const ask of pending) if (ask.event_id > (task.last_turn_input_id ?? 0)) turnAsks.add(ask.event_id);
  }
  const event = task.last_event as { kind?: string; payload?: { state?: string } | null } | null;
  const interrupted = event?.kind === 'status' && (event.payload?.state === 'interrupted' || event.payload?.state === 'closed');
  // A turn that went on past such a card goes back to waiting when it ends.
  const rests = oldCards && before?.status === 'running' && task.status === 'waiting';
  const ended = !!before && busy(before.status) && !before.told && (task.status === 'idle' || task.status === 'done');
  const done = !asked.length && (rests || ended)
    && !pending.some(ask => turnAsks.has(ask.event_id)) && !interrupted;
  return {
    snapshot: { status: task.status, latestInput, highestAsk: Math.max(before?.highestAsk ?? 0, ...pending.map(ask => ask.event_id)), turnAsks,
      told: task.status === 'waiting' && (rests && done || !!before?.told) },
    asked, done,
  };
}
