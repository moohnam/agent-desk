import type { RunnerToHub } from '../../../shared/protocol.ts';
import { isRunnerOutput, replyKey } from './wire.ts';

import type {LocalOutputJournal} from './local-output-journal.ts';

interface Entry {
  sequence: number;
  line: string;
  bytes: number;
  event: boolean;
  /** A subagent's step: given up first, before the thread's own events. */
  subagent: boolean;
  output: boolean;
  reply?: string;
  /** The hub may have it, so it never changes: what comes back under its sequence would be ignored. */
  sent: boolean;
}

/** Keeps unconfirmed output and the existing offline buffer in a single ordered queue. */
export class LocalRunnerOutbox {
  private entries = new Map<number, Entry>();
  private next = 0;
  private bytes = 0;
  private readonly maxCount: number;
  private readonly maxBytes: number;

  private journal?:LocalOutputJournal;
  private pending:Entry[]=[];
  /** Journalled entries whose text has changed since. */
  private changed=new Set<Entry>();
  /** The last entry of each reply being written. */
  private replies=new Map<string,Entry>();
  private ack=0;
  private stagedBytes=0;
  get pendingBytes(){return this.stagedBytes;}
  get hasChanges(){return !!(this.ack||this.pending.length||this.changed.size);}
  get full(){return this.entries.size>=this.maxCount||this.bytes>=this.maxBytes;}

  constructor(maxCount = 20_000, maxBytes = 64 * 1024 * 1024, journal?:LocalOutputJournal) {
    this.journal=journal;
    if(journal){
      this.next=journal.next;
      for(const row of journal.recover()){
        const entry={...row,bytes:Buffer.byteLength(row.line)+1,event:true,subagent:false,output:true,sent:true};
        this.entries.set(entry.sequence,entry);
        this.bytes+=entry.bytes;
      }
    }
    this.maxCount = maxCount;
    this.maxBytes = maxBytes;
  }

  commit() {
    if(!this.journal || !this.hasChanges)return;
    this.journal.commit(this.pending,this.ack,[...this.changed]);
    this.pending=[];
    this.changed.clear();
    this.stagedBytes=this.ack=0;
  }

  hasUnconfirmedOutput() {
    for (const entry of this.entries.values()) if (entry.output) return true;
    return false;
  }

  /** Sessions whose idle close the hub does not know of yet. */
  idleClosed() {
    return [...this.entries.values()].flatMap(entry => {
      if (entry.output || entry.event) return [];
      const message = JSON.parse(entry.line) as RunnerToHub;
      return message.type === 'closed' && message.reason === 'idle' && !message.error ? [message.sessionId] : [];
    });
  }

  enqueue(message: RunnerToHub) {
    const line = JSON.stringify(message), reply = replyKey(message);
    const waiting = reply === undefined ? undefined : this.replies.get(reply);
    if (waiting && !waiting.sent) return { entry: this.rewrite(waiting, line), dropped: false };
    const entry: Entry = { sequence: ++this.next, line, bytes: Buffer.byteLength(line) + 1,
      event: message.type === 'event', subagent: message.type === 'subagent_event', output: isRunnerOutput(message), reply, sent: false };
    if (entry.bytes > this.maxBytes || this.maxCount < 1) return { entry, dropped: true };
    // In durable mode never evict an unconfirmed output to make room for newer traffic.
    if(this.journal){
      if(this.entries.size>=this.maxCount||this.bytes+entry.bytes>this.maxBytes)return {entry,dropped:true};
      if(entry.output){this.pending.push(entry);this.stagedBytes+=entry.bytes;}
    }
    this.entries.set(entry.sequence, entry);
    if (reply !== undefined) this.replies.set(reply, entry);
    this.bytes += entry.bytes;
    let dropped = false;
    while (this.entries.size > this.maxCount || this.bytes > this.maxBytes) {
      // Keep control messages for as long as possible, as before; subagent steps go before thread events.
      let evict: Entry | undefined, event: Entry | undefined;
      for (const entry of this.entries.values()) {
        if (entry.subagent) { evict = entry; break; }
        event ??= entry.event ? entry : undefined;
      }
      this.remove(evict ?? event ?? this.entries.values().next().value!);
      dropped = true;
    }
    return { entry, dropped };
  }

  /**
   * A reply still waiting to be sent keeps its place and takes the newer text, which contains the older.
   * Otherwise the pieces written while the hub is away would fill the queue. The rest of a reply that has
   * its place is kept even past the limit.
   */
  private rewrite(entry: Entry, line: string) {
    const bytes = Buffer.byteLength(line) + 1, staged = this.pending.at(-1)?.sequence;
    this.bytes += bytes - entry.bytes;
    if (this.journal) {
      if (this.pending.length && entry.sequence >= this.pending[0].sequence && entry.sequence <= staged!) this.stagedBytes += bytes - entry.bytes;
      else { this.stagedBytes += bytes - (this.changed.has(entry) ? entry.bytes : 0); this.changed.add(entry); }
    }
    entry.line = line;
    entry.bytes = bytes;
    return entry;
  }

  /** A legacy receiver gets the original packet; only negotiated output stays after writing. */
  send(entry: Entry, confirmOutput: boolean, write: (line: string) => boolean): boolean {
    if(this.journal && entry.output && !confirmOutput)throw new Error('저장 확인을 지원하는 허브가 필요합니다.');
    if(this.pending.length||this.changed.size)this.commit();
    if (confirmOutput && entry.output) {
      entry.sent = true;
      return write(`{"type":"output","sequence":${entry.sequence},"message":${entry.line}}\n`);
    }
    const writable = write(entry.line + '\n');
    this.remove(entry);
    return writable;
  }

  flush(confirmOutput: boolean, write: (line: string) => boolean, sentThrough = 0): number {
    this.commit();
    for (const entry of this.entries.values()) {
      if (entry.sequence <= sentThrough) continue;
      sentThrough = entry.sequence;
      if (!this.send(entry, confirmOutput, write)) break;
    }
    return sentThrough;
  }

  acknowledge(sequence: number) {
    for (const entry of this.entries.values()) {
      if (entry.sequence > sequence) break;
      if(this.journal&&entry.output)this.ack=Math.max(this.ack,entry.sequence);
      this.remove(entry);
    }
  }

  private remove(entry: Entry) {
    if (!this.entries.delete(entry.sequence)) return;
    this.bytes -= entry.bytes;
    if (this.changed.delete(entry)) this.stagedBytes -= entry.bytes;
    if (entry.reply !== undefined && this.replies.get(entry.reply) === entry) this.replies.delete(entry.reply);
  }
}
