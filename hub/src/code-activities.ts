import {normalizeCodePaths,scratchEdit} from './code-activity-location.ts';
import {realpathSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {realpath,stat} from 'node:fs/promises';
import {basename,dirname,isAbsolute,relative,resolve,sep} from 'node:path';
import type {Hub} from './hub.ts';
import type {HubToRunner,RunnerToHub} from '../../shared/protocol.ts';
import {codeIntent,onlyLooks,workFolder} from './code-activity-evidence.ts';
import {nestedCodeRoot,nestedRepository,storedCodeContext,taskCodeRoot,registeredWorktrees,resolveRegisteredWorktree} from './code-context.ts';
import {validCodeFact,type CodeFact,type CodeReceipt,type CodeOpeningPlan} from '../../shared/code-activity.ts';
import {changedSince,commitCommand,madeCommit,type CommitRun} from './code-reflog.ts';
import {HttpError,retryableStatus} from './errors.ts';
const exec=promisify(execFile);
async function git(cwd:string,...args:string[]){return (await exec('git',['--no-optional-locks','-c','core.fsmonitor=false','-C',cwd,...args],{timeout:5000,maxBuffer:1024*1024,env:{...Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('GIT_'))),GIT_TERMINAL_PROMPT:'0',LC_ALL:'C'}})).stdout.trim();}
const inside=(root:string,path:string)=>{const p=relative(root,path);return !p||p!=='..'&&!p.startsWith('..'+sep)&&!isAbsolute(p);};
async function identity(path:string){const s=await stat(path);return [await realpath(path),s.dev,s.ino,s.birthtimeMs];}
export interface ActivityTarget {root:string;repo?:string;checkout:string;kind:'edit'|'commit'|'pr';paths?:string[];commit?:string;pr?:string;prRepositories?:string[];git:boolean;choices?:ActivityTarget[];/** Some folders of the same work are gone. */omitted?:true}
async function targetIdentity(root:string){
 const repo=await git(root,'rev-parse','--path-format=absolute','--git-common-dir');
 const admin=await git(root,'rev-parse','--absolute-git-dir');
 return {repo:JSON.stringify(await identity(repo)),checkout:JSON.stringify(await identity(admin))};
}
/** The same, or nothing where there is no repository. */
const repositoryIdentity=(root:string)=>targetIdentity(root).catch(error=>{
 if(/not a git repository/.test(String((error as {stderr?:string}).stderr??'')))return undefined;
 throw error;
});
type Location=NonNullable<CodeFact['observed']>;
/** The task's folder or a repository in it that still holds the history of a checkout that is gone. */
async function survivingRepository(original:string,repo:string){
 const ids=await repositoryIdentity(original);
 if(ids?.repo===repo)return {root:original,...ids};
 const common=String(JSON.parse(repo)[0]),home=dirname(common);
 if(basename(common)!=='.git'||!await nestedCodeRoot(original,home))return;
 const nested=await targetIdentity(home);
 if(nested.repo===repo)return {root:home,...nested};
}
/** What to say when a folder worked in is no longer there. A linked worktree has a Git folder of its own. */
async function missingFolder(locations:Location[]){
 for(const {root,repo,checkout} of locations){
  if(!repo||await stat(root).then(()=>true,error=>!['ENOENT','ENOTDIR'].includes(error.code)))continue;
  return new Error(checkout===repo?'작업하던 저장소 폴더가 삭제되었거나 옮겨졌습니다':'작업하던 워크트리가 정리되었습니다');
 }
}
async function targetAtWorkspace(hub:Hub,task:string,fact:CodeFact,shared:boolean):Promise<ActivityTarget>{
 const workspace=taskCodeRoot(hub,task,shared),original=await realpath(workspace);
 let worktrees:Awaited<ReturnType<typeof registeredWorktrees>>=[];
 try{worktrees=await registeredWorktrees(original);}catch(error){if(!/not a git repository/.test(String((error as {stderr?:string}).stderr??'')))throw error;}
 const normalized=normalizeCodePaths(fact.kind==='edit'?fact.paths??[]:[fact.cwd],[original,...worktrees.map(tree=>tree.path)],{path:workspace,root:original});
 fact={...fact,...(fact.kind==='edit'?{paths:normalized}:{cwd:normalized[0]})};
 let root=original,omitted:{omitted?:true}={};
 if(fact.kind==='edit'&&fact.locations){
  const {locations,paths}=fact,gone=new Set<Location>();
  for(const location of locations)if(await missingFolder([location]))gone.add(location);
  if(gone.size===locations.length)throw await missingFolder(locations)??new Error('작업 폴더의 원래 식별자를 확인하지 못했습니다');
  if(gone.size){
   const owner=(path:string)=>locations.filter(location=>inside(location.root,path)).sort((a,b)=>b.root.length-a.root.length)[0];
   fact={...fact,locations:locations.filter(location=>!gone.has(location)),paths:paths?.filter(path=>!gone.has(owner(path)))};
   omitted={omitted:true};
  }
 }
 const candidates=fact.kind==='edit'?fact.paths??[]:[fact.cwd];
 if(!candidates.length)throw new Error('수정 파일 경로를 확인하지 못했습니다');
 const known=[...fact.locations??[],...fact.observed?[fact.observed]:[]];
 // A repository made here after the work was recorded is not where it happened.
 const recorded=async(root:string)=>{if(!known.length)return true;const {checkout}=await targetIdentity(root);return known.some(location=>location.checkout===checkout);};
 const repositories=new Map<string,Promise<string|undefined>>();
 const nestedAt=(base:string,path:string)=>{
  const folder=fact.kind==='edit'?dirname(path):path,key=base+'\0'+folder;let value=repositories.get(key);
  if(!value){value=nestedRepository(base,folder,recorded);repositories.set(key,value);}
  return value;
 };
 const roots=new Set<string>(),resolved=new Map<string,Promise<string>>();
 const resolveTree=(path:string)=>{let value=resolved.get(path);if(!value){value=resolveRegisteredWorktree(original,path);resolved.set(path,value);}return value;};
 for(const path of candidates){
  const nested=worktrees.filter(w=>w.path!==original&&inside(original,w.path)&&inside(w.path,path)).sort((a,b)=>b.path.length-a.path.length)[0];
  if(nested){
   const tree=await resolveTree(nested.path).catch(()=>undefined);
   roots.add(await nestedAt(tree??original,path)??tree??await resolveTree(nested.path));continue;
  }
  if(inside(original,path)){roots.add(await nestedAt(original,path)??original);continue;}
  const w=worktrees.filter(w=>inside(w.path,path)).sort((a,b)=>b.path.length-a.path.length)[0];
  if(!w)throw new Error('이 작업의 저장소 밖에서 수행한 작업입니다');
  // A deleted worktree stays registered, and anything may be in its place.
  const tree=await resolveTree(w.path);
  roots.add(await nestedAt(tree,path)??tree);
 }
 if(roots.size!==1){
  const ordered=[...roots].sort((a,b)=>b.length-a.length);
  const choices=await Promise.all(ordered.map(root=>validatedTarget(hub,task,{...fact,paths:fact.paths?.filter(path=>ordered.find(candidate=>inside(candidate,path))===root)},shared)));
  const ids=await repositoryIdentity(original);
  return {root:original,...ids,checkout:ids?.checkout??JSON.stringify(await identity(original)),kind:'edit',git:!!ids,choices,...omitted};
 }
 root=[...roots][0];
 let ids:Awaited<ReturnType<typeof targetIdentity>>|undefined;
 try{ids=await targetIdentity(root);}catch(error){if(worktrees.length||!/not a git repository/.test(String((error as {stderr?:string}).stderr??'')))throw error;}
 const checkout=ids?.checkout??JSON.stringify(await identity(root));
 const observed=fact.locations?.find(location=>location.checkout===checkout&&(!location.repo||inside(location.root,root)))??fact.observed;
 if(fact.locations&&!observed)throw new Error('작업 폴더의 원래 식별자를 확인하지 못했습니다');
 if(observed&&(observed.repo!==ids?.repo||observed.checkout!==checkout))throw new Error('마지막 작업 이후 저장소 또는 작업 폴더가 바뀌었습니다');
 const result:ActivityTarget={root,...ids,checkout,git:!!ids,kind:fact.kind as ActivityTarget['kind'],...omitted};
 if(fact.kind==='edit'){
  result.paths=[...new Set(fact.paths!.map(p=>relative(root,p)))];
  for(const p of result.paths){if(!p||!inside(root,resolve(root,p))||p.split(sep).some(x=>x.toLowerCase()==='.git'))throw new Error('작업 폴더 안의 파일만 열 수 있습니다');}
 }else if(fact.kind==='commit'){
  if(!ids||!fact.commit)throw new Error('커밋 저장소를 확인하지 못했습니다');
  result.commit=await git(root,'rev-parse','--verify',fact.commit+'^{commit}');
 }else if(fact.kind==='pr'){
  if(!fact.pr||!ids)throw new Error('PR 저장소를 확인하지 못했습니다');
  const repo=/github\.com\/([^/]+\/[^/]+)\/pull\//.exec(fact.pr)?.[1];
  const remotes=await git(root,'config','--get-regexp','^remote\\..*\\.url$').catch(()=> '');
  const slugs=Array.from(remotes.matchAll(/(?:github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?(?=\s|$)/g),m=>m[1]);
  if(!repo||!slugs.length)throw new Error('PR과 작업 저장소의 연결을 확인하지 못했습니다');
  result.pr=fact.pr;result.prRepositories=[...new Set(slugs)];
 }
 return result;
}
export async function validatedTarget(hub:Hub,task:string,fact:CodeFact,shared:boolean):Promise<ActivityTarget>{
 try{return await targetAtWorkspace(hub,task,fact,shared);}catch(error){
  const missing=fact.observed&&await missingFolder([fact.observed]);
  if(!['commit','pr'].includes(fact.kind)||!fact.observed?.repo)throw missing??error;
  if(fact.kind==='commit'&&(!fact.commit||!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(fact.commit)))throw missing??error;
  const kept=await survivingRepository(await realpath(taskCodeRoot(hub,task,shared)),fact.observed.repo);
  if(!kept)throw missing??error;
  if(fact.kind==='pr')return targetAtWorkspace(hub,task,{...fact,cwd:kept.root,observed:undefined},shared);
  return {...kept,git:true,kind:'commit',commit:await git(kept.root,'rev-parse','--verify',fact.commit+'^{commit}')};
 }
}
interface Row {id:number;visible:number;task:string;session:string;epoch:string;seq:number;operation:string;fact:string;target:string|null;error:string|null;evidence:'native'|'reported'}
/** Work inferred from this thread's own commands rather than a collected receipt. */
interface RecentWork {worktree:string;order:number;settled:boolean;guessed?:boolean;commitFound?:boolean;commit?:string;paths?:string[]}
interface Handle extends Pick<CodeOpeningPlan,'notice'|'evidence'> {task:string;owner:string;target:ActivityTarget;created:number;expires:number;paths?:string[];partial?:boolean}
const instances=new WeakMap<object,CodeActivities>();
export function codeActivities(hub:Hub){let store=instances.get(hub);if(!store){store=new CodeActivities(hub);instances.set(hub,store);}return store;}
export function disposeCodeActivities(hub:Hub){instances.get(hub)?.dispose();}
export class CodeActivities {
 private closed=false;
 private retryTimers=new Map<number,ReturnType<typeof setTimeout>>();
 private probe:typeof validatedTarget;
 dispose(){this.closed=true;this.handles.clear();for(const timer of this.retryTimers.values())clearTimeout(timer);this.retryTimers.clear();}
 private hub:Hub;
 private handles=new Map<string,Handle>();
 private validation=new Map<number,Promise<void>>();
 constructor(hub:Hub,probe:typeof validatedTarget=validatedTarget){this.hub=hub;this.probe=probe;hub.store.database.exec(`
  CREATE TABLE IF NOT EXISTS code_activity_frontier(session TEXT REFERENCES session(id) ON DELETE CASCADE,epoch TEXT,ack INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(session,epoch));
  CREATE TABLE IF NOT EXISTS code_activity(id INTEGER PRIMARY KEY,task TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,session TEXT NOT NULL,epoch TEXT NOT NULL,seq INTEGER NOT NULL,operation TEXT NOT NULL,fact TEXT NOT NULL,target TEXT,error TEXT,visible INTEGER NOT NULL DEFAULT 0,updated INTEGER NOT NULL DEFAULT 0,evidence TEXT NOT NULL DEFAULT 'native',UNIQUE(session,epoch,seq));
  CREATE TABLE IF NOT EXISTS code_activity_epoch(session TEXT PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE,active TEXT NOT NULL);
  INSERT OR IGNORE INTO code_activity_epoch SELECT session,epoch FROM code_activity_frontier WHERE epoch!='reported';
  CREATE TABLE IF NOT EXISTS code_activity_epoch_check(session TEXT REFERENCES session(id) ON DELETE CASCADE,epoch TEXT,previous TEXT NOT NULL,challenge TEXT NOT NULL,PRIMARY KEY(session,epoch));
  CREATE TABLE IF NOT EXISTS code_activity_clock(id INTEGER PRIMARY KEY CHECK(id=1),n INTEGER NOT NULL);
  INSERT OR IGNORE INTO code_activity_clock VALUES(1,0);
  CREATE TABLE IF NOT EXISTS code_activity_loss(session TEXT PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE,task TEXT REFERENCES task(id) ON DELETE CASCADE);
  CREATE TABLE IF NOT EXISTS code_report(session TEXT REFERENCES session(id) ON DELETE CASCADE,id TEXT,digest TEXT,PRIMARY KEY(session,id));
  CREATE TABLE IF NOT EXISTS code_activity_paths(task TEXT REFERENCES task(id) ON DELETE CASCADE,checkout TEXT,path TEXT,at INTEGER,PRIMARY KEY(task,checkout,path));
  CREATE TABLE IF NOT EXISTS code_activity_partial(task TEXT PRIMARY KEY REFERENCES task(id) ON DELETE CASCADE);
  INSERT OR IGNORE INTO code_activity_partial SELECT DISTINCT task FROM code_activity WHERE json_extract(fact,'$.kind')='unknown';
  INSERT OR IGNORE INTO code_activity_partial SELECT task FROM code_activity_loss WHERE task IS NOT NULL;
  INSERT OR IGNORE INTO code_activity_partial SELECT DISTINCT task FROM code_activity_paths WHERE path NOT LIKE '/%';
  CREATE INDEX IF NOT EXISTS code_activity_task ON code_activity(task,id DESC);
  CREATE TABLE IF NOT EXISTS code_activity_validation(activity INTEGER PRIMARY KEY REFERENCES code_activity(id) ON DELETE CASCADE,failures INTEGER NOT NULL,retry_at INTEGER);
 `);
 const legacy=hub.store.database.prepare("SELECT DISTINCT task FROM code_activity_paths WHERE path NOT LIKE '/%'").all();
 for(const {task} of legacy){
  for(const row of hub.store.database.prepare('SELECT * FROM code_activity WHERE task=? AND visible>0').all(task) as unknown as Row[]){
   this.rememberObservedPaths(row);
   if(row.target)this.rememberPaths(row.task,JSON.parse(row.target),row.visible);
  }
 }
 // Verdicts that another version, or a folder that came back, can change. Opening checks them again.
 const outdated="target IS NULL AND error IN ('마지막 작업 이후 저장소 또는 작업 폴더가 바뀌었습니다','작업 폴더의 원래 식별자를 확인하지 못했습니다','이 작업의 저장소 밖에서 수행한 작업입니다','등록된 worktree가 사라졌거나 저장소가 변경됐습니다','작업하던 워크트리가 정리되었습니다','작업하던 저장소 폴더가 삭제되었거나 옮겨졌습니다')";
 hub.store.database.exec(`DELETE FROM code_activity_validation WHERE activity IN (SELECT id FROM code_activity WHERE ${outdated})`);
 hub.store.database.exec(`UPDATE code_activity SET error=NULL WHERE ${outdated}`);
 for(const row of hub.store.database.prepare('SELECT activity,retry_at FROM code_activity_validation WHERE retry_at IS NOT NULL ORDER BY retry_at LIMIT 32').all())this.scheduleRetry(Number(row.activity),Number(row.retry_at));
 }
 private markPartial(task:string){this.hub.store.database.prepare('INSERT OR IGNORE INTO code_activity_partial VALUES(?)').run(task);}
 accept(session:string,receipt:CodeReceipt){
  const db=this.hub.store.database,s=this.hub.store.getSession(session);if(!s)return 0;
  if(receipt.epoch!=='reported'){
   const native=db.prepare('SELECT active FROM code_activity_epoch WHERE session=?').get(session);
   if(native&&native.active!==receipt.epoch){
    if(db.prepare('SELECT 1 FROM code_activity_frontier WHERE session=? AND epoch=?').get(session,receipt.epoch))return receipt.seq;
    db.prepare('INSERT OR IGNORE INTO code_activity_epoch_check VALUES(?,?,?,?)').run(session,receipt.epoch,native.active,randomUUID());
    return 0;
   }
   db.prepare('INSERT OR IGNORE INTO code_activity_epoch VALUES(?,?)').run(session,receipt.epoch);
  }
  db.prepare('INSERT OR IGNORE INTO code_activity_frontier(session,epoch) VALUES(?,?)').run(session,receipt.epoch);
  let ack=Number(db.prepare('SELECT ack FROM code_activity_frontier WHERE session=? AND epoch=?').get(session,receipt.epoch)!.ack);
  if(receipt.seq<=ack)return ack;
  if(receipt.epoch!=='reported'&&this.hub.store.latestSession(s.task_id)?.id!==session){
   db.prepare('INSERT OR IGNORE INTO code_activity_loss VALUES(?,?)').run(session,s.task_id);this.markPartial(s.task_id);
   db.prepare('UPDATE code_activity_frontier SET ack=max(ack,?) WHERE session=? AND epoch=?').run(receipt.seq,session,receipt.epoch);
   return receipt.seq;
  }
  const released:Row[]=[];
  // Receipt ID, not arrival time, orders validation. A gap cannot promote a later receipt.
  db.prepare('INSERT OR IGNORE INTO code_activity(task,session,epoch,seq,operation,fact) VALUES(?,?,?,?,?,?)').run(s.task_id,session,receipt.epoch,receipt.seq,receipt.operation,JSON.stringify(receipt.fact));
  while(db.prepare('SELECT 1 FROM code_activity WHERE session=? AND epoch=? AND seq=?').get(session,receipt.epoch,ack+1)){
   ack++;db.prepare('UPDATE code_activity_clock SET n=n+1 WHERE id=1').run();
   db.prepare('UPDATE code_activity SET visible=(SELECT n FROM code_activity_clock WHERE id=1),updated=(SELECT n FROM code_activity_clock WHERE id=1) WHERE session=? AND epoch=? AND seq=?').run(session,receipt.epoch,ack);
   const row=db.prepare('SELECT * FROM code_activity WHERE session=? AND epoch=? AND seq=?').get(session,receipt.epoch,ack) as unknown as Row;
   released.push(row);this.rememberObservedPaths(row);if((JSON.parse(row.fact) as CodeFact).kind==='unknown')this.markPartial(row.task);
  }
  db.prepare('UPDATE code_activity_frontier SET ack=? WHERE session=? AND epoch=?').run(ack,session,receipt.epoch);
  db.prepare("DELETE FROM code_activity AS start WHERE start.task=? AND json_extract(start.fact,'$.kind')='running' AND start.visible>0 AND EXISTS (SELECT 1 FROM code_activity done WHERE done.session=start.session AND done.epoch=start.epoch AND done.visible>0 AND done.operation='done:'||substr(start.operation,7))").run(s.task_id);
  for(const row of released){
   if(['edit','commit','pr'].includes((JSON.parse(row.fact) as CodeFact).kind))this.hub.afterCommit(()=>{void this.validate(row,true);});
  }
  const removed=db.prepare("DELETE FROM code_activity WHERE task=? AND visible>0 AND id NOT IN (SELECT id FROM code_activity WHERE task=? ORDER BY visible DESC LIMIT 100) AND id NOT IN (SELECT id FROM code_activity WHERE task=? AND json_extract(fact,'$.kind') IN ('edit','commit','pr') ORDER BY visible DESC LIMIT 1) AND id NOT IN (SELECT id FROM code_activity WHERE task=? AND visible>0 AND json_extract(fact,'$.kind')='unknown' ORDER BY visible DESC LIMIT 1) AND json_extract(fact,'$.kind')!='running' RETURNING fact,target").all(s.task_id,s.task_id,s.task_id,s.task_id);
  for(const row of removed){const fact=JSON.parse(String(row.fact)) as CodeFact;if(fact.kind==='edit'&&!row.target&&!fact.observed&&!fact.locations?.length)this.markPartial(s.task_id);}
  return ack;
 }
 epochChallenge(session:string,epoch:string):Extract<HubToRunner,{type:'code_activity_epoch_check'}>|undefined {
  const row=this.hub.store.database.prepare('SELECT c.* FROM code_activity_epoch_check c JOIN code_activity_epoch e ON e.session=c.session AND e.active=c.previous WHERE c.session=? AND c.epoch=?').get(session,epoch);
  return row?{type:'code_activity_epoch_check',sessionId:session,previousEpoch:String(row.previous),epoch,challenge:String(row.challenge)}:undefined;
 }
 confirmEpoch(response:Extract<RunnerToHub,{type:'code_activity_epoch_confirm'}>):number|undefined {
  return this.hub.atomic(()=>{
   const db=this.hub.store.database,{sessionId:session,epoch,previousEpoch,challenge,seq}=response;
   const active=db.prepare('SELECT active FROM code_activity_epoch WHERE session=?').get(session)?.active;
   if(active===epoch)return Number(db.prepare('SELECT ack FROM code_activity_frontier WHERE session=? AND epoch=?').get(session,epoch)?.ack??0);
   const pending=this.epochChallenge(session,epoch),owner=this.hub.store.getSession(session);
   if(!owner||!pending||pending.challenge!==challenge||pending.previousEpoch!==previousEpoch||active!==previousEpoch)return;
   db.prepare('UPDATE code_activity_epoch SET active=? WHERE session=?').run(epoch,session);
   db.prepare('INSERT INTO code_activity_frontier(session,epoch,ack) VALUES(?,?,?)').run(session,epoch,seq);
   db.prepare('DELETE FROM code_activity_epoch_check WHERE session=?').run(session);
   db.prepare("DELETE FROM code_activity WHERE session=? AND (visible=0 OR json_extract(fact,'$.kind')='running')").run(session);
   db.prepare('UPDATE code_activity_clock SET n=n+1 WHERE id=1').run();
   db.prepare("INSERT INTO code_activity(task,session,epoch,seq,operation,fact,visible,updated) VALUES(?,?,?,0,?,?,(SELECT n FROM code_activity_clock WHERE id=1),(SELECT n FROM code_activity_clock WHERE id=1))").run(owner.task_id,session,epoch,'epoch:'+challenge,JSON.stringify({kind:'unknown',cwd:owner.cwd??'/'}));
   db.prepare('DELETE FROM code_activity_loss WHERE session=?').run(session);this.markPartial(owner.task_id);
   return seq;
  });
 }
 revision(task:string){return String(this.hub.store.database.prepare('SELECT max(updated) id FROM code_activity WHERE task=?').get(task)?.id??0);}
 async report(task:string,session:string,args:Record<string,unknown>,authorize:()=>void,shared=false){
  const allowed=new Set(['section','action','session_id','task_id','report_version','operation_id','expected_activity_revision','worktree','kind','paths','commit','pr','resolves_operation_ids']);
  if(Object.keys(args).some(k=>!allowed.has(k))||args.report_version!==1||typeof args.operation_id!=='string'||!args.operation_id||args.operation_id.length>512||typeof args.expected_activity_revision!=='string')throw new HttpError(400,'올바른 작업 보고 형식이 필요합니다');
  if(args.resolves_operation_ids!==undefined&&(!Array.isArray(args.resolves_operation_ids)||args.resolves_operation_ids.some(id=>typeof id!=='string')||args.resolves_operation_ids.length>32))throw new HttpError(400,'올바른 작업 식별자가 필요합니다');
  const operationId=args.operation_id as string;
  const cwd=args.worktree??taskCodeRoot(this.hub,task,shared);
  const fact={kind:args.kind==='no-code-change'?'read':args.kind,cwd,paths:args.paths,commit:args.commit,pr:args.pr};
  if(!validCodeFact(fact)||!['edit','commit','pr','read'].includes(fact.kind))throw new HttpError(400,'올바른 작업 결과가 필요합니다');
  const target=fact.kind==='read'?undefined:await validatedTarget(this.hub,task,fact,shared);
  authorize();
  return this.hub.atomic(()=>{
  const db=this.hub.store.database;
  const digest=createHash('sha256').update(JSON.stringify([fact,args.resolves_operation_ids??[]])).digest('hex');
  const existing=db.prepare('SELECT digest FROM code_report WHERE session=? AND id=?').get(session,operationId);
  if(existing){if(existing.digest!==digest)throw new HttpError(409,'같은 작업 ID의 내용을 바꿀 수 없습니다');return {activity_revision:this.revision(task)};}
  if(args.expected_activity_revision!==this.revision(task))throw new HttpError(409,'최근 작업이 바뀌었습니다. 다시 조회해 주세요');
  const resolves=args.resolves_operation_ids as string[]|undefined;
  if(resolves?.length){
   if(resolves.length!==1)throw new HttpError(400,'한 번에 완료 작업 하나만 보완할 수 있습니다');
   const row=db.prepare('SELECT id,fact,visible FROM code_activity WHERE task=? AND session=? AND operation=? ORDER BY visible DESC LIMIT 1').get(task,session,resolves[0]);
   if(!row||JSON.parse(String(row.fact)).kind!=='unknown')throw new HttpError(409,'보완할 미확인 완료 작업을 찾지 못했습니다');
   db.prepare('UPDATE code_activity_clock SET n=n+1 WHERE id=1').run();
   db.prepare("UPDATE code_activity SET fact=?,target=?,error=NULL,evidence='reported',updated=(SELECT n FROM code_activity_clock WHERE id=1) WHERE id=?").run(JSON.stringify(fact),target?JSON.stringify(target):null,row.id);
   if(target)this.rememberPaths(task,target,Number(row.visible));
   db.prepare('INSERT INTO code_report VALUES(?,?,?)').run(session,operationId,digest);
   return {activity_revision:this.revision(task)};
  }
  const epoch='reported',seq=Number(db.prepare('SELECT ack FROM code_activity_frontier WHERE session=? AND epoch=?').get(session,epoch)?.ack??0)+1;
  this.accept(session,{version:1,epoch,seq,operation:'report:'+args.operation_id,fact});
  db.prepare("UPDATE code_activity SET evidence='reported',target=? WHERE session=? AND epoch=? AND seq=?").run(target?JSON.stringify(target):null,session,epoch,seq);
  if(target){const row=db.prepare('SELECT id,visible FROM code_activity WHERE session=? AND epoch=? AND seq=?').get(session,epoch,seq);if(row)this.rememberPaths(task,target,Number(row.visible));}
  db.prepare('INSERT INTO code_report VALUES(?,?,?)').run(session,operationId,digest);
  return {activity_revision:this.revision(task)};
  });
 }
 private rows(task:string){
  const db=this.hub.store.database;
  const rows=db.prepare(`SELECT a.* FROM code_activity a JOIN code_activity_frontier f ON a.session=f.session AND a.epoch=f.epoch WHERE a.task=? AND a.seq<=f.ack ORDER BY a.visible DESC LIMIT 100`).all(task) as unknown as Row[];
  const last=db.prepare("SELECT * FROM code_activity WHERE task=? AND visible>0 AND json_extract(fact,'$.kind') IN ('edit','commit','pr') ORDER BY visible DESC LIMIT 1").get(task) as unknown as Row|undefined;
  if(last&&!rows.some(row=>row.id===last.id))rows.push(last);
  const barrier=db.prepare("SELECT * FROM code_activity WHERE task=? AND visible>0 AND json_extract(fact,'$.kind')='unknown' ORDER BY visible DESC LIMIT 1").get(task) as unknown as Row|undefined;
  if(barrier&&!rows.some(row=>row.id===barrier.id))rows.push(barrier);
  return rows.sort((a,b)=>b.visible-a.visible);
 }

 private rememberObservedPaths(row:Row){
  const fact=JSON.parse(row.fact) as CodeFact;
  if(fact.kind!=='edit')return;
  let locations=(fact.locations??(fact.observed?[fact.observed]:[])).slice();
  if(!locations.length)return;
  let normalized:string[];
  try{
   const workspace=taskCodeRoot(this.hub,row.task,true),root=realpathSync(workspace);
   locations=locations.map(location=>({...location,root:realpathSync(location.root)})).sort((a,b)=>b.root.length-a.root.length);
   normalized=normalizeCodePaths(fact.paths??[],[root,...locations.map(location=>location.root)],{path:workspace,root});
  }catch{this.markPartial(row.task);return;}
  let remembered=0;
  for(const location of locations){
   const paths=normalized.filter(path=>locations.find(candidate=>inside(candidate.root,path))===location).map(path=>relative(location.root,path));
   if(paths.some(path=>!path||path.split(sep).some(part=>part.toLowerCase()==='.git'||part==='..')))continue;
   this.rememberPaths(row.task,{...location,git:!!location.repo,kind:'edit',paths},row.visible);remembered+=paths.length;
  }
  if(remembered!==normalized.length)this.markPartial(row.task);
 }

 private withWorkingFiles(task:string,target:ActivityTarget){
  if(target.kind!=='edit')return;
  for(const location of target.choices??[target]){
   const paths=new Set(location.paths);
   for(const row of this.hub.store.database.prepare("SELECT path FROM code_activity_paths WHERE task=? AND checkout=? AND path LIKE '/%' ORDER BY at DESC").all(task,location.checkout)){
    const path=String(row.path);if(inside(location.root,path))paths.add(relative(location.root,path));
   }
   if(paths.size>1000)this.markPartial(task);
   location.paths=[...paths].slice(0,1000);
  }
 }
 private rememberPaths(task:string,target:ActivityTarget,at:number){
  if(target.kind!=='edit')return;
  const db=this.hub.store.database;
  for(const location of target.choices??[target]){
   for(const path of location.paths??[])db.prepare('INSERT INTO code_activity_paths VALUES(?,?,?,?) ON CONFLICT(task,checkout,path) DO UPDATE SET at=max(at,excluded.at)').run(task,location.checkout,resolve(location.root,path),at);
   const trimmed=db.prepare("DELETE FROM code_activity_paths WHERE task=? AND checkout=? AND path LIKE '/%' AND path NOT IN (SELECT path FROM code_activity_paths WHERE task=? AND checkout=? AND path LIKE '/%' ORDER BY at DESC LIMIT 1000)").run(task,location.checkout,task,location.checkout);
   if(trimmed.changes)this.markPartial(task);
  }
 }
 private scheduleRetry(id:number,at:number){
  if(this.closed||this.retryTimers.has(id)||this.retryTimers.size>=32)return;
  const timer=setTimeout(()=>{
   this.retryTimers.delete(id);if(this.closed)return;
   const row=this.hub.store.database.prepare('SELECT * FROM code_activity WHERE id=?').get(id) as unknown as Row|undefined;
   if(row)void this.validate(row,true);
  },Math.max(0,at-Date.now()));
  timer.unref();this.retryTimers.set(id,timer);
 }
 private async validate(row:Row,shared:boolean,retry=false){
  if(this.closed)return;
  const db=this.hub.store.database;
  if(retry){
   await this.validation.get(row.id);
   if(this.closed)return;
   if(db.prepare('SELECT error FROM code_activity WHERE id=?').get(row.id)?.error){
    clearTimeout(this.retryTimers.get(row.id));this.retryTimers.delete(row.id);
    db.prepare('DELETE FROM code_activity_validation WHERE activity=?').run(row.id);
    db.prepare('UPDATE code_activity SET error=NULL WHERE id=?').run(row.id);row.error=null;
   }
  }
  const fresh=db.prepare('SELECT target,error FROM code_activity WHERE id=?').get(row.id);
  if(!fresh)return;
  row.target=String(fresh.target??'')||null;row.error=String(fresh.error??'')||null;
  if(row.target)return;
  const state=db.prepare('SELECT failures,retry_at FROM code_activity_validation WHERE activity=?').get(row.id);
  if(row.error&&(state?.retry_at===null||!state))return;
  if(state?.retry_at!==undefined&&state.retry_at!==null&&Number(state.retry_at)>Date.now()){
   this.scheduleRetry(row.id,Number(state.retry_at));return;
  }
  while(this.validation.size>=32&&!this.validation.has(row.id)){await Promise.race(this.validation.values());if(this.closed)return;}
  let pending=this.validation.get(row.id);
  if(!pending){pending=(async()=>{
   try{
    const target=await this.probe(this.hub,row.task,JSON.parse(row.fact),shared);if(this.closed)return;
    if(!db.prepare('UPDATE code_activity SET target=?,error=NULL WHERE id=? AND fact=?').run(JSON.stringify(target),row.id,row.fact).changes)return;
    row.target=JSON.stringify(target);row.error=null;
    db.prepare('DELETE FROM code_activity_validation WHERE activity=?').run(row.id);
    this.rememberPaths(row.task,target,row.visible);
   }catch(error){
    if(this.closed)return;
    const cause=error as {code?:string;status?:number;killed?:boolean};
    const transient=cause.killed||['ETIMEDOUT','EAGAIN','EBUSY','ECONNRESET','ENETUNREACH','EAI_AGAIN'].includes(cause.code??'')||typeof cause.status==='number'&&retryableStatus(cause.status);
    const failures=Number(db.prepare('SELECT failures FROM code_activity_validation WHERE activity=?').get(row.id)?.failures??0)+1;
    const delay=[1000,3000,10000][failures-1];
    const retryAt=transient&&delay!==undefined?Date.now()+delay:null;
    row.error=error instanceof Error?error.message:'작업 대상을 확인하지 못했습니다';
    if(!db.prepare('UPDATE code_activity SET error=? WHERE id=? AND fact=?').run(row.error,row.id,row.fact).changes)return;
    db.prepare('INSERT INTO code_activity_validation VALUES(?,?,?) ON CONFLICT(activity) DO UPDATE SET failures=excluded.failures,retry_at=excluded.retry_at').run(row.id,failures,retryAt);
    if(retryAt!==null)this.scheduleRetry(row.id,retryAt);
   }
   db.prepare('UPDATE code_activity_clock SET n=n+1 WHERE id=1').run();
   db.prepare('UPDATE code_activity SET updated=(SELECT n FROM code_activity_clock WHERE id=1) WHERE id=?').run(row.id);
  })().finally(()=>this.validation.delete(row.id));this.validation.set(row.id,pending);}
  await pending;
  if(!this.closed){const fresh=db.prepare('SELECT target,error FROM code_activity WHERE id=?').get(row.id);row.target=String(fresh?.target??'')||null;row.error=String(fresh?.error??'')||null;}
 }
 private async check(target:ActivityTarget,task:string,shared:boolean){
  const original=await realpath(taskCodeRoot(this.hub,task,shared));
  if(!target.git){if(original!==target.root||JSON.stringify(await identity(target.root))!==target.checkout)throw new Error('작업 폴더가 변경되었습니다');return;}
  const ids=await targetIdentity(target.root).catch(()=>undefined),same=ids?.repo===target.repo&&ids?.checkout===target.checkout;
  if((await repositoryIdentity(original))?.repo===target.repo||await nestedCodeRoot(original,target.root)){if(same)return;}
  if(target.kind==='commit'||target.kind==='pr'){
   const kept=await survivingRepository(original,target.repo!);
   if(kept){target.root=kept.root;target.checkout=kept.checkout;return;}
  }
  throw await missingFolder([target])??new Error('작업 저장소나 작업 폴더가 변경되었습니다');
 }
 /** When a confirmed activity finished, in the order of the task's events. */
 private eventOrder(row:Row):number|undefined {
  const id=this.hub.store.database.prepare("SELECT max(id) id FROM event WHERE task_id=? AND kind='tool_result' AND json_valid(payload_json) AND json_extract(payload_json,'$.toolUseId')=?").get(row.task,row.operation.replace(/^done:/,''))?.id;
  return typeof id==='number'?id:undefined;
 }
 // Hints from events never create a receipt. Use only shell operations and
 // edits from this task's own local app session.
 private async recentWork(task:string,shared:boolean):Promise<RecentWork|undefined>{
  const session=this.hub.store.latestSession(task);
  if(shared||session?.source!=='app'||session.runner_id!==this.hub.runnerId)return;
  const root=taskCodeRoot(this.hub,task);
  const rows=this.hub.store.database.prepare(`
   SELECT id,kind,ts,json_extract(payload_json,'$.toolUseId') tool,json_extract(payload_json,'$.name') name,
    CASE WHEN kind='tool' AND json_extract(payload_json,'$.name')='Bash'
      THEN json_extract(payload_json,'$.input.cwd') END cwd,
    CASE WHEN kind='tool' AND json_extract(payload_json,'$.name')='Bash'
      THEN json_extract(payload_json,'$.input.command') END command,
    CASE WHEN kind='tool' AND json_extract(payload_json,'$.name') IN ('Edit','Write','MultiEdit','write_to_file','replace_file_content','multi_replace_file_content')
      AND json_type(payload_json,'$.input')='object' THEN json_extract(payload_json,'$.input') END edit,
    json_type(payload_json,'$.isError') failed,
    CASE WHEN json_array_length(payload_json,'$.codeEvidence.commits')=1
      THEN json_extract(payload_json,'$.codeEvidence.commits[0]') END sha
   FROM (SELECT id,ts,session_id,kind,payload_json FROM event WHERE task_id=? ORDER BY id DESC LIMIT 512)
   WHERE session_id=? AND kind IN ('tool','tool_result') AND length(CAST(payload_json AS BLOB))<=131072
    AND json_valid(payload_json) ORDER BY id DESC
  `).all(task,session.id);
  interface Use {cwd?:string;at:number;order:number}
  // The newest use of each folder, with every earlier one: a test run after an edit must not hide it.
  interface Place extends Use {all:Use[]}
  const done=new Map<string,{order:number;end:number;failed:boolean;sha?:string}>(),uses=new Map<string,Place>(),runs:CommitRun[]=[];
  let lost=0,last=0;
  for(const row of rows){
   if(typeof row.tool!=='string'||!row.tool)continue;
   if(row.kind==='tool_result'){
    done.set(row.tool,{order:Number(row.id),end:Date.parse(String(row.ts)),failed:row.failed!=='false',sha:typeof row.sha==='string'?row.sha:undefined});
    continue;
   }
   const result=done.get(row.tool);
   done.delete(row.tool);
   if(!result)continue;
   const at=Date.parse(String(row.ts)),{sha,order}=result;
   if(!Number.isFinite(at))continue;
   const command=typeof row.command==='string'?row.command:undefined;
   const place=command===undefined?undefined:workFolder(command,typeof row.cwd==='string'&&isAbsolute(row.cwd)?row.cwd:undefined,resolve);
   const cwd=place??undefined;
   const printed=sha&&/^[0-9a-f]{7,64}$/.test(sha)?sha:undefined;
   const looked=command===undefined?typeof row.name==='string'&&codeIntent(row.name,{},root).kind==='read':onlyLooks(command);
   if(!looked)last=Math.max(last,order);
   // A later step of the same command may fail after its commit succeeded.
   if(command!==undefined&&!looked&&runs.length<64&&Number.isFinite(result.end)&&(printed||commitCommand(command)))runs.push({command,sha:printed,failed:result.failed,start:at,end:result.end,order,tree:()=>treeOf({cwd,at,order})});
   if(result.failed)continue;
   // Looking around in another checkout is not work in it.
   if(looked)continue;
   if(place===null)lost=Math.max(lost,order);
   const folders=typeof row.edit==='string'?(codeIntent('Edit',JSON.parse(row.edit),root).paths??[]).map(path=>dirname(path)):cwd?[cwd]:[];
   for(const cwd of new Set(folders)){
    const use={cwd,at,order},all=[...uses.get(cwd)?.all??[],use];
    uses.set(cwd,{...all.reduce((a,b)=>b.order>a.order?b:a),all});
   }
  }
  if(!uses.size&&!runs.length)return;
  const trees=await registeredWorktrees(root).catch(()=>[]);
  if(!trees.length)return;
  const roots=trees.map(t=>t.path).sort((a,b)=>b.length-a.length);
  const match=(cwd:string)=>roots.find(p=>inside(p,cwd));
  // The workspace may be a subfolder of its checkout.
  const original=await realpath(root),home=match(original);
  let probes=0;
  // Independent repositories and symlinks inside a registered checkout do not
  // establish activity in it.
  const treeOf=async({cwd,at}:Use):Promise<string|undefined>=>{
   if(!cwd)return;
   let folder=cwd;
   if(folder===root)return home;
   if(!match(folder))folder=await realpath(folder).catch(()=>folder);
   const path=match(folder);
   if(!path)return;
   if(folder!==path){
    if(++probes>16)throw new Error('too many folders');
    const actual=await realpath(folder).catch(()=>undefined);
    if(actual!==resolve(folder)||await git(actual,'rev-parse','--show-toplevel').catch(()=>'')!==path)return;
   }
   // A different checkout can reuse an old folder name.
   const created=(await stat(resolve(path,'.git')).catch(()=>undefined))?.birthtimeMs;
   return created&&Math.floor(created)<=at?path:undefined;
  };
  const main=trees[0].path,registered=async(path:string)=>await resolveRegisteredWorktree(root,path).catch(()=>undefined)===path;
  const common=await git(root,'rev-parse','--path-format=absolute','--git-common-dir').catch(()=>'');
  const made=common?await madeCommit(git,common,runs):undefined;
  if(made&&await registered(made.worktree)){
   // The main checkout collects everyone's uncommitted files.
   let worktree=made.worktree,paths:string[]=[],next:string|undefined,since=Infinity;
   for(const use of [...uses.values()].filter(use=>use.order>made.order).sort((a,b)=>b.order-a.order)){
    const tree=await treeOf(use).catch(()=>undefined);
    if(!tree||tree===main||tree===made.worktree||tree!==(next??=tree))continue;
    since=Math.min(since,...use.all.filter(use=>use.order>made.order).map(use=>use.at));
   }
   if(next)paths=await changedSince(git,next,since);
   if(next&&paths.length)worktree=next;
   if(!paths.length&&worktree!==main)paths=await changedSince(git,worktree,made.at+1000);
   return {worktree,order:made.order,settled:made.order>=last,commitFound:true,guessed:made.guessed,...(paths.length?{paths}:{commit:made.commit})};
  }
  if(storedCodeContext(this.hub,task).worktree)return;
  // Without a commit only linked worktrees are candidates; the main checkout is
  // where threads fetch and deploy from.
  let path:string|undefined,newest=0,since=0;
  try{
   for(const use of [...uses.values()].sort((a,b)=>b.order-a.order)){
    const tree=await treeOf(use);
    if(!tree)continue;
    const first=Math.min(...use.all.map(use=>use.at));
    if(tree===path){since=Math.min(since,first);continue;}
    if(tree===home||tree===main){if(path)continue;return;}
    if(path)return;
    path=tree;newest=use.order;since=first;
   }
  }catch{return;}
  // Later work somewhere unreadable may have moved to another checkout.
  if(!path||lost>newest||!await registered(path))return;
  const paths=await changedSince(git,path,since);
  return {worktree:path,order:newest,settled:false,...(paths.length&&{paths})};
 }
 async opening(task:string,owner:string,shared=false,retry=false):Promise<CodeOpeningPlan>{
  taskCodeRoot(this.hub,task,shared);
  const revision=this.revision(task),rows=this.rows(task);
  const UNCONFIRMED='마지막으로 확인된 작업입니다. 이후 작업은 확인되지 않았습니다.';
  let notice='',chosen:Row|undefined,unconfirmed=false;
  const completed=new Set<string>();
  const lastSession=this.hub.store.latestSession(task);
  for(const row of rows){const fact=JSON.parse(row.fact) as CodeFact;
   if(fact.kind==='read'){completed.add(row.operation.replace(/^done:/,''));continue;}
   if(fact.kind==='running'){if(!completed.has(row.operation.replace(/^start:/,'')))notice='작업 진행 중입니다. 마지막으로 확인된 작업을 표시합니다.';continue;}
   completed.add(row.operation.replace(/^done:/,''));
   if(fact.kind==='unknown'){notice=UNCONFIRMED;unconfirmed=true;continue;}
   // Older collectors attributed unrelated non-Git scratch files to the main folder. Keep looking for a confirmed task change.
   if(row.evidence==='native'&&scratchEdit(fact))continue;
   chosen=row;break;
  }
  const gaps=this.hub.store.database.prepare('SELECT 1 FROM code_activity a JOIN code_activity_frontier f ON a.session=f.session AND a.epoch=f.epoch WHERE a.task=? AND a.seq>f.ack LIMIT 1').get(task);
  if(this.hub.store.database.prepare("SELECT 1 FROM code_activity WHERE task=? AND visible>0 AND json_extract(fact,'$.kind')='running' LIMIT 1").get(task))notice='작업 진행 중입니다. 마지막으로 확인된 작업을 표시합니다.';
  if(this.hub.store.database.prepare('SELECT 1 FROM code_activity_epoch_check c JOIN session s ON s.id=c.session WHERE s.task_id=? LIMIT 1').get(task))notice='마지막으로 확인된 작업입니다. 수집 기록의 순서를 확인하고 있습니다.';
  if(gaps)notice='마지막으로 확인된 작업입니다. 일부 작업 기록을 아직 받지 못했습니다.';
  if(this.hub.store.database.prepare('SELECT 1 FROM code_activity_loss WHERE task=? LIMIT 1').get(task))notice='마지막으로 확인된 작업입니다. 일부 작업의 수집 순서를 확인하지 못했습니다.';
  if(lastSession&&!this.hub.remotes.ready(lastSession.id))notice='마지막으로 확인된 작업입니다. 러너 연결이 끊겨 이후 작업을 확인하지 못했습니다.';
  const runner=lastSession&&this.hub.store.database.prepare('SELECT capabilities_json FROM runner WHERE id=?').get(lastSession.runner_id);
  if(runner&&JSON.parse(String(runner.capabilities_json)).codeOpeningContext!==1)notice='최근 작업 자동 열기에는 러너 업데이트가 필요합니다.';
  if(lastSession?.source==='external')notice='마지막 등록 작업입니다. 이후 활동은 자동 확인되지 않았습니다.';
  let work=!chosen||unconfirmed?await this.recentWork(task,shared):undefined;
  if(chosen&&work){
   // Only a commit, or an edit on top of it, can be newer than a confirmed activity.
   const order=this.eventOrder(chosen);
   if(order===undefined||work.order<order||work.order===order&&!work.paths||!work.commitFound)work=undefined;
  }
  let target:ActivityTarget|undefined;
  if(work?.commit||work?.paths){
   const fact:CodeFact=work.commit?{kind:'commit',cwd:work.worktree,commit:work.commit}:{kind:'edit',cwd:work.worktree,paths:work.paths};
   target=await this.probe(this.hub,task,fact,shared).catch(()=>undefined);
   const known=notice===UNCONFIRMED?'':notice;
   if(target)notice=work.paths?[known,'이 스레드가 작업한 워크트리의 미커밋 변경입니다. 이 스레드가 수정한 파일인지는 확인하지 못했습니다.'].filter(Boolean).join(' '):
    work.guessed?[known,'이 스레드의 명령이 실행되는 동안 생긴 커밋입니다. 이 스레드가 만든 커밋인지는 확인하지 못했습니다.'].filter(Boolean).join(' '):
    work.settled?known:notice||UNCONFIRMED;
  }
  if(!target&&!chosen){
   if(work)notice=[notice,'최근 명령을 실행한 워크트리입니다. 수정 파일은 확인하지 못했습니다.'].filter(Boolean).join(' ');
   return {version:1,revision,mode:'folder',...(work&&{worktree:work.worktree,estimated:true}),...(notice&&{notice})};
  }
  const evidence=target?'native':chosen!.evidence,estimated=!!target&&!!work?.paths,guessed=!!target&&!!work?.guessed;
  if(!target){
   await this.validate(chosen!,shared,retry);
   if(chosen!.error){const pending=this.hub.store.database.prepare('SELECT retry_at FROM code_activity_validation WHERE activity=?').get(chosen!.id)?.retry_at;return {version:1,revision:this.revision(task),mode:'unavailable',reason:pending?chosen!.error+' 일시적인 오류로 재확인 중입니다. 최근 작업 버튼으로 다시 확인할 수 있습니다.':chosen!.error,notice};}
   target=JSON.parse(chosen!.target!) as ActivityTarget;
   try{await this.check(target,task,shared);}catch(e){return {version:1,revision,mode:'unavailable',reason:(e as Error).message};}
  }
  if(target.omitted)notice=[notice,'함께 작업한 폴더 중 없어진 곳은 제외했습니다.'].filter(Boolean).join(' ');
  const pendingEdits=this.hub.store.database.prepare("SELECT * FROM code_activity WHERE task=? AND visible>0 AND target IS NULL AND error IS NULL AND json_extract(fact,'$.kind')='edit' ORDER BY visible DESC LIMIT 32").all(task) as unknown as Row[];
  await Promise.all(pendingEdits.map(row=>this.validate(row,shared)));
  if(!estimated)this.withWorkingFiles(task,target);
  const partial=target.kind==='edit'&&!!this.hub.store.database.prepare('SELECT 1 FROM code_activity_partial WHERE task=?').get(task);
  this.prune();
  const owned=[...this.handles].filter(([,v])=>v.owner===owner);if(owned.length>=16)throw new HttpError(429,'열린 코드뷰가 많습니다. 기존 코드뷰를 닫고 다시 시도해 주세요');
  const handle=randomUUID(),now=Date.now();this.handles.set(handle,{task,owner,target,created:now,expires:now+30*60_000,partial,notice:notice||undefined,evidence});
  return {version:1,revision:this.revision(task),handle,...(partial?{partial:true}:{}),...(estimated||guessed||target.omitted?{estimated:true}:{}),mode:target.choices?'ambiguous':target.kind==='edit'?'working':target.kind,worktree:target.root,paths:target.paths,commit:target.commit,pr:target.pr,prRepositories:target.prRepositories,evidence,...(target.choices?{choices:target.choices.map((choice,i)=>({id:String(i),label:choice.root}))}:{}),...(notice&&{notice})};
 }
 private prune(){for(const [key,h] of this.handles)if(h.expires<Date.now()||Date.now()-h.created>24*3600_000)this.handles.delete(key);}
 async handle(task:string,owner:string,id:string,shared=false){
  this.prune();const h=this.handles.get(id);if(!h||h.task!==task||h.owner!==owner)throw new HttpError(409,'코드뷰의 유효 기간이 끝났습니다. 다시 열어 주세요');
  await this.check(h.target,task,shared);h.expires=Date.now()+30*60_000;return h.target;
 }
 async choose(task:string,owner:string,id:string,choice:string,shared=false):Promise<CodeOpeningPlan>{
  const parent=await this.handle(task,owner,id,shared),{partial,notice,evidence}=this.handles.get(id)!;
  if(!/^(0|[1-9]\d*)$/.test(choice))throw new HttpError(400,'작업 폴더를 선택해 주세요');
  const target=parent.choices?.[Number(choice)];if(!target)throw new HttpError(404,'작업 폴더를 찾지 못했습니다');
  await this.check(target,task,shared);
  this.prune();if([...this.handles.values()].filter(h=>h.owner===owner).length>=16)throw new HttpError(429,'열린 코드뷰가 많습니다. 기존 코드뷰를 닫고 다시 시도해 주세요');
  const handle=randomUUID(),now=Date.now();this.handles.set(handle,{task,owner,target,created:now,expires:now+30*60_000,partial,notice,evidence});
  return {version:1,revision:this.revision(task),handle,mode:'working',notice,evidence,...(partial?{partial:true}:{}),worktree:target.root,paths:target.paths};
 }
 release(task:string,owner:string,id:string){const h=this.handles.get(id);if(h?.task===task&&h.owner===owner)this.handles.delete(id);}
}
