import type {DatabaseSync} from 'node:sqlite';
import type {SharedThread,ThreadAccess,ThreadVisibility} from '../../../shared/collaboration.ts';
import {HttpError} from '../errors.ts';

export function installAccess(db:DatabaseSync){
  db.exec(`
    CREATE TABLE IF NOT EXISTS thread_access(
      thread TEXT PRIMARY KEY,creator TEXT NOT NULL,visibility TEXT NOT NULL DEFAULT 'project',
      users TEXT NOT NULL DEFAULT '[]',version INTEGER NOT NULL DEFAULT 1);
    INSERT OR IGNORE INTO thread_access(thread,creator)
      SELECT t.id,m.user FROM threads t JOIN members m ON m.project=t.project AND m.role='Owner';
  `);
}

export function audience(db:DatabaseSync,project:string,creator:string,visibility:ThreadVisibility,users:string[]){
  if(!['project','selected','private'].includes(visibility)||!Array.isArray(users)||
     users.some(u=>typeof u!=='string'||!u||u===creator)||new Set(users).size!==users.length||
     (visibility==='selected')!==(users.length>0))throw new HttpError(400,'공개 범위와 멤버를 확인하세요');
  const member=db.prepare('SELECT 1 FROM members WHERE project=? AND user=? AND role IS NOT NULL');
  for(const user of users)if(!member.get(project,user))throw new HttpError(400,'프로젝트 멤버만 지정할 수 있습니다');
  return JSON.stringify(users);
}

type Entry=SharedThread & {access:ThreadAccess; readers:Set<string>|null};
export function canRead(entry:Entry|undefined,user:string){
  return !!entry && (entry.readers===null||entry.readers.has(user));
}

// A fork contains a copy of its ancestors' messages. Apply every ancestor's
// current restriction even when the fork used to be public.
export function threadList(db:DatabaseSync,project:string){
  const result=new Map<string,Entry>();
  const members=new Set(db.prepare('SELECT user FROM members WHERE project=? AND role IS NOT NULL')
    .all(project).map(m=>String(m.user)));
  const rows=db.prepare(`SELECT t.id,n.number,t.title,t.parent,a.creator,a.visibility,a.users,a.version
    FROM threads t JOIN thread_access a ON a.thread=t.id JOIN thread_numbers n ON n.thread=t.id
    WHERE t.project=? ORDER BY n.number`).all(project) as unknown as
    (SharedThread & {creator:string;visibility:ThreadVisibility;users:string;version:number})[];
  for(const {id,number,title,parent,creator,visibility,users,version} of rows){
    const source=parent?result.get(parent):undefined;
    if(parent&&!source)continue;
    let readers=visibility==='project'?null:new Set<string>([creator,...JSON.parse(users)].filter(u=>members.has(u)));
    if(source?.readers){
      readers=new Set([...source.readers].filter(user=>!readers||readers.has(user)));
    }
    const others=readers?[...readers].filter(user=>user!==creator):[];
    result.set(id,{id,number,title,parent,readers,access:{creator,version,restrictedFork:!!source?.readers,
      users:others,visibility:!readers?'project':others.length?'selected':'private'}});
  }
  return result;
}

export function requireAccess(db:DatabaseSync,project:string,id:string,user:string){
  const entry=threadList(db,project).get(id);
  if(!entry||!canRead(entry,user))throw new HttpError(403,'해당 스레드에 접근할 수 없습니다');
  return entry;
}
