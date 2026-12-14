import {createContext, useContext, useEffect, useRef, useState} from 'react';
import type {AgentRequestEndpoint, AgentRequestGrant, AgentRequestPair} from '../../shared/api.ts';
import {api} from './api.ts';
import {Modal} from './Modal.tsx';
import {RequestMessage} from './RequestMessage.tsx';
import {Select} from './Select.tsx';
import type {Approval} from './types.ts';

export const RequestGrantOpener = createContext<((id:string)=>void) | undefined>(undefined);

function endpointText(endpoint:AgentRequestEndpoint) {
  return `${endpoint.title} (@${endpoint.label}) · 작업공간 ${endpoint.workspace_id || '미확인'}`;
}

export function RequestDirection({pair}:{pair?:Pick<AgentRequestPair,'from'|'to'>}) {
  if (!pair?.from || !pair.to) return null;
  return <span className="request-direction">{endpointText(pair.from)} → {endpointText(pair.to)}</span>;
}

export function RequestGrantButton({approval,disabled,tabIndex}:{approval:Approval;disabled?:boolean;tabIndex?:number}) {
  const open=useContext(RequestGrantOpener);
  if (!open || approval.input?.request_pair?.can_grant !== true) return null;
  return <button className="btn" aria-label="후속 문의 허용" disabled={disabled} tabIndex={tabIndex} onClick={event=>{
    event.stopPropagation();open(approval.id);
  }}>후속 문의 허용…</button>;
}

const expiryFormat = new Intl.DateTimeFormat('ko-KR',{year:'numeric',month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'short'});
export function RequestGrantDialog({approval,onApprove,onClose}:{approval:Approval;onApprove:(minutes:number,expiresAt:number)=>Promise<void>;onClose:()=>void}) {
  const [duration,setDuration]=useState('60'),[custom,setCustom]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const lock=useRef(false);
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    const timer=window.setTimeout(()=>setNow(Date.now()),1_000-Date.now()%1_000);
    return ()=>window.clearTimeout(timer);
  },[now]);
  const minutes=Number(duration==='custom'?custom:duration);
  const expiry=new Date(now+minutes*60_000);
  const valid=Number.isSafeInteger(minutes)&&minutes>=1&&Number.isFinite(expiry.getTime());
  const approve=async()=>{
    if (!valid || lock.current) return;
    lock.current=true;setBusy(true);setError('');
    try {await onApprove(minutes,expiry.getTime());onClose();}
    catch(e){setError(e instanceof Error?e.message:String(e));}
    finally {lock.current=false;setBusy(false);}
  };
  return <Modal title="후속 문의 허용" onClose={onClose}>
    <div className="form">
      <RequestDirection pair={approval.input.request_pair}/>
      <RequestMessage taskId={approval.task_id} text={String(approval.input.description??'')} onError={setError}/>
      <label>허용 기간 <Select value={duration} disabled={busy} onChange={e=>setDuration(e.target.value)}>
        <option value="60">1시간</option><option value="240">4시간</option><option value="custom">직접 입력</option>
      </Select></label>
      {duration==='custom'&&<label>허용 시간(분) <input className="input" type="number" min="1" step="1" value={custom} disabled={busy} onChange={e=>setCustom(e.target.value)}/></label>}
      {valid?<p>지금 승인하면 <time dateTime={expiry.toISOString()}>{expiryFormat.format(expiry)}</time>까지 이 방향의 후속 문의를 자동 전달합니다.</p>:<p>1 이상의 정수로 분을 입력해 주세요.</p>}
      {error&&<p role="alert" className="error">{error}</p>}
      <div className="form-actions"><button className="btn" onClick={onClose}>닫기</button>
        <button className="btn primary" disabled={!valid||busy} onClick={()=>void approve()}>이번 문의 승인 및 후속 문의 허용</button></div>
    </div>
  </Modal>;
}

export function RequestGrantList({taskId,onClose}:{taskId:string;onClose:()=>void}) {
  const [items,setItems]=useState<AgentRequestGrant[]>(),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [reload,setReload]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setError('');setItems(undefined);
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
  const revoke=async(id:string)=>{
    setBusy(true);setError('');
    try {await api.revokeRequestGrant(taskId,id);setItems(old=>old?.filter(grant=>grant.id!==id));}
    catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  };
  return <Modal title="후속 문의 허용 목록" onClose={onClose}><div className="form">
    {active?.map(grant=><article key={grant.id} className="permission-rule">
      <RequestDirection pair={grant}/>
      <small><time dateTime={grant.expires_at}>{expiryFormat.format(new Date(grant.expires_at))}</time>까지</small>
      <button className="btn" disabled={busy} onClick={()=>void revoke(grant.id)}>허용 철회</button>
    </article>)}
    {active?.length===0&&<p>이 스레드에서 보내는 후속 문의에 대한 허용이 없습니다.</p>}
    {!items&&!error&&<p role="status">허용 목록을 불러오는 중입니다.</p>}
    {error&&<p className="error" role="alert">{error}</p>}
    <div className="form-actions"><button className="btn" disabled={busy} onClick={()=>setReload(n=>n+1)}>새로고침</button><button className="btn" onClick={onClose}>닫기</button></div>
  </div></Modal>;
}
