import { createPortal } from 'react-dom';
import { taskColor } from './task-colors.ts';
import { Select } from './Select.tsx';
import {TaskAccountProfile} from './AccountProfiles.tsx';
import { ThreadHeader } from './ThreadLayout.tsx';
import { ThreadUsage } from './ThreadUsage.tsx';
import { ChevronDown, Bot, ShieldCheck, Code2, ArrowLeft, Ellipsis, FolderInput, ListRestart, PanelLeft } from 'lucide-react';
import { type CSSProperties, type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ENGINE_LABEL, ENGINES, MODE_LABEL, modelLabel, modelMatches, effortNote, engineOf, modelTagsOf } from '../../shared/compose.ts';
import { modelShort } from './projects.ts';
import type { HubEvent, Project, TaskView } from './types.ts';
import { DraftBadge, SharedBadge, StatusBadge, TerminalBadge } from './badges.tsx';
import { api } from './api.ts';
import { SharedRuns } from './SharedOptions.tsx';
import { SharedPending } from './workspace.ts';
import { sharedSource, splitId, subscribeSources } from './federation.ts';
import { memberName, ROLE_LABEL, sharedProblem, visibilityLabel } from './sharedProjects.ts';

interface TitleEdit { taskId: string; value: string; error?: string; saving?: boolean }

export function ThreadHead({ filter, phone, menuOpen, accountMenuSlot, onCloseMenu, task, project, projects = [], onMoved, model, defaultEffort, events, now, draft, handoff, references, onReferences, subagents, onSubagents, permissionOpen, onPermissions, codeOpen, onCode, onClose, onHandoff, onMenu, onNotice, onRenamed }: {
  filter?: ReactNode; phone?: boolean; menuOpen?: boolean;
  accountMenuSlot?:HTMLDivElement|null; onCloseMenu?:()=>void;
  task: TaskView | undefined; project: Project | undefined; model: string | undefined; defaultEffort?: string; events: HubEvent[];
  now: number; draft: boolean; onClose: () => void; onMenu: (button: HTMLButtonElement) => void;
  onNotice: (message: string) => void; onRenamed: (taskId: string, title: string, revision: number) => void;
  projects?: Project[]; onMoved?: () => void;
  /** Context reset: its panel is open, or closed with work kept; null: none. */
  handoff: 'open' | 'kept' | null; onHandoff: () => void;
  permissionOpen?: boolean; onPermissions?: () => void;
  codeOpen?: boolean; onCode?: () => void;
  references?: { open: boolean; count: number }; onReferences?: () => void;
  /** The subagent pane: open, and how many of the task's subagents run now. */
  subagents?: { open: boolean; running: number }; onSubagents?: () => void;
}) {
  const [profileSelection,setProfileSelection]=useState<{key:string;id:string|null|undefined}>();
  const profileKey=task&&JSON.stringify([task.id,task.reply_session_id,task.runner_id,task.engine]);
  const isNote = task?.kind === 'note';
  const shared = task?.shared;
  const server = useSyncExternalStore(subscribeSources, () => shared && sharedSource(task.id));
  const serverProblem = server && sharedProblem(server);
  const workdir = task?.cwd ?? project?.root_path;
  const [expanded, setExpanded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const detailsOpen = expanded;
  useEffect(() => { setExpanded(false); }, [task?.id, phone]);
  useEffect(() => {
    if (!detailsOpen) return;
    const outside = (e: Event) => {
      const header = toggle.current?.closest('.thread-head');
      if (e.target instanceof Node && !toggle.current?.contains(e.target) && !header?.querySelector('.meta')?.contains(e.target)) setExpanded(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      setExpanded(false);
      toggle.current?.focus();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [detailsOpen]);
  const usage = task && !isNote && !shared && (task.engine!=='claude'||task.source==='external'||profileSelection&&profileSelection.key===profileKey&&profileSelection.id!==undefined)&&<ThreadUsage task={task} model={model} profileId={task.engine==='claude' ? profileSelection?.id ?? undefined : undefined} />;
  const turns = events.filter((e) => e.kind === 'status' && e.payload.state === 'turn_done').length;
  const [titleEdit, setTitleEdit] = useState<TitleEdit>();
  const [move, setMove] = useState<{ projectId: string; saving?: boolean; error?: string }>();
  const moving = useRef(false);
  const moveAttempt = useRef(0);
  const activeTask = useRef(task?.id);
  const attempt = useRef(0);
  const saving = useRef(false);
  const skipBlur = useRef(false);
  activeTask.current = task?.id;
  useEffect(() => {
    activeTask.current = task?.id;
    attempt.current++;
    saving.current = false;
    skipBlur.current = false;
    setTitleEdit(undefined);
    setMove(undefined);
    moving.current = false;
    moveAttempt.current++;
    return () => { activeTask.current = undefined; attempt.current++; };
  }, [task?.id]);
  const editing = titleEdit?.taskId === task?.id ? titleEdit : undefined;
  // Editing ends where it began (the feed after R, the title button after a click), unless the user moved focus meanwhile.
  const returnFocus = useRef<HTMLElement | null>(null);
  const titleButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (editing) return;
    const back = returnFocus.current;
    returnFocus.current = null;
    const active = globalThis.document?.activeElement;
    if (!back || (active && active !== globalThis.document.body)) return;
    if (back.isConnected) back.focus({ preventScroll: true }); else titleButton.current?.focus({ preventScroll: true });
  }, [!!editing]);
  const beginTitleEdit = () => {
    if (!task) return;
    const active = globalThis.document?.activeElement as HTMLElement | null | undefined;
    returnFocus.current = active && active !== globalThis.document.body ? active : null;
    attempt.current++;
    skipBlur.current = false;
    setTitleEdit({ taskId: task.id, value: task.title });
  };
  const cancelTitleEdit = () => {
    skipBlur.current = true;
    attempt.current++;
    saving.current = false;
    setTitleEdit(undefined);
  };
  const saveTitle = async () => {
    if (!task || !editing || saving.current || skipBlur.current) return;
    const title = editing.value.trim();
    if (!title) { setTitleEdit({ ...editing, error: '작업 제목을 입력하세요' }); return; }
    if (title === task.title) { cancelTitleEdit(); return; }
    const taskId = task.id, token = ++attempt.current;
    saving.current = true;
    setTitleEdit({ ...editing, saving: true, error: undefined });
    try {
      const updated = await api.renameTask(taskId, title);
      if (activeTask.current === taskId && attempt.current === token) {
        onRenamed(taskId, updated.title, updated.title_revision ?? 0);
        cancelTitleEdit();
      }
    } catch (error) {
      if (activeTask.current !== taskId || attempt.current !== token) return;
      if (error instanceof SharedPending) { cancelTitleEdit(); onNotice(error.message); }
      else setTitleEdit({ ...editing, error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (attempt.current === token) saving.current = false;
    }
  };
  const destinations = projects.filter(p => task && !shared && p.id !== task.project_id && splitId(p.id)[0] === splitId(task.id)[0]);
  const saveMove = async () => {
    if (!task || !move?.projectId || moving.current) return;
    const taskId = task.id, token = ++moveAttempt.current;
    moving.current = true;
    setMove({ ...move, saving: true, error: undefined });
    try {
      await api.moveTask(taskId, move.projectId);
      onMoved?.();
      if (activeTask.current === taskId && moveAttempt.current === token) setMove(undefined);
    } catch (error) {
      if (activeTask.current !== taskId || moveAttempt.current !== token) return;
      if (error instanceof SharedPending) { setMove(undefined); onNotice(error.message); }
      else setMove({ ...move, error: error instanceof Error ? error.message : String(error) });
    } finally { if (moveAttempt.current === token) moving.current = false; }
  };
  return (
    <ThreadHeader compact expanded={detailsOpen} notice={<>
      {editing?.error && <p className="thread-title-error" role="alert">{editing.error}</p>}
      {move && <form className="thread-move" onSubmit={e => { e.preventDefault(); void saveMove(); }}>
        <label>이동할 프로젝트 <Select aria-label="이동할 프로젝트" value={move.projectId} disabled={move.saving}
          onChange={e => setMove({ projectId: e.target.value })}>
          <option value="">프로젝트 선택</option>
          {destinations.map(p => <option key={p.id} value={p.id} data-description={p.root_path}>{p.name}</option>)}
        </Select></label>
        <button type="submit" className="btn" disabled={!move.projectId || move.saving}>{move.saving ? '이동 중…' : '이동'}</button>
        <button type="button" className="btn" disabled={move.saving} onClick={() => setMove(undefined)}>취소</button>
        <p>같은 작업공간·머신에서 소속만 바꿉니다. 세션·이력·대기 메시지와 원래 실행 경로를 유지하고 새 작업 번호를 받습니다. 다른 머신으로는 세션을 보존해 이동할 수 없습니다.</p>
        {move.error && <p role="alert">{move.error}</p>}
      </form>}
    </>}
      meta={<>
          {task && <span className="detail-task">{task.project_name}#{task.seq}</span>}
          {detailsOpen && task && <span className="detail-status"><StatusBadge task={task} now={now} />{draft && <DraftBadge />}</span>}
          {workdir && <span className="workdir"><code dir="ltr">{workdir}</code></span>}
          {shared && <>
            <span>{visibilityLabel(shared.access)}{shared.access?.visibility === 'selected' && ` (${shared.access.users.map(id => memberName(project?.shared, id)).join(', ')})`}{shared.access?.restrictedFork && ' · 원본의 공개 제한을 따름'}</span>
            {project?.shared && <span>내 역할 {ROLE_LABEL[project.shared.role]}</span>}
            {shared.access && <span>작성자 {memberName(project?.shared, shared.access.creator)}</span>}
            {server && <span>공유 서버 {server.name}{serverProblem ? ` · ${serverProblem}` : ' · 연결됨'}</span>}
            {detailsOpen && project?.shared && <SharedRuns taskId={task.id} project={project.shared} />}
          </>}
          {task && !isNote && !shared && <>
            <span title={`모델은 ${ENGINES.map((e) => `${modelTagsOf(e)}(${ENGINE_LABEL[e]})`).join(', ')}, effort는 #low … #max(${effortNote()}) 태그로 바꿉니다`}>
              {ENGINE_LABEL[engineOf(task.engine)]}{model ? ` · ${modelShort(model)}` : ''}
              {/* Switched by a tag, but no turn has run on it yet. */}
              {task.model && !modelMatches(task.model,model) ? ` → ${modelLabel(task.model)} (다음 턴)` : ''}
              {task.effort ? ` · effort ${task.effort}` : defaultEffort ? ` · effort ${defaultEffort} (기본)` : ''}</span>
            {task.source==='app'&&<TaskAccountProfile slot={accountMenuSlot} onChosen={onCloseMenu} task={task} onNotice={onNotice} onSelected={id=>setProfileSelection({key:profileKey!,id})} />}
            {turns > 0 && <span>턴 {turns}</span>}
            {task.permission_mode && task.source !== 'external' && <span>요청한 승인 모드 {MODE_LABEL[task.permission_mode]}</span>}
            {task.source === 'external' ? <span>외부 세션</span>
              : task.runner_id ? <span title={`러너 ID: ${task.runner_id}`}>러너 {task.runner_label ?? task.runner_id} · {task.runner_connected ? '연결됨' : '연결 대기 · 마지막 확인 상태'}</span>
              : <span>러너 {task.source === null ? '미지정' : '정보 없음'}</span>}
          </>}
          {task && !isNote && !shared && <>
            {!!task.delivery_pending && <span>러너 미수신 {task.delivery_pending}개</span>}
            {!task.live && !task.delivery_pending && task.runner_connected !== false && task.source !== 'external' && <span title="세션이 닫혀 있습니다. 메시지를 전송하면 이어서 다시 시작합니다.">세션 닫힘</span>}
          </>}
      </>}>
        <button className="back" title="스레드 닫기 (q)" aria-label="스레드 닫기" onClick={onClose}><ArrowLeft /></button>
        {task && <span className="thread-chip" style={{ '--pc': taskColor(task.id) } as CSSProperties}
          title={task.source === 'external' ? `${task.project_name}#${task.seq} · ${workdir ?? ''}` : shared ? `공유 프로젝트 · ${task.project_name}#${task.seq}` : `@${task.project_name}#${task.seq}로 이 작업에 보낼 수 있습니다`}><span>{task.project_name}</span>#{task.seq}</span>}
        {shared && <SharedBadge />}
        <h2>
          {editing ? <input className="thread-title-input" aria-label="작업 제목" autoFocus disabled={editing.saving}
            value={editing.value} onChange={(e) => setTitleEdit({ ...editing, value: e.target.value, error: undefined })}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={() => { void saveTitle(); }} onKeyDown={(e) => {
              if (imeKey(e.nativeEvent) || e.defaultPrevented || e.repeat) return;
              if (e.key === 'Enter') { e.preventDefault(); void saveTitle(); }
              if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelTitleEdit(); }
            }} />
            : shared ? <span className="thread-title-button" title={task!.title}>{task!.title}</span>
            : task ? <button ref={titleButton} className="thread-title-button" title="제목 바꾸기 (더블클릭 또는 Shift+R)" aria-keyshortcuts="Shift+R" aria-label={`작업 제목 바꾸기: ${task.title}`} onDoubleClick={beginTitleEdit}
              onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); }}
              onClick={event => { if (event.detail === 0) beginTitleEdit(); }}>{task.title}</button>
              : '스레드'}
        </h2>
        {shared && <span className="thread-visibility" title="이 스레드를 볼 수 있는 사람">{visibilityLabel(shared.access)}</span>}
        {!phone && task && !isNote && !shared && <>
          <span className="thread-model" title={model || ENGINE_LABEL[engineOf(task.engine)]}>
            {model ? modelShort(model) : ENGINE_LABEL[engineOf(task.engine)]}
          </span>
        </>}
        {usage}
        {task?.source === 'external' && <TerminalBadge iconOnly />}
        {task && <StatusBadge iconOnly task={task} now={now} />}
        {draft && <DraftBadge iconOnly />}
        <button className="icon-btn thread-details-toggle phone-thread-action" type="button" ref={toggle}
          aria-label="스레드 상세 정보" title={shared ? "공개 범위 · 내 역할 · 작성자 · 공유 서버 · 모델" : "작업 경로 · 모델 · 승인 모드 · 러너"} aria-expanded={detailsOpen}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); }}
          onClick={() => setExpanded(value => !value)}><ChevronDown /></button>
        {shared && (serverProblem || shared.failed || shared.problem) && <span className="thread-warning" title={serverProblem || (shared.failed ? '글을 불러오지 못했습니다' : shared.problem)}>!</span>}
        {!phone && task && !isNote && !shared && ((task.runner_id && task.source !== 'external' && task.runner_connected === false) || !!task.delivery_pending) && <span className="thread-warning" title={task.delivery_pending ? `러너 미수신 ${task.delivery_pending}개` : "러너 연결 대기"}>!</span>}
        <div className="thread-actions">
        {filter}
        {task && menuOpen && accountMenuSlot && createPortal(<>
          {destinations.length > 0 && <button className="item" role="menuitem" aria-label="프로젝트로 이동" aria-expanded={!!move} disabled={move?.saving}
            onClick={() => { if (!moving.current) { setMove(move ? undefined : { projectId: '' }); onCloseMenu?.(); } }}>
            프로젝트로 이동<FolderInput aria-hidden="true" /></button>}
          {onPermissions && <button className="item" role="menuitem" aria-label="Whitelist" aria-expanded={!!permissionOpen}
            onClick={() => { onCloseMenu?.(); onPermissions(); }}>Whitelist<ShieldCheck aria-hidden="true" /></button>}
        </>, accountMenuSlot)}
        {task && onCode && <button className="icon-btn code-view-toggle" title="코드뷰 열기 / 닫기 (Ctrl /)" aria-keyshortcuts="Control+/" aria-label="코드뷰" aria-pressed={!!codeOpen} onClick={onCode}><Code2 /></button>}
        {task && subagents && <button className="icon-btn" aria-label="서브 에이전트 창" aria-pressed={subagents.open}
          title={`서브 에이전트·백그라운드 창 열기 / 닫기 (b)${subagents.running ? ` · 실행 중 ${subagents.running}개` : ''}`} onClick={onSubagents}>
          <Bot />{subagents.running > 0 && <span>{subagents.running}</span>}</button>}
        {references && <button className="icon-btn phone-thread-action" aria-label="고정한 글 창" aria-keyshortcuts="Control+;" aria-pressed={references.open}
          title="고정 글·문서 창 열기 / 닫기 (Ctrl ;) · 현재 스레드의 선택을 기억합니다" onClick={onReferences}><PanelLeft />{references.count > 0 && <span>{references.count}</span>}</button>}
        {task?.source === 'app' && !shared && !isNote && (
          <button className={`icon-btn phone-thread-action${handoff === 'kept' ? ' kept' : ''}`} aria-pressed={handoff === 'open'}
            title={handoff === 'kept' ? '컨텍스트 재구성 이어서 하기 (X) · 쓰던 정리본이 있습니다' : handoff === 'open' ? '컨텍스트 재구성 패널 닫기 (X)' : '컨텍스트 재구성: 글을 골라 정리본을 만들고 새 세션으로 넘기기 (X)'}
            aria-label={phone ? "컴팩션" : "컨텍스트 재구성"} onClick={onHandoff}><ListRestart /></button>
        )}
        </div>
        <button className="icon-btn phone-thread-action" title={phone ? "스레드 더보기" : "컬럼 메뉴"} aria-label={phone ? "스레드 더보기" : "컬럼 메뉴"} aria-haspopup="menu" aria-expanded={menuOpen}
          onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); }}
          onClick={event => onMenu(event.currentTarget)}><Ellipsis /></button>
    </ThreadHeader>
  );
}
import { imeKey } from './keys.ts';
