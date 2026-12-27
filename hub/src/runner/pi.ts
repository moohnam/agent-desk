import { LmStudio, lmModels } from './lmstudio.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunnerEvent } from '../../../shared/protocol.ts';
import type { Effort } from '../../../shared/compose.ts';
import { config } from '../config.ts';
import { StderrTail, clipResult, type StartEngine } from './engine.ts';
import { ReplyStream } from './reply-stream.ts';
import { deskInstructions } from './instructions.ts';
import { steeringSkillText } from './skill-input.ts';
import { claudeMcpOptions } from './managed-mcp.ts';
import { piHome, availablePiProvider, selectPiModel, piProviderName, piProviderForModel, piRegistry } from './pi-models.ts';
import { PI_APPROVAL } from './pi-extension.ts';

type Json=any;
export function piTool(name:string,args:Json) {
  const input=args && typeof args==='object'?args:{};
  return {name:({bash:'Bash',read:'Read',edit:'Edit',write:'Write'} as Record<string,string>)[name]??name,
    input:name==='bash'?{command:input.command??''}:typeof input.path==='string'?{...input,file_path:input.path}:input};
}
const textOf=(m:Json)=>typeof m?.content==='string'?m.content:(m?.content??[]).filter((b:Json)=>b.type==='text').map((b:Json)=>b.text).join('\n');
const level=(reasoning:boolean,e?:Effort)=>!reasoning?'off':e==='low'?'low':e==='medium'||!e?'medium':'high';
type Input={text:string;skills?:string[];home?:string;steer?:boolean;id?:string};

/** A single isolated Pi RPC process. Native agent_settled, not agent_end, ends a Desk turn. */
export const startPi:StartEngine=(opts)=>{
  const {sessionId,emit}=opts;
  const event=(e:RunnerEvent)=>emit({type:'event',sessionId,event:e});
  const reply=new ReplyStream(event,opts.assistantStreaming);
  /** The text block being written; blocks are joined as in the final text. */
  let block:number|undefined;
  let child:ChildProcess|undefined,dir:string|undefined,ready=false,starting=false,stopping=false,closed=false,active=false,aborting=false,failed=false;
  let generation=0;
  // A prompt can still be running after its RPC reply, or while its reply is pending.
  let nativeRunning=false;
  let configured:Json;
  let providerRevision='';
  let lease:{instance:string;release:()=>void}|undefined;
  const owner=randomUUID();
  const release=()=>{lease?.release();lease=undefined;};
  let mode=opts.permissionMode,model=opts.model,effort=opts.effort;
  let running:{provider:string;id:string;level:string;reasoning:boolean;revision?:string}|undefined;
  const waiting:Input[]=[],submitted:Input[]=[];
  const approvals=new Map<string,string>(),tools=new Set<string>();
  const calls=new Map<string,{resolve:(v:Json)=>void;reject:(e:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  const stderr=new StderrTail();
  let handshake:ReturnType<typeof setTimeout>|undefined;
  const write=(value:Json)=>{
    if(!child?.stdin?.writable)throw new Error('pi 입력 연결이 닫혔습니다');
    child.stdin.write(JSON.stringify(value)+'\n');
  };
  const cancelApprovals=()=>{
    for(const [approvalId,id] of approvals){
      emit({type:'approval_cancelled',sessionId,approvalId});
      try{write({type:'extension_ui_response',id,confirmed:false});}catch{}
    }
    approvals.clear();
  };
  const dispose=()=>{
    clearTimeout(handshake);cancelApprovals();
    for(const c of calls.values()){clearTimeout(c.timer);c.reject(new Error('pi 연결 종료'));}calls.clear();
    waiting.length=0;submitted.length=0;
    const proc=child;child=undefined;
    const home=dir;dir=undefined;
    const cleanup=()=>{release();if(home)rmSync(home,{recursive:true,force:true});};
    if(proc?.pid && proc.exitCode===null && proc.signalCode===null){
      const kill=setTimeout(()=>{try{process.kill(-proc.pid!,'SIGKILL');}catch{proc.kill('SIGKILL');}},5000);
      proc.once('exit',()=>{clearTimeout(kill);cleanup();});
      try{process.kill(-proc.pid,'SIGTERM');}catch{proc.kill('SIGTERM');}
    }else cleanup();
  };
  const fail=(error:unknown)=>{
    if(closed)return;closed=true;reply.finish();dispose();
    emit({type:'closed',sessionId,error:error instanceof Error?error.message:String(error)});
  };
  const request=(msg:Json)=>new Promise<Json>((resolve,reject)=>{
    const id=randomUUID();
    const timer=setTimeout(()=>{calls.delete(id);reject(new Error(`pi ${msg.type} 응답 시간 초과`));},300_000);
    calls.set(id,{resolve,reject,timer});
    try{write({...msg,id});}catch(e){clearTimeout(timer);calls.delete(id);reject(e);}
  });
  const applyModel=async()=>{
    const version=generation;
    configured=await availablePiProvider(false,piProviderForModel(model));
    if(closed||version!==generation)return;
    // A newly selected model may not have been present in the last catalog snapshot.
    if(model&&!configured.models.some((m:Json)=>model===`model:pi:${piProviderName(configured)}/${m.id}`))configured=await availablePiProvider(true,piProviderForModel(model));
    if(closed||version!==generation)return;
    const p=configured,selected=selectPiModel(p,model),thinking=level(selected.reasoning,effort);
    const revision=piRegistry(p);
    const providerChanged=revision!==providerRevision;
    if(providerChanged){
      writeFileSync(join(dir!,'models.json'),revision,{mode:0o600});
      await request({type:'prompt',message:'/desk-refresh-models'});
      providerRevision=revision;
    }
    if(closed||version!==generation)return;
    if(piProviderName(p)==='lmstudio')lease=await lmModels.acquire(new LmStudio(p),owner,selected.id,p.models.find((m:Json)=>m.id===selected.id).contextWindow,()=>closed||version!==generation,
      text=>event({kind:'status',state:'warning',detail:{message:text}}));
    if(closed||version!==generation){release();return;}
    if(running?.revision!==revision||running?.id!==selected.id){await request({type:'set_model',provider:piProviderName(p),modelId:selected.id});
      event({kind:'status',state:'model_changed',detail:{model:selected.id,reasoning_effort:thinking}});}
    if(running?.level!==thinking)await request({type:'set_thinking_level',level:thinking});
    running={provider:piProviderName(p),id:selected.id,level:thinking,reasoning:selected.reasoning,revision};
  };
  const body=(m:Input)=>steeringSkillText(m.text,m.skills,m.home??opts.skillsHome);
  const sendInput=async(m:Input,steer:boolean)=>{
    submitted.push(m);
    if(!steer)nativeRunning=true;
    try {
      const r=await request({type:steer?'steer':'prompt',message:body(m)});
      if(r?.disposition==='handled'){
        const index=submitted.indexOf(m);if(index>=0)submitted.splice(index,1);
        if(!steer){nativeRunning=false;active=false;release();event({kind:'status',state:'turn_done',detail:{subtype:'handled'}});void flush();}
      }
    }catch(e){fail(e);}
  };
  const matchesRunningModelSettings=()=>{
    if(!running)return false;
    const sameModel=!model||model===`model:pi:${running.provider}/${running.id}`;
    const sameThinking=level(running.reasoning,effort)===running.level;
    return sameModel&&sameThinking;
  };
  const flush=async()=>{
    if(!ready||closed||starting||stopping)return;
    if(active){
      while(active&&waiting[0]?.steer&&matchesRunningModelSettings()){
        const m=waiting.shift()!;
        await sendInput(m,true);
        if(closed)return;
      }
      return;
    }
    const next=waiting.shift();
    if(!next){emit({type:'busy',sessionId,busy:false});return;}
    const version=generation;
    starting=true;active=true;failed=false;aborting=false;
    try{await applyModel();if(!closed&&version===generation)await sendInput(next,false);}catch(e){if(version!==generation){if(!nativeRunning)active=false;}else fail(e);}finally{starting=false;}
    if(!closed&&!active)release();
    if(!closed&&(!active||waiting.length))void flush();
  };
  const onReady=async()=>{
    if(ready||starting||closed)return;starting=true;
    try{
      const state=await request({type:'get_state'});if(closed)return;
      if(typeof state?.sessionId!=='string')throw new Error('pi 세션 ID가 없습니다');
      emit({type:'engine_session',sessionId,engineSessionId:state.sessionId});
      event({kind:'status',state:'started',detail:{model:state.model?.id,cwd:opts.cwd}});
      ready=true;clearTimeout(handshake);
    }catch(e){fail(e);}finally{starting=false;}
    void flush();
  };
  const onLine=(line:string)=>{
    let m:Json;try{m=JSON.parse(line);}catch{return;}
    if(closed)return;
    if(m.type==='response'){
      const c=calls.get(m.id);if(!c)return;calls.delete(m.id);clearTimeout(c.timer);
      m.success?c.resolve(m.data):c.reject(new Error(m.error??'pi 요청 실패'));return;
    }
    if(m.type==='extension_ui_request'){
      if(m.method==='setStatus'&&m.statusKey==='agent-desk'){void onReady();return;}
      if(!['confirm','select','input','editor'].includes(m.method))return;
      if(m.method!=='confirm'||!String(m.title).startsWith(PI_APPROVAL)){write({type:'extension_ui_response',id:m.id,cancelled:true});return;}
      if(mode==='auto'){write({type:'extension_ui_response',id:m.id,confirmed:true});return;}
      let input:Json;try{input=JSON.parse(m.message);}catch{fail('pi 승인 요청 형식이 잘못되었습니다');return;}
      const approvalId=randomUUID(),view=piTool(m.title.slice(PI_APPROVAL.length),input);
      approvals.set(approvalId,m.id);emit({type:'approval_request',sessionId,approvalId,toolName:view.name,input:view.input});return;
    }
    if(m.type==='message_start'&&m.message?.role==='user'){
      const i=submitted.findIndex(v=>body(v)===textOf(m.message));
      if(i>=0){const [v]=submitted.splice(i,1);if(v.id)opts.onRequestStarted?.(v.id);}return;
    }
    if(m.type==='message_update'&&m.assistantMessageEvent?.type==='text_delta'&&typeof m.assistantMessageEvent.delta==='string'){
      const {contentIndex,delta}=m.assistantMessageEvent;
      reply.append((block!==undefined&&block!==contentIndex?'\n':'')+delta);block=contentIndex;return;
    }
    if(m.type==='message_end'&&m.message?.role==='assistant'){
      reply.finish(textOf(m.message));block=undefined;
      if(m.message.stopReason==='error'&&!aborting){failed=true;event({kind:'status',state:'error',detail:{message:m.message.errorMessage??'로컬 모델 오류'}});}
      return;
    }
    if(m.type==='tool_execution_start'){
      if(tools.has(m.toolCallId))return;tools.add(m.toolCallId);const v=piTool(m.toolName,m.args);
      event({kind:'tool',toolUseId:m.toolCallId,name:v.name,input:v.input});return;
    }
    if(m.type==='tool_execution_end'){
      if(tools.delete(m.toolCallId))event({kind:'tool_result',toolUseId:m.toolCallId,isError:!!m.isError,text:clipResult(textOf(m.result))});return;
    }
    if(m.type==='extension_error'){fail(`pi 승인 확장 오류: ${m.error??''}`);return;}
    if(m.type==='agent_settled'&&nativeRunning){
      nativeRunning=false;reply.finish();block=undefined;
      const interrupted=aborting||m.aborted;active=false;aborting=false;cancelApprovals();if(!starting)release();
      for(const id of tools)event({kind:'tool_result',toolUseId:id,isError:true,text:interrupted?'중단됨':'완료 결과 없음'});tools.clear();
      event({kind:'status',state:interrupted?'interrupted':failed?'error':'turn_done',detail:{subtype:interrupted?'interrupted':failed?'failed':'completed'}});
      void flush();
    }
  };
  const send=(text:string,skills?:string[],steer?:boolean,home?:string,id?:string)=>{
    if(closed)return;waiting.push({text,skills,steer,home,id});emit({type:'busy',sessionId,busy:true});void flush();
  };
  const start=async()=>{try{
    configured=await availablePiProvider(false,piProviderForModel(model));if(closed)return;
    const p=configured,selected=selectPiModel(p,model);running={provider:piProviderName(p),id:selected.id,level:level(selected.reasoning,effort),reasoning:selected.reasoning};
    dir=mkdtempSync(join(tmpdir(),'desk-pi-'));
    providerRevision=piRegistry(p);running.revision=providerRevision;
    writeFileSync(join(dir,'models.json'),providerRevision,{mode:0o600});
    writeFileSync(join(dir,'settings.json'),JSON.stringify({httpIdleTimeoutMs:15*60_000,retry:{enabled:false}}),{mode:0o600});
    const mcp=claudeMcpOptions(opts.mcp,opts.connectorMcp);
    writeFileSync(join(dir,'mcp.json'),JSON.stringify({mcpServers:mcp.mcpServers}),{mode:0o600});
    const args=['--mode','rpc','--offline','--no-approve','--no-extensions','-e',join(import.meta.dirname,'pi-extension.ts'),
      '-e','builtin:mcp','--no-skills','--no-prompt-templates','--no-themes','--agent-dir',dir,'--session-dir',join(piHome(),'sessions'),
      '--provider',piProviderName(p),'--model',selected.id,'--thinking',running.level,'--append-system-prompt',deskInstructions(opts.skillsHome,opts.instructions),
      ...(opts.resume?[opts.fork?'--fork':'--session',opts.resume]:[])];
    child=spawn(config.piBin,args,{cwd:opts.cwd,stdio:['pipe','pipe','pipe'],detached:true,env:{...mcp.env,PI_CODING_AGENT_DIR:dir}});
    const proc=child;let buffer='';
    proc.stdout!.setEncoding('utf8');proc.stdout!.on('data',(chunk:string)=>{
      buffer+=chunk;if(buffer.length>16*1024*1024){fail('pi 응답이 크기 제한을 초과했습니다');return;}
      let i;while((i=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,i);buffer=buffer.slice(i+1);try{onLine(line);}catch(e){fail(e);}}
    });
    proc.stderr!.on('data',(b:Buffer)=>stderr.push(b));proc.stdin!.on('error',e=>fail(e));proc.on('error',e=>fail(e));
    proc.on('exit',(code)=>{if(!closed)fail(`pi 종료 (${code}): ${stderr.last(3).join('\n')}`);});
    handshake=setTimeout(()=>fail('pi 승인 확장이 준비되지 않아 실행하지 않았습니다'),300_000);
  }catch(e){fail(e);}};
  send(opts.prompt,opts.skills,false,opts.skillSnapshotHome,opts.requestInputId);
  void start();
  return {send,close(){if(closed)return;closed=true;dispose();},
    async interrupt(){
      const wasRunning=nativeRunning;
      generation++;stopping=true;waiting.length=0;submitted.length=0;cancelApprovals();
      try{
        if(ready){
          aborting=true;
          await request({type:'clear_queue'});
          await request({type:'abort'});
        }
        if(!wasRunning){active=false;event({kind:'status',state:'interrupted'});emit({type:'busy',sessionId,busy:false});}
      }catch(e){fail(e);throw e;}finally{stopping=false;if(!closed)void flush();}
    },
    async setMode(next){mode=next;},
    async setModel(next,e){model=next;effort=e;},
    resolveApproval(id,allow){const ui=approvals.get(id);if(!ui)return;approvals.delete(id);try{write({type:'extension_ui_response',id:ui,confirmed:allow});}catch(e){fail(e);}},
  };
};
