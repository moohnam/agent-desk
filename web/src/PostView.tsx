import { isThreadPrompt } from './threadFilter.ts';
import {ApprovalBasis, PermissionApproval, permissionAllowLabel} from './PermissionApproval.tsx';
import { MessageLinkMenu } from './MessageLinkMenu.tsx';
import { createPortal } from 'react-dom';
import { imeKey } from './keys.ts';
import { useAnswerWriter, answerOperation } from './answerComposer.tsx';
import {isSendCard, RequestDirection} from './RequestGrants.tsx';
import { RequestMessage } from './RequestMessage.tsx';
import { openLink } from './documentLinks.ts';
import { Bookmark, ChevronRight, Paperclip, PenLine, Trash2 } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { ENGINE_LABEL, ENGINE_SHORT, modelLabel, REQUEST_TOOL, engineOf, type ModelName } from '../../shared/compose.ts';
import { api } from './api.ts';
import { asyncAnswerText } from './asyncAnswers.ts';
import type { AsyncQuestion } from '../../shared/protocol.ts';
import { usesReplyComposer } from '../../shared/question-input.ts';
import { AskCard, isAsk } from './AskCard.tsx';
import { getDraft, setDraft, setSharedDraft, useDraftSync } from './drafts.ts';
import { commandNote, modeSummary, relTime, toolSummary, unseenInput } from './format.ts';
import { useNow } from './clock.ts';
import { useReadingClass } from './reading.ts';
import { useSteadyText } from './steadyText.ts';
import { LongText, Markdown } from './Markdown.tsx';
import { CopyButton } from './CopyButton.tsx';
import { ChannelSources } from './ChannelSources.tsx';
import { modelShort } from './projects.ts';
import { NoteEditor } from './Note.tsx';
import { NotePreview } from './NotePreview.tsx';
import type { Approval, HubEvent, Post, Question, TaskView } from './types.ts';
import type { NoteContext, Subagent } from '../../shared/api.ts';
import { memberName, SHARED_LINKS, sharedPostSource, useSharedProject } from './sharedProjects.ts';
import type { LineReference, SharedEventInfo, SharedProjectInfo } from '../../shared/collaboration.ts';
import { openSharedCode } from './sharedCode.ts';
import { SubagentChips } from './subagents.tsx';
import { SentImages } from './imageAttachments.tsx';
import { sentImages } from './sentImages.ts';

interface Props {
  post: Post;
  task: TaskView | undefined;
  model: string | undefined;
  approval: Approval | undefined;
  /** The still-unanswered question a question post asks, if any. */
  question?: Question;
  colId: string;
  selected: boolean;
  cuttingNote?: boolean;
  /** Its task holds unsent text in a reply or answer box. */
  draft?: boolean;
  expanded: boolean;
  working: boolean;
  flash: boolean;
  inThread?: boolean;
  /** The post sits in a message window that ends before its thread does: what followed it is unknown. */
  unsettled?: boolean;
  /** Draw the conversation line to the post above / below. */
  up?: boolean;
  down?: boolean;
  onSelect: () => void;
  onToggle: () => void;
  onAllow: () => void;
  onDeny: () => void;
  /** Clicking the post (outside its controls) opens its thread; unset inside the thread. */
  onOpenThread?: () => void;
  onError?: (msg: string) => void;
  /** Context reset (컨텍스트 재구성) is picking posts: whether this one is picked; unset when it can't be. */
  picked?: boolean;
  onPick?: () => void;
  /** Reading references, available only beside the split thread. */
  referenced?: boolean;
  onReference?: () => void;
  onAttachNote?: () => void;
  onCutNote?: (control: HTMLButtonElement) => void;
  /** Who speaks, instead of me or the task's engine: posts in a subagent's column. */
  speaker?: { name: string; avatar: string; tag?: string };
  /** The subagents this post's tool calls started, shown as chips that open them. */
  subagents?: Subagent[];
  onSubagent?: (s: Subagent) => void;
}

const ENGINE_NAME: Record<string, string> = ENGINE_LABEL;
const avatarSegments = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : undefined;

function userAvatar(name: unknown) {
  if (typeof name !== 'string') return '나';
  const label = name.trim();
  return avatarSegments?.segment(label).containing(0)?.segment ?? Array.from(label)[0] ?? '나';
}

/** Everything except my own posts is said by the task's engine. */
function author(post: Post, task: TaskView | undefined, project?: SharedProjectInfo) {
  const shared: SharedEventInfo | undefined = post.event.payload.shared;
  if (shared) {
    const name = shared.mine ? '나' : memberName(project, shared.author);
    // Which member asked is part of who answers.
    return post.kind === 'user' ? name : `${ENGINE_NAME[shared.engine ?? ''] ?? shared.engine ?? '에이전트'} · ${name}`;
  }
  // A question another task's agent asked through the desk (desk_request).
  if (post.kind === 'user' && post.event.payload.request) return `@${post.event.payload.request.from}`;
  if (post.kind === 'user') return post.event.payload.author?.ownerName ?? '나';
  const engine = task?.engine ?? 'claude';
  return ENGINE_NAME[engine] ?? engine;
}

/** @mentions and #tags in my own posts stand out, as in the compose box. */
function richText(text: string) {
  return text.split(/((?:^|\s)[@#][^\s]+)/g).map((part, i) =>
    /^\s?[@#]/.test(part) ? <span key={i} className="mention">{part}</span> : part);
}

/**
 * Whether a post would draw the same. Posts are rebuilt whenever their column gets an event, so
 * they are compared by what they show; the task only by its engine (a task changes with each of its
 * events). Handlers are not compared: the caller routes them through its latest state (renderPost).
 */
function asyncOpen(task: TaskView | undefined, id: number): boolean {
  return task?.pending_asks?.some(q => q.event_id === id) ?? false;
}

function samePost(a: Props, b: Props): boolean {
  const x = a.post, y = b.post;
  if (x !== y && (x.id !== y.id || x.kind !== y.kind || x.event !== y.event || x.resolution !== y.resolution
    || x.parent?.kind !== y.parent?.kind || x.activity.length !== y.activity.length
    || x.activity.some((e, i) => e !== y.activity[i]))) return false;
  // Only what the post reads from its task; keep in step with the uses below.
  if ((a.task?.engine ?? null) !== (b.task?.engine ?? null)) return false;
  if (a.task?.kind !== b.task?.kind) return false;
  if (a.speaker?.name !== b.speaker?.name || a.speaker?.avatar !== b.speaker?.avatar || a.speaker?.tag !== b.speaker?.tag) return false;
  // Only AsyncChoices uses the running flag to decide whether to steer the current turn.
  if (x.event.payload.questions?.length && ((a.task?.status === 'running') !== (b.task?.status === 'running')
    || a.task?.pending_asks !== b.task?.pending_asks || a.task?.queued !== b.task?.queued)) return false;
  for (const k of ['model', 'approval', 'question', 'colId', 'selected', 'expanded', 'working', 'flash', 'inThread', 'unsettled', 'up', 'down', 'draft', 'picked', 'referenced', 'cuttingNote', 'subagents'] as const) {
    if (a[k] !== b[k]) return false;
  }
  return !a.onOpenThread === !b.onOpenThread && !a.onAttachNote === !b.onAttachNote && !a.onCutNote === !b.onCutNote;
}

export const PostView = memo(PostViewInner, samePost);

/** "3분 전": kept fresh by the shared clock, without drawing the post again. */
function RelTime({ iso }: { iso: string }) {
  return <>{relTime(iso, useNow())}</>;
}

function PostViewInner(props: Props) {
  const { post, task, approval, question, selected, expanded, working, flash, inThread, up, down } = props;
  const p = post.event.payload;
  const shared: SharedEventInfo | undefined = p.shared;
  const project = useSharedProject(shared && task?.project_id);
  // Members choose engine and model for each request, so a post names its own.
  const model = shared ? shared.model : props.model;
  const isNote = task?.kind === 'note' && post.kind === 'user';
  const text = useSteadyText(String(p.text ?? ''), post.id, post.kind === 'assistant' && !!p.streamId);
  // FeedColumn passes false explicitly. Auxiliary views omit inThread.
  const reading = useReadingClass(inThread === undefined ? false : inThread ? 'chat' : 'column');
  const canEditNote = !!inThread && isNote && !p.clipped;
  const [editing, setEditing] = useState(false);
  const [failedImageText,setFailedImageText] = useState<string | null>(null);
  const onLocalLink = useMemo(() => openLink(post.taskId, props.onError), [post.taskId, props.onError]);
  // Keep the body element stable across selection, clock and unrelated task updates.
  // Markdown parsing and clamped-height measurement then only run for changed content.
  const body = useMemo(() => post.kind === 'alert' ? (
    <>{p.detail?.message ?? '작업이 중단되었습니다.'}
      {Array.isArray(p.detail?.texts) && <ul className="dropped">{p.detail.texts.map((t: string, i: number) => <li key={i}>{t}</li>)}</ul>}</>
  ) : post.kind === 'user' && !isNote ? (() => {
    // Pasted images travel as an appended path line; show them as thumbnails instead.
    const sent = shared || failedImageText === text ? {text,paths:[]} : sentImages(text);
    return <><Markdown text={sent.text} emoji={!p.request} mentions linkPolicy={shared && SHARED_LINKS} taskId={post.taskId} onLocalLink={onLocalLink} onNotice={props.onError} /><SentImages paths={sent.paths} onError={() => setFailedImageText(text)} /></>;
  })() : post.kind === 'assistant' || post.kind === 'user' ? <Markdown text={post.kind === 'assistant' ? questionBody(text, p.questions) : text} emoji={!p.request} mentions={post.kind === 'user' && !isNote} linkPolicy={shared && SHARED_LINKS} taskId={post.taskId} onLocalLink={onLocalLink} onNotice={props.onError} />
    : richText(text), [post.kind, isNote, p, shared, text, failedImageText, onLocalLink, props.onError]);
  const copyText = (post.kind === 'assistant' || post.kind === 'user' || post.kind === 'question') && typeof p.text === 'string' ? p.text : '';
  // Message links are copied from the card's right-click menu, so the header keeps a single copy button.
  const linkable = !!task && !shared && task.kind !== 'note' && !props.speaker && (post.kind === 'user' || post.kind === 'assistant');
  const [linkMenu, setLinkMenu] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => setLinkMenu(null), [post.taskId, post.id]);
  const postTime = post.event.edited_at ?? post.event.ts;
  const engine = shared?.engine ?? task?.engine ?? 'claude';
  const avatar = props.speaker ? ['subagent', props.speaker.avatar] : post.kind === 'user' && p.request ? ['user', '⇄'] : post.kind === 'user' ? ['user', shared ? shared.mine ? '나' : userAvatar(memberName(project, shared.author)) : userAvatar(p.author?.ownerName)] : post.kind === 'alert' ? ['alert', '!']
    : [engine, ENGINE_SHORT[engineOf(engine)]];
  const tag = props.speaker ? (props.speaker.tag ? <span className="tag via">{props.speaker.tag}</span> : null) : isNote && !inThread ? <span className="tag via">메모</span>
    : post.kind === 'approval' ? <span className="tag">{isAsk(p.toolName) ? '질문' : '승인 요청'}</span>
    : post.kind === 'question' ? <span className="tag">질문</span>
    : post.kind === 'alert' ? (p.state === 'interrupted' ? <span className="tag stop">중단됨</span>
      : p.state === 'queue_dropped' ? <span className="tag stop">대기 취소</span>
      : p.state === 'warning' ? <span className="tag stop">경고</span> : <span className="tag err">오류</span>)
    : post.kind === 'user' && p.handoff === 'request' ? <span className="tag via" title="컨텍스트 재구성: 새 세션에 넘길 정리본을 에이전트에게 요청">정리본 요청</span>
    : post.kind === 'user' && p.handoff === 'reset' ? <span className="tag via" title="이전 대화를 비우고 이 메시지 하나로 새 세션을 시작함">컨텍스트 재구성</span>
    : post.kind === 'user' && p.request ? <span className="tag via" title="다른 작업의 에이전트가 데스크를 통해 물음. 이번 턴의 마지막 응답이 답으로 전달됩니다">에이전트 질문</span>
    : post.kind === 'user' && p.delivery === 'now' ? <span className="tag via" title="실행 중인 턴에 끼워넣음">#now</span>
    : post.kind === 'user' && p.delivery === 'later' && p.queued_at ? <span className="tag via" title="턴이 끝나기를 기다렸다가 보냄">#later</span>
    // 'bg': what #fork was called before.
    : post.kind === 'user' && (p.delivery === 'fork' || p.delivery === 'bg') ? <span className="tag via" title={`포크: ${p.forked_from?.title ?? ''}`}>#fork</span>
    : post.kind === 'user' && p.delivery === 'new' ? <span className="tag via" title="같은 프로젝트의 새 작업">#new</span>
    : null;
  // Like Twitter, say whom a post answers unless that post is drawn right above it.
  const replyTo = !up && !isNote && !props.speaker && post.parent ? author(post.parent, task, project) : null;
  const detachedTask = window.__AGENT_DESK_WINDOWS__ && window.__AGENT_DESK_THREAD_WINDOW__?.taskId;
  const cls = ['post', post.kind, inThread && !isNote && isThreadPrompt(post) && 'own-prompt', post.kind === 'user' && p.handoff === 'reset' && 'reset-start', props.picked !== undefined && 'pickable', props.picked && 'picked', up && 'chain-up', down && 'chain-down', selected && 'selected', flash && 'flash'];

  return (
    <article className={cls.filter(Boolean).join(' ')} data-post={post.id} data-col={props.colId} data-selection-task={!isNote&&(post.kind==='assistant'||shared&&post.kind==='user')?post.taskId:undefined}
      data-selection-event={shared?undefined:post.id} data-selection-source={shared&&sharedPostSource(post.kind,shared,project)}
      onClick={(e) => {
        // In the thread a click is for reading and copying text: it neither selects the post nor
        // scrolls. j/k still move the selection there.
        if (props.inThread) return;
        props.onSelect();
        // A click opens the thread, unless it hit a control in the post or ended a text selection.
        if ((e.target as HTMLElement).closest('a, button, input, textarea, select, summary, label')) return;
        if (window.getSelection()?.toString()) return;
        props.onOpenThread?.();
      }}
      onContextMenu={linkable ? (e) => {
        // Selected text, links, code and controls keep the browser's own menu (copy, open link...).
        if (window.getSelection()?.toString()) return;
        if ((e.target as HTMLElement).closest('a, button, input, textarea, select, summary, label, pre, code, .menu')) return;
        e.preventDefault();
        setLinkMenu({ x: e.clientX, y: e.clientY });
      } : undefined}>
      <div className="av-wrap"><div className={`av ${avatar[0]}`}>{avatar[1]}</div></div>
      <div className="main">
        <div className="ph">
          {props.picked !== undefined && (
            <input type="checkbox" className="pick" checked={props.picked} title="재구성에 쓸 글로 고르기 (x)" aria-label="재구성에 쓸 글로 고르기"
              onClick={(e) => e.stopPropagation()} onChange={() => props.onPick?.()} />
          )}
          <span className="name">{props.speaker?.name ?? author(post, task, project)}</span>
          {post.kind !== 'user' && model && !props.speaker && <span className="handle">{modelShort(model)}</span>}
          {tag}
          {props.draft && <span className="draft-badge" title="이 작업에 전송하지 않은 메시지가 있습니다 (이 기기에 저장됨)"><PenLine /> 작성 중</span>}
          <span className="spacer" />
          {shared?.time_unknown ? <span className="time" title="시각을 기록하기 전에 쓴 글입니다">시각 모름</span> : <time className="time" dateTime={postTime} title={`${post.event.edited_at ? '수정 ' : ''}${new Date(postTime).toLocaleString('ko-KR')}`}>
            <RelTime iso={postTime} />
          </time>}
          {copyText && <CopyButton text={copyText} label="메시지 Markdown 원문 복사" className="reference-button" onNotice={props.onError} />}
          {canEditNote && !editing && <>
            {props.onAttachNote && <button type="button" className="icon-btn reference-button" title="에이전트 지시에 첨부" aria-label="에이전트 지시에 첨부"
              disabled={props.cuttingNote} onClick={props.onAttachNote}><Paperclip /></button>}
            <button type="button" className="icon-btn reference-button" data-note-action="edit" title="메모 글 수정 (c)" aria-label="메모 글 수정"
              disabled={props.cuttingNote} onClick={() => setEditing(true)}><PenLine /></button>
            {props.onCutNote && copyText && <button type="button" className="icon-btn reference-button" data-note-action="cut"
              title="메모 글 잘라내기 (dd)" aria-label="메모 글 잘라내기" disabled={props.cuttingNote}
              onClick={event => props.onCutNote?.(event.currentTarget)}><Trash2 /></button>}
          </>}
          {props.referenced !== undefined && <button className="icon-btn reference-button" aria-pressed={props.referenced}
            title={props.referenced ? '고정 해제' : '이 글 고정'} aria-label={props.referenced ? '고정 해제' : '이 글 고정'}
            onClick={(e) => { e.stopPropagation(); props.onReference?.(); }}><Bookmark /></button>}
        </div>
        {replyTo && <div className="replying">↳ <b>@{replyTo}</b>에게 답글</div>}
        {post.kind === 'user' && shared?.reference && <div className="replying">↳ <SharedPlace taskId={post.taskId} at={shared.reference} open={!!inThread} /></div>}
        {post.kind === 'user' && p.request && <div className="replying">⇄ “{p.request.title}”의 에이전트가 물음</div>}
        {post.kind === 'user' && p.handoff === 'reset' && <div className="replying">↻ 새 세션: 이전 대화 없이 이 정리본으로 이어 갑니다</div>}
        {post.kind === 'user' && p.forked_from && <div className="replying">⑂ {p.forked_from.seq ? `#${p.forked_from.seq} ` : ''}“{p.forked_from.title}”에서 포크</div>}

        {canEditNote && editing ? <NoteEditor post={post} onClose={() => setEditing(false)} onError={props.onError} /> : post.kind === 'approval' && approval && detachedTask && approval.task_id !== detachedTask ? (
          <button className="btn" onClick={() => { void window.__AGENT_DESK_WINDOWS__!.openMain({ queue: true }).catch(error => props.onError?.(String(error))); }}>메인 창에서 승인 요청 보기</button>
        ) : post.kind === 'approval' && isAsk(p.toolName) ? (
          <AskCard post={post} approval={approval} onError={props.onError} />
        ) : post.kind === 'approval' ? (
          <ApprovalCard task={task} onError={props.onError} post={post} approval={approval} unsettled={props.unsettled} expanded={expanded || (!!approval && !!inThread && detachedTask === post.taskId)} onAllow={props.onAllow} onDeny={props.onDeny} />
        ) : post.kind === 'question' ? (
          <QuestionCard reading={reading} post={post} question={question} full={!!inThread || expanded}
            onToggle={inThread ? undefined : props.onToggle} onError={props.onError} />
        ) : (
          <LongText full={!!inThread || expanded} className={`body${post.kind === 'assistant' || post.kind === 'user' ? ' md ' + reading : ''}`}
            onToggle={inThread ? undefined : props.onToggle}>
            {body}
          </LongText>
        )}

        {post.kind === 'user' && p.channel_context && <ChannelSources context={p.channel_context} clipped={!!p.clipped} />}
        {post.kind === 'user' && (p.note_context as NoteContext | undefined)?.map((note, index) =>
          <NotePreview key={index} note={note} clipped={!!p.clipped} />)}
        {post.kind === 'assistant' && p.questions?.length > 0 && (
          <AsyncChoices post={post} running={task?.status === 'running'} pending={task?.pending_asks} queued={task?.queued} open={asyncOpen(task, post.id)} onError={props.onError} />
        )}

        <Activity events={post.activity} expanded={expanded} inThread={!!inThread} onToggle={props.onToggle} />
        {!!props.subagents?.length && <SubagentChips items={props.subagents} onOpen={props.onSubagent} />}
        {working && <div className="working"><span className="dots"><span /><span /><span /></span>작업 중…</div>}
      </div>
      {linkMenu && linkable && createPortal(<MessageLinkMenu {...linkMenu} taskId={post.taskId} eventId={post.id}
        onNotice={props.onError} onClose={() => setLinkMenu(null)} />, document.body)}
    </article>
  );
}

function ApprovalCard({ task, post, approval, unsettled, expanded, onAllow, onDeny, onError }: {
  onError?: (message: string) => void;
  task?: TaskView; post: Post; approval: Approval | undefined; unsettled?: boolean; expanded: boolean; onAllow: () => void; onDeny: () => void;
}) {
  const p = post.event.payload;
  const r = post.resolution?.payload, [opened, setOpened] = useState(false), full = expanded || opened;
  const outcome = approval ? null : r ? (r.decision === 'allowed' ? r.mcpConsent ? '✓ 자동 허가' : '✓ 승인함' : r.decision === 'cancelled' ? (r.reason==='expired'?'만료됨':r.reason==='session_lost'?'세션 유실':'취소됨') : '✕ 거절함')
    // No longer pending, decided past the end of a cut message window or expired without a word.
    : unsettled ? '처리됨' : '만료됨';
  const unseen = unseenInput(p.toolName, p.input, commandNote(p.input));
  return (
    <div className={`approve-card${outcome ? ' resolved' : ''}`}>
      {p.toolName === REQUEST_TOOL && (!approval || isSendCard(approval)) ? (<>
        <div className="what" title={p.input?.request_pair?undefined:p.input?.title}>{!p.input?.request_pair && `${p.input?.to}에게 `} {outcome ? '보낼 질문' : '질문을 보내려 합니다'}</div>
        <RequestDirection taskId={approval?.task_id} pair={approval?.input?.request_pair ?? p.input?.request_pair}/>
        <RequestMessage text={String(p.input?.description ?? '')} taskId={post.taskId} onError={onError} />
      </>) : (<>
        <div className="what">{p.toolName} {outcome ? '실행 요청' : '실행을 요청합니다'}</div>
        <pre className="mono">{full ? JSON.stringify(p.input, null, 2) : toolSummary(p.toolName, p.input)}</pre>
        {!full && commandNote(p.input) && <div className="desc">{commandNote(p.input)}</div>}
        {!outcome && !expanded && unseen && <button type="button" className="link" aria-expanded={opened} onClick={e => { e.stopPropagation(); setOpened(!opened); }}>{opened ? '입력 접기' : `${unseen} 보기`}</button>}
      </>)}
      <div className="approve-actions">
        {outcome ? (
          <span className={`resolution ${r?.decision === 'allowed' ? 'ok' : 'no'}`}>
            {outcome}{r?.message ? ` — ${r.message}` : ''}{/* A rule never shows a card first: older records kept a rule saved from its card as `whitelist`. */}
            {r&&<ApprovalBasis payload={r.whitelist?{savedRules:r.whitelist}:r}/>}
          </span>
        ) : (
          <>
            {approval&&<PermissionApproval approval={approval} task={task} onAllow={onAllow}/>}
            <button className="yes" title="승인 (y)" onClick={(e) => { e.stopPropagation(); onAllow(); }}>{permissionAllowLabel(approval)} <kbd>y</kbd></button>
            <button className="no" title="불허 (n)" onClick={(e) => { e.stopPropagation(); onDeny(); }}>불허 <kbd>n</kbd></button>
          </>
        )}
      </div>
    </div>
  );
}

function questionBody(text: string, questions?: AsyncQuestion[]) {
  if (questions?.length !== 1 || !questions[0].options.length) return text;
  const { title, options } = questions[0];
  const lines = text.trim().split(/\r?\n/);
  const start = lines.length - options.length;
  if (start < 1 || !title.trim() || lines.slice(0, start).join('\n').trim() !== title.trim()) return text;
  return options.every((option, i) => {
    const bullet = /^\s*[-*+•]\s+(.+)$/.exec(lines[start+i]);
    return bullet && bullet[1].trim() === option.trim();
  }) ? title : text;
}

/**
 * A Codex async question (request_user_input_async): its turn goes on, and answers target its event ID. Collect a batch's answers before sending; a single option still sends at once.
 */
function AsyncChoices({ post, running, pending, queued, open, onError }: { post: Post; running: boolean; queued?: TaskView['queued']; pending: TaskView['pending_asks']; open: boolean; onError?: (msg: string) => void }) {
  const questions = post.event.payload.questions as AsyncQuestion[];
  const inReply = usesReplyComposer(questions);
  const draftKey = `async-answer:${post.taskId}:${post.id}`;
  const [picks, setPicks] = useState<string[]>(() => getDraft<string[]>(draftKey) ?? questions.map(() => ''));
  const [other, setOther] = useState<ReadonlySet<number>>(() => new Set());
  const focusOther = useRef<number | undefined>(undefined);
  useDraftSync<string[]>(draftKey, value => setPicks(value ?? questions.map(() => '')));
  const savePicks = (next: string[]) => { setPicks(next); setSharedDraft(draftKey, next, { taskId: post.taskId, empty: false }); };
  const [sent, setSent] = useState<string>();
  const sending = useRef(false);
  const answer = post.resolution?.payload.text as string | undefined;
  // Server snapshots govern open questions even when a window omits the answer. Track each snapshot
  // so a delayed receipt cannot lock a question reopened by cancelling its queued answer.
  const pendingState = useRef({ pending, open, generation: 0 });
  if (pendingState.current.pending !== pending) pendingState.current = { pending, open, generation: pendingState.current.generation + 1 };
  useEffect(() => { setSent(undefined); }, [pending]);
  const waiting = queued?.find(q => q.async_question_id === post.id)
    ?? queued?.find(q => q.async_question_ids?.includes(post.id));
  const locked = answer !== undefined || !!waiting || sent !== undefined || !open;
  const send = async (text: string) => {
    if (locked || sending.current) throw new Error('이미 답했거나 답변을 전송 중입니다.');
    sending.current = true;
    const generation = pendingState.current.generation;
    try { const receipt = await answerOperation(`${post.taskId}:async:${post.id}`, async () => {
      const receipt = await api.answerAsync(post.taskId, post.id, running ? `#now\n\n${text}` : text);
      if (receipt.pending || receipt.approvalId) throw new Error('공유 작업의 전송 승인을 기다립니다. 승인 뒤 질문 상태를 확인해 주세요.');
      if (!receipt.queued_id && !receipt.answered) throw new Error('답변 접수 결과를 확인하지 못했습니다.');
      return receipt;
    }, post.taskId);
      const unchanged = pendingState.current.generation === generation;
      setSent(pendingState.current.open && unchanged ? text : undefined);
      if (unchanged || !pendingState.current.open) setSharedDraft(draftKey, null, { empty: true });
      return receipt;
    }
    catch (err) { setSent(undefined); throw err; }
    finally { sending.current = false; }
  };
  const write = useAnswerWriter(post.taskId, `async:${post.id}`, inReply && !locked, send);
  const deliver = (value: string) => { void send(value).catch(err => onError?.(`답을 보내지 못했습니다: ${err instanceof Error ? err.message : err}`)); };
  const pick = (i: number, text: string) => savePicks(picks.map((p, k) => k === i ? text : p));
  const usesOther = (q: AsyncQuestion, i: number) => other.has(i) || (!!picks[i] && !q.options.includes(picks[i]));
  const text = asyncAnswerText(questions, picks);
  const submit = () => { if (text) deliver(text); };
  return (
    <div className={`ask-card async${locked ? ' resolved' : ''}`} onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => { if (!imeKey(e.nativeEvent) && !e.defaultPrevented && !e.repeat && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } }}>
      {questions.map((q, i) => {
        const custom = usesOther(q, i);
        return (
        <div className="ask-q" key={i}>
          {questions.length > 1 && <div className="ask-q">{q.title}</div>}
          {!!q.options.length && <div className="ask-opts" role="radiogroup" aria-label={q.title}>
            {q.options.map((o) => (
              <button key={o} type="button" role="radio" aria-checked={!custom && picks[i] === o}
                className={`ask-opt${!custom && picks[i] === o ? ' on' : ''}`} disabled={locked}
                onClick={() => { setOther(prev => new Set([...prev].filter(index => index !== i))); pick(i, o); if (questions.length === 1) deliver(o); }}>
                <span className="mark">{!custom && picks[i] === o ? '●' : '○'}</span><span>{o}</span>
              </button>
            ))}
            {!locked && <button type="button" role="radio" aria-checked={custom} className={`ask-opt${custom ? ' on' : ''}`}
              onClick={() => {
                if (custom) return;
                focusOther.current = i;
                setOther(prev => new Set(prev).add(i));
                pick(i, '');
              }}><span className="mark">{custom ? '●' : '○'}</span><span>기타</span></button>}
          </div>}
          {!locked && (inReply ? <button className="link" onClick={() => write(q.title)}>입력창에서 답하기</button>
            : (!q.options.length || custom) && <div className="async-input"><textarea className="input" rows={questions.length === 1 ? 1 : 2} aria-label={q.title} placeholder="답 입력…" value={picks[i] ?? ''}
              ref={element => { if (element && focusOther.current === i) { focusOther.current = undefined; element.focus(); } }}
              onChange={event => pick(i, event.target.value)} />
              {questions.length === 1 && <div className="approve-actions">
                <button className="yes" disabled={!text} onClick={submit}>답하기</button>
              </div>}
            </div>)}
        </div>
        );
      })}
      {!locked && questions.length > 1 && (
        <div className="approve-actions">
          <span className="muted small">질문마다 답한 뒤 한 번에 보냅니다</span><span className="spacer" />
          <button className="yes" disabled={!text} onClick={submit}>답하기</button>
        </div>
      )}
      {locked && <div className="resolution muted">{answer !== undefined ? '답함' : waiting ? (waiting.async_question_id === post.id ? `“${waiting.text}” 답변 대기 중` : '메시지 전송 대기 중 · 대기열에서 확인하거나 취소할 수 있습니다') : sent ? (questions.length > 1 ? '답변을 모두 보냈습니다' : `“${sent}” 보냄`) : pending === undefined ? '질문별 미답 상태를 확인하려면 서버를 업데이트해 주세요' : '지금 답을 기다리는 질문이 아닙니다'}</div>}
    </div>
  );
}

/** A question from an attached agent: answered here, in a box under the question. */
function QuestionCard({ reading, post, question, full, onToggle, onError }: {
  reading: string; post: Post; question: Question | undefined; full: boolean; onToggle?: () => void; onError?: (msg: string) => void;
}) {
  const p = post.event.payload;
  const onLocalLink = useMemo(() => openLink(post.taskId, onError), [post.taskId, onError]);
  const body = useMemo(() => <Markdown text={String(p.text ?? '')} taskId={post.taskId} onLocalLink={onLocalLink} onNotice={onError} />, [p.text, post.taskId, onLocalLink, onError]);
  const r = post.resolution;
  const [sent, setSent] = useState<string | null>(null);
  const answer = r?.kind === 'user' ? String(r.payload.text ?? '') : sent;
  const outcome = answer != null ? 'answered' : r ? 'cancelled' : question ? null : 'closed';
  const write = useAnswerWriter(post.taskId, `question:${p.questionId}`, !outcome && !!question, async (text) => {
    await answerOperation(`${post.taskId}:question:${p.questionId}`, () => api.answer(question!.id, text), post.taskId); setSent(text);
    setDraft(`question:${p.questionId}`, null, { empty: true });
  });

  return (
    <div className={`approve-card question-card${outcome ? ' resolved' : ''}`}>
      <div className="what">{outcome ? '에이전트의 질문' : '에이전트가 답을 기다립니다'}</div>
      <LongText full={full} className={'body md ' + reading} onToggle={onToggle}>{body}</LongText>
      {outcome ? (
        <div className="approve-actions">
          <span className={`resolution ${outcome === 'answered' ? 'ok' : 'no'}`}>
            {outcome === 'answered' ? `✓ 답함: ${answer}` : outcome === 'cancelled' ? '취소됨' : '닫힘'}
          </span>
        </div>
      ) : (
        <div className="answer" onClick={(e) => e.stopPropagation()}>
          <button className="link" data-question={question!.id} onClick={() => write(String(p.text ?? '에이전트의 질문'))}>입력창에서 답하기</button>
        </div>
      )}
    </div>
  );
}

const STATE_LABEL: Record<string, string> = { account_changed:'계정 변경', context_reset: '컨텍스트 재구성: 이 세션을 닫고 새 세션으로', started: '세션 시작', model_changed: '모델 적용', turn_done: '턴 완료', finished: '작업 종료', handoff: '터미널 세션 넘겨받음' };

/** A model/effort switch (status 'model'): "모델 → Opus · effort high". */
const modelSwitch = (d: { model?: ModelName | null; effort?: string | null }) =>
  `모델 → ${[d.model ? modelLabel(d.model) : null, d.effort ? `effort ${d.effort}` : null].filter(Boolean).join(' · ') || '엔진 기본'}`;

/** A line of a file on the shared server. Only a thread has the code view beside it. */
function SharedPlace({ taskId, at, open }: { taskId: string; at: LineReference; open: boolean }) {
  const place = `${at.path} · ${at.line}행`;
  return open ? <button type="button" className="link" title="코드뷰에서 이 줄 열기" onClick={event => { event.stopPropagation(); openSharedCode(taskId, at); }}>{place}</button> : <>{place}</>;
}

function Activity({ events, expanded, inThread, onToggle }: { inThread: boolean; events: HubEvent[]; expanded: boolean; onToggle: () => void }) {
  const tools = events.filter((e) => e.kind === 'tool');
  const grants = new Map(events.filter(e=>(e.kind==='approval'||e.kind==='tool')&&(e.payload.whitelist||e.payload.mcpConsent)&&e.payload.toolUseId).map(e=>[e.payload.toolUseId,e.payload]));
  const results = new Map(events.filter((e) => e.kind === 'tool_result').map((e) => [e.payload.toolUseId, e]));
  const done = events.find((e) => e.kind === 'status' && e.payload.state === 'turn_done');
  const modes = events.filter((e) => e.kind === 'status' && (e.payload.state === 'mode' || e.payload.state === 'model'));
  const accounts=events.filter(e=>e.kind==='status'&&e.payload.state==='account_changed');
  const finished = events.some((e) => e.kind === 'status' && e.payload.state === 'finished');
  const forks = events.filter((e) => e.kind === 'status' && e.payload.state === 'forked').length;
  const reset = events.some((e) => e.kind === 'status' && e.payload.state === 'context_reset');
  if (!tools.length && !results.size && !done && !modes.length && !finished && !forks && !reset && !accounts.length) return null;

  const toolIds = new Set(tools.map(t => t.payload.toolUseId));
  const errors = [...results.values()].filter(r => r.payload.isError).length;
  const names = [...new Set(tools.map((t) => t.payload.name))];
  const cost = done?.payload.detail?.cost_usd;
  const line = [
    tools.length ? `도구 ${tools.length}회 · ${names.slice(0, 4).join(', ')}${names.length > 4 ? ' …' : ''}` : '세부',
    ...modes.map((m) => m.payload.state === 'model' ? modelSwitch(m.payload.detail) : modeSummary(m.payload.detail)),
    done ? `턴 완료${cost != null ? ` · 누적 $${Number(cost).toFixed(2)}` : ''}` : null,
    ...accounts.map(e=>`계정 → ${e.payload.detail?.profileName??'변경됨'}`),
    finished ? '작업 종료' : null,
    forks ? `포크 ${forks}개` : null,
    reset ? '컨텍스트 재구성' : null,
  ].filter(Boolean).join(' · ');

  return (
    <div className={`activity${expanded ? ' open' : ''}`} onClick={(e) => e.stopPropagation()}>
      <button className="summary" onClick={onToggle} title="펼치기 (o)">
        <ChevronRight className="tri" />{line}{errors > 0 && <span className="err-mark"> · 실패 {errors}</span>}
      </button>
      {expanded && (
        <ul>
          {events.map((e) => {
            if (e.kind === 'tool') {
              const res = results.get(e.payload.toolUseId);
              return (
                <li key={e.id} className={res?.payload.isError ? 'err' : ''}>
                  <details>
                    <summary>{grants.has(e.payload.toolUseId)&&<span className="whitelist-mark" title={`${grants.get(e.payload.toolUseId)?.whitelist?'Whitelist 규칙':'MCP 연결 승인'}으로 허가됨 · 실행 성공 여부와 별개`} aria-label={grants.get(e.payload.toolUseId)?.whitelist?'Whitelist 허가됨':'MCP 연결 승인으로 허가됨'}>✓ </span>}<span className="tool mono">{e.payload.name}</span>
                      <span className="sum mono">{toolSummary(e.payload.name, e.payload.input)}{res?.payload.isError ? ' ✕' : ''}</span></summary>
                    {grants.has(e.payload.toolUseId)&&<ApprovalBasis payload={grants.get(e.payload.toolUseId)!}/>}
                    {e.payload.shared?.reference && <SharedPlace taskId={e.task_id} at={e.payload.shared.reference} open={inThread} />}
                    <pre>{JSON.stringify(e.payload.input, null, 2)}</pre>
                    {res && <pre className="result">{res.payload.text}</pre>}
                    {(e.payload.clipped || res?.payload.clipped) && <p className="clip-note">피드에는 일부만 옵니다. 스레드에서 전체를 볼 수 있습니다.</p>}
                  </details>
                </li>
              );
            }
            if (e.kind === 'tool_result' && !toolIds.has(e.payload.toolUseId)) {
              return <li key={e.id} className={e.payload.isError ? 'err' : ''}>도구 결과<pre className="result">{e.payload.text}</pre></li>;
            }
            if (e.kind === 'status') {
              const d = e.payload.detail ?? {};
              return (
                <li key={e.id} className="note">
                  {e.payload.state === 'mode' ? modeSummary(d)
                    : e.payload.state === 'model' ? modelSwitch(d)
                    : e.payload.state === 'closed' ? (d.busy ? '진행 중이던 턴을 끊고 세션을 닫았습니다' : '세션을 닫았습니다')
                    : e.payload.state === 'mkdir' ? `디렉터리를 새로 만들었습니다 · ${d.path}`
                    : e.payload.state === 'forked' ? `포크 → ${d.seq ? `#${d.seq} ` : ''}“${d.title}” (새 작업)` : STATE_LABEL[e.payload.state] ?? e.payload.state}
                  {d.model && e.payload.state !== 'model' ? ` · ${modelShort(d.model)}` : ''}
                  {d.duration_ms != null ? ` · ${(d.duration_ms / 1000).toFixed(1)}초` : ''}
                  {e.payload.state === 'finished' && d.summary ? ` · ${d.summary}` : ''}
                  {e.payload.state === 'started' && d.writer_busy ? ' · 다른 Codex 앱이 이 대화를 열고 있어 복제본으로 이어 갑니다' : ''}
                </li>
              );
            }
            if (e.kind === 'approval') {
              if((e.payload.whitelist||e.payload.mcpConsent)&&toolIds.has(e.payload.toolUseId))return null;
              return <li key={e.id} className="note">{e.payload.toolName} {e.payload.decision === 'allowed' ? e.payload.mcpConsent||e.payload.whitelist?'자동 허가':'승인함' : e.payload.decision==='cancelled'?(e.payload.reason==='expired'?'만료됨':e.payload.reason==='session_lost'?'세션 유실':'취소됨'):'거절함'}<ApprovalBasis payload={e.payload}/></li>;
            }
            return null;
          })}
        </ul>
      )}
    </div>
  );
}
