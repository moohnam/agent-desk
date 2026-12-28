import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { Users, X } from 'lucide-react';
import { inheritedRequests, LINE_CHANGED, type InheritedRequest, type LineReference, type ProjectState } from '../../shared/collaboration.ts';
import { ENGINE_LABEL } from '../../shared/compose.ts';
import { api } from './api.ts';
import { editorFocused, ReplyComposer, subscribeEditorFocus } from './Compose.tsx';
import { linkRequest } from './collaborationLinks.ts';
import type { DeskInput } from './EditorInput.tsx';
import { useDraftSync } from './drafts.ts';
import { changeSharedDraft, dropSharedLine, getSharedDraft, getSharedLine, keepSharedText, setSharedLine, sharedDraftKey, useSharedDraft, type SharedDraft, type Takeover } from './sharedDraft.ts';
import { useEnterSends } from './booleanSetting.ts';
import { sharedSource, splitId, subscribeSources } from './federation.ts';
import { getSharedChoice, setSharedChoice, useSharedChoice } from './sharedChoice.ts';
import { useSharedEngines } from './sharedEngines.ts';
import { SharedOptions, SharedPlanNotes, SharedRefusal, SharedRight } from './SharedOptions.tsx';
import { isWaiting, myRunning, sharedPlan } from './sharedPlan.ts';
import { memberName, sharedProblem, stopMine, useSharedProject, visibilityLabel } from './sharedProjects.ts';
import { openSharedCode } from './sharedCode.ts';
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
  const draftKey = sharedDraftKey(task.id), preparing = useRef(0);
  // Every box of this thread shows the same text, so each of them has to know what it is for.
  const { line, takeover, dropped } = useSharedDraft(task.id);
  const setTakeover = (takeover?: Takeover) => changeSharedDraft(task.id, { takeover });
  const [inherited, setInherited] = useState<{ seq: number; requests?: InheritedRequest[]; error?: string }>();
  const readInherited = async (seq: number) => {
    const [server, thread] = splitId(task.id);
    const state = await linkRequest<ProjectState>(server, { action: 'state', project: splitId(task.project_id)[1], thread, after: Number.MAX_SAFE_INTEGER });
    return inheritedRequests(seq, wanted => state.turns.find(t => t.seq === wanted));
  };
  const reading = takeover && inherited?.seq !== takeover.seq && !offline ? takeover.seq : undefined;
  useEffect(() => {
    if (reading === undefined) return;
    let live = true;
    void readInherited(reading).then(requests => { if (live) setInherited({ seq: reading, requests }); },
      e => { if (live) setInherited({ seq: reading, error: e instanceof Error ? e.message : String(e) }); });
    return () => { live = false; };
  }, [reading]);
  const [text, setText] = useState(() => getSharedDraft(task.id).text);
  const sender = useSharedSend(`shared-send:${task.id}`, known.refresh, task.id);
  // Another line makes it another request. The one that was there when the box opened does not.
  const lineKey = line && JSON.stringify(line), lastLine = useRef(lineKey);
  useEffect(() => { if (lastLine.current === lineKey) return; lastLine.current = lineKey; if (lineKey) sender.edited(); }, [lineKey]);
  const edit = (value: string) => { sender.edited(); setText(value); };
  useEffect(() => keepSharedText(task.id, text), [text, task.id]);
  // Another window edits or sends its own request; this one only shows the text.
  useDraftSync<SharedDraft>(draftKey, value => setText(value?.text ?? ''));
  const editing = useSyncExternalStore(subscribeEditorFocus, editorFocused, () => false);
  const enterSends = useEnterSends();
  if (!project) return <div className="reply-box external-note" role="status">공유 프로젝트의 권한을 확인하고 있습니다…</div>;

  const target = takeover && shared.requests.find(r => r.seq === takeover.seq && r.state === 'running');
  const requests = takeover && inherited?.seq === takeover.seq ? inherited.requests : undefined;
  // Judged again by the server; a request whose answer was lost may have stopped the other already.
  const maybe = !!takeover?.sent && sender.unsure;
  const lost = takeover && (project.role === 'Viewer' ? '뷰어는 작업을 인수할 수 없습니다. 인수를 취소하세요.'
    : !target && !sender.refused && !maybe ? '인수할 실행이 이미 끝났습니다. 인수를 취소하면 아래 글은 일반 답장이 됩니다.' : undefined);
  const plan = sharedPlan(text, takeover?.choice ?? choice, project, known), content = !!text.trim();
  const mine = myRunning(shared, project.me);
  const listed = shared.requests.filter(r => isWaiting(r) || r.author !== project.me);
  const waitingText = new Map((task.queued ?? []).map(q => [splitId(q.id)[1], q.text]));
  const sendable = !offline && !lost && (!takeover || !!requests) && !plan.problem && content, ready = sendable && !dropped;
  /** `lineless`: the user looked, and sends the text without the line that was dropped. */
  const submit = async (lineless = false) => {
    if (!(lineless ? sendable : ready) || sender.busy) return;
    if (lineless) { sender.edited(); changeSharedDraft(task.id, { dropped: undefined }); }
    onSend?.();
    if (takeover && !takeover.sent) setTakeover({ ...takeover, sent: true });
    let moved = false;
    const receipt = await sender.send(takeover || line ? { text, takeover: takeover?.seq, line } : text,
      (id, signal) => api.sendShared(task.id, { ...plan.body, ...(takeover && { takeover: takeover.seq }), ...(line && { reference: line }) }, id, signal)
        .catch(error => { moved = error?.status === 409 && error.message === LINE_CHANGED; throw error; }));
    if (moved && line) { pickAgain(line); onNotice('가리킨 파일이 바뀌어 고른 줄을 뺐습니다. 줄을 다시 고른 뒤 보내세요.'); }
    if (!receipt) return;
    const last = { engine: plan.engine, ...(plan.model !== undefined && { model: plan.model }) }, notices = [receipt.notice];
    // What was typed while it went out stays, with the line it is about. The same thread may be open again in another box, which hears this.
    const left = getSharedDraft(task.id);
    if (left.text === text || !left.text.trim()) {
      // A line picked meanwhile is for the next request.
      const picked = JSON.stringify(left.line) !== lineKey ? left.line : undefined;
      changeSharedDraft(task.id, { text: '', line: picked, takeover: undefined, dropped: undefined });
    } else if (takeover && left.takeover?.seq === takeover.seq) {
      // The thread may remember writing, which was never chosen for this text.
      setSharedChoice(task.id, { write_epoch: undefined });
      setTakeover(undefined);
      notices.unshift('인수를 보냈습니다. 남은 글은 일반 답장입니다.');
    }
    setSharedChoice(task.id, { last });
    const notice = notices.filter(Boolean).join(' ');
    if (notice) onNotice(notice);
  };
  const fail = (error: unknown) => onNotice(error instanceof Error ? error.message : String(error));
  // Read when asked: what was requested before is confirmed before it is taken over.
  const prepare = (seq: number) => {
    const asked = ++preparing.current;
    void readInherited(seq).then(requests => {
      if (asked !== preparing.current || !sender.mounted.current) return;
      // Always starts without writing, and what is chosen for it is not remembered.
      sender.edited(); setInherited({ seq, requests }); setTakeover({ seq, choice: { ...getSharedChoice(task.id), write_epoch: undefined } });
      inputRef.current?.focus();
    }).catch(e => { if (asked === preparing.current && sender.mounted.current) fail(e); });
  };
  const stopOther = (r: typeof listed[number]) => {
    const who = memberName(project, r.author);
    if (confirm(`${who === '이전 멤버' ? who : who + ' 님'}의 #${r.seq} 요청을 중단할까요?`))
      void api.interruptShared(task.id, r.seq, r.author).then(({ stopped }) => onNotice(stopped ? '중단을 요청했습니다.' : '이미 끝난 요청입니다.'), fail);
  };
  /** The file is not as it was when the line was picked: show it as it is now. */
  const pickAgain = (was: LineReference) => { dropSharedLine(task.id, was); openSharedCode(task.id, was); };
  const confirmLine = (seq: number) => {
    void linkRequest(splitId(task.id)[0], { action: 'confirm', seq, reference: line }).then(() => {
      if (getSharedLine(task.id) === line) setSharedLine(task.id, undefined);
      onNotice(`#${seq} 요청을 고른 줄로 다시 확인했습니다.`);
    }, error => {
      fail(error);
      if (error?.status === 409 && line) pickAgain(line);
    });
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
            {own && r.state === 'confirm' && r.reference && (line?.path === r.reference.path
              ? <button className="link" disabled={!!offline} onClick={() => confirmLine(r.seq)}>고른 {line.line}행으로 다시 확인</button>
              : <button className="link" title="가리킨 파일이 바뀌었습니다. 줄을 다시 골라야 실행합니다" onClick={() => openSharedCode(task.id, r.reference!)}>파일 열고 줄 고르기</button>)}
            {own && isWaiting(r) && shared.actions.includes('cancel') && <button className="link" onClick={() => void api.cancelQueued(task.id, String(r.seq)).catch(fail)}>취소</button>}
            {!own && r.state === 'running' && takeover?.seq !== r.seq && shared.actions.includes('takeover') && <button className="link" disabled={sender.busy || !!offline} onClick={() => prepare(r.seq)}>인수…</button>}
            {!own && r.state !== 'stopping' && shared.actions.includes('interrupt_other') && <button className="link" onClick={() => stopOther(r)}>중단…</button>}
          </span>
        </li>;
      })}
    </ol>}
    {takeover && <section className="shared-takeover" aria-label="작업 인수">
      <div><b>#{takeover.seq} 요청을 중단하고 이어받습니다</b>
        <button type="button" className="link" disabled={sender.busy} onClick={() => { sender.edited(); setTakeover(undefined); }}>인수 취소</button></div>
      {requests ? <ol>{requests.map(r => <li key={r.seq}><span>#{r.seq} {memberName(project, r.author)}</span><p>{r.text}</p></li>)}</ol>
        : inherited?.error && inherited.seq === takeover.seq ? <p role="alert">이어받을 요청을 불러오지 못했습니다. {inherited.error}{' '}
          <button type="button" className="link" disabled={!!offline} onClick={() => setInherited(undefined)}>다시 확인</button></p>
        : <p role="status">이어받을 요청을 확인하고 있습니다…</p>}
      <p>위의 남은 작업과 아래에 쓰는 새 요청을 내 계정과 권한으로 함께 처리합니다. 읽기 전용으로 시작하며, 여기서 고른 설정은 이 요청에만 적용합니다.</p>
      <p>인수 요청은 대기열 끝에 들어갑니다. 다른 멤버의 대기 요청이 있으면 그 요청이 먼저 실행될 수 있습니다.</p>
      {maybe && !sender.refused && <p role="alert">앞서 보낸 인수 요청이 이미 접수됐을 수 있습니다. 스레드에서 확인하세요.</p>}
      {lost && <p role="alert">{lost}</p>}
    </section>}
    {line && <div className="shared-line"><button type="button" className="link" title="코드뷰에서 이 줄 열기" onClick={() => openSharedCode(task.id, line)}>{line.path} · {line.line}행</button>
      <button type="button" className="icon-btn" aria-label="고른 줄 빼기" title="고른 줄 빼기" disabled={sender.busy} onClick={() => { sender.edited(); setSharedLine(task.id, undefined); }}><X size={13} /></button></div>}
    <div className="shared-audience"><Users aria-hidden="true" /><span title="보내는 글과 결과를 볼 수 있는 사람">{source?.name} · {task.project_name} · {visibilityLabel(shared.access)}에 공개</span></div>
    <SharedOptions choice={takeover?.choice ?? choice} project={project} plan={plan} engines={known.engines} disabled={sender.busy}
      onChange={change => takeover ? setTakeover({ ...takeover, choice: { ...takeover.choice, ...change } }) : setSharedChoice(task.id, change)} />
    <ReplyComposer inlineReply shared value={text} onChange={edit} onSubmit={() => void submit()} onEscape={onEscape} inputRef={inputRef} onBeforeResize={onBeforeResize}
      projects={[]} tasks={[]} placeholder="" attachments={<SharedRight plan={plan} />}
      submitHint={mine && stopShortcutActive && !editing ? `${sendKey} · 중단 s` : sendKey}
      submitLabel={takeover ? '중단하고 인수' : shared.requests.length && content ? '대기' : '전송'} submitDisabled={!ready || sender.busy} onSendClick={() => void submit()}
      stopTitle="내 요청 중단 (s)" onStop={mine ? () => void stopMine(task).then(onNotice, fail) : undefined}>
      {offline && <div className="reply-note warn" role="status">{offline}. 연결되면 보낼 수 있습니다.</div>}
      {content && plan.problem && <div className="reply-note warn" role="alert">{plan.problem}</div>}
      {dropped && content && <div className="reply-note warn" role="alert">파일이 바뀌어 고른 줄({dropped.path} · {dropped.line}행)이 빠졌습니다.{' '}
        <button type="button" className="link" onClick={() => openSharedCode(task.id, dropped)}>줄 다시 고르기</button>{' '}
        <button type="button" className="link" disabled={!sendable || sender.busy} onClick={() => void submit(true)}>줄 없이 보내기</button></div>}
      <SharedRefusal sender={sender} disabled={!ready} onRenew={() => void submit()} />
      {content && <SharedPlanNotes plan={plan} />}
      {shared.failed && <div className="reply-note" role="status">글을 불러오지 못했습니다. 자동으로 다시 시도합니다.</div>}
      {shared.problem && <div className="reply-note" role="status">마지막 요청이 실패한 이유: {shared.problem}</div>}
    </ReplyComposer>
  </div>;
}
