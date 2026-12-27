import type { MouseEventHandler } from 'react';
import { CircleAlert, CircleCheck, CircleDashed, Clock, FileText, Layers, LoaderCircle, Terminal, MessageCircleQuestion, Pause, PenLine, Users } from 'lucide-react';
import { inBackground, stalledMinutes, statusLabel } from './format.ts';
import type { TaskView } from './types.ts';

/** Marks a task holding unsent text in its reply or answer box. */
export function DraftBadge({ iconOnly = false }: { iconOnly?: boolean }) {
  if (iconOnly) return <span className="draft-badge" role="img" aria-label="작성 중" title="작성 중 · 이 기기에 저장한 미전송 메시지가 있습니다"><PenLine aria-hidden="true" /></span>;
  return <span className="draft-badge" title="전송하지 않은 메시지가 있습니다 (이 기기에 저장됨)"><PenLine /> 작성 중</span>;
}

const STATUS_ICON = { wait: MessageCircleQuestion, run: LoaderCircle, stall: Pause, draft: PenLine, err: CircleAlert };

export function Chip({ kind, n, label, detail, hint, title, onClick, onMouseDown, disabled = !n }: {
  kind: keyof typeof STATUS_ICON; n: number; disabled?: boolean; detail?: string; label: string; hint?: string; title: string; onClick: () => void; onMouseDown?: MouseEventHandler<HTMLButtonElement>;
}) {
  const Icon = STATUS_ICON[kind];
  const description = [`${label} ${n}개`, detail].filter(Boolean).join(' · ');
  return (
    <button className={`chip ${kind}${disabled ? ' zero' : ''}`} disabled={disabled} title={`${description} · ${title}`}
      aria-label={description} aria-keyshortcuts={hint} onMouseDown={onMouseDown} onClick={onClick}
      onKeyDown={event => {
        // Let the focused button activate before the deck handles Enter or Space.
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
      }}>
      <Icon aria-hidden="true" />{!disabled && <b aria-hidden="true">{n}</b>}
    </button>
  );
}

/** The status badge, or "응답 없음 N분" for a running app task that has gone quiet. */
export function StatusBadge({ task, now, iconOnly = false }: { task: TaskView; now: number; iconOnly?: boolean }) {
  if (iconOnly) {
    const note = task.kind === 'note';
    const idle = note ? null : stalledMinutes(task, now);
    const background = !note && inBackground(task) ? task.background : undefined;
    const pending = (task.status === 'done' || task.status === 'idle') && task.request_wait;
    const Icon = note ? FileText : idle != null ? Pause : background ? (background.some(b => b.state === 'unknown') ? CircleAlert : Layers)
      : pending ? Clock : { running: LoaderCircle, waiting: MessageCircleQuestion, error: CircleAlert, done: CircleCheck, idle: CircleDashed }[task.status];
    const label = note ? '메모' : idle != null ? `응답 없음 ${idle}분` : background ? `${statusLabel(task)} ${background.length}개` : statusLabel(task);
    const kind = note ? '' : idle != null ? 'stalled' : background ? 'running' : pending ? 'waiting' : task.status;
    return <span className={`badge ${kind}`} role="img" aria-label={label}
      title={[label, ...(background ?? []).map(b => b.description)].join('\n')}>
      <Icon aria-hidden="true" />{idle != null ? <span className="elapsed">{idle}분</span> : background?.length}
    </span>;
  }
  if (task.kind === 'note') return <span className="badge">메모</span>;
  const idle = stalledMinutes(task, now);
  if (idle != null) {
    return <span className="badge stalled" title="실행 중인데 3분 넘게 아무 이벤트가 없습니다.">응답 없음 {idle}분</span>;
  }
  if (inBackground(task)) {
    const bg = task.background!;
    const unknown=bg.some(b=>b.state==='unknown');
    return <span className="badge running" title={`${unknown?'종료 확인 전까지 실행 중으로 유지합니다':'백그라운드에서 일하는 중'}:\n${bg.map((b) => `· ${b.description}`).join('\n')}`}>
      {unknown?'상태 확인 필요':bg.some((b) => b.type === 'local_agent') ? '서브 에이전트' : '백그라운드'} {bg.length}</span>;
  }
  return <span className={`badge ${task.status}`}>{statusLabel(task)}</span>;
}

/** Marks what other people see too. */
export function SharedBadge({ label = '공유 프로젝트' }: { label?: string }) {
  return <span className="shared-badge" role="img" aria-label={label} title={label}><Users aria-hidden="true" /></span>;
}

export function TerminalBadge({ iconOnly = false }: { iconOnly?: boolean }) {
  if (iconOnly) return <span className="badge term" role="img" aria-label="터미널" title="터미널 세션 · 앱에서는 질문에만 답할 수 있습니다"><Terminal aria-hidden="true" /></span>;
  return <span className="badge term" title="터미널에서 실행 중인 세션이 MCP로 붙었습니다. 앱에서는 질문에만 답할 수 있습니다.">터미널</span>;
}
