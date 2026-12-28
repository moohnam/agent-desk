import { PermissionApproval, permissionAllowLabel } from './PermissionApproval.tsx';
import type { SharedApprovalInput } from '../../shared/collaboration.ts';
import type { WorkspaceConnectRequest } from '../../shared/workspace.ts';
import { ArrowUpRight, ChevronDown, KeyRound, MessageCircleQuestion } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { ENGINE_SHORT, engineOf } from '../../shared/compose.ts';
import { askSummary, isAsk } from './AskCard.tsx';
import { commandNote, relTime, toolSummary, unseenInput } from './format.ts';
import {isSendCard,RequestDirection} from './RequestGrants.tsx';
import { RequestMessage } from './RequestMessage.tsx';
import { SharedChange } from './SharedChange.tsx';
import { visibleText } from './sharedChangeText.ts';
import { requestOrigin, UNKNOWN_ORIGIN } from './federation.ts';
import { taskColor } from './task-colors.ts';
import type { Approval, Question, TaskView } from './types.ts';

/** Something an agent is blocked on: a tool approval, or a question answered in its thread. */
export type QueueItem = { queue_order?: number } & (
  | { kind: 'approval'; id: string; task_id: string; created_at: string; approval: Approval }
  | { kind: 'question'; id: string; task_id: string; created_at: string; question: Question }
  /** A Codex async question: its turn goes on, and my next message in the thread answers it. */
  | { kind: 'ask'; event_id: number; id: string; task_id: string; created_at: string; text: string }
  | { kind: 'workspace'; id: string; task_id: ''; created_at: string; request: WorkspaceConnectRequest });

/** Pending approvals and questions, Codex's async ones included, oldest first. */
export function queueItems(approvals: Iterable<Approval>, questions: Iterable<Question>, tasks: Iterable<TaskView> = [], requests: WorkspaceConnectRequest[] = [], legacyReceiptOrder?: ReadonlyMap<string, number>): QueueItem[] {
  const out: QueueItem[] = [];
  for (const t of tasks) {
    for (const q of t.pending_asks ?? (t.pending_ask ? [t.pending_ask] : [])) out.push({ kind: 'ask', event_id: q.event_id, id: `ask:${q.event_id}`, task_id: t.id, created_at: q.ts, queue_order: q.queue_order, text: q.text });
  }
  for (const a of approvals) out.push({ kind: 'approval', id: a.id, task_id: a.task_id, created_at: a.created_at, queue_order: a.queue_order, approval: a });
  for (const q of questions) out.push({ kind: 'question', id: q.id, task_id: q.task_id, created_at: q.created_at, queue_order: q.queue_order, question: q });
  for (const request of requests) out.push({kind:'workspace',id:`workspace:${request.linkId}:${request.id}`,task_id:'',created_at:request.created_at,queue_order:request.queue_order,request});
  const previous = (item: QueueItem) => legacyReceiptOrder?.get(item.kind + '/' + item.id) ?? Infinity;
  return out.sort((a, b) => {
    if (a.queue_order !== undefined && b.queue_order !== undefined) return a.queue_order - b.queue_order;
    if (a.queue_order !== undefined) return 1;
    if (b.queue_order !== undefined) return -1;
    return previous(a) - previous(b) || a.created_at.localeCompare(b.created_at);
  });
}

/** Columns of text the summary of the first request shows at its narrowest. */
const ROOM = 60;
/** The oldest request stays detailed; later requests keep their direct mouse actions. */
export function ApprovalQueue({ items, visibleCount, tasks, queueActive, locationLabel, decisionStates, onAllow, onDeny, onOpen, onFocus, onError }: {
  onError?: (message: string) => void;
  items: QueueItem[]; visibleCount: number; tasks: Map<string, TaskView>; queueActive: boolean;
  locationLabel: (item: QueueItem) => string;
  decisionStates?: ReadonlyMap<string, 'sending' | 'sent' | 'failed'>;
  onAllow: (a: Approval) => void; onDeny: (a: Approval) => void;
  onOpen: (item: QueueItem) => void; onFocus: (active: boolean) => void;
}) {
  const panelId = useId();
  const firstRow = useRef<HTMLDivElement>(null);
  const dock = useRef<HTMLElement>(null);
  const [folded, setFolded] = useState(false);
  /** The request whose whole input is open. A later shared change can be read so, and allowed once it is first. */
  const [viewed, setViewed] = useState<string>();
  const seen = useRef(new Set(items.map(item => item.id)));
  useEffect(() => {
    if (items.some(item => !seen.current.has(item.id))) setFolded(false);
    seen.current = new Set(items.map(item => item.id));
  }, [items]);
  const open = queueActive || !folded;
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (!queueActive && active instanceof HTMLElement && dock.current?.contains(active)) active.blur();
  }, [queueActive]);
  const firstId = items[0]?.id;
  const previousFirstId = useRef(firstId);
  const wasActive = useRef(false);
  useLayoutEffect(() => {
    const firstChanged = previousFirstId.current !== firstId;
    previousFirstId.current = firstId;
    const entering = queueActive && !wasActive.current;
    wasActive.current = queueActive;
    if (!queueActive) return;
    const active = document.activeElement as HTMLElement | null;
    if (active?.closest('[role="dialog"], input, textarea, select, [contenteditable="true"]')) return;
    // Keep native Tab focus unless its former first row has just become mouse-only.
    if (dock.current?.contains(active) && !(firstChanged && active?.closest('.queue-row.compact'))) return;
    const target = firstRow.current;
    target?.focus({ preventScroll: true });
    if (entering) target?.scrollIntoView({ block: 'nearest' });
  }, [queueActive, firstId]);
  if (!items.length) return null;
  const otherCount = items.length - visibleCount;
  const otherLabel = otherCount > 0 && <span className="muted small">다른 위치 {otherCount}개</span>;
  const first = items[0];
  const firstIsQuestion = first?.kind === 'question' || first?.kind === 'ask' || (first?.kind === 'approval' && isAsk(first.approval.tool_name));
  const preserveQueueMouseFocus = (e: MouseEvent<HTMLDivElement>) => {
    // Preserve primary text selection without moving keyboard focus for button clicks.
    if (e.button !== 0 || (e.target as Element).closest('button')) e.preventDefault();
  };
  const renderRow = (item: QueueItem, i: number) => {
    const detailed = i === 0;
    const decision = decisionStates?.get(item.id);
    const decisionPending = decision === 'sending' || decision === 'sent';
    const task = tasks.get(item.task_id);
    const engine = task?.engine ?? 'claude';
    const question = item.kind === 'question' || item.kind === 'ask' || (item.kind === 'approval' && isAsk(item.approval.tool_name));
    const origin = item.kind === 'approval' ? requestOrigin(item.task_id) : 'own', shared = origin === 'shared', unknown = origin === 'unknown';
    const kindLabel = item.kind === 'workspace' ? '연결 요청' : question ? '질문' : '승인';
    const title = item.kind === 'workspace' ? item.request.workspaceName : task?.title ?? '알 수 없는 작업';
    const location = locationLabel(item);
    const summary = item.kind === 'workspace' ? `${item.request.name} · ${item.request.ownerName}`
      : item.kind === 'approval' ? isAsk(item.approval.tool_name) ? askSummary(item.approval.input)
        : unknown ? UNKNOWN_ORIGIN : `${item.approval.tool_name} ${isSendCard(item.approval) ? `${String(item.approval.input?.to ?? '')}에게 · ` : ''}${shared ? visibleText(toolSummary(item.approval.tool_name, item.approval.input)) : toolSummary(item.approval.tool_name, item.approval.input)}`.trim()
      : item.kind === 'ask' ? item.text : item.question.text;
    const summaryId = `${panelId}-summary-${i}`;
    const note = detailed && item.kind === 'approval' ? commandNote(item.approval.input, ROOM) : undefined;
    const unseen = item.kind === 'approval' && !question && origin === 'own' && !isSendCard(item.approval)
      ? unseenInput(item.approval.tool_name, item.approval.input, note, ROOM) : undefined;
    // One line of a later request can be cut anywhere, so all of it can always be read before it is allowed.
    const input = item.kind === 'approval' && !question && origin === 'own' ? item.approval.input : undefined;
    const viewable = !!unseen || !detailed && !!input && Object.keys(input).length > 0;
    const message = item.kind === 'approval' && isSendCard(item.approval) && <div className="request-message">{item.approval.input?.request_pair ? <RequestDirection taskId={item.task_id} pair={item.approval.input.request_pair}/> : <span className="qtag">{String(item.approval.input?.to ?? '')}에게</span>}<RequestMessage text={String(item.approval.input?.description ?? '')} taskId={item.task_id} onError={onError} /></div>;
    const opened = viewed === item.id, view = () => setViewed(opened ? undefined : item.id);
    return (
      <div key={item.id} ref={detailed ? firstRow : undefined} data-queue-index={i} tabIndex={detailed ? 0 : undefined}
        className={`queue-row ${detailed ? 'detail' : 'compact'} ${item.kind}${detailed && queueActive ? ' selected' : ''}`}
        onDoubleClick={detailed ? e => {
          if (!(e.target as Element).closest('button, a')) onOpen(item);
        } : undefined}
        aria-describedby={detailed && queueActive ? panelId + '-hint' : undefined}>
        {detailed && (item.kind === 'workspace'
          ? <span className="av mini"><KeyRound size={13} aria-hidden="true" /></span>
          : <span className={`av mini ${engine}`}>{ENGINE_SHORT[engineOf(engine)]}</span>)}
        <span className="where" title={title}>
          {detailed && item.kind !== 'workspace' && <><span className="pdot" style={{ background: task ? taskColor(task.id) : 'var(--muted)' }} /><b>{task?.project_name ?? '?'}</b><span className="ttl">› {title}</span></>}
          {(!detailed || item.kind === 'workspace') && <b>{title}</b>}
          {!detailed && <span id={summaryId} className="queue-summary" title={summary}>{summary}</span>}
        </span>
        <span className="queue-meta"><span className="qtag">{kindLabel}</span><span className="queue-location" title={location}>{location}</span></span>
        {detailed && <>
          {item.kind === 'workspace' ? <span className="tool">{item.request.name} · {item.request.ownerName}</span>
            : item.kind === 'approval' && isAsk(item.approval.tool_name) ? <span className="tool" title={askSummary(item.approval.input)}>{askSummary(item.approval.input)}</span>
            : item.kind === 'approval' ? unknown ? <span className="tool">{UNKNOWN_ORIGIN}</span> : shared ? <SharedChange input={item.approval.input as SharedApprovalInput}/> : message ? message
              : <><span className="tool"><b>{item.approval.tool_name}</b> <span className="mono">{toolSummary(item.approval.tool_name, item.approval.input)}</span></span>
                {note && <span className="tool-note muted small">{note}</span>}</>
            : <span className="tool" title={item.kind === 'ask' ? item.text : item.question.text}>{(item.kind === 'ask' ? item.text : item.question.text).split('\n')[0]}</span>}
          <time dateTime={item.created_at}>{relTime(item.created_at)}</time>
        </>}
        <span className="acts">
          {item.kind === 'workspace' ? <>
            {decisionPending && <span role="status" className="muted small">{decision === 'sending' ? '전송 중…' : '처리 결과 대기 중…'}</span>}
            {decision === 'failed' && <span role="status" className="error small">전송 실패 · 다시 시도하세요</span>}
            <button aria-describedby={!detailed ? summaryId : undefined} tabIndex={detailed ? undefined : -1} className="yes" onClick={() => onOpen(item)}>요청 확인</button>
          </>
            : item.kind === 'approval' && !question ? <>
              {decisionPending && <span role="status" className="muted small">{decision === 'sending' ? '전송 중…' : '처리 결과 대기 중…'}</span>}
              {decision === 'failed' && <span role="status" className="error small">전송 실패 · 다시 시도하세요</span>}
              {origin === 'own' && <PermissionApproval approval={item.approval} task={task} disabled={decisionPending} tabIndex={detailed ? undefined : -1} onAllow={() => onAllow(item.approval)}/>}
              {viewable && <button aria-describedby={!detailed ? summaryId : undefined} tabIndex={detailed ? undefined : -1} aria-expanded={opened} title={`${unseen ? unseen + '. ' : ''}전체 입력을 여기서 펼칩니다`} onClick={view}>{opened ? '입력 접기' : detailed ? `${unseen} 보기` : '입력 보기'}</button>}
              {!detailed && shared ? <button aria-describedby={summaryId} tabIndex={-1} aria-expanded={opened} title="공유 변경은 첫 요청이 되면 승인할 수 있습니다" onClick={view}>{opened ? '내용 접기' : '내용 보기'}</button>
              : <button disabled={decisionPending || unknown} aria-describedby={!detailed ? summaryId : undefined} tabIndex={detailed ? undefined : -1} className="yes" title={detailed ? '승인 (y)' : '승인'} onClick={() => onAllow(item.approval)}>{permissionAllowLabel(item.approval, '승인')}</button>}
              <button disabled={decisionPending || unknown} aria-describedby={!detailed ? summaryId : undefined} tabIndex={detailed ? undefined : -1} className="no" title={detailed ? '거절 (n)' : '거절'} onClick={() => onDeny(item.approval)}>거절</button>
            </> : <button aria-describedby={!detailed ? summaryId : undefined} tabIndex={detailed ? undefined : -1} className="yes" title={detailed ? '스레드에서 답하기 (Enter)' : '스레드에서 답하기'} onClick={() => onOpen(item)}>답하기</button>}
          {item.kind !== 'workspace' && <button aria-describedby={!detailed ? summaryId : undefined} tabIndex={detailed ? undefined : -1} className="icon-btn" title={detailed ? '스레드 (Enter)' : '스레드'} onClick={() => onOpen(item)} aria-label="스레드 열기"><ArrowUpRight /></button>}
        </span>
        {!detailed && opened && item.kind === 'approval' && shared && <SharedChange input={item.approval.input as SharedApprovalInput}/>}
        {viewable && opened && item.kind === 'approval' && (message || <div className="shared-change"><pre className="mono" tabIndex={detailed ? 0 : undefined} aria-label="도구 입력 전체">{JSON.stringify(item.approval.input, null, 2)}</pre></div>)}
      </div>
    );
  };
  return (
    <aside ref={dock} className="queue-dock" aria-label="응답 대기"
      onFocus={e => { if ((e.target as HTMLElement).closest('.queue-row')) onFocus(true); }}
      // Dialogs opened from the queue keep keyboard mode until their own close handling runs.
      onBlur={(e) => {
        const to = e.relatedTarget as HTMLElement | null;
        if (queueActive && to && !e.currentTarget.contains(to) && !to.closest('[role="dialog"]')) onFocus(false);
      }}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && (e.target as HTMLElement).closest('button')) {
          // Later requests can be handled directly with the mouse, while keyboard actions
          // always belong to the oldest request.
          if ((e.target as HTMLElement).closest('.queue-row.compact')) e.preventDefault();
          e.stopPropagation();
        }
      }}>
      {open && <section id={panelId} className={`queue${queueActive ? ' focused' : ''}`} aria-label="승인·질문 목록">
        <header className="queue-head" role="group" aria-label="응답 대기 목록 제목">
          <MessageCircleQuestion aria-hidden="true" /><b>응답 대기</b><span className="count">{visibleCount}</span>{otherLabel}
          <span className="spacer" />
          <button className="icon-btn" aria-label="응답 대기 접기" title="접기" onClick={() => { setFolded(true); onFocus(false); }}><ChevronDown /></button>
        </header>
        {first && <div className="queue-first" onMouseDown={preserveQueueMouseFocus}>{renderRow(first, 0)}</div>}
        <div className="queue-list" onMouseDown={preserveQueueMouseFocus}>
          {items.slice(1).map((item, index) => renderRow(item, index + 1))}
        </div>
        <p className="queue-hint" aria-live={queueActive ? 'polite' : undefined} id={panelId + '-hint'}>{!queueActive ? 'a 키로 첫 요청 선택 · 다른 요청은 버튼으로 바로 처리'
          : first.kind === 'workspace' ? '첫 요청: Enter 연결 요청 확인 · Esc 목록 선택 끝내기'
          : firstIsQuestion ? '첫 요청: Enter 스레드에서 답하기 · Esc 목록 선택 끝내기'
          : '첫 요청: y 승인 · n 거절 · Enter 스레드 · Esc 목록 선택 끝내기'}</p>
      </section>}
      {!open && <button className="queue-launcher" aria-expanded={false} aria-controls={panelId}
        title="승인·질문 목록 펼치기 (a: 첫 요청 선택)" onClick={() => setFolded(false)}>
        <MessageCircleQuestion aria-hidden="true" /><span>응답 대기</span><b>{visibleCount}</b>{otherLabel}
      </button>}
    </aside>
  );
}
