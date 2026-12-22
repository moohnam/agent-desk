import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {SshAuthority} from '../ssh-authority.ts';
import {publicKey,signWithAgent,validatePublicKey,SSH_NAMESPACE} from '../ssh-signature.ts';
import {HttpError} from '../errors.ts';

export class WorkspaceAuth {
  readonly ssh:SshAuthority;
  constructor(db:DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS workspace_peer(id TEXT PRIMARY KEY,name TEXT,token_hash TEXT,revoked INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS instance(id TEXT PRIMARY KEY);`);
    if(!db.prepare('SELECT id FROM instance').get())db.prepare('INSERT INTO instance VALUES(?)').run(randomUUID());
    this.ssh=new SshAuthority(db,String(db.prepare('SELECT id FROM instance').get()!.id));
  }
  async enroll(name:string,key:string,authorize:()=>void){
    authorize();
    const {fingerprint}=await validatePublicKey(key);
    authorize();
    const known=this.ssh.peers().find(p=>p.fingerprint===fingerprint&&!p.revoked);
    if(known)return known.peerId;
    const admin=this.ssh.peers().find(p=>p.admin);
    return (await this.ssh.register({ownerName:name,name,publicKey:key},admin?.peerId,undefined,authorize)).peerId;
  }
  identify(token:string) {
    const id=this.ssh.authenticate(token);
    return {id,device:id};
  }
}

export async function login(call:(body:Record<string,unknown>)=>Promise<any>,key:string,workspace:string) {
  const {fingerprint}=publicKey(key);
  const c=await call({action:'challenge',workspace,fingerprint});
  const parsed=JSON.parse(c.message);
  const expected={version:1,namespace:SSH_NAMESPACE,workspaceId:workspace,peerId:parsed.peerId,fingerprint,nonce:c.id,expires:c.expires};
  if(typeof parsed.peerId!=='string'||JSON.stringify(expected)!==c.message||typeof c.id!=='string'||!Number.isSafeInteger(c.expires)||c.expires<=Date.now())
    throw new HttpError(401,'작업공간 SSH 인증 요청을 확인하세요');
  return call({action:'authenticate',id:c.id,signature:await signWithAgent(key,c.message)});
}
