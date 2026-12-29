// What a background command prints: its end, read again while it runs and reported only when it changed.
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';

/** The end of a background command's output kept with its record. */
export const OUTPUT_MAX = 4000;

/** The last `OUTPUT_MAX` bytes of `bytes`; `cut`: more came before them. */
function tail(bytes: Buffer, cut: boolean): string {
  // Cut at a character, not inside one: skip the continuation bytes of a character begun before the tail.
  let start = 0;
  if (cut) while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return (cut ? '…\n' : '') + bytes.subarray(start).toString('utf8');
}

export function textTail(text: string): string {
  const bytes = Buffer.from(text.slice(-OUTPUT_MAX));
  const cut = text.length > OUTPUT_MAX || bytes.length > OUTPUT_MAX;
  return tail(bytes.subarray(Math.max(0, bytes.length - OUTPUT_MAX)), cut);
}

// The CLI writes a command's output to a file of its own. The command can put something else in its place:
// a link leads elsewhere, and a pipe would keep the read waiting.
const READ = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
/** The end of the file a background command wrote its output to. */
export async function outputTail(path: string): Promise<string | undefined> {
  const file = await open(path, READ);
  try {
    const info = await file.stat(), { size } = info;
    if (!info.isFile()) return undefined;
    const length = Math.min(size, OUTPUT_MAX);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, size - length);
    return tail(buffer.subarray(0, bytesRead), size > length);
  } finally { await file.close(); }
}

/** Reads a growing file's end; `undefined` while the file is as it was. */
export function fileTail(path: string): () => Promise<string | undefined> {
  let seen = '';
  return async () => {
    const info = await lstat(path);
    const version = `${info.size} ${info.mtimeMs}`;
    if (!info.isFile() || version === seen) return undefined;
    const text = await outputTail(path);
    seen = version;
    return text;
  };
}

/** How often running commands' output is looked at. */
const WATCH_MS = 3000;
/** Commands looked at, and reported, at one time; the others take their turn next. */
const WATCH_LOOKS = 16;
const WATCH_REPORTS = 4;

type Read = () => Promise<string | undefined> | string | undefined;

/** Follows running commands' output within a fixed cost, however many run and however fast they print. */
export class OutputWatch {
  private commands = new Map<string, { read: Read; last: string }>();
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private report: (id: string, output: string) => void;
  private interval: number;
  constructor(report: (id: string, output: string) => void, interval = WATCH_MS) { this.report = report; this.interval = interval; }

  has(id: string) { return this.commands.has(id); }
  watch(id: string, read: Read) {
    if (this.stopped || this.commands.has(id)) return;
    this.commands.set(id, { read, last: '' });
    this.schedule();
  }
  unwatch(id: string) {
    this.commands.delete(id);
    if (!this.commands.size) { clearTimeout(this.timer); this.timer = undefined; }
  }
  stop() { this.stopped = true; this.commands.clear(); clearTimeout(this.timer); this.timer = undefined; }

  private schedule() {
    if (this.stopped || this.timer || !this.commands.size) return;
    const timer: NodeJS.Timeout = setTimeout(() => void this.look().finally(() => {
      // Emptied and filled again meanwhile: another timer already runs.
      if (this.timer !== timer) return;
      this.timer = undefined;
      this.schedule();
    }), this.interval);
    timer.unref();
    this.timer = timer;
  }
  private async look() {
    let reports = 0;
    for (const [id, command] of [...this.commands].slice(0, WATCH_LOOKS)) {
      if (reports >= WATCH_REPORTS) return;
      const output = await Promise.resolve().then(command.read).catch(() => undefined);
      // It ended, or the session closed, while its output was read.
      if (this.commands.get(id) !== command) continue;
      this.commands.delete(id);
      this.commands.set(id, command);
      if (!output || output === command.last) continue;
      command.last = output;
      reports++;
      this.report(id, output);
    }
  }
}
