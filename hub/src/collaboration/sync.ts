import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {ProjectMember,SharedTurn,SyncProject,SyncResult,ThreadPage,TimedEntry} from '../../../shared/collaboration.ts';
import {HttpError} from '../errors.ts';
import {canRead,requireAccess,threadList} from './thread-access.ts';
import {atomic,modelChoice,turn,type Row} from './queue.ts';

/** One long thread must not hold a hub's event loop on a single huge response. */
const PAGE_BYTES=4*1024*1024;

/**
 * Times and change counters. Every step can run again, and the previous server version keeps working
 * on the result: it inserts into `threads` without naming columns, so thread times need their own table.
 * Triggers count changes wherever a turn is updated, also while the previous version runs.
 */
export function installSync(db:DatabaseSync){
  atomic(db,()=>{
    for(const table of ['timeline','turns'])
      if(!db.prepare(`PRAGMA table_info(${table})`).all().some(c=>c.name==='at'))
        db.exec(`ALTER TABLE ${table} ADD COLUMN at INTEGER`);
    db.exec(`CREATE TABLE IF NOT EXISTS thread_meta(
      thread TEXT PRIMARY KEY,at INTEGER,updated INTEGER,rev INTEGER NOT NULL DEFAULT 0)`);
    // The request that made the thread. Kept with it, so these never outnumber the threads.
    const columns=new Set(db.prepare('PRAGMA table_info(thread_meta)').all().map(c=>c.name));
    for(const name of ['request_key','payload'])if(!columns.has(name))db.exec(`ALTER TABLE thread_meta ADD COLUMN ${name} TEXT`);
    db.exec('CREATE INDEX IF NOT EXISTS thread_request ON thread_meta(request_key) WHERE request_key IS NOT NULL');
    for(const [name,event] of [['timeline_insert','INSERT ON timeline'],['turn_insert','INSERT ON turns'],['turn_update','UPDATE ON turns']])
      db.exec(`CREATE TRIGGER IF NOT EXISTS thread_rev_${name} AFTER ${event} BEGIN
        INSERT INTO thread_meta(thread,updated,rev) VALUES(NEW.thread,CAST(unixepoch('subsec')*1000 AS INTEGER),1)
          ON CONFLICT(thread) DO UPDATE SET updated=excluded.updated,rev=rev+1; END`);
  });
}

/**
 * How often this member lost the right to write.
 * `members.epoch` moves only when someone joins again; changing it with the role would end running requests.
 */
export function writeEpoch(db:DatabaseSync,project:string,user:string){
  return Number(db.prepare("SELECT count(*) AS n FROM changes WHERE project=? AND subject=? AND action IN ('Viewer','revoked')").get(project,user)!.n);
}

/** Everything `user` can read now, or only the tag when it equals `known`. Threads they cannot read never affect it. */
export function syncProjects(db:DatabaseSync,user:string,known?:unknown):SyncResult{
  const meta=new Map(db.prepare('SELECT * FROM thread_meta').all().map(r=>[String(r.thread),r]));
  const rows=db.prepare(`SELECT p.id,p.name,m.role FROM projects p JOIN members m ON m.project=p.id
    WHERE m.user=? AND m.role IS NOT NULL ORDER BY p.rowid`).all(user);
  const projects=rows.map(({id,name,role})=>({id,name,role,
    // Creating a project always records its owner first.
    at:db.prepare('SELECT at FROM changes WHERE project=? ORDER BY id LIMIT 1').get(id)?.at??null,
    writeEpoch:writeEpoch(db,String(id),user),
    members:db.prepare('SELECT user AS id,name,role FROM members WHERE project=? AND role IS NOT NULL ORDER BY rowid')
      .all(id) as unknown as ProjectMember[],
    threads:[...threadList(db,String(id)).values()].filter(t=>canRead(t,user)).map(({readers,...thread})=>{
      const m=meta.get(thread.id);
      return {...thread,at:m?.at??null,updated:m?.updated??null,rev:m?.rev??0};
    }),
  })) as SyncProject[];
  const tag=createHash('sha256').update(JSON.stringify([user,projects])).digest('hex');
  return tag===known?{tag}:{tag,me:user,projects};
}

/** Records after `after`, oldest first, and only the requests still in progress with the ones they took over. */
export function threadPage(db:DatabaseSync,project:string,thread:string,user:string,after:unknown=0,limit=PAGE_BYTES):ThreadPage{
  if(!Number.isSafeInteger(after)||Number(after)<0)throw new HttpError(400,'조회 위치를 확인하세요');
  requireAccess(db,project,thread,user);
  const turns=new Map<number,SharedTurn&{at:number|null}>();
  const add=(row:Row&{at:number|null})=>turns.set(row.seq,{...turn(row),at:row.at});
  for(const row of db.prepare(`SELECT * FROM turns WHERE project=? AND thread=?
    AND state IN ('queued','confirm','running','stopping') ORDER BY seq`).all(project,thread) as unknown as (Row&{at:number|null})[]){
    add(row);
    for(let next=row.takeover;next!=null&&!turns.has(next);){
      const prior=db.prepare('SELECT * FROM turns WHERE project=? AND thread=? AND seq=?')
        .get(project,thread,next) as unknown as (Row&{at:number|null})|undefined;
      if(!prior)break;
      add(prior);next=prior.takeover;
    }
  }
  const entries:TimedEntry[]=[];
  let size=0,more=false;
  for(const {model,effort,...row} of db.prepare(`SELECT l.id,l.thread,l.seq,l.author,l.kind,l.text,l.reference,l.at,t.engine,t.model,t.effort
    FROM timeline l JOIN turns t ON t.seq=l.seq AND t.project=l.project
    WHERE l.project=? AND l.thread=? AND l.id>? ORDER BY l.id`).iterate(project,thread,Number(after))){
    const entry={...row,...modelChoice({model,effort}),reference:row.reference?JSON.parse(String(row.reference)):undefined} as unknown as TimedEntry;
    size+=Buffer.byteLength(JSON.stringify(entry));
    if(entries.length&&size>limit){more=true;break;}
    entries.push(entry);
  }
  return {rev:Number(db.prepare('SELECT rev FROM thread_meta WHERE thread=?').get(thread)?.rev??0),
    turns:[...turns.values()].sort((a,b)=>a.seq-b.seq),entries,more};
}
