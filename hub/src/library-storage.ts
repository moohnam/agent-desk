import {randomUUID} from 'node:crypto';
import {lstat,opendir} from 'node:fs/promises';
import {join} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {setImmediate} from 'node:timers/promises';
import type {StorageReport,UsageDocument,UsagePart,UsageThread,UsageUpload} from '../../shared/library-storage.ts';
import type {DocumentPreviews} from './document-previews.ts';
import {uploading} from './uploads.ts';
import {HttpError} from './errors.ts';

type Options={
  db:()=>DatabaseSync|undefined;
  uploadsDir:string;
  documents:()=>UsageDocument[];
  previews:DocumentPreviews;
  temporary?:()=>Map<string,number>;
};
function empty<T>():UsagePart<T>{return {bytes:0,partial:false,items:[]};}

// Only the date folders and generated filenames created by uploads.ts are owned uploads.
async function uploads(dir:string) {
  const usage=empty<UsageUpload>();
  const byPath=new Map<string,UsageUpload>();
  const seen=new Map<string,UsageUpload>();
  try {
    for await(const day of await opendir(dir)){
      if(!/^\d{4}-\d\d-\d\d$/.test(day.name)||!day.isDirectory())continue;
      const folder=join(dir,day.name);
      try {
        for await(const file of await opendir(folder)){
          if(!file.isFile()||!/^[a-f0-9]{8}-.+/.test(file.name))continue;
          try{
            const path=join(folder,file.name);
            const info=await lstat(path,{bigint:true});
            if(!info.isFile()||info.size===0n||uploading(path))continue;
            const key=info.dev+':'+info.ino;
            let row=seen.get(key);
            if(!row){
              row={name:file.name.slice(9),bytes:Number(info.size),threads:[]};
              seen.set(key,row);
              usage.items.push(row);usage.bytes+=row.bytes;
            }
            byPath.set(path,row);
          }catch{usage.partial=true;}
        }
      }catch{usage.partial=true;}
    }
  }catch(error){usage.partial=(error as NodeJS.ErrnoException).code!=='ENOENT';}
  usage.items.sort((a,b)=>b.bytes-a.bytes);
  return {usage,byPath};
}

// Keyset pages bound memory and yield between reads. Never hold a SQLite transaction across awaits.
async function records(db:DatabaseSync,byPath:Map<string,UsageUpload>,usage:UsagePart<UsageThread>){
  const tasks=new Map<string,UsageThread>();
  for(const t of db.prepare('SELECT t.id,t.title,t.seq,p.id projectId,p.name project FROM task t JOIN project p ON p.id=t.project_id').all()){
    tasks.set(String(t.id),{id:String(t.id),title:String(t.title),projectId:String(t.projectId),project:String(t.project),seq:Number(t.seq),bytes:0});
  }
  const paths=new Map<string,{path:string;upload:UsageUpload}[]>();
  for(const [path,upload] of byPath){
    const key=path.match(/[a-f0-9]{8}-[^/\\]+$/)?.[0].slice(0,9);
    if(!key)continue;
    const bucket=paths.get(key)??[];
    bucket.push({path:JSON.stringify(path).slice(1,-1),upload});paths.set(key,bucket);
  }
  const links=new Map<UsageUpload,Set<string>>();
  for(const table of ['event','subagent_event','subagent']){
    const column=table==='subagent'?'info_json':'payload_json';
    const body=table==='event'&&byPath.size?"CASE WHEN kind='user' THEN payload_json END":"NULL";
    const end=Number(db.prepare('SELECT max(rowid) id FROM '+table).get()?.id);
    const page=db.prepare('SELECT rowid AS rid,task_id,octet_length('+column+') bytes,'+body+' body FROM '+table+' WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 128');
    let cursor=0;
    while(cursor<end){
      const rows=page.all(cursor,end);
      if(!rows.length)break;
      for(const row of rows){
        cursor=Number(row.rid);
        const task=tasks.get(String(row.task_id));
        usage.bytes+=Number(row.bytes);
        if(!task)continue;
        task.bytes+=Number(row.bytes);
        if(typeof row.body!=='string')continue;
        for(const [key] of row.body.matchAll(/[a-f0-9]{8}-/g))for(const {path,upload} of paths.get(key)??[]){
          if(!row.body.includes(path))continue;
          let set=links.get(upload);
          if(!set)links.set(upload,set=new Set());
          set.add(task.id);
        }
      }
      await setImmediate();
    }
  }
  for(const [file,ids] of links)file.threads=[...ids];
  usage.items=[...tasks.values()].sort((a,b)=>b.bytes-a.bytes);
}

// data_version catches commits from the authority process. total_changes covers
// a local Store writing on the very same SQLite connection.
function revision(db:DatabaseSync) {
  return db.prepare('SELECT total_changes() AS n').get()?.n+':'+db.prepare('PRAGMA data_version').get()?.data_version;
}

export class LibraryStorage {
  private options:Options;
  private last?:StorageReport;
  private pending?:Promise<StorageReport>;
  private recordCache?:{db:DatabaseSync;revision:string;records:UsagePart<UsageThread>;links:Map<string,string[]>};
  private cleaning=false;
  private candidates=new Map<string,Awaited<ReturnType<DocumentPreviews['usage']>>>();
  constructor(options:Options){this.options=options;}

  async read(refresh=false){
    if(this.pending)return this.pending;
    if(!refresh&&this.last)return this.last;
    this.pending=this.measure().finally(()=>{this.pending=undefined;});
    return this.pending;
  }

  private async measure():Promise<StorageReport>{
    const {usage,byPath}=await uploads(this.options.uploadsDir);
    let threads=empty<UsageThread>();
    try{
      const db=this.options.db();
      if(!db)throw Error('unavailable');
      const version=revision(db);
      const cache=this.recordCache;
      if(cache?.db===db&&cache.revision===version&&usage.items.length===byPath.size&&cache.links.size===byPath.size&&[...byPath.keys()].every(path=>cache.links.has(path))){
        threads=cache.records;
        for(const [path,item] of byPath)item.threads=cache.links.get(path)!;
      }else{
        await records(db,byPath,threads);
        if(usage.items.length===byPath.size&&version===revision(db)){
          this.recordCache={db,revision:version,records:threads,links:new Map([...byPath].map(([path,item])=>[path,item.threads]))};
        }
      }
    }catch{threads.partial=true;if(byPath.size)usage.partial=true;}
    const documents=empty<UsageDocument>();
    try {
      for(const {size,name,project,title,seq} of this.options.documents()){
        documents.items.push({size,name,project,title,seq});documents.bytes+=size;
      }
      documents.items.sort((a,b)=>b.size-a.size);
    }catch{documents.partial=true;}
    const snapshot=await this.options.previews.usage();
    let bytes=snapshot.bytes;
    for(const size of this.options.temporary?.().values()??[])bytes+=size;
    const generation=randomUUID();
    this.candidates.set(generation,snapshot);
    if(this.candidates.size>8)this.candidates.delete(this.candidates.keys().next().value!);
    return this.last={measured:new Date().toISOString(),generation,records:threads,uploads:usage,documents,cache:{bytes,clearable:snapshot.clearable}};
  }

  async clear(generation:unknown){
    const snapshot=typeof generation==='string'?this.candidates.get(generation):undefined;
    if(!snapshot||this.cleaning)throw new HttpError(409,'저장 공간을 새로고침한 뒤 다시 시도하세요.');
    this.cleaning=true;
    try{
      this.candidates.clear();
      this.last=undefined;
      const {removed,failed}=await snapshot.clear();
      if(this.pending)await this.pending;
      this.last=undefined;
      return {removed,failed,skipped:Math.max(0,snapshot.clearable-removed-failed)};
    }finally{this.cleaning=false;}
  }
}
