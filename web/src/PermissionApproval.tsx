import { useId, useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { ShieldPlus } from 'lucide-react';
import {Modal} from './Modal.tsx';
import {api,workspaceOperationId} from './api.ts';
import type {McpConnectionReview,McpRegistration} from '../../shared/mcp-consent.ts';
import type {PermissionProof} from '../../shared/permissions.ts';
import type {ApprovalPayload} from '../../shared/events.ts';
import {MCP_SOURCE_LABEL,connectionEngine} from './mcpConnections.ts';
import { ENGINE_LABEL, REQUEST_TOOL, type PermissionMode } from '../../shared/compose.ts';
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
export function PermissionApproval({ approval, task, disabled, tabIndex, onAllow }: {
  approval: Approval; task?: TaskView; disabled?: boolean; tabIndex?: number; onAllow?: () => void;
}) {
  const id = useId();
  const [connectionOpen,setConnectionOpen]=useState(false);
  if (approval.tool_name === REQUEST_TOOL) return <RequestGrantButton approval={approval} disabled={disabled} tabIndex={tabIndex}/>;
  if (!isPermissionApproval(approval)) return approval.permission?.reasonCode === 'user_input' ? <span className="small muted">{approval.permission.reason ?? '사용자 입력 요청은 Whitelist 대상이 아닙니다.'}</span> : null;
  const reason = permissionUnavailableReason(approval, task);
  const turn = approval.permission?.lifetime === 'turn';
  const mode = task?.permission_mode ?? null, connectable = !!approval.permission?.mcp;
  // In #ask an approved connection still needs a matching rule, so its button is not the way to stop asking.
  const once = !connectable ? '' : '허가는 이번 한 번입니다. 다시 묻지 않게 하려면 ' + (mode === 'auto' ? '연결을 승인하세요.'
    : mode === 'default' ? '연결 승인과 맞는 Whitelist 규칙이 모두 필요합니다.' : '연결을 승인하세요. #ask에서는 맞는 Whitelist 규칙도 필요합니다.');
  return <span className="permission-approval">
    {connectable&&<button className={mode==='default'?'btn':'btn primary'} disabled={disabled} tabIndex={tabIndex} aria-describedby={id} onClick={e=>{e.stopPropagation();setConnectionOpen(true)}}>MCP 연결 승인…</button>}
    {connectionOpen&&<McpConnectionDialog key={approval.id} approval={approval} mode={mode} onAllow={onAllow} onClose={()=>setConnectionOpen(false)}/>}
    <button className="btn" disabled={disabled || !!reason} tabIndex={tabIndex} aria-describedby={reason || turn ? id : undefined}
      title="Whitelist에 추가" aria-label="Whitelist에 추가"
      onClick={e => { e.stopPropagation(); openPermissionPanel(approval.task_id, approval.id); }}><ShieldPlus aria-hidden="true" /></button>
    {(reason || turn || once) && <span id={id} className="permission-approval-note small muted">
      {turn && '허가하면 현재 턴 동안 권한이 유지됩니다. '}{once}{reason}
    </span>}
  </span>;
}

const engineLabel=(engine:string)=>(ENGINE_LABEL as Record<string,string>)[engine]??engine;

/** Exactly what approving a connection opens. Both places that approve one show this. */
export function McpConsentScope({registration,engine,mode,withRule}:{registration:McpRegistration;engine?:string;mode:PermissionMode|null;withRule?:boolean}) {
  return <div className="permission-consent-scope">
    <p>승인하면 이 러너의 <strong>모든 #auto {engine?engineLabel(engine)+' ':''}스레드에서 이 서버의 모든 도구</strong>를 묻지 않고 허가합니다. 데이터를 바꾸거나 보내는 도구도 포함됩니다.</p>
    {withRule&&mode!=='default'&&<p>#auto에서는 아래 규칙을 좁게 정해도 서버 전체가 허가됩니다.</p>}
    <p>지금 기다리는 같은 연결의 #auto 요청도 {mode!=='default'&&'이 스레드를 포함해 '}함께 허가될 수 있습니다.</p>
    {mode!=='auto'&&<p>{mode==='default'?'이 스레드는 #ask라서':'#ask 스레드에서는'} 규칙에 맞는 도구만 허가합니다.</p>}
    {/* The runner keys project registrations, and programs without their own folder, by folder. */}
    {(registration.source==='project'||registration.target?.startsWith('실행 프로그램 '))&&<p>다른 작업 폴더에서는 다시 물을 수 있습니다.</p>}
    {registration.source==='desk'&&<p>다른 에이전트에게 메시지를 보내는 권한(desk_request)은 따로 묻습니다.</p>}
  </div>;
}

/** Tell apart what the hub allowed by itself and what the user allowed while saving a rule. */
export function ApprovalBasis({payload}:{payload:Pick<ApprovalPayload,'whitelist'|'savedRules'|'mcpConsent'>}) {
  const consent=payload.mcpConsent;
  if(payload.savedRules)return <PermissionProofView kind="saved" proof={payload.savedRules}/>;
  if(payload.whitelist)return <PermissionProofView proof={payload.whitelist}/>;
  return consent?<details className="whitelist-proof"><summary>✓ MCP 연결 승인으로 허가 · 근거 보기</summary>
    <p>승인해 둔 연결이라 #auto에서 묻지 않고 허가했습니다. 실행 성공을 뜻하지 않습니다.</p>
    <p>{consent.name} · {MCP_SOURCE_LABEL[consent.source]}{consent.tool&&` · 도구 ${consent.tool}`} · 연결 버전 {consent.generation}</p>
  </details>:null;
}

const PROOF_TITLE={auto:'✓ Whitelist로 허가 · 근거 보기',saved:'규칙을 저장하며 직접 승인 · 규칙 보기',preview:'확인할 기존 Whitelist 보기'};
export function PermissionProofView({ proof, kind='auto' }: { proof: PermissionProof; kind?:keyof typeof PROOF_TITLE }) {
  return <details className="whitelist-proof"><summary>{PROOF_TITLE[kind]}</summary>
    <p>{kind==='preview'?'아직 허가하지 않았습니다. 아래 조건과 적용 범위를 확인해 주세요.':'허가 당시의 규칙입니다. 실행 성공이나 현재 권한 회수를 뜻하지 않습니다.'}</p>
    <p>판단 시각: {proof.at} · 규칙 버전: {proof.revision}</p>
    {proof.rules.map(r => <div key={r.id} className="permission-required">
      <p>{r.scope === 'thread' ? '스레드' : r.scope === 'project' ? '프로젝트' : '허브'} · {r.scopeId} · 규칙 {r.id}</p>
      <p>대상: {r.target} · 종류: {r.kind} · 일치 방식: {r.match}</p>
      <p>실행 위치: {r.runnerId} · 엔진: {r.kind==='tool'&&connectionEngine(r.connection)?ENGINE_LABEL[connectionEngine(r.connection)!]:r.engines === '*' ? '모든 엔진' : r.engines.join(', ')}</p>
      {r.cwd && <p>작업 폴더: {r.cwd}</p>}{r.connection && <p>연결: {r.connection}</p>}
      {r.action && <p>행위: {r.action === 'read' ? '읽기' : r.action === 'write' ? '생성·내용 수정' : '삭제'}</p>}
      <p>기간: {r.kind === 'turn' ? '현재 턴' : '이번 요청'}</p>
      {r.kind === 'tool' && r.match === 'exact' && <p>입력 조건: 허가 당시 입력과 동일. 비교값만 보관하며 원문은 다시 표시할 수 없습니다.</p>}
    </div>)}
  </details>;
}


function McpConnectionDialog({approval,mode,onAllow,onClose}:{approval:Approval;mode:PermissionMode|null;onAllow?:()=>void;onClose:()=>void}){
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
 const approved=review?.state==='approved',changed=review?.state==='stale'||review?.state==='conflict';
 // The card and its queue row handle clicks and Enter themselves; Esc and Tab must still reach Modal.
 const stop=(e:SyntheticEvent)=>e.stopPropagation();
 return createPortal(<div onClick={stop} onDoubleClick={stop} onMouseDown={stop} onKeyDown={e=>{if(e.key==='Enter'||e.key===' ')stop(e)}}><Modal title="MCP 연결 승인" onClose={onClose}><div className="form">
  {error&&<p className="error" role="alert">{error}</p>}
  {!review?<button className="btn" disabled={busy} onClick={()=>setReload(n=>n+1)}>최신 내용 확인</button>:<>
   <p><strong>{review.registration.name}</strong> · {approval.permission?.engine&&engineLabel(approval.permission.engine)} · {MCP_SOURCE_LABEL[review.registration.source]}</p>
   <p>{review.registration.target??'접속 대상은 엔진이 알려 주지 않았습니다. 등록한 곳을 기준으로 확인해 주세요.'}</p>
   {approved&&<p>이미 승인한 연결입니다. 이번 요청만 허가하면 됩니다.</p>}
   {changed&&<p>연결 설정이 바뀌었습니다. 새 요청에서 다시 확인해 주세요.</p>}
   {!approved&&!changed&&<McpConsentScope registration={review.registration} engine={approval.permission?.engine} mode={mode}/>}
   {review.rules.length>0?<>
    <h3>#ask에서 함께 적용될 기존 Whitelist</h3>
    <PermissionProofView kind="preview" proof={{rules:review.rules,revision:review.rulesRevision,at:'이번 확인 대상'}}/>
   </>:mode!=='auto'&&<p>이 연결에 맞는 Whitelist 규칙이 없습니다. #ask에서는 다음 요청도 묻습니다.</p>}
  </>}
  <div className="form-actions">
   <button className="btn" onClick={onClose}>닫기</button>
   {onAllow&&<button className="btn" disabled={busy||!!operation.current} onClick={()=>{onClose();onAllow()}}>이번 요청만 허가</button>}
   {review&&(!approved||!!operation.current)&&<button className="btn primary" disabled={busy||changed} onClick={()=>void confirm()}>{busy?'접수 확인 중…':operation.current?'접수 결과 확인':'연결 승인하고 이번 요청 허가'}</button>}
  </div>
 </div></Modal></div>,document.body);
}
