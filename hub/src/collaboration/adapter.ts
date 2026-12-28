import {setTimeout as delay} from 'node:timers/promises';
import {feedEvent,Store,type Event} from '../db.ts';
import {HttpError} from '../errors.ts';
import {Hub} from '../hub.ts';
import type {SkillStore} from '../skills.ts';
import {workspaceApi,type WorkspaceResult} from '../workspace-api.ts';
import type {Approval,HubMessage,Project,Task,TaskStatus,TaskView} from '../../../shared/api.ts';
import {modelReference} from '../../../shared/compose.ts';
import {checkInputSize} from '../../../shared/input-limits.ts';
import {catalogModelTags} from '../../../shared/model-catalog.ts';
import {readSharedRequest} from '../../../shared/shared-request.ts';
import {EARLIER_ACCEPTED,requestText,writeRequested,type CollaborationEngine,type SharedAction,type SharedApprovalInput,type SharedConnection,type SharedEventInfo,type SharedProjectInfo,
  type LineReference,type SyncProject,type SyncResult,type SyncThread,type ThreadPage,type TimedEntry,type TurnInput} from '../../../shared/collaboration.ts';
import {LoginRefused,unreadTag,type TagsRead} from './client.ts';
import {ENGINES,modelId} from './engines.ts';
import type {ModelLists} from './execution.ts';
import type {PersonalRunner} from './runner.ts';
import {changedLines} from './source.ts';

type Body=Record<string,unknown>;
type Request=Pick<TurnInput,'engine'|'text'|'model'|'effort'|'writeEpoch'>;
/** A request, and how its tags were read. */
type Asked={request:Request;read:TagsRead};
type PendingApproval=ReturnType<PersonalRunner['approvals']>[number];
interface Options {
  /** Calls the shared server; project names already carry this hub's aliases. */
  call:(body:Body)=>Promise<any>;
  /** Changes the shared server. Unlike `call`, it keeps the name of a local model on this computer. */
  send:(body:Body,read?:TagsRead)=>Promise<any>;
  /** Refuses an engine or model that cannot be used. A retry with the same `key` keeps what it was first sent with. */
  check:(input:Request&{key:string},read:TagsRead)=>Promise<void>;
  /** This computer's model lists. `wait`: once they are read; a model's tag cannot be told from text without them. */
  models:(wait:boolean)=>Promise<ModelLists>;
  /** Why requests of mine failed on this computer. */
  problems:()=>{seq:number;text:string}[];
  /** Requests of mine whose edit or command waits for my approval on this computer. */
  approvals:()=>PendingApproval[];
  /** Answers one of them; throws when it already ended. */
  decide:(id:string,allow:boolean)=>void;
  /** The server's address, shown where my approval changes its files. */
  server:string;
  /** This hub's place for an approval among those of every workspace. */
  order:(id:string)=>number;
  /** Whether the connection itself is up; without it there is nothing to ask. */
  online:()=>boolean;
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
  /** The round whose answer is on its way. */
  loading?:number;
  /** When that read began. */
  begun:number;
  /** Reads begun, and the latest of them that was applied. */
  reads:number;
  applied:number;
  last?:TimedEntry['kind'];
  lastSeq?:number;
  engine?:CollaborationEngine;
}

/** The server's words for a request it has with other content. Said here too, which proves nothing about the server. */
const SAME_ID='같은 요청 ID로 다른 내용을 보낼 수 없습니다';
const INTERVAL=2000,RETRY=10_000,PARALLEL=4;
/** `new` stands for a file that is not there. */
function lineReference(value:unknown):LineReference{
  const {path,line,revision}=(value??{}) as Partial<LineReference>;
  if(typeof path!=='string'||!path||!Number.isSafeInteger(line)||line!<1||typeof revision!=='string'||!revision||revision==='new')
    throw new HttpError(400,'대상 파일과 줄을 다시 고르세요');
  return {path,line:line!,revision};
}
const waiting=(state:string)=>state==='queued'||state==='confirm';
const active=(state:string)=>state==='running'||state==='stopping';
const iso=(at:number)=>new Date(at).toISOString();

const text=(...values:unknown[])=>values.every(v=>typeof v==='string');
const time=(value:unknown)=>value==null||Number.isFinite(value)&&Math.abs(Number(value))<=8.64e15;
const every=(list:unknown,valid:(item:any)=>boolean)=>Array.isArray(list)&&list.every(item=>item&&valid(item));
/** Checked whole before any of it is kept: a half-applied answer would stay wrong after a good one. */
const validProjects=(list:unknown):list is SyncProject[]=>every(list,p=>text(p.id,p.name,p.role)&&time(p.at)&&
  every(p.members,m=>text(m.id,m.name))&&
  every(p.threads,t=>text(t.id,t.title)&&time(t.at)&&time(t.updated)&&
    (t.access==null||text(t.access.creator,t.access.visibility)&&Array.isArray(t.access.users)&&text(...t.access.users))));
const validPage=(page:any):page is ThreadPage=>!!page&&(!page.more||page.entries?.length>0)&&
  every(page.entries,e=>Number.isSafeInteger(e.id)&&Number.isSafeInteger(e.seq)&&text(e.author,e.kind,e.text)&&time(e.at))&&
  every(page.turns,t=>Number.isSafeInteger(t.seq)&&text(t.author,t.text,t.state)&&time(t.at));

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
  /** Names of each project's present members; a member may use another name in another project. */
  private names=new Map<string,Map<string,string>>();
  private me='';
  /** The highest request number seen. */
  private latest=0;
  private tag?:string;
  private ready=false;
  private connected=false;
  private problem?:'denied'|'outdated';
  private checked:number|null=null;
  private size?:Pick<SharedConnection,'events'|'bytes'>;
  /** Present while a page is open. */
  private session?:AbortController;
  /** Raised when nothing kept may be shown until the next check, so answers to earlier calls are not applied. */
  private round=0;
  private queue:[string,Thread][]=[];
  private slots=PARALLEL;
  private preparing=new Set<string>();
  /** Threads made for a first request, so sending it again does not make another. */
  private created=new Map<string,{input:string;thread:Promise<string>}>();
  private stopped=new AbortController();
  private pause=new AbortController();
  private streams=new AbortController();
  /** Pages may subscribe: everything readable is here and the last check succeeded. */
  get live(){return this.ready&&this.connected;}

  constructor(options:Options){
    this.options=options;
    // Large sorts must not spill shared text to a temporary file.
    this.store.database.exec('PRAGMA temp_store=MEMORY');
    this.hub=new SharedHub(this.store,{skills:options.skills,runner:()=>({connected:false,id:null,engines:new Set(),has:()=>false,
      handle:()=>{throw new Error('공유 요청은 공유 서버로 보내야 합니다');}})});
    this.hub.decorate=view=>this.decorate(view);
  }

  get info():SharedConnection{
    if(this.ready)this.size??=this.store.database.prepare('SELECT count(*) AS events,coalesce(sum(octet_length(payload_json)),0) AS bytes FROM event')
      .get() as unknown as {events:number;bytes:number};
    return {state:this.problem??(this.ready?'ready':'loading'),connected:this.connected,
      checked_at:this.checked===null?null:iso(this.checked),...(this.ready&&this.size)};
  }

  /** Checks for changes until `rest`; call it when a page opens. */
  async watch(){
    if(this.session||this.stopped.signal.aborted)return;
    const session=this.session=new AbortController();
    while(session===this.session){
      this.pause=new AbortController();
      try{await this.check();}
      catch(error){
        if(session!==this.session)return;
        if(error instanceof LoginRefused)this.deny();
        // What was sent says the connection is up, so pages read again once it is.
        else if(this.connected){this.connected=false;this.restream();}
      }
      await delay(INTERVAL,undefined,{signal:AbortSignal.any([this.pause.signal,session.signal])}).catch(()=>{});
    }
  }

  /** No page is open: access may end unnoticed, so nothing is shown again before the next successful check. */
  rest(){
    this.round++;
    this.session?.abort();
    this.session=undefined;
    this.queue=[];
    this.ready=this.connected=false;
    this.restream();
  }

  private requireReady(){
    if(this.problem==='denied')throw new HttpError(403,'접근이 거절됐습니다');
    if(this.problem==='outdated'&&!this.ready)throw new HttpError(503,'공유 서버를 업데이트해야 합니다');
    if(!this.ready)throw new HttpError(503,this.connected?'공유 서버를 준비하고 있습니다':'공유 서버 연결을 기다리고 있습니다');
  }

  /** Reads from memory. */
  api(method:string,url:URL):WorkspaceResult{
    this.requireReady();
    if(method==='GET'){
      if(url.pathname==='/state'){
        const state=this.hub.state();
        state.projects=state.projects.map(p=>this.describe(p));
        for(const approval of state.approvals)approval.queue_order=this.options.order(approval.id);
        return {status:200,body:state};
      }
      if(url.pathname==='/feed'||url.pathname==='/feed/count')return workspaceApi(this.hub,method,url);
      const thread=/^\/tasks\/([^/]+)\/events$/.exec(url.pathname)?.[1];
      if(thread){
        if(!this.store.getTask(thread))throw new HttpError(404,'볼 수 있는 스레드가 아닙니다');
        return workspaceApi(this.hub,method,url);
      }
    }
    throw new HttpError(405,'공유 작업공간에서 지원하지 않는 요청입니다');
  }

  /** Changes something on the shared server, or answers an approval waiting on this computer. */
  async act(method:string,url:URL,body:Body,operation?:unknown):Promise<WorkspaceResult>{
    this.requireReady();
    const [area,id,action,item,...more]=url.pathname.split('/').slice(1).map(part=>{
      try{return decodeURIComponent(part);}catch{throw new HttpError(400,'주소를 확인하세요');}
    });
    const route=more.length?'':[method,area,action].join(' ');
    try{
      if(route==='POST tasks messages'&&item===undefined)return {status:200,body:await this.reply(id,body,operation)};
      if(route==='POST tasks '&&id===undefined)return {status:200,body:await this.start(body,operation)};
      if(route==='POST approvals '&&item===undefined)return {status:200,body:this.decide(id,body)};
      if(route==='POST tasks interrupt'&&item===undefined)return {status:200,body:await this.interrupt(id,body)};
      if(route==='DELETE tasks queue')return {status:200,body:await this.withdraw(id,Number(item))};
    }catch(error){
      if(error instanceof LoginRefused){this.deny();this.requireReady();}
      // A page takes 401 as its own sign-in to this hub.
      if(error instanceof HttpError&&error.status!==401)throw error;
      throw new HttpError(502,'공유 서버의 응답을 확인하지 못했습니다. 상태를 확인한 뒤 다시 시도하세요');
    }
    throw new HttpError(405,'공유 작업공간에서 지원하지 않는 요청입니다');
  }

  private requireOnline(){
    if(!this.connected||!this.options.online())throw new HttpError(503,'공유 서버와 연결이 끊겨 처리하지 못했습니다');
  }

  /** The same operation ID makes the server answer with the request it already has. */
  private key(operation:unknown){
    if(typeof operation!=='string'||!/^[\w-]{8,100}$/.test(operation))throw new HttpError(400,'요청 ID가 필요합니다');
    return operation;
  }

  /** What a message asks for, by the rules the page showed it with. */
  private async request(member:()=>Pick<SyncProject,'role'|'writeEpoch'>,body:Body,key:string,fresh=false):Promise<Asked>{
    const {text}=body,skills=this.options.skills.names();
    if(typeof text!=='string')throw new HttpError(400,'요청할 내용을 입력하세요');
    const parse=(catalogs:ModelLists['catalogs'])=>
      readSharedRequest(text,{write:body.write===true,role:member().role,engines:ENGINES,skills,modelTags:catalogModelTags([catalogs],skills)});
    // Text that names no model or effort, and has nothing left that may, means the same with any list.
    const plain=parse({}),wait=[plain.model,plain.effort,body.model,body.effort,unreadTag(plain.text)].some(x=>x!==undefined);
    // Read once: what is judged below and when it is sent must not know more than the tags were read with.
    const models=await this.options.models(wait),{catalogs}=models;
    const read=parse(catalogs),tags:TagsRead={models,engine:read.engine};
    if(read.problem)throw new HttpError(400,read.problem);
    // The page may know other tags, and then showed another right than this request would have.
    if(body.shown_write!==read.write){
      // A `#write` after a model's tag goes unread with it.
      await this.options.check({key,engine:body.engine as CollaborationEngine,text:read.text},tags);
      throw new HttpError(409,'화면에 표시한 권한과 실제 권한이 다릅니다. 표시를 다시 확인하고 보내세요');
    }
    const chosen=read.write&&!read.typedWrite?body.write_epoch:undefined;
    if(read.write&&!read.typedWrite){
      // The server does not compare a missing value.
      if(!Number.isSafeInteger(chosen)||Number(chosen)<0)throw new HttpError(400,'쓰기 권한 확인값을 확인하세요');
      // The right to write ended since it was chosen, even if it is back by now. A server that compares it too
      // also knows a request it already has, but refuses a first one only after its thread was made.
      if(chosen!==member().writeEpoch&&(fresh||!await this.guarded()))throw new HttpError(409,'쓰기 권한이 바뀌었습니다. 쓰기를 다시 고르세요');
    }
    checkInputSize(read.text);
    // A tag for another engine or model leaves what was chosen for the first one behind.
    const engine=read.engine??body.engine as CollaborationEngine,same=engine===body.engine&&read.model===undefined;
    const named=read.model===undefined?same?body.model:undefined:modelReference(read.model)?.id??read.model;
    const model=(typeof named==='string'?modelId(engine,named,catalogs):named) as string|undefined;
    const effort=(read.effort??(same?body.effort:undefined)) as string|undefined;
    const request={engine,text:read.text,...(model!==undefined&&{model}),...(effort!==undefined&&{effort}),
      ...(chosen!==undefined&&{writeEpoch:chosen as number})};
    await this.options.check({key,...request},tags);
    return {request,read:tags};
  }

  /** What I may do in a project now. It may be gone since the request came in. */
  private member(project:string){
    const found=this.projects.get(project);
    if(!found)throw new HttpError(404,'볼 수 있는 프로젝트가 아닙니다');
    return found;
  }

  /** Whether the server compares `writeEpoch` itself. Asked each time, as it may have gone back to an earlier version. */
  private async guarded(){return (await this.call({action:'catalog'},this.options.send))?.requestGuards===true;}

  private async submit(project:string,thread:string,key:string,{request,read}:Asked,more:{takeover?:number;reference?:LineReference}={}){
    return {...await this.sent({action:'submit',project,input:{key,thread,...request,...more}},read),task_id:thread};
  }

  /** What the page hears about a request that has just gone out with this. */
  private async sent(body:Body,read:TagsRead){
    const {latest}=this;
    const {thread,seq,state,notice,existing}=await this.call(body,body=>this.options.send(body,read))
      .catch(error=>{throw error instanceof HttpError&&error.status===409&&error.message===SAME_ID?new HttpError(409,EARLIER_ACCEPTED):error;});
    // Sent again, it may be a request that was cancelled since: then nothing will run.
    // An earlier server does not say that it already had it, but its number is then no new one.
    return {task_id:String(thread),seq:Number(seq),...((existing===true||Number(seq)<=latest)&&{existing:true}),...(state==='cancelled'&&{state}),...(notice!==undefined&&{notice:String(notice)})};
  }

  private async reply(id:string,body:Body,operation:unknown){
    this.requireOnline();
    const key=this.key(operation),thread=this.threads.get(id),{takeover}=body;
    if(!thread)throw new HttpError(404,'볼 수 있는 스레드가 아닙니다');
    if(takeover!==undefined&&(!Number.isSafeInteger(takeover)||Number(takeover)<1))throw new HttpError(400,'인수할 요청 번호를 확인하세요');
    const reference=body.reference===undefined?undefined:lineReference(body.reference);
    const sent=await this.submit(thread.project,id,key,await this.request(()=>this.member(thread.project),body,key),
      {...(takeover!==undefined&&{takeover:takeover as number}),...(reference&&{reference})});
    // It is sent, whether or not it can be read back at once.
    if(this.threads.get(id)===thread)await this.read(id,thread).catch(()=>this.wake());
    return sent;
  }

  /** Makes a thread with its first request. It appears with the next check. */
  private async start(body:Body,operation:unknown){
    this.requireOnline();
    if(body.path!==undefined)return this.startFolder(body,this.key(operation));
    const key=this.key(operation),project=String(body.project_id);
    this.member(project);
    const {visibility='project',users=[]}=body,asked=await this.request(()=>this.member(project),body,key,!this.created.has(key));
    const title=requestText(asked.request.text).replace(/[\0-\x1f]+/g,' ').trim().slice(0,60);
    const input=JSON.stringify([project,title,visibility,users]);
    let made=this.created.get(key);
    if(!made){
      made={input,thread:this.call({action:'createThread',project,title,visibility,users,key},this.options.send)};
      this.created.set(key,made);
      made.thread.catch(()=>this.created.delete(key));
      if(this.created.size>100)this.created.delete(this.created.keys().next().value!);
    }
    if(made.input!==input)throw new HttpError(409,SAME_ID);
    try{return await this.submit(project,await made.thread,key,asked);}
    finally{this.wake();}
  }

  /** A folder of the server: its project, made if there is none, gets a thread with this request. */
  private async startFolder(body:Body,key:string){
    const {path,alias}=body;
    if(typeof path!=='string'||!path.startsWith('~/'))throw new HttpError(400,'서버의 ~/로 시작하는 폴더를 입력하세요');
    // The server knows the role there. A choice to write was made just now, for a project this page cannot see yet.
    const {request:{writeEpoch:_,...request},read}=await this.request(()=>({role:'Owner',writeEpoch:0}),body,key);
    try{return await this.sent({action:'startProject',path,key,...request,...(alias!==undefined&&{alias})},read);}
    finally{this.reload();}
  }

  /** The request as the server has it now, not as it was at the last check. */
  private async open(id:string,seq:unknown){
    this.requireOnline();
    const thread=this.threads.get(id);
    if(!thread?.loaded)throw new HttpError(404,'볼 수 있는 스레드가 아닙니다');
    if(!Number.isSafeInteger(seq)||Number(seq)<1)throw new HttpError(400,'중단하거나 취소할 요청 번호가 필요합니다');
    await this.read(id,thread);
    return thread.turns.find(t=>t.seq===seq&&(waiting(t.state)||active(t.state)));
  }

  /** Stops exactly the named request. One that already ended stops nothing, whatever runs by then. */
  private async interrupt(id:string,{seq,author}:Body){
    const turn=await this.open(id,seq);
    // One taken back before it started leaves no record at all.
    if(!turn)return {ok:true,stopped:!this.ended(id,Number(seq),'1')||this.ended(id,Number(seq),"json_extract(payload_json,'$.state')='interrupted'")};
    if(turn.author!==this.me&&(author!==turn.author||this.threadRole(id)!=='Owner'))
      throw new HttpError(403,`${this.names.get(this.threads.get(id)!.project)?.get(turn.author)??'이전 멤버'} 님의 요청입니다`);
    // An earlier try got through, though its answer did not.
    return turn.state==='stopping'?{ok:true,stopped:true}:this.cancel(id,turn.seq);
  }

  /** Takes back a request of mine that has not started. */
  private async withdraw(id:string,seq:number){
    const turn=await this.open(id,seq);
    if(!turn||turn.state==='stopping')throw new HttpError(409,'이미 끝났거나 취소된 요청입니다');
    if(turn.author!==this.me)throw new HttpError(403,'내 요청만 취소할 수 있습니다');
    if(!waiting(turn.state))throw new HttpError(409,'이미 실행을 시작했습니다. 멈추려면 중단하세요');
    return this.cancel(id,turn.seq);
  }

  private async cancel(id:string,seq:number){
    await this.call({action:'cancel',seq},this.options.send);
    const thread=this.threads.get(id);
    if(thread)await this.read(id,thread);
    // It may have finished just before the server received this.
    return {ok:true,stopped:!this.ended(id,seq,"kind='assistant' OR kind='status' AND json_extract(payload_json,'$.state')='error'")};
  }

  /** Whether the thread has a record of the request that matches. */
  private ended(id:string,seq:number,how:string){
    return !!this.store.database.prepare(`SELECT 1 FROM event WHERE task_id=? AND json_extract(payload_json,'$.shared.seq')=? AND (${how})`).get(id,seq);
  }

  private threadRole(id:string){return this.projects.get(this.threads.get(id)?.project??'')?.role;}

  /** Only what the card showed can be allowed, once, by its ID. */
  private decide(id:string,{allow,...rest}:Body){
    if(typeof allow!=='boolean'||Object.values(rest).some(v=>v!==undefined))
      throw new HttpError(400,'공유 요청은 허용 또는 거절만 할 수 있습니다');
    if(allow)this.requireOnline();
    if(this.store.getApproval(id)?.status!=='pending')throw new HttpError(409,'이미 종료된 승인입니다');
    try{this.options.decide(id,allow);}
    catch(error){this.endApproval(id,'cancelled');throw error;}
    this.endApproval(id,allow?'allowed':'denied');
    this.wake();
    return {ok:true};
  }

  private endApproval(id:string,status:Approval['status']){
    this.hub.atomic(()=>{
      this.store.setApprovalStatus(id,status);
      const approval=this.store.getApproval(id)!;
      this.hub.publish({type:'approval',approval});
      const thread=this.threads.get(approval.task_id);
      if(thread)this.settle(approval.task_id,thread,true);
    });
  }

  /** Shows what waits for my approval on this computer, and drops what no longer does. */
  private showApprovals(){
    const current=new Map(this.options.approvals().map(a=>[a.id,a]));
    for(const {id} of this.store.pendingApprovals())if(!current.has(id))this.endApproval(id,'cancelled');
    for(const [id,pending] of current){
      if(this.preparing.has(id)||this.store.getApproval(id))continue;
      this.preparing.add(id);
      // The next check tries again when the change could not be read.
      void this.showApproval(pending).catch(()=>{}).finally(()=>this.preparing.delete(id));
    }
  }

  private async showApproval(pending:PendingApproval){
    const found=()=>[...this.threads].find(([,t])=>t.loaded&&t.project===pending.project&&t.turns.some(x=>x.seq===pending.seq&&x.author===this.me));
    if(!found())return;
    const input=await this.proposed(pending),target=found();
    if(!target||!this.options.approvals().some(a=>a.id===pending.id))return;
    const [id,thread]=target;
    const approval:Approval={id:pending.id,session_id:id,task_id:id,tool_name:input.command===undefined?'Edit':'Bash',input,status:'pending',created_at:iso(Date.now())};
    this.hub.atomic(()=>{
      this.store.createApproval(approval);
      approval.queue_order=this.options.order(approval.id);
      this.hub.publish({type:'approval',approval});
      this.settle(id,thread,true);
    });
  }

  private async proposed({seq,project,proposal}:PendingApproval):Promise<SharedApprovalInput>{
    const shared={seq,server:this.options.server};
    if(proposal.action==='command')return {command:String(proposal.command),shared};
    const {path,revision,text}=proposal;
    try{
      const source=await this.call({action:'source',project,path});
      if(source.revision===revision&&typeof source.text==='string'&&typeof text==='string')
        return {file_path:path,diff:changedLines(path,source.text,text).diff,...(revision==='new'&&{created:true}),shared};
    }catch(error){
      // The server answered but cannot show that file; a lost connection is tried again instead.
      if(!(error instanceof HttpError)||error instanceof LoginRefused)throw error;
    }
    return {file_path:String(path),content:String(text),shared};
  }

  /** Delivers changes until the page closes or has to read everything again. */
  stream(signal:AbortSignal,opened:()=>void,receive:(message:HubMessage)=>void){
    return new Promise<void>(resolve=>{
      const end=AbortSignal.any([signal,this.streams.signal]);
      if(!this.live||end.aborted)return resolve();
      this.hub.bus.on('message',receive);
      end.addEventListener('abort',()=>{this.hub.bus.off('message',receive);resolve();},{once:true});
      opened();
    });
  }

  /** Pages connect again and read what is here then. */
  private restream(){this.streams.abort();this.streams=new AbortController();}

  /** The server no longer accepts this key: keep nothing it showed before. */
  deny(){
    if(this.stopped.signal.aborted)return;
    this.problem='denied';
    this.round++;
    this.queue=[];
    this.ready=this.connected=false;
    this.tag=undefined;
    this.remove([...this.threads.keys()],[...this.projects.keys()]);
    this.restream();
    this.names.clear();
  }

  /** Forgets the last list, so names changed on this computer apply on the next check. */
  reload(){this.tag=undefined;this.wake();}
  /** Checks now instead of at the next interval. */
  wake(){this.pause.abort();}

  close(){
    if(this.stopped.signal.aborted)return;
    this.rest();
    this.stopped.abort();
    this.hub.dispose();
    this.store.database.close();
    this.threads.clear();this.projects.clear();this.names.clear();
  }

  /** A rejected session may only have expired; the second attempt signs in again. */
  private async call(body:Body,send=this.options.call){
    const {round}=this;
    const attempt=async()=>{
      try{return await send(body);}
      finally{if(round!==this.round)throw new Error('더는 필요 없는 응답입니다');}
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
    // `reload` may clear the kept one before the answer comes.
    const {tag}=this;
    try{list=await this.call({action:'sync',tag});}
    catch(error){
      if(error instanceof HttpError&&error.status===404)this.problem='outdated';
      throw error;
    }
    if(typeof list?.tag!=='string'||(list.projects?!validProjects(list.projects)||typeof list.me!=='string':list.tag!==tag))
      throw new HttpError(502,'공유 서버의 응답을 확인하세요');
    if(list.projects){
      this.apply(list.me!,list.projects);
      this.tag=list.tag;
    }
    this.showApprovals();
    // Approvals exist only on this computer, so no `rev` announces them.
    for(const [id,thread] of this.threads)if(thread.turns.some(t=>t.author===this.me&&active(t.state)))this.settle(id,thread,false);
    this.problem=undefined;
    this.connected=true;
    this.checked=Date.now();
    // The server answers, so a first read this slow is that thread's own: open without it, and show it when it comes.
    for(const [id,thread] of this.threads)if(!thread.loaded&&!thread.failed&&thread.loading===this.round&&Date.now()-thread.begun>=INTERVAL){
      thread.failed=true;
      this.settle(id,thread,true);
    }
    this.queue=[...this.threads].filter(([,t])=>t.loading!==this.round&&(!t.loaded||t.failed||t.rev!==t.info.rev)&&t.retry<=Date.now())
      // Those that failed before must not keep the others waiting.
      .sort(([,a],[,b])=>Number(a.failed)-Number(b.failed));
    this.pump();
  }

  private apply(me:string,projects:SyncProject[]){
    const shown=(id:string)=>JSON.stringify(this.projects.has(id)&&this.sharedProject(id));
    const were=new Map([...this.projects.keys()].map(id=>[id,shown(id)]));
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
        this.names.set(project.id,new Map(project.members.map(m=>[m.id,m.name])));
        if(!known)this.store.createProject({id:project.id,name:project.name,root_path:'',created_at:iso(project.at??0)});
        else if(known.name!==project.name)this.store.renameProject(project.id,project.name);
        if(known?.name!==project.name||were.get(project.id)!==shown(project.id))
          this.hub.publish({type:'project',project:this.describe(this.store.getProject(project.id)!)});
      }
      for(const [id,{project,info}] of listed){
        const thread=this.threads.get(id);
        if(!thread)this.threads.set(id,{project:project.id,info,cursor:0,turns:[],loaded:false,failed:false,retry:0,begun:0,reads:0,applied:0});
        else{
          // Its records may have been read already, when they came after the last list.
          const later=thread.rev===info.rev&&thread.info.updated!==info.updated;
          thread.info=info;
          if(later||this.described(thread)!==before.get(id))this.settle(id,thread,true);
        }
      }
    });
  }

  /** What a thread shows besides its records, to publish it only when that changed. */
  private described({project,info}:Thread){
    const {name,role}=this.projects.get(project)!;
    return JSON.stringify([name,role,info.title,info.number,info.access]);
  }

  private sharedProject(id:string):SharedProjectInfo{
    const {role,writeEpoch,members}=this.projects.get(id)!;
    return {role,write_epoch:writeEpoch,me:this.me,members:members.map(({id,name,role})=>({id,name,role}))};
  }

  private describe(project:Project):Project{return {...project,shared:this.sharedProject(project.id)};}

  /** Access that ended can come back, so these are not announced as deleted. */
  private remove(threads:string[],projects:string[]){
    if(!threads.length&&!projects.length)return;
    this.hub.atomic(()=>{
      this.store.deleteTasks(threads);
      for(const id of projects)this.store.deleteProject(id);
      this.hub.publish({type:'access_revoked',taskIds:threads,projectIds:projects});
    });
    for(const id of threads)this.threads.delete(id);
    for(const id of projects){this.projects.delete(id);this.names.delete(id);}
    this.size=undefined;
  }

  /** Reads changed threads without holding up the next check, so ended access shows even while one is slow. */
  private pump(){
    while(this.slots>0&&this.queue.length){
      const [id,thread]=this.queue.shift()!;
      if(this.threads.get(id)===thread)void this.fetch(id,thread);
    }
    // Until every thread was read once, a missing one would look deleted.
    if(!this.ready&&this.connected&&[...this.threads.values()].every(t=>t.loaded||t.failed))this.ready=true;
  }

  private async fetch(id:string,thread:Thread){
    const {round}=this;
    thread.loading=round;
    thread.begun=Date.now();
    this.slots--;
    let held=true;
    const release=()=>{if(held){held=false;this.slots++;}};
    // Slow threads give their place to others; the time limit of a call bounds how many wait at once.
    const slow=setTimeout(()=>{release();this.pump();},INTERVAL);
    try{await this.load(id,thread);}
    catch(error){if(round===this.round&&error instanceof LoginRefused)this.deny();}
    finally{
      clearTimeout(slow);
      if(thread.loading===round)thread.loading=undefined;
      release();
      this.pump();
    }
  }

  private async load(id:string,thread:Thread){
    const {round}=this;
    const gone=()=>round!==this.round||this.threads.get(id)!==thread;
    try{
      await this.read(id,thread);
    }catch(error){
      if(gone()||error instanceof LoginRefused)throw error;
      // Access ended after the list was made; the next list no longer has it.
      if(error instanceof HttpError&&error.status===403)return;
      // One unreadable thread must not hold back the others, but a lost connection is not its fault.
      await this.call({action:'sync',tag:this.tag});
      if(gone())return;
      thread.retry=Date.now()+RETRY;
      if(!thread.failed){thread.failed=true;this.settle(id,thread,true);}
    }
  }

  /** An action reads the thread at once, also while a slower read is on its way. */
  private async read(id:string,thread:Thread){
    const start=++thread.reads;
    let rev:number|undefined;
    for(let more=true;more;){
      const page:ThreadPage=await this.call({action:'thread',project:thread.project,thread:id,after:thread.cursor});
      if(this.threads.get(id)!==thread)throw new HttpError(403,'접근이 끝난 스레드입니다');
      if(!validPage(page))
        throw new HttpError(502,'공유 서버의 응답을 확인하세요');
      // A change after the first page raises `rev` again, so this thread is read once more.
      rev??=page.rev;
      this.record(id,thread,page);
      for(const {seq} of [...page.turns,...page.entries])this.latest=Math.max(this.latest,seq);
      // Requests in a read that began earlier are older.
      if(start>=thread.applied){thread.applied=start;thread.turns=page.turns;}
      more=page.more;
    }
    if(start>=thread.applied)thread.rev=rev;
    Object.assign(thread,{loaded:true,failed:false,retry:0});
    this.settle(id,thread,true);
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
    if(last&&last.id>thread.cursor){
      thread.cursor=last.id;thread.last=last.kind;thread.lastSeq=last.seq;thread.engine=last.engine??thread.engine;
      this.size=undefined;
    }
  }

  private since(thread:Thread,at:number|null){
    return iso(at??this.projects.get(thread.project)?.at??0);
  }

  private event(id:string,thread:Thread,entry:TimedEntry):Event{
    const {seq,author,engine,model,effort,kind,text,reference,at}=entry;
    const shared:SharedEventInfo={seq,author,...(author===this.me&&{mine:true}),engine,model,effort,...(at===null&&{time_unknown:true})};
    const event=(kind:Event['kind'],payload:object)=>
      ({id:entry.id,session_id:id,task_id:id,ts:this.since(thread,at),kind,payload:{...payload,shared}});
    switch(kind){
      case 'question':
        Object.assign(shared,{write:writeRequested(text),reference});
        return event('user',{text:requestText(text)});
      case 'answer':return event('assistant',{text});
      case 'change':
        Object.assign(shared,{reference});
        return event('tool',{kind:'tool',toolUseId:'shared-'+entry.id,name:'Edit',input:{file_path:reference?.path,diff:text}});
      default:return event('status',{kind:'status',state:kind==='failure'?'error':'interrupted',detail:{message:text}});
    }
  }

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
    const problem=thread.last==='failure'?this.options.problems().find(p=>p.seq===thread.lastSeq)?.text:undefined;
    const mine=open.filter(t=>t.author===this.me),actions:SharedAction[]=[];
    if(mine.some(t=>t.state==='running'))actions.push('interrupt');
    if(mine.some(t=>waiting(t.state)))actions.push('cancel');
    if(role==='Owner'&&open.some(t=>t.author!==this.me&&t.state==='running'))actions.push('interrupt_other');
    if(role!=='Viewer'&&open.some(t=>t.author!==this.me&&t.state==='running'))actions.push('takeover');
    if(info.access?.creator===this.me&&!info.access.restrictedFork)actions.push('access');
    return {...view,source:'app',engine:open.at(-1)?.engine??thread.engine??null,runner_connected:this.connected,
      last_turn_input_id:view.last_user_message_id,
      queued:open.filter(t=>waiting(t.state)).map(t=>({id:String(t.seq),text:requestText(t.text),created_at:this.since(thread,t.at)})),
      shared:{failed:thread.failed,problem,actions,time_unknown:info.updated===null,
        access:info.access,
        requests:open.map(({seq,author,engine,model,effort,write,state,reference})=>({seq,author,engine,model,effort,write,state,reference}))}};
  }
}
