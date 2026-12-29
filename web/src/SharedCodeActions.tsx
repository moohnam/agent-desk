import { useEffect, useRef, useSyncExternalStore } from 'react';
import { api } from './api.ts';
import { CodeActions, type CodeActionsProps } from './CodeActions.tsx';
import { sharedSource, splitId, subscribeSources } from './federation.ts';
import { keepSharedPlan, useSharedChoice } from './sharedChoice.ts';
import { getSharedDraft } from './sharedDraft.ts';
import { useSharedEngines } from './sharedEngines.ts';
import { SharedRefusal } from './SharedOptions.tsx';
import { sharedPlan } from './sharedPlan.ts';
import { sharedProblem, useSharedProject } from './sharedProjects.ts';
import { sharedRefusal, useSharedSend } from './sharedSend.ts';
import type { TaskView } from './types.ts';

/**
 * The selection menu of a shared thread. It sends as the reply box does, with an operation of its own: the text,
 * line and takeover being written there stay as they are. It only ever asks to read; what asks to write is
 * put into the reply box by `onWrite`, where the right shows before it is sent.
 */
export function SharedCodeActions({ task, onWrite, onNotice, ...props }: Omit<CodeActionsProps, 'taskId' | 'onSend' | 'templatesFrom' | 'blocked' | 'refusal'> & {
  task: TaskView; onWrite: (text: string) => void; onNotice: (message: string) => void;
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

  const send = async (text: string) => {
    const offline = source && sharedProblem(source);
    if (!project) throw new Error('공유 프로젝트의 권한을 확인하고 있습니다…');
    if (offline) throw new Error(`${offline}. 연결되면 보낼 수 있습니다.`);
    if (getSharedDraft(task.id).takeover) throw new Error('작업 인수를 준비하고 있습니다. 인수를 보내거나 취소한 뒤 전송하세요.');
    const plan = sharedPlan(text, choice, project, known);
    if (plan.problem) throw new Error(plan.problem);
    if (plan.write) { onWrite(text); return { unsent: true }; }
    const waits = task.shared!.requests.length > 0;
    const receipt = await sender.send(text, (id, signal) => api.sendShared(task.id, plan.body, id, signal));
    if (!receipt) {
      const why = sharedRefusal(key);
      if (why && (!sender.mounted.current || latest.current !== pick)) onNotice(`앞서 선택한 내용을 보내지 못했습니다. ${why}`);
      return { unsent: true };
    }
    keepSharedPlan(task.id, plan);
    return { task_id: task.id, notice: receipt.notice, existing: receipt.existing, ...(waits && { queued_id: String(receipt.seq) }) };
  };
  // Templates are of this desk, not of the shared server.
  return <CodeActions {...props} taskId={task.id} templatesFrom="" onSend={send} blocked={sender.busy}
    refusal={again => <SharedRefusal sender={sender} disabled={false} onRenew={again} />} />;
}
