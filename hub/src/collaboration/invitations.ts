import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {SshKeyAlreadyRegistered} from '../ssh-authority.ts';
import {HttpError} from '../errors.ts';
import {publicKey,verifySignature} from '../ssh-signature.ts';
import type {WorkspaceAuth} from './auth.ts';
import {atomic} from './queue.ts';
import {field,type Actor,type Collaboration} from './service.ts';

export const JOIN_NAMESPACE='agent-desk-project-join-v1';
const nonce=()=>randomBytes(32).toString('base64url');
const digest=(token:string)=>createHash('sha256').update(token).digest('hex');
export function joinMessage(workspace:string,token:string,name:string,key:string,id:string,expires:number,project:string){
  return JSON.stringify({workspace,project,invite:digest(token),name:name.trim(),fingerprint:publicKey(key).fingerprint,id,expires});
}

type Challenge={project:string;token:string;name:string;key:string;expires:number;message:string};
type Request={id:string;project:string;name:string;key:string;fingerprint:string};

export class Invitations {
  private service:Collaboration;
  private auth:WorkspaceAuth;
  private challenges=new Map<string,Challenge>();
  constructor(service:Collaboration,auth:WorkspaceAuth){
    this.service=service;
    this.auth=auth;
    service.db.exec(`
      CREATE TABLE IF NOT EXISTS project_invites(hash TEXT PRIMARY KEY,project TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS join_requests(id TEXT PRIMARY KEY,project TEXT NOT NULL,name TEXT NOT NULL,
        key TEXT NOT NULL,fingerprint TEXT NOT NULL,at INTEGER NOT NULL,UNIQUE(project,fingerprint));`);
  }
  create(project:string){
    const token=nonce(),expires=Date.now()+7*86400000;
    this.service.db.prepare('DELETE FROM project_invites WHERE expires<=?').run(Date.now());
    this.service.db.prepare('INSERT INTO project_invites VALUES(?,?,?)').run(digest(token),project,expires);
    return {id:digest(token),token,expires};
  }
  /** The links that still work. Their tokens are not kept, so a link cannot be shown again. */
  links(project:string){
    return this.service.db.prepare('SELECT hash AS id,expires FROM project_invites WHERE project=? AND expires>? ORDER BY expires DESC').all(project,Date.now());
  }
  /** Ends a link at once. Requests already made with it stay for the owner to decide. */
  cancel(project:string,id:string){
    this.service.db.prepare('DELETE FROM project_invites WHERE project=? AND hash=?').run(project,field(id));
  }
  private check(project:string,token:string){
    if(!this.service.db.prepare('SELECT 1 FROM project_invites WHERE hash=? AND project=? AND expires>?')
      .get(digest(token),project,Date.now()))throw new HttpError(403,'유효하지 않거나 만료된 초대 링크입니다');
  }
  challenge(input:{workspace:string;project:string;token:string;name:string;key:string}){
    const {workspace}=input,project=field(input.project),token=field(input.token);
    if(workspace!==this.auth.ssh.workspaceId)throw new HttpError(403,'초대받은 서버 ID를 확인하세요');
    this.check(project,token);
    const {key}=publicKey(input.key),name=field(input.name,100);
    const now=Date.now();
    for(const [id,item] of this.challenges)if(item.expires<=now)this.challenges.delete(id);
    if(this.challenges.size>=128)throw new HttpError(429,'잠시 뒤 다시 신청하세요');
    const id=nonce(),expires=now+60000;
    const message=joinMessage(workspace,token,name,key,id,expires,project);
    this.challenges.set(id,{project,token,name,key,expires,message});
    return {id,expires};
  }
  async request(id:string,signature:unknown){
    const item=this.challenges.get(id);
    this.challenges.delete(id);
    if(!item||item.expires<=Date.now()||!await verifySignature(item.key,item.message,signature,JOIN_NAMESPACE)||item.expires<=Date.now())
      throw new HttpError(401,'참여 요청 서명을 확인할 수 없습니다');
    const {project,token,key,name}=item;
    this.check(project,token);
    const {fingerprint}=publicKey(key);
    const peer=this.auth.ssh.peers().find(p=>p.fingerprint===fingerprint);
    if(peer?.revoked)throw new HttpError(403,'취소된 공개키입니다');
    const db=this.service.db;
    if(peer&&db.prepare('SELECT 1 FROM members WHERE project=? AND user=? AND role IS NOT NULL').get(project,peer.peerId))
      return {status:'member'};
    db.prepare(`INSERT INTO join_requests VALUES(?,?,?,?,?,?) ON CONFLICT(project,fingerprint) DO NOTHING`)
      .run(randomUUID(),project,name,key,fingerprint,Date.now());
    return {status:'pending'};
  }
  list(project:string){
    return this.service.db.prepare('SELECT id,name,fingerprint,at FROM join_requests WHERE project=? ORDER BY at').all(project);
  }
  addMember(actor:Actor,project:string,id:string,name:string,role:'Editor'|'Viewer',key:string){
    const db=this.service.db;
    return atomic(db,()=>{
      if(db.prepare('SELECT 1 FROM members WHERE project=? AND user=? AND role IS NOT NULL').get(project,id))
        throw new HttpError(409,'이미 참여 중인 키입니다');
      this.service.change(actor,project,id,name,role);
      db.prepare('DELETE FROM join_requests WHERE project=? AND fingerprint=?').run(project,publicKey(key).fingerprint);
    });
  }
  async decide(actor:Actor,project:string,id:string,role:unknown,owner:()=>void){
    owner();
    const db=this.service.db;
    const requestId=field(id);
    const read=()=>{
      const row=db.prepare('SELECT * FROM join_requests WHERE project=? AND id=?').get(project,requestId);
      if(!row)throw new HttpError(409,'이미 처리했거나 없는 신청입니다');
      return row as Request;
    };
    const {key,name,fingerprint}=read();
    const remove=()=>db.prepare('DELETE FROM join_requests WHERE project=? AND id=?').run(project,requestId);
    if(role===null){remove();return;}
    if(role!=='Viewer'&&role!=='Editor')throw new HttpError(400,'Viewer 또는 Editor 역할을 선택하세요');
    const ssh=this.auth.ssh;
    const known=()=>ssh.peers().find(p=>p.fingerprint===fingerprint&&!p.revoked);
    const approve=()=>atomic(db,()=>{
      owner();
      read();
      const peer=known();
      if(!peer)throw new HttpError(403,'신청한 공개키를 확인하세요');
      this.addMember(actor,project,peer.peerId,name,role,key);
    });
    if(known()){approve();return;}
    const admin=ssh.peers().find(p=>p.admin&&!p.revoked);
    if(!admin)throw new HttpError(403,'서버 관리자 등록이 필요합니다');
    // 등록의 SAVEPOINT 안에서 현재 오너와 신청을 다시 확인하고 프로젝트 권한도 함께 확정한다.
    try{
      await ssh.register({name,ownerName:name,publicKey:key},admin.peerId,undefined,owner,approve);
    }catch(error){
      // 다른 프로젝트가 키 검증 중 먼저 등록했으면 이 프로젝트의 신청과 권한을 다시 확인한다.
      if(!(error instanceof SshKeyAlreadyRegistered)||!known())throw error;
      approve();
    }
  }
}
