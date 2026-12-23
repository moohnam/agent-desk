import { execFile } from 'node:child_process';
import { closeSync, constants, fchmodSync, fstatSync, openSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ArchiveFilter, ArchiveInfo } from '../../shared/library-archive.ts';
import { previewFormat } from '../../shared/file-preview.ts';
import { matchesSearch, parseSearchQuery } from '../../shared/search-query.ts';
import { HttpError } from './errors.ts';

type Saved = Omit<ArchiveInfo,'id'|'updated'|'size'> & {bytes:Uint8Array};
const columns='id,source,task,href,name,projectId,project,seq,title,updated,length(bytes) AS size';
export function archiveText(name:string,bytes:Uint8Array) {
  const kind=previewFormat(name)?.kind;
  if(kind==='pdf'||kind==='image'||bytes.includes(0))return undefined;
  try{return new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{return undefined;}
}

// Each document occupies one line on stdin. Fold case in JS just as matchesSearch
// does. An incomplete or malformed result must never filter a document out.
async function candidates(needle:string,texts:string[]) {
  // Never put a private query on the process command line. Only the literal
  // mandatory term goes in an owner-only file; document contents stay on stdin.
  let temp:string|undefined;
  try{
    temp=await mkdtemp(join(tmpdir(),'desk-search-'));
    const file=join(temp,'term');
    await writeFile(file,needle+'\n',{flag:'wx',mode:0o600});
    return await filterLines(file,texts);
  } catch {
    return undefined;
  } finally {
    if(temp)await rm(temp,{force:true,recursive:true});
  }
}

async function filterLines(patternFile:string,texts:string[]) {
  const input=texts.map(text=>text.toLowerCase().replace(/[\n\0]/g,' ')).join('\n')+'\n';
  for(const bin of ['rg','grep']) {
    const selected=await new Promise<Set<number>|undefined>(resolve=>{
      const child=execFile(bin,[...(bin==='rg'?['--no-config','--color=never']:[]),'-a','-F','-n','-o','-f',patternFile,'-'],
        {env:{PATH:process.env.PATH,LC_ALL:'C'},timeout:3000,maxBuffer:512*1024},(error,out)=>{
          if(error?.code===1)return resolve(new Set());
          if(error||!out)return resolve(undefined);
          const indices=new Set<number>();
          for(const row of out.trimEnd().split('\n')) {
            const index=Number(row.split(':',1)[0])-1;
            if(!Number.isInteger(index)||index<0||index>=texts.length)return resolve(undefined);
            indices.add(index);
          }
          resolve(indices);
        });
      child.stdin?.on('error',()=>resolve(undefined));
      child.stdin?.end(input);
    });
    if(selected)return selected;
  }
}

export class LibraryArchive {
  readonly db:DatabaseSync;
  constructor(dbPath:string) {
    const location=dbPath===':memory:'?dbPath:dbPath+'.library.db';
    if(location!==':memory:'){
      const fd=openSync(location,constants.O_RDWR|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
      try{
        const info=fstatSync(fd);
        if(!info.isFile()||info.nlink!==1||(process.getuid&&info.uid!==process.getuid()))
          throw new HttpError(403,'보관함 저장 위치를 확인해 주세요');
        if(info.mode&0o077)fchmodSync(fd,0o600);
      } finally {closeSync(fd);}
    }
    this.db=new DatabaseSync(location);
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS archive(
        id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, task TEXT NOT NULL,
        href TEXT NOT NULL, name TEXT NOT NULL, projectId TEXT NOT NULL, project TEXT NOT NULL,
        seq INTEGER NOT NULL,title TEXT NOT NULL,updated TEXT NOT NULL,bytes BLOB NOT NULL,
        UNIQUE(source,task,href)
      ) STRICT`);
  }
  close(){this.db.close();}
  save(doc:Saved):ArchiveInfo {
    if(!previewFormat(doc.name)||!doc.task||!doc.href)throw new HttpError(400,'보관할 문서를 확인해 주세요');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // MCP uses updated to reject stale cursors, even for same-tick saves.
      const previous=this.db.prepare('SELECT updated FROM archive WHERE source=? AND task=? AND href=?').get(doc.source,doc.task,doc.href);
      const updated=new Date(Math.max(Date.now(),previous?Date.parse(String(previous.updated))+1:0)).toISOString();
      const info=this.db.prepare(`INSERT INTO archive(source,task,href,name,projectId,project,seq,title,updated,bytes)
        VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(source,task,href) DO UPDATE SET name=excluded.name,projectId=excluded.projectId,
          project=excluded.project,seq=excluded.seq,title=excluded.title,updated=excluded.updated,bytes=excluded.bytes
        RETURNING ${columns}`).get(doc.source,doc.task,doc.href,doc.name,doc.projectId,doc.project,doc.seq,doc.title,updated,doc.bytes) as unknown as ArchiveInfo;
      if(!this.db.prepare('SELECT 1 FROM archive WHERE id=? AND bytes=?').get(info.id,doc.bytes))
        throw new HttpError(500,'보관한 문서를 검증하지 못했습니다');
      this.db.exec('COMMIT');
      return info;
    } catch(error) {
      if(this.db.isTransaction)this.db.exec('ROLLBACK');
      throw error;
    }
  }
  read(id:number) {
    const row=this.db.prepare('SELECT '+columns+',bytes FROM archive WHERE id=?').get(id) as unknown as ArchiveInfo & {bytes:Uint8Array};
    if(!row)throw new HttpError(404,'보관한 문서를 찾을 수 없습니다');
    const bytes=Buffer.from(row.bytes);
    return {...row,bytes,text:archiveText(row.name,bytes)};
  }
  list() {
    return this.db.prepare('SELECT '+columns+' FROM archive ORDER BY updated DESC,id DESC').all() as unknown as ArchiveInfo[];
  }
  async search(filter:ArchiveFilter={}) {
    const rows=this.list().filter(row=>(!filter.projectIds?.length||filter.projectIds.includes(row.projectId))
      &&(!filter.taskIds?.length||filter.taskIds.includes(row.task)));
    const query=parseSearchQuery(filter.query??'');
    if(!query.length)return rows;
    const required=query.filter(group=>group.length===1).map(([term])=>term)
      .find(t=>!t.negate&&t.mode!=='fuzzy'&&!/[\r\n\0]/.test(t.text));
    const results:ArchiveInfo[]=[];
    for(let i=0;i<rows.length;){
      const batch:ArchiveInfo[]=[],texts:string[]=[];
      for(let size=0;i<rows.length&&size<4*1024*1024&&batch.length<128;i++) {
        const row=rows[i],kind=previewFormat(row.name)?.kind;
        const body=kind==='image'||kind==='pdf'?'':this.read(row.id).text??'';
        batch.push(row);
        texts.push(row.name+'\n'+body);
        size+=row.size;
      }
      const subset=required?await candidates(required.text.toLowerCase(),texts):undefined;
      batch.forEach((row,n)=>{if((!subset||subset.has(n))&&matchesSearch(query,texts[n]))results.push(row);});
    }
    return results;
  }
}
