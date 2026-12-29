// Codex's background commands with their output and how they ended. The app server lists a command the
// turn still waits for among the background terminals too, so a command is reported only once there is
// proof that its tool call returned while it kept running.
import type { RunnerToHub, SubagentInfo } from '../../../shared/protocol.ts';
import { script } from '../../../shared/code-evidence.ts';
import { OUTPUT_MAX, OutputWatch, textTail } from './command-output.ts';

type Json = any;
interface Command {
  thread: string; item: string; process: string; text: string; output: string;
  /** Its turn has ended; `finished`: in the ordinary way, which waits for the commands it still needs. */
  over: boolean; finished: boolean;
  /** A model response has finished in its turn since it started. */
  answered: boolean;
  /** What was reported, once it is known to run in the background. */
  info?: SubagentInfo;
}

/** A process number can come back for another command, so a command seen from its start also names its item. */
export const commandId = (thread: string, process: string, item?: string) => `command:${thread}:${process}${item ? `:${item}` : ''}`;
const idOf = (c: Command) => commandId(c.thread, c.process || c.item, c.item);
/** Commands that left the list unannounced, kept in case word of their end comes late. */
const LATE_MAX = 100;

export class CodexCommands {
  /** Commands that have not finished, by thread and item. */
  private commands = new Map<string, Command>();
  private late = new Map<string, Command>();
  private watch: OutputWatch;
  private sessionId: string;
  private emit: (m: RunnerToHub) => void;
  constructor(sessionId: string, emit: (m: RunnerToHub) => void, interval?: number) {
    this.sessionId = sessionId; this.emit = emit;
    this.watch = new OutputWatch((id, output) => {
      const command = [...this.commands.values()].find(c => c.info?.id === id);
      if (command?.info?.status === 'running') this.report(command, { output });
    }, interval);
  }
  stop() { this.watch.stop(); this.commands.clear(); this.late.clear(); }

  private report(command: Command, patch: Partial<SubagentInfo>) {
    const info = command.info = { ...command.info!, ...patch };
    this.emit({ type: 'subagent', sessionId: this.sessionId, subagent: info });
    if (info.status === 'running') this.watch.watch(info.id, () => command.output && textTail(command.output));
    else this.watch.unwatch(info.id);
  }
  private confirm(command: Command, root: string) {
    if (command.info || !command.process) return;
    command.info = { id: idOf(command), type: 'shell', description: (command.text || '백그라운드 명령').slice(0, 500),
      status: 'running', background: true, backgroundEvidence: 'native', ...(command.text && { command: command.text.slice(0, 2000) }),
      // A subagent's steps have ids of their own; the command names the subagent instead.
      ...(command.thread === root ? { toolUseId: command.item } : { parentId: `agent:${command.thread}` }) };
    this.report(command, {});
  }

  /** A notification of a thread of this session. */
  notification(method: string, p: Json, root: string) {
    const item = p.item, of = (id: unknown) => this.commands.get(`${p.threadId}/${id}`);
    const running = () => [...this.commands.values()].filter(c => c.thread === p.threadId);
    if (method === 'item/started' && item?.type === 'commandExecution') this.start(p);
    else if (method === 'item/started' && (item?.type === 'agentMessage' || item?.type === 'reasoning')) {
      // The model writes again after a finished response only when that response's calls have returned.
      for (const c of running()) if (c.answered) this.confirm(c, root);
    } else if (method === 'thread/tokenUsage/updated') {
      // One response can report its usage more than once, so usage alone proves nothing.
      for (const c of running()) c.answered = true;
    } else if (method === 'item/commandExecution/outputDelta') {
      const c = of(p.itemId);
      if (!c || typeof p.delta !== 'string') return;
      c.output += p.delta;
      if (c.output.length > OUTPUT_MAX * 4) c.output = c.output.slice(-OUTPUT_MAX * 2);
    } else if (method === 'item/commandExecution/terminalInteraction') {
      // Input is written to a command only after its own call returned.
      const c = of(p.itemId);
      if (c) this.confirm(c, root);
    } else if (method === 'item/completed' && item?.type === 'commandExecution') {
      // Earlier app servers finish the call, without an exit code, when the command moves to the background.
      if (item.processId && item.status === 'completed' && item.exitCode == null) { this.confirm(of(item.id) ?? this.start(p), root); return; }
      const key = `${p.threadId}/${item.id}`, c = this.commands.get(key) ?? this.late.get(key);
      this.commands.delete(key); this.late.delete(key);
      if (!c) return;
      if (c.finished) this.confirm(c, root);
      if (!c.info) return;
      const output = typeof item.aggregatedOutput === 'string' && item.aggregatedOutput || c.output;
      this.report(c, { status: item.status === 'completed' && !item.exitCode ? 'completed' : 'failed', ...(output && { output: textTail(output) }),
        ...(item.exitCode != null && { summary: `종료 코드 ${item.exitCode}` }) });
    } else if (method === 'turn/completed') {
      // A command from an earlier turn already knows how its own ended.
      for (const c of [...running(), ...this.late.values()]) if (c.thread === p.threadId && !c.over) { c.over = true; c.finished = p.turn?.status === 'completed'; }
    } else if (method === 'thread/closed') {
      for (const c of running()) this.gone(c);
    }
  }
  private start(p: Json): Command {
    const command: Command = { thread: p.threadId, item: p.item.id, process: String(p.item.processId ?? ''), text: script(String(p.item.command ?? '')), output: '', over: false, finished: false, answered: false };
    this.commands.set(`${command.thread}/${command.item}`, command);
    if (this.commands.size > 500) this.gone(this.commands.values().next().value!);
    return command;
  }
  private gone(command: Command) {
    const key = `${command.thread}/${command.item}`;
    this.commands.delete(key);
    command.output = command.output.slice(-OUTPUT_MAX - 1);
    this.late.set(key, command);
    if (this.late.size > LATE_MAX) this.late.delete(this.late.keys().next().value!);
    if (command.info) this.report(command, { status: 'ended', ...(command.output && { output: textTail(command.output) }) });
  }

  /** The id of a command the app server lists: by its item when given, else of the last one seen with that process. */
  listedId(thread: string, process: string, item?: string) {
    if (item) return commandId(thread, process, item);
    const last = (from: Map<string, Command>) => [...from.values()].findLast(c => c.thread === thread && c.process === process);
    const c = last(this.commands) ?? last(this.late);
    return c ? idOf(c) : commandId(thread, process);
  }
  /** The app server's list of running commands, by thread; `waiting` afterwards tells the ones not known to be in the background. */
  snapshot(listed: ReadonlySet<string>, root: string) {
    // One taken for ended that is listed again still runs.
    for (const [key, c] of [...this.late]) if (listed.has(idOf(c))) {
      this.late.delete(key);
      this.commands.set(key, c);
      if (c.info) this.report(c, { status: 'running' });
    }
    for (const c of [...this.commands.values()]) {
      if (!c.over && !c.info) continue;
      // A command that outlived its turn is not waited for; one no longer listed ended without a word.
      if (listed.has(idOf(c))) this.confirm(c, root);
      else this.gone(c);
    }
  }
  /** Whether the turn may still wait for the command; one it did not see start is taken as listed. */
  waiting(id: string) {
    for (const c of this.commands.values()) if (!c.info && idOf(c) === id) return true;
    return false;
  }
}
