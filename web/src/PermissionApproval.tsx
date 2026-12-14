import { useId, useEffect, useRef, useState } from 'react';
import {Modal} from './Modal.tsx';
import {api,workspaceOperationId} from './api.ts';
import type {McpConnectionReview} from '../../shared/mcp-consent.ts';
import { REQUEST_TOOL } from '../../shared/compose.ts';
import {RequestGrantButton} from './RequestGrants.tsx';
import { isAsk } from './AskCard.tsx';
import { openPermissionPanel } from './PermissionPanel.tsx';
import type { Approval, TaskView } from './types.ts';

/** Questions and information entry keep their existing response flow. */
export function isPermissionApproval(approval: Approval) {
  return !isAsk(approval.tool_name) && approval.tool_name !== REQUEST_TOOL && approval.permission?.reasonCode !== 'user_input';
}
export function permissionUnavailableReason(approval: Approval, task?: TaskView) {
  if (!task) return '스레드 정보를 확인할 수 없어 Whitelist에 추가할 수 없습니다.';
  if (task.source === 'external' || task.kind === 'note') return '이 스레드에서는 Whitelist를 사용할 수 없습니다.';
  if (!approval.permission) return '승인 요청의 권한 정보가 없어 Whitelist 지원 여부를 확인할 수 없습니다.';
  if (!approval.permission.supported) return approval.permission.reason || '이 승인 요청은 Whitelist 등록을 지원하지 않습니다.';
  return undefined;
}
export function permissionAllowLabel(approval?: Approval, fallback = '허가') {
  if(approval?.tool_name===REQUEST_TOOL)return '이번 문의만 승인';
  return approval?.permission?.lifetime === 'turn' ? '이번 턴에 허가' : fallback;
}
/** Shared affordance: unavailable requests stay visible with an explicit explanation. */
export function PermissionApproval({ approval, task, disabled, tabIndex }: {
  approval: Approval; task?: TaskView; disabled?: boolean; tabIndex?: number;
}) {
  const id = useId();
  const [connectionOpen,setConnectionOpen]=useState(false);
  if (approval.tool_name === REQUEST_TOOL) return <RequestGrantButton approval={approval} disabled={disabled} tabIndex={tabIndex}/>;
  if (!isPermissionApproval(approval)) return approval.permission?.reasonCode === 'user_input' ? <span className="small muted">{approval.permission.reason ?? '사용자 입력 요청은 Whitelist 대상이 아닙니다.'}</span> : null;
  const reason = permissionUnavailableReason(approval, task);
  const turn = approval.permission?.lifetime === 'turn';
  return <span className="permission-approval">
    {approval.permission?.mcp&&<button className="btn" disabled={disabled} tabIndex={tabIndex} onClick={e=>{e.stopPropagation();setConnectionOpen(true)}}>MCP 연결·규칙 확인…</button>}
    {connectionOpen&&<McpConnectionDialog key={approval.id} approval={approval} onClose={()=>setConnectionOpen(false)}/>}
    <button className="btn" disabled={disabled || !!reason} tabIndex={tabIndex} aria-describedby={reason || turn ? id : undefined}
      title={reason ?? '허용 대상과 적용 범위를 확인합니다'}
      onClick={e => { e.stopPropagation(); openPermissionPanel(approval.task_id, approval.id); }}>Whitelist 추가…</button>
    {(reason || turn) && <span id={id} className="permission-approval-note small muted">
      {turn && '허가하면 현재 턴 동안 권한이 유지됩니다. '}{reason}
    </span>}
  </span>;
}

export function PermissionProofView({ proof, preview=false }: { proof: import('../../shared/permissions.ts').PermissionProof; preview?:boolean }) {
  return <details className="whitelist-proof"><summary>{preview?'확인할 기존 Whitelist 보기':'✓ Whitelist로 허가 · 근거 보기'}</summary>
    <p>{preview?'아직 허가하지 않았습니다. 아래 조건과 적용 범위를 확인해 주세요.':'허가 당시의 규칙입니다. 실행 성공이나 현재 권한 회수를 뜻하지 않습니다.'}</p>
    <p>판단 시각: {proof.at} · 규칙 버전: {proof.revision}</p>
    {proof.rules.map(r => <div key={r.id} className="permission-required">
      <p>{r.scope === 'thread' ? '스레드' : r.scope === 'project' ? '프로젝트' : '허브'} · {r.scopeId} · 규칙 {r.id}</p>
      <p>대상: {r.target} · 종류: {r.kind} · 일치 방식: {r.match}</p>
      <p>실행 위치: {r.runnerId} · 엔진: {r.engines === '*' ? '모든 엔진' : r.engines.join(', ')}</p>
      {r.cwd && <p>작업 폴더: {r.cwd}</p>}{r.connection && <p>연결: {r.connection}</p>}
      {r.action && <p>행위: {r.action === 'read' ? '읽기' : r.action === 'write' ? '생성·내용 수정' : '삭제'}</p>}
      <p>기간: {r.kind === 'turn' ? '현재 턴' : '이번 요청'}</p>
      {r.kind === 'tool' && r.match === 'exact' && <p>입력 조건: 허가 당시 입력과 동일. 비교값만 보관하며 원문은 다시 표시할 수 없습니다.</p>}
    </div>)}
  </details>;
}


function McpConnectionDialog({approval,onClose}:{approval:Approval;onClose:()=>void}){
 const [review,setReview]=useState<McpConnectionReview>(),[error,setError]=useState(''),[busy,setBusy]=useState(false),[reload,setReload]=useState(0);
 const alive=useRef(true),lock=useRef(false),operation=useRef<string|undefined>(undefined);
 useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[]);
 useEffect(()=>{
  const controller=new AbortController();setReview(undefined);
  void api.mcpConnectionReview(approval.id,controller.signal).then(setReview,e=>{if(!controller.signal.aborted)setError(e.message)});
  return()=>controller.abort();
 },[approval.id,reload]);
 const confirm=async()=>{
  if(!review||lock.current)return;lock.current=true;setBusy(true);setError('');
  operation.current??=workspaceOperationId();
  try{await api.approveMcpConnection(approval.id,{registration:review.registration,rulesRevision:review.rulesRevision},operation.current);if(alive.current)onClose()}
  catch(e){if(alive.current){setError(e instanceof Error?e.message:String(e));const status=(e as {status?:number}).status;if(status&&status>=400&&status<500&&![408,425,429].includes(status)){operation.current=undefined;if(status===409)setReview(undefined)}}}
  finally{lock.current=false;if(alive.current)setBusy(false)}
 };
 return <Modal title="MCP 연결과 기존 규칙 확인" onClose={onClose}>
  <p>이 연결을 소유 허브에서 승인합니다. 같은 등록의 다른 스레드에서도 연결 동의를 재사용합니다.</p>
  <p className="small muted">엔진 자체 허용은 별도로 유지됩니다. 연결 동의는 실행 성공을 뜻하지 않습니다.</p>
  {error&&<p className="error" role="alert">{error}</p>}
  {!review?<button className="btn" disabled={busy} onClick={()=>setReload(n=>n+1)}>최신 내용 확인</button>:<>
   <p><strong>{review.registration.name}</strong> · {review.registration.source} · {approval.permission?.engine}</p>
   <p>{review.registration.target??'실행 대상 상세는 엔진에서 제공하지 않았습니다. 등록 출처를 기준으로 확인합니다.'}</p>
   <p className="small muted">연결 세대 {review.registration.generation} · {review.state==='approved'?'이미 동의한 연결':'연결 확인 필요'}</p>
   <h3>함께 적용될 기존 Whitelist</h3>
   {review.rules.length===0?<p>적용될 기존 규칙이 없습니다. Ask 모드에서는 이후 요청도 별도로 확인합니다.</p>:<PermissionProofView preview proof={{rules:review.rules,revision:review.rulesRevision,at:'이번 확인 대상'}}/>}
   <p>기존 규칙의 조건과 범위는 유지합니다. 다른 대기 중인 Ask 요청은 허가하지 않습니다.</p>
   <button className="btn" disabled={busy||review.state==='stale'||review.state==='conflict'} onClick={()=>void confirm()}>{busy?'접수 확인 중…':operation.current?'접수 결과 확인':'이 연결·규칙 확인하고 이번 요청 허가'}</button>
  </>}
  <button className="btn" onClick={onClose}>닫기</button>
 </Modal>;
}
