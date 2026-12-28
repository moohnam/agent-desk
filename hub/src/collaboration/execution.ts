// Runs shared requests on this computer's runner, with the desk's default account and models.
import {setTimeout as delay} from 'node:timers/promises';
import type {CollaborationEngine,ModelChoice} from '../../../shared/collaboration.ts';
import type {ModelCatalogs} from '../../../shared/model-catalog.ts';
import type {SharedModelCall,SharedModelInfo,SharedModelReply} from '../../../shared/shared-model.ts';
import {defaultModel} from './engines.ts';
import {checkLogin,claudeLogin,hasSession,LocalProblem,type Execution,type RunModel} from './runner.ts';

/** The local workspace, in this process or behind HTTP. */
export interface ModelService {
  info():SharedModelInfo|Promise<SharedModelInfo>;
  call(call:Exclude<SharedModelCall,{action:'info'}>,signal:AbortSignal):Promise<SharedModelReply>;
}
/** This computer's model lists and what is known about them, from one reading. */
export interface ModelLists {
  catalogs:ModelCatalogs;
  /** No runner is connected, or the local workspace that knows has not answered yet. */
  away:boolean;
  /** Whether the runner can still give this engine's list. It looks for every engine, and says when one is not there. */
  expects(engine:string):boolean;
}
/** How long a request waits for a runner that is restarting or preparing an update. */
const START_MS=120_000;
const FRESH_MS=15_000;
const PLAN_MS=15_000;

export class RunnerModels {
  private service:ModelService;
  private enabled:()=>boolean;
  private last?:SharedModelInfo;
  private readAt=0;
  private reading?:Promise<void>;
  /** `enabled` false: the gateway runs the CLIs itself, with their own logins, as before. */
  constructor(service:ModelService,enabled:()=>boolean){this.service=service;this.enabled=enabled;}
  /** Reads the lists again once they are old. In this process that costs nothing. A failure keeps the last ones. */
  async fresh(){
    // Without a runner the lists say little, so they are not kept.
    if(this.last?.supported!==undefined&&Date.now()-this.readAt<FRESH_MS)return;
    if(this.reading)return this.reading;
    let info;
    try{info=this.service.info();}catch{return;}
    if(!(info instanceof Promise)){this.last=info;return;}
    return this.reading=info.then(last=>{this.last=last;this.readAt=Date.now();},()=>{/* The local workspace is away. */})
      .finally(()=>{this.reading=undefined;});
  }
  /** The lists after reading them again if they are old. */
  async read(){await this.fresh();return this.lists();}
  /** The lists as last read. A later reading does not change them. */
  lists():ModelLists{
    const {last}=this,away=last?.supported===undefined;
    return {catalogs:this.marked(last),away,expects:engine=>{
      const catalog=last?.catalogs[engine as CollaborationEngine];
      return catalog?!/\bENOENT\b/.test(catalog.error??''):away||last?.engines?.includes(engine)===true;
    }};
  }
  catalogs(){void this.fresh();return this.lists().catalogs;}
  /** The desk's default models are marked as the ones a request without a choice uses. */
  private marked(info?:SharedModelInfo):ModelCatalogs{
    if(!info)return {};
    const {catalogs,defaults,supported}=info;
    if(!supported||!this.enabled())return catalogs;
    return Object.fromEntries(Object.entries(catalogs).map(([engine,catalog])=>{
      const {model,effort}=defaults[engine as CollaborationEngine]??{};
      const picked=model?catalog.models.find(m=>m.id===model||m.aliases?.includes(model)):catalog.models.find(m=>m.isDefault);
      if(!picked)return [engine,catalog];
      const known=effort&&(picked.efforts===null||(picked.efforts as string[]).includes(effort));
      return [engine,{...catalog,models:catalog.models.map(({isDefault:_,...m})=>
        m.id===picked.id?{...m,isDefault:true,...(known&&{defaultEffort:effort as typeof m.defaultEffort})}:m)}];
    }));
  }
  /** What to tell the requester when the desk's account cannot be used. */
  notice(engine:string){
    if(engine==='claude'&&this.enabled()&&this.last?.supported===false)
      return '러너를 업데이트하기 전까지는 데스크에서 고른 계정이 아니라 Claude 명령줄 도구의 기본 계정으로 실행됩니다. 요청은 이미 접수됐습니다.';
  }
  /**
   * Decides where and with which account a request runs, before it is taken from the server. All its model
   * calls then use this. Throws while the runner is away, so the request keeps waiting on the server.
   */
  async prepare(folder:string,direct:RunModel,engine:CollaborationEngine,choice:ModelChoice):Promise<Execution>{
    const resumable=(account:string|null)=>(native:string)=>hasSession(folder,engine,account,native);
    const here=():Execution=>{
      if(engine!=='claude')return {choice,run:direct,resumable:resumable(null)};
      const login=claudeLogin();
      return {choice,login,resumable:resumable(null),run:async(...args)=>{checkLogin(login,claudeLogin());return direct(...args);}};
    };
    if(!this.enabled())return here();
    const plan=await this.service.call({action:'plan',engine,model:choice.model??defaultModel(engine),effort:choice.effort},AbortSignal.timeout(PLAN_MS))
      .catch(e=>{if(this.enabled())throw e;});
    // The owner may have gone back to the earlier way meanwhile, most likely because the runner did not answer.
    if(!plan||!this.enabled()||plan.unsupported)return here();
    if(plan.problem!==undefined){
      const {problem}=plan;
      return {choice,run:async()=>{throw new LocalProblem(problem);}};
    }
    if(plan.account===undefined)throw Error('러너가 준비되지 않았습니다');
    const {account,login}=plan;
    return {account,login,choice:{model:plan.model,effort:plan.effort},resumable:resumable(account),run:this.run(folder,account,login)};
  }
  private run(folder:string,account:string|null,login?:string):RunModel{
    return async(engine,native,input,signal,choice)=>{
      const deadline=Date.now()+START_MS;
      for(;;){
        const reply:SharedModelReply=await this.service.call({action:'run',engine,folder,account,login,native,input,...choice},signal)
          .catch(e=>e?.cause?.code==='ECONNREFUSED'?{notStarted:true}:{lost:true});
        if(signal.aborted)throw Error('개인 모델 실행 실패');
        if(typeof reply.native==='string'&&typeof reply.output==='string')return {native:reply.native,output:reply.output};
        if(reply.problem!==undefined)throw new LocalProblem(reply.problem);
        // Only a call that certainly never reached the model is made again.
        if(reply.notStarted&&Date.now()<deadline){await delay(1000,undefined,{signal});continue;}
        if(reply.lost)throw new LocalProblem('로컬 러너와 연결이 끊겨 모델의 답을 확인하지 못했습니다. 자동으로 다시 실행하지 않았습니다. 이미 반영된 변경을 확인한 뒤 다시 보내세요.');
        if(reply.notStarted||reply.unsupported)throw new LocalProblem('로컬 러너가 요청을 받지 않아 중단했습니다. 이미 반영된 변경을 확인한 뒤 다시 보내세요.');
        throw Error('개인 모델 실행 실패');
      }
    };
  }
}
