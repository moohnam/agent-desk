import type { Query } from '@anthropic-ai/claude-agent-sdk';

const POLL_MS = 200;
/** A server still not settled by then is left without a time. */
const WATCH_MS = 60_000;
const SERVERS = 20;

/** Milliseconds since the Claude process was started; what never happened before the first request is absent. */
export interface StartupTimes {
  /** Claude Code answered its first control request. */
  initMs?: number;
  /** The first input was handed over: after the model check and the settings read. */
  promptMs?: number;
  /** Claude Code began the first turn; the model request follows at once. */
  requestMs: number;
  /** When each MCP server connected or gave up, by its configured name; null when it was not ready. */
  mcpMs?: Record<string, number | null>;
}

/**
 * Where the start of a Claude session spends its time, for the `started` status that is recorded
 * anyway. Names and times only: no addresses, arguments, environment or content.
 */
export class ClaudeStartup {
  private from = performance.now();
  private init?: number;
  private prompt?: number;
  private servers = new Map<string, number | null>();
  private done = false;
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
      if (this.servers.size >= SERVERS && !this.servers.has(name)) continue;
      this.servers.set(name, status === 'pending' ? null : this.elapsed());
    }
  }

  /** The first turn began; `servers` is Claude Code's own list at that moment. */
  finish(servers: { name: string; status: string }[] = []): StartupTimes {
    this.done = true;
    this.settle(servers);
    return {
      ...(this.init !== undefined && { initMs: this.init }), ...(this.prompt !== undefined && { promptMs: this.prompt }),
      requestMs: this.elapsed(),
      ...(this.servers.size && { mcpMs: Object.fromEntries([...this.servers].map(([name, ms]) => [name.slice(0, 80), ms])) }),
    };
  }
}
