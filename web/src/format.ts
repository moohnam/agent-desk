import { MODE_LABEL } from '../../shared/compose.ts';
import type { HubEvent, PostKind, TaskStatus, TaskView } from './types.ts';

export const STATUS_LABEL: Record<TaskStatus, string> = {
  waiting: '승인 대기', running: '실행 중', done: '완료', idle: '대기', error: '오류',
};

/** Like STATUS_LABEL, but a task waiting only on its agent's question reads "답 대기". */
export function statusLabel(t: TaskView): string {
  if (t.status === 'waiting' && t.pending_questions > 0 && !t.pending_approvals) return '답 대기';
  if(inBackground(t))return t.background.some(b=>b.state==='unknown')?'작업 상태 확인 필요':'백그라운드 실행 중';
  if (t.status === 'done' || t.status === 'idle') {
    if (t.request_wait === 'pending') return t.request_wait_reason === 'question' ? '미답 질문으로 후속 작업 대기' : '문의 후속 작업 대기';
    if (t.request_wait === 'waiting') return '에이전트 회신 대기';
  }
  return STATUS_LABEL[t.status];
}

/** Work the task's agent left running in the background (subagents, commands) between its turns. */
export const backgroundCount = (t: TaskView) => t.background?.length ?? 0;
/** Between turns but with background work going: shown as working, not as finished. */
export const inBackground = (t: TaskView) => t.status !== 'running' && t.status !== 'waiting' && backgroundCount(t) > 0;
/** Display activity independently of whether the parent turn has already finished. */
export const taskRunning = (t: TaskView | undefined) => !!t && (t.status === 'running' || inBackground(t));

/** An app-run task still "running" with no event for this long is shown as unresponsive. */
export const STALL_MS = 3 * 60_000;

/** Whole minutes since a running app task last said anything, or null if it is not stalled. */
export function stalledMinutes(t: TaskView, nowMs = Date.now()): number | null {
  // A shared request shows nothing until it ends, however long it works.
  if (t.shared || t.source !== 'app' || t.status !== 'running' || backgroundCount(t)>0 || !t.last_event) return null;
  const idle = nowMs - Date.parse(t.last_event.ts);
  return idle >= STALL_MS ? Math.floor(idle / 60_000) : null;
}

/** When a limit window resets: "3시간 47분 뒤 · 17:10", with the date when not today. */
export function resetTime(iso: string, nowMs = Date.now()): string {
  const t = Date.parse(iso);
  const m = Math.max(0, Math.round((t - nowMs) / 60000));
  const rel = m < 60 ? `${m}분 뒤` : m < 1440 ? `${Math.floor(m / 60)}시간 ${m % 60}분 뒤` : `${Math.floor(m / 1440)}일 ${Math.floor((m % 1440) / 60)}시간 뒤`;
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return `${rel} · ${d.toDateString() === new Date(nowMs).toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`}`;
}

export function relTime(iso: string, nowMs = Date.now()): string {
  const s = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}초 전`;
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86400)}일 전`;
}

const SUMMARY_KEYS = ['command', 'file_path', 'pattern', 'url', 'description'];
const summaryKey = (input: Record<string, any>) => SUMMARY_KEYS.find(k => typeof input[k] === 'string');

/** One-line summary of a tool call's input, e.g. the Bash command or the edited file. */
export function toolSummary(name: string, input: Record<string, any> | undefined): string {
  if (!input) return '';
  const key = summaryKey(input);
  if (key) return input[key];
  const json = JSON.stringify(input);
  return json.length > 160 ? json.slice(0, 160) + '…' : json;
}

/** Columns the text takes: Korean and the like take two. */
const columns = (text: string) => text.replace(/[^\x00-\xff]/g, 'xx').length;
/** A command's own description for the line under its summary, if it fits in `room`. */
export const commandNote = (input: Record<string, any> | undefined, room = Infinity): string | undefined =>
  typeof input?.command === 'string' && typeof input.description === 'string' && columns(input.description) <= room ? input.description : undefined;

/**
 * What an approval's summary does not show, in words, or nothing when all of it is there: whoever allows it must
 * know. `note`: the `commandNote` shown under it. `room`: how much of the summary itself is shown; without it, all.
 */
export function unseenInput(name: string, input: Record<string, any> | undefined, note?: string, room?: number): string | undefined {
  if (!input) return;
  const key = summaryKey(input), text = toolSummary(name, input);
  const rest = key ? Object.keys(input).filter(k => k !== key && input[k] !== undefined && !(note !== undefined && k === 'description')).length : 0;
  if (rest) return `요약에 없는 입력 ${rest}개`;
  if (!key && text.endsWith('…') || room !== undefined && (text.includes('\n') || columns(`${name} ${text}`) > room)) return '요약보다 긴 입력';
}

const STATE_LABEL: Record<string, string> = {
  started: '세션 시작', context_reset: '컨텍스트 재구성', turn_done: '턴 완료', finished: '작업 종료', error: '오류', interrupted: '중단됨', handoff: '터미널 세션 넘겨받음', mkdir: '디렉터리 새로 만듦', closed: '세션 닫음',
};

export function modeSummary(detail?: { mode?: unknown; phase?: unknown }): string {
  const mode = detail?.mode;
  if (mode !== 'auto' && mode !== 'default') return '승인 모드';
  return `${MODE_LABEL[mode]} ${detail?.phase === 'applied' ? '적용됨' : '요청됨'}`;
}

export function eventSummary(e: HubEvent): string {
  const p = e.payload;
  switch (e.kind) {
    case 'user': return p.request ? `@${p.request.from}: ${p.text}` : `나: ${p.text}`;
    case 'question': return p.decision === 'cancelled' ? '질문 취소됨' : `질문: ${p.text}`;
    case 'assistant': return p.text;
    case 'tool': return `${p.name} ${toolSummary(p.name, p.input)}`;
    case 'tool_result': return p.isError ? `도구 오류: ${p.text}` : '도구 결과 수신';
    case 'approval': return `${p.toolName} ${p.decision === 'allowed' ? '승인' : '거절'}`;
    case 'status': return p.state === 'mode' ? modeSummary(p.detail) : STATE_LABEL[p.state] ?? p.state;
    default: return p.text ?? '';
  }
}

export const KIND_LABEL: Record<PostKind, string> = {
  user: '내 지시', assistant: '에이전트 발화', approval: '승인 요청', question: '질문', alert: '오류·중단',
};
