import { randomUUID } from 'node:crypto';
import type { AsyncQuestion, RunnerEvent } from '../../../shared/protocol.ts';

/** Before the first words show: long enough to gather more than one character. */
const FIRST_MS = 50;
/** Between later updates, at least. */
const NEXT_MS = 400;
/** Each update carries the whole text so far, so a long one is sent less often: at most this much a millisecond. */
const CHARS_PER_MS = 20;

/** One reply shown while it is written: updates of the same event, a few a second however fast the engine writes. */
export class ReplyStream {
  private emit: (event: RunnerEvent) => void;
  private streaming: boolean;
  private text = '';
  private shown = 0;
  private id?: string;
  private revision = 0;
  private timer?: NodeJS.Timeout;
  /** The next words start the text over. */
  private again = false;
  constructor(emit: (event: RunnerEvent) => void, streaming = false) { this.emit = emit; this.streaming = streaming; }

  append(text: string) {
    if (this.again) { this.text = ''; this.shown = 0; this.again = false; }
    this.text += text;
    if (!this.streaming || this.timer) return;
    this.timer = setTimeout(() => this.show(), this.id ? Math.max(NEXT_MS, this.text.length / CHARS_PER_MS) : FIRST_MS);
    this.timer.unref();
  }
  private show() {
    this.timer = undefined;
    if (this.shown === this.text.length || !this.text.trim()) return;
    this.id ??= randomUUID();
    this.shown = this.text.length;
    this.emit({ kind: 'assistant', text: this.text, streamId: this.id, revision: ++this.revision });
  }
  /**
   * The engine lost what it was writing and starts over: the new text takes its place. Until there is
   * some, what was shown stays, and `finish` ends it as it is. What was never shown is dropped.
   */
  restart() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.id) this.again = true;
    else this.text = '';
  }
  /** Ends the reply with the engine's own final text, or with what was written of it when the engine gives none. */
  finish(final?: string, questions?: AsyncQuestion[]) {
    clearTimeout(this.timer);
    this.timer = undefined;
    const text = final?.trim() ? final : this.text;
    if (text.trim()) this.emit({ kind: 'assistant', text,
      ...(this.id && { streamId: this.id, revision: ++this.revision, streamComplete: true as const }), ...(questions && { questions }) });
    this.text = '';
    this.shown = this.revision = 0;
    this.id = undefined;
    this.again = false;
  }
}
