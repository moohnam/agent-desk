import {spawn,type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import type {CollaborationLink} from '../../../shared/collaboration.ts';
import {sshAddressKey} from '../../../shared/remote.ts';
import {HttpError} from '../errors.ts';
import {queueOrder} from '../queue-order.ts';
import type {SkillStore} from '../skills.ts';
import {agentPublicKeys,publicKey} from '../ssh-signature.ts';
import {SharedView} from './adapter.ts';
import {LoginRefused,personalClient,requestMembership,type TagsRead} from './client.ts';
import {personalModel} from './runner.ts';
import type {ModelLists,RunnerModels} from './execution.ts';
import {aliasClient} from './aliases.ts';
import type {ModelCatalogs} from '../../../shared/model-catalog.ts';

type Config=Pick<CollaborationLink,'id'|'address'|'port'|'workspace'>&{key:string};
type Body=Record<string,unknown>;
const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
export function validateLink(address:unknown,port:unknown,workspace:unknown){
  if(typeof address!=='string'||address.length>255||!/^([a-zA-Z0-9_][\w.-]*@)?[a-zA-Z0-9][\w.-]*$/.test(address))
    throw new HttpError(400,'SSH 호스트나 사용자@호스트를 입력하세요');
  if(typeof workspace!=='string'||!uuid.test(workspace))
    throw new HttpError(400,'워크스페이스 서버 ID를 확인하세요');
  if(typeof port!=='number'||!Number.isInteger(port)||port<1024||port>65535)
    throw new HttpError(400,'서버 포트를 확인하세요');
  return {address,port,workspace};
}

class Tunnel {
  private dir=mkdtempSync('/tmp/desk-ws-');
  readonly socket=join(this.dir,'rpc');
  private ssh?:ChildProcess;
  private stopped=false;
  private target:Pick<Config,'address'|'port'>;
  private disconnected:()=>void;
  constructor(target:Pick<Config,'address'|'port'>,disconnected:()=>void){
    this.target=target;
    this.disconnected=disconnected;
  }
  async open(){
    if(this.stopped)throw new HttpError(409,'연결이 종료됐습니다');
    if(!this.ssh){
      rmSync(this.socket,{force:true});
      const child=spawn('/usr/bin/ssh',['-N','-T','-S','none','-o','StrictHostKeyChecking=yes','-o','BatchMode=yes',
        '-o','ForwardAgent=no','-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=6','-o','ServerAliveInterval=15',
        '-o','ServerAliveCountMax=2','-L',this.socket+':127.0.0.1:'+this.target.port,'--',this.target.address],{stdio:'ignore'});
      this.ssh=child;
      const done=()=>{if(this.ssh===child){this.ssh=undefined;this.disconnected();}};
      child.once('error',done);child.once('close',done);
    }
    for(let i=0;i<90&&this.ssh&&!this.stopped;i++){
      if(existsSync(this.socket))return;
      await delay(100);
    }
    throw new HttpError(502,'SSH 연결을 확인하세요. 등록된 호스트 키와 포트 전달 권한이 필요합니다.');
  }
  close(){
    this.stopped=true;
    this.ssh?.kill();
    rmSync(this.dir,{recursive:true,force:true});
  }
}

type Route=Pick<Tunnel,'socket'|'open'|'close'>;
type OpenRoute=(target:Pick<Config,'address'|'port'>,disconnected:()=>void)=>Route;

class Link {
  readonly view:CollaborationLink;
  readonly tunnel:Route;
  private db:DatabaseSync;
  private catalogs:()=>ModelCatalogs;
  private models:()=>RunnerModels|undefined;
  private shared?:SharedView;
  private client:ReturnType<typeof personalClient>;
  private request:ReturnType<typeof aliasClient<TagsRead>>;
  private pending?:Promise<void>;
  private stopped=false;
  private requests=0;
  private lastCatalog=0;
  private next=0;
  constructor(root:string,config:Config,route:OpenRoute,catalogs:()=>ModelCatalogs,models:()=>RunnerModels|undefined){
    const {id,address,port,workspace,key}=config;
    this.catalogs=catalogs;this.models=models;
    const dir=join(root,id);
    mkdirSync(join(dir,'model'),{recursive:true,mode:0o700});
    this.db=new DatabaseSync(join(dir,'runner.sqlite'));
    this.view={id,address,port,workspace,fingerprint:publicKey(key).fingerprint,admin:false,connected:false,projects:[]};
    this.tunnel=route(this.view,()=>{this.view.connected=false;});
    const folder=join(dir,'model'),direct=personalModel(folder,catalogs);
    this.client=personalClient(this.db,key,workspace,{socketPath:this.tunnel.socket},direct,catalogs,{
      prepare:async(engine,choice)=>await models()?.prepare(folder,direct,engine,choice)??{choice,run:direct},
      read:()=>this.lists(true),notice:engine=>models()?.notice(engine)});
    this.request=aliasClient(this.db,(input,read?:TagsRead)=>this.client.ui(input,read));
  }
  private async lists(wait:boolean):Promise<ModelLists>{
    const models=this.models();
    return (wait?await models?.read():models?.lists())??{catalogs:this.catalogs(),away:false,expects:()=>false};
  }
  async refresh(){
    if(this.pending)return this.pending;
    this.pending=(async()=>{
      await this.tunnel.open();
      const result=await this.request({action:'catalog'});
      if(!Array.isArray(result?.projects))throw new HttpError(502,'워크스페이스 서버를 업데이트하세요');
      this.view.projects=result.projects;
      this.view.admin=result.admin===true;
      if(!this.view.connected)this.shared?.wake();
      this.view.connected=true;
      // Back after a failure: approvals may be waiting, so ask now.
      if(this.view.error)this.next=0;
      delete this.view.error;
      this.lastCatalog=Date.now();
    })().catch(e=>{
      if(e instanceof LoginRefused)this.shared?.deny();
      // An open page may fail here so often that tick never gets a turn.
      this.client.runner.lost();
      this.next=Date.now()+10000;
      this.view.connected=false;
      this.view.projects=[];
      this.view.admin=false;
      this.view.error=e instanceof HttpError?e.message:'워크스페이스 서버와 SSH 인증을 확인하세요';
      throw new HttpError(502,this.view.error);
    }).finally(()=>{this.pending=undefined;});
    return this.pending;
  }
  async tick(){
    if(this.stopped||Date.now()<this.next)return;
    try{
      if(!this.view.connected||Date.now()-this.lastCatalog>15000)await this.refresh();
      if(!this.stopped)await this.client.runner.poll();
    }catch(e){
      if(e instanceof LoginRefused)this.shared?.deny();
      this.client.runner.lost();
      this.view.connected=false;this.next=Date.now()+5000;
    }
  }
  /** This server as a desk workspace, made when a page first asks for shared work. */
  workspace({skills,order}:{skills:SkillStore;order:(link:string,id:string)=>number}){
    return this.shared??=new SharedView({skills,server:this.view.address,order:id=>order(this.view.id,id),online:()=>this.view.connected,
      call:aliasClient(this.db,input=>this.client.call(input)),send:(input,read)=>this.send(input,read),
      check:(input,read)=>this.client.check(input,read),models:wait=>this.lists(wait),
      approvals:()=>this.client.runner.approvals(),problems:()=>this.client.runner.problems(),decide:(id,allow)=>this.client.runner.decide(id,allow)});
  }
  rest(){this.shared?.rest();}
  private async send(input:Body,read?:TagsRead){
    const result=await this.request(input,read);
    if(input.action==='startProject'){
      this.view.projects=[...this.view.projects.filter(p=>p.id!==result.id),{id:result.id,name:result.name}];
      this.shared?.reload();
    }
    return result;
  }
  async ui(input:Body){
    this.requests++;
    try{
      if(!this.view.connected)await this.refresh();
      if(input.action==='refresh'){await this.refresh();return this.view;}
      const result=await this.send(input);
      // Shown by the next check; ask for it now.
      if(['access','role','fork','invite','decideRequest','confirm','register'].includes(String(input.action)))this.shared?.wake();
      if(input.action==='register')await this.refresh().catch(()=>{});
      return result;
    }finally{this.requests--;}
  }
  blockers(){return this.client.runner.blockers();}
  get running(){return this.client.runner.running;}
  get busy(){return this.requests>0||this.client.runner.busy||!!this.pending;}
  close(){
    this.stopped=true;
    this.shared?.close();
    this.tunnel.close();
    this.client.runner.abort();
    const finish=()=>{
      if(!this.busy)this.db.close();
      else setTimeout(finish,250).unref();
    };
    finish();
  }
}

export class CollaborationLinks {
  private db:DatabaseSync;
  private root:string;
  private links=new Map<string,Link>();
  private adding=new Set<Link>();
  private joining=new Set<Route>();
  private route:OpenRoute;
  private timer:NodeJS.Timeout;
  private closed=false;
  /** This computer's model lists, as the desk last read them. */
  catalogs:()=>ModelCatalogs=()=>this.models?.catalogs()??{};
  /** This computer's own runner. Set once the desk is ready. */
  models?:RunnerModels;
  private watching=0;
  private desk:Parameters<Link['workspace']>[0];
  /** `route` reaches the server; tests replace the SSH tunnel. */
  constructor(db:DatabaseSync,root:string,skills:SkillStore,route:OpenRoute=(target,lost)=>new Tunnel(target,lost)){
    this.db=db;this.root=root;this.route=route;
    this.desk={skills,order:(link,id)=>queueOrder(db,link,'approval',id)};
    db.exec(`CREATE TABLE IF NOT EXISTS collaboration_links(
      id TEXT PRIMARY KEY,address TEXT NOT NULL UNIQUE,workspace TEXT NOT NULL UNIQUE,
      port INTEGER NOT NULL,key TEXT NOT NULL,enabled INTEGER NOT NULL)`);
    for(const row of db.prepare('SELECT * FROM collaboration_links WHERE enabled=1').all()){
      const config=row as unknown as Config;
      this.links.set(config.id,new Link(root,config,route,()=>this.catalogs(),()=>this.models));
    }
    this.timer=setInterval(()=>{for(const link of this.links.values())void link.tick();},1500);
    this.timer.unref();
  }
  list(){return [...this.links.values()].map(link=>link.view);}
  /** The shared servers as desk workspaces. Kept apart from `WorkspaceLinks`, which agents can search. */
  workspaces(){
    return [...this.links.values()].map(link=>{
      const workspace=link.workspace(this.desk);
      if(this.watching)void workspace.watch();
      return {link:link.view,workspace};
    });
  }
  workspace(id:string){return this.links.get(id)?.workspace(this.desk);}
  /** Keeps shared work current until the returned function is called. */
  watch(){
    this.watching++;
    this.workspaces();
    return ()=>{if(!--this.watching)for(const link of this.links.values())link.rest();};
  }
  blockers(){return [...this.links.values()].flatMap(link=>link.blockers());}
  /** A shared request is running here, also one that waits for an approval. */
  get running(){return [...this.links.values()].some(link=>link.running);}
  private async config(b:Body){
    const config=validateLink(b.address,b.port,b.workspace);
    const key=(await agentPublicKeys()).find(k=>k.fingerprint===b.fingerprint)?.key;
    if(!key)throw new HttpError(400,'이 기기의 ssh-agent에서 개인 키를 선택하세요');
    if(this.closed)throw new HttpError(409,'허브가 종료 중입니다');
    return {...config,key};
  }
  async join(b:Body){
    if(typeof b.token!=='string'||!/^[\w-]{43}$/.test(b.token)
      ||typeof b.name!=='string'||!b.name.trim()||b.name.length>100||/[\x00-\x1f]/.test(b.name)
      ||typeof b.project!=='string'||!uuid.test(b.project))
      throw new HttpError(400,'초대 링크와 참여자 이름을 확인하세요');
    const config=await this.config(b);
    const current=[...this.links.values()].find(l=>l.view.workspace===config.workspace);
    if(current&&(sshAddressKey(current.view.address)!==sshAddressKey(config.address)
      ||current.view.port!==config.port||current.view.fingerprint!==b.fingerprint))
      throw new HttpError(409,'기존 서버 주소, 포트와 개인 키를 확인하세요');
    const tunnel=current?.tunnel??this.route(config,()=>{});
    if(!current)this.joining.add(tunnel);
    try{
      await tunnel.open();
      return await requestMembership({socketPath:tunnel.socket},config.workspace,config.key,b.token,b.name.trim(),b.project);
    }finally{
      if(this.joining.delete(tunnel))tunnel.close();
    }
  }
  async add(b:Body){
    const config=await this.config(b);
    const {key}=config;
    const previous=this.db.prepare('SELECT * FROM collaboration_links WHERE workspace=? OR address=?').all(config.workspace,config.address);
    if(previous.length&&(previous.length>1||previous[0].enabled||previous[0].workspace!==config.workspace||previous[0].key!==key))
      throw new HttpError(409,'이미 등록된 서버입니다. 재연결에는 기존 서버 ID와 개인 키를 사용하세요');
    const id=previous.length?String(previous[0].id):randomUUID();
    const link=new Link(this.root,{...config,id},this.route,()=>this.catalogs(),()=>this.models);
    this.adding.add(link);
    try{
      await link.refresh();
      if(this.closed)throw new HttpError(409,'허브가 종료 중입니다');
      try{
        this.db.prepare(`INSERT INTO collaboration_links VALUES(?,?,?,?,?,1)
          ON CONFLICT(id) DO UPDATE SET enabled=1,address=excluded.address,port=excluded.port WHERE enabled=0`)
          .run(id,config.address,config.workspace,config.port,key);
        if(this.links.has(id))throw Error();
      }catch{throw new HttpError(409,'서버 주소 또는 ID가 이미 연결되어 있습니다');}
      this.links.set(id,link);
      return link.view;
    }catch(e){if(!this.closed)link.close();throw e;}
    finally{this.adding.delete(link);}
  }
  async dispatch(id:string,b:Body){
    const link=this.links.get(id);
    if(!link)throw new HttpError(404,'연결된 서버가 없습니다');
    if(b.action==='disconnect'){
      if(link.busy)throw new HttpError(409,'진행 중인 요청이 있습니다. 완료 후 다시 시도하세요.');
      this.db.prepare('UPDATE collaboration_links SET enabled=0 WHERE id=?').run(id);
      this.links.delete(id);link.close();return true;
    }
    return link.ui(b);
  }
  close(){
    this.closed=true;clearInterval(this.timer);
    for(const link of [...this.links.values(),...this.adding,...this.joining])link.close();
  }
}
