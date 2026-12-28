import { compareEvents } from './federation.ts';
import { ALERT_STATES } from '../../shared/events.ts';
import { matchesSearchText } from '../../shared/search-query.ts';
import { noteRevision } from './noteEvents.ts';
import type { ColumnFilter, HubEvent, PlacedPost, Post, PostKind, TaskView } from './types.ts';

/**
 * Merges two id-ordered event lists, dropping duplicates and keeping at most `cap` newest. A held
 * event stays the same object unless a newer note revision, a whole version of a clipped event or the
 * answer to a question arrives; an answer once known is kept.
 * Nothing new: `a` itself.
 * So `a` is the list already held, `b` what was just fetched, older or newer.
 */
export function mergeEvents(a: HubEvent[], b: HubEvent[], cap = Infinity, compare = compareEvents): HubEvent[] {
  if (!b.length) return a;
  const last = a[a.length - 1];
  let out: HubEvent[];
  if ((!last || compare(last, b[0]) < 0) && b.every((e, i) =>
    !noteRevision(e) && (i === 0 || compare(b[i - 1], e) < 0))) {
    // All newer and in order (a live batch): append without a Map and a sort.
    out = a.concat(b);
  } else {
    const byId = new Map<number, HubEvent>();
    for (const e of a) byId.set(e.id, e);
    let changed = false;
    for (const e of b) {
      const held = byId.get(e.id);
      if (held) {
        const previous = noteRevision(held) ?? 0;
        const revision = noteRevision(e) ?? 0;
        const ended = e.payload?.streamComplete && !held.payload?.streamComplete;
        if (revision < previous || (revision === previous && !ended && !(held.payload?.clipped && !e.payload?.clipped))) {
          if (!e.resolution || held.resolution) continue;
          byId.set(e.id, { ...held, resolution: e.resolution });
          changed = true;
          continue;
        }
      }
      byId.set(e.id, held?.resolution && !e.resolution ? { ...e, resolution: held.resolution } : e);
      changed = true;
    }
    if (!changed && a.length <= cap) return a;
    out = [...byId.values()].sort(compare);
  }
  return out.length > cap ? out.slice(-cap) : out;
}

/** Thread paging uses native IDs, even when delayed runner timestamps arrive out of order. */
export function mergeTaskEvents(a:HubEvent[],b:HubEvent[]):HubEvent[] {
  return mergeEvents(a,b,Infinity,(x,y)=>x.id-y.id);
}

function postKind(e: HubEvent): PostKind | null {
  switch (e.kind) {
    case 'user': return 'user';
    case 'assistant': case 'update': return 'assistant';
    case 'approval': return e.payload.decision === 'pending' ? 'approval' : null;
    case 'question': return e.payload.decision === 'pending' ? 'question' : null;
    case 'status': return ALERT_STATES.includes(e.payload.state) ? 'alert' : null;
    default: return null;
  }
}

/**
 * Status events with nothing to say: empty turns from background task notices and repeated
 * session starts, which older hubs recorded on every turn.
 */
function isNoise(e: HubEvent, prev: Post | undefined): boolean {
  if (e.kind !== 'status') return false;
  if (e.payload.state === 'turn_done' && e.payload.detail?.num_turns === 0) return true;
  if (e.payload.state === 'started' && prev) {
    const last = prev.activity[prev.activity.length - 1];
    return last?.kind === 'status' && last.payload.state === 'started';
  }
  return false;
}

/**
 * Turns the displayed event stream into posts while preserving its order. Tool calls, results and
 * routine status changes attach to the preceding post of the same task; an approval
 * decision attaches to its request, and a question's cancellation or answer to the question.
 * An answer (`user` event with `answers`) still gets its own post as well.
 * Async question resolution uses ID order independently of the feed display timestamps.
 * A question the hub sent with its answer (`resolution`) keeps that one.
 */
export function buildPosts(events: HubEvent[]): Post[] {
  // Invalid legacy payloads are warnings, never answers. Keep the original records untouched.
  if (events.some(e => !e.payload || typeof e.payload !== 'object' || Array.isArray(e.payload)))
    events = events.map(e => !e.payload || typeof e.payload !== 'object' || Array.isArray(e.payload)
      ? { ...e, kind: 'status', payload: { state: 'warning', detail: { message: '손상된 기록을 표시할 수 없습니다.' } } } : e);
  // Decisions may arrive after an intervening assistant card; attach proof by
  // session + tool ID rather than whichever card happens to be last.
  // A rule never shows a card first, so an older `whitelist` decision on a card was the user's own.
  const asked = new Set(events.filter(e=>e.kind==='approval'&&e.payload.decision==='pending').map(e=>e.payload.approvalId));
  const grants = new Map(events.filter(e=>e.kind==='approval'&&(e.payload.mcpConsent||e.payload.whitelist&&!asked.has(e.payload.approvalId))&&e.payload.toolUseId)
    .map(e=>[`${e.session_id}:${e.payload.toolUseId}`,e.payload.whitelist?{whitelist:e.payload.whitelist}:{mcpConsent:e.payload.mcpConsent}]));
  const grantedTools = new Set<string>();
  if(grants.size)events=events.map(e=>{
    const key=`${e.session_id}:${e.payload.toolUseId}`,proof=e.kind==='tool'&&grants.get(key);
    if(!proof)return e;
    grantedTools.add(key);return {...e,payload:{...e.payload,...proof}};
  });
  const posts: Post[] = [];
  const lastByTask = new Map<string, Post>();
  const requests = new Map<string, Post>();
  const questions = new Map<string, Post>();
  /** Explicit answers resolve one question; queued replies resolve only their captured range. */
  const asyncAsks = new Map<number, Post>();
  for (const e of events) {
    if (e.kind === 'approval' && e.payload.decision !== 'pending') {
      const req = requests.get(e.payload.approvalId);
      if (req) { req.resolution = e; continue; }
      if((e.payload.whitelist||e.payload.mcpConsent)&&grantedTools.has(`${e.session_id}:${e.payload.toolUseId}`))continue;
    }
    if (e.kind === 'question' && e.payload.decision !== 'pending') {
      const q = questions.get(e.payload.questionId);
      if (q) { q.resolution ??= e; continue; }
    }
    if (e.kind === 'user' && e.payload.answers) {
      const q = questions.get(e.payload.answers);
      if (q && !q.resolution) q.resolution = e;
    }
    if (isNoise(e, lastByTask.get(e.task_id))) continue;
    const kind = postKind(e);
    if (!kind) {
      lastByTask.get(e.task_id)?.activity.push(e);
      continue;
    }
    const post: Post = { id: e.id, taskId: e.task_id, kind, event: e, activity: [], parent: lastByTask.get(e.task_id),
      ...(e.resolution && { resolution: e.resolution }) };
    posts.push(post);
    lastByTask.set(e.task_id, post);
    if (kind === 'approval') requests.set(e.payload.approvalId, post);
    if (kind === 'question') questions.set(e.payload.questionId, post);
    if (kind === 'assistant' && e.payload.questions?.length) asyncAsks.set(e.id, post);
  }
  if (!asyncAsks.size) return posts;
  // Feed display order may follow timestamps. Resolve questions in event-ID order instead.
  const pending = new Map<string, Map<number, Post>>();
  const candidates = events.filter(e => e.kind === 'user' || asyncAsks.has(e.id)).sort((a,b)=>a.id-b.id);
  for (const e of candidates) {
    const ask = asyncAsks.get(e.id);
    if (ask) {
      if (!pending.has(e.task_id)) pending.set(e.task_id,new Map());
      pending.get(e.task_id)!.set(e.id,ask);
    } else if (e.kind === 'user' && !Object.hasOwn(e.payload,'request')) {
      const open = pending.get(e.task_id);
      if (!open) continue;
      for (const [id,q] of open) {
        if (e.payload.async_question_id !== undefined && e.payload.async_question_id !== id) continue;
        if (e.payload.async_question_id === undefined && e.payload.async_question_watermark != null && id > e.payload.async_question_watermark) continue;
        q.resolution ??= e; open.delete(id);
      }
    }
  }
  return posts;
}

/** Attaches answers that a column's kinds leave out to the held questions they settle. */
export function settleQuestions(events: HubEvent[], from: HubEvent[]): HubEvent[] {
  const open = new Set(events.filter(e => !e.resolution && (e.kind === 'question' || e.payload?.questions?.length)).map(e => e.task_id));
  const answers = new Set(from.filter(e => e.kind === 'user' && open.has(e.task_id)));
  if (!answers.size) return events;
  const settled = new Map(buildPosts([...events, ...answers])
    .flatMap(p => p.resolution && answers.has(p.resolution) ? [[p.id, p.resolution] as const] : []));
  return settled.size ? events.map(e => settled.has(e.id) ? { ...e, resolution: settled.get(e.id) } : e) : events;
}

export function postText(p: Post): string {
  const pl = p.event.payload;
  return String(pl.text ?? pl.toolName ?? pl.detail?.message ?? '');
}

export function matches(f: ColumnFilter, p: Post, task: TaskView | undefined): boolean {
  if (f.taskIds?.length && !f.taskIds.includes(p.taskId)) return false;
  if (f.kinds?.length && !f.kinds.includes(p.kind)) return false;
  if (f.projectIds?.length && (!task || !f.projectIds.includes(task.project_id))) return false;
  if (f.statuses?.length && (!task || !f.statuses.includes(task.status))) return false;
  if (f.query?.trim() && !matchesSearchText(f.query, postText(p))) return false;
  return true;
}

const CHAIN_MAX = 3;

/**
 * Lays out a feed column like a timeline of conversations: runs of consecutive posts from the
 * same task are connected, at most CHAIN_MAX per run. Like the rest of the feed, a run reads
 * newest first, so a reply sits above the post it answers. Threads keep chat order (placeThread).
 *
 * Runs are cut from the oldest post up, so a new post only joins or starts the top run: the runs
 * below keep their posts (and their oldest post, the group's key) instead of all shifting by one.
 */
export function placeFeed(newestFirst: Post[]): PlacedPost[] {
  const runs: Post[][] = [];
  for (let j = newestFirst.length; j > 0;) {
    let i = j - 1;
    while (i > 0 && j - i < CHAIN_MAX && newestFirst[i - 1].taskId === newestFirst[j - 1].taskId
      && newestFirst[i - 1].parent === newestFirst[i]) i--;
    runs.push(newestFirst.slice(i, j));
    j = i;
  }
  return runs.reverse().flatMap((run) => run.map((post, k) => ({ post, up: k > 0, down: k < run.length - 1 })));
}

/** A thread is one continuous conversation, oldest first. */
export function placeThread(posts: Post[]): PlacedPost[] {
  return posts.map((post, k) => ({ post, up: k > 0, down: k < posts.length - 1 }));
}
