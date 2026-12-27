import {setTimeout as delay} from 'node:timers/promises';
import {feedEvent,Store,type Event} from '../db.ts';
import {HttpError} from '../errors.ts';
import {Hub} from '../hub.ts';
import type {SkillStore} from '../skills.ts';
import {workspaceApi,type WorkspaceResult} from '../workspace-api.ts';
import type {HubMessage,Task,TaskStatus,TaskView} from '../../../shared/api.ts';
import {requestText,writeRequested,type CollaborationEngine,type SharedConnection,type SharedEventInfo,
  type SyncProject,type SyncResult,type SyncThread,type ThreadPage,type TimedEntry} from '../../../shared/collaboration.ts';
import {LoginRefused} from './client.ts';

type Body=Record<string,unknown>;
interface Options {
  /** Calls the shared server; project names already carry this hub's aliases. */
  call:(body:Body)=>Promise<any>;
  /** Requests of mine whose edit or command waits for my approval on this computer. */
  approvals:()=>{seq:number}[];
  /** Whether the connection itself is up; without it there is nothing to ask. */
  online:()=>boolean;
  /** Whether any desk page shows shared work. Nothing is fetched while none does. */
  watched:()=>boolean;
  skills:SkillStore;
}
interface Thread {
  project:string;
  info:SyncThread;
  /** The server's `rev` this copy reflects. */
  rev?:number;
  cursor:number;
  turns:ThreadPage['turns'];
  loaded:boolean;
  failed:boolean;
  retry:number;
  last?:TimedEntry['kind'];
  engine?:CollaborationEngine;
}

const INTERVAL=2000,RETRY=10_000,PARALLEL=4;
const waiting=(state:string)=>state==='queued'||state==='confirm';
const active=(state:string)=>state==='running'||state==='stopping';
const iso=(at:number)=>new Date(at).toISOString();

/** Adds what only a shared thread has to the task the desk already knows how to show. */
class SharedHub extends Hub {
  decorate?:(view:TaskView)=>TaskView;
  override taskView(task:Task){
    const view=super.taskView(task);
    return this.decorate?.(view)??view;
  }
}

/**
 * One shared server as a desk workspace: a copy in memory of what this member can read, answered by
 * the same queries as local work. It is never written to a file and no agent tool can reach it.
 */
export class SharedView {
  private options:Options;
  private store=new Store(':memory:');
  private hub:SharedHub;
  private projects=new Map<string,SyncProject>();
  private threads=new Map<string,Thread>();
  private names=new Map<string,string>();
  private me='';
  private tag?:string;
  private ready=false;
  private connected=false;
  private problem?:'denied'|'outdated';
  private checked:number|null=null;
  private size?:Pick<SharedConnection,'events'|'bytes'>;
  private running=false;
  /** Raised when everything is dropped, so answers to earlier calls are not applied. */
  private round=0;
  private stopped=new AbortController();
  private pause=new AbortController();
  /** Pages may subscribe: everything readable is here and the last check succeeded. */
  live=false;

  constructor(options:Options){
    this.options=options;
    // Large sorts must not spill shared text to a temporary file.
    this.store.database.exec('PRAGMA temp_store=MEMORY');
    this.hub=new SharedHub(this.store,{skills:options.skills,runner:()=>({connected:false,id:null,engines:new Set(),has:()=>false,
      handle:()=>{throw new Error('공유 요청은 공유 서버로 보내야 합니다');}})});
    this.hub.decorate=view=>this.decorate(view);
  }

  get info():SharedConnection{
    this.size??=this.store.database.prepare('SELECT count(*) AS events,coalesce(sum(octet_length(payload_json)),0) AS bytes FROM event')
      .get() as unknown as {events:number;bytes:number};
    return {state:this.problem??(this.ready?'ready':'loading'),connected:this.connected,
      checked_at:this.checked===null?null:iso(this.checked),...this.size};
  }

  /** Starts checking for changes while a page is open; safe to call at any time. */
  async watch(){
    if(this.running)return;
    this.running=true;
    try{
      while(!this.stopped.signal.aborted&&this.options.watched()){
        this.pause=new AbortController();
        try{await this.check();}
        catch(error){
          if(this.stopped.signal.aborted)return;
          this.connected=this.live=false;
          if(error instanceof LoginRefused)this.deny();
        }
        await delay(INTERVAL,undefined,{signal:AbortSignal.any([this.pause.signal,this.stopped.signal])}).catch(()=>{});
      }
    }finally{this.running=this.live=false;}
  }

  api(method:string,url:URL):WorkspaceResult{
    if(this.problem==='denied')throw new HttpError(403,'접근이 거절됐습니다');
    if(this.problem==='outdated'&&!this.ready)throw new HttpError(503,'공유 서버를 업데이트해야 합니다');
    if(!this.ready)throw new HttpError(503,'공유 서버를 준비하고 있습니다');
    if(method==='GET'){
      if(url.pathname==='/state')return {status:200,body:this.hub.state()};
      if(url.pathname==='/feed'||url.pathname==='/feed/count')return workspaceApi(this.hub,method,url);
      const thread=/^\/tasks\/([^/]+)\/events$/.exec(url.pathname)?.[1];
      if(thread){
        if(!this.store.getTask(thread))throw new HttpError(404,'볼 수 있는 스레드가 아닙니다');
        return workspaceApi(this.hub,method,url);
      }
    }
    throw new HttpError(405,'공유 작업공간에서 지원하지 않는 요청입니다');
  }

  /** Delivers changes until the page or this connection closes. */
  stream(signal:AbortSignal,opened:()=>void,receive:(message:HubMessage)=>void){
    return new Promise<void>(resolve=>{
      const end=AbortSignal.any([signal,this.stopped.signal]);
      if(end.aborted)return resolve();
      this.hub.bus.on('message',receive);
      end.addEventListener('abort',()=>{this.hub.bus.off('message',receive);resolve();},{once:true});
      opened();
    });
  }

  /** The server no longer accepts this key: keep nothing it showed before. */
  deny(){
    if(this.stopped.signal.aborted)return;
    this.problem='denied';
    this.round++;
    this.ready=this.connected=this.live=false;
    this.tag=undefined;
    this.remove([...this.threads.keys()],[...this.projects.keys()]);
    this.names.clear();
  }

  /** Forgets the last list, so names changed on this computer apply on the next check. */
  reload(){this.tag=undefined;this.wake();}
  /** Checks now instead of at the next interval. */
  wake(){this.pause.abort();}

  close(){
    if(this.stopped.signal.aborted)return;
    this.live=false;
    this.stopped.abort();
    this.hub.dispose();
    this.store.database.close();
    this.threads.clear();this.projects.clear();this.names.clear();
  }

  /** A rejected session may only have expired; the second attempt signs in again. */
  private async call(body:Body){
    const {round}=this;
    const attempt=async()=>{
      this.stopped.signal.throwIfAborted();
      const result=await this.options.call(body);
      this.stopped.signal.throwIfAborted();
      if(round!==this.round)throw new Error('접근이 거절된 뒤에 도착한 응답입니다');
      return result;
    };
    try{return await attempt();}
    catch(error){
      if(!(error instanceof HttpError)||error.status!==401||error instanceof LoginRefused)throw error;
      return attempt();
    }
  }

  private async check(){
    if(!this.options.online())throw new HttpError(503,'공유 서버에 연결되지 않았습니다');
    let list:SyncResult;
    try{list=await this.call({action:'sync',tag:this.tag});}
    catch(error){
      if(error instanceof HttpError&&error.status===404)this.problem='outdated';
      throw error;
    }
    if(list.projects){
      this.apply(list.me!,list.projects);
      this.tag=list.tag;
    }
    await this.loadChanged();
    // Approvals exist only on this computer, so no `rev` announces them.
    for(const [id,thread] of this.threads)if(thread.turns.some(t=>t.author===this.me&&active(t.state)))this.settle(id,thread,false);
    this.problem=undefined;
    this.ready=this.connected=this.live=true;
    this.checked=Date.now();
  }

  private apply(me:string,projects:SyncProject[]){
    this.me=me;
    const listed=new Map(projects.flatMap(p=>p.threads.map(info=>[info.id,{project:p,info}] as const)));
    const gone=[...this.threads.keys()].filter(id=>!listed.has(id));
    const closed=[...this.projects.keys()].filter(id=>!projects.some(p=>p.id===id));
    this.remove(gone,closed);
    this.hub.atomic(()=>{
      const before=new Map([...this.threads].map(([id,thread])=>[id,this.described(thread)]));
      for(const project of projects){
        const known=this.projects.get(project.id);
        this.projects.set(project.id,project);
        for(const member of project.members)this.names.set(member.id,member.name);
        if(!known)this.store.createProject({id:project.id,name:project.name,root_path:'',created_at:iso(project.at??0)});
        else if(known.name!==project.name)this.store.renameProject(project.id,project.name);
        if(known?.name!==project.name)this.hub.publish({type:'project',project:this.store.getProject(project.id)!});
      }
      for(const [id,{project,info}] of listed){
        const thread=this.threads.get(id);
        if(!thread)this.threads.set(id,{project:project.id,info,cursor:0,turns:[],loaded:false,failed:false,retry:0});
        else{
          thread.info=info;
          if(this.described(thread)!==before.get(id))this.settle(id,thread,true);
        }
      }
    });
  }

  /** What a thread shows besides its records, to publish it only when that changed. */
  private described({project,info}:Thread){
    const {name,role}=this.projects.get(project)!;
    return JSON.stringify([name,role,info.title,info.number,info.access,info.access&&this.names.get(info.access.creator)]);
  }

  /** Access that ended can come back, so these are not announced as deleted. */
  private remove(threads:string[],projects:string[]){
    if(!threads.length&&!projects.length)return;
    this.hub.atomic(()=>{
      this.store.deleteTasks(threads);
      for(const id of projects)this.store.deleteProject(id);
      this.hub.publish({type:'access_revoked',taskIds:threads,projectIds:projects});
    });
    for(const id of threads)this.threads.delete(id);
    for(const id of projects)this.projects.delete(id);
    this.size=undefined;
  }

  private async loadChanged(){
    const due=[...this.threads].filter(([,t])=>(!t.loaded||t.rev!==t.info.rev)&&t.retry<=Date.now());
    let failure:unknown;
    // Every worker ends before the next check starts, so an old page never lands after a newer list.
    await Promise.all(Array.from({length:PARALLEL},async()=>{
      for(let next;!failure&&(next=due.shift());){
        try{await this.load(...next);}
        catch(error){failure??=error;}
      }
    }));
    if(failure)throw failure;
  }

  private async load(id:string,thread:Thread){
    try{
      let rev:number|undefined;
      for(let more=true;more;){
        const page:ThreadPage=await this.call({action:'thread',project:thread.project,thread:id,after:thread.cursor});
        // A change after the first page raises `rev` again, so this thread is read once more.
        rev??=page.rev;
        this.record(id,thread,page);
        more=page.more;
      }
      Object.assign(thread,{rev,loaded:true,failed:false,retry:0});
      this.settle(id,thread,true);
    }catch(error){
      this.stopped.signal.throwIfAborted();
      if(error instanceof LoginRefused||this.threads.get(id)!==thread)throw error;
      // Access ended after the list was made; the next list no longer has it.
      if(error instanceof HttpError&&error.status===403)return;
      // One unreadable thread must not hold back the others, but a lost connection is not its fault.
      if(!(error instanceof HttpError))await this.call({action:'sync',tag:this.tag});
      thread.retry=Date.now()+RETRY;
      if(!thread.failed){thread.failed=true;this.settle(id,thread,true);}
    }
  }

  private record(id:string,thread:Thread,page:ThreadPage){
    const insert=this.store.database.prepare('INSERT OR IGNORE INTO event(id,session_id,task_id,ts,kind,payload_json) VALUES(?,?,?,?,?,?)');
    this.hub.atomic(()=>{
      for(const entry of page.entries){
        const event=this.event(id,thread,entry);
        const added=insert.run(event.id,event.session_id,id,event.ts,event.kind,JSON.stringify(event.payload)).changes;
        // Old records of a thread that just became readable are not news.
        if(added&&thread.loaded)this.hub.publish({type:'event',event:feedEvent(event)});
      }
    });
    const last=page.entries.at(-1);
    if(last){
      thread.cursor=last.id;thread.last=last.kind;thread.engine=last.engine??thread.engine;
      this.size=undefined;
    }
    thread.turns=page.turns;
  }

  private since(thread:Thread,at:number|null){
    return iso(at??this.projects.get(thread.project)?.at??0);
  }

  private event(id:string,thread:Thread,entry:TimedEntry):Event{
    const {seq,author,engine,kind,text,reference,at}=entry;
    const shared:SharedEventInfo={seq,author:this.person(author),engine,...(at===null&&{time_unknown:true})};
    const event=(kind:Event['kind'],payload:object)=>
      ({id:entry.id,session_id:id,task_id:id,ts:this.since(thread,at),kind,payload:{...payload,shared}});
    switch(kind){
      case 'question':
        Object.assign(shared,{write:writeRequested(text),reference});
        return event('user',{text:requestText(text)});
      case 'answer':return event('assistant',{text});
      case 'change':return event('tool',{kind:'tool',toolUseId:'shared-'+entry.id,name:'Edit',input:{file_path:reference?.path,diff:text}});
      default:return event('status',{kind:'status',state:kind==='failure'?'error':'interrupted',detail:{message:text}});
    }
  }

  private person(id:string){return {id,name:this.names.get(id)??'이전 멤버'};}

  private status(thread:Thread):TaskStatus{
    const mine=thread.turns.filter(t=>t.author===this.me);
    const approvals=new Set(this.options.approvals().map(a=>a.seq));
    if(mine.some(t=>t.state==='confirm'||t.state==='running'&&approvals.has(t.seq)))return 'waiting';
    if(thread.turns.some(t=>active(t.state)))return 'running';
    return thread.last==='failure'?'error':'idle';
  }

  /** Writes the thread as a task, once its records (or the failure to read them) are known. */
  private settle(id:string,thread:Thread,changed:boolean){
    if(!thread.loaded&&!thread.failed)return;
    const {info,project}=thread,status=this.status(thread);
    const known=this.store.getTask(id);
    if(!changed&&known?.status===status)return;
    this.store.database.prepare(`INSERT INTO task(id,project_id,title,status,created_by,created_at,updated_at,seq) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,status=excluded.status,updated_at=excluded.updated_at`)
      .run(id,project,info.title,status,info.access?.creator??'',this.since(thread,info.at),this.since(thread,info.updated??info.at),info.number??0);
    this.hub.publishTask(id);
  }

  private decorate(view:TaskView):TaskView{
    const thread=this.threads.get(view.id);
    if(!thread)return view;
    const {info,turns}=thread,{role}=this.projects.get(thread.project)!;
    const open=turns.filter(t=>waiting(t.state)||active(t.state));
    return {...view,source:'app',engine:open.at(-1)?.engine??thread.engine??null,runner_connected:this.connected,
      last_turn_input_id:view.last_user_message_id,
      queued:open.filter(t=>waiting(t.state)).map(t=>({id:String(t.seq),text:requestText(t.text),created_at:this.since(thread,t.at)})),
      shared:{role,me:this.me,failed:thread.failed,actions:[],time_unknown:info.updated===null,
        access:info.access&&{visibility:info.access.visibility,users:info.access.users.map(u=>this.person(u)),creator:this.person(info.access.creator)},
        requests:open.map(({seq,author,engine,write,state})=>({seq,author:this.person(author),engine,write,state}))}};
  }
}
