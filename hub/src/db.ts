import { HttpError } from './errors.ts';
import { InputOrigin } from './input-origin.ts';
import { initQueueOrder, queueOrder, type QueueKind } from './queue-order.ts';
import type { DatabaseSync } from 'node:sqlite';
import { ReusingDatabase } from './sqlite.ts';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Approval, Channel, ChannelContext, ChannelEntry, ChannelEntryInput, ChannelIngestReceipt, FeedFilter, NoteContext, Project, QueuedKind, Question, Task, TaskStatus, WireEvent } from '../../shared/api.ts';
import { REQUEST_TOOL, type Effort, type ModelName, type PermissionMode } from '../../shared/compose.ts';
import { ALERT_STATES, type EventKind } from '../../shared/events.ts';
import { matchesSearchText } from '../../shared/search-query.ts';

/** An event as stored; its payload is checked where it is read. */
export type Event = WireEvent;
type EventRow = Omit<Event, 'payload' | 'edited_at'> & { payload_json: string; edited_at?: string | null };
function readEventRow({ payload_json, edited_at, ...event }: EventRow): Event {
  try {
    const payload = JSON.parse(payload_json);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid payload');
    return { ...event, ...(edited_at && { edited_at }), payload };
  }
  catch { return { ...event, kind: 'status', payload: { kind: 'status', state: 'warning', detail: { message: '손상된 기록을 표시할 수 없습니다.', original_kind: event.kind } } }; }
}

export interface Session {
  id: string; task_id: string; engine: string; engine_session_id: string | null; cwd: string;
  source: 'app' | 'external'; status: TaskStatus; runner_id: string; created_at: string;
  permission_mode: PermissionMode;
  /** Claude model alias and reasoning effort; null leaves the choice to Claude Code. */
  model: ModelName | null; effort: Effort | null;
}
export interface ChannelRecord {
  id: string; name: string; source: 'push' | 'feed'; feed_url: string | null; enabled: number;
  token_hash: string | null; created_at: string; updated_at: string;
  last_checked_at: string | null; last_success_at: string | null; last_error: string | null;
  next_poll_at: string | null; etag: string | null; last_modified: string | null;
  failure_count: number; read_through_id: number;
  conversation_task_id?: string | null;
}
/** A value with long strings, long lists, and deep nesting cut: enough for a one-line summary. */
const clipText = (text: string) => text.length > 300 ? `${text.slice(0, 300)}…` : text;
function clip(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return clipText(v);
  if (!v || typeof v !== 'object') return v;
  if (depth >= 3) return '…';
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => clip(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clip(x, depth + 1)]));
}

/**
 * An event as feed columns and live streams get it: attachments and tool events keep what their
 * summary shows. `clipped` marks a payload the thread can fetch whole.
 */
export function feedEvent(e: Event): Event {
  const p = e.payload as Record<string, unknown>;
  if (e.kind === 'user' && (p.channel_context || p.note_context)) {
    const channel = p.channel_context as ChannelContext | undefined;
    const notes = p.note_context as NoteContext | undefined;
    return { ...e, payload: { ...p,
      ...(channel && { channel_context: { ...channel, entries: channel.entries.map(entry => ({ ...entry, body: '' })) } }),
      ...(notes && { note_context: notes.map(({ title }) => ({ title: clipText(title), text: '' })) }),
      clipped: true,
    } };
  }
  if (e.kind === 'tool') return { ...e, payload: { ...p, input: clip(p.input), clipped: true } };
  if (e.kind === 'tool_result' && typeof p.text === 'string' && p.text.length > 500) {
    return { ...e, payload: { ...p, text: `${p.text.slice(0, 500)}…`, clipped: true } };
  }
  return e;
}

/** Event kinds whose payload holds text a search should look at (not tool input or output). */
/** How an imported event's payload starts (importEvents). */
const IMPORTED = '{"imported":true';
const TEXT_KINDS = ['user', 'assistant', 'update', 'question', 'approval', 'status'];
export const conversationKinds: readonly EventKind[] = ['user', 'assistant', 'update'];
const conversationKindsSql = conversationKinds.map(kind => `'${kind}'`).join(',');
function conversationTime(column: string) {
  // SQLite rounds fractional seconds to milliseconds. Convert only whole seconds to UTC,
  // then append the original fraction (without trailing zeros) for exact text ordering.
  const tail = `substr(${column},21)`;
  const zone = `ltrim(${tail}, '0123456789')`;
  const zoneStart = `CASE WHEN substr(${column},17,1) IN ('+', '-') THEN 17 ELSE 20 END`;
  const head = `substr(${column},1,10) || upper(substr(${column},11,1)) || substr(${column},12,(${zoneStart})-12)`;
  const suffix = `CASE WHEN substr(${column},20,1)='.' THEN ${zone} ELSE substr(${column},${zoneStart}) END`;
  const offset = `CASE WHEN ${suffix} GLOB '[-+][0-9][0-9][0-9][0-9]' THEN substr(${column},-5,3) || ':' || substr(${column},-2) ELSE ${suffix} END`;
  const whole = `${head} || ${offset}`;
  const digits = `substr(${tail},1,length(${tail})-length(${zone}))`;
  const fraction = `CASE WHEN substr(${column},20,1)='.' THEN rtrim(${digits}, '0') ELSE '' END`;
  // Invalid legacy values sort last, in ID order. Only SQLite built-ins enter the index.
  return `coalesce(strftime('%Y-%m-%dT%H:%M:%S', CASE WHEN ${column} GLOB '????-??-??*' AND (substr(${column},20,1) <> '.' OR (length(${digits}) > 0 AND ${zone} NOT GLOB '.*')) THEN ${whole} END) || '.' || ${fraction}, '')`;
}
interface ConversationRow {
  task_id: string; task_title: string; event_id: number; kind: EventKind; ts: string; text: string; incomplete: number;
}
/** A reply no one has ended yet. */
const OPEN_REPLY = `kind='assistant' AND json_valid(payload_json)
  AND json_extract(payload_json,'$.streamId') IS NOT NULL AND json_extract(payload_json,'$.streamComplete') IS NULL`;
/**
 * Whether `event e` is a reply still being written. One left open by a turn or session that has since
 * ended is not: older hubs did not close those. An error alone does not end a turn (a follow-up that
 * could not be delivered, say); one that does has the engine's `subtype` or the hub's own reason.
 */
export const BEING_WRITTEN = `CASE WHEN e.kind='assistant' AND json_valid(e.payload_json)
  AND json_extract(e.payload_json,'$.streamId') IS NOT NULL AND json_extract(e.payload_json,'$.streamComplete') IS NULL
  THEN NOT EXISTS (SELECT 1 FROM event n WHERE n.task_id=e.task_id AND n.id>e.id AND n.session_id=e.session_id AND n.kind='status'
    AND json_valid(n.payload_json) AND (json_extract(n.payload_json,'$.state') IN ('turn_done','interrupted','closed')
      OR json_extract(n.payload_json,'$.state')='error' AND (json_extract(n.payload_json,'$.detail.subtype') IS NOT NULL
        OR json_extract(n.payload_json,'$.detail.reason') IN ('session_lost','closed_mid_turn','runner_shutdown')))) ELSE 0 END`;
/** The text a post shows (web postText), so a search does not match JSON keys or other fields. */
const VALID_PAYLOAD = `CASE WHEN json_valid(e.payload_json) THEN json_type(e.payload_json)='object' ELSE 0 END`;
const POST_TEXT = `CASE WHEN (${VALID_PAYLOAD}) THEN coalesce(json_extract(e.payload_json, '$.text'), json_extract(e.payload_json, '$.toolName'), json_extract(e.payload_json, '$.detail.message'), '') ELSE '손상된 기록을 표시할 수 없습니다.' END`;

/** SQL function (registered per connection in Store) applying the search box's query syntax. */
const SEARCH_MATCH = 'desk_search_match';
const searchMatch = (text: unknown, query: unknown) => matchesSearchText(String(query ?? ''), String(text ?? '')) ? 1 : 0;

/** Whether an event starts a post (web postKind): the rest attaches to the post before it. */
const IS_POST = `CASE WHEN NOT (${VALID_PAYLOAD}) THEN 1 ELSE (e.kind IN ('user', 'assistant', 'update')
  OR (e.kind IN ('approval', 'question') AND json_extract(e.payload_json, '$.decision') = 'pending')
  OR (e.kind = 'status' AND json_extract(e.payload_json, '$.state') IN (${ALERT_STATES.map((s) => `'${s}'`).join(', ')}))) END`;

/** The SQL condition (on `event e JOIN task t`) for a feed column's events, and its arguments. */
function feedWhere(f: FeedFilter): { where: string; args: string[] } {
  const where = ['1'];
  const args: string[] = [];
  const within = (col: string, vals?: string[]) => {
    if (!vals?.length) return;
    where.push(`${col} IN (${vals.map(() => '?').join(',')})`);
    args.push(...vals);
  };
  // Taken-over history belongs in its thread and a column for that task, not in the timeline.
  if (!f.taskIds?.length) where.push(`e.payload_json NOT LIKE '${IMPORTED}%'`);
  within('e.task_id', f.taskIds);
  within('t.project_id', f.projectIds);
  within('t.status', f.statuses);
  if (f.kinds?.length) {
    // Non-alert filters reject unrelated kinds before inspecting large tool payloads.
    if (!f.kinds.includes('status')) { within('e.kind',f.kinds);where.push(`(${VALID_PAYLOAD})`); }
    else {
      where.push(`(e.kind IN (${f.kinds.map(()=>'?').join(',')}) OR NOT (${VALID_PAYLOAD}))`);
      args.push(...f.kinds);
    }
  }
  if (f.q) {
    // Only what a post says is searched (shared/search-query.ts syntax), not its task's title.
    // Routine status events say nothing: a query of only `!` terms would otherwise fill pages with them.
    where.push(`(CASE WHEN e.kind = 'status' AND NOT coalesce(${IS_POST}, 0) THEN 0
      WHEN e.kind IN (${TEXT_KINDS.map(() => '?').join(',')})
      THEN ${SEARCH_MATCH}(${POST_TEXT}, ?)
      ELSE CASE WHEN ${SEARCH_MATCH}('손상된 기록을 표시할 수 없습니다.', ?) THEN NOT (${VALID_PAYLOAD}) ELSE 0 END END)`);
    args.push(...TEXT_KINDS, f.q, f.q);
  }
  return { where: where.join(' AND '), args };
}

/**
 * A message sent while its task was busy (#later): it waits here, not in the event log, until the
 * running turn ends; then it is sent and recorded as a `user` event. `text` is what the user wrote,
 * `body`/`skills` what the agent receives; `kind` see QueuedKind.
 */
export interface Queued {
  async_question_id?: number | null;
  /** Ordinary composer replies reserve questions up to this event ID until sent or cancelled. */
  async_question_watermark?: number | null;
  id: string; task_id: string; session_id: string; text: string; body: string; skills: string[];
  mode: PermissionMode | null; created_at: string; kind?: QueuedKind | 'scheduled' | null;
  skill_snapshot?: import('../../shared/protocol.ts').SkillSnapshot;
  channel_context?: ChannelContext;
  note_context?: NoteContext;
  request_mentions?: import('../../shared/events.ts').RequestMentionBinding[];
  request_local_mentions?: import('../../shared/events.ts').LocalRequestMention[];
  connector_context?: import('./connector-broker.ts').ConnectorExecutionContext | null;
}
export type ScheduledReply = Pick<Queued, 'id' | 'task_id' | 'session_id' | 'text' | 'created_at' | 'request_local_mentions' | 'request_mentions' | 'async_question_watermark'> & { scheduled_at: string; repeat?: import('../../shared/scheduled-reply.ts').Series & { pending?:string } };
/**
 * A question one agent asks another task's agent through the desk. `approval_id`: the card the user
 * allows it with (none when the user named the target with @); `queued_id`: the waiting message it
 * rides while the target is busy; `prompt_event_id`: the target's `user` event that delivered it, after
 * which the target's last reply in that turn is the answer.
 */
export interface AgentRequest {
  id: string; from_task_id: string; from_session_id: string; to_task_id: string; to_session_id: string; text: string;
  status: 'approval' | 'queued' | 'running' | 'answered' | 'denied' | 'failed'; answer: string | null;
  approval_id: string | null; queued_id: string | null; prompt_event_id: number | null;
  created_at: string; answered_at: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS project (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, root_path TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS task (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id), title TEXT NOT NULL,
  status TEXT NOT NULL, checkpoint_md TEXT, created_by TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, seq INTEGER,
  title_revision INTEGER NOT NULL DEFAULT 0, kind TEXT);
CREATE TABLE IF NOT EXISTS session (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES task(id), engine TEXT NOT NULL,
  engine_session_id TEXT, cwd TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL,
  runner_id TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS task_number (
  project_id TEXT PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE, last_seq INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS task_cwd (
  task_id TEXT PRIMARY KEY REFERENCES task(id) ON DELETE CASCADE, cwd TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS request_resume(id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,state TEXT NOT NULL,stream TEXT,proof TEXT UNIQUE);
      CREATE INDEX IF NOT EXISTS request_resume_state ON request_resume(session_id,state);
CREATE TABLE IF NOT EXISTS event (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, task_id TEXT NOT NULL,
  ts TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, edited_at TEXT);
CREATE INDEX IF NOT EXISTS event_task ON event(task_id, id);
CREATE INDEX IF NOT EXISTS event_time ON event(ts, id);
DROP INDEX IF EXISTS event_conversation_time;
DROP INDEX IF EXISTS event_task_conversation_time;
DROP INDEX IF EXISTS event_conversation_utc;
DROP INDEX IF EXISTS event_task_conversation_utc;
CREATE INDEX IF NOT EXISTS event_conversation_utc_v2 ON event(${conversationTime('ts')}, id)
  WHERE kind IN (${conversationKindsSql});
CREATE INDEX IF NOT EXISTS event_task_conversation_utc_v2 ON event(task_id, ${conversationTime('ts')}, id)
  WHERE kind IN (${conversationKindsSql});
CREATE INDEX IF NOT EXISTS event_assistant_stream ON event(session_id, json_extract(payload_json, '$.streamId'))
  WHERE kind='assistant' AND json_valid(payload_json) AND json_extract(payload_json, '$.streamId') IS NOT NULL;
CREATE INDEX IF NOT EXISTS event_open_reply ON event(session_id) WHERE ${OPEN_REPLY};
CREATE INDEX IF NOT EXISTS event_turn_input ON event(task_id, session_id, id DESC)
  WHERE kind='user' AND json_valid(payload_json) AND COALESCE(json_extract(payload_json, '$.continues_turn'), 0) != 1;
CREATE INDEX IF NOT EXISTS event_async_answers ON event(task_id, id,
  json_extract(payload_json, '$.async_question_id'), json_type(payload_json, '$.async_question_id'),
  COALESCE(json_extract(payload_json, '$.async_question_watermark'), id))
  WHERE kind='user' AND json_valid(payload_json) AND json_type(payload_json)='object' AND json_type(payload_json, '$.request') IS NULL;
CREATE INDEX IF NOT EXISTS event_async_questions ON event(task_id, session_id, id)
  WHERE kind='assistant' AND json_valid(payload_json) AND json_array_length(payload_json, '$.questions') > 0;
CREATE TABLE IF NOT EXISTS subagent (
  session_id TEXT NOT NULL, id TEXT NOT NULL, task_id TEXT NOT NULL, status TEXT NOT NULL,
  detailed INTEGER NOT NULL, listed INTEGER NOT NULL, info_json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (session_id, id));
CREATE INDEX IF NOT EXISTS subagent_task ON subagent(task_id, created_at);
CREATE INDEX IF NOT EXISTS subagent_running ON subagent(session_id) WHERE status = 'running';
CREATE TABLE IF NOT EXISTS subagent_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, task_id TEXT NOT NULL, subagent_id TEXT NOT NULL,
  ts TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS subagent_event_of ON subagent_event(session_id, subagent_id, id);
CREATE INDEX IF NOT EXISTS subagent_event_task ON subagent_event(task_id);
CREATE INDEX IF NOT EXISTS subagent_event_source ON subagent_event(session_id, subagent_id, json_extract(payload_json, '$.sourceId'));
CREATE TABLE IF NOT EXISTS approval (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, task_id TEXT NOT NULL, tool_name TEXT NOT NULL,
  input_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS approval_permission (
  approval_id TEXT PRIMARY KEY REFERENCES approval(id) ON DELETE CASCADE, request_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS approval_delivery (
  approval_id TEXT PRIMARY KEY REFERENCES approval(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL, command_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS question (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, task_id TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL,
  answer TEXT, created_at TEXT NOT NULL, answered_at TEXT);
CREATE TABLE IF NOT EXISTS queued (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, session_id TEXT NOT NULL, text TEXT NOT NULL, body TEXT NOT NULL,
  skills_json TEXT NOT NULL, mode TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS scheduled_reply (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  text TEXT NOT NULL, created_at TEXT NOT NULL, scheduled_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS scheduled_reply_due ON scheduled_reply(scheduled_at);
CREATE INDEX IF NOT EXISTS scheduled_reply_task ON scheduled_reply(task_id, scheduled_at);
CREATE TABLE IF NOT EXISTS request (
  id TEXT PRIMARY KEY, from_task_id TEXT NOT NULL, from_session_id TEXT NOT NULL, to_task_id TEXT NOT NULL,
  to_session_id TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, answer TEXT, approval_id TEXT, queued_id TEXT,
  prompt_event_id INTEGER, created_at TEXT NOT NULL, answered_at TEXT);
CREATE TABLE IF NOT EXISTS setting (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runner (
  id TEXT PRIMARY KEY, host TEXT NOT NULL, capabilities_json TEXT NOT NULL, last_seen TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS local_runner_output (
  runner_id TEXT PRIMARY KEY, stream TEXT NOT NULL, sequence INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS channel (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, source TEXT NOT NULL, feed_url TEXT, enabled INTEGER NOT NULL,
  token_hash TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  last_checked_at TEXT, last_success_at TEXT, last_error TEXT, next_poll_at TEXT,
  etag TEXT, last_modified TEXT, failure_count INTEGER NOT NULL DEFAULT 0, read_through_id INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS channel_entry (
  id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL REFERENCES channel(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, url TEXT, author TEXT, published_at TEXT,
  received_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(channel_id, external_id));
CREATE INDEX IF NOT EXISTS channel_entry_page ON channel_entry(channel_id, id);
`;

export const now = () => new Date().toISOString();

/** Imported and legacy rows must retain their maximum even after the last task is deleted. */
export function seedTaskNumbers(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS task_number (
      project_id TEXT PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE, last_seq INTEGER NOT NULL);
    INSERT INTO task_number(project_id, last_seq)
      SELECT t.project_id, max(t.seq) FROM task t JOIN project p ON p.id=t.project_id
      GROUP BY t.project_id HAVING max(t.seq)>0
      ON CONFLICT(project_id) DO UPDATE SET last_seq=excluded.last_seq WHERE last_seq<excluded.last_seq;`);
}

function readTask(row: unknown): Task | undefined {
  if (!row) return undefined;
  const { kind, ...task } = row as Omit<Task, 'kind'> & { kind: Task['kind'] | null };
  return kind === 'note' ? { ...task, kind } : task;
}

export class Store {
  readonly origins: InputOrigin;
  private db: DatabaseSync;
  private identity?: string;
  /** Stable canonical identity for both local and shared workspace requests. */
  get workspaceId() {
    if (!this.identity) {
      this.db.exec('CREATE TABLE IF NOT EXISTS workspace_identity(id TEXT PRIMARY KEY)');
      this.db.prepare('INSERT INTO workspace_identity(id) SELECT ? WHERE NOT EXISTS(SELECT 1 FROM workspace_identity)').run(randomUUID());
      this.identity = (this.db.prepare('SELECT id FROM workspace_identity').get() as {id:string}).id;
    }
    return this.identity;
  }
  /** Remote delivery records share the same transaction as the events they apply. */
  get database() { return this.db; }

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new ReusingDatabase(path);
    // BigInt arguments: a post whose text is a huge integer must not fail every search query.
    this.db.function(SEARCH_MATCH, { deterministic: true, useBigIntArguments: true }, searchMatch);
    this.origins = new InputOrigin(this.db);
    // Remote outboxes may temporarily contain answers to secret approval questions.
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    if (path !== ':memory:') for (const sidecar of [`${path}-wal`, `${path}-shm`]) if (existsSync(sidecar)) chmodSync(sidecar, 0o600);
    // Replace the earlier unguarded partial index once; malformed legacy payloads must not block startup.
    const turnIndex = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='event_turn_input'").get() as { sql: string } | undefined;
    if (turnIndex && !turnIndex.sql.includes('json_valid(payload_json)')) this.db.exec('DROP INDEX event_turn_input');
    this.db.exec(SCHEMA);
    const eventCols = this.db.prepare('PRAGMA table_info(event)').all();
    if (!eventCols.some(c => c.name === 'edited_at')) this.db.exec('ALTER TABLE event ADD COLUMN edited_at TEXT');
    this.db.exec('CREATE INDEX IF NOT EXISTS event_activity_time ON event(COALESCE(edited_at, ts), id)');
    const cols = this.db.prepare('PRAGMA table_info(session)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'permission_mode')) {
      this.db.exec("ALTER TABLE session ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'default'");
    }
    for (const c of ['model', 'effort', 'instructions']) {
      if (!cols.some((x) => x.name === c)) this.db.exec(`ALTER TABLE session ADD COLUMN ${c} TEXT`);
    }
    const taskCols = this.db.prepare('PRAGMA table_info(task)').all() as { name: string }[];
    if (!taskCols.some((c) => c.name === 'seq')) {
      // Number the existing tasks of each project in the order they were created.
      this.db.exec(`ALTER TABLE task ADD COLUMN seq INTEGER;
        UPDATE task SET seq = (SELECT count(*) FROM task t WHERE t.project_id = task.project_id
          AND (t.created_at < task.created_at OR (t.created_at = task.created_at AND t.id <= task.id)));`);
    }
    if (!taskCols.some((c) => c.name === 'title_revision')) this.db.exec('ALTER TABLE task ADD COLUMN title_revision INTEGER NOT NULL DEFAULT 0');
    if (!taskCols.some((c) => c.name === 'kind')) this.db.exec('ALTER TABLE task ADD COLUMN kind TEXT');
    const queuedCols = this.db.prepare('PRAGMA table_info(queued)').all() as { name: string }[];
    if (!queuedCols.some((c) => c.name === 'ord')) {
      // The order messages are sent in; the user can change it. Existing ones keep theirs.
      this.db.exec('ALTER TABLE queued ADD COLUMN ord INTEGER; UPDATE queued SET ord = rowid;');
    }
    if (!queuedCols.some((c) => c.name === 'async_question_id')) this.db.exec('ALTER TABLE queued ADD COLUMN async_question_id INTEGER');
    if (!queuedCols.some((c) => c.name === 'async_question_watermark')) this.db.exec('ALTER TABLE queued ADD COLUMN async_question_watermark INTEGER');
    if (!queuedCols.some((c) => c.name === 'kind')) this.db.exec('ALTER TABLE queued ADD COLUMN kind TEXT');
    if (!queuedCols.some((c) => c.name === 'channel_context_json')) this.db.exec('ALTER TABLE queued ADD COLUMN channel_context_json TEXT');
    if (!queuedCols.some((c) => c.name === 'connector_context_json')) this.db.exec('ALTER TABLE queued ADD COLUMN connector_context_json TEXT');
    if (!queuedCols.some((c) => c.name === 'skill_snapshot_json')) this.db.exec('ALTER TABLE queued ADD COLUMN skill_snapshot_json TEXT');
    if (!queuedCols.some((c) => c.name === 'note_context_json')) this.db.exec('ALTER TABLE queued ADD COLUMN note_context_json TEXT');
    if (!queuedCols.some((c) => c.name === 'request_mentions_json')) this.db.exec('ALTER TABLE queued ADD COLUMN request_mentions_json TEXT');
    for (const table of ['queued', 'scheduled_reply']) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[];
      if (!columns.some(c => c.name === 'request_local_mentions_json')) this.db.exec(`ALTER TABLE ${table} ADD COLUMN request_local_mentions_json TEXT`);
    }
    const scheduledColumns = this.db.prepare('PRAGMA table_info(scheduled_reply)').all() as {name:string}[];
    if (!scheduledColumns.some(c => c.name === 'repeat_json')) this.db.exec('ALTER TABLE scheduled_reply ADD COLUMN repeat_json TEXT');
    if (!scheduledColumns.some(c => c.name === 'async_question_watermark')) this.db.exec('ALTER TABLE scheduled_reply ADD COLUMN async_question_watermark INTEGER');
    if (!scheduledColumns.some(c => c.name === 'request_mentions_json')) this.db.exec('ALTER TABLE scheduled_reply ADD COLUMN request_mentions_json TEXT');
    const channelCols = this.db.prepare('PRAGMA table_info(channel)').all() as { name: string }[];
    if (!channelCols.some((c) => c.name === 'conversation_task_id')) this.db.exec('ALTER TABLE channel ADD COLUMN conversation_task_id TEXT REFERENCES task(id) ON DELETE SET NULL');
    // After the migrations above, since some index columns they add.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS session_task ON session(task_id, created_at);
      CREATE INDEX IF NOT EXISTS task_project ON task(project_id, seq);
      CREATE INDEX IF NOT EXISTS approval_status ON approval(status, created_at);
      CREATE INDEX IF NOT EXISTS question_status ON question(status, created_at);
      CREATE INDEX IF NOT EXISTS request_status ON request(status, created_at);
      DROP INDEX IF EXISTS queued_session;
      DROP INDEX IF EXISTS queued_task;
      CREATE INDEX IF NOT EXISTS queued_session_ord ON queued(session_id, ord);
      CREATE INDEX IF NOT EXISTS queued_task_ord ON queued(task_id, ord);`);
    seedTaskNumbers(this.db);
    initQueueOrder(this.db);
    this.seedQueueOrder();
  }
  private seedQueueOrder() {
    if (this.db.prepare("SELECT 1 FROM queue_receipt_meta WHERE key='seeded_v2'").get()) return;
    const seededV1 = !!this.db.prepare("SELECT 1 FROM queue_receipt_meta WHERE key='seeded_v1'").get();
    this.db.exec('SAVEPOINT seed_queue_order');
    try {
      // Old databases have no cross-kind receipt order. Seed it once from their
      // recorded times and stable identities; all future arrivals use the sequence.
      // Lost and denied approvals can become pending again when a runner reconnects.
      // Reserve their original place too, before any post-upgrade receipts arrive.
      const legacy = this.db.prepare(`SELECT 'approval' AS kind,id,created_at AS at FROM approval
        UNION ALL SELECT 'question',id,created_at FROM question WHERE status='pending'
        UNION ALL SELECT 'ask',CAST(id AS TEXT),ts FROM event WHERE kind='assistant'
          AND id IN (SELECT max(e.id) FROM event e WHERE e.kind='assistant' AND e.payload_json LIKE '%"questions":[%'
            AND e.id>coalesce((SELECT max(u.id) FROM event u WHERE u.task_id=e.task_id AND u.kind='user'),0) GROUP BY e.task_id)
          AND json_valid(payload_json) AND json_array_length(payload_json,'$.questions')>0
        ORDER BY at,kind,id`).all() as {kind:QueueKind;id:string;at:string}[];
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ssh_enrollment_request'").get()) {
        for (const row of this.db.prepare('SELECT id,created_at AS at FROM ssh_enrollment_request WHERE decision=0 AND expires>?').all(Date.now()) as {id:string;at:string}[])
          legacy.push({...row,kind:'workspace'});
        legacy.sort((a,b)=>a.at.localeCompare(b.at)||a.kind.localeCompare(b.kind)||a.id.localeCompare(b.id));
      }
      if (seededV1) {
        const receipts = this.db.prepare('SELECT source,kind,id FROM queue_receipt ORDER BY seq').all() as
          {source:string;kind:QueueKind;id:string;at?:string}[];
        const times = new Map(legacy.map(row=>[`${row.kind}\0${row.id}`,row.at]));
        const known = new Set(receipts.filter(row=>row.source==='').map(row=>`${row.kind}\0${row.id}`));
        const missing = legacy.filter(row=>row.kind==='approval' && !known.has(`approval\0${row.id}`));
        if (missing.length) {
          for (const row of receipts) if (row.source==='') row.at=times.get(`${row.kind}\0${row.id}`);
          // v1 skipped non-pending approvals. Insert them using available local
          // timestamps, preserving every established receipt's relative order.
          // Remote receipts have no comparable local timestamp and are not anchors.
          const merged: typeof receipts = [];
          let next = 0;
          for (const receipt of receipts) {
            while (next<missing.length && receipt.at!==undefined) {
              const row = missing[next];
              if (row.at > receipt.at) break;
              if (row.at === receipt.at && (row.kind > receipt.kind || (row.kind === receipt.kind && row.id >= receipt.id))) break;
              merged.push({...row, source:''});
              next++;
            }
            merged.push(receipt);
          }
          for (;next<missing.length;next++) merged.push({...missing[next],source:''});
          this.db.exec('DELETE FROM queue_receipt');
          const insert = this.db.prepare('INSERT INTO queue_receipt(seq,source,kind,id) VALUES (?,?,?,?)');
          merged.forEach((row,index)=>insert.run(index+1,row.source,row.kind,row.id));
        }
      } else {
        for (const row of legacy) this.queueOrder('',row.kind,row.id);
      }
      this.db.prepare("INSERT OR IGNORE INTO queue_receipt_meta(key) VALUES ('seeded_v1')").run();
      this.db.prepare("INSERT INTO queue_receipt_meta(key) VALUES ('seeded_v2')").run();
      this.db.exec('RELEASE seed_queue_order');
    } catch (error) { this.db.exec('ROLLBACK TO seed_queue_order; RELEASE seed_queue_order'); throw error; }
  }
  queueOrder(source: string, kind: QueueKind, id: string): number {
    return queueOrder(this.db,source,kind,id);
  }
  channelRecord(id: string): ChannelRecord | undefined {
    return this.db.prepare('SELECT * FROM channel WHERE id = ?').get(id) as unknown as ChannelRecord | undefined;
  }
  createChannel(c: ChannelRecord) {
    const keys = Object.keys(c);
    this.db.prepare(`INSERT INTO channel (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(c));
  }
  updateChannel(id: string, patch: Partial<Omit<ChannelRecord, 'id'>>) {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    this.db.prepare(`UPDATE channel SET ${keys.map((k) => `${k} = ?`).join(',')} WHERE id = ?`).run(...keys.map((k) => patch[k]!), id);
  }
  private channelView(c: ChannelRecord): Channel {
    // Keep read history out of the unread scan; both queries use (channel_id, id).
    const { latest } = this.db.prepare('SELECT coalesce(max(id), 0) AS latest FROM channel_entry WHERE channel_id = ?')
      .get(c.id) as { latest: number };
    const { unread } = this.db.prepare('SELECT count(*) AS unread FROM channel_entry WHERE channel_id = ? AND id > ?')
      .get(c.id, c.read_through_id) as { unread: number };
    // Explicit projection: never leak producer hashes or HTTP cache validators to clients.
    return { id: c.id, name: c.name, source: c.source, feed_url: c.feed_url, enabled: !!c.enabled,
      created_at: c.created_at, updated_at: c.updated_at, last_checked_at: c.last_checked_at,
      last_success_at: c.last_success_at, last_error: c.last_error, next_poll_at: c.next_poll_at,
      read_through_id: c.read_through_id, latest_entry_id: latest, unread_count: unread, conversation_task_id: c.conversation_task_id ?? null };
  }
  getChannel(id: string): Channel | undefined {
    const c = this.channelRecord(id);
    return c && this.channelView(c);
  }
  listChannels(): Channel[] {
    return (this.db.prepare('SELECT * FROM channel ORDER BY created_at, id').all() as unknown as ChannelRecord[]).map((c) => this.channelView(c));
  }
  deleteChannel(id: string) { this.db.prepare('DELETE FROM channel WHERE id = ?').run(id); }
  readChannel(id: string, throughId: number) {
    this.db.prepare(`UPDATE channel SET read_through_id = max(read_through_id,
      min(?, coalesce((SELECT max(id) FROM channel_entry WHERE channel_id = ?), 0))) WHERE id = ?`).run(throughId, id, id);
  }
  channelEntries(id: string, limit: number, before: number, q = ''): { entries: ChannelEntry[]; more: boolean; total: number } {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const filter = "channel_id = ?" + (q ? " AND (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')" : '');
    const args = q ? [id, like, like] : [id];
    const rows = this.db.prepare(`SELECT * FROM channel_entry WHERE ${filter} AND id < ? ORDER BY id DESC LIMIT ?`)
      .all(...args, before, limit + 1) as unknown as ChannelEntry[];
    const { n } = this.db.prepare(`SELECT count(*) AS n FROM channel_entry WHERE ${filter}`).get(...args) as { n: number };
    return { entries: rows.slice(0, limit), more: rows.length > limit, total: n };
  }
  channelEntriesByIds(channelId: string, ids: number[]): ChannelEntry[] {
    if (!ids.length) return [];
    const rows = this.db.prepare(`SELECT * FROM channel_entry WHERE channel_id = ? AND id IN (${ids.map(() => '?').join(',')})`)
      .all(channelId, ...ids) as unknown as ChannelEntry[];
    const byId = new Map(rows.map((entry) => [entry.id, entry]));
    return ids.flatMap((id) => byId.has(id) ? [byId.get(id)!] : []);
  }
  ingestChannelEntries(id: string, inputs: ChannelEntryInput[]): { receipt: ChannelIngestReceipt; changed: ChannelEntry[] } {
    const receipt = { created: 0, updated: 0, unchanged: 0 }, changed: ChannelEntry[] = [];
    this.db.exec('BEGIN');
    try {
      for (const input of inputs) {
        const prev = this.db.prepare('SELECT * FROM channel_entry WHERE channel_id = ? AND external_id = ?').get(id, input.external_id) as unknown as ChannelEntry | undefined;
        const fields = { external_id: input.external_id, title: input.title ?? '', body: input.body, url: input.url ?? null,
          author: input.author ?? null, published_at: input.published_at ?? null };
        if (prev && Object.entries(fields).every(([k, v]) => prev[k as keyof ChannelEntry] === v)) { receipt.unchanged++; continue; }
        const ts = now();
        if (prev) {
          this.db.prepare('UPDATE channel_entry SET title = ?, body = ?, url = ?, author = ?, published_at = ?, updated_at = ? WHERE id = ?')
            .run(fields.title, fields.body, fields.url, fields.author, fields.published_at, ts, prev.id);
          changed.push({ ...prev, ...fields, updated_at: ts }); receipt.updated++;
        } else {
          const row = this.db.prepare(`INSERT INTO channel_entry (channel_id, external_id, title, body, url, author, published_at, received_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, fields.external_id, fields.title, fields.body, fields.url, fields.author, fields.published_at, ts, ts);
          changed.push({ id: Number(row.lastInsertRowid), channel_id: id, ...fields, received_at: ts, updated_at: ts }); receipt.created++;
        }
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return { receipt, changed };
  }
  /** Deletes all but the channel's `keep` newest entries; returns how many went. */
  pruneChannelEntries(id: string, keep: number): number {
    const cut = this.db.prepare('SELECT id FROM channel_entry WHERE channel_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?').get(id, keep - 1) as { id: number } | undefined;
    if (!cut) return 0;
    return Number(this.db.prepare('DELETE FROM channel_entry WHERE channel_id = ? AND id < ?').run(id, cut.id).changes);
  }
  findProjectByName(name: string): Project | undefined {
    const matches = this.listProjects().filter(project => project.name.toLowerCase() === name.toLowerCase());
    if (matches.length > 1) throw new HttpError(409, '같은 이름의 프로젝트가 여러 개입니다. 프로젝트 ID로 대상을 지정하거나 이름을 바꿔 주세요');
    return matches[0];
  }
  latestTaskOfProject(projectId: string): Task | undefined {
    return readTask(this.db.prepare('SELECT * FROM task WHERE project_id = ? AND kind IS NULL ORDER BY updated_at DESC LIMIT 1').get(projectId));
  }

  createProject(p: Project) {
    this.db.prepare('INSERT INTO project VALUES (?, ?, ?, ?)').run(p.id, p.name, p.root_path, p.created_at);
  }
  renameProject(id: string, name: string) {
    this.db.prepare('UPDATE project SET name = ? WHERE id = ?').run(name, id);
  }
  listProjects(): Project[] {
    return this.db.prepare('SELECT * FROM project ORDER BY created_at').all() as unknown as Project[];
  }
  getProject(id: string): Project | undefined {
    return this.db.prepare('SELECT * FROM project WHERE id = ?').get(id) as unknown as Project | undefined;
  }

  /** Inserts the task with the next number of its project and returns it with that number. */
  createTask(t: Omit<Task, 'seq'>): Task {
    const seq = this.nextTaskNumber(t.project_id);
    this.db.prepare(`INSERT INTO task (id, project_id, title, status, checkpoint_md, created_by, created_at, updated_at, seq, kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(t.id, t.project_id, t.title, t.status, t.checkpoint_md, t.created_by, t.created_at, t.updated_at, seq, t.kind ?? null);
    return { ...t, seq };
  }
  /** A moved/deleted number must never send an old @project#seq to a different task. */
  private nextTaskNumber(projectId: string): number {
    const row = this.db.prepare(`INSERT INTO task_number(project_id, last_seq)
      VALUES (?, (SELECT coalesce(max(seq), 0) + 1 FROM task WHERE project_id = ?))
      ON CONFLICT(project_id) DO UPDATE SET last_seq = max(last_seq,
        (SELECT coalesce(max(seq), 0) FROM task WHERE project_id = excluded.project_id)) + 1
      RETURNING last_seq`).get(projectId, projectId) as { last_seq: number };
    return row.last_seq;
  }
  /** Changes only classification; all session IDs, working directories and related records stay. */
  moveTask(id: string, projectId: string): Task {
    const task = this.getTask(id)!;
    if (task.project_id === projectId) return task;
    if (!this.latestSession(id)) this.db.prepare(`INSERT OR IGNORE INTO task_cwd(task_id, cwd)
      SELECT ?, root_path FROM project WHERE id = ?`).run(id, task.project_id);
    // Seed the source before removing its greatest number, including pre-migration tasks.
    this.db.prepare(`INSERT INTO task_number VALUES (?, (SELECT coalesce(max(seq), 0) FROM task WHERE project_id = ?))
      ON CONFLICT(project_id) DO UPDATE SET last_seq = max(last_seq, excluded.last_seq)`)
      .run(task.project_id, task.project_id);
    const seq = this.nextTaskNumber(projectId);
    this.db.prepare('UPDATE task SET project_id = ?, seq = ?, updated_at = ? WHERE id = ?')
      .run(projectId, seq, now(), id);
    return this.getTask(id)!;
  }
  taskCwd(id: string): string | undefined {
    return (this.db.prepare('SELECT cwd FROM task_cwd WHERE task_id = ?').get(id) as { cwd: string } | undefined)?.cwd;
  }
  taskBySeq(projectId: string, seq: number): Task | undefined {
    return readTask(this.db.prepare('SELECT * FROM task WHERE project_id = ? AND seq = ?').get(projectId, seq));
  }
  listTasks(): Task[] {
    return this.db.prepare('SELECT * FROM task ORDER BY updated_at DESC').all().map(row => readTask(row)!);
  }
  getTask(id: string): Task | undefined {
    return readTask(this.db.prepare('SELECT * FROM task WHERE id = ?').get(id));
  }
  setTaskStatus(id: string, status: TaskStatus) {
    this.db.prepare('UPDATE task SET status = ?, updated_at = ? WHERE id = ?').run(status, now(), id);
  }
  touchTask(id: string) {
    this.db.prepare('UPDATE task SET updated_at = ? WHERE id = ?').run(now(), id);
  }
  setCheckpoint(id: string, md: string) {
    this.db.prepare('UPDATE task SET checkpoint_md = ?, updated_at = ? WHERE id = ?').run(md, now(), id);
  }
  taskTitleRevision(id: string): number {
    return (this.db.prepare('SELECT title_revision FROM task WHERE id = ?').get(id) as { title_revision: number } | undefined)?.title_revision ?? 0;
  }
  setTaskTitle(id: string, title: string, manual = false) {
    this.db.prepare('UPDATE task SET title = ?, title_revision = title_revision + ?, updated_at = ? WHERE id = ?')
      .run(title, manual ? 1 : 0, now(), id);
  }

  /**
   * Removes tasks with everything recorded for them: sessions, events, subagents, approvals, questions, queued
   * messages, and requests they sent. Requests other tasks sent them stay (settled by the hub first).
   */
  deleteTasks(ids: string[]) {
    if (!ids.length) return;
    const marks = ids.map(() => '?').join(',');
    this.db.exec('SAVEPOINT delete_tasks');
    try {
      for (const table of ['event', 'subagent_event', 'subagent', 'approval', 'question', 'queued', 'session']) {
        this.db.prepare(`DELETE FROM ${table} WHERE task_id IN (${marks})`).run(...ids);
      }
      this.db.prepare(`DELETE FROM request WHERE from_task_id IN (${marks})`).run(...ids);
      this.db.prepare(`DELETE FROM task WHERE id IN (${marks})`).run(...ids);
      this.db.exec('RELEASE delete_tasks');
    } catch (err) { this.db.exec('ROLLBACK TO delete_tasks; RELEASE delete_tasks'); throw err; }
  }
  /** Removes a project that has no tasks left. */
  deleteProject(id: string) {
    this.db.prepare('DELETE FROM project WHERE id = ?').run(id);
  }

  createSession(s: Session) {
    this.db.prepare(`INSERT INTO session (id, task_id, engine, engine_session_id, cwd, source, status, runner_id,
      created_at, permission_mode, model, effort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(s.id, s.task_id, s.engine, s.engine_session_id, s.cwd, s.source, s.status, s.runner_id, s.created_at,
        s.permission_mode, s.model, s.effort);
  }
  getSession(id: string): Session | undefined {
    return this.db.prepare('SELECT * FROM session WHERE id = ?').get(id) as unknown as Session | undefined;
  }
  listSessions(taskId: string): Session[] {
    return this.db.prepare('SELECT * FROM session WHERE task_id = ?').all(taskId) as unknown as Session[];
  }
  latestSession(taskId: string): Session | undefined {
    return this.db.prepare('SELECT * FROM session WHERE task_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(taskId) as unknown as Session | undefined;
  }
  /** The latest session and its stored runner host/address, including an offline runner. */
  latestSessionWithRunnerLabel(taskId: string): (Session & { runner_label: string | null; request_wait: "waiting" | "pending" | null }) | undefined {
    return this.db.prepare(`SELECT s.*, COALESCE(remote.address, local.host) AS runner_label,
      (SELECT rr.state FROM request_resume rr WHERE rr.session_id=s.id AND rr.state IN ('pending','waiting')
       ORDER BY rr.state LIMIT 1) AS request_wait
      FROM session s LEFT JOIN remote_runner remote ON remote.id = s.runner_id
      LEFT JOIN runner local ON local.id = s.runner_id
      WHERE s.task_id = ? ORDER BY s.created_at DESC LIMIT 1`)
      .get(taskId) as unknown as (Session & { runner_label: string | null; request_wait: "waiting" | "pending" | null }) | undefined;
  }
  updateSession(id: string, fields: Partial<Pick<Session, 'status' | 'engine_session_id' | 'permission_mode' | 'model' | 'effort'>>) {
    for (const [k, v] of Object.entries(fields)) {
      this.db.prepare(`UPDATE session SET ${k} = ? WHERE id = ?`).run(v as string | null, id);
    }
  }

  setting(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM setting WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }
  /** `null` removes the setting. */
  setSetting(key: string, value: string | null) {
    if (value == null) this.db.prepare('DELETE FROM setting WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO setting VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }
  /** The hub's own card for sending a desk_request, told by its request: a tool name alone is the engine's word. */
  sendCard(approval: Approval) {
    return approval.tool_name === REQUEST_TOOL && this.openRequests().some((r) => r.status === 'approval' && r.approval_id === approval.id);
  }
  /**
   * Brings stored state in line with what the runner reports as still running: other app sessions
   * marked running/waiting were lost (session and task become 'error'), and other pending approvals
   * of app sessions expire. External (MCP) sessions are not the runner's and are left alone.
   * Returns the lost sessions and every touched task.
   */
  reconcile(liveSessions: Set<string>, liveApprovals: Set<string>, owns: (runnerId: string) => boolean = () => true): { lost: { id: string; task_id: string }[]; touched: string[]; expired: Approval[] } {
    const lost = (this.db.prepare(
      "SELECT id, task_id, runner_id FROM session WHERE source = 'app' AND status IN ('running', 'waiting')",
    ).all() as unknown as { id: string; task_id: string; runner_id: string }[]).filter((r) => owns(r.runner_id) && !liveSessions.has(r.id));
    const appSessions = new Set((this.db.prepare("SELECT id, runner_id FROM session WHERE source = 'app'").all() as
      unknown as { id: string; runner_id: string }[]).filter((r) => owns(r.runner_id)).map((r) => r.id));
    // desk_request cards are the hub's own, not the runner's.
    const expired = this.pendingApprovals().filter((a) => appSessions.has(a.session_id) && !liveApprovals.has(a.id)
      && !this.sendCard(a));
    for (const r of lost) {
      this.db.prepare("UPDATE session SET status = 'error' WHERE id = ?").run(r.id);
      this.db.prepare("UPDATE task SET status = 'error', updated_at = ? WHERE id = ? AND status IN ('running', 'waiting')")
        .run(now(), r.task_id);
    }
    for (const a of expired) this.setApprovalStatus(a.id, liveSessions.has(a.session_id)?'cancelled':'lost');
    return { lost, expired, touched: [...new Set([...lost.map((r) => r.task_id), ...expired.map((a) => a.task_id)])] };
  }

  addEvent(sessionId: string, taskId: string, kind: EventKind, payload: unknown, ts = now()): Event {
    if (kind === 'user' && payload && typeof payload === 'object') {
      const { author: ignored, ...body } = payload as Record<string, unknown>;
      const author = this.origins.current();
      payload = { ...body, ...(author ? { author } : {}) };
    }
    const r = this.db.prepare('INSERT INTO event (session_id, task_id, ts, kind, payload_json) VALUES (?, ?, ?, ?, ?)')
      .run(sessionId, taskId, ts, kind, JSON.stringify(payload));
    return { id: Number(r.lastInsertRowid), session_id: sessionId, task_id: taskId, ts, kind, payload };
  }
  /** Called inside the same transaction as the output event. Only the current daemon stream is kept. */
  rememberLocalOutput(runnerId: string, stream: string, sequence: number): boolean {
    return this.db.prepare(`INSERT INTO local_runner_output (runner_id, stream, sequence) VALUES (?, ?, ?)
      ON CONFLICT (runner_id) DO UPDATE SET stream = excluded.stream, sequence = excluded.sequence
      WHERE excluded.stream <> local_runner_output.stream OR excluded.sequence > local_runner_output.sequence`)
      .run(runnerId, stream, sequence).changes !== 0;
  }
  updateUserEvent(taskId: string, id: number, editedAt: string, payload: unknown) {
    this.db.prepare("UPDATE event SET edited_at = ?, payload_json = ? WHERE task_id = ? AND id = ? AND kind = 'user'")
      .run(editedAt, JSON.stringify(payload), taskId, id);
  }
  assistantStreamEvent(sessionId: string, streamId: string): Event | undefined {
    const row = this.db.prepare(`SELECT * FROM event WHERE session_id=? AND kind='assistant'
      AND json_valid(payload_json) AND json_extract(payload_json,'$.streamId')=? ORDER BY id LIMIT 1`).get(sessionId, streamId) as EventRow | undefined;
    return row && readEventRow(row);
  }
  beingWritten(id: number): boolean {
    return !!this.db.prepare(`SELECT ${BEING_WRITTEN} AS incomplete FROM event e WHERE e.id=?`).get(id)?.incomplete;
  }
  /** Replies a session has not finished writing. */
  openAssistantStreams(sessionId: string): Event[] {
    return (this.db.prepare(`SELECT * FROM event WHERE session_id=? AND ${OPEN_REPLY} ORDER BY id`)
      .all(sessionId) as unknown as EventRow[]).map(readEventRow);
  }
  /** Sessions with a reply no one has ended. */
  writingSessions(): string[] {
    return (this.db.prepare(`SELECT DISTINCT session_id FROM event WHERE ${OPEN_REPLY}`).all() as { session_id: string }[]).map(r => r.session_id);
  }
  updateAssistantEvent(id: number, payload: unknown) {
    this.db.prepare("UPDATE event SET payload_json=? WHERE id=? AND kind='assistant'").run(JSON.stringify(payload), id);
  }
  deleteUserEvent(taskId: string, id: number): boolean {
    return this.db.prepare("DELETE FROM event WHERE task_id = ? AND id = ? AND kind = 'user'").run(taskId, id).changes !== 0;
  }
  /**
   * Adds a taken-over session's history at once, with its original times. The payloads start with
   * `"imported":true`, which keeps them out of the all-tasks feed (IMPORTED); the thread shows them.
   */
  importEvents(sessionId: string, taskId: string, events: { ts: string; kind: EventKind; payload: Record<string, unknown> }[]) {
    const ins = this.db.prepare('INSERT INTO event (session_id, task_id, ts, kind, payload_json) VALUES (?, ?, ?, ?, ?)');
    this.db.exec('BEGIN');
    try {
      for (const e of events) ins.run(sessionId, taskId, e.ts || now(), e.kind, JSON.stringify({ imported: true, ...e.payload }));
      this.db.exec('COMMIT');
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }
  /** The desk session already continuing this engine conversation, if any. */
  sessionByEngineId(engineSessionId: string): Session | undefined {
    return this.db.prepare('SELECT * FROM session WHERE engine_session_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(engineSessionId) as unknown as Session | undefined;
  }
  /**
   * The task's newest `limit` events, oldest first; `since`: also every event from that id on.
   * `before`: only events below that id, so a client pages further back from its oldest event.
   */
  listEvents(taskId: string, limit = 500, since?: number, before = Number.MAX_SAFE_INTEGER): Event[] {
    const rows = this.db.prepare(
      `SELECT * FROM event WHERE task_id = ? AND id < ? AND (id >= ? OR id IN
         (SELECT id FROM event WHERE task_id = ? AND id < ? ORDER BY id DESC LIMIT ?)) ORDER BY id`,
    ).all(taskId, before, since ?? Number.MAX_SAFE_INTEGER, taskId, before, limit) as unknown as EventRow[];
    return rows.map(readEventRow);
  }
  /** The task's events with these ids, oldest first: whole payloads of events a client got cut. */
  eventsByIds(taskId: string, ids: number[]): Event[] {
    if (!ids.length) return [];
    const rows = this.db.prepare(`SELECT * FROM event WHERE task_id = ? AND id IN (${ids.map(() => '?').join(',')}) ORDER BY id`)
      .all(taskId, ...ids) as unknown as EventRow[];
    return rows.map(readEventRow);
  }
  eventsAfter(taskId: string, after: number, limit: number): Event[] {
    const rows = this.db.prepare('SELECT * FROM event WHERE task_id = ? AND id > ? ORDER BY id LIMIT ?')
      .all(taskId, after, limit) as unknown as EventRow[];
    return rows.map(readEventRow);
  }
  /** Old IDs moved into a note's newest page by an edit, outside the ID-based paging cursor. */
  movedNotes(taskId: string, before: number, since: string): Event[] {
    const rows = this.db.prepare(`SELECT * FROM event WHERE task_id = ? AND id < ? AND edited_at > ? AND kind = 'user'
      ORDER BY edited_at DESC, id DESC LIMIT 500`).all(taskId, before, since) as unknown as EventRow[];
    return rows.map(readEventRow);
  }
  /** Whether the task has events below `id` (more history before a page that starts there). */
  hasEventsBefore(taskId: string, id: number): boolean {
    return !!this.db.prepare('SELECT 1 FROM event WHERE task_id = ? AND id < ? LIMIT 1').get(taskId, id);
  }
  /**
   * Most recent events across all tasks, oldest first; `beforeId` pages further back. `f` narrows
   * them to a feed column's tasks, projects, task statuses, event kinds, and a text search.
   */
  listFeed(limit = 1000, beforeId = Number.MAX_SAFE_INTEGER, f: FeedFilter = {}, cursor?: { ts: string; id: number; editedOrder?: boolean }): Event[] {
    const { where, args } = feedWhere(f);
    if (cursor) {
      const time = cursor.editedOrder ? 'COALESCE(e.edited_at, e.ts)' : 'e.ts';
      const rows = this.db.prepare(`SELECT e.* FROM event e JOIN task t ON t.id=e.task_id
        WHERE (${time} < ? OR (${time} = ? AND e.id < ?)) AND ${where}
        ORDER BY ${time} DESC,e.id DESC LIMIT ?`).all(cursor.ts,cursor.ts,cursor.id,...args,limit) as unknown as EventRow[];
      return this.withResolutions(rows.reverse().map(readEventRow), f);
    }
    const rows = this.db.prepare(
      `SELECT * FROM (SELECT e.* FROM event e JOIN task t ON t.id = e.task_id WHERE e.id < ? AND ${where}
         ORDER BY e.id DESC LIMIT ?) ORDER BY id`,
    ).all(beforeId, ...args, limit) as unknown as EventRow[];
    return this.withResolutions(rows.map(readEventRow), f);
  }
  /** Search and kind filters drop answers that do not match; each question carries its own instead. */
  private withResolutions(events: Event[], f: FeedFilter): Event[] {
    if (!f.q && !f.kinds?.length) return events;
    return events.map(e => {
      const resolution = this.questionResolution(e);
      return resolution ? { ...e, resolution: feedEvent(resolution) } : e;
    });
  }
  /** The first event settling a question, by the rules of web buildPosts. */
  private questionResolution(e: Event): Event | undefined {
    const p = e.payload as { decision?: string; questionId?: string; questions?: unknown[] };
    let row: unknown;
    if (e.kind === 'question' && p.decision === 'pending' && p.questionId) {
      if (this.getQuestion(p.questionId)?.status === 'pending') return;
      row = this.db.prepare(`SELECT * FROM event WHERE task_id = ? AND id > ? AND kind IN ('user', 'question') AND json_valid(payload_json)
        AND CASE WHEN kind = 'user' THEN json_extract(payload_json, '$.answers')
          WHEN json_extract(payload_json, '$.decision') != 'pending' THEN json_extract(payload_json, '$.questionId') END = ?
        ORDER BY id LIMIT 1`).get(e.task_id, e.id, p.questionId);
    } else if (e.kind === 'assistant' && Array.isArray(p.questions) && p.questions.length) {
      // Only answers are read: the planner would otherwise walk every later event of the task.
      row = this.db.prepare(`SELECT * FROM event INDEXED BY event_async_answers WHERE task_id = ? AND id > ? AND kind='user'
        AND json_valid(payload_json) AND json_type(payload_json)='object' AND json_type(payload_json, '$.request') IS NULL
        AND CASE WHEN json_type(payload_json, '$.async_question_id') IS NULL
          THEN COALESCE(json_extract(payload_json, '$.async_question_watermark'), id) >= ?
          ELSE json_extract(payload_json, '$.async_question_id') = ? END
        ORDER BY id LIMIT 1`).get(e.task_id, e.id, e.id, e.id);
    }
    return row ? readEventRow(row as EventRow) : undefined;
  }
  conversationMatches(query: string, limit: number, task?: string, project?: string, before?: {ts: string; id: number}): ConversationRow[] {
    const time = conversationTime('e.ts');
    const body = "json_extract(e.payload_json, '$.text')";
    const predicates = [
      `e.kind IN (${conversationKindsSql})`,
      `CASE WHEN json_valid(e.payload_json) THEN json_type(e.payload_json, '$.text') = 'text' END`,
    ];
    const params: Record<string, string | number> = { query, limit };
    if (task) { predicates.push('e.task_id = :task'); params.task = task; }
    if (project) params.project = project;
    if (before) {
      const boundary = conversationTime(':beforeTs');
      // The scalar bound lets SQLite seek into the expression index before checking the ID tie-breaker.
      predicates.push(`${time} <= ${boundary}`, `(${time}, e.id) < (${boundary}, :beforeId)`);
      params.beforeTs = before.ts;
      params.beforeId = before.id;
    }
    const order = `ORDER BY ${time} DESC, e.id DESC LIMIT :limit`;
    predicates.push(`${SEARCH_MATCH}(${body}, :query)`);
    const matches = predicates.join(' AND ');
    // Only each task's newest matching page can contribute to the project's newest page.
    const from = project && !task
      ? `task t CROSS JOIN event e ON e.id IN (
          SELECT e.id FROM event e WHERE e.task_id = t.id AND ${matches} ${order}
        ) WHERE t.project_id = :project`
      : `event e JOIN task t ON t.id = e.task_id WHERE ${matches}${project ? ' AND t.project_id = :project' : ''}`;
    return this.db.prepare(`SELECT e.task_id, t.title AS task_title, e.id AS event_id, e.kind, e.ts, ${body} AS text,
      ${BEING_WRITTEN} AS incomplete
      FROM ${from} ${order}`).all(params) as unknown as ConversationRow[];
  }
  /**
   * How many posts (web buildPosts) a feed column has in all, and in how many tasks: the events
   * listFeed gives for `f` that start a post rather than fold into the one before.
   */
  countFeed(f: FeedFilter = {}): { posts: number; tasks: number } {
    const { where, args } = feedWhere(f);
    return this.db.prepare(
      `SELECT count(*) AS posts, count(DISTINCT e.task_id) AS tasks FROM event e JOIN task t ON t.id = e.task_id
         WHERE ${where} AND ${IS_POST}`,
    ).get(...args) as unknown as { posts: number; tasks: number };
  }
  /**
   * A task's newest event without its payload: the task list only needs when it happened, and a
   * tool result can be hundreds of KB, sent again with every task update. A status event keeps its
   * state (`{ state }`), so a page can tell a turn that finished from one that was interrupted.
   */
  lastEvent(taskId: string, note = false): Event | undefined {
    const row = this.db.prepare(
      `SELECT id, session_id, task_id, ts, kind, edited_at, CASE WHEN kind = 'status' THEN CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.state') ELSE 'warning' END END AS state
         FROM event WHERE task_id = ? ORDER BY ${note ? 'COALESCE(edited_at, ts) DESC, ' : ''}id DESC LIMIT 1`,
    ).get(taskId) as unknown as (Omit<Event, 'payload' | 'edited_at'> & { state: string | null; edited_at: string | null }) | undefined;
    if (!row) return undefined;
    const { state, edited_at, ...e } = row;
    return { ...e, ...(edited_at && { edited_at }), payload: state == null ? null : { state } };
  }

  saveApprovalDelivery(command: Extract<import('../../shared/protocol.ts').HubToRunner,{type:'approval_result'}>) {
    this.db.prepare('INSERT INTO approval_delivery VALUES (?,?,?)').run(command.approvalId,command.sessionId,JSON.stringify(command));
  }
  approvalDelivery(id:string,sessionId:string): Extract<import('../../shared/protocol.ts').HubToRunner,{type:'approval_result'}> | undefined {
    const row=this.db.prepare('SELECT command_json FROM approval_delivery WHERE approval_id=? AND session_id=?').get(id,sessionId) as {command_json:string}|undefined;
    return row?JSON.parse(row.command_json):undefined;
  }
  clearApprovalDelivery(id:string,sessionId:string) {
    this.db.prepare('DELETE FROM approval_delivery WHERE approval_id=? AND session_id=?').run(id,sessionId);
  }
  approvalDeliverySessions() {
    return (this.db.prepare('SELECT DISTINCT session_id FROM approval_delivery').all() as {session_id:string}[]).map(row=>row.session_id);
  }
  reconcileApprovalDeliveries(sessionId:string,live:Set<string>) {
    const rows=this.db.prepare('SELECT approval_id FROM approval_delivery WHERE session_id=?').all(sessionId) as {approval_id:string}[];
    for(const row of rows)if(!live.has(row.approval_id))this.clearApprovalDelivery(row.approval_id,sessionId);
  }
  hasApprovalDecision(id:string,sessionId:string) {
    return !!this.db.prepare("SELECT 1 FROM event WHERE session_id=? AND kind='approval' AND json_valid(payload_json) AND json_extract(payload_json,'$.approvalId')=? AND json_extract(payload_json,'$.decision') IN ('allowed','denied') LIMIT 1").get(sessionId,id);
  }
  createApproval(a: Approval) {
    this.db.prepare('INSERT INTO approval VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(a.id, a.session_id, a.task_id, a.tool_name, JSON.stringify(a.input), a.status, a.created_at);
    a.queue_order = this.queueOrder('','approval',a.id);
  }
  setApprovalPermission(id:string, request:import('../../shared/permissions.ts').PermissionRequest) {
    this.db.prepare('INSERT INTO approval_permission VALUES (?,?)').run(id,JSON.stringify(request));
  }
  approvalPermission(id:string):import('../../shared/permissions.ts').PermissionRequest|undefined {
    const row=this.db.prepare('SELECT request_json FROM approval_permission WHERE approval_id=?').get(id) as {request_json:string}|undefined;
    return row?JSON.parse(row.request_json):undefined;
  }
  setApprovalStatus(id: string, status: Approval['status']) {
    this.db.prepare('UPDATE approval SET status = ? WHERE id = ?').run(status, id);
  }
  getApproval(id: string): Approval | undefined {
    const row = this.db.prepare('SELECT * FROM approval WHERE id = ?').get(id) as
      unknown as (Omit<Approval, 'input'> & { input_json: string }) | undefined;
    if (!row) return undefined;
    const { input_json, ...a } = row;
    return { ...a, input: JSON.parse(input_json), queue_order:this.queueOrder('','approval',a.id),permission:this.approvalPermission(a.id) };
  }
  pendingCounts(taskId: string) {
    return this.db.prepare(`SELECT
      (SELECT count(*) FROM approval WHERE task_id = ? AND status = 'pending') AS pending_approvals,
      (SELECT count(*) FROM question WHERE task_id = ? AND status = 'pending') AS pending_questions`)
      .get(taskId, taskId) as { pending_approvals: number; pending_questions: number };
  }
  pendingApprovals(): Approval[] {
    const rows = this.db.prepare("SELECT * FROM approval WHERE status = 'pending' ORDER BY created_at").all() as
      unknown as (Omit<Approval, 'input'> & { input_json: string })[];
    return rows.map(({ input_json, ...a }) => ({ ...a, input: JSON.parse(input_json), queue_order:this.queueOrder('','approval',a.id),permission:this.approvalPermission(a.id) }));
  }

  createQuestion(q: Question) {
    this.db.prepare('INSERT INTO question VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(q.id, q.session_id, q.task_id, q.text, q.status, q.answer, q.created_at, q.answered_at);
    q.queue_order = this.queueOrder('','question',q.id);
  }
  getQuestion(id: string): Question | undefined {
    const question = this.db.prepare('SELECT * FROM question WHERE id = ?').get(id) as unknown as Question | undefined;
    return question && {...question,queue_order:this.queueOrder('','question',question.id)};
  }
  setQuestionStatus(id: string, status: Question['status'], answer: string | null = null) {
    this.db.prepare('UPDATE question SET status = ?, answer = ?, answered_at = ? WHERE id = ?').run(status, answer, now(), id);
  }
  pendingQuestions(): Question[] {
    return (this.db.prepare("SELECT * FROM question WHERE status = 'pending' ORDER BY created_at").all() as unknown as Question[])
      .map(question=>({...question,queue_order:this.queueOrder('','question',question.id)}));
  }
  createRequest(r: AgentRequest) {
    this.db.prepare(`INSERT INTO request (id, from_task_id, from_session_id, to_task_id, to_session_id, text, status, answer,
      approval_id, queued_id, prompt_event_id, created_at, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(r.id, r.from_task_id, r.from_session_id, r.to_task_id, r.to_session_id, r.text, r.status, r.answer,
        r.approval_id, r.queued_id, r.prompt_event_id, r.created_at, r.answered_at);
  }
  getRequest(id: string): AgentRequest | undefined {
    return this.db.prepare('SELECT * FROM request WHERE id = ?').get(id) as unknown as AgentRequest | undefined;
  }
  updateRequest(id: string, r: Partial<Pick<AgentRequest, 'status' | 'answer' | 'approval_id' | 'queued_id' | 'prompt_event_id' | 'to_session_id' | 'answered_at'>>) {
    const keys = Object.keys(r) as (keyof typeof r)[];
    if (!keys.length) return;
    this.db.prepare(`UPDATE request SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => r[k] ?? null), id);
  }
  /** Requests not settled yet: waiting for approval, queued at the target, or being answered. */
  openRequests(): AgentRequest[] {
    return this.db.prepare("SELECT * FROM request WHERE status IN ('approval', 'queued', 'running') ORDER BY created_at")
      .all() as unknown as AgentRequest[];
  }
  /** The task's newest `user` event, or its newest `assistant` one after event `afterId`. */
  lastEventOf(taskId: string, kind: 'user' | 'assistant', afterId = 0): Event | undefined {
    const row = this.db.prepare('SELECT * FROM event WHERE task_id = ? AND kind = ? AND id > ? ORDER BY id DESC LIMIT 1')
      .get(taskId, kind, afterId) as unknown as EventRow | undefined;
    return row && readEventRow(row);
  }
  /** Latest input event, including delivered agent requests, for notification boundaries. */
  lastInputMessageId(taskId: string): number | null {
    const row = this.db.prepare("SELECT id FROM event WHERE task_id=? AND kind='user' ORDER BY id DESC LIMIT 1")
      .get(taskId) as { id: number } | undefined;
    return row?.id ?? null;
  }

  /** A runner starting this input as a new turn overrides the hub's provisional steering decision. */
  markTurnInput(sessionId: string, inputEventId: number) {
    this.db.prepare("UPDATE event SET payload_json=json_set(payload_json, '$.continues_turn', json('false')) WHERE session_id=? AND id=? AND kind='user'")
      .run(sessionId, inputEventId);
  }

  lastTurnInputId(taskId: string, sessionId: string | null): number | null {
    if (!sessionId) return null;
    const row = this.db.prepare(`SELECT id FROM event WHERE task_id=? AND session_id=? AND kind='user'
      AND json_valid(payload_json) AND COALESCE(json_extract(payload_json, '$.continues_turn'), 0) != 1 ORDER BY id DESC LIMIT 1`)
      .get(taskId, sessionId) as {id: number} | undefined;
    return row?.id ?? null;
  }

  /** Resume admission follows human turn inputs; incoming agent requests cannot supersede a question. */
  lastUserTurnInputId(taskId: string, sessionId: string): number | null {
    const row = this.db.prepare(`SELECT id FROM event WHERE task_id=? AND session_id=? AND kind='user'
      AND json_valid(payload_json) AND COALESCE(json_extract(payload_json, '$.continues_turn'), 0) != 1
      AND json_type(payload_json)='object' AND json_type(payload_json, '$.request') IS NULL ORDER BY id DESC LIMIT 1`).get(taskId, sessionId) as {id:number} | undefined;
    return row?.id ?? null;
  }

  /** Latest user-authored prompt, excluding another agent's delivered request. */
  lastUserMessageId(taskId: string): number | null {
    const row = this.db.prepare(`SELECT id FROM event WHERE task_id=? AND kind='user'
      AND json_valid(payload_json) AND json_type(payload_json)='object' AND json_type(payload_json, '$.request') IS NULL ORDER BY id DESC LIMIT 1`)
      .get(taskId) as { id: number } | undefined;
    return row?.id ?? null;
  }

  /** Explicit answers settle one question; queued ordinary replies settle only their captured range. */
  openAsyncQuestions(taskId: string, sessionId: string | null = this.latestSession(taskId)?.id ?? null, includeReserved = false): { event_id: number; text: string; ts: string; queue_order?: number }[] {
    if (!sessionId) return [];
    // Materialize each answer set once, rather than scanning the task's history for every question.
    const rows = this.db.prepare(`WITH answers AS MATERIALIZED (
        SELECT id, json_extract(payload_json, '$.async_question_id') AS question_id,
          json_type(payload_json, '$.async_question_id') AS question_type,
          COALESCE(json_extract(payload_json, '$.async_question_watermark'), id) AS watermark
        FROM event WHERE task_id = ? AND kind = 'user' AND json_valid(payload_json) AND json_type(payload_json)='object'
          AND json_type(payload_json, '$.request') IS NULL
      ), waiting AS MATERIALIZED (
        SELECT async_question_id, async_question_watermark FROM queued WHERE task_id = ? AND ? = 0
      )
      SELECT e.id, e.ts, e.payload_json FROM event e
      WHERE e.task_id = ? AND e.session_id = ? AND e.kind = 'assistant'
      AND e.id > MAX(
        COALESCE((SELECT MAX(watermark) FROM answers WHERE question_type IS NULL), 0),
        COALESCE((SELECT MAX(async_question_watermark) FROM waiting), 0))
      AND json_valid(e.payload_json) AND json_array_length(e.payload_json, '$.questions') > 0
      AND e.id NOT IN (SELECT question_id FROM answers WHERE question_id IS NOT NULL AND id > question_id)
      AND e.id NOT IN (SELECT async_question_id FROM waiting WHERE async_question_id IS NOT NULL)
      ORDER BY e.id DESC`).all(taskId, taskId, Number(includeReserved), taskId, sessionId) as { id: number; ts: string; payload_json: string }[];
    return rows.map(row => ({ event_id: row.id, text: JSON.parse(row.payload_json).text ?? '', ts: row.ts, queue_order:this.queueOrder('','ask',String(row.id)) }));
  }

  openAsyncQuestion(taskId: string): { event_id: number; text: string; ts: string; queue_order?: number } | null {
    return this.openAsyncQuestions(taskId)[0] ?? null;
  }

  /** Projects whose root contains `path`, deepest first. */
  projectsContaining(path: string): Project[] {
    return this.listProjects()
      .filter((p) => path === p.root_path || path.startsWith(p.root_path.replace(/\/$/, '') + '/'))
      .sort((a, b) => b.root_path.length - a.root_path.length);
  }

  enqueue(q: Queued) {
    this.origins.remember(q.id);
    this.db.prepare(`INSERT INTO queued (id, task_id, session_id, text, body, skills_json, mode, created_at, kind, channel_context_json, skill_snapshot_json, connector_context_json, note_context_json, async_question_id, async_question_watermark, request_mentions_json, request_local_mentions_json, ord)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT coalesce(max(ord), 0) + 1 FROM queued))`)
      .run(q.id, q.task_id, q.session_id, q.text, q.body, JSON.stringify(q.skills), q.mode, q.created_at, q.kind ?? null, q.channel_context ? JSON.stringify(q.channel_context) : null, q.skill_snapshot ? JSON.stringify(q.skill_snapshot) : null, q.connector_context === undefined ? null : JSON.stringify(q.connector_context), q.note_context ? JSON.stringify(q.note_context) : null, q.async_question_id ?? null, q.async_question_watermark ?? null, q.request_mentions ? JSON.stringify(q.request_mentions) : null, q.request_local_mentions ? JSON.stringify(q.request_local_mentions) : null);
  }
  /** Hands a session's waiting messages to the session that replaced it. */
  moveQueued(fromSession: string, toSession: string) {
    this.db.prepare('UPDATE queued SET session_id = ? WHERE session_id = ?').run(toSession, fromSession);
  }
  /** Waiting messages in the order they go out: of one session, of one task, or all. */
  queued(by: { sessionId?: string; taskId?: string } = {}): Queued[] {
    const [where, arg] = by.sessionId ? ['WHERE session_id = ?', by.sessionId] : by.taskId ? ['WHERE task_id = ?', by.taskId] : ['', null];
    const stmt = this.db.prepare(`SELECT * FROM queued ${where} ORDER BY ord, created_at, rowid`);
    const rows = (arg ? stmt.all(arg) : stmt.all()) as unknown as (Omit<Queued, 'skills' | 'skill_snapshot'> & { skills_json: string; channel_context_json: string | null; skill_snapshot_json: string | null; connector_context_json: string | null; note_context_json: string | null; request_mentions_json: string | null; request_local_mentions_json: string | null; ord: number })[];
    return rows.map(({ skills_json, channel_context_json, skill_snapshot_json, connector_context_json, note_context_json, request_mentions_json, request_local_mentions_json, ord: _, ...q }) => ({ ...q, ...(connector_context_json !== null ? {connector_context:JSON.parse(connector_context_json)} : {}), skills: JSON.parse(skills_json), ...(channel_context_json ? { channel_context: JSON.parse(channel_context_json) } : {}), ...(skill_snapshot_json ? { skill_snapshot: JSON.parse(skill_snapshot_json) } : {}), ...(note_context_json ? { note_context: JSON.parse(note_context_json) } : {}), ...(request_mentions_json ? { request_mentions: JSON.parse(request_mentions_json) } : {}), ...(request_local_mentions_json ? {request_local_mentions: JSON.parse(request_local_mentions_json)} : {}) }));
  }
  /** Puts waiting messages in the order of `ids` (all of one task's), reusing their order slots. */
  reorderQueued(ids: string[]) {
    const slots = (this.db.prepare(`SELECT ord FROM queued WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY ord`)
      .all(...ids) as { ord: number }[]).map((r) => r.ord);
    const set = this.db.prepare('UPDATE queued SET ord = ? WHERE id = ?');
    this.db.exec('BEGIN');
    try { ids.forEach((id, i) => set.run(slots[i], id)); this.db.exec('COMMIT'); }
    catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }
  /** Removes a waiting message; false when it was already sent or cancelled. */
  dequeue(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM queued WHERE id = ?').run(id).changes) > 0;
  }

  scheduleReply(q: ScheduledReply) {
    this.origins.remember(q.id);
    this.db.prepare('INSERT INTO scheduled_reply (id, task_id, session_id, text, created_at, scheduled_at, request_local_mentions_json, request_mentions_json, async_question_watermark, repeat_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(q.id, q.task_id, q.session_id, q.text, q.created_at, q.scheduled_at, q.request_local_mentions ? JSON.stringify(q.request_local_mentions) : null, q.request_mentions ? JSON.stringify(q.request_mentions) : null, q.async_question_watermark ?? null, q.repeat ? JSON.stringify(q.repeat) : null);
  }
  updateSeries(q:ScheduledReply) {
    this.db.prepare('UPDATE scheduled_reply SET scheduled_at=?,repeat_json=? WHERE id=?').run(q.scheduled_at,JSON.stringify(q.repeat),q.id);
  }
  private readScheduledReply(row: unknown): ScheduledReply | undefined {
    if (!row) return undefined;
    const {repeat_json, request_local_mentions_json, request_mentions_json, ...reply} = row as ScheduledReply & {repeat_json?:string|null;request_local_mentions_json?: string | null; request_mentions_json?: string | null};
    return {...reply,...(repeat_json && {repeat:JSON.parse(repeat_json)}), ...(request_local_mentions_json ? {request_local_mentions: JSON.parse(request_local_mentions_json)} : {}),
      ...(request_mentions_json ? {request_mentions: JSON.parse(request_mentions_json)} : {})};
  }
  scheduledReplies(taskId: string): ScheduledReply[] {
    return this.db.prepare('SELECT * FROM scheduled_reply WHERE task_id = ? ORDER BY scheduled_at, rowid').all(taskId).map(row => this.readScheduledReply(row)!);
  }
  nextScheduledReply(): ScheduledReply | undefined {
    return this.readScheduledReply(this.db.prepare(`SELECT r.* FROM scheduled_reply r JOIN session s ON s.id=r.session_id
      WHERE json_extract(r.repeat_json,'$.paused') IS NOT 1 AND NOT EXISTS (SELECT 1 FROM remote_runner p WHERE p.id=s.runner_id)
      ORDER BY r.scheduled_at, r.rowid LIMIT 1`).get());
  }
  dueScheduledReplies(at: string, runnerId?: string): ScheduledReply[] {
    const owner = runnerId ? 's.runner_id=?' : 'NOT EXISTS (SELECT 1 FROM remote_runner p WHERE p.id=s.runner_id)';
    return this.db.prepare(`SELECT r.* FROM scheduled_reply r JOIN session s ON s.id=r.session_id
      WHERE r.scheduled_at <= ? AND json_extract(r.repeat_json,'$.paused') IS NOT 1 AND ${owner} ORDER BY r.scheduled_at, r.rowid`).all(at, ...(runnerId ? [runnerId] : [])).map(row => this.readScheduledReply(row)!);
  }
  queuedScheduledSessions(runnerId: string): string[] {
    return (this.db.prepare(`SELECT DISTINCT q.session_id FROM queued q JOIN session s ON s.id=q.session_id
      WHERE q.kind='scheduled' AND s.runner_id=?`).all(runnerId) as { session_id: string }[]).map(q => q.session_id);
  }
  dropScheduledReply(taskId: string, id: string): ScheduledReply | undefined {
    return this.readScheduledReply(this.db.prepare('DELETE FROM scheduled_reply WHERE task_id = ? AND id = ? RETURNING *').get(taskId, id));
  }
  dropScheduledReplies(sessionId: string) {
    const future = this.db.prepare('DELETE FROM scheduled_reply WHERE session_id = ?').run(sessionId);
    const due = this.db.prepare("DELETE FROM queued WHERE session_id = ? AND kind='scheduled'").run(sessionId);
    return Number(future.changes) + Number(due.changes);
  }

  upsertRunner(id: string, host: string, capabilities: unknown) {
    this.db.prepare(`INSERT INTO runner VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET host = excluded.host, capabilities_json = excluded.capabilities_json,
      last_seen = excluded.last_seen`).run(id, host, JSON.stringify(capabilities), now());
  }
}
