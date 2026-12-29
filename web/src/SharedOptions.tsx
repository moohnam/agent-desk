import type { RefObject } from 'react';
import { Eye, Pencil } from 'lucide-react';
import type { SharedProjectInfo } from '../../shared/collaboration.ts';
import { editInput, type DeskInput } from './EditorInput.tsx';
import { splitId } from './federation.ts';
import { useSharedChoice } from './sharedChoice.ts';
import { useSharedEngines } from './sharedEngines.ts';
import { sharedPlan, type SharedPlan } from './sharedPlan.ts';
import { writeTagEdit } from './writeTag.ts';

export const VIEWER_READS = '뷰어는 쓰기를 요청할 수 없습니다';

/**
 * What the request will really be allowed, where personal threads attach files: an eye reads, a pencil writes.
 * Pressing it writes `#write` at the start of the text or takes it out: the text alone says what is asked for,
 * so nothing else is kept or sent.
 */
export function SharedRight({ plan, viewer, text, bodyOf, read, inputRef, onNotice }: {
  plan: SharedPlan; viewer: boolean; text: string; /** A text without where it goes; undefined when it no longer goes to the same place. */ bodyOf: (text: string) => string | undefined;
  read: (body: string) => SharedPlan; inputRef: RefObject<DeskInput | null>; onNotice: (message: string) => void;
}) {
  const denied = viewer && !plan.write, Icon = plan.write ? Pencil : Eye;
  return <button type="button" className="attach shared-right" aria-label={`이 요청의 권한: ${plan.write ? '쓰기' : '읽기 전용'}`}
    aria-pressed={plan.write} aria-disabled={denied || undefined}
    title={plan.write ? '쓰기: 이 요청에서만 파일 편집과 명령을 하나씩 승인한 뒤 실행합니다. 누르면 맨 앞의 #write를 뺍니다'
      : denied ? `읽기 전용: ${VIEWER_READS}` : '읽기 전용: 프로젝트 파일을 읽고 답하기만 합니다. 누르거나 맨 앞에 #write를 쓰면 이 요청에만 쓰기를 허용합니다'}
    onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); }}
    onClick={e => {
      const input = inputRef.current, button = e.currentTarget;
      if (denied) { onNotice(VIEWER_READS); return; }
      if (!input) return;
      const edit = writeTagEdit(text, bodyOf, read);
      if (!edit) { onNotice('이 글은 버튼으로 권한을 바꿀 수 없습니다. 맨 앞의 #write를 직접 고쳐 주세요'); return; }
      editInput(input, edit);
      // From the keyboard it stays on the button, which says what it is now.
      if (!e.detail) button.focus();
    }}><Icon aria-hidden="true" /></button>;
}

/** What the next request of a thread runs with, unless its tags say otherwise. The reply box reads the engines. */
export function SharedRuns({ taskId, project }: { taskId: string; project: SharedProjectInfo }) {
  const known = useSharedEngines(splitId(taskId)[0], false), choice = useSharedChoice(taskId);
  if (!known.engines) return null;
  return <span title="다음 요청을 실행할 엔진과 모델입니다. #codex, #opus, #high 같은 태그로 바꾸면 이 스레드에 유지됩니다">{sharedPlan('', choice, project, known).runs}</span>;
}

/** Why a request was not taken. When an earlier one may have been, only the user can say that the next is new. */
export function SharedRefusal({ sender, disabled, onRenew }: {
  sender: { refused: string; again?: 'maybe' | 'accepted'; busy: boolean; renew: () => void }; disabled: boolean; onRenew: () => void;
}) {
  if (!sender.refused) return null;
  return <div className="reply-note warn" role="alert">{sender.refused}{sender.again && <>
    {sender.again === 'maybe' ? <><br />앞서 보낸 요청이 이미 접수됐을 수 있습니다. 스레드에서 확인하고, 없을 때만 새 요청으로 보내세요.</> : ''}{' '}
    <button type="button" className="link" disabled={disabled || sender.busy} onClick={() => { sender.renew(); onRenew(); }}>새 요청으로 보내기</button>
  </>}</div>;
}

/** What is easy to miss about how this request will run. */
export const planNotes = (plan: SharedPlan): string[] => [
  ...(plan.engine === 'pi' ? ['Pi의 모델과 추론 강도는 설정의 값을 쓰며 멤버에게 보이지 않습니다.'] : []),
  ...(plan.changed ? ['모델이 바뀌어, 이전 모델이 읽은 파일 내용은 이어지지 않습니다.'] : []),
];
export function SharedPlanNotes({ plan }: { plan: SharedPlan }) {
  return <>{planNotes(plan).map(note => <div className="reply-note" key={note}>{note}</div>)}</>;
}
