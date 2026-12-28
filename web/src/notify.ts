import { sharedOutcome, taskNotificationTransition, waitedCards, type TaskNotificationSnapshot } from './notifyTasks.ts';
import { onNoteChange } from './noteEvents.ts';
import type { WorkspaceConnectRequest } from '../../shared/workspace.ts';
import { getSharedProject } from './sharedProjects.ts';
import { legacySourceId, legacyTaskId, requestOrigin, scopeId, sharedSource, splitId } from './federation.ts';
// OS notifications for what needs the user while the desk is not in front: approval requests, agent
// questions, and tasks that finished or failed. The desktop app shows them through its own commands
// (macOS UserNotifications, granted to the hub page only; a click opens the thread); a browser through
// the Web Notifications API. Off until the user turns them on (the OS or browser asks permission then).
//
// A notification's title is the kind of thing and the task's name; its body the agent's latest
// message (or the question asked), cut short. They can show on the lock screen: macOS hides the body
// there when System Settings > Notifications > Show previews is "When Unlocked".

import { useEffect, useRef, useSyncExternalStore } from 'react';
import { legacyWorkspaceId, workspaceKey } from './workspace.ts';
import { ASK_USER } from '../../shared/protocol.ts';
import { REQUEST_TOOL } from '../../shared/compose.ts';
import type { AccessView } from '../../shared/api.ts';
import type { Approval, HubEvent, Question, TaskView } from './types.ts';

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
/** The desktop app's command call, or undefined in a browser. */
const tauri = (): Invoke | undefined => (window as { __TAURI__?: { core?: { invoke?: Invoke } } }).__TAURI__?.core?.invoke;

const PREF = 'agent-desk.notify';
/** Ids notified on this device, so two desk windows don't both show one. */
const SEEN = workspaceKey('agent-desk.notified');
/** When a desk window on this device was last in front: none notifies while one is. */
const FRONT = workspaceKey('agent-desk.front');
/** This browser can't show notifications (it refused once), kept so a reload doesn't show the bell on. */
const BROKEN = 'agent-desk.notify-broken';
const FRONT_FRESH_MS = 8000;
/** More changes than this at once (a reconnect, a runner restart) become one summary. */
const BURST = 3;

export type NotifyState = 'on' | 'off' | 'blocked' | 'unsupported';

const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());
/** The browser refused to construct a notification (Android Chrome wants a service worker): off for good. */
let broken = (() => { try { return localStorage.getItem(BROKEN) === '1'; } catch { return false; } })();

/** The saved setting, read once and kept in step with other windows (it is read on every render). */
let pref = (() => { try { return localStorage.getItem(PREF) === '1'; } catch { return false; } })();
window.addEventListener('storage', (e) => {
  if (e.key === PREF) { pref = e.newValue === '1'; changed(); }
});

function state(): NotifyState {
  if (broken || (!tauri() && typeof Notification === 'undefined')) return 'unsupported';
  if (!tauri() && Notification.permission === 'denied') return 'blocked';
  // Permission taken back in the browser (reset to "ask") turns it off too.
  return pref && (tauri() || Notification.permission === 'granted') ? 'on' : 'off';
}

/** The notification setting, kept current across this page. */
export function useNotifyState(): NotifyState {
  return useSyncExternalStore((f) => { listeners.add(f); return () => listeners.delete(f); }, state);
}

/** Turns notifications on (asking for permission first) or off; the resulting state. */
export async function setNotify(on: boolean): Promise<NotifyState> {
  if (on) {
    const t = tauri();
    let granted = false;
    try {
      granted = t ? (await t('desk_notify_permission')) === true
        : typeof Notification !== 'undefined' && (Notification.permission === 'granted' || (await Notification.requestPermission()) === 'granted');
    } catch { /* treated as refused */ }
    if (!granted) { changed(); return state(); }
  }
  pref = on;
  try { localStorage.setItem(PREF, on ? '1' : '0'); } catch { /* storage unavailable */ }
  changed();
  // One right away, so the user sees that they arrive (and how they look).
  if (on) deliver({ id: `enabled:${Date.now()}`, title: 'Agent Desk', body: '알림을 켰습니다. 데스크를 보고 있지 않을 때 이렇게 알려 드립니다.' }, () => {});
  return state();
}

/**
 * Marks this window as in front while it is, so the other desk windows on this device stay quiet;
 * cleared when it goes to the back, so what comes right after the user leaves still notifies.
 */
function trackFront() {
  let mine = '';
  const mark = () => {
    if (!document.hasFocus() || state() !== 'on') return;
    mine = String(Date.now());
    try { localStorage.setItem(FRONT, mine); } catch { /* ignore */ }
  };
  // Only this window's own mark: another window may have come to the front first.
  const leave = () => { try { if (mine && localStorage.getItem(FRONT) === mine) localStorage.removeItem(FRONT); } catch { /* ignore */ } mine = ''; };
  window.addEventListener('focus', mark);
  window.addEventListener('blur', leave);
  window.addEventListener('pagehide', leave);
  const timer = window.setInterval(mark, FRONT_FRESH_MS / 2);
  mark();
  return () => {
    window.removeEventListener('focus', mark); window.removeEventListener('blur', leave); window.removeEventListener('pagehide', leave);
    window.clearInterval(timer);
  };
}
/** A desk window on this device is in front (this one, or another within FRONT_FRESH_MS). */
function deskInFront(): boolean {
  if (document.hasFocus()) return true;
  try { return Date.now() - Number(localStorage.getItem(FRONT) ?? 0) < FRONT_FRESH_MS; } catch { return false; }
}

/** Claims `id` for this window, or false when another window on this device already showed it. */
function claim(id: string): boolean {
  try {
    const now = Date.now();
    const seen = JSON.parse(localStorage.getItem(SEEN) ?? '{}') as Record<string, number>;
    if (seen[id]) return false;
    for (const [k, t] of Object.entries(seen)) if (now - t > 60 * 60_000) delete seen[k];
    seen[id] = now;
    localStorage.setItem(SEEN, JSON.stringify(seen));
  } catch { /* storage unavailable: show it */ }
  return true;
}

interface Note { id: string; title: string; body: string; taskId?: string }

/** Shows `n` unless notifications are off or a desk window is in front. Claim its ids first. */
function show(n: Note, open: (taskId: string) => void) {
  if (state() !== 'on' || deskInFront()) return;
  deliver(n, open);
}

function deliver(n: Note, open: (taskId: string) => void) {
  try {
    const t = tauri();
    const id = workspaceKey(n.id);
    if (t) { t('desk_notify', { id, title: n.title, body: n.body, task: n.taskId ? n.taskId : null }).catch(() => {}); return; }
    const note = new Notification(n.title, { body: n.body, tag: id });
    note.onclick = () => { window.focus(); if (n.taskId) open(n.taskId); note.close(); };
  } catch {
    broken = true;
    try { localStorage.setItem(BROKEN, '1'); } catch { /* ignore */ }
    changed();
  }
}

const name = (t: TaskView | undefined) => (t ? t.title.trim() || `${t.project_name}#${t.seq}` : '작업');
/** Titles of shared threads are text of others too, so only the number shows. */
const sharedName = (t: TaskView | undefined) => t ? `${t.project_name}#${t.seq}` : '공유 스레드';
/** One line, short enough for a notification. */
const clip = (text: unknown, max = 180) => {
  const s = (typeof text === 'string' ? text : '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
/**
 * Notifies, while no desk window is in front, of what changes in the hub's state: new approval
 * requests and questions, and tasks that finish or fail. The state loaded at start notifies nothing;
 * a burst of changes (after a reconnect or a runner restart) comes as one summary. Every change is
 * claimed, shown or not, so a window behind doesn't show what the user saw in another.
 * `open`: the task's thread, for a click on a browser notification.
 */
export function useDeskNotifications(hub: { synced: number; tasks: Map<string, TaskView>; approvals: Map<string, Approval>; questions: Map<string, Question>;
  onEvent: (fn: (e: HubEvent) => void) => () => void; access: AccessView | null; gone: Set<string> }, open: (taskId: string) => void, workspaceRequests: WorkspaceConnectRequest[] = [], enabled = true) {
  const prev = useRef<{ access: Set<string>; workspace: Set<string>; approvals: Set<string>; waited: Set<string>; questions: Set<string>; tasks: Map<string, TaskNotificationSnapshot>;
    /** My open requests per shared thread. */ mine: Map<string, Set<number>> } | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  /** Each task's latest agent message seen live; events reach this before the state they come with renders. */
  const said = useRef(new Map<string, string>());
  const saidEvent = useRef(new Map<string, number>());
  const latestInput = useRef(new Map<string, number>());
  /** Ends of my shared requests seen live and not told yet. */
  const ended = useRef<{ taskId: string; seq: number; failed: boolean }[]>([]);
  useEffect(() => {
    if (hub.synced) for (const values of [said.current, saidEvent.current, latestInput.current]) {
      for (const id of values.keys()) if (!hub.tasks.has(id)) values.delete(id);
    }
  }, [hub.synced, hub.tasks]);
  useEffect(trackFront, []);
  // The desktop app: a clicked notification opens its task's thread.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const raw = (e as CustomEvent<{ task?: string }>).detail?.task;
      if (!raw) return;
      const parsed = /^workspace:([a-zA-Z0-9-]*):([a-zA-Z0-9-]+)$/.exec(raw);
      const workspace = parsed?.[1] ?? '', task = parsed?.[2] ?? raw;
      openRef.current(workspace ? scopeId(legacySourceId(workspace),task) : legacyTaskId(task));
    };
    window.addEventListener('desk-notification-open', onOpen);
    return () => window.removeEventListener('desk-notification-open', onOpen);
  }, []);
  useEffect(() => {
    const url = new URL(location.href), rawTask = url.searchParams.get('openTask');
    const task=rawTask?(splitId(rawTask)[0]?rawTask:legacyWorkspaceId?scopeId(legacySourceId(legacyWorkspaceId),rawTask):legacyTaskId(rawTask)):null;
    if (!task || !hub.tasks.has(task)) return;
    openRef.current(task);url.searchParams.delete('openTask');history.replaceState(null,'',url);
  }, [hub.synced, hub.tasks]);
  useEffect(() => {
    const remember = (e: HubEvent) => {
      if (hub.gone.has(e.task_id)) return;
      // The text of a shared thread never leaves the desk's own window.
      if (sharedSource(e.task_id)) {
        const outcome = sharedOutcome(e);
        if (outcome) ended.current.push({ taskId: e.task_id, ...outcome });
        return;
      }
      if (e.kind === 'user') latestInput.current.set(e.task_id, Math.max(latestInput.current.get(e.task_id) ?? 0, e.id));
      const text = e.kind === 'assistant' || e.kind === 'update' ? clip(e.payload?.text) : '';
      if (text && e.id >= (saidEvent.current.get(e.task_id) ?? 0)) {
        said.current.set(e.task_id, text);
        saidEvent.current.set(e.task_id, e.id);
      }
    };
    const offEvents = hub.onEvent(remember);
    const offChanges = onNoteChange(change => {
      if (change.type === 'event_updated') remember(change.event);
    });
    return () => { offEvents(); offChanges(); };
  }, [hub.onEvent, hub.gone]);
  useEffect(() => {
    if (!enabled || !hub.synced) return;
    const before = prev.current;
    const cards = new Set<string>(), others = new Set<string>();
    for (const a of hub.approvals.values()) (a.tool_name === REQUEST_TOOL && before?.waited.has(a.id) ? cards : others).add(a.task_id);
    for (const q of hub.questions.values()) if (!before?.questions.has(q.id)) others.add(q.task_id);
    const transitions = new Map([...hub.tasks].map(([id, t]) => [id,
      taskNotificationTransition(t, before?.tasks.get(id), latestInput.current.get(id), cards.has(id) && !others.has(id))]));
    const now = {
      access: new Set(hub.access?.requests.map((r) => r.id)),
      workspace: new Set(workspaceRequests.map(r=>`${r.linkId}:${r.id}`)),
      approvals: new Set(hub.approvals.keys()),
      waited: waitedCards(hub.approvals.values(), id => hub.tasks.get(id)?.status, before?.waited),
      questions: new Set(hub.questions.keys()),
      tasks: new Map([...transitions].map(([id, transition]) => [id, transition.snapshot])),
      mine: new Map([...hub.tasks].flatMap(([id, t]) => {
        const me = t.shared && getSharedProject(t.project_id)?.me;
        return me ? [[id, new Set(t.shared!.requests.filter(r => r.author === me).map(r => r.seq))] as const] : [];
      })),
    };
    prev.current = now;
    const finished = ended.current.splice(0);
    if (!before) return;
    const notes: (Note & { kind: 'ask' | 'done' | 'error' })[] = [];
    for (const request of workspaceRequests) {
      const key=`${request.linkId}:${request.id}`;
      if (!before.workspace.has(key)) notes.push({kind:'ask',id:'workspace:'+key,title:'응답 필요 · 공유 러너 연결 요청',
        body:clip(`${request.workspaceName} · ${request.name} · ${request.ownerName}`)});
    }
    const latest = (taskId: string, fallback: string) => said.current.get(taskId) || fallback;
    // Another device asking to connect (this Mac's pages only get these).
    for (const r of hub.access?.requests ?? []) {
      if (!before.access.has(r.id)) notes.push({ kind: 'ask', id: `access:${r.id}`, title: `접속 요청 · ${r.name}`, body: `${r.ip}에서 데스크 접속을 요청했습니다. 앱의 다른 기기 연결에서 확인하세요.` });
    }
    for (const a of hub.approvals.values()) {
      const t = hub.tasks.get(a.task_id);
      if (before.approvals.has(a.id)) continue;
      if (requestOrigin(a.task_id) !== 'own') {
        notes.push({ kind: 'ask', id: `approval:${a.id}`, title: sharedName(t), body: '승인이 필요합니다', taskId: a.task_id });
        continue;
      }
      const asked = a.tool_name === ASK_USER ? clip(a.input?.questions?.[0]?.question) : '';
      notes.push(a.tool_name === ASK_USER
        ? { kind: 'ask', id: `approval:${a.id}`, title: `질문 · ${name(t)}`, body: asked || latest(a.task_id, '에이전트가 답을 기다립니다'), taskId: a.task_id }
        : { kind: 'ask', id: `approval:${a.id}`, title: `승인 요청 · ${name(t)}`, body: [`${a.tool_name} 실행 승인을 기다립니다`, said.current.get(a.task_id)].filter(Boolean).join(' · '), taskId: a.task_id });
    }
    for (const q of hub.questions.values()) {
      if (before.questions.has(q.id)) continue;
      const t = hub.tasks.get(q.task_id);
      notes.push({ kind: 'ask', id: `question:${q.id}`, title: `질문 · ${name(t)}`, body: clip(q.text) || '에이전트가 답을 기다립니다', taskId: q.task_id });
    }
    for (const [id, t] of hub.tasks) {
      const was = before.tasks.get(id);
      if (!was || t.shared) continue;
      const transition = transitions.get(id)!;
      for (const ask of transition.asked) notes.push({ kind: 'ask', id: `ask:${ask.event_id}`, title: `질문 · ${name(t)}`, body: clip(ask.text) || '에이전트가 답을 기다립니다', taskId: id });
      if (transition.done) {
        notes.push({ kind: 'done', id: `done:${id}:${t.updated_at}`, title: `작업 끝남 · ${name(t)}`, body: latest(id, '답을 마쳤습니다'), taskId: id });
      }
      if (was.status !== 'error' && t.status === 'error') notes.push({ kind: 'error', id: `error:${id}:${t.updated_at}`, title: `오류 · ${name(t)}`, body: '오류로 멈췄습니다', taskId: id });
    }
    // Missed while the page was not connected: the newest post tells how my open request ended.
    for (const [id, seqs] of before.mine) {
      const outcome = sharedOutcome(hub.tasks.get(id)?.last_event);
      if (outcome && seqs.has(outcome.seq) && !now.mine.get(id)?.has(outcome.seq)) finished.push({ taskId: id, ...outcome });
    }
    for (const { taskId, seq, failed } of finished) {
      const t = hub.tasks.get(taskId);
      if (t) notes.push({ kind: failed ? 'error' : 'done', id: `shared:${taskId}:${seq}`, title: sharedName(t), body: failed ? '요청이 실패했습니다' : '요청이 끝났습니다', taskId });
    }
    const fresh = notes.filter((n) => claim(n.id));
    if (!fresh.length) return;
    const go = (taskId: string) => openRef.current(taskId);
    // Many changes at once (a reconnect, a runner restart): one summary, no flood.
    if (fresh.length > BURST) {
      const count = (k: string) => fresh.filter((n) => n.kind === k).length;
      const parts = [['ask', '응답 대기'], ['done', '작업 끝남'], ['error', '오류']]
        .map(([k, label]) => (count(k) ? `${label} ${count(k)}건` : '')).filter(Boolean);
      show({ id: 'summary', title: 'Agent Desk', body: parts.join(' · ') }, go);
      return;
    }
    for (const n of fresh) show(n, go);
  }, [hub.synced, hub.tasks, hub.approvals, hub.questions, hub.access, workspaceRequests]);
}
