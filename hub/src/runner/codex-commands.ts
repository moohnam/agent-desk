// Codex's background commands with their output and how they ended. The app server lists a command the
// turn still waits for among the background terminals too, so a command is reported only once there is
// proof that its tool call returned while it kept running.
import type { RunnerToHub, SubagentInfo } from '../../../shared/protocol.ts';
import { script } from '../../../shared/code-evidence.ts';
import { OUTPUT_MAX, OutputWatch, textTail } from './command-output.ts';

type Json = any;
interface Command {
  thread: string; item: string; process: string; text: string; output: string;
  /** Its turn has ended. */
  over: boolean;
  /** Model responses finished in its turn since it started. */
  responses: number;
  /** What was reported, once it is known to run in the background. */
  info?: SubagentInfo;
}

export const commandId = (thread: string, process: string) => `command:${thread}:${process}`;

export class CodexCommands {
  /** Commands that have not finished, by thread and item. */
  private commands = new Map<string, Command>();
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
  stop() { this.watch.stop(); this.commands.clear(); }

  private report(command: Command, patch: Partial<SubagentInfo>) {
    const info = command.info = { ...command.info!, ...patch };
    this.emit({ type: 'subagent', sessionId: this.sessionId, subagent: info });
    if (info.status === 'running') this.watch.watch(info.id, () => command.output && textTail(command.output));
    else this.watch.unwatch(info.id);
  }
  private confirm(command: Command, root: string) {
    if (command.info || !command.process) return;
    command.info = { id: commandId(command.thread, command.process), type: 'shell', description: (command.text || '백그라운드 명령').slice(0, 500),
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
      for (const c of running()) if (c.responses) this.confirm(c, root);
    } else if (method === 'thread/tokenUsage/updated') {
      for (const c of running()) if (++c.responses > 1) this.confirm(c, root);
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
      const c = of(item.id);
      this.commands.delete(`${p.threadId}/${item.id}`);
      if (!c?.info) return;
      const output = typeof item.aggregatedOutput === 'string' && item.aggregatedOutput || c.output;
      this.report(c, { status: item.status === 'completed' && !item.exitCode ? 'completed' : 'failed', ...(output && { output: textTail(output) }),
        ...(item.exitCode != null && { summary: `종료 코드 ${item.exitCode}` }) });
    } else if (method === 'turn/completed') {
      for (const c of running()) c.over = true;
    } else if (method === 'thread/closed') {
      for (const c of running()) this.gone(c);
    }
  }
  private start(p: Json): Command {
    const command: Command = { thread: p.threadId, item: p.item.id, process: String(p.item.processId ?? ''), text: script(String(p.item.command ?? '')), output: '', over: false, responses: 0 };
    this.commands.set(`${command.thread}/${command.item}`, command);
    if (this.commands.size > 500) this.gone(this.commands.values().next().value!);
    return command;
  }
  private gone(command: Command) {
    this.commands.delete(`${command.thread}/${command.item}`);
    if (command.info) this.report(command, { status: 'ended', ...(command.output && { output: textTail(command.output) }) });
  }

  /** The app server's list of running commands, by thread; `waiting` afterwards tells the ones not known to be in the background. */
  snapshot(listed: ReadonlySet<string>, root: string) {
    for (const c of [...this.commands.values()]) {
      if (!c.over && !c.info) continue;
      // A command that outlived its turn is not waited for; one no longer listed ended without a word.
      if (listed.has(commandId(c.thread, c.process))) this.confirm(c, root);
      else this.gone(c);
    }
  }
  /** Whether the turn may still wait for the command; one it did not see start is taken as listed. */
  waiting(id: string) {
    for (const c of this.commands.values()) if (!c.info && commandId(c.thread, c.process) === id) return true;
    return false;
  }
}
