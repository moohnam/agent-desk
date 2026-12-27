import {randomUUID} from 'node:crypto';
import {request} from 'node:http';
import type {DatabaseSync} from 'node:sqlite';
import {JOIN_NAMESPACE,joinMessage} from './invitations.ts';
import {publicKey,signWithAgent} from '../ssh-signature.ts';
import {HttpError} from '../errors.ts';
import {login} from './auth.ts';
import {PersonalRunner,type RunModel} from './runner.ts';

type Transport={port:number}|{socketPath:string};
type Body=Record<string,unknown>;
/** The server does not know this key, or no longer accepts it. An expired session or a failed signature is not this. */
export class LoginRefused extends HttpError {}

function rpc(transport:Transport,body:Body,token?:string){
  return new Promise<any>((resolve,reject)=>{
    const req=request({...transport,host:'127.0.0.1',path:'/rpc',method:'POST',agent:false,
      signal:AbortSignal.timeout(body.action==='command'?90000:15000),
      headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})}},res=>{
      const parts:Buffer[]=[];
      let size=0;
      res.on('error',reject);
      res.on('data',(chunk:Buffer)=>{
        size+=chunk.length;
        if(size>64*1024*1024)res.destroy(Error('공유 기록 응답이 너무 큽니다'));
        else parts.push(chunk);
      });
      res.on('end',()=>{
        try{
          const value=JSON.parse(Buffer.concat(parts).toString());
          if(res.statusCode!==200)throw new HttpError(res.statusCode??502,value?.error??'서버 요청 실패');
          resolve(value);
        }catch(e){reject(e);}
      });
    });
    req.on('error',reject);
    req.end(JSON.stringify(body));
  });
}

export async function requestMembership(transport:Transport,workspace:string,key:string,token:string,name:string,project:string){
  const challenge=await rpc(transport,{action:'joinChallenge',workspace,token,name,key,project});
  const {id,expires}=challenge??{};
  if(typeof id!=='string'||!/^[\w-]{43}$/.test(id)||!Number.isSafeInteger(expires)||expires<=Date.now()||expires>Date.now()+120000)
    throw new HttpError(401,'참여 신청 서명 요청을 확인하세요');
  const message=joinMessage(workspace,token,name,key,id,expires,project);
  const signature=await signWithAgent(key,message,JOIN_NAMESPACE);
  const result=await rpc(transport,{action:'joinRequest',id,signature});
  if(result?.status!=='pending'&&result?.status!=='member')throw new HttpError(502,'참여 신청 응답을 확인하세요');
  return {status:result.status};
}

export function personalClient(db:DatabaseSync,key:string,workspace:string,transport:Transport,model:RunModel){
  db.exec('CREATE TABLE IF NOT EXISTS identity(workspace TEXT,fingerprint TEXT,device TEXT)');
  const fingerprint=publicKey(key).fingerprint;
  if(!db.prepare('SELECT 1 FROM identity').get())
    db.prepare('INSERT INTO identity VALUES(?,?,?)').run(workspace,fingerprint,randomUUID());
  const identity=db.prepare('SELECT * FROM identity WHERE workspace=? AND fingerprint=?').get(workspace,fingerprint);
  if(!identity)throw Error('개인 키와 작업공간별로 별도 디렉터리를 지정하세요');
  const device=identity.device;
  let session:{token:string;expires:number}|undefined,signing:Promise<any>|undefined;
  const post=(body:Body,token?:string)=>rpc(transport,{...body,device},token).catch(error=>{
    if(body.action==='challenge'&&error instanceof HttpError&&error.status===401)throw new LoginRefused(401,error.message);
    if(error instanceof HttpError&&error.status===401&&token===session?.token)session=undefined;
    throw error;
  });
  const call=async(body:Body)=>{
    if(!session||Date.now()+30000>=session.expires){
      signing??=login(post,key,workspace).finally(()=>{signing=undefined;});
      session=await signing;
    }
    return post(body,session!.token);
  };
  const runner=new PersonalRunner(db,call,model);
  const allowed=new Set(['catalog','register','startProject','projects','state','createInvite','listRequests','decideRequest','invite','role','access','createThread','fork','source','files','browse','submit','cancel','confirm']);
  const ui=async(body:Body)=>{
    if(body.action==='approve')return runner.decide(String(body.id),body.allow===true);
    if(typeof body.action!=='string'||!allowed.has(body.action))throw new HttpError(403,'개인 러너 전용 요청입니다');
    const data=await call(body);
    if(body.action==='state'){
      const active=new Set(data.turns.filter((t:{state:string})=>t.state==='running').map((t:{seq:number})=>t.seq));
      data.approvals=runner.approvals().filter(x=>x.project===body.project&&active.has(x.seq));
      data.problems=runner.problems();
    }
    return data;
  };
  return {ui,runner,call};
}
