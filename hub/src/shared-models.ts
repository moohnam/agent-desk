// The local workspace's part of a shared request: it passes single model calls from the gateway to this
// computer's runner. Nothing here reaches a database, because a shared thread must leave no trace in this one.
import {randomUUID} from 'node:crypto';
import type {ServerResponse} from 'node:http';
import type {CollaborationEngine,ModelChoice} from '../../shared/collaboration.ts';
import {modelReference,type Effort} from '../../shared/compose.ts';
import {catalogModel,type ModelCatalogs} from '../../shared/model-catalog.ts';
import {validSharedModelRequest,type SharedModelCall,type SharedModelInfo,type SharedModelReply,type SharedModelReport,type SharedModelRequest} from '../../shared/shared-model.ts';
import type {Settings} from '../../shared/api.ts';
import {choiceProblem,ENGINES,isSharedEngine} from './collaboration/engines.ts';
import {HttpError} from './errors.ts';
import {maintenanceActive} from './runtime-control.ts';
import type {RunnerPort} from './runner/client.ts';

/** A runner only looks up the account for a plan. */
const PLAN_MS=10_000;
/** Shorter than the time after which either side of a local connection gives up on a silent one. */
const PING_MS=15_000;

export class SharedModels {
  /** What the connected runner says it can do. */
  supported=false;
  /** Which engines it reads model lists of, whether or not they are installed. */
  engines:string[]=[];
  private runner:Pick<RunnerPort,'connected'|'handle'>;
  private settings:()=>Settings;
  private catalogs:()=>ModelCatalogs;
  private waiting=new Map<string,{run:boolean;done:(report:SharedModelReport)=>void}>();
  constructor(runner:Pick<RunnerPort,'connected'|'handle'>,settings:()=>Settings,catalogs:()=>ModelCatalogs){
    this.runner=runner;this.settings=settings;this.catalogs=catalogs;
  }
  /** An update must wait for these. */
  get busy(){return [...this.waiting.values()].some(w=>w.run);}
  /** The desk's own choice for a request that names none, as an ID both sides know. */
  private standard(engine:CollaborationEngine):ModelChoice{
    const {model,effort}=this.settings()[engine],catalog=this.catalogs()[engine];
    const known=model&&catalog?.updatedAt?catalogModel(catalog,model,effort??undefined)?.id:undefined;
    // Claude knows its short names itself. A Codex family means nothing without the list.
    const id=known??(model?modelReference(model)?.id??(engine==='claude'?model:undefined):undefined);
    return {...(id&&{model:id}),...(effort&&{effort})};
  }
  info():SharedModelInfo{
    return {...(this.runner.connected&&{supported:this.supported}),engines:this.engines,catalogs:this.catalogs(),
      defaults:Object.fromEntries(ENGINES.map(engine=>[engine,this.standard(engine)]))};
  }
  async call(request:SharedModelCall,signal:AbortSignal):Promise<SharedModelReply>{
    if(request.action==='info')throw new HttpError(400,'모델 요청 형식이 잘못되었습니다');
    if(request.action==='run')return this.send(request,signal);
    const {engine,model,effort}=request;
    const report=await this.send({action:'plan',engine},signal);
    if(!('account' in report))return report;
    const standard=this.standard(engine),choice:ModelChoice={model:model??standard.model,effort:effort??standard.effort};
    // The effort in the settings belongs to the model in the settings.
    if(effort===undefined&&choiceProblem(engine,choice,this.catalogs(),false))delete choice.effort;
    return {...report,...choice};
  }
  private send(request:Exclude<SharedModelRequest,{action:'cancel'}>,signal:AbortSignal):Promise<SharedModelReply>{
    if(!this.runner.connected||maintenanceActive()||signal.aborted)return Promise.resolve({notStarted:true});
    if(!this.supported)return Promise.resolve({unsupported:true});
    const id='shared-'+randomUUID(),run=request.action==='run';
    return new Promise(resolve=>{
      const stop=()=>{
        try{this.runner.handle({type:'shared_model',sessionId:id,request:{action:'cancel'}});}catch{/* The runner stops it when the connection ends. */}
        done({lost:true});
      };
      const timer=run?undefined:setTimeout(()=>done({notStarted:true}),PLAN_MS);
      const done=(report:SharedModelReport)=>{
        clearTimeout(timer);
        signal.removeEventListener('abort',stop);
        this.waiting.delete(id);
        resolve(report);
      };
      this.waiting.set(id,{run,done});
      signal.addEventListener('abort',stop,{once:true});
      try{this.runner.handle({type:'shared_model',sessionId:id,request});}
      catch{done({notStarted:true});}
    });
  }
  accept(id:string,report:SharedModelReport){this.waiting.get(id)?.done(report);}
  /** A new connection does not bring these results: the runner stops the calls when it ends. */
  disconnected(){for(const {run,done} of [...this.waiting.values()])done(run?{lost:true}:{notStarted:true});}

  /** Answers one HTTP request. Closing it stops the model. */
  async respond(body:unknown,res:ServerResponse){
    const call=body as SharedModelCall|undefined;
    if(call?.action==='info'){
      res.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
      return void res.end(JSON.stringify(this.info()));
    }
    if(!validSharedModelRequest(call)||!('engine' in call)||!isSharedEngine(call.engine))throw new HttpError(400,'모델 요청 형식이 잘못되었습니다');
    const controller=new AbortController();
    // A model can think for longer than a silent connection is kept. JSON may start with spaces.
    res.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
    res.flushHeaders();
    const ping=setInterval(()=>res.write(' '),PING_MS);
    res.on('close',()=>{clearInterval(ping);if(!res.writableEnded)controller.abort();});
    const reply=await this.call(call,controller.signal);
    clearInterval(ping);
    if(!res.destroyed)res.end(JSON.stringify(reply));
  }
}
