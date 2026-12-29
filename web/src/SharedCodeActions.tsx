import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { Users } from 'lucide-react';
import { codePrompt } from '../../shared/prompt-templates.ts';
import { api } from './api.ts';
import { CodeActions, type CodeActionsProps } from './CodeActions.tsx';
import { sharedSource, splitId, subscribeSources } from './federation.ts';
import { keepSharedPlan, useSharedChoice } from './sharedChoice.ts';
import { getSharedDraft } from './sharedDraft.ts';
import { useSharedEngines } from './sharedEngines.ts';
import { planNotes, SharedPlanNotes, SharedRefusal } from './SharedOptions.tsx';
import { sharedPlan } from './sharedPlan.ts';
import { sharedProblem, useSharedProject, visibilityLabel } from './sharedProjects.ts';
import { sharedRefusal, useSharedSend } from './sharedSend.ts';
import type { TaskView } from './types.ts';
import { writeDraft } from './writeDraft.ts';

/**
 * The selection menu of a shared thread. It sends as the reply box does, with an operation of its own: the text,
 * line and takeover being written there stay as they are. It only ever asks to read; what asks to write is
 * put into the reply box by `onWrite`, where the right shows before it is sent.
 */
export function SharedCodeActions({ task, onWrite, ...props }: Omit<CodeActionsProps, 'taskId' | 'onSend' | 'templatesFrom' | 'blocked' | 'refusal' | 'note' | 'describe'> & {
  task: TaskView; onWrite: (draft: { text: string; caret: number }) => void;
}) {
  const open = props.quote !== undefined, key = `shared-send:quote:${task.id}`;
  const project = useSharedProject(task.project_id), choice = useSharedChoice(task.id);
  const source = useSyncExternalStore(subscribeSources, () => sharedSource(task.id));
  const known = useSharedEngines(open ? splitId(task.id)[0] : undefined);
  const sender = useSharedSend(key, known.refresh, task.id);
  const pick = open ? props.anchor : undefined, latest = useRef(pick);
  latest.current = pick;
  // As when the box is edited: what was refused before is not about this selection.
  useEffect(() => { if (open) sender.edited(); }, [pick]);

  const offline = source && sharedProblem(source);
  const { engines, modelTags, lists, skills, failed } = known;
  // One reading for what the menu says and what it sends.
  const reading = useCallback((text: string) => project && sharedPlan(text, choice, project, { engines, modelTags, lists, skills, failed }),
    [choice, project, engines, modelTags, lists, skills, failed]);
  const read = project && ((text: string) => reading(text)!), plan = reading('글');
  /** How a template runs, when its tags make that differ from what the menu says of the thread. */
  const describe = useCallback((template: string) => {
    const usual = reading('글');
    if (!usual || !engines) return;
    let plan;
    // Its tags are at the very start, so what is quoted after it does not matter.
    try { plan = reading(codePrompt(template, '```text\n글\n```'))!; } catch (error) { return error instanceof Error ? error.message : String(error); }
    if (plan.problem) return plan.problem === usual.problem ? undefined : `보낼 수 없습니다: ${plan.problem}`;
    if (plan.runs === usual.runs) return;
    const known = planNotes(usual);
    return [`실행: ${plan.runs}.`, ...planNotes(plan).filter(note => !known.includes(note))].join(' ');
  }, [reading, engines]);

  const send = async (text: string) => {
    if (!read) throw new Error('공유 프로젝트의 권한을 확인하고 있습니다…');
    if (offline) throw new Error(`${offline}. 연결되면 보낼 수 있습니다.`);
    if (getSharedDraft(task.id).takeover) throw new Error('작업 인수를 준비하고 있습니다. 인수를 보내거나 취소한 뒤 전송하세요.');
    const plan = read(text);
    if (plan.problem) throw new Error(plan.problem);
    if (plan.write) { onWrite(writeDraft(text, getSharedDraft(task.id).text, read)); return { unsent: true }; }
    const waits = task.shared!.requests.length > 0;
    const receipt = await sender.send(text, (id, signal) => api.sendShared(task.id, plan.body, id, signal));
    if (!receipt) {
      const why = sharedRefusal(key);
      // Shown with `again` where it was picked; anywhere else the menu only says why.
      if (why && (!sender.mounted.current || latest.current !== pick)) throw new Error(why);
      return { unsent: true };
    }
    keepSharedPlan(task.id, plan);
    return { task_id: task.id, notice: receipt.notice, existing: receipt.existing, ...(waits && { queued_id: String(receipt.seq) }) };
  };
  // Templates are of this desk, not of the shared server.
  return <CodeActions {...props} taskId={task.id} templatesFrom="" onSend={send} describe={describe}
    // Until the engines are known a pick could not go; offline it says so. One that asks to write waits too:
    // whether its tags agree with those of the draft cannot be told without the models.
    blocked={sender.busy || !!project && !offline && !known.engines}
    note={<><div className="shared-audience"><Users aria-hidden="true" /><span title="보내는 글과 결과를 볼 수 있는 사람과, 실행할 엔진과 모델입니다. 템플릿 맨 앞의 태그로 바꿀 수 있습니다">
      {visibilityLabel(task.shared!.access)}에 공개 · {known.engines && plan ? plan.runs : '실행 모델 확인 중'} · 읽기 전용</span></div>
      {plan && (known.engines ? <SharedPlanNotes plan={plan} /> : !offline && failed && <div className="reply-note warn" role="alert">{plan.problem}</div>)}</>}
    refusal={again => <SharedRefusal sender={sender} disabled={false} onRenew={again} />} />;
}
