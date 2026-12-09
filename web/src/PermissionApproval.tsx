import { useId } from 'react';
import { REQUEST_TOOL } from '../../shared/compose.ts';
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
  return approval?.permission?.lifetime === 'turn' ? '이번 턴에 허가' : fallback;
}
/** Shared affordance: unavailable requests stay visible with an explicit explanation. */
export function PermissionApproval({ approval, task, disabled, tabIndex }: {
  approval: Approval; task?: TaskView; disabled?: boolean; tabIndex?: number;
}) {
  const id = useId();
  if (!isPermissionApproval(approval)) return approval.permission?.reasonCode === 'user_input' ? <span className="small muted">{approval.permission.reason ?? '사용자 입력 요청은 Whitelist 대상이 아닙니다.'}</span> : null;
  const reason = permissionUnavailableReason(approval, task);
  const turn = approval.permission?.lifetime === 'turn';
  return <span className="permission-approval">
    <button className="btn" disabled={disabled || !!reason} tabIndex={tabIndex} aria-describedby={reason || turn ? id : undefined}
      title={reason ?? '허용 대상과 적용 범위를 확인합니다'}
      onClick={e => { e.stopPropagation(); openPermissionPanel(approval.task_id, approval.id); }}>Whitelist 추가…</button>
    {(reason || turn) && <span id={id} className="permission-approval-note small muted">
      {turn && '허가하면 현재 턴 동안 권한이 유지됩니다. '}{reason}
    </span>}
  </span>;
}

export function PermissionProofView({ proof }: { proof: import('../../shared/permissions.ts').PermissionProof }) {
  return <details className="whitelist-proof"><summary>✓ Whitelist로 허가 · 근거 보기</summary>
    <p>허가 당시의 규칙입니다. 실행 성공이나 현재 권한 회수를 뜻하지 않습니다.</p>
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
