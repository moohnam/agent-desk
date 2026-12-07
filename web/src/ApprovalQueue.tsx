import type { WorkspaceConnectRequest } from '../../shared/workspace.ts';
import { ArrowUpRight, ChevronDown, KeyRound, MessageCircleQuestion } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ENGINE_SHORT, REQUEST_TOOL, engineOf } from '../../shared/compose.ts';
import { askSummary, isAsk } from './AskCard.tsx';
import { relTime, toolSummary } from './format.ts';
import { RequestMessage } from './RequestMessage.tsx';
import { projectColor } from './projects.ts';
import type { Approval, Question, TaskView } from './types.ts';

/** Something an agent is blocked on: a tool approval, or a question answered in its thread. */
export type QueueItem =
  | { kind: 'approval'; id: string; task_id: string; created_at: string; approval: Approval }
  | { kind: 'question'; id: string; task_id: string; created_at: string; question: Question }
  /** A Codex async question: its turn goes on, and my next message in the thread answers it. */
  | { kind: 'ask'; id: string; task_id: string; created_at: string; text: string }
  | { kind: 'workspace'; id: string; task_id: ''; created_at: string; request: WorkspaceConnectRequest };

/** Pending approvals and questions, Codex's async ones included, oldest first. */
export function queueItems(approvals: Iterable<Approval>, questions: Iterable<Question>, tasks: Iterable<TaskView> = [], requests: WorkspaceConnectRequest[] = []): QueueItem[] {
  const out: QueueItem[] = [];
  for (const t of tasks) {
    const q = t.pending_ask;
    if (q) out.push({ kind: 'ask', id: `ask:${q.event_id}`, task_id: t.id, created_at: q.ts, text: q.text });
  }
  for (const a of approvals) out.push({ kind: 'approval', id: a.id, task_id: a.task_id, created_at: a.created_at, approval: a });
  for (const q of questions) out.push({ kind: 'question', id: q.id, task_id: q.task_id, created_at: q.created_at, question: q });
  for (const request of requests) out.push({kind:'workspace',id:`workspace:${request.linkId}:${request.id}`,task_id:'',created_at:request.created_at,request});
  return out.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** A compact bottom-left launcher opens the pending responses without resizing the deck. */
export function ApprovalQueue({ items, suggestedId, localTasks, visibleCount, tasks, focus, onAllow, onDeny, onOpen, onFocus, onError }: {
  onError?: (message: string) => void;
  items: QueueItem[]; suggestedId?: string; localTasks?: ReadonlyMap<string, TaskView>; visibleCount: number; tasks: Map<string, TaskView>; focus: number | null;
  onAllow: (a: Approval) => void; onDeny: (a: Approval) => void;
  onOpen: (item: QueueItem) => void; onFocus: (i: number | null) => void;
}) {
  const panelId = useId();
  const header = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const dock = useRef<HTMLElement>(null);
  const manualScroll = useRef(false);
  const scrollPending = useRef(false);
  const followSuggestion = () => {
    if (!manualScroll.current && !scrollPending.current) list.current?.querySelector('[data-suggested]')?.scrollIntoView({ block: 'nearest' });
  };
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (focus === null && active instanceof HTMLElement && dock.current?.contains(active)) active.blur();
  }, [focus]);
  // The list shows whenever something waits, not only in keyboard mode (`focus`, entered with `a`).
  // Folded away, it opens again when a new item arrives.
  const [folded, setFolded] = useState(false);
  const seen = useRef(new Set(items.map(item => item.id)));
  useEffect(() => {
    if (items.some(item => !seen.current.has(item.id))) setFolded(false);
    seen.current = new Set(items.map(item => item.id));
  }, [items]);
  const open = focus != null || !folded;
  // Keyboard mode moves the focus to the chosen row, only when the choice changes and never out of
  // a field being typed in or a dialog: a row taking the focus there would turn the next `y` typed
  // into an approval.
  useEffect(() => {
    const row = focus === -1 ? header.current : focus != null ? list.current?.querySelector<HTMLElement>(`[data-queue-index="${focus}"]`) : null;
    const active = document.activeElement as HTMLElement | null;
    if (!row || active?.closest('[role="dialog"], input, textarea, select, [contenteditable="true"]')) return;
    if (!row.contains(active)) row.focus({ preventScroll: true });
    if (focus !== -1) row.scrollIntoView({ block: 'nearest' });
  }, [focus]);
  useLayoutEffect(() => {
    if (focus !== -1) manualScroll.current = false;
    followSuggestion();
  }, [suggestedId, focus]);
  // DOM removals can move scrollTop through anchoring or clamping. Rebase a pending input
  // after layout so a press/tap without a scroll does not turn those moves into user input.
  const rebaseScroll = useRef<(() => void) | null>(null);
  useLayoutEffect(() => { rebaseScroll.current?.(); }, [items]);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el || focus !== -1) return;
    let start: number | null = null;
    let pointer: number | null = null;
    let touching = false;
    let settleTimer = 0;
    const check = () => {
      if (start !== null && el.scrollTop !== start) manualScroll.current = true;
    };
    const begin = () => {
      clearTimeout(settleTimer);
      start ??= el.scrollTop;
      scrollPending.current = true;
    };
    const complete = () => {
      check();
      clearTimeout(settleTimer); start = null; scrollPending.current = false; followSuggestion();
    };
    const finish = () => {
      check();
      // Native track clicks can start scrolling after release, even beyond two frames
      // on a busy renderer. scrollend finishes real movement; this bounded grace period
      // also releases taps and canceled wheels, which produce no scrollend event.
      clearTimeout(settleTimer);
      settleTimer = window.setTimeout(complete, 150);
    };
    const scrollEnd = () => {
      check();
      if (start !== null && pointer === null && !touching && manualScroll.current) complete();
    };
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || !e.deltaY || (e.deltaY < 0 ? el.scrollTop <= 0 : el.scrollTop + el.clientHeight >= el.scrollHeight)) return;
      // Defer suggestion tracking until native scrolling has settled. A canceled wheel
      // (or a zoom gesture) must not be mistaken for an actual list movement.
      begin(); finish();
    };
    const pointerDown = (e: PointerEvent) => {
      const bounds = el.getBoundingClientRect();
      if (e.button === 0 && (e.target === el || e.clientX >= bounds.right - 16 || e.clientX < bounds.left + 16)) {
        pointer = e.pointerId; begin();
      }
    };
    const pointerEnd = (e: PointerEvent) => {
      if (pointer === e.pointerId) { pointer = null; finish(); }
    };
    const touchStart = () => { touching = true; begin(); };
    const touchEnd = (e: TouchEvent) => {
      if (touching && !e.touches.length) { touching = false; finish(); }
    };
    const blur = () => {
      if (start !== null) { pointer = null; touching = false; finish(); }
    };
    rebaseScroll.current = () => { if (start !== null) start = el.scrollTop; };
    el.addEventListener('scroll', check);
    el.addEventListener('scrollend', scrollEnd);
    // Read the baseline before compositor scrolling. A passive listener can run after
    // the native movement, making the deferred suggestion incorrectly win the race.
    el.addEventListener('wheel', wheel, { passive: false });
    el.addEventListener('pointerdown', pointerDown);
    el.addEventListener('touchstart', touchStart, { passive: true });
    window.addEventListener('pointerup', pointerEnd, true);
    window.addEventListener('pointercancel', pointerEnd, true);
    window.addEventListener('touchend', touchEnd, true);
    window.addEventListener('touchcancel', touchEnd, true);
    window.addEventListener('blur', blur);
    return () => {
      clearTimeout(settleTimer); scrollPending.current = false; rebaseScroll.current = null;
      el.removeEventListener('scroll', check);
      el.removeEventListener('scrollend', scrollEnd);
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('pointerdown', pointerDown);
      el.removeEventListener('touchstart', touchStart);
      window.removeEventListener('pointerup', pointerEnd, true);
      window.removeEventListener('pointercancel', pointerEnd, true);
      window.removeEventListener('touchend', touchEnd, true);
      window.removeEventListener('touchcancel', touchEnd, true);
      window.removeEventListener('blur', blur);
    };
  }, [focus]);
  if (!items.length && focus === null) return null;
  const otherCount = items.length - visibleCount;
  const otherLabel = otherCount > 0 && <span className="muted small">다른 위치 {otherCount}개</span>;
  const cur = focus != null ? items[focus] : undefined;
  return (
    <aside ref={dock} className="queue-dock" aria-label="응답 대기"
      // Leaving the panel (for the compose box, a column) ends keyboard mode, so y/n act on the deck
      // again; a dialog opened from the panel (deny) keeps it.
      onBlur={(e) => {
        const to = e.relatedTarget as HTMLElement | null;
        if (focus != null && to && !e.currentTarget.contains(to) && !to.closest('[role="dialog"]')) onFocus(null);
      }}
      onKeyDown={(e) => {
        // Let native button activation reach the button, rather than the deck's Enter/Space keys.
        if ((e.key === 'Enter' || e.key === ' ') && (e.target as HTMLElement).closest('button')) e.stopPropagation();
      }}>
      {open && <section id={panelId} className={`queue${focus != null ? ' focused' : ''}`} aria-label="승인·질문 목록">
      <header className="queue-head" ref={header} tabIndex={-1} role="group" aria-label="응답 대기 목록 제목" aria-describedby={focus === -1 ? panelId + '-hint' : undefined}>
        <MessageCircleQuestion aria-hidden="true" /><b>응답 대기</b><span className="count">{visibleCount}</span>{otherLabel}
        <span className="spacer" />
        <button className="icon-btn" aria-label="응답 대기 접기" title="접기" onClick={() => { setFolded(true); onFocus(null); }}><ChevronDown /></button>
      </header>
      <div className="queue-list" ref={list}
        onMouseDown={e => {
          // A direct action runs on click. Keep the deck's focus, including on browsers
          // that would focus the containing row. Tab navigation uses the normal focus path.
          if (e.button !== 0 || (e.target as Element).closest('button')) e.preventDefault();
        }}>
      {items.map((item, i) => {
        if (item.kind === 'workspace') return (
          <div key={item.id} data-queue-index={i} data-suggested={item.id === suggestedId || undefined} tabIndex={0} className={`queue-row${focus===i?' selected':''}`}
            onClick={()=>onFocus(i)} onFocus={() => onFocus(i)} onDoubleClick={()=>onOpen(item)}>
            <span className="av mini"><KeyRound size={13} aria-hidden="true" /></span>
            <span className="where"><b>{item.request.workspaceName}</b></span>
            <span className="tool"><span className="qtag">허브 연결</span> {item.request.name} · {item.request.ownerName}</span>
            <time dateTime={item.created_at}>{relTime(item.created_at)}</time>
            <span className="acts"><button className="yes" onClick={e=>{e.stopPropagation();onOpen(item);}}>요청 확인</button></span>
          </div>
        );
        const task = tasks.get(item.task_id);
        const engine = task?.engine ?? 'claude';
        return (
          <div key={item.id} data-queue-index={i} data-suggested={item.id === suggestedId || undefined} tabIndex={0}
            className={`queue-row ${item.kind}${focus === i ? ' selected' : ''}`} onClick={() => onFocus(i)} onFocus={() => onFocus(i)}
            onDoubleClick={() => onOpen(item)}>
            <span className={`av mini ${engine}`}>{ENGINE_SHORT[engineOf(engine)]}</span>
            <span className="where" title={task?.title}>
              {localTasks && !localTasks.has(item.task_id) && <small>다른 위치</small>}
              <span className="pdot" style={{ background: projectColor(task?.project_id ?? '') }} />
              <b>{task?.project_name ?? '?'}</b><span className="ttl">› {task?.title ?? ''}</span>
            </span>
            {item.kind === 'approval' && isAsk(item.approval.tool_name) ? (
              <span className="tool" title={askSummary(item.approval.input)}><span className="qtag">질문</span> {askSummary(item.approval.input)}</span>
            ) : item.kind === 'approval' ? (
              item.approval.tool_name === REQUEST_TOOL ? (
                <div className="request-message">
                  <span className="qtag">{String(item.approval.input?.to ?? '')}에게</span>
                  <RequestMessage text={String(item.approval.input?.description ?? '')} taskId={item.task_id} onError={onError} />
                </div>
              ) : <span className="tool"><b>{item.approval.tool_name}</b> <span className="mono">{toolSummary(item.approval.tool_name, item.approval.input)}</span></span>
            ) : (
              <span className="tool" title={item.kind === 'ask' ? item.text : item.question.text}>
                <span className="qtag">질문</span> {(item.kind === 'ask' ? item.text : item.question.text).split('\n')[0]}</span>
            )}
            <time dateTime={item.created_at}>{relTime(item.created_at)}</time>
            <span className="acts">
              {item.kind === 'approval' && !isAsk(item.approval.tool_name) ? (
                <>
                  <button className="yes" title="승인 (y)" onClick={(e) => { e.stopPropagation(); onAllow(item.approval); }}>승인</button>
                  <button className="no" title="거절 (n)" onClick={(e) => { e.stopPropagation(); onDeny(item.approval); }}>거절</button>
                </>
              ) : (
                <button className="yes" title="스레드에서 답하기 (Enter)" onClick={(e) => { e.stopPropagation(); onOpen(item); }}>답하기</button>
              )}
              <button className="icon-btn" title="스레드 (Enter)" onClick={(e) => { e.stopPropagation(); onOpen(item); }} aria-label="스레드 열기"><ArrowUpRight /></button>
            </span>
          </div>
        );
      })}
      </div>
      <p className="queue-hint" aria-live={focus === -1 ? 'polite' : undefined} id={panelId + '-hint'}>{focus === -1 ? (suggestedId ? '선택할 요청이 있습니다. j, ↓ 또는 a로 표시된 행을 선택하세요.' : !items.length ? '대기 중인 요청이 없습니다. a 또는 Esc로 목록 선택을 끝냅니다.' : '이 위치에 대기 중인 요청이 없습니다. Tab을 누르면 접기 버튼으로, 한 번 더 누르면 첫 요청으로 이동합니다.') : focus == null ? 'a 키로 목록 선택 · 버튼으로 바로 승인·거절' : cur?.kind === 'workspace' ? 'j/k 이동 · Enter 연결 요청 확인 · Esc 목록 선택 끝내기' : cur?.kind === 'question' || cur?.kind === 'ask' || (cur?.kind === 'approval' && isAsk(cur.approval.tool_name))
        ? 'j/k 이동 · Enter 스레드에서 답하기 · Esc 목록 선택 끝내기'
        : 'j/k 이동 · y 승인 · n 거절 · Enter 스레드 · Esc 목록 선택 끝내기'}</p>
      </section>}
      {!open && <button className="queue-launcher" aria-expanded={false} aria-controls={panelId}
        title="승인·질문 목록 펼치기 (a: 목록 선택)" onClick={() => setFolded(false)}>
        <MessageCircleQuestion aria-hidden="true" /><span>응답 대기</span><b>{visibleCount}</b>{otherLabel}
      </button>}
    </aside>
  );
}
