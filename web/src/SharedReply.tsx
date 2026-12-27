import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { Users } from 'lucide-react';
import { ENGINE_LABEL } from '../../shared/compose.ts';
import { api } from './api.ts';
import { editorFocused, ReplyComposer, subscribeEditorFocus } from './Compose.tsx';
import type { DeskInput } from './EditorInput.tsx';
import { getDraft, setDraft, useDraftSync } from './drafts.ts';
import { useEnterSends } from './booleanSetting.ts';
import { sharedSource, splitId, subscribeSources } from './federation.ts';
import { setSharedChoice, useSharedChoice } from './sharedChoice.ts';
import { useSharedEngines } from './sharedEngines.ts';
import { SharedOptions, SharedPlanNotes, SharedRight } from './SharedOptions.tsx';
import { isWaiting, myRunning, sharedPlan } from './sharedPlan.ts';
import { memberName, sharedProblem, stopMine, useSharedProject, visibilityLabel } from './sharedProjects.ts';
import { useSharedSend } from './sharedSend.ts';
import type { TaskView } from './types.ts';

const STATE = { queued: '대기', confirm: '줄 확인 필요', running: '실행 중', stopping: '중단 중' } as Record<string, string>;

/** The reply box of a shared thread: the same input, with who reads it and what it may do beside it. */
export function SharedReplyBox({ task, inputRef, onNotice, onSend, onEscape, onBeforeResize, stopShortcutActive }: {
  task: TaskView; inputRef: RefObject<DeskInput | null>; onNotice: (message: string) => void; stopShortcutActive: boolean;
  onSend?: () => void; onEscape?: () => void; onBeforeResize?: () => (() => void) | undefined;
}) {
  const shared = task.shared!, project = useSharedProject(task.project_id);
  const source = useSyncExternalStore(subscribeSources, () => sharedSource(task.id));
  const offline = source && sharedProblem(source);
  const known = useSharedEngines(splitId(task.id)[0]);
  const choice = useSharedChoice(task.id);
  const draftKey = `reply:${task.id}`;
  const [text, setText] = useState(() => getDraft<{ text: string }>(draftKey)?.text ?? '');
  const revision = useRef(0);
  const sender = useSharedSend(`shared-send:${task.id}`, known.refresh, task.id);
  const edit = (value: string) => { revision.current++; sender.edited(); setText(value); };
  useEffect(() => { setDraft(draftKey, { text }, { taskId: task.id, empty: !text.trim() }); }, [draftKey, text, task.id]);
  // Another window edits or sends its own request; this one only shows the text.
  useDraftSync<{ text: string }>(draftKey, value => { revision.current++; setText(value?.text ?? ''); });
  const editing = useSyncExternalStore(subscribeEditorFocus, editorFocused, () => false);
  const enterSends = useEnterSends();
  if (!project) return <div className="reply-box external-note" role="status">공유 프로젝트의 권한을 확인하고 있습니다…</div>;

  const plan = sharedPlan(text, choice, project, known), content = !!text.trim();
  const mine = myRunning(shared, project.me);
  const listed = shared.requests.filter(r => isWaiting(r) || r.author !== project.me);
  const waitingText = new Map((task.queued ?? []).map(q => [splitId(q.id)[1], q.text]));
  const ready = !offline && !plan.problem && content;
  const submit = async () => {
    if (!ready || sender.busy) return;
    const unchanged = revision.current, submitted = getDraft(draftKey);
    const { engine, model, effort, write } = plan.body;
    onSend?.();
    const receipt = await sender.send(text, [engine, model, effort, write], id => api.sendShared(task.id, plan.body, id));
    if (!receipt) return;
    setSharedChoice(task.id, { last: { engine: plan.engine, ...(plan.model !== undefined && { model: plan.model }) } });
    // What was typed while it went out stays.
    if (revision.current === unchanged && (sender.mounted.current || getDraft(draftKey) === submitted)) {
      setDraft(draftKey, null, { empty: true });
      setText('');
    }
    if (receipt.notice) onNotice(receipt.notice);
  };
  const fail = (error: unknown) => onNotice(error instanceof Error ? error.message : String(error));
  const stopOther = (r: typeof listed[number]) => {
    const who = memberName(project, r.author);
    if (confirm(`${who === '이전 멤버' ? who : who + ' 님'}의 #${r.seq} 요청을 중단할까요?`))
      void api.interruptShared(task.id, r.seq, r.author).then(({ stopped }) => onNotice(stopped ? '중단을 요청했습니다.' : '이미 끝난 요청입니다.'), fail);
  };
  const sendKey = enterSends ? 'Enter' : /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ + ↩' : 'Ctrl + Enter';
  return <div className="reply-box shared-reply">
    {listed.length > 0 && <ol className="queued" aria-label="실행 중이거나 대기 중인 공유 요청">
      {listed.map(r => {
        const own = r.author === project.me, name = `${memberName(project, r.author)} · ${ENGINE_LABEL[r.engine] ?? r.engine} · ${r.write ? '쓰기' : '읽기 전용'}`;
        return <li key={r.seq}>
          <span className="n">{STATE[r.state] ?? r.state} #{r.seq}</span>
          <span className="t" title={waitingText.get(String(r.seq))}>{name}{waitingText.has(String(r.seq)) && ` · ${waitingText.get(String(r.seq))}`}</span>
          <span className="q-acts">
            {own && isWaiting(r) && shared.actions.includes('cancel') && <button className="link" onClick={() => void api.cancelQueued(task.id, String(r.seq)).catch(fail)}>취소</button>}
            {!own && r.state !== 'stopping' && shared.actions.includes('interrupt_other') && <button className="link" onClick={() => stopOther(r)}>중단…</button>}
          </span>
        </li>;
      })}
    </ol>}
    <div className="shared-audience"><Users aria-hidden="true" /><span title="보내는 글과 결과를 볼 수 있는 사람">{source?.name} · {task.project_name} · {visibilityLabel(shared.access)}에 공개</span></div>
    <SharedOptions choice={choice} project={project} plan={plan} engines={known.engines} disabled={sender.busy}
      onChange={change => setSharedChoice(task.id, change)} />
    <ReplyComposer inlineReply shared value={text} onChange={edit} onSubmit={() => void submit()} onEscape={onEscape} inputRef={inputRef} onBeforeResize={onBeforeResize}
      projects={[]} tasks={[]} placeholder="" attachments={<SharedRight plan={plan} />}
      submitHint={mine && stopShortcutActive && !editing ? `${sendKey} · 중단 s` : sendKey}
      submitLabel={shared.requests.length && content ? '대기' : '전송'} submitDisabled={!ready || sender.busy} onSendClick={() => void submit()}
      stopTitle="내 요청 중단 (s)" onStop={mine ? () => void stopMine(task).then(onNotice, fail) : undefined}>
      {offline && <div className="reply-note warn" role="status">{offline}. 연결되면 보낼 수 있습니다.</div>}
      {content && plan.problem && <div className="reply-note warn" role="alert">{plan.problem}</div>}
      {sender.refused && <div className="reply-note warn" role="alert">{sender.refused}</div>}
      {content && <SharedPlanNotes plan={plan} />}
      {shared.failed && <div className="reply-note" role="status">글을 불러오지 못했습니다. 자동으로 다시 시도합니다.</div>}
      {shared.problem && <div className="reply-note" role="status">마지막 요청이 실패한 이유: {shared.problem}</div>}
    </ReplyComposer>
  </div>;
}
