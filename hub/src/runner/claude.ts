import {ClaudeHandoff} from './claude-handoff.ts';
import {resultEvidence} from '../code-activity-evidence.ts';
import {canonicalInput} from '../../../shared/permissions.ts';
import {normalizePermission} from './permission-request.ts';
import {claudeToolPermission} from './permission-tool.ts';
import {profileEnvironment} from './account-profiles.ts';
import {profileMcpServers} from './profile-mcp.ts';
import {ClaudeStartup} from './claude-startup.ts';
import {catalogProblem,catalogEffort} from '../../../shared/model-catalog.ts';
import {runnerModelCatalogs} from './model-catalog.ts';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { query, type PermissionResult, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { modelReference, type ModelName, type Effort } from '../../../shared/compose.ts';
import { clipResult, type StartEngine } from './engine.ts';
import { fileTail, OutputWatch, outputTail } from './command-output.ts';
import { ReplyStream } from './reply-stream.ts';
import { deskInstructions } from './instructions.ts';
import { steeringSkillText } from './skill-input.ts';
import type { BackgroundTask, SubagentEvent, SubagentInfo, SubagentStatus } from '../../../shared/protocol.ts';
import { claudeMcpOptions } from './managed-mcp.ts';
import { claudeQuotaReset } from './claude-quota.ts';

/** #ultra is Codex's; the hub refuses it for Claude, and anything that slips through runs as max. */
const claudeEffort = (e: Effort | undefined) => (e === 'ultra' ? 'max' : e);

/** Push-based prompt stream so one long-lived query can take follow-up messages. */
class PromptQueue implements AsyncIterable<SDKUserMessage> {
  private items: {msg:SDKUserMessage; onRead?:()=>void}[] = [];
  private waiter: ((r: IteratorResult<SDKUserMessage>) => void) | null = null;
  private done = false;

  /**
   * Mid-turn, the CLI folds a 'next' message into the running turn and runs a 'later' one as its
   * own turn afterwards ('now' would abort the turn); when idle, either starts a turn right away.
   */
  push(text: string, priority: 'next' | 'later',uuid?:string,onRead?:()=>void) {
    const msg: SDKUserMessage = {
      type: 'user', ...(uuid && {uuid}), message: { role: 'user', content: text }, parent_tool_use_id: null, priority,
    } as SDKUserMessage;
    if (this.waiter) { onRead?.(); this.waiter({ value: msg, done: false }); this.waiter = null; }
    else {
      const item={msg,onRead};
      this.items.push(item);
      if (onRead) return ()=>{
        const index=this.items.indexOf(item);
        if (index>=0) this.items.splice(index,1);
      };
    }
  }
  end() {
    this.done = true;
    this.waiter?.({ value: undefined, done: true });
    this.waiter = null;
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) { item.onRead?.(); return Promise.resolve({ value: item.msg, done: false }); }
        if (this.done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => { this.waiter = resolve; });
      },
    };
  }
}

/** Desk skills load as plugin skills (`desk:<name>`); #tags ask for them on that message only. */
export function withSkills(text: string, skills?: string[]): string {
  if (!skills?.length) return text;
  const names = skills.map((s) => `desk:${s}`).join(', ');
  return `[데스크 스킬] 이 메시지에는 Skill 도구로 ${names} 스킬을 먼저 불러와 그 지침을 따르세요.\n\n${text || '(추가 지시 없음)'}`;
}

function resultText(content: unknown, clipped=true): string {
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((c) => (c?.type === 'text' ? c.text : `[${c?.type}]`)).join('\n')
    : '';
  return clipped?clipResult(text):text;
}

const COMMAND_MAX = 2000;
/**
 * The CLI's whole sentence on a background command and its output file, after what the command had printed.
 * A subagent's messages, and those of earlier CLIs, say it only so. A command can print the same words, so
 * what it names is read only if it is that command's own file in the session's output folder.
 */
const OUTPUT_NOTICE = /^Command (?:running in background with ID: ([\w-]+)|(?:did not complete within its [\w. ]{1,30} timeout and )?was moved to the background \(ID: ([\w-]+)\)[^\n]{0,200}?)\. Output is being written to: (\/[^\n]+?\.output)\.(?:\s|$)/gm;
/** Whether `folder` is where the CLI keeps the outputs of this session's commands. */
function outputFolder(folder: string, session: string) {
  const parts = folder.split('/'), root = process.env.CLAUDE_CODE_TMPDIR || '/tmp';
  if (!session || parts.includes('..') || parts.at(-1) !== 'tasks' || parts.at(-2) !== session) return false;
  const base = parts.slice(0, -3).join('/'), own = `claude-${process.getuid?.()}`;
  try { return base === join(root, own) || base === join(realpathSync(root), own); } catch { return false; }
}

/** How often a running subagent's progress is reported, at most. */
const PROGRESS_MS = 2000;
/** Subagent messages kept until the subagent they belong to is known, per call and calls; past this they are dropped. */
const EARLY_LIMIT = 50;
const EARLY_CALLS = 20;
/**
 * A subagent step's largest text or tool input kept: one message must stay well under what a remote
 * runner's journal sends at once (remote-journal.ts), and a subagent writes whole files at a time.
 */
const STEP_MAX = 64 * 1024;
const fit = (event: SubagentEvent): SubagentEvent => {
  if (event.kind === 'tool' && JSON.stringify(event.input ?? null).length > STEP_MAX)
    return { ...event, input: { truncated: JSON.stringify(event.input).slice(0, STEP_MAX) + '…' } };
  if ((event.kind === 'assistant' || event.kind === 'user') && event.text.length > STEP_MAX)
    return { ...event, text: event.text.slice(0, STEP_MAX) + '\n…(truncated)' };
  return event;
};

/**
 * Follows the subagents (and background commands) a session starts and reports what they are told,
 * say and do. A subagent's messages carry the id of the Agent tool call that started it, even when a
 * follow-up (SendMessage) resumes it; `task_started` ties that call to the task.
 * `live`: whether this process still speaks for the session; a running command's output is reported only then.
 */
export function subagentTracker(sessionId: string, emit: Parameters<StartEngine>[0]['emit'], links: {id:string;toolUseId:string;info?:SubagentInfo}[] = [], answers = new Map<string,{call:string;text:string}>(),
  live: () => boolean = () => true, watchMs?: number) {
  const known = new Map<string, SubagentInfo>(links.map(link => [link.id, link.info
    ? { ...link.info, id:link.id, toolUseId:link.toolUseId }
    : { id:link.id, toolUseId:link.toolUseId, type:'unknown', description:'재개된 작업 '+link.id, status:'unknown',
      detailNote:'이전 러너 연결에는 작업 유형과 설명이 없어 종료 알림만 반영합니다.' }]));
  const byToolUse = new Map(links.map(link => [link.toolUseId, link.id]));
  const early = new Map<string, SubagentEvent[]>();
  const reported = new Map<string, number>();
  // A command the turn waits for is an ordinary tool call, shown in the thread; it is recorded only
  // if it moves to the background.
  const foreground = new Map<string, SubagentInfo>();
  // Bash calls' commands, by call: a background command's task names only its call.
  const commands = new Map<string, string>();
  const remember = (m: SDKMessage) => {
    if (m.type !== 'assistant') return;
    for (const block of m.message.content) {
      if (block.type !== 'tool_use' || block.name !== 'Bash') continue;
      const command = (block.input as { command?: unknown })?.command;
      if (typeof command !== 'string') continue;
      commands.set(block.id, command.slice(0, COMMAND_MAX));
      if (commands.size > 200) commands.delete(commands.keys().next().value!);
    }
  };
  // Where each background command writes its output, by task, and the call that said so.
  const files = new Map<string, { path: string; call: string }>();
  // The folder of those files, once the CLI itself named one.
  let folder: string | undefined;
  const trust = (id: unknown, path: unknown) => {
    if (typeof id !== 'string' || typeof path !== 'string' || path !== join(dirname(path), `${id}.output`)) return false;
    folder = dirname(path);
    return true;
  };
  const watch = new OutputWatch((id, output) => {
    if (!live()) watch.stop();
    else if (known.get(id)?.status === 'running') update(id, { output });
  }, watchMs);
  const follow = (info: SubagentInfo) => {
    const file = files.get(info.id);
    if (info.type !== 'local_bash' || info.status !== 'running' || !info.background) { watch.unwatch(info.id); if (info.status !== 'running') files.delete(info.id); }
    else if (file && file.call === info.toolUseId) watch.watch(info.id, fileTail(file.path));
  };
  const locate = (m: SDKMessage) => {
    if (m.type !== 'user' || !Array.isArray(m.message.content)) return;
    const said = m.tool_use_result as { backgroundTaskId?: unknown; backgroundOutputPath?: unknown } | undefined;
    for (const block of m.message.content) {
      if (typeof block !== 'object' || block.type !== 'tool_result') continue;
      let id = said?.backgroundTaskId, path = said?.backgroundOutputPath;
      if (path !== undefined) { if (!trust(id, path)) continue; }
      else {
        const notice = [...resultText(block.content, false).matchAll(OUTPUT_NOTICE)].at(-1), named = notice?.[1] ?? notice?.[2];
        if (!notice || id !== undefined && id !== named) continue;
        id = named; path = notice[3];
        const at = dirname(notice[3]);
        if (notice[3] !== `${at}/${named}.output` || !(folder ? at === folder : outputFolder(at, m.session_id ?? ''))) continue;
      }
      if (typeof id !== 'string' || typeof path !== 'string') continue;
      files.set(id, { path, call: block.tool_use_id });
      if (files.size > 200) files.delete(files.keys().next().value!);
      const info = known.get(id);
      if (info) follow(info);
    }
  };
  // Each run (a follow-up starts another) has its id; frames of an earlier run that come late are dropped.
  const runs = new Map<string, string>();
  const generations = new Map<string, number>();
  const late = (taskId: string, runId?: string) => !!runId && (runs.get(taskId) ?? '') > runId;
  const report = (full: SubagentInfo) => {
    // A command's description can be the whole command; neither it nor a result may grow a message unboundedly.
    const info = { ...full, description: full.description.slice(0, 500), ...(full.summary && { summary: clipResult(full.summary) }) };
    known.set(info.id, info);
    reported.set(info.id, Date.now());
    emit({ type: 'subagent', sessionId, subagent: info });
    follow(info);
  };
  // Apply the same result tracking when replaying events buffered before task_started.
  const send = (subagentId: string, event: SubagentEvent) => {
    if (event.kind==='tool' && event.name==='SubagentHandback') {
      const text=(event.input as {message?:unknown})?.message;
      if (typeof text==='string') answers.set(subagentId,{call:event.toolUseId,text});
    }
    if (event.kind==='tool_result' && event.isError && answers.get(subagentId)?.call===event.toolUseId) answers.delete(subagentId);
    emit({ type: 'subagent_event', sessionId, subagentId, event: fit(event) });
  };
  const update = (id: string, patch: Partial<SubagentInfo>) => {
    const info = known.get(id);
    if (info) report({ ...info, ...patch });
  };
  const eventsOf = (m: SDKMessage): SubagentEvent[] => {
    if (m.type === 'assistant') return m.message.content.flatMap((block): SubagentEvent[] =>
      block.type === 'text' && block.text.trim() ? [{ kind: 'assistant', text: block.text }]
        : block.type === 'tool_use' ? [{ kind: 'tool', toolUseId: block.id, name: block.name, input: block.input }] : []);
    if (m.type === 'user' && Array.isArray(m.message.content)) return m.message.content.flatMap((block): SubagentEvent[] =>
      typeof block === 'object' && block.type === 'tool_result'
        ? [{ kind: 'tool_result', toolUseId: block.tool_use_id, isError: !!block.is_error, codeEvidence:resultEvidence(resultText(block.content,false)), text: resultText(block.content) }] : []);
    return [];
  };
  /** Whether `m` was a subagent's (handled here) rather than the main conversation's. */
  const track = (m: SDKMessage): boolean => {
    remember(m);
    locate(m);
    if ((m.type === 'assistant' || m.type === 'user') && m.parent_tool_use_id) {
      const id = byToolUse.get(m.parent_tool_use_id);
      const events = eventsOf(m);
      if (id) for (const event of events) send(id, event);
      else {
        const waiting = early.get(m.parent_tool_use_id) ?? [];
        waiting.push(...events);
        early.set(m.parent_tool_use_id, waiting.slice(0, EARLY_LIMIT));
        if (early.size > EARLY_CALLS) early.delete(early.keys().next().value!);
      }
      return true;
    }
    if (m.type !== 'system') return false;
    if (m.subtype === 'task_started') {
      if (m.ambient || m.skip_transcript || late(m.task_id, m.run_id)) return true;
      if (m.run_id) runs.set(m.task_id, m.run_id);
      generations.set(m.task_id, (generations.get(m.task_id) ?? 0) + 1);
      answers.delete(m.task_id); // A resumed run must not inherit the previous handback.
      const previous = known.get(m.task_id);
      const info: SubagentInfo = {
        ...previous, id: m.task_id, type: m.task_type ?? previous?.type ?? 'local_agent', description: m.description,
        ...(m.subagent_type && { agent: m.subagent_type }), status: 'running',
        ...(m.is_backgrounded !== undefined && { background: m.is_backgrounded }),
        ...(m.parent_task_id && { parentId: m.parent_task_id }), ...(!previous && m.tool_use_id && { toolUseId: m.tool_use_id }),
        ...(!previous && m.tool_use_id && commands.has(m.tool_use_id) && { command: commands.get(m.tool_use_id) }),
        summary: undefined, usage: undefined, lastTool: undefined, output: undefined, detailNote: undefined,
      };
      if (!previous && info.type === 'local_bash' && !info.background) { foreground.set(m.task_id, info); return true; }
      report(info);
      // A follow-up (SendMessage) starts the task again with its message as the prompt.
      if (m.prompt) send(m.task_id, { kind: 'user', text: m.prompt });
      if (m.tool_use_id && !previous) {
        byToolUse.set(m.tool_use_id, m.task_id);
        for (const event of early.get(m.tool_use_id) ?? []) send(m.task_id, event);
        early.delete(m.tool_use_id);
      }
    } else if (m.subtype === 'task_progress') {
      const info = known.get(m.task_id);
      if (!info || late(m.task_id, m.run_id)) return true;
      known.set(m.task_id, { ...info, usage: { tokens: m.usage.total_tokens, toolUses: m.usage.tool_uses, durationMs: m.usage.duration_ms },
        ...(m.last_tool_name && { lastTool: m.last_tool_name }), ...(m.summary && { summary: m.summary }) });
      if (Date.now() - (reported.get(m.task_id) ?? 0) >= PROGRESS_MS) report(known.get(m.task_id)!);
    } else if (m.subtype === 'task_updated') {
      if (late(m.task_id, m.run_id)) return true;
      const waiting = foreground.get(m.task_id);
      if (waiting && m.patch.is_backgrounded) { foreground.delete(m.task_id); report({ ...waiting, background: true }); return true; }
      if (waiting) { if (m.patch.status && m.patch.status !== 'running' && m.patch.status !== 'pending') foreground.delete(m.task_id); return true; }
      const status: SubagentStatus | undefined = m.patch.status === 'completed' || m.patch.status === 'failed' ? m.patch.status
        : m.patch.status === 'killed' ? 'stopped' : undefined;
      if (status || m.patch.is_backgrounded !== undefined)
        update(m.task_id, { ...(status && { status }), ...(m.patch.is_backgrounded !== undefined && { background: m.patch.is_backgrounded }) });
    } else if (m.subtype === 'task_notification') {
      if (late(m.task_id, m.run_id) || foreground.delete(m.task_id)) return true;
      update(m.task_id, { status: m.status, summary: clipResult((m.status==='completed' ? answers.get(m.task_id)?.text : undefined) ?? m.summary ?? ''),
        ...(m.reason==='worker_restart' && {detailNote:'Claude 실행 프로세스가 재시작되어 기존 작업이 중단됐습니다. (worker_restart)'}),
        ...(m.usage && { usage: { tokens: m.usage.total_tokens, toolUses: m.usage.tool_uses, durationMs: m.usage.duration_ms } }) });
      // A command's output stays in its file on this machine; its end goes with the record.
      if (known.get(m.task_id)?.type === 'local_bash' && m.output_file) {
        trust(m.task_id, m.output_file);
        const generation = generations.get(m.task_id);
        void outputTail(m.output_file).then(output => { if (output && generations.get(m.task_id) === generation) update(m.task_id, { output }); }, () => {});
      }
    } else return false;
    return true;
  };
  return Object.assign(track, { stop: () => watch.stop() });
}

export const startClaude: StartEngine = (opts) => {
  const { sessionId, emit } = opts;
  const prompts = new PromptQueue();
  const commands = new ClaudeHandoff();
  opts.registerCommands?.(commands);
  const inherited = opts.inheritedCommands;
  const restriction = '계정 전환 후 이전 프로세스는 새 도구를 실행할 수 없습니다.';
  const pending = new Map<string, { resolve: (r: PermissionResult) => void; mcp?:import('../../../shared/mcp-consent.ts').McpRegistration; resolving?:boolean; recheck?:()=>Promise<import('../../../shared/permissions.ts').PermissionRequest>; input: Record<string, unknown> }>();
  // The SDK ends an interrupted turn with an error result; report it as an interruption instead.
  let interrupting = false;
  // init repeats on every turn; only the first one starts the session.
  let started = false;
  let model: string | undefined;
  // Set by close(): the stream ending (or throwing) afterwards is a requested shutdown, not a failure.
  let closing = false;
  // A turn is in progress: one we sent, or one the agent started itself (a background subagent finished).
  let busy = false;
  let hadBackground = false;
  let awaitingBackgroundTurn = false;
  let backgroundTurn = false;
  let warnedUnclassifiedQuota = false;
  // Only a single, attributable user turn can be retried. Never infer rejection from assistant text.
  let lateRetry: import('./engine.ts').QuotaRetry|undefined;
  let retryInput=opts.quotaRetry;
  let turn: {prompt:string;progress:boolean;quota:boolean;rejected:boolean;ambiguous:boolean}|undefined;

  const setBusy = (b: boolean, awaitingContinuation?: boolean) => {
    if (busy === b) return;
    busy = b;
    emit({ type: 'busy', sessionId, busy: b, ...(awaitingContinuation && { awaitingContinuation }) });
  };
  const startBackgroundTurn = () => {
    if (busy || (!awaitingBackgroundTurn && !hadBackground)) return;
    awaitingBackgroundTurn = false;
    lateRetry=undefined;
    backgroundTurn = true;
    setBusy(true);
  };

  // Tool-specific hook context, never the parent session's guessed working directory.
  const permissionContexts=new Map<string,{name:string;input:string;cwd:string;agent?:string}>();
  const managedMcp=claudeMcpOptions(opts.mcp,opts.connectorMcp);
  const mcpEnvironment=opts.claudeConfigDir?profileEnvironment(opts.claudeConfigDir,managedMcp.env):managedMcp.env;
  let inheritedMcp:ReturnType<typeof profileMcpServers>={};
  if(opts.claudeConfigDir){
    try{inheritedMcp=profileMcpServers(opts.claudeConfigDir,opts.cwd);}
    catch{emit({type:'event',sessionId,event:{kind:'status',state:'warning',detail:{
      message:'기본 Claude MCP 설정을 읽지 못해 공유 도구 연결을 생략했습니다. 설정을 확인한 뒤 세션을 다시 시작해 주세요.',
      reason:'profile_mcp_unavailable',
    }}});}
  }
  const startup = new ClaudeStartup(sessionId);
  const q = query({
    prompt: prompts,
    options: {
      cwd: opts.cwd,
      resume: opts.resume,
      forkSession: opts.resume && opts.fork ? true : undefined,
      permissionMode: opts.permissionMode,
      model: modelReference(opts.model)?.id ?? opts.model,
      effort: claudeEffort(opts.effort),
      // Subagents' own words, not just their tool calls (subagentTracker).
      ...(opts.subagents && { forwardSubagentText: true }),
      ...(opts.assistantStreaming && { includePartialMessages: true }),
      plugins: opts.skillsHome ? [{ type: 'local', path: opts.skillsHome }] : undefined,
      ...managedMcp,
      mcpServers:{...inheritedMcp,...managedMcp.mcpServers},
      env:mcpEnvironment,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: deskInstructions(opts.skillsHome, opts.instructions) },
      hooks:{PreToolUse:[{hooks:[async input=>{
        if(input.hook_event_name==='PreToolUse'){
          if (commands.draining) return {hookSpecificOutput:{hookEventName:'PreToolUse' as const,permissionDecision:'deny' as const,permissionDecisionReason:restriction}};
          if(turn)turn.progress=true;
          try{permissionContexts.set(input.tool_use_id,{name:input.tool_name,input:canonicalInput(input.tool_input),cwd:input.cwd,agent:input.agent_id});
            while(permissionContexts.size>256)permissionContexts.delete(permissionContexts.keys().next().value!);
          }catch{/* Unverifiable input remains manual. */}
        }
        return {};
      }]}]},
      canUseTool: (toolName, input, { signal, toolUseID, blockedPath, suppressAlwaysAllowRule, matchedAskRule, defaultToNo, agentID, mcpServer }) => new Promise<PermissionResult>((resolve) => {
        if (commands.draining) {resolve({behavior:'deny',message:restriction});return;}
        if(signal.aborted){resolve({behavior:'deny',message:'Request aborted'});return;}
        const approvalId = randomUUID();
        pending.set(approvalId, { resolve, input });
        signal.addEventListener('abort', () => {
          if (pending.delete(approvalId)) {
            emit({ type: 'approval_cancelled', sessionId, approvalId });
            resolve({ behavior: 'deny', message: 'Request aborted' });
          }
        });
        const context=permissionContexts.get(toolUseID);permissionContexts.delete(toolUseID);
        let cwd: string|undefined;
        try{if(context?.name===toolName&&context.agent===agentID&&context.input===canonicalInput(input))cwd=context.cwd;}catch{/* Keep manual. */}
        const publish=(permission:import('../../../shared/permissions.ts').PermissionRequest)=>{
          // Inventory lookup may finish after cancellation or engine shutdown.
          const held=pending.get(approvalId);if(held)held.mcp=permission.mcp;
          if(pending.has(approvalId)&&!signal.aborted)emit({type:'approval_request',sessionId,approvalId,toolName,input,permission});
        };
        if(toolName.startsWith('mcp__')||mcpServer){
          const recheck=()=>claudeToolPermission({toolName,input,toolUseId:toolUseID,mcpServer,agentID,contextVerified:cwd!==undefined,signal,
            blockedPath,suppressAlwaysAllowRule,matchedAskRule,defaultToNo},()=>q.mcpServerStatus(),
            {observer:opts.mcpObserver,cwd:opts.cwd,sdkNames:Object.keys(inheritedMcp),excludedUrls:[opts.mcp?.url,opts.connectorMcp?.url].filter((u):u is string=>!!u)});
          const held=pending.get(approvalId);if(held)held.recheck=recheck;
          void recheck().then(publish).catch(()=>publish({version:1,engine:'claude',method:'claude.'+toolName,kind:'tool',lifetime:'once',toolUseId:toolUseID,supported:false,reasonCode:'tool_inventory_unavailable',reason:'MCP 승인 정보를 확인하지 못했습니다'}));
        }else publish(normalizePermission('claude','claude.'+toolName,{...input,cwd,blockedPath,suppressAlwaysAllowRule,matchedAskRule,defaultToNo},toolUseID));
      }),
    },
  });

  for (const link of opts.subagentLinks??[]) if (link.info) commands.remember(link.info);
  const subagents = opts.subagents ? subagentTracker(sessionId, message=>{
    if (message.type==='subagent') {
      commands.remember(message.subagent);
      if (commands.draining && message.subagent.status==='running' && message.subagent.output) return commands.printed(message.subagent);
    }
    if (message.type==='subagent_event' && message.event.kind==='user') commands.instruction(message.subagentId,message.event.text);
    emit(message);
  }, opts.subagentLinks,commands.answers,()=>!closing) : undefined;
  const forkParents=new Map<string,string>();
  // The main conversation's text block being written. Its whole message follows and replaces it.
  const reply = new ReplyStream(event => emit({ type: 'event', sessionId, event }), opts.assistantStreaming);
  const handle = (m: SDKMessage) => {
    if (inherited && m.type==='system') {
      if (m.subtype==='background_tasks_changed') {
        m={...m,tasks:m.tasks.flatMap(task=>{
          const task_id=inherited.forkId(task.task_id,task.run_id);
          return task_id ? [{...task,task_id}] : [];
        })};
      } else if ('task_id' in m && typeof m.task_id==='string' && inherited.owns(m.task_id)) {
        const task_id=inherited.forkId(m.task_id,'run_id' in m ? m.run_id : undefined);
        if (!task_id) return;
        if (m.subtype==='task_started') forkParents.set(m.task_id,task_id);
        m={...m,task_id};
      }
      if (m.subtype==='task_started' && m.parent_task_id) {
        const parent=forkParents.get(m.parent_task_id);
        if (parent) m={...m,parent_task_id:parent};
      }
    }
    if (m.type==='system' && (m.subtype==='task_started' || m.subtype==='task_updated')) commands.trackStart(m);
    if (m.type==='system' && m.subtype==='task_notification') commands.finish(m,outputTail);
    if (commands.draining) {
      reply.finish();
      if ((m.type==='system' && m.subtype==='task_started') ||
          ((m.type==='assistant' || m.type==='user') && m.parent_tool_use_id)) subagents?.(m);
      if (m.type==='system' && m.subtype==='background_tasks_changed') commands.observe(m,[]);
      return;
    }
    if (m.type === 'stream_event') {
      const { event } = m;
      if (m.parent_tool_use_id !== null) return;
      // A request made again writes its answer from the start.
      if (event.type === 'message_start') reply.restart();
      else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') reply.append(event.delta.text);
      return;
    }
    if (m.type==='rate_limit_event') {
      const limit=m.rate_limit_info;
      const until=claudeQuotaReset(limit);
      if(until!==undefined){
        if(turn)turn.quota=true;
        if(lateRetry)opts.onUsageLimit?.(until,limit.resetsAt===undefined,lateRetry);
        else opts.onUsageLimit?.(until,limit.resetsAt===undefined);
        lateRetry=undefined;
      }
      if(!warnedUnclassifiedQuota && limit.status==='rejected' && limit.rateLimitType===undefined &&
         limit.limitScope===undefined && limit.errorCode===undefined && limit.overageStatus===undefined &&
         limit.overageResetsAt===undefined && limit.overageDisabledReason===undefined &&
         !limit.isUsingOverage && !limit.overageInUse){
        warnedUnclassifiedQuota=true;
        emit({type:'event',sessionId,event:{kind:'status',state:'warning',detail:{
          message:'Claude 요청이 제한되었지만 개인 사용 한도인지 확인할 수 없습니다. 계정은 자동 변경하지 않았습니다.',
          reason:'claude_quota_unclassified',status:limit.status,
          ...(Number.isFinite(limit.resetsAt) && {resetsAt:limit.resetsAt}),
          ...(Number.isFinite(limit.utilization) && {utilization:limit.utilization}),
        }}});
      }
      return;
    }
    if (subagents?.(m)) return;
    if (m.type === 'system' && m.subtype === 'init') {
      if (started) {
        startBackgroundTurn();
        if (m.model !== model) {
          model = m.model;
          emit({ type: 'event', sessionId, event: { kind: 'status', state: 'model_changed', detail: { model: m.model, ...(appliedEffort && { reasoning_effort: appliedEffort }) } } });
        }
        return;
      }
      started = true;
      model = m.model;
      emit({ type: 'engine_session', sessionId, engineSessionId: m.session_id });
      emit({ type: 'event', sessionId, event: { kind: 'status', state: 'started', detail: { model: m.model, cwd: m.cwd, ...(appliedEffort && { reasoning_effort: appliedEffort }), startup: startup.finish(m.mcp_servers) } } });
    } else if (m.type === 'system' && m.subtype === 'background_tasks_changed') {
      // The whole list each time; ambient tasks (watchers) are not work the agent is doing.
      const tasks: BackgroundTask[] = m.tasks.filter((t) => !t.ambient)
        .map((t) => ({ id: t.task_id, type: t.task_type, description: t.description, ...(t.subagent_type && { agent: t.subagent_type }) }));
      commands.observe(m,tasks);
      awaitingBackgroundTurn = !tasks.length && (awaitingBackgroundTurn || hadBackground && !busy);
      hadBackground = tasks.length > 0;
      emit({ type: 'background', sessionId, tasks });
    } else if (m.type === 'system' && m.subtype === 'session_state_changed' && m.state === 'running') {
      startBackgroundTurn();
    } else if (m.type === 'assistant' && m.parent_tool_use_id === null) {
      if(turn){
        if(m.error==='rate_limit')turn.rejected=true;
        else if(m.error)turn.ambiguous=true;
        else if(m.message.content.some(block=>block.type==='tool_use'||(block.type==='text'&&block.text.trim())))turn.progress=true;
      }
      for (const id of m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : []))
        opts.onRequestStarted?.(id);
      setBusy(true);
      for (const block of m.message.content) {
        if (block.type === 'text' && block.text.trim()) {
          reply.finish(block.text);
        } else if (block.type === 'tool_use') {
          if(turn)turn.progress=true;
          // A request made again can go straight to a tool: what the first one wrote ends before it.
          reply.finish();
          emit({ type: 'event', sessionId, event: { kind: 'tool', toolUseId: block.id, name: block.name, input: block.input } });
        }
      }
    } else if (m.type === 'user' && m.parent_tool_use_id === null && Array.isArray(m.message.content)) {
      for (const block of m.message.content) {
        if (typeof block === 'object' && block.type === 'tool_result') {
          if(turn)turn.progress=true;
          emit({ type: 'event', sessionId, event: {
            kind: 'tool_result', toolUseId: block.tool_use_id, isError: !!block.is_error, codeEvidence:resultEvidence(resultText(block.content,false)), text: resultText(block.content),
          } });
        }
      }
    } else if (m.type === 'result') {
      // A background task's completion notice yields an empty turn with no model call; it neither
      // says anything nor ends the user's turn.
      if (m.subtype === 'success' && !m.is_error && m.num_turns === 0) {
        if (backgroundTurn) {
          backgroundTurn = false;
          awaitingBackgroundTurn = true;
          setBusy(false, true);
        }
        return;
      }
      warnedUnclassifiedQuota = false;
      backgroundTurn = awaitingBackgroundTurn = false;
      const state = m.subtype === 'success' && !m.is_error ? 'turn_done' : interrupting ? 'interrupted' : 'error';
      // A classified limit can follow the terminal result. Keep the candidate only until the next input.
      lateRetry=undefined;
      if(state==='error' && started && turn?.rejected && !turn.ambiguous && !closing){
        const action:import('./engine.ts').QuotaRetry|undefined=turn.progress?{kind:'continue'}:
          m.num_turns===1?{kind:'retry',prompt:turn.prompt}:undefined;
        if(action && turn.quota)opts.onQuotaRetry?.(action);
        else lateRetry=action;
      }
      turn=undefined;
      interrupting = false;
      reply.finish();
      emit({ type: 'event', sessionId, event: {
        kind: 'status', state,
        detail: { subtype: m.subtype, cost_usd: m.total_cost_usd, duration_ms: m.duration_ms, num_turns: m.num_turns },
      } });
      setBusy(false);
    }
  };

  (async () => {
    try {
      for await (const m of q) handle(m);
      reply.finish();
      if (commands.draining) { commands.lost(); return; }
      emit({ type: 'closed', sessionId });
    } catch (err) {
      reply.finish();
      if (commands.draining) { commands.lost(); return; }
      if (closing) emit({ type: 'closed', sessionId });
      else emit({ type: 'closed', sessionId, error: err instanceof Error ? err.message : String(err) });
    } finally { subagents?.stop(); }
  })();

  let firstPrompt=true;
  const deliver = (text: string, skills?: string[], steer?: boolean, skillSnapshotHome?: string,requestInputId?:string) => {
    lateRetry=undefined;
    const fromBackground=backgroundTurn;
    backgroundTurn = awaitingBackgroundTurn = false;
    busy = true;
    emit({ type: 'busy', sessionId, busy: true });
    const handoffNote=inherited && firstPrompt ? inherited.handoffNote() : '';
    const prompt=skillSnapshotHome ? steeringSkillText(text, skills, skillSnapshotHome) : withSkills(text, skills);
    if(turn)turn.ambiguous=true;
    else turn={prompt,progress:false,quota:false,rejected:false,ambiguous:!!retryInput || fromBackground};
    retryInput=false;
    firstPrompt=false;
    startup.prompted();
    prompts.push(handoffNote+prompt, steer ? 'next' : 'later',requestInputId);
  };
  commands.retryRecovered=text=>{
    if (closing || busy || !initialized) throw new Error('Claude 연결이 준비되지 않았습니다.');
    retryInput=true;
    deliver(text);
  };
  if (inherited) inherited.deliver=text=>{
    if (closing || busy || !initialized) throw new Error('Claude 연결이 준비되지 않았습니다.');
    // An internal notification is not a user input to replay on another quota error.
    lateRetry=undefined;
    turn=undefined;
    const remove=prompts.push(text,'later',undefined,()=>{
      commands.cancelUnread=undefined;
    });
    if (remove) commands.cancelUnread=()=>{
      commands.cancelUnread=undefined;
      remove();
      if (!turn) setBusy(false);
    };
    setBusy(true);
  };
  let selectedChoice = opts.model, selectedEffort = opts.effort;
  const validateModel = async (choice?: ModelName, effort?: Effort) => {
    // Nothing to check: the list is only kept up to date.
    if (!choice && !effort) { void runnerModelCatalogs.read('claude'); return undefined; }
    let catalog = await runnerModelCatalogs.current('claude');
    let problem = catalogProblem('claude',choice,effort,catalog);
    // A model released since the list was read is only in the new one.
    if (problem) { catalog = await runnerModelCatalogs.read('claude'); problem = catalogProblem('claude',choice,effort,catalog); }
    if (problem) throw new Error(problem);
    return catalogEffort(catalog,choice,effort);
  };
  // What Claude Code will send after defaults, org caps and model downgrades; shown when no effort was chosen.
  let appliedEffort: string | undefined;
  const readAppliedEffort = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Display only: never hold the first prompt on a slow settings answer. Untyped in the SDK's declarations.
      const late = new Promise<undefined>(resolve => { timer = setTimeout(resolve, 3000, undefined); });
      const settings = await Promise.race([(q as unknown as { getSettings(): Promise<{ applied?: { effort?: unknown } } | undefined> }).getSettings(), late]);
      const value = settings?.applied?.effort;
      appliedEffort = typeof value === 'string' ? value : undefined;
    } catch { appliedEffort = undefined; }
    finally { clearTimeout(timer); }
  };
  startup.watch(q);
  let initialized = false;
  let deliveryVersion = 0;
  setBusy(true);
  const ready = validateModel(selectedChoice,selectedEffort).then(async effective => {
    if (closing) return;
    if (effective && effective !== selectedEffort) await q.applyFlagSettings({effortLevel:claudeEffort(effective)});
    await readAppliedEffort();
    initialized = true;
    if (!closing && deliveryVersion === 0) deliver(opts.prompt, opts.skills, false, opts.skillSnapshotHome,opts.requestInputId);
  }).catch(error => {
    if (closing) return;
    closing = true; prompts.end(); q.close();
    emit({type:'closed',sessionId,error:error instanceof Error ? error.message : String(error)});
  });
  const send = (text: string,skills?:string[],steer?:boolean,skillSnapshotHome?:string,requestInputId?:string) => {
    const version = deliveryVersion;
    void ready.then(() => { if (!closing && version === deliveryVersion) deliver(text,skills,steer,skillSnapshotHome,requestInputId); });
  };

  return {
    send,
    interrupt: async () => {
      lateRetry=undefined;
      // With no turn running the flag would stick and mislabel the next turn's failure as an interrupt.
      if (!busy) return;
      deliveryVersion++;
      if (!initialized) { setBusy(false); return; }
      interrupting = !commands.cancelUnread;
      const interrupted=q.interrupt();
      commands.cancelUnread?.();
      await interrupted;
    },
    setMode: async (mode) => {
      const applied = await q.setPermissionMode(mode);
      if (applied?.mode && applied.mode !== mode) {
        throw new Error(`Claude가 요청한 권한 모드 ${mode} 대신 ${applied.mode}을 적용했습니다.`);
      }
    },
    setModel: async (model, effort) => {
      await ready;
      if (closing) throw new Error('Claude 세션이 종료되었습니다');
      const choice = model ?? selectedChoice, wantedEffort = effort ?? selectedEffort;
      const effective = await validateModel(choice,wantedEffort);
      if (model) await q.setModel(modelReference(model)?.id ?? model);
      if (effective) await q.applyFlagSettings({ effortLevel: claudeEffort(effective) });
      selectedChoice = choice; selectedEffort = wantedEffort;
      await readAppliedEffort();
    },
    resolveApproval: (approvalId, allow, message, answers) => {
      const p = pending.get(approvalId);
      if (!p||p.resolving) return;
      p.resolving=true;
      const deliver=(valid:boolean)=>{
        if(pending.get(approvalId)!==p)return;
        pending.delete(approvalId);
        p.resolve(!allow||!valid?{behavior:'deny',message:valid?message||'Denied by user':'MCP 연결이 변경되어 허가를 전달하지 않았습니다'}:
          answers?{behavior:'allow',updatedInput:{...p.input,answers}}:{behavior:'allow'});
        if(allow&&!valid)emit({type:'approval_cancelled',sessionId,approvalId});
      };
      if(allow&&p.mcp&&p.recheck)return p.recheck().then(q=>deliver(!!q.mcp&&q.mcp.key===p.mcp!.key&&q.mcp.generation===p.mcp!.generation&&q.mcp.fingerprint===p.mcp!.fingerprint&&!!opts.mcpObserver?.current(p.mcp!))).catch(()=>deliver(false));
      else deliver(!p.mcp||!!opts.mcpObserver?.current(p.mcp));
    },
    close: () => {
      if (closing) return;
      closing = true;
      for (const p of pending.values()) p.resolve({ behavior: 'deny', message: 'Session closed' });
      pending.clear();
      prompts.end();
      q.close();
    },
  };
};
