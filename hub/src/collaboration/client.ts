import {randomUUID} from 'node:crypto';
import {request} from 'node:http';
import type {DatabaseSync} from 'node:sqlite';
import {JOIN_NAMESPACE,joinMessage} from './invitations.ts';
import {publicKey,signWithAgent} from '../ssh-signature.ts';
import {HttpError} from '../errors.ts';
import {login} from './auth.ts';
import {PersonalRunner,type Prepare,type RunModel} from './runner.ts';
import {choiceProblem,engineName,installed,isSharedEngine,sharedEngines} from './engines.ts';
import type {CollaborationEngine,SharedEngines,Submitted,TurnInput} from '../../../shared/collaboration.ts';
import type {ModelCatalogs} from '../../../shared/model-catalog.ts';
import type {ModelLists} from './execution.ts';
import {MODEL_TAG} from '../../../shared/compose.ts';

type Transport={port:number}|{socketPath:string};
type Body=Record<string,unknown>;
/** What may be a model's tag at the start of the text; those that were understood are already gone. A number names an issue. */
export const unreadTag=(text:unknown)=>{
  // What follows `#write` on another line is code.
  const tag=/^(?:#write[^\S\n]+)?#(?!write\s)(\S+)/.exec(String(text))?.[1];
  return tag&&!/^\d+$/.test(tag)&&MODEL_TAG.test(tag.toLowerCase())?tag:undefined;
};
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

/** How the desk's own runner takes part, where there is one. */
export interface RunnerPart { prepare:Prepare; read():Promise<ModelLists>; notice(engine:string):string|undefined }
/** How the tags of a text were read. What checks the request later must judge by the same lists. */
export interface TagsRead {
  models:ModelLists;
  /** The engine a tag named, itself or by its model. */
  engine?:CollaborationEngine;
}

export function personalClient(db:DatabaseSync,key:string,workspace:string,transport:Transport,model:RunModel,catalogs:()=>ModelCatalogs=()=>({}),part?:RunnerPart){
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
  const runner=new PersonalRunner(db,call,model,part?.prepare);
  const allowed=new Set(['catalog','register','startProject','projects','state','createInvite','listInvites','cancelInvite','listRequests','decideRequest','invite','role','access','createThread','fork','source','files','browse','submit','cancel','confirm']);
  // An earlier server ignores a model without saying so. Ask again until it knows them.
  let engineChoice=false;
  const models=async():Promise<ModelLists>=>await part?.read()??{catalogs:catalogs(),away:false,expects:()=>false};
  const canChoose=async()=>engineChoice||=(await call({action:'catalog'}))?.engineChoice===true;
  /**
   * Refuses an engine, model or effort that cannot be used, before anything is sent or made for it.
   * A retry was checked when it was first sent, and the server may have it. keepChoice refuses another choice for its `key`.
   * `read`: tags were read from the text, so one that is left may name a model whose list was not there yet.
   */
  const check=async({key,engine,text,model,effort}:Pick<TurnInput,'engine'|'text'|'model'|'effort'>&{key?:string},read?:TagsRead)=>{
    const {catalogs:lists,away,expects}=read?.models??await models();
    const saved=key?runner.localChoice(key):undefined;
    // An engine that is not on this computer never gets a list, so nothing waits for it. The runner may find one that this process does not.
    const unread=(name:CollaborationEngine)=>!lists[name]?.updatedAt&&(installed(name)||expects(name));
    // Without a list, a short name or a model's tag cannot be read as it was the first time, so this may be the same request.
    const tag=unreadTag(text),first=!saved&&read&&tag;
    if(first||saved&&(saved.model!==model||saved.effort!==effort)){
      const needed:CollaborationEngine[]=tag?(['claude','codex'] as const).filter(name=>!read?.engine||name===read.engine)
        :model!==undefined&&saved?.effort===effort&&isSharedEngine(engine)?[engine]:[];
      // A first request waits only for a list the runner can give, or a text that starts like a tag could never be sent.
      const missing=needed.filter(name=>first?!lists[name]?.updatedAt&&expects(name):unread(name)),failed=missing.filter(name=>lists[name]?.error).map(engineName).join('와 ');
      if(missing.length)throw new HttpError(503,`모델 목록을 아직 확인하지 못해 ${first?`#${tag}이(가) 모델 태그인지`:'처음 보낸 요청과 같은지'} 알 수 없습니다. `+(
        away?'로컬 러너가 연결된 뒤 그대로 다시 시도하세요. 계속되면 러너가 실행 중인지 확인하세요'
        :failed?`이 컴퓨터에서 ${failed}의 설치와 로그인을 확인한 뒤 그대로 다시 시도하세요`
        :'잠시 뒤 그대로 다시 시도하세요')+(first?`. 태그가 아니면 #${tag}의 #을 빼고 보내세요`:''));
    }
    const problem=choiceProblem(engine,{model,effort},lists,!saved);
    if(problem)throw new HttpError(400,problem);
    if((engine==='pi'||model!==undefined||effort!==undefined)&&!await canChoose())
      throw new HttpError(409,'공유 서버를 업데이트해야 이 엔진과 모델을 고를 수 있습니다');
  };
  /** Tells the requester, and nobody else, what is not as chosen. The request is already in. */
  const told=(sent:any,...notices:(string|undefined)[])=>{
    const notice=notices.filter(Boolean).join(' ');
    return notice?{...sent,notice} satisfies Submitted:sent;
  };
  /** Pi's choice stays here, because a local model's name can be personal. */
  const submit=async(body:Body,read?:TagsRead)=>{
    const start=body.action==='startProject';
    const input=(start?body:body.input) as TurnInput;
    if(!input||typeof input!=='object')throw new HttpError(400,'요청 내용을 확인하세요');
    const {model,effort,...rest}=input,choice={model,effort};
    const local=input.engine==='pi',chosen=model!==undefined||effort!==undefined;
    if((local||chosen)&&(typeof input.key!=='string'||!input.key))throw new HttpError(400,'요청 내용을 확인하세요');
    await check(input,read);
    const account=part?.notice(input.engine);
    if(!local&&!chosen)return told(await call(body),account);
    const added=runner.keepChoice(input.key,choice);
    try{
      if(local)return await call(start?rest:{...body,input:rest});
      const sent=await call(body);
      if(sent.model===model&&sent.effort===effort)return told(sent,account);
      // The server went back to an earlier version. It has the request, so sending it again would not help.
      engineChoice=false;
      return told(sent,account,'공유 서버가 고른 모델과 노력을 받지 않아 기본값으로 실행될 수 있습니다. 요청은 이미 접수됐습니다.');
    }catch(e){
      // Refused, so not stored. After a lost response it may be, and the choice stays.
      if(added&&e instanceof HttpError&&e.status<500)runner.dropChoice(input.key);
      throw e;
    }
  };
  const ui=async(body:Body,read?:TagsRead)=>{
    if(body.action==='engines'){
      const [known,{catalogs}]=await Promise.all([canChoose(),models()]);
      return {engineChoice:known,engines:sharedEngines(catalogs,known)} satisfies SharedEngines;
    }
    if(body.action==='approve')return runner.decide(String(body.id),body.allow===true);
    if(typeof body.action!=='string'||!allowed.has(body.action))throw new HttpError(403,'개인 러너 전용 요청입니다');
    const data=await(body.action==='submit'||body.action==='startProject'?submit(body,read):call(body));
    if(body.action==='catalog')engineChoice=data.engineChoice===true;
    if(body.action==='state'){
      const active=new Set(data.turns.filter((t:{state:string})=>t.state==='running').map((t:{seq:number})=>t.seq));
      data.approvals=runner.approvals().filter(x=>x.project===body.project&&active.has(x.seq));
      data.problems=runner.problems();
    }
    return data;
  };
  return {ui,runner,call,check};
}
