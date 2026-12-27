// The hub's HTTP and SSE contract with the web UI: what /api/state, /api/feed and the event
// stream carry. Event payloads are a type parameter: the hub keeps them `unknown` until read, the
// web UI reads them loosely.

import type { Effort, EngineName, ModelName, PermissionMode } from './compose.ts';
import type { EventKind } from './events.ts';
import type { BackgroundTask, SubagentInfo } from './protocol.ts';

export type TaskStatus = 'idle' | 'running' | 'waiting' | 'done' | 'error';

export interface Project { id: string; name: string; root_path: string; created_at: string; shared?: import('./collaboration.ts').SharedProjectInfo }

export interface Task {
  id: string; project_id: string; title: string; status: TaskStatus;
  checkpoint_md: string | null; created_by: string; created_at: string; updated_at: string;
  kind?: 'note';
  /** The task's number within its project (1, 2, …); `@project#seq` names it. */
  seq: number;
}

export interface WireEvent<P = unknown> {
  id: number; session_id: string; task_id: string; ts: string; kind: EventKind; payload: P; edited_at?: string;
  /** In a narrowed feed, on a question: the event that settled it, which the filter may leave out. */
  resolution?: WireEvent<P>;
}

export interface AgentRequestEndpoint {
  workspace_id: string;
  task_id: string;
  label: string;
  title: string;
}
export interface AgentRequestPair {
  from: AgentRequestEndpoint;
  to: AgentRequestEndpoint;
  can_grant: boolean;
}
export interface AgentRequestGrant {
  id: string;
  from: AgentRequestEndpoint;
  to: AgentRequestEndpoint;
  approved_by: string;
  expires_at: string;
}

export interface Approval<I = unknown> {
  permission?: import('./permissions.ts').PermissionRequest;
  queue_order?: number;
  id: string; session_id: string; task_id: string; tool_name: string; input: I;
  status: 'pending' | 'allowed' | 'denied' | 'cancelled' | 'expired' | 'lost'; created_at: string;
}

/** A question an attached (MCP) agent asked the user; it waits for the answer. */
export interface Question {
  queue_order?: number;
  id: string; session_id: string; task_id: string; text: string;
  status: 'pending' | 'answered' | 'cancelled'; answer: string | null; created_at: string; answered_at: string | null;
}

/**
 * A waiting message's kind: 'handoff', the desk's request for a handoff summary, sent as is;
 * 'reset', the first message of a fresh session that replaces this one (컨텍스트 재구성).
 */
export type QueuedKind = 'handoff' | 'reset';

/** Optional queue receipt for the message just sent, absent when it was delivered directly. */
/** `answered`: the message went to the agent as the answer to its waiting question. */
export interface MessageReceipt { queued_id?: string; answered?: boolean; notice?: string }

/** Immutable text selected from a note and attached to an agent message. */
export type NoteContext = { title: string; text: string }[];

/** Independent, read-only content; never an agent task or session. */
export interface Channel {
  id: string; name: string; source: 'push' | 'feed'; feed_url: string | null; enabled: boolean;
  created_at: string; updated_at: string; last_checked_at: string | null; last_success_at: string | null;
  last_error: string | null; next_poll_at: string | null;
  /** Shared by every client of this hub; monotonic, in hub receipt order. */
  read_through_id: number; latest_entry_id: number; unread_count: number;
  /** One persistent agent conversation, created only when the user first asks. */
  conversation_task_id?: string | null;
}
export interface ChannelEntry {
  id: number; channel_id: string; external_id: string; title: string; body: string;
  url: string | null; author: string | null; published_at: string | null;
  received_at: string; updated_at: string;
}
export interface ChannelEntryInput {
  external_id: string; title?: string; body: string; url?: string | null;
  author?: string | null; published_at?: string | null;
}
export const CHANNEL_CONTEXT_MAX_ENTRIES = 20;
/** Immutable source snapshots attached to a user message, separate from compose commands. */
export interface ChannelContext { channel_id: string; channel_name: string; entries: ChannelEntry[] }
export interface ChannelMessageInput { text: string; entry_ids?: number[]; project_id?: string }
export interface ChannelInput { name: string; source: 'push' | 'feed'; feed_url?: string; enabled?: boolean }
/** Only create/rotate returns the producer token, once. */
export interface ChannelTokenReceipt { channel: Channel; token: string | null }
export interface ChannelEntryPage { entries: ChannelEntry[]; more: boolean; total: number }
export interface ChannelIngestReceipt { created: number; updated: number; unchanged: number }

export interface TaskView<E = WireEvent> extends Task {
  project_name: string;
  /** Actual session working directory, preserved when the task changes projects. */
  cwd?: string;
  engine: string | null;
  permission_mode: PermissionMode | null;
  /** Model alias (Claude) or family (Codex, agy) and effort; null: the engine's default. */
  model: ModelName | null;
  effort: Effort | null;
  live: boolean;
  /** The session a scheduled reply is intended to continue. */
  reply_session_id?: string;
  request_wait?: 'waiting' | 'pending';
  request_wait_reason?: 'question';
  /** Increases on every manual title save, including a save of the same text. */
  title_revision?: number;
  runner_id?: string; runner_label?: string; runner_connected?: boolean; delivery_pending?: number;
  /** 'external': a terminal session attached over MCP; the app only answers its questions. */
  source: 'app' | 'external' | null;
  /** The newest event, for its time and kind; its payload is left out (null) to keep the task list light. */
  last_event: E | null;
  pending_approvals: number;
  pending_questions: number;
  /** A Codex async question waiting for my next message, which answers it; null when none. */
  last_user_message_id?: number | null;
  last_turn_input_id?: number | null;
  pending_asks?: { event_id: number; text: string; ts: string; queue_order?: number }[];
  pending_ask: { event_id: number; text: string; ts: string; queue_order?: number } | null;
  /** Messages waiting for the running turn to end (#later), oldest first. */
  queued: { async_question_id?: number; async_question_watermark?: number; async_question_ids?: number[]; id: string; text: string; created_at: string; scheduled_at?: string; repeat?: import('./scheduled-reply.ts').Series; kind?: QueuedKind; channel_entry_count?: number; note_context_count?: number }[];
  /** What the agent left running between turns (subagents, background commands); the session stays open meanwhile. */
  background: BackgroundTask[];
  /** Only on threads of a shared server. */
  shared?: import('./collaboration.ts').SharedTaskInfo;
}

/** Desk-wide defaults for new tasks of each engine; null leaves the choice to the engine. */
export type Settings = Record<EngineName, { model: ModelName | null; effort: Effort | null }>;

export type RunnerConnectionProblem = 'unreachable' | 'authentication' | 'token' | 'disconnected';

/**
 * A subagent or background command one of a task's sessions started (protocol SubagentInfo).
 * `detailed`: the runner reports it (Claude); otherwise only its start and end are known.
 */
export interface Subagent extends SubagentInfo {
  /** Older command output or completion summary can be requested when its card is shown. */
  body_deferred?: true;
  /** SHA-256 of command/output/summary; unlike updated_at it identifies the body. */
  body_hash?: string;
  session_id: string; task_id: string; detailed: boolean; created_at: string; updated_at: string;
}
/** Send counts, chip labels and state for every row, with inline bodies for recent cards. */
export function subagentPreviews(items: Subagent[]): Subagent[] {
  const command = (s: Subagent) => s.type === 'shell' || s.type === 'local_bash';
  const recent = new Set([
    ...items.filter(s => command(s) && s.status === 'running').slice(-8),
    ...items.filter(s => !command(s) && s.status !== 'running')
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 8),
  ]);
  return items.map(s => {
    if (recent.has(s)) return s;
    if (command(s) && (s.command || s.output || s.summary)) {
      const {command: _command, output: _output, summary: _summary, ...meta} = s;
      return {...meta, body_deferred: true};
    }
    if (!command(s) && s.status !== 'running' && s.summary) {
      const {summary: _summary, ...meta} = s;
      return {...meta, body_deferred: true};
    }
    return s;
  });
}

/** A step of a subagent's conversation, kept like a thread event (`kind` user, assistant, tool, tool_result). */
export interface SubagentEvent<P = unknown> extends WireEvent<P> { subagent_id: string }

export type HubMessage<E = WireEvent, A = Approval> =
  | { type: 'event'; event: E }
  | { type: 'event_updated'; event: E }
  | { type: 'event_removed'; task_id: string; event_id: number }
  | { type: 'task'; task: TaskView<E> }
  | { type: 'project'; project: Project }
  | { type: 'subagent'; subagent: Subagent }
  | { type: 'subagent_event'; event: SubagentEvent }
  | { type: 'approval'; approval: A }
  | { type: 'question'; question: Question }
  | { type: 'permission_rules'; revision: string }
  | { type: 'runner'; connected: boolean; problem?: RunnerConnectionProblem }
  | { type: 'runners'; runners: import('./remote.ts').RemoteRunnerView[] }
  | { type: 'channel'; channel: Channel }
  | { type: 'channel_entry'; entry: ChannelEntry }
  | { type: 'channel_removed'; channel_id: string }
  /** Tasks and projects deleted, with everything recorded for them. */
  | { type: 'removed'; taskIds: string[]; projectIds: string[] }
  /** Shared threads and projects this member can no longer read. Unlike `removed`, they can come back. */
  | { type: 'access_revoked'; taskIds: string[]; projectIds: string[] }
  /** Devices asking to connect and devices let in; sent to this Mac's own pages only. */
  | ({ type: 'access' } & AccessView);

/** A device without a token asking to connect; `code` shows on both screens to tell requests apart. */
export interface AccessRequest { id: string; name: string; ip: string; code: string; created_at: string }
/** A device let in with a token of its own. `connections`: its open desk pages. */
export interface AccessDevice { id: string; name: string; created_at: string; last_seen_at: string | null; last_ip: string | null; connections: number }
export interface AccessView { requests: AccessRequest[]; devices: AccessDevice[] }

/** GET /api/state. `client.local`: the request came from this machine (no access token needed). */
export interface DeskState<E = WireEvent, A = Approval> {
  projects: Project[]; tasks: TaskView<E>[]; approvals: A[]; questions: Question[];
  channels?: Channel[];
  runner: { connected: boolean; problem?: RunnerConnectionProblem }; client?: { local: boolean };
  /** For this Mac's own pages only. */
  access?: AccessView;
}

/** What a feed column shows; empty or missing fields mean no restriction. */
export interface FeedFilter { taskIds?: string[]; projectIds?: string[]; statuses?: string[]; kinds?: string[]; q?: string }

/** A feed filter as /api/feed query parameters: comma lists, and `q` a search. */
export function feedParams(f: FeedFilter): Record<string, string> {
  const p: Record<string, string> = {};
  if (f.taskIds) p.task = f.taskIds.join(',');
  if (f.projectIds) p.project = f.projectIds.join(',');
  if (f.statuses) p.status = f.statuses.join(',');
  if (f.kinds) p.kind = f.kinds.join(',');
  if (f.q) p.q = f.q;
  return p;
}

/** The feed filter in query parameters (feedParams), read through `get`. */
export function parseFeedParams(get: (name: string) => string | null): FeedFilter {
  const list = (name: string) => get(name)?.split(',').filter(Boolean);
  return { taskIds: list('task'), projectIds: list('project'), statuses: list('status'), kinds: list('kind'), q: get('q')?.trim() || undefined };
}

/** A desk skill: skills/<name>/SKILL.md plus optional scripts, which every engine reads. */
export interface SkillFile { path: string; size: number; executable: boolean }
export interface Skill { name: string; description: string; files: SkillFile[]; updated_at: string; error?: string }

export interface UsageWindow { applicability?: 'all' | 'opus' | 'sonnet' | 'unknown'; label: string; usedPercent: number | null; resetsAt: string | null }
export type EngineAuth = 'authenticated' | 'signed-out' | 'unknown';
export interface EngineUsage { engine: EngineName; plan: string | null; windows: UsageWindow[]; error?: string; fetchedAt: string; auth?: EngineAuth }
