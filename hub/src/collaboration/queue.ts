import type {DatabaseSync} from 'node:sqlite';
import type {RunState,SharedTurn} from '../../../shared/collaboration.ts';
import {HttpError} from '../errors.ts';

export interface Row {
  takeover:number|null; payload:string; seq:number; project:string; thread:string; author:string; device:string; engine:'codex'|'claude';
  text:string; writing:number; state:RunState; reference:string|null; epoch:number; lease:string|null;
}

export function turn(row:Row):SharedTurn {
  const {seq,project,thread,author,engine,text,state}=row;
  return {seq,project,thread,author,engine,text,state,takeover:row.takeover??undefined,write:!!row.writing,reference:row.reference?JSON.parse(row.reference):undefined};
}

export function atomic<T>(db:DatabaseSync, work:()=>T):T {
  // CLI initialization commits the SSH identity and first project together.
  if(db.isTransaction)return work();
  db.exec('BEGIN IMMEDIATE');
  try { const value=work(); db.exec('COMMIT'); return value; }
  catch(error){ db.exec('ROLLBACK'); throw error; }
}

/** One writer per canonical project root. A disconnected or revoked worker cannot
 * release the lock by missing a heartbeat. It must acknowledge termination.
 */
export function installQueue(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS turns(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, thread TEXT NOT NULL,
      author TEXT NOT NULL, device TEXT NOT NULL, engine TEXT NOT NULL,
      request_key TEXT NOT NULL, payload TEXT NOT NULL, text TEXT NOT NULL,
      writing INTEGER NOT NULL, state TEXT NOT NULL, reference TEXT,
      epoch INTEGER NOT NULL, lease TEXT, UNIQUE(project,author,request_key));
    CREATE UNIQUE INDEX IF NOT EXISTS active_thread ON turns(project,thread)
      WHERE state IN ('running','stopping');
    CREATE UNIQUE INDEX IF NOT EXISTS active_writer ON turns(project)
      WHERE writing=1 AND state IN ('running','stopping');
    CREATE INDEX IF NOT EXISTS pending_thread ON turns(project,thread,state,seq);
    CREATE TABLE IF NOT EXISTS timeline(
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, thread TEXT NOT NULL,
      seq INTEGER NOT NULL, author TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, reference TEXT);
    CREATE INDEX IF NOT EXISTS thread_updates ON timeline(project,thread,id);
  `);
  if(!db.prepare('PRAGMA table_info(turns)').all().some(c=>c.name==='takeover'))
    db.exec('ALTER TABLE turns ADD COLUMN takeover INTEGER');
}

export function head(db:DatabaseSync,project:string,thread:string) {
  return db.prepare(`SELECT * FROM turns WHERE project=? AND thread=?
    AND state IN ('queued','confirm','running','stopping') ORDER BY seq LIMIT 1`).get(project,thread) as unknown as Row|undefined;
}

export function requireTurn(db:DatabaseSync,seq:number,device:string,lease:string,stopping=false) {
  const row=db.prepare('SELECT * FROM turns WHERE seq=? AND device=? AND lease=?')
    .get(seq,device,lease) as unknown as Row|undefined;
  if(!row || (row.state!=='running' && !(stopping && row.state==='stopping')))
    throw new HttpError(409,'종료되었거나 다른 실행의 요청입니다');
  return row;
}

export function stop(db:DatabaseSync,seq:number) {
  db.prepare(`UPDATE turns SET state=CASE WHEN state='running' THEN 'stopping' ELSE 'cancelled' END
    WHERE seq=? AND state IN ('queued','confirm','running')`).run(seq);
}
