import {createServer,type IncomingMessage, type ServerResponse} from 'node:http';
import {readBody,sameOrigin} from '../body.ts';
import {HttpError} from '../errors.ts';
import type {WorkspaceAuth} from './auth.ts';
import {Collaboration,field} from './service.ts';
import {registerProject,startProject,type Registration} from './registration.ts';
import {Invitations} from './invitations.ts';
import {Commands} from './commands.ts';

export function respond(res:ServerResponse,status:number,value:unknown) {
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'});
  res.end(JSON.stringify(value));
}
export function rpc(req:IncomingMessage,res:ServerResponse,handler:(body:any,token:string)=>Promise<unknown>,deskOrigin?:string) {
  void (async()=>{
    if(req.method!=='POST'||req.url!=='/rpc'||(!sameOrigin(req)&&(!deskOrigin||req.headers.origin!==deskOrigin))||!req.headers['content-type']?.startsWith('application/json'))
      throw new HttpError(403,'잘못된 요청입니다');
    const input=await readBody(req);
    if(!input||typeof input!=='object'||Array.isArray(input))throw new HttpError(400,'JSON 객체가 필요합니다');
    const result=await handler(input,req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]??'');
    respond(res,200,result??null);
  })().catch(e=>respond(res,e instanceof HttpError?e.status:500,{error:e instanceof HttpError?e.message:'작업공간 요청을 처리하지 못했습니다'}));
}

export function workspaceServer(s:Collaboration,auth:WorkspaceAuth,registration?:Registration){
  const commands=new Commands(s.db),invites=new Invitations(s,auth);
  return createServer((req,res)=>rpc(req,res,async(b,token)=>{
    if(b.action==='joinChallenge')return invites.challenge(b);
    if(b.action==='joinRequest')return invites.request(b.id,b.signature);
    if(b.action==='challenge')return auth.ssh.challenge(b.fingerprint,b.workspace);
    if(b.action==='authenticate'){
      const {token,expires,workspaceId,peer}=await auth.ssh.authenticateChallenge(b.id,b.signature);
      return {token,expires,workspaceId,id:peer.peerId};
    }
    const a={...auth.identify(token),device:field(b.device)};
    const {project:p,seq,lease}=b;
    const owner=()=>{
      if(auth.identify(token).id!==a.id||s.member(p,a.id).role!=='Owner')throw new HttpError(403,'소유자 권한이 필요합니다');
    };
    switch(b.action){
      // `engineChoice`: requests may name any engine, a model and an effort. A server without it ignores the last two.
      // `requestGuards`: `createThread` takes a `key` and `submit` a `writeEpoch`. A server without it ignores both.
      case 'catalog':return {admin:registration?.admin===a.id,projects:s.projects(a),engineChoice:true,requestGuards:true};
      case 'startProject':return startProject(s,registration,a,b);
      case 'register':return registerProject(s,registration,a.id,b);
      case 'projects':return s.projects(a);
      case 'state':return s.state(a,p,b.thread,b.after);
      case 'sync':return s.sync(a,b.tag);
      case 'thread':return s.thread(a,p,b.thread,b.after);
      case 'createInvite':owner();return invites.create(p);
      case 'listInvites':owner();return invites.links(p);
      case 'cancelInvite':owner();invites.cancel(p,b.id);return;
      case 'listRequests':owner();return invites.list(p);
      case 'decideRequest':return invites.decide(a,p,b.id,b.role,owner);
      case 'invite':{
        owner();
        if(b.role!=='Viewer'&&b.role!=='Editor')throw new HttpError(400,'역할을 선택하세요');
        const name=field(b.name);
        const id=await auth.enroll(name,b.key,owner);
        owner();
        return invites.addMember(a,p,id,name,b.role,b.key);
      }
      case 'role':{
        owner();
        s.member(p,b.user);
        s.change(a,p,b.user,'',b.role);
        commands.cancelStopped(s);return;
      }
      case 'access':
        s.setAccess(a,p,b.thread,b.visibility,b.users,b.version);
        commands.cancelStopped(s);return;
      case 'createThread':
        if(!b.visibility||!Array.isArray(b.users))throw new HttpError(400,'공개 범위를 선택하세요');
        return s.fork(a,p,b.title,undefined,b.visibility,b.users,b.key);
      case 'fork':return s.fork(a,p,b.title,b.parent,undefined,undefined,b.key);
      case 'source':return s.file(a,p,b.path);
      case 'browse':return s.browse(a,p,b.folder,b.after);
      case 'files':return s.list(a,p);
      case 'submit':{
        const result=s.submit(a,p,b.input);
        commands.cancelStopped(s);return result;
      }
      case 'cancel':s.cancel(a,seq);commands.cancelStopped(s);return;
      case 'confirm':return s.confirm(a,seq,b.reference);
      case 'pending':return s.db.prepare(`SELECT seq,project,thread,engine,state,model,effort,request_key AS key FROM turns WHERE author=? AND device=?
          AND state IN ('queued','confirm','running','stopping') ORDER BY seq`).all(a.id,a.device);
      case 'claim':return s.claim(a,p,b.thread,b.after,b.seq,b.attempt);
      case 'check':s.active(a,seq,lease);return true;
      case 'edit':
        if(commands.busy(seq))throw new HttpError(409,'명령 실행 중입니다');
        return s.edit(a,seq,lease,b.path,b.revision,b.text);
      case 'command':return commands.run(s,a,seq,lease,b.command);
      case 'finish':
      case 'stopped':{
        if(commands.busy(seq))throw new HttpError(409,'명령 종료를 확인 중입니다');
        if(b.action==='stopped')return s.stopped(a,seq,lease);
        return s.finish(a,seq,lease,b.result,b.failed===true);
      }
      default:throw new HttpError(404,'지원하지 않는 요청입니다');
    }
  }));
}
