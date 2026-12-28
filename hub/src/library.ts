import {credentialDigest} from './request-proof.ts';
import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { LibraryArchive,archiveText } from './library-archive.ts';
import { LibraryBackup, type BackupThread } from './library-backup.ts';
import { LibraryStorage } from './library-storage.ts';
import type { DocumentPreviews } from './document-previews.ts';
import type { WorkspaceLinks } from './workspace-links.ts';
import { BEING_WRITTEN, type Store } from './db.ts';
import { HttpError } from './errors.ts';

import { matchesSearch,parseSearchQuery } from '../../shared/search-query.ts';

type ThreadInfo=Omit<BackupThread,'messages'>;
const missing=()=>new HttpError(404,'선택한 백업을 다시 열어 주세요');
/** Row by row, as read: a long thread is not held whole. */
function* marked(rows:Iterable<Record<string,unknown>>){
  for(const {incomplete,...message} of rows)yield {...message,...(incomplete?{incomplete:true}:{})} as Record<string,unknown>;
}
const meta=({id,projectId,project,seq,title}:ThreadInfo)=>({id,projectId,project,seq,title});
function queryText(value:unknown) {
  if(value===undefined)return '';
  if(typeof value!=='string'||value.length>500)throw new HttpError(400,'검색어는 500자까지 입력하세요');
  return value;
}
function ids(value:unknown) {
  if(value===undefined)return undefined;
  if(!Array.isArray(value)||value.length>100||value.some(i=>typeof i!=='string'))throw new HttpError(400,'검색 조건을 확인하세요');
  return value as string[];
}

export function createLibrary(store:Store,path:string,localId:string|undefined,uploadsDir:string,previews:DocumentPreviews,links:WorkspaceLinks){
  const identity=localId?store.database.prepare('SELECT workspace_id FROM workspace_link WHERE id=?').get(localId)?.workspace_id:store.workspaceId;
  if(typeof identity!=='string')throw new HttpError(503,'개인 작업공간을 확인할 수 없습니다');
  const sourceId:string=identity;
  let reader:DatabaseSync|undefined;
  const db=()=>{
    if(!localId)return store.database;
    if(path===':memory:')throw new HttpError(503,'원본 저장소를 확인할 수 없습니다');
    if(!reader){
      const conn=new DatabaseSync(path,{readOnly:true});
      try{
        if(conn.prepare('SELECT id FROM workspace_identity').get()?.id!==sourceId)
          throw new HttpError(503,'다른 작업공간의 자료는 열 수 없습니다');
        reader=conn;
      }catch(e){conn.close();throw e;}
    }
    return reader;
  };
  const archive=new LibraryArchive(path);
  const backup=new LibraryBackup(db,dirname(path),sourceId,archive);
  const storage=new LibraryStorage({db,uploadsDir,previews,documents:()=>archive.list(),temporary:()=>links.temporaryUsage()});
  const snapshot=(id:string)=>{
    const found=backup.snapshots().find(s=>s.id===id);
    if(!found)throw missing();
    return found;
  };
  function document(id:number,copy?:string){
    if(!copy)return archive.read(id);
    const found=snapshot(copy).documents.find(d=>d.id===id);
    if(!found)throw missing();
    const {base64,...info}=found;
    const bytes=Buffer.from(base64,'base64');
    return {...info,size:bytes.length,bytes,text:archiveText(info.name,bytes)};
  }
  async function search(a:Record<string,unknown>){
    const query=queryText(a.query),projectIds=ids(a.projectIds),taskIds=ids(a.taskIds);
    const copy=typeof a.backup==='string'?a.backup:'';
    if(!copy)return {documents:await archive.search({query,projectIds,taskIds}),threads:[]};
    const data=snapshot(copy),terms=parseSearchQuery(query);
    const selected=(p:string,t:string)=>(!projectIds?.length||projectIds.includes(p))&&(!taskIds?.length||taskIds.includes(t));
    const documents=data.documents.flatMap(({base64,...info})=>{
      if(!selected(info.projectId,info.task))return [];
      const bytes=Buffer.from(base64,'base64');
      return !terms.length||matchesSearch(terms,info.name+'\n'+(archiveText(info.name,bytes)??''))?[{...info,size:bytes.length}]:[];
    });
    const threads=data.threads.filter(t=>selected(t.projectId,t.id)&&(!terms.length||matchesSearch(terms,t.title)||t.messages.some(m=>matchesSearch(terms,m.text)))).map(meta);
    return {documents,threads};
  }
  const tasks='SELECT t.id,t.title,t.seq,p.id AS projectId,p.name AS project,p.root_path FROM task t JOIN project p ON t.project_id=p.id';
  async function save(id:string){
    const item=await previews.archiveSource(id,'local');
    const href=item.approvedPath??item.href;
    if(item.source&&item.source!==localId){
      const linkId=item.source;
      const workspace=()=>store.database.prepare('SELECT workspace_id FROM workspace_link WHERE id=?').get(linkId)?.workspace_id;
      const source=workspace();
      const result=await links.read(linkId,'/state');
      const task=result.status===200&&result.body?.tasks?.find((t:{id:string})=>t.id===item.task);
      if(typeof source!=='string'||!task)throw new HttpError(403,'공유 문서를 읽을 수 없습니다');
      await links.previewFile(linkId,item.task,item.href.split('/').map(encodeURIComponent).join('/'),undefined,async response=>{
        if(!item.bytes.equals(Buffer.from(await response.arrayBuffer())))throw new HttpError(409,'공유 문서가 변경됐습니다. 다시 열어 주세요');
        return '';
      },item.approvedPath);
      if(workspace()!==source)throw new HttpError(403,'공유 연결이 변경되었습니다');
      return archive.save({...item,href,source,projectId:task.project_id,project:task.project_name,seq:task.seq,title:task.title});
    }
    const task=db().prepare(tasks+' WHERE t.id=?').get(item.task) as unknown as ThreadInfo & {root_path:string};
    if(!task)throw new HttpError(404,'문서의 원본 작업을 찾을 수 없습니다');
    return archive.save({...item,href,source:sourceId,projectId:task.projectId,project:task.project,seq:task.seq,title:task.title});
  }
  function thread(target:string,copy?:string){
    const match=/^@(.+)#(\d+)$/.exec(target);
    if(!copy){
      const rows=db().prepare(tasks+(match?' WHERE p.name=? AND t.seq=?':' WHERE t.id=?')).all(...(match?[match[1],Number(match[2])]:[target])) as unknown as ThreadInfo[];
      if(rows.length>1)throw new HttpError(409,'같은 이름의 작업이 여러 개입니다. 작업 ID를 지정하세요');
      if(rows.length){
        const messages=marked(db().prepare("SELECT id,ts,kind AS role,json_extract(payload_json,'$.text') AS text,"+BEING_WRITTEN+" AS incomplete FROM event e WHERE task_id=? AND kind IN ('user','assistant') AND json_valid(payload_json) AND json_type(payload_json,'$.text')='text' ORDER BY id")
          .iterate(rows[0].id));
        return {thread:{...meta(rows[0]),messages},backup:null};
      }
    }
    const copies=copy?[snapshot(copy)]:backup.snapshots();
    const found=copies.flatMap(s=>s.threads.filter(t=>match?t.project===match[1]&&t.seq===Number(match[2]):t.id===target).map(t=>({thread:t,backup:s.id,date:s.createdAt})));
    if(!found.length)throw new HttpError(404,'현재 대화와 열어 둔 백업에서 찾지 못했습니다');
    if(found.length>1)throw new HttpError(409,'백업과 작업 ID를 지정하세요');
    return found[0];
  }
  function authorize(token:unknown){
    if(typeof token!=='string'||!/^[\w-]{43}$/.test(token)||
      !db().prepare('SELECT 1 FROM request_identity i JOIN session s ON s.id=i.session_id JOIN task t ON t.id=s.task_id WHERE i.digest=?').get(credentialDigest(token)))
      throw new HttpError(403,'개인 허브의 유효한 세션이 필요합니다');
  }
  return {archive,backup,storage,save,search,document,thread,authorize,
    close(){backup.close();reader?.close();archive.close();}};
}
export type Library=ReturnType<typeof createLibrary>;
