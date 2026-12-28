import {createContext, useContext, useEffect, useId, useRef, useState, useSyncExternalStore} from 'react';
import type {AgentRequestEndpoint, AgentRequestGrant} from '../../shared/api.ts';
import {REQUEST_TOOL} from '../../shared/compose.ts';
import {api} from './api.ts';
import {Modal} from './Modal.tsx';
import {RequestMessage} from './RequestMessage.tsx';
import {Select} from './Select.tsx';
import {getPeers, scopeId, splitId, subscribeSources} from './federation.ts';
import type {Approval,TaskView} from './types.ts';

/** The hub's own card for sending a question to another agent. An engine names its tools itself, but its requests carry what it told of the permission. */
export const isSendCard=(approval?:Pick<Approval,'tool_name'|'permission'>)=>approval?.tool_name===REQUEST_TOOL&&!approval.permission;

export const RequestGrantOpener = createContext<((id:string)=>void) | undefined>(undefined);

export const RequestTasks=createContext<ReadonlyMap<string,TaskView>>(new Map());
type Endpoint = Pick<AgentRequestEndpoint,'title'|'label'> & Partial<Pick<AgentRequestEndpoint,'workspace_id'|'task_id'>>;

function TaskLabel({endpoint,workspace}:{endpoint:Endpoint;workspace?:string}) {
  return <bdi title={endpoint.workspace_id && `작업공간 ID · ${endpoint.workspace_id}`}>
    <strong>{endpoint.title}</strong> <span className="mention">@{endpoint.label}</span>
    {workspace && <span className="muted small"> · {workspace}</span>}
  </bdi>;
}

function taskLabel(task:TaskView):Endpoint {
  return {title:task.title,label:`${task.project_name}#${task.seq}`};
}

export function RequestDirection({pair,taskId}:{taskId?:string;pair?:{from:Endpoint;to:Endpoint}}) {
  const tasks=useContext(RequestTasks);
  const sources=useSyncExternalStore(subscribeSources,getPeers);
  if (!pair?.from || !pair.to) return null;
  const {from,to}=pair;
  const current=(endpoint:Endpoint)=>{
    if(!taskId || !endpoint.task_id || !endpoint.workspace_id || !from.workspace_id)return endpoint;
    const source=endpoint.workspace_id===from.workspace_id ? splitId(taskId)[0]
      : sources.find(s=>s.workspace_id===endpoint.workspace_id)?.id;
    const task=source===undefined?undefined:tasks.get(scopeId(source,endpoint.task_id));
    return task ? {...endpoint,...taskLabel(task)} : endpoint;
  };
  const workspace=(id?:string)=>{
    if(from.workspace_id===to.workspace_id)return;
    if(!id)return '작업공간 미확인';
    const name=sources.find(s=>s.workspace_id===id)?.name;
    if(name && !sources.some(s=>s.workspace_id!==id && s.name===name))return name;
    const other=id===from.workspace_id?to.workspace_id:from.workspace_id;
    let length=8;
    while(length<id.length && (other?.startsWith(id.slice(0,length)) ||
      sources.some(s=>s.workspace_id!==id && s.workspace_id?.startsWith(id.slice(0,length)))))length++;
    return `${name || '작업공간'} ${id.slice(0,length)}`;
  };
  return <span className="request-direction">
    <TaskLabel endpoint={current(from)} workspace={workspace(from.workspace_id)}/> → <TaskLabel endpoint={current(to)} workspace={workspace(to.workspace_id)}/>
  </span>;
}

export function RequestGrantButton({approval,disabled,tabIndex}:{approval:Approval;disabled?:boolean;tabIndex?:number}) {
  const open=useContext(RequestGrantOpener);
  if (!open || approval.input?.request_pair?.can_grant !== true) return null;
  return <button className="btn" aria-label="일정 기간 전송 허용" disabled={disabled} tabIndex={tabIndex} onClick={event=>{
    event.stopPropagation();open(approval.id);
  }}>일정 기간 전송 허용…</button>;
}

const expiryFormat = new Intl.DateTimeFormat('ko-KR',{year:'numeric',month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'short'});
export function RequestGrantDialog({approval,onApprove,onClose}:{approval:Approval;onApprove:(minutes:number,expiresAt:number)=>Promise<void>;onClose:()=>void}) {
  const [duration,setDuration]=useState('60'),[custom,setCustom]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const lock=useRef(false);
  const now=useCurrentTime(true);
  const [until,setUntil]=useState('');
  const picked=duration==='until',expires=untilTime(until);
  // The hub ends a grant at the earlier of these minutes from receipt and the exact expiry sent along.
  // A picked time must win, so its minutes leave a day for delivery delay and clock differences.
  const minutes=picked?Math.ceil((expires-now)/60_000)+1440:Number(duration==='custom'?custom:duration);
  const expiry=new Date(picked?expires:now+minutes*60_000);
  const valid=picked?expires>now:Number.isSafeInteger(minutes)&&minutes>=1&&Number.isFinite(expiry.getTime());
  const approve=async()=>{
    if (!valid || lock.current || picked&&!(expires>Date.now())) return;
    lock.current=true;setBusy(true);setError('');
    try {await onApprove(minutes,expiry.getTime());onClose();}
    catch(e){setError(e instanceof Error?e.message:String(e));}
    finally {lock.current=false;setBusy(false);}
  };
  return <Modal title="일정 기간 전송 허용" onClose={onClose}>
    <div className="form">
      <RequestDirection taskId={approval.task_id} pair={approval.input.request_pair}/>
      <RequestMessage taskId={approval.task_id} text={String(approval.input.description??'')} onError={setError}/>
      <label>허용 기간 <Select value={duration} disabled={busy} onChange={e=>{
        setDuration(e.target.value);if(e.target.value==='until'&&!until)setUntil(localMinute(Date.now()+3600000));
      }}>
        <option value="60">1시간</option><option value="240">4시간</option><option value="custom">직접 입력</option><option value="until">날짜와 시각 지정</option>
      </Select></label>
      {duration==='custom'&&<label>허용 시간(분) <input className="input" type="number" min="1" step="1" value={custom} disabled={busy} onChange={e=>setCustom(e.target.value)}/></label>}
      {picked&&<UntilField label="만료 시각" value={until} after={now} disabled={busy} onChange={setUntil}/>}
      {valid?<p>지금 승인하면 <time dateTime={expiry.toISOString()}>{expiryFormat.format(expiry)}</time>까지 이 방향의 메시지를 승인 없이 전송합니다.</p>:!picked&&<p>1 이상의 정수로 분을 입력해 주세요.</p>}
      {error&&<p role="alert" className="error">{error}</p>}
      <div className="form-actions"><button className="btn" onClick={onClose}>닫기</button>
        <button className="btn primary" disabled={!valid||busy} onClick={()=>void approve()}>이번 전송 승인 및 기간 설정</button></div>
    </div>
  </Modal>;
}

function useCurrentTime(active:boolean) {
  const [,tick]=useState(0);
  useEffect(()=>{
    if(!active)return;
    const timer=window.setInterval(()=>tick(n=>n+1),1000);
    return ()=>window.clearInterval(timer);
  },[active]);
  return Date.now();
}

function localMinute(value:number) {
  return new Date(value-new Date(value).getTimezoneOffset()*60000).toISOString().slice(0,16);
}

/** WebKit reads a mistyped five-digit year as a real date, which would allow sending almost forever. */
function untilTime(value:string) {
  return /^\d{4}-/.test(value)?Date.parse(value):NaN;
}

/** One calendar field for every place that picks an expiry, with the reason a value cannot be used. */
function UntilField({label,value,after,late='지금보다 늦은 시각을 선택하세요.',disabled,onChange}:{
  label:string;value:string;after:number;late?:string;disabled:boolean;onChange:(value:string)=>void;
}) {
  const id=useId(),expires=untilTime(value);
  const problem=Number.isNaN(expires)?value?'연도를 네 자리로 입력하세요.':'날짜와 시각을 모두 입력하세요.':expires>after?undefined:late;
  return <><label>{label} <input className="input" type="datetime-local" max="9999-12-31T23:59" disabled={disabled} value={value}
      aria-invalid={!!problem} aria-describedby={problem&&id} onChange={e=>onChange(e.target.value)}/></label>
    {problem&&<small id={id} role="status">{problem}</small>}</>;
}

export function RequestGrantList({taskId,onClose,tasks}:{taskId:string;tasks?:ReadonlyMap<string,TaskView>;onClose:()=>void}) {
  const [items,setItems]=useState<AgentRequestGrant[]>(),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [target,setTarget]=useState('');
  const sender=tasks?.get(taskId);
  const [editing,setEditing]=useState<string>();
  const candidates=editing==='new'&&tasks?[...tasks.values()].filter(t=>t.id!==taskId && t.source==='app' && t.engine!=='agy' && t.kind!=='note'
    && splitId(t.id)[0]===splitId(taskId)[0]):[];
  const recipient=candidates.find(t=>t.id===target);
  const [until,setUntil]=useState('');
  const expires=untilTime(until);
  const now=useCurrentTime(editing==='new');
  const [reload,setReload]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setEditing(undefined);setError('');setItems(undefined);
    void api.requestGrants(taskId,controller.signal).then(result=>{
      if(!controller.signal.aborted)setItems(result.grants);
    },e=>{if(!controller.signal.aborted)setError(e.message);});
    return ()=>controller.abort();
  },[taskId,reload]);
  useEffect(()=>{
    if (!items?.length) return;
    const firstExpiry=items.reduce((end,grant)=>Math.min(end,Date.parse(grant.expires_at)),Infinity);
    const timer=window.setTimeout(()=>setItems(current=>current?.filter(grant=>Date.parse(grant.expires_at)>Date.now())),
      Math.max(0,Math.min(firstExpiry-Date.now(),2_147_483_647)));
    return ()=>window.clearTimeout(timer);
  },[items]);
  const active=items?.filter(grant=>Date.parse(grant.expires_at)>Date.now());
  const save=async(grant?:AgentRequestGrant)=>{
    setBusy(true);setError('');
    try {
      if(grant)await api.extendRequestGrant(taskId,grant.id,Date.parse(grant.expires_at),expires);
      else if(recipient)await api.createRequestGrant(taskId,recipient.id,expires);
      setEditing(undefined);
      setReload(n=>n+1);
    }catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  };
  const revoke=async(id:string)=>{
    setBusy(true);setError('');
    try {await api.revokeRequestGrant(taskId,id);setItems(old=>old?.filter(grant=>grant.id!==id));}
    catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  };
  return <Modal title="에이전트 간 전송 권한" onClose={onClose}><div className="form">
    {sender&&<>
      <TaskLabel endpoint={taskLabel(sender)}/>
      <p className="muted small">선택한 작업에 승인 없이 메시지를 전송할 수 있습니다. 권한은 세션을 다시 시작해도 만료 시각까지 유지됩니다. 반대 방향은 상대 작업에서 따로 설정하세요.</p>
      {editing==='new' ? <>
        <label>전송 대상 <Select searchable value={target} disabled={busy} onChange={e=>setTarget(e.target.value)}>
          <option value="">같은 작업공간에서 선택</option>
          {candidates.map(t=><option key={t.id} value={t.id}>{t.title} @{t.project_name}#{t.seq}</option>)}
        </Select></label>
        <UntilField label="만료 시각" value={until} after={now} disabled={busy} onChange={setUntil}/>
        {recipient&&<RequestDirection pair={{from:taskLabel(sender),to:taskLabel(recipient)}}/>}
        <div className="form-actions">
          <button className="btn" disabled={busy} onClick={()=>setEditing(undefined)}>취소</button>
          <button className="btn primary" disabled={busy||!recipient||!(expires>now)} onClick={()=>void save()}>전송 허용</button>
        </div>
      </> : <button className="btn" disabled={busy||!items} onClick={()=>{
        setTarget('');setEditing('new');setUntil(localMinute(Date.now()+3600000));setError('');
      }}>전송 대상 추가</button>}
    </>}
    {active?.map(grant=><article key={grant.id} className="permission-rule">
      <RequestDirection taskId={taskId} pair={grant}/>
      <small><time dateTime={grant.expires_at}>{expiryFormat.format(new Date(grant.expires_at))}</time>까지</small>
      {editing===grant.id ? <>
        <UntilField label="새 만료 시각" value={until} after={Date.parse(grant.expires_at)} late="현재 만료 시각보다 늦은 시각을 선택하세요." disabled={busy} onChange={setUntil}/>
        {expires>Date.parse(grant.expires_at)&&<small>{expiryFormat.format(expires)}까지 연장합니다.</small>}
        <button className="btn" disabled={busy} onClick={()=>setEditing(undefined)}>취소</button>
        <button className="btn primary" disabled={busy||!(expires>Date.parse(grant.expires_at))} onClick={()=>void save(grant)}>연장 확인</button>
      </> : <>
        <button className="btn" disabled={busy} onClick={()=>{
          setEditing(grant.id);setUntil(localMinute(Date.parse(grant.expires_at)+3600000));setError('');
        }}>기간 연장</button>
        <button className="btn" disabled={busy} onClick={()=>void revoke(grant.id)}>권한 철회</button>
      </>}
    </article>)}
    {editing!=='new'&&active?.length===0&&<p>등록된 전송 권한이 없습니다.</p>}
    {!items&&!error&&<p role="status">전송 권한을 불러오는 중입니다.</p>}
    {error&&<p className="error" role="alert">{error}</p>}
    <div className="form-actions"><button className="btn" disabled={busy} onClick={()=>setReload(n=>n+1)}>새로고침</button><button className="btn" onClick={onClose}>닫기</button></div>
  </div></Modal>;
}
