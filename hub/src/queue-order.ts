import type { DatabaseSync } from 'node:sqlite';

export type QueueKind = 'approval' | 'question' | 'ask' | 'workspace';

/** A hub's receipt order is independent of a runner's clock and survives reconnects. */
export function initQueueOrder(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS queue_receipt (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
    UNIQUE(source,kind,id));
    CREATE TABLE IF NOT EXISTS queue_receipt_meta(key TEXT PRIMARY KEY);`);
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>String(row.name)));
  const triggers: {table:string;kind:QueueKind;when?:string}[] = [
    {table:'approval',kind:'approval'}, {table:'question',kind:'question'},
    {table:'event',kind:'ask',when:"NEW.kind='assistant' AND json_valid(NEW.payload_json) AND json_array_length(NEW.payload_json,'$.questions')>0"},
    {table:'ssh_enrollment_request',kind:'workspace'},
  ];
  // The receipt and its original row commit in one SQLite statement, including
  // direct calls made outside a surrounding hub transaction.
  for (const {table,kind,when} of triggers) if (tables.has(table)) db.exec(`
    CREATE TRIGGER IF NOT EXISTS queue_receipt_${table} AFTER INSERT ON ${table}
    ${when ? `WHEN ${when}` : ''} BEGIN
      INSERT OR IGNORE INTO queue_receipt(source,kind,id) VALUES ('','${kind}',CAST(NEW.id AS TEXT));
    END;`);
}

export function queueOrder(db: DatabaseSync, source: string, kind: QueueKind, id: string): number {
  const find = db.prepare('SELECT seq FROM queue_receipt WHERE source=? AND kind=? AND id=?');
  const existing = find.get(source,kind,id) as {seq:number} | undefined;
  // Replayed events and snapshots are reads; avoid a write lock or fsync for them.
  if (existing) return existing.seq;
  db.prepare('INSERT OR IGNORE INTO queue_receipt(source,kind,id) VALUES (?,?,?)').run(source,kind,id);
  return (find.get(source,kind,id) as {seq:number}).seq;
}
