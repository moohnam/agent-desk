import { randomUUID, createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { HttpError } from '../errors.ts';
import { checkInputSize } from '../../../shared/input-limits.ts';
import { validModelId } from '../../../shared/model-catalog.ts';
import { CHOICE_NAME, LINE_CHANGED, inheritedRequests, writeRequested, type ThreadVisibility, type MemberRole, type TurnInput, type SharedTurn, type ProjectState, type RecordEntry, type LineReference } from '../../../shared/collaboration.ts';
import { audience, canRead, installAccess, requireAccess, threadList } from './thread-access.ts';
import { atomic, head, installQueue, modelChoice, requireTurn, stop, turn, type Row } from './queue.ts';
import { installSync, syncProjects, threadPage, writeEpoch } from './sync.ts';
import { directoryPage, readSource, saveSource, files, projectRoot } from './source.ts';

export interface Actor { id:string; device:string }
type Membership={ role:MemberRole; epoch:number };
export function field(value:unknown,max=160) {
  if(typeof value!=='string'||!value.trim()||value.length>max||/[\0-\x1f]/.test(value)) throw new HttpError(400,'값을 확인하세요');
  return value.trim();
}
function conflict(message:string):never {throw new HttpError(409,message);}
function denied():never {throw new HttpError(403,'해당 작업의 권한이 없습니다');}

export class Collaboration {
  readonly db:DatabaseSync;
  // The server owns the directory; no client API accepts a host root.
  constructor(db:DatabaseSync) {
    this.db=db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,name TEXT NOT NULL,root TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS members(project TEXT,user TEXT,name TEXT,role TEXT,epoch INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(project,user));
      CREATE UNIQUE INDEX IF NOT EXISTS project_owner ON members(project) WHERE role='Owner';
      CREATE TABLE IF NOT EXISTS changes(id INTEGER PRIMARY KEY,project TEXT,actor TEXT,subject TEXT,action TEXT,at INTEGER);
      CREATE INDEX IF NOT EXISTS member_changes ON changes(project,subject,action);
      CREATE INDEX IF NOT EXISTS project_changes ON changes(project);
      CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY,project TEXT,title TEXT,parent TEXT);
    `);
    installQueue(db);
    installAccess(db);
    installSync(db);
    atomic(db,()=>{
      db.exec(`CREATE TABLE IF NOT EXISTS thread_numbers(
        thread TEXT PRIMARY KEY,project TEXT NOT NULL,number INTEGER NOT NULL,
        UNIQUE(project,number));`);
      for(const row of db.prepare(`SELECT id,project FROM threads
        WHERE id NOT IN (SELECT thread FROM thread_numbers) ORDER BY rowid`).all())
        this.numberThread(String(row.id),String(row.project));
    });
  }
  private numberThread(thread:string,project:string){
    this.db.prepare(`INSERT INTO thread_numbers(thread,project,number)
      SELECT ?,?,COALESCE(MAX(number),0)+1 FROM thread_numbers WHERE project=?`).run(thread,project,project);
  }
  private audit(project:string,actor:string,subject:string,action:string) {
    this.db.prepare('INSERT INTO changes(project,actor,subject,action,at) VALUES(?,?,?,?,?)').run(project,actor,subject,action,Date.now());
  }
  create(name:string,directory:string,owner:string,ownerName:string) {
    const root=projectRoot(directory);
    return atomic(this.db,()=>{
      for(const p of this.db.prepare('SELECT root FROM projects').all() as {root:string}[])
        if(root===p.root||root.startsWith(p.root+'/')||p.root.startsWith(root+'/')) conflict('이미 관리하는 프로젝트와 경로가 겹칩니다');
      const project=randomUUID();
      this.db.prepare('INSERT INTO projects VALUES(?,?,?)').run(project,field(name),root);
      this.db.prepare("INSERT INTO members VALUES(?,?,?,'Owner',1)").run(project,field(owner),field(ownerName));
      this.audit(project,owner,owner,'Owner');
      this.fork({id:owner,device:''},project,'일반');
      return project;
    });
  }
  projects(actor:Actor) {
    return this.db.prepare('SELECT p.id,p.name FROM projects p JOIN members m ON m.project=p.id WHERE user=? AND role IS NOT NULL').all(actor.id);
  }
  member(project:string,id:string):Membership {
    const m=this.db.prepare('SELECT role,epoch FROM members WHERE project=? AND user=? AND role IS NOT NULL').get(project,id);
    return m as Membership|undefined ?? denied();
  }
  private root(project:string) {
    return this.db.prepare('SELECT root FROM projects WHERE id=?').get(project)!.root as string;
  }
  change(actor:Actor,project:string,user:string,name:string,role:MemberRole|null) {
    return atomic(this.db,()=>{
      if(this.member(project,actor.id).role!=='Owner'||actor.id===user) denied();
      if(role!==null && !['Owner','Editor','Viewer'].includes(role)) denied();
      const prior=this.db.prepare('SELECT role FROM members WHERE project=? AND user=?').get(project,user)?.role;
      if(role===null||role==='Owner') this.member(project,user);
      if(role==='Owner'){
        this.db.prepare("UPDATE members SET role='Editor' WHERE project=? AND user=?").run(project,actor.id);
        this.audit(project,actor.id,actor.id,'Editor');
      }
      if(!prior) this.db.prepare(`INSERT INTO members VALUES(?,?,?,?,1) ON CONFLICT(project,user)
        DO UPDATE SET name=excluded.name,role=excluded.role,epoch=members.epoch+1`).run(project,field(user),field(name),role);
      else this.db.prepare('UPDATE members SET role=? WHERE project=? AND user=?').run(role,project,user);
      this.audit(project,actor.id,user,role??'revoked');
      if(!role){
        this.db.prepare(`UPDATE thread_access SET users=json_remove(users,'$['||
          (SELECT key FROM json_each(users) WHERE value=?)||']'),version=version+1
          WHERE thread IN (SELECT id FROM threads WHERE project=?) AND ? IN (SELECT value FROM json_each(users))`)
          .run(user,project,user);
        this.db.prepare("UPDATE thread_access SET visibility='private' WHERE visibility='selected' AND users='[]'").run();
      }
      if(!role||role==='Viewer'){
        const rows=this.db.prepare(`SELECT seq FROM turns WHERE project=? AND author=?
          AND state IN ('queued','confirm','running') AND (?=1 OR writing=1)`).all(project,user,Number(!role));
        for(const row of rows) stop(this.db,Number(row.seq));
      }
    });
  }
  setAccess(actor:Actor,project:string,id:string,visibility:ThreadVisibility,users:string[],version:number){
    return atomic(this.db,()=>{
      this.member(project,actor.id);
      const {access}=requireAccess(this.db,project,id,actor.id);
      if(access.creator!==actor.id||access.restrictedFork)denied();
      if(access.version!==version)conflict('공개 범위가 변경됐습니다. 다시 열어 확인하세요');
      const list=audience(this.db,project,actor.id,visibility,users);
      this.db.prepare('UPDATE thread_access SET visibility=?,users=?,version=version+1 WHERE thread=?').run(visibility,list,id);
      const threads=threadList(this.db,project);
      for(const row of this.db.prepare(`SELECT seq,author,thread FROM turns WHERE project=?
        AND state IN ('running','queued','confirm')`).all(project)){
        if(!canRead(threads.get(String(row.thread)),String(row.author)))stop(this.db,Number(row.seq));
      }
    });
  }
  /** `key`: the same member asking again gets the thread made the first time, whatever became of its scope since. */
  fork(actor:Actor,project:string,title:string,parent?:string,visibility:ThreadVisibility='project',users:string[]=[],key?:string) {
    return atomic(this.db,()=>{
      this.member(project,actor.id);
      let payload:string|null=null;
      if(key!==undefined){
        if(field(key)!==key)throw new HttpError(400,'요청 ID를 확인하세요');
        payload=createHash('sha256').update(JSON.stringify([field(title),parent??null,visibility,users])).digest('hex');
        const made=this.db.prepare(`SELECT t.id,m.payload FROM thread_meta m JOIN threads t ON t.id=m.thread JOIN thread_access x ON x.thread=t.id
          WHERE m.request_key=? AND t.project=? AND x.creator=?`).get(key,project,actor.id);
        if(made)return made.payload===payload?String(made.id):conflict('같은 요청 ID로 다른 내용을 보낼 수 없습니다');
      }
      const id=randomUUID();
      if(parent!=null){
        const source=requireAccess(this.db,project,parent,actor.id);
        users=source.readers?[...source.readers].filter(u=>u!==actor.id):[];
        visibility=!source.readers?'project':users.length?'selected':'private';
      }
      const list=audience(this.db,project,actor.id,visibility,users);
      this.db.prepare('INSERT INTO threads VALUES(?,?,?,?)').run(id,project,field(title),parent??null);
      this.numberThread(id,project);
      const now=Date.now();
      this.db.prepare('INSERT INTO thread_meta(thread,at,updated,request_key,payload) VALUES(?,?,?,?,?)').run(id,now,now,key??null,payload);
      this.db.prepare('INSERT INTO thread_access(thread,creator,visibility,users) VALUES(?,?,?,?)').run(id,actor.id,visibility,list);
      if(parent)this.db.prepare(`INSERT INTO timeline(project,thread,seq,author,kind,text,reference,at)
        SELECT project,?,seq,author,kind,text,reference,at FROM timeline WHERE project=? AND thread=? ORDER BY id`).run(id,project,parent);
      return id;
    });
  }
  private records(project:string,thread:string,after:number):RecordEntry[]{
    return this.db.prepare('SELECT l.id,l.thread,l.seq,l.author,l.kind,l.text,l.reference,t.engine,t.model,t.effort FROM timeline l JOIN turns t ON t.seq=l.seq AND t.project=l.project WHERE l.project=? AND l.thread=? AND l.id>? ORDER BY l.id')
      .all(project,thread,after).map(({model,effort,...r})=>({...r,...modelChoice({model,effort}),reference:r.reference?JSON.parse(String(r.reference)):undefined})) as RecordEntry[];
  }
  state(actor:Actor,project:string,thread?:string,after=0):ProjectState {
    const m=this.member(project,actor.id);
    const all=threadList(this.db,project);
    const threads=[...all.values()].filter(t=>canRead(t,actor.id)).map(({readers,...thread})=>thread);
    thread=thread||threads[0]?.id;
    if(thread&&!canRead(all.get(thread),actor.id))denied();
    return {id:project,me:actor.id,name:String(this.db.prepare('SELECT name FROM projects WHERE id=?').get(project)!.name),threads,canSetThreadAccess:true,
      members:this.db.prepare('SELECT user as id,name,role FROM members WHERE project=? AND role IS NOT NULL').all(project) as unknown as ProjectState['members'],
      audit:m.role==='Owner'?this.db.prepare('SELECT id,actor,subject,action,at FROM changes WHERE project=? ORDER BY id DESC').all(project).filter(row=>{
        const action=String(row.action);
        if(!action.startsWith('takeover '))return true;
        const t=this.db.prepare('SELECT thread FROM turns WHERE seq=?').get(Number(action.slice(9)));
        return canRead(all.get(String(t?.thread)),actor.id);
      }) as unknown as ProjectState['audit']:[],
      turns:!thread?[]:(this.db.prepare('SELECT * FROM turns WHERE project=? AND thread=? ORDER BY seq').all(project,thread) as unknown as Row[]).map(turn),
      entries:thread?this.records(project,thread,after):[]};
  }
  /** What the actor can read across projects, to find changed threads without reading them. */
  sync(actor:Actor,known?:unknown) {return syncProjects(this.db,actor.id,known);}
  thread(actor:Actor,project:string,id:string,after?:unknown) {
    this.member(project,actor.id);
    return threadPage(this.db,project,id,actor.id,after);
  }
  file(actor:Actor,project:string,path:string) {
    this.member(project,actor.id);
    return readSource(this.root(project),path);
  }
  browse(actor:Actor,project:string,folder?:string,after?:string){
    this.member(project,actor.id);
    return directoryPage(this.root(project),folder,after);
  }
  list(actor:Actor,project:string){
    this.member(project,actor.id);
    return files(this.root(project));
  }
  private record(r:Row,kind:RecordEntry['kind'],text:string,ref?:LineReference){
    return Number(this.db.prepare('INSERT INTO timeline(project,thread,seq,author,kind,text,reference,at) VALUES(?,?,?,?,?,?,?,?)')
      .run(r.project,r.thread,r.seq,r.author,kind,text,ref?JSON.stringify(ref):null,Date.now()).lastInsertRowid);
  }
  /** Whether the file is still as it was when the line was picked. One that can no longer be opened is not. */
  private stands(project:string,{path,line,revision}:LineReference){
    try{
      const source=readSource(this.root(project),path);
      return source.revision===revision&&Number.isSafeInteger(line)&&line>=1&&line<=source.text.split('\n').length;
    }catch(e){if(e instanceof HttpError)return false;throw e;}
  }
  submit(a:Actor,p:string,input:TurnInput) {
    return atomic(this.db,()=>{
      const {key,thread,engine,text,reference,takeover,model,effort,writeEpoch:chosen}=input;
      if(reference!==undefined&&(!reference||typeof reference!=='object')) denied();
      const member=this.member(p,a.id);
      requireAccess(this.db,p,thread,a.id);
      // The hub that runs the request decides which engines and models it supports.
      if(typeof engine!=='string'||!CHOICE_NAME.test(engine)||typeof text!=='string'||!text.trim()||field(key)!==key) denied();
      if(model!==undefined&&!validModelId(model)||effort!==undefined&&(typeof effort!=='string'||!CHOICE_NAME.test(effort)))
        throw new HttpError(400,'모델과 노력 값을 확인하세요');
      if(chosen!==undefined&&(!Number.isSafeInteger(chosen)||chosen<0))throw new HttpError(400,'쓰기 권한 확인값을 확인하세요');
      checkInputSize(text);
      const writing=writeRequested(text);
      if(writing && member.role==='Viewer')
        throw new HttpError(403,'현재 역할이 뷰어라서 쓰기 요청을 보낼 수 없습니다. 읽기 전용으로 보내거나, 소유자에게 편집자 이상의 역할을 요청하세요');
      if(writing && !text.slice(6).trim()) denied();
      const payload=createHash('sha256').update(JSON.stringify([thread,engine,text,reference && [reference.path,reference.line,reference.revision],takeover,
        ...(model===undefined&&effort===undefined?[]:[model??null,effort??null])])).digest('hex');
      const old=this.db.prepare('SELECT * FROM turns WHERE project=? AND author=? AND request_key=?').get(p,a.id,key) as unknown as Row|undefined;
      if(old) return old.payload===payload?{...turn(old),existing:true}:conflict('같은 요청 ID로 다른 내용을 보낼 수 없습니다');
      if(writing&&chosen!==undefined&&chosen!==writeEpoch(this.db,p,a.id)) conflict('쓰기 권한이 바뀌었습니다. 쓰기를 다시 고르세요');
      if(reference){
        if(!this.stands(p,reference)) conflict(LINE_CHANGED);
      }
      if(takeover!==undefined){
        const current=head(this.db,p,thread);
        if(member.role==='Viewer'||current?.seq!==takeover||current.state!=='running') conflict('인수할 실행이 바뀌었습니다');
        stop(this.db,current.seq);
        this.audit(p,a.id,current.author,'takeover '+current.seq);
      }
      const row=this.db.prepare(`INSERT INTO turns(project,thread,author,device,engine,request_key,payload,text,writing,state,reference,epoch,takeover,at,model,effort)
        VALUES(?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?,?) RETURNING *`).get(p,thread,a.id,a.device,engine,key,payload,text,Number(writing),
          reference?JSON.stringify({path:reference.path,line:reference.line,revision:reference.revision}):null,member.epoch,takeover??null,Date.now(),model??null,effort??null) as unknown as Row;
      return turn(row);
    });
  }
  confirm(a:Actor,seq:number,reference:LineReference){
    const row=this.db.prepare("SELECT * FROM turns WHERE seq=? AND state='confirm'").get(seq) as unknown as Row;
    if(!row||row.author!==a.id||row.device!==a.device||turn(row).reference?.path!==reference.path) denied();
    this.member(row.project,a.id);
    requireAccess(this.db,row.project,row.thread,a.id);
    if(!this.stands(row.project,reference))
      conflict('바뀐 파일의 줄을 다시 선택하세요');
    this.db.prepare("UPDATE turns SET state='queued',reference=? WHERE seq=?").run(JSON.stringify({path:reference.path,line:reference.line,revision:reference.revision}),seq);
  }
  cancel(a:Actor,seq:number){
    const r=this.db.prepare('SELECT project,author,thread FROM turns WHERE seq=?').get(seq);
    if(!r|| (this.member(String(r.project),a.id).role!=='Owner' && r.author!==a.id)) denied();
    requireAccess(this.db,String(r.project),String(r.thread),a.id);
    stop(this.db,seq);
  }
  claim(a:Actor,p:string,thread:string,after:number,expected:number,attempt:string=randomUUID()) {
    return atomic(this.db,()=>{
      const member=this.member(p,a.id);
      requireAccess(this.db,p,thread,a.id);
      const r=head(this.db,p,thread);
      if(!r||r.seq!==expected||r.state!=='queued'||r.author!==a.id||r.device!==a.device) return null;
      if(r.epoch!==member.epoch||(r.writing && member.role==='Viewer')) denied();
      if(r.writing&&this.db.prepare("SELECT 1 FROM turns WHERE project=? AND writing=1 AND state IN ('running','stopping')").get(p))return null;
      const ref=turn(r).reference;
      if(ref && !this.stands(p,ref)){
        this.db.prepare("UPDATE turns SET state='confirm' WHERE seq=?").run(r.seq);
        return null;
      }
      if(typeof attempt!=='string'||!/^[a-f0-9-]{36}$/.test(attempt)) denied();
      const lease=attempt;
      const inherited=r.takeover==null?undefined:inheritedRequests(r.takeover,seq=>{
        const prior=this.db.prepare("SELECT * FROM turns WHERE project=? AND thread=? AND seq=? AND state='cancelled'").get(p,thread,seq);
        return prior?turn(prior as unknown as Row):undefined;
      });
      const entries=this.records(p,thread,after);
      this.db.prepare("UPDATE turns SET state='running',lease=? WHERE seq=?").run(lease,r.seq);
      this.record(r,'question',r.text,ref);
      return {turn:{...turn(r),state:'running' as const},lease,entries,inherited};
    });
  }
  active(a:Actor,seq:number,lease:string,write=false){
    const r=requireTurn(this.db,seq,a.device,lease);
    if(r.author!==a.id) denied();
    const m=this.member(r.project,a.id);
    requireAccess(this.db,r.project,r.thread,a.id);
    if(m.epoch!==r.epoch||write&&(!r.writing||m.role==='Viewer')) denied();
    return r;
  }
  edit(a:Actor,seq:number,lease:string,path:string,revision:string,text:string) {
    return atomic(this.db,()=>{
      const r=this.active(a,seq,lease,true);
      const result=saveSource(this.root(r.project),path,revision,text);
      this.record(r,'change',result.diff,result.reference);
      return result.reference;
    });
  }
  finish(a:Actor,seq:number,lease:string,result:string,failed=false){
    return atomic(this.db,()=>{
      const r=this.active(a,seq,lease);
      if(typeof result!=='string') denied();
      checkInputSize(result);
      const cursor=this.record(r,failed?'failure':'answer',result);
      this.db.prepare("UPDATE turns SET state=?,lease=NULL WHERE seq=?").run(failed?'failed':'done',seq);
      return cursor;
    });
  }
  stopped(a:Actor,seq:number,lease:string){
    const r=requireTurn(this.db,seq,a.device,lease,true);
    if(r.author!==a.id||r.state!=='stopping') denied();
    this.record(r,'stop','실행 중단 확인');
    this.db.prepare("UPDATE turns SET state='cancelled',lease=NULL WHERE seq=?").run(seq);
  }
}
