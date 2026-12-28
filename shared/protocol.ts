import {validCodeReceipt,type CodeReceipt,type CodeResultEvidence} from './code-activity.ts';
import {validPathRequest,validPathReport,type PathRequest,type PathReport} from './path-completion.ts';
import {validSharedModelReport,validSharedModelRequest,type SharedModelReport,type SharedModelRequest} from './shared-model.ts';
import {validProfileAction,type ProfileAction,type ProfileReport} from './account-profiles.ts';
// Messages between the hub and a runner. The runner is a separate daemon (daemon.ts) so that
// restarting the hub does not kill running sessions; the two exchange these shapes as
// newline-delimited JSON over a loopback TCP socket.

import type { Effort, EngineName, ModelName, PermissionMode } from './compose.ts';
import { checkModelCatalogs, type ModelCatalogs } from './model-catalog.ts';
import type { RunnerStatusState } from './events.ts';
import { checkUsageReport, checkUsageRequest, type UsageReport, type UsageRequest } from './runner-usage.ts';

/**
 * Answers to an ASK_USER approval (a multiple-choice question from the agent), keyed by question
 * text. Several picks of one question are joined with ", "; free text goes in as typed.
 */
export type Answers = Record<string, string>;
/** The tool name of an agent's multiple-choice question; its input is Claude's AskUserQuestion input. */
export const ASK_USER = 'AskUserQuestion';

export type Engine = EngineName;
export interface SkillTransfer { name: string; path: string; content: string; executable: boolean }
/** Files and selected tags captured when the user input was accepted. */
export interface SkillSnapshot { offsets?: number[]; version: 1; selected: string[]; files: SkillTransfer[]; hashes: Record<string, string>; digest: string }

/**
 * Bumped when a message changes in a way the other side must know. The hub sends its version with
 * the token; the runner says its own in the hello, and the hub warns when they differ.
 */
export const PROTOCOL_VERSION = 1;

/** What a runner can do: the engines it runs, and `close`: it understands the close command. */
export interface Capabilities {
  codeOpeningContext?:1; engines: string[]; close?: boolean; skillSnapshot?: boolean; instructions?: boolean; connectorMcp?: boolean; agyMcp?: boolean; agySteering?: true; agyFork?: true; ipv6Mcp?: true; modelCatalogs?: ModelCatalogs; usage?: true; accountProfiles?: true; accountAutoSwitch?:true; accountPriority?:true; pathCompletion?:true;
  /** Runs one model call for a shared request. Only a runner that never stores its messages says so. */
  sharedModel?:true }

/** A Codex question asked in passing (delivery 'async'): the user's next message answers it. */
export interface AsyncQuestion { title: string; options: string[] }

export type HubToRunner =
  | {type:'code_activity_sync';sessionId:string}
  | {type:'code_activity_epoch_check';sessionId:string;previousEpoch:string;epoch:string;challenge:string}
  | {type:'code_activity_ack';sessionId:string;epoch:string;seq:number}
  /**
   * The first message on a connection. The runner takes the connection as the hub's only with the
   * token (data/runner-token, which only this user can read), so another local process can't.
   */
  | { type: 'auth'; token: string; protocolVersion: number; confirmOutput?: true }
  /**
   * `skills`: desk skills (#tags) to apply to this message only. `skillsHome`: the desk plugin
   * directory (skills.ts) the session loads skills from; both engines read the same files.
   * `fork`: start a new conversation from a copy of `resume` instead of continuing it (#fork).
   * `createDirectory`: an explicitly named new remote project's first start may create its directory.
   * `model`/`effort`: the task's model (alias or family) and effort; absent leaves the engine's default.
   */
  | { type: 'start'; sessionId: string; requestCredential?: string; requestInputId?: string; engine: Engine; cwd: string; prompt: string; resume?: string; fork?: boolean; createDirectory?: true;
      permissionMode: PermissionMode; assistantStreaming?: boolean; connectorMcp?: {url:string;token:string}; ipv6DeskMcpUrl?: string; instructions?: string; model?: ModelName; effort?: Effort; skills?: string[]; skillsHome?: string; skillFiles?: SkillTransfer[]; skillSnapshot?: SkillSnapshot;
      /** The hub records subagents: the runner may send `subagent` and `subagent_event` for this session. */
      subagents?: true; subagentLinks?: { id: string; toolUseId: string; info?: SubagentInfo }[] }
  /** `steer`: add the message to the running turn (#now) instead of running it after (the hub queues #later). */
  | { type: 'send'; sessionId: string; inputEventId?: number; requestInputId?: string; text: string; skills?: string[]; steer?: boolean; requiresAgySteering?: true; skillFiles?: SkillTransfer[]; skillSnapshot?: SkillSnapshot }
  | { type: 'request_probe'; sessionId:string;requestInputId:string }
  | { type: 'set_mode'; sessionId: string; permissionMode: PermissionMode }
  /** Changes what is given; takes effect from the next turn. */
  /** Metadata only; sessionId is a control-channel identifier, never an engine session. */
  | { type: 'refresh_models'; sessionId: string; force?: boolean }
  | {type:'path_completion';sessionId:string;request:PathRequest;expiresAt:number}
  | {type:'shared_model';sessionId:string;request:SharedModelRequest}
  | { type:'account_profiles'; sessionId:string; request:ProfileAction; expiresAt?:number; retainedSessionIds?:string[]; existingSession?:boolean }
  | { type: 'refresh_usage'; sessionId: string; request: UsageRequest }
  | { type: 'set_model'; sessionId: string; model?: ModelName; effort?: Effort }
  | { type: 'interrupt'; sessionId: string }
  /** Ends the session now (the user closed it); a turn in progress is cut. */
  | { type: 'close'; sessionId: string }
  | { type: 'approval_result'; sessionId: string; approvalId: string; allow: boolean; message?: string; answers?: Answers };

export type RunnerEvent =
  | { kind: 'assistant'; text: string; streamId?: string; revision?: number; streamComplete?: true; questions?: AsyncQuestion[] }
  | { kind: 'tool'; toolUseId: string; name: string; input: unknown }
  | { kind: 'tool_result'; toolUseId: string; isError: boolean; text: string; codeEvidence?:CodeResultEvidence }
  /**
   * 'model_changed': a turn ran on another model than the session last reported (after set_model).
   * 'warning': something the user should see that doesn't stop the turn (the task status is left alone);
   * 'error' is for a turn or session that failed.
   */
  | { kind: 'status'; state: RunnerStatusState; detail?: Record<string, unknown> };

/** Work the agent left running between turns, such as a subagent started in the background. */
export interface BackgroundTask { id: string; type: string; description: string; agent?: string; state?: 'unknown'; backgroundEvidence?: 'native' }

/**
 * A subagent or background command a session started, as far as the engine tells: Claude reports
 * each one's start, progress and end; for the others the hub follows the background list.
 * 'ended': it stopped running without saying how.
 * 'unknown': recovered identity without evidence of its current execution state.
 */
export type SubagentStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'ended' | 'unknown';
export interface SubagentInfo {
  id: string; type: string; description: string; agent?: string; status: SubagentStatus;
  /** It runs alongside the agent's turn instead of blocking the tool call that started it. */
  background?: boolean;
  backgroundEvidence?: 'native';
  /** The subagent that started this one. */
  parentId?: string;
  /** The tool call (Agent, Bash…) that started it, in the conversation of its parent. */
  toolUseId?: string;
  /** A background command: the command it ran, and the end of what it printed once it ended. */
  command?: string;
  output?: string;
  usage?: { tokens: number; toolUses: number; durationMs: number };
  lastTool?: string;
  /** Its result when it ended, or a one-line progress note while it runs. */
  summary?: string;
  /** The source's precise limitation, including unavailable historical records. */
  detailNote?: string;
}
/** What a subagent was told ('user': its prompt or a follow-up), said and did, like a thread's events. */
export type SubagentEvent = (Exclude<RunnerEvent, { kind: 'status' }> | { kind: 'user'; text: string; codexCallId?: string }) & { sourceId?: string; historical?:true };

/** A session the runner is still running, reported when the hub (re)connects. */
export interface LiveSession {
  sessionId: string; busy: boolean;
  approvals: { approvalId: string; toolName: string; input: unknown; permission?: import('./permissions.ts').PermissionRequest }[];
  background?: BackgroundTask[];
}

export type RunnerToHub =
  | {type:'code_activity';sessionId:string;receipt:CodeReceipt}
  | {type:'code_activity_epoch_confirm';sessionId:string;previousEpoch:string;epoch:string;challenge:string;seq:number}
  /** `protocolVersion`: absent from runners before it. */
  | { type: 'hello'; runnerId: string; host: string; capabilities: Capabilities; sessions: LiveSession[]; protocolVersion?: number; outputStream?: string;
    /** Sessions that closed idle, whose `closed` is still to come behind their last output. */ idleClosed?: string[] }
  | {type:'path_completion';sessionId:string;report:PathReport}
  | {type:'shared_model';sessionId:string;report:SharedModelReport}
  | { type:'account_profiles'; sessionId:string; report:ProfileReport }
  | { type: 'usage'; sessionId: string; report: UsageReport }
  | { type: 'engine_session'; sessionId: string; engineSessionId: string }
  | { type: 'event'; sessionId: string; event: RunnerEvent }
  | { type: 'busy'; sessionId: string; busy: boolean; inputEventId?: number; awaitingContinuation?: boolean }
  /** Everything the session has running in the background now (replaces the last list). */
  | { type: 'background'; sessionId: string; tasks: BackgroundTask[] }
  /** Only to a hub that asked for them (`start.subagents`); `subagent` replaces what was known of it. */
  | { type: 'subagent'; sessionId: string; subagent: SubagentInfo }
  | { type: 'subagent_event'; sessionId: string; subagentId: string; event: SubagentEvent }
  | { type: 'approval_request'; sessionId: string; approvalId: string; toolName: string; input: unknown; permission?: import('./permissions.ts').PermissionRequest }
  | { type: 'approval_cancelled'; sessionId: string; approvalId: string; reason?: 'expired' }
  /**
   * The session ended. `busy`: whether a turn was still in progress (runner's view). `reason`
   * 'idle': the runner closed it after RUNNER_IDLE_MS without activity; 'user': the user closed it;
   * 'shutdown': the runner process is stopping, without cancelling queued user input.
   * Either way the next message resumes it.
   */
  | { type: 'closed'; sessionId: string; error?: string; busy?: boolean; reason?: 'idle' | 'user' | 'shutdown' };

export interface EngineAdapter {
  send(text: string, skills?: string[], steer?: boolean, skillSnapshotHome?: string, requestInputId?:string, inputEventId?:number): void;
  interrupt(): Promise<void>;
  setMode(mode: PermissionMode): Promise<void>;
  setModel(model?: ModelName, effort?: Effort): Promise<void>;
  resolveApproval(approvalId: string, allow: boolean, message?: string, answers?: Answers): void | Promise<void>;
  close(): void;
}

// Each side checks what it reads off the socket before acting on it: a malformed message is dropped
// with a log line instead of throwing halfway through.

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => typeof v === 'string';
const optStr = (v: unknown) => v === undefined || typeof v === 'string';
const strList = (v: unknown) => v === undefined || (Array.isArray(v) && v.every(str));
const snapshot = (v: unknown) => v === undefined || (isObj(v) && v.version === 1 && str(v.digest)
  && Array.isArray(v.selected) && v.selected.every(str) && Array.isArray(v.files)
  && isObj(v.hashes));
const ipv6DeskMcpEndpoint = /^http:\/\/\[::1\]:([0-9]{1,5})\/mcp$/;
const connectorMcpEndpoint = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([0-9]{1,5})\/v1\/connector-mcp$/;
const validMcpEndpoint = (url: unknown, pattern: RegExp) => {
  if (typeof url !== 'string') return false;
  const match = pattern.exec(url);
  return !!match && match[0] === url && Number(match[1]) > 0 && Number(match[1]) <= 65535;
};
const connectorMcp = (v: unknown) => {
  if (v === undefined) return true;
  return isObj(v) && typeof v.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v.token)
    && validMcpEndpoint(v.url, connectorMcpEndpoint);
};
const MODES = ['auto', 'default'];
const SUBAGENT_STATUSES: string[] = ['running', 'completed', 'failed', 'stopped', 'ended', 'unknown'] satisfies SubagentStatus[];
function validSubagentInfo(s: Record<string, unknown>) {
  if (!str(s.id) || !s.id || !str(s.type) || !str(s.description) || !SUBAGENT_STATUSES.includes(s.status as string)) return false;
  if (!['agent','parentId','toolUseId','command','output','lastTool','summary','detailNote'].every(k => optStr(s[k]))) return false;
  if (s.backgroundEvidence !== undefined && s.backgroundEvidence !== 'native') return false;
  if (s.background !== undefined && typeof s.background !== 'boolean') return false;
  const usage=s.usage;
  return usage === undefined || isObj(usage) && ['tokens','toolUses','durationMs'].every(k => typeof usage[k] === 'number' && Number.isFinite(usage[k]) && usage[k] >= 0);
}

function validSubagentEvent(e: Record<string, unknown>) {
  if (!optStr(e.sourceId)) return false;
  if (e.kind === 'user') return str(e.text) && optStr(e.codexCallId);
  if (e.kind === 'assistant') return str(e.text);
  if (e.kind === 'tool') return str(e.toolUseId) && str(e.name);
  if (e.kind === 'tool_result') return str(e.toolUseId) && str(e.text) && typeof e.isError === 'boolean';
  return false;
}

/** Streaming metadata is a pair; malformed snapshots must never become independent posts. */
export function validAssistantSnapshot(event: {text?: unknown; streamId?: unknown; revision?: unknown; streamComplete?: unknown}): boolean {
  return str(event.text) && (event.streamId === undefined && event.revision === undefined && event.streamComplete === undefined ||
    typeof event.streamId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(event.streamId)
    && Number.isSafeInteger(event.revision) && (event.revision as number) >= 1
    && (event.streamComplete === undefined || event.streamComplete === true));
}

/** `m` as a hub command, or why it isn't one. */
export function checkHubToRunner(m: unknown): HubToRunner | string {
  if (!isObj(m) || !str(m.type)) return 'not a message';
  if (m.type === 'auth') return str(m.token) && typeof m.protocolVersion === 'number' ? m as HubToRunner : 'bad auth';
  if (!str(m.sessionId) || !m.sessionId) return `${m.type}: no sessionId`;
  if ((m.type === 'send' || m.type === 'start' || m.type === 'request_probe') && m.requestInputId !== undefined
    && !(typeof m.requestInputId === 'string' && /^[a-zA-Z0-9-]{16,100}$/.test(m.requestInputId))) return 'bad request input ID';
  if (m.type === 'send' && m.inputEventId !== undefined && !(Number.isSafeInteger(m.inputEventId) && (m.inputEventId as number) > 0)) return 'bad input event ID';
  if (m.type === 'start' && m.requestCredential !== undefined && !(typeof m.requestCredential === 'string' && /^[\w-]{43}$/.test(m.requestCredential))) return 'bad session credential';
  switch (m.type) {
    case 'code_activity_epoch_check': return [m.previousEpoch,m.epoch,m.challenge].every(v=>typeof v==='string'&&v.length>0&&v.length<=128)?m as HubToRunner:'bad code epoch check';
    case 'code_activity_sync': return m as HubToRunner;
    case 'code_activity_ack': return typeof m.epoch==='string'&&Number.isSafeInteger(m.seq)&&Number(m.seq)>=0?m as HubToRunner:'bad code activity ack';
    case 'request_probe': return m.requestInputId ? m as HubToRunner : 'missing request input ID';
    case 'start':
      return str(m.engine) && str(m.cwd) && (m.cwd as string).startsWith('/') && str(m.prompt) && MODES.includes(m.permissionMode as string)
        && (m.assistantStreaming === undefined || typeof m.assistantStreaming === 'boolean')
        && (m.createDirectory === undefined || m.createDirectory === true && m.resume === undefined && (m.fork === undefined || m.fork === false))
        && connectorMcp(m.connectorMcp) && (m.subagents === undefined || m.subagents === true) && (m.subagentLinks === undefined || Array.isArray(m.subagentLinks) && m.subagentLinks.length <= 10000 && m.subagentLinks.every(x => isObj(x) && str(x.id) && str(x.toolUseId) && (x.info === undefined || isObj(x.info) && x.info.id === x.id && x.info.toolUseId === x.toolUseId && validSubagentInfo(x.info)))) && (m.ipv6DeskMcpUrl === undefined || validMcpEndpoint(m.ipv6DeskMcpUrl, ipv6DeskMcpEndpoint))
        && optStr(m.instructions) && (m.instructions === undefined || (m.instructions as string).length <= 32768) && optStr(m.resume) && optStr(m.model) && optStr(m.effort) && strList(m.skills) && optStr(m.skillsHome) && snapshot(m.skillSnapshot)
        ? m as HubToRunner : 'start: bad fields';
    case 'send': return str(m.text) && strList(m.skills) && snapshot(m.skillSnapshot) ? m as HubToRunner : 'send: bad fields';
    case 'set_mode': return MODES.includes(m.permissionMode as string) ? m as HubToRunner : 'set_mode: bad mode';
    case 'set_model': return optStr(m.model) && optStr(m.effort) ? m as HubToRunner : 'set_model: bad fields';
    case 'refresh_models': return m.force === undefined || typeof m.force === 'boolean' ? m as HubToRunner : 'refresh_models: bad force';
    case 'shared_model': return validSharedModelRequest(m.request) ? m as HubToRunner : 'bad shared model request';
    case 'path_completion': return validPathRequest(m.request) && typeof m.expiresAt==='number' && Number.isFinite(m.expiresAt) ? m as HubToRunner : 'bad path request';
    case 'account_profiles': return validProfileAction(m.request) && (m.existingSession===undefined || typeof m.existingSession==='boolean') && (m.retainedSessionIds===undefined || Array.isArray(m.retainedSessionIds)&&m.retainedSessionIds.every(id=>typeof id==='string')) && (m.expiresAt===undefined || typeof m.expiresAt==='number'&&Number.isFinite(m.expiresAt)) ? m as HubToRunner : 'bad account profile request';
    case 'refresh_usage': return checkUsageRequest(m.request) ? m as HubToRunner : 'refresh_usage: bad request';
    case 'interrupt': case 'close': return m as HubToRunner;
    case 'approval_result':
      return str(m.approvalId) && typeof m.allow === 'boolean' && optStr(m.message) && (m.answers === undefined || isObj(m.answers))
        ? m as HubToRunner : 'approval_result: bad fields';
    default: return `unknown type ${m.type}`;
  }
}

/** `m` as a runner message, or why it isn't one. Payloads (events, tool input) are the engine's and pass as they are. */
export function checkRunnerToHub(m: unknown): RunnerToHub | string {
  if (!isObj(m) || !str(m.type)) return 'not a message';
  if (m.type === 'hello') {
    return str(m.runnerId) && Array.isArray(m.sessions) && isObj(m.capabilities) && Array.isArray(m.capabilities.engines)
      && (m.capabilities.agyMcp === undefined || typeof m.capabilities.agyMcp === 'boolean')
      && (m.capabilities.modelCatalogs === undefined || checkModelCatalogs(m.capabilities.modelCatalogs))
      && (m.idleClosed === undefined || Array.isArray(m.idleClosed) && m.idleClosed.every(str))
      ? m as RunnerToHub : 'hello: bad fields';
  }
  if (!str(m.sessionId)) return `${m.type}: no sessionId`;
  switch (m.type) {
    case 'shared_model': return validSharedModelReport(m.report) ? m as RunnerToHub : 'bad shared model report';
    case 'path_completion': return validPathReport(m.report) && m.report.requestId===m.sessionId ? m as RunnerToHub : 'bad path report';
    case 'account_profiles': return isObj(m.report) && m.report.requestId === m.sessionId && (m.report.error === undefined || typeof m.report.error === 'string') ? m as RunnerToHub : 'bad account profile report';
    case 'usage': return checkUsageReport(m.report) ? m as RunnerToHub : 'usage: bad report';
    case 'engine_session': return str(m.engineSessionId) ? m as RunnerToHub : 'engine_session: no id';
    case 'event': return isObj(m.event) && str(m.event.kind)
      && (m.event.kind !== 'assistant' || validAssistantSnapshot(m.event)) ? m as RunnerToHub : 'event: bad fields';
    case 'busy': {
      if (typeof m.busy !== 'boolean') return 'busy: not a boolean';
      if (m.inputEventId !== undefined && !(m.busy && Number.isSafeInteger(m.inputEventId) && (m.inputEventId as number) > 0)) {
        const {inputEventId: ignored, ...state} = m;
        return state as RunnerToHub;
      }
      return m as RunnerToHub;
    }
    case 'background': return Array.isArray(m.tasks) ? m as RunnerToHub : 'background: no tasks';
    case 'code_activity_epoch_confirm': return [m.previousEpoch,m.epoch,m.challenge].every(v=>typeof v==='string'&&v.length>0&&v.length<=128)&&Number.isSafeInteger(m.seq)&&Number(m.seq)>=0?m as RunnerToHub:'bad code epoch confirmation';
    case 'code_activity': return validCodeReceipt(m.receipt)?m as RunnerToHub:'bad code activity';
    case 'subagent': return isObj(m.subagent) && validSubagentInfo(m.subagent) ? m as RunnerToHub : 'subagent: bad fields';
    case 'subagent_event': return str(m.subagentId) && m.subagentId && isObj(m.event) && validSubagentEvent(m.event)
      ? m as RunnerToHub : 'subagent_event: bad fields';
    case 'approval_request': return str(m.approvalId) && str(m.toolName) ? m as RunnerToHub : 'approval_request: bad fields';
    case 'approval_cancelled': return str(m.approvalId) && (m.reason===undefined || m.reason==='expired')
      ? m as RunnerToHub : 'approval_cancelled: bad fields';
    case 'closed': return optStr(m.error) ? m as RunnerToHub : 'closed: bad error';
    default: return `unknown type ${m.type}`;
  }
}
