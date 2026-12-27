import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { closeSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.ts';
import { openRuntimeLog } from '../runtime-log.ts';

const POLL_MS = 200;
/** A server still not settled by then is left without a time. */
const WATCH_MS = 60_000;
/** Servers named in one log line. */
const LOGGED = 100;
/** Which MCP server was slow, one JSON line per start. Opened per line, so it rotates like the other logs. */
export const MCP_STARTUP_LOG = join(dirname(config.runner.log), 'mcp-startup.log');

/** Milliseconds since the Claude process was started; what never happened before the first request is absent. */
export interface StartupTimes {
  /** Claude Code answered its first control request. */
  initMs?: number;
  /** The first input was handed over: after the model check and the settings read. */
  promptMs?: number;
  /** Claude Code began the first turn; the model request follows at once. */
  requestMs: number;
  /** MCP servers in use, ready or not. */
  mcpCount?: number;
  /** When the slowest of those that connected or gave up did so. */
  mcpMaxMs?: number;
}

/**
 * Where the start of a Claude session spends its time, for the `started` status that is recorded
 * anyway. Other desks and phones read that event, so it holds numbers only. The names of the MCP
 * servers go no further than this machine's log, and nothing else about them is kept at all.
 */
export class ClaudeStartup {
  private from = performance.now();
  private init?: number;
  private prompt?: number;
  private servers = new Map<string, number | null>();
  private done = false;
  private sessionId: string;
  private log: string;
  constructor(sessionId: string, log = MCP_STARTUP_LOG) { this.sessionId = sessionId; this.log = log; }
  private elapsed() { return Math.round(performance.now() - this.from); }

  prompted() { this.prompt ??= this.elapsed(); }

  /** Observes only: whatever fails here must not touch the session. */
  watch(q: Query) {
    void (async () => {
      await q.initializationResult();
      this.init = this.elapsed();
      while (!this.done && this.elapsed() < WATCH_MS) {
        const status = await q.mcpServerStatus();
        if (this.done) return;
        this.settle(status);
        if (status.every(s => s.status !== 'pending')) return;
        await new Promise(resolve => setTimeout(resolve, POLL_MS).unref());
      }
    })().catch(() => {});
  }
  private settle(servers: { name: string; status: string }[]) {
    for (const { name, status } of servers) {
      if (status === 'disabled' || this.servers.get(name) != null) continue;
      this.servers.set(name, status === 'pending' ? null : this.elapsed());
    }
  }

  /** The first turn began; `servers` is Claude Code's own list at that moment. */
  finish(servers: { name: string; status: string }[] = []): StartupTimes {
    this.done = true;
    this.settle(servers);
    this.record();
    const settled = [...this.servers.values()].filter(ms => ms !== null);
    return {
      ...(this.init !== undefined && { initMs: this.init }), ...(this.prompt !== undefined && { promptMs: this.prompt }),
      requestMs: this.elapsed(),
      ...(this.servers.size && { mcpCount: this.servers.size }), ...(settled.length && { mcpMaxMs: Math.max(...settled) }),
    };
  }
  /** By configured name; null for a server that was not ready when the first turn began. */
  private record() {
    if (!this.servers.size) return;
    try {
      const mcpMs = Object.fromEntries([...this.servers].slice(0, LOGGED).map(([name, ms]) => [name.slice(0, 80), ms]));
      const fd = openRuntimeLog(this.log);
      try { writeSync(fd, JSON.stringify({ at: new Date().toISOString(), sessionId: this.sessionId, mcpMs }) + '\n'); } finally { closeSync(fd); }
    } catch { /* A diagnostic only: the session goes on without it. */ }
  }
}
