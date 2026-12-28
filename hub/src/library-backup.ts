import { randomBytes, randomUUID, createCipheriv, createDecipheriv, scrypt } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { open, readdir, realpath, rename, stat, statfs, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { BEING_WRITTEN } from './db.ts';
import { HttpError } from './errors.ts';

export interface BackupMessage { id:number; ts:string; role:'user'|'assistant'; text:string; incomplete?:boolean; author?:string }
export interface BackupThread { id:string; projectId:string; project:string; seq:number; title:string; messages:BackupMessage[] }
export interface BackupDocument {
  id:number; source:string; task:string; href:string; name:string; projectId:string;
  project:string; seq:number; title:string; updated:string; base64:string;
}
export interface BackupSnapshot {
  id:string; createdAt:string; sourceId:string; threads:BackupThread[]; documents:BackupDocument[];
}
const maxSize = 128 * 1024 * 1024;
const maxItems = 400_000;
const day = 86_400_000;
const prefix = Buffer.from('DESK-BACKUP-1\n');
const saltSize = 16, ivSize = 12, tagSize = 16;
const headerSize = prefix.length + saltSize + ivSize;
const invalid = () => new HttpError(400,'암호가 맞지 않거나 백업이 손상되었습니다.');
const tooLarge = () => new HttpError(413,'한 사본에 담을 수 있는 자료 크기(128 MiB) 또는 항목 수를 초과했습니다. 기존 백업은 유지됩니다.');
const nameOf = (id:string) => 'desk-' + id + '.deskbackup';
const filePattern = /^desk-(\d{13}-[0-9a-f-]{36})\.deskbackup$/;
const inTree = (base:string, path:string) => {
  const r = relative(base,path);
  return !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep);
};
interface Vault { folder:string; identity: Stats; salt:Buffer; key:Buffer; owned:boolean }

function derive(password:string,salt:Buffer) {
  return new Promise<Buffer>((resolve,reject) => {
    scrypt(password,salt,32,{N:65536,r:8,p:1,maxmem:128*1024*1024},
      (error,key)=>error ? reject(error) : resolve(key));
  });
}

// Keep no password, use a fresh IV for each independent authenticated file.
function seal(data:Buffer, vault:Vault) {
  const iv = randomBytes(ivSize);
  const header = Buffer.concat([prefix,vault.salt,iv]);
  const cipher = createCipheriv('aes-256-gcm',vault.key,iv);
  cipher.setAAD(header);
  return Buffer.concat([header,cipher.update(data),cipher.final(),cipher.getAuthTag()]);
}
async function readFileBounded(path:string) {
  const f = await open(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await f.stat();
    if (!info.isFile() || info.size < headerSize + tagSize || info.size > maxSize) throw invalid();
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const {bytesRead} = await f.read(bytes,offset,bytes.length-offset,offset);
      if (!bytesRead) throw invalid();
      offset += bytesRead;
    }
    if (!bytes.subarray(0,prefix.length).equals(prefix)) throw invalid();
    return bytes;
  } finally { await f.close(); }
}
function decrypt(bytes:Buffer, vault:Vault) {
  if (!bytes.subarray(prefix.length,prefix.length+saltSize).equals(vault.salt)) throw invalid();
  try {
    const cipher = createDecipheriv('aes-256-gcm',vault.key,bytes.subarray(headerSize-ivSize,headerSize));
    cipher.setAAD(bytes.subarray(0,headerSize));
    cipher.setAuthTag(bytes.subarray(-tagSize));
    return Buffer.concat([cipher.update(bytes.subarray(headerSize,-tagSize)),cipher.final()]);
  } catch { throw invalid(); }
}
function decode(bytes:Buffer,vault:Vault,id:string): BackupSnapshot {
  try {
    const result = JSON.parse(decrypt(bytes,vault).toString()) as BackupSnapshot;
    if (result.id !== id || typeof result.sourceId !== 'string' ||
        Date.parse(result.createdAt)!==Number(id.slice(0,13)) ||
        !Array.isArray(result.threads) || !Array.isArray(result.documents)) throw invalid();
    return result;
  } catch { throw invalid(); }
}

// Both SQLite connections live in this process. Pin both read views before copying rows.
// No operational tables, agent prompts or raw message payloads enter the exported file.
function collect(db:DatabaseSync,archive:DatabaseSync,sourceId:string,id:string) {
  const snapshot:BackupSnapshot = {id,createdAt:new Date(Number(id.slice(0,13))).toISOString(),sourceId,threads:[],documents:[]};
  let remaining = maxSize, items = maxItems;
  function charge(size:number) {
    remaining -= size;
    if (remaining < 0 || --items < 0) throw tooLarge();
  }
  if(db.isTransaction || archive.isTransaction) throw new HttpError(409,'기록을 저장 중입니다. 잠시 후 다시 시도해 주세요.');
  db.exec('BEGIN');
  try {
    archive.exec('BEGIN');
    db.prepare('SELECT id FROM task LIMIT 1').get();
    archive.prepare('SELECT id FROM archive LIMIT 1').get();
    let thread:BackupThread|undefined;
    for(const row of db.prepare(`SELECT t.id task,t.title,t.seq,p.name project,p.id projectId,
        e.id,e.ts,e.kind,e.payload_json,${BEING_WRITTEN} incomplete
      FROM task t JOIN project p ON p.id=t.project_id JOIN event e ON e.task_id=t.id
      WHERE e.kind IN ('user','assistant') AND COALESCE(t.kind,'')!='note' ORDER BY t.id,e.id`).iterate()) {
      const payload = JSON.parse(String(row.payload_json));
      if(row.kind==='user' && (payload.handoff === 'request' || payload.request)) continue;
      if(typeof payload.text!=='string') throw new HttpError(409,'대화 원문을 확인할 수 없어 백업하지 않았습니다.');
      if(!thread || thread.id!==row.task) {
        thread = {id:String(row.task),title:String(row.title),project:String(row.project),
          projectId:String(row.projectId),seq:Number(row.seq),messages:[]};
        charge(Buffer.byteLength(JSON.stringify(thread)));
        snapshot.threads.push(thread);
      }
      const message:BackupMessage = {id:Number(row.id),ts:String(row.ts),role:row.kind==='user'?'user':'assistant',
        text:payload.text, ...(typeof payload.author?.ownerName==='string' && {author:payload.author.ownerName}),
        ...(row.incomplete && {incomplete:true})};
      charge(Buffer.byteLength(JSON.stringify(message)));
      thread.messages.push(message);
    }
    for(const row of archive.prepare('SELECT id,source,task,href,name,projectId,project,seq,title,updated,bytes FROM archive ORDER BY id').iterate()) {
      if(!(row.bytes instanceof Uint8Array)) throw new HttpError(409,'보관 문서의 내용을 확인할 수 없습니다.');
      const {bytes,...meta} = row;
      charge(Buffer.byteLength(JSON.stringify(meta)) + 4*Math.ceil(bytes.length/3));
      snapshot.documents.push({...meta,base64:Buffer.from(bytes).toString('base64')} as BackupDocument);
    }
  } finally {
    try { if (archive.isTransaction) archive.exec('ROLLBACK'); } finally { db.exec('ROLLBACK'); }
  }
  const data = Buffer.from(JSON.stringify(snapshot));
  if(data.length + headerSize + tagSize > maxSize) throw tooLarge();
  return data;
}

async function list(folder:string) {
  return (await readdir(folder)).flatMap(n=>filePattern.exec(n)?.[1] ?? []).sort().reverse();
}
async function checkFolder(vault:Vault) {
  const info = await stat(vault.folder);
  if(info.dev!==vault.identity.dev || info.ino!==vault.identity.ino || await realpath(vault.folder)!==vault.folder)
    throw new HttpError(409,'백업 저장 장치가 바뀌었습니다. 다시 연결하세요.');
}

export class LibraryBackup {
  private readonly db:()=>DatabaseSync;
  private readonly dataDir:string;
  private readonly sourceId:string;
  private readonly archive:{db:DatabaseSync};
  private vault?:Vault;
  private current?:BackupSnapshot;
  private ids:string[]=[];
  private busy=false;
  private closed=false;
  private timer?:NodeJS.Timeout;
  private failure='';
  constructor(db:()=>DatabaseSync,dataDir:string,sourceId:string,archive:{db:DatabaseSync}) {
    this.db=db; this.dataDir=dataDir; this.sourceId=sourceId; this.archive=archive;
  }
  snapshots() { return this.current ? [this.current] : []; }
  status() {
    return {unlocked:!!this.vault,folder:this.vault?.folder,owned:!!this.vault?.owned,
      ids:this.ids,selected:this.current?.id,threads:this.current?.threads.length,
      documents:this.current?.documents.length,auto:!!this.timer,busy:this.busy,failure:this.failure};
  }
  private lock() {
    clearInterval(this.timer); this.timer=undefined;
    this.vault?.key.fill(0); this.vault=undefined; this.current=undefined; this.ids=[]; this.failure='';
  }
  close() { this.closed=true; this.lock(); }

  private async initialize(folder:string,password:string,create:boolean,id?:string) {
    if(!isAbsolute(folder)) throw new HttpError(400,'기존 백업 폴더의 절대 경로를 입력하세요.');
    const base=await realpath(this.dataDir);
    folder=await realpath(folder);
    if(inTree(base,folder)||inTree(folder,base)) throw new HttpError(400,'허브 데이터 폴더와 분리된 저장 위치를 선택하세요.');
    const identity=await stat(folder);
    const ids=await list(folder);
    if(create && ids.length) throw new HttpError(409,'이미 백업이 있습니다. 기존 암호로 열어 주세요.');
    if(!create && !ids.length) throw new HttpError(404,'이 폴더에 백업이 없습니다.');
    if(create && password.length<12) throw new HttpError(400,'백업 암호는 12자 이상으로 정하세요.');
    const target=id ?? ids[0];
    if(!create && !ids.includes(target)) throw new HttpError(404,'선택한 백업이 없습니다.');
    const bytes=create ? null : await readFileBounded(join(folder,nameOf(target)));
    const salt=bytes ? bytes.subarray(prefix.length,prefix.length+saltSize) : randomBytes(saltSize);
    const key=await derive(password,salt);
    const vault={folder,identity,salt:Buffer.from(salt),key,owned:true};
    try {
      if(this.closed) throw invalid();
      if(!bytes) {
        await this.write(vault);
        this.lock();
        return;
      }
      const snapshot=decode(bytes,vault,target);
      vault.owned=snapshot.sourceId===this.sourceId && !!this.sourceId;
      await checkFolder(vault);
      if(this.closed) throw invalid();
      this.lock();
      this.vault=vault; this.ids=ids; this.current=snapshot;
    } finally { if(this.vault!==vault) key.fill(0); }
  }
  private async write(v:Vault) {
    await checkFolder(v);
    const id=Date.now()+'-'+randomUUID();
    const before=await list(v.folder);
    if((v===this.vault && !before.length) || (v!==this.vault && before.length))
      throw new HttpError(409,'백업 폴더가 바뀌었습니다. 잠근 뒤 다시 열어 주세요.');
    if(!v.owned || (before.length && before[0]>=id))
      throw new HttpError(409,'이 허브에서 만든 이전 시점의 백업만 갱신할 수 있습니다.');
    if(before.length) {
      const last=decode(await readFileBounded(join(v.folder,nameOf(before[0]))),v,before[0]);
      if(last.sourceId!==this.sourceId) throw invalid();
    }
    const data=collect(this.db(),this.archive.db,this.sourceId,id);
    const space=await statfs(v.folder);
    if(space.bavail*space.bsize < data.length+1024*1024)
      throw new HttpError(507,'백업 저장 공간이 부족합니다.');
    const final=join(v.folder,nameOf(id)), temp=final+'.part';
    const file=await open(temp,'wx',0o600);
    try {
      try { await file.writeFile(seal(data,v)); await file.sync(); } finally { await file.close(); }
      if(!decrypt(await readFileBounded(temp),v).equals(data)) throw invalid();
      await checkFolder(v);
      if(this.closed) throw invalid();
      await rename(temp,final);
    } catch(error) { await unlink(temp).catch(()=>{}); throw error; }
    if(this.vault!==v) return;
    if(!decrypt(await readFileBounded(final),v).equals(data)) throw invalid();
    if(this.vault!==v) return;
    this.failure='';
    this.ids=[id,...before];
    // Do not remove a snapshot until the replacement was reopened and verified.
    try {
      for(const old of before.slice(6)) {
        if(this.vault!==v) return;
        if(old===this.current?.id) continue;
        const path=join(v.folder,nameOf(old));
        const snapshot=decode(await readFileBounded(path),v,old);
        if(snapshot.sourceId!==this.sourceId) continue;
        await checkFolder(v);
        if(this.vault!==v) return;
        await unlink(path);
        this.ids=this.ids.filter(i=>i!==old);
      }
    } catch { this.failure='백업을 다시 확인하거나 이전 사본을 정리하지 못했습니다.'; }
  }
  private async tick() {
    if(!this.vault || this.busy || !this.timer || Number(this.ids[0]?.slice(0,13))+day>Date.now()) return;
    try { await this.action({action:'save'}); }
    catch { if(this.vault) this.failure='자동 백업 실패. 저장 장치와 여유 공간을 확인하세요.'; }
  }
  async action(value:unknown) {
    if(this.closed || this.busy) throw new HttpError(409,'백업 요청을 처리 중입니다.');
    const body=value as Record<string,unknown>;
    if(!body || typeof body.action!=='string') throw invalid();
    this.busy=true;
    try {
      if(body.action==='lock') this.lock();
      else if(body.action==='create'||body.action==='unlock') {
        if(typeof body.folder!=='string'||typeof body.password!=='string'||body.password.length>1024) throw invalid();
        try { await this.initialize(body.folder,body.password,body.action==='create',typeof body.id==='string'?body.id:undefined); }
        catch(error) {
          // Allow opening an older snapshot when the newest one is unreadable.
          if(!this.vault && body.action==='unlock' && error instanceof HttpError && error.status===400 && isAbsolute(body.folder)) {
            this.ids=await list(body.folder).catch(()=>[]);
          }
          throw error;
        }
      } else {
        const v=this.vault;
        if(!v) throw new HttpError(403,'먼저 백업을 열어 주세요.');
        if(body.action==='open' && typeof body.id==='string' && this.ids.includes(body.id)) {
          await checkFolder(v);
          const snapshot=decode(await readFileBounded(join(v.folder,nameOf(body.id))),v,body.id);
          if(this.vault!==v) throw invalid();
          this.current=snapshot;
        } else if(body.action==='save' && v.owned) await this.write(v);
        else if(body.action==='auto' && v.owned && typeof body.enabled==='boolean') {
          clearInterval(this.timer); this.timer=undefined;
          if(body.enabled) {
            this.timer=setInterval(()=>void this.tick(),60*60*1000);
            this.timer.unref();
            setImmediate(()=>void this.tick());
          }
        } else throw new HttpError(400,'사용할 수 없는 백업 동작입니다.');
      }
    } catch(error) {
      if(error instanceof HttpError) throw error;
      throw new HttpError(500,'백업 위치와 원본 저장소를 확인하세요. 읽기 또는 쓰기에 실패했습니다.');
    } finally { this.busy=false; }
    return this.status();
  }
}
