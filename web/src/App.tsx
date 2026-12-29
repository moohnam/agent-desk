import { listenForDeckKeys, type DeckHandlers } from './keys.ts';
import {LibraryResults} from './LibraryResults.tsx';
import {SharedInvitation} from './SharedInvitation.tsx';
import {SharedProjects} from './WorkspaceServer.tsx';
import {onOpenShared} from './collaborationLinks.ts';
import { useThreadAutoScroll } from './booleanSetting.ts';
import {Select} from './Select.tsx';
import {THREAD_FILTERS,filterThreadPosts,nextThreadFilter,type ThreadFilter} from './threadFilter.ts';
import type { MainWindowTarget, ThreadWindowTarget } from './threadWindows.ts';
import { AttachmentImageContext, AttachmentImagePane, type AttachmentImage } from './AttachmentImagePane.tsx';
import {RequestGrantDialog, RequestGrantList, RequestGrantOpener, RequestTasks} from './RequestGrants.tsx';
import { isPermissionApproval } from './PermissionApproval.tsx';
import { SelectionActions } from './SelectionActions.tsx';
import { ThemeToggle } from './ThemeToggle.tsx';
import {PermissionPanel,type PermissionLeave} from './PermissionPanel.tsx';
import { useMessageNavigation } from './useMessageNavigation.ts';
import { MESSAGE_OPEN, parseMessageLink, messageLink } from './messageLinks.ts';
import { ThreadFrame, ThreadFeed } from './ThreadLayout.tsx';
import { startCodeOpening } from './codeOpening.ts';
import type { LineReference } from '../../shared/collaboration.ts';
import { changeSharedDraft, dropLoneLines } from './sharedDraft.ts';
import { quoteAfter } from '../../shared/prompt-templates.ts';
import { onSharedCode, sharedCodeRequest, type SharedCodeRequest } from './sharedCode.ts';
import { sendCode } from './codeSend.ts';
import { CodePanelBoundary, DeferredCodePanel, DeferredSharedCodePanel } from './CodePanelBoundary.tsx';
import { useRemovalView } from './useRemovalView.ts';
import { feedCursor } from './feedCache.ts';
import { ThreadPrompt } from './ThreadPrompt.tsx';
import { ThreadPosts, type ThreadPostActions } from './ThreadPosts.tsx';
import { createFeedLayout, createModelLookup } from './feedDerivations.ts';
import { ANSWER_COMPOSE, ANSWER_START, ANSWER_SENT } from './answerComposer.tsx';
import { FileAppPickerHost } from './FileAppPicker.tsx';
import { DOCUMENT_OPEN, CODE_OPEN, projectConfigLink, isCodeLink, isDocumentLink } from './documentLinks.ts';
import { compareEvents, discoverSources, endedSources, missingTaskName, requestOrigin, scopeId, sharedSource, splitId, UNKNOWN_ORIGIN } from './federation.ts';
import { sharedProblem, sharedUnavailable } from './sharedProjects.ts';
import { ArrowRight, ArrowUp, Bell, BellOff, Columns3, Folder, Keyboard, LayoutDashboard, ListTodo, Network, Plus, Puzzle, Search, Smartphone, SquarePen } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { api } from './api.ts';
import { isAsk } from './AskCard.tsx';
import { AccessDialog, AccessRequests } from './AccessDialog.tsx';
import { ModelDialog } from './ModelDialog.tsx';
import { SettingsDialog, runnerGuidance } from './SettingsDialog.tsx';
import { useUpdates } from './useUpdates.ts';
import { UpdateSettingsButton } from './Updates.tsx';
import { RunnersDialog } from './Runners.tsx';
import { SshPeers, useWorkspaceRequests, WorkspaceDialog, initialLocation, inLocation, useAllSources } from './Workspaces.tsx';
import { SharedPending, workspaceId } from './workspace.ts';
import { writeClipboardText } from './clipboard.ts';
import { noteRevision } from './noteEvents.ts';
import { ApprovalQueue, queueItems, type QueueItem } from './ApprovalQueue.tsx';
import { ColumnFinder } from './ColumnFinder.tsx';
import { ChannelsDialog } from './Channels.tsx';
import { ChannelColumn } from './ChannelColumn.tsx';
import { ProjectRenameDialog } from './ProjectRenameDialog.tsx';
import { ColumnDialog } from './ColumnDialog.tsx';
import { ComposeDrawer, DenyDialog, ReplyBox } from './Compose.tsx';
import { useEditorMode } from './editorMode.ts';
import { deskInputSelector, inputElement, type DeskInput } from './EditorInput.tsx';
import { NoteReply } from './Note.tsx';
import type { NoteContext } from '../../shared/api.ts';
import { SkillsDialog } from './Skills.tsx';
import { stalledMinutes, taskRunning } from './format.ts';
import { HandoffPanel, handoffDelivering, toggleHandoff, togglePick, useHandoff } from './Handoff.tsx';
import { flushDrafts, getDraft, setSharedDraft, pruneDrafts, useDraftTasks } from './drafts.ts';
import { confirmedMissingTask, keepTaskDraft } from './draftRetention.ts';
import { DEFAULT_WIDTH, SAVE_DELAY, useColumnWidths, useColumns } from './columns.ts';
import { buildPosts, placeThread } from './posts.ts';
import { taskColor } from './task-colors.ts';
import type { Approval, Channel, ColumnDef, HubEvent, PlacedPost, Post, TaskStatus, TaskView } from './types.ts';
import { useColumnFeeds, useHub, useTaskEvents } from './useHub.ts';
import { SearchHead } from './Search.tsx';
import { parseSearch, taskSearchQuery } from './search.ts';
import { ORDERED, SORT_LABEL, VIEWS, VIEW_MAX, applyOrder, defaultColumn, viewColumns, viewColumnLimit, useView, type View, type ViewSort } from './views.ts';
import { SEARCH, THREAD, columnTitle, firstPostBelow, isAllFilter, observeThreadSize, withoutSharedNames } from './layout.ts';
import { NARROW, PHONE, isNarrow, useMedia } from './media.ts';
import { FIXED_NOTE, onDeckKey, type DeckKeyContext } from './deckKeys.ts';
import { Chip } from './badges.tsx';
import { SharedManage, type SharedManaging } from './SharedManage.tsx';
import { SharedReplyBox } from './SharedReply.tsx';
import { EXTERNAL_NOTE, FeedColumn, sameCtx, type ColumnActions, type ColumnCtx, type DeckColumn } from './FeedColumn.tsx';
import { ThreadHead } from './ThreadHead.tsx';
import { SubagentPanel, type SubagentPaneKeys } from './SubagentPanel.tsx';
import { isActive, isCommand, isCurrentCommand, hasSubagentPaneTarget, backgroundRunningCount, subagentKey, useSubagents, type Subagent } from './subagents.tsx';
import { ThreadReferences } from './ThreadReferences.tsx';
import { useThreadReferences } from './threadReferences.ts';
import { PANE_VISIBILITY_EVENT } from './mermaid.ts';
import { AUTO_ORDER, ColumnMenu } from './ColumnMenu.tsx';
import { Help } from './Help.tsx';
import { setNotify, useDeskNotifications, useNotifyState } from './notify.ts';
import { PANE_DEFAULT, PANE_MAX, PANE_MIN, ResizeHandle, SplitHandle } from './handles.tsx';

const QUOTE_CLOSED = '초안에 열려 있던 코드나 HTML을 닫는 줄을 인용 앞에 넣었습니다.';
/** Typing pauses this long before the search panel asks the hub again. */
const SEARCH_DEBOUNCE_MS = 250;
const VIEW_ICON = { custom: Columns3, project: Folder, task: ListTodo, status: LayoutDashboard };
/** "작업별 컬럼으로 나누기" makes at most this many columns at once. */
const SPLIT_MAX = 6;
/** On a phone there are no columns: one feed of everything, with the thread laid over it. */
const PHONE_FEED: ColumnDef = { id: 'phone', title: '전체', filter: {} };
const THREAD_WIDTH = 460;
/** Idle time after which a feed scrolled away from new posts returns to the top. */
const IDLE_RETURN_MS = 20_000;
const DRAWER_KEY = 'agent-desk.composeOpen';
/** '0': the thread opens as a column beside the others; otherwise it floats over the right half. */
const FLOAT_KEY = 'agent-desk.threadFloat';
/** Share of the workspace the split thread takes, as a percentage. */
const SPLIT_KEY = 'agent-desk.threadSplit';
/**
 * On a small workspace the split thread grows to at least PANE_MIN_PX; when that would leave the
 * deck less than DECK_MIN_PX, the thread covers the whole workspace instead.
 */
const PANE_MIN_PX = 560, DECK_MIN_PX = 420;

/** Keep the hidden deck's geometry and DOM; don't reconcile its content while reading references. */
const ColumnDeck = memo(function ColumnDeck({ inactive, phone, elementRef, children }: {
  inactive: boolean; phone: boolean; elementRef: RefObject<HTMLElement | null>; children: ReactNode;
}) {
  return <main className={`deck${phone ? ' phone' : ''}${inactive ? ' reading-hidden' : ''}`} ref={elementRef}
    aria-hidden={inactive} inert={inactive}>{children}</main>;
}, (a, b) => a.inactive && b.inactive && a.phone === b.phone);

export function App() {
  const windows = window.__AGENT_DESK_WINDOWS__;
  const [detached] = useState(() => windows && window.__AGENT_DESK_THREAD_WINDOW__);
  const editorMode = useEditorMode();
  const [codeRequest,setCodeRequest]=useState<ReturnType<typeof startCodeOpening> | SharedCodeRequest | null>(null);
  const codeTask=codeRequest?.taskId;
  const closeCode=useCallback(()=>setCodeRequest(null),[]);
  useEffect(()=>()=>codeRequest?.controller?.abort(),[codeRequest]);
  /** The task whose subagent pane is open; it shows only beside that task's thread. */
  const [subagentTask, setSubagentTask] = useState<string | null>(null);
  /** The subagent a chip asked the pane to show. */
  const [subagentReveal, setSubagentReveal] = useState<{ key: string; n: number }>();
  const referenceNavigation = useRef<((direction: -1 | 1) => void) | null>(null);
  const subagentKeys = useRef<SubagentPaneKeys | null>(null);
  const closeSubagents = useCallback(() => { setSubagentTask(null); setSubagentReveal(undefined); }, []);
  const activeThread = useRef<string | null>(null);
  const rawHub = useHub(activeThread);
  const hub = useRemovalView(rawHub);
  const updates = useUpdates();
  const updateVersion = updates.view?.latest ?? updates.view?.available;
  const newVersion = !!updates.view?.current && !!updateVersion && updateVersion !== updates.view.current;
  const [locationFilter,setLocationFilter]=useState(initialLocation);
  const changeLocation=(value:string)=>{jumpIndex.current={};setQueueActive(false);setLocationFilter(value);try{localStorage.setItem('agent-desk.location',value);}catch{/* optional preference */}};
  const visibleTasks=useMemo(()=>new Map([...hub.tasks].filter(([,t])=>inLocation(t,locationFilter))),[hub.tasks,locationFilter]);
  const visibleProjects=useMemo(()=>{if(!locationFilter)return hub.projects;const ids=new Set([...visibleTasks.values()].map(t=>t.project_id));return hub.projects.filter(p=>ids.has(p.id));},[hub.projects,visibleTasks,locationFilter]);
  const [custom, setCustom] = useColumns();
  const { view, setView, byTask: viewByTask, setByTask: setViewByTask, order: viewOrder, setOrder: setViewOrder } = useView();
  const [widths, setWidth] = useColumnWidths();
  const [queueActive, setQueueActive] = useState(false);
  // Keep successful submissions locked until the hub confirms their removal as well.
  const resolvingApprovals = useRef(new Map<string, { operation: Promise<void>; status: 'sending' | 'sent' }>());
  const pendingQueueIds = useRef(new Set<string>());
  const [queueDecisionStates, setQueueDecisionStates] = useState<ReadonlyMap<string, 'sending' | 'sent' | 'failed'>>(new Map());
  const queueGuards = useRef(new Map<string, { until: number; protectDeck: boolean }>());
  const [permissionContext,setPermissionContext]=useState<{taskId:string;approvalId?:string;opening:string}>();
  const permissionLeave=useRef<PermissionLeave>(()=>{}),permissionBypass=useRef(false);
  /** The thread whose unsaved permission rules went with its panel while its deletion waited. */
  const permissionUnsaved=useRef(false),lostRules=useRef<string>(undefined);
  /** Deleted, or its deletion waits for a runner: its permission panel is gone with it, and cannot be asked. */
  const removed=(taskId:string)=>hub.gone.has(taskId)||hub.removalsReady&&hub.hiddenTasks.has(taskId);
  const guardPermission=(action:()=>void,cancel?:()=>void)=>{if(!permissionContext||permissionBypass.current||removed(permissionContext.taskId))return false;permissionLeave.current(()=>{permissionBypass.current=true;try{action()}finally{permissionBypass.current=false}},cancel);return true};
  const [threadTask, setThreadTask] = useState<string | null>(detached?.taskId ?? null);
  const [threadFilterState,setThreadFilterState]=useState<{taskId:string|null;value:ThreadFilter}>({taskId:null,value:'all'});
  const threadFilter=threadFilterState.taskId===threadTask?threadFilterState.value:'all';
  const references = useThreadReferences(threadTask, hub.gone);
  const [attachmentImage,setAttachmentImage] = useState<{image:AttachmentImage;fullscreen:boolean} | null>(null);
  useEffect(() => { setAttachmentImage(null); }, [threadTask]);
  const referencedIds = useMemo(() => new Set(references.ids), [references.ids]);
  const [expandedPane, setExpandedPane] = useState<{task:string;kind:'pins'|'code'|'agents'} | null>(null);
  const [referenceTask, setReferenceTask] = useState<string | null>(null);
  /** The thread column sits right of this column (or last, when unset or deleted). */
  const [threadAfter, setThreadAfter] = useState<string | null>(null);
  /** The post a thread opens at (top of the view); null opens at the newest post. */
  const [threadFocus, setThreadFocus] = useState<number | null>(detached?.postId ?? null);
  const openedThreadFrame = useRef<number | null>(null);
  const threadInteracted = useRef(false);
  const answerFollow = useRef<{ task: string; after: number; anchor?: number } | null>(null);
  const readerSelection = useRef<number | null>(null);
  // A new object per call, so choosing the same index again still re-renders and counts as a choice.
  const [activeState, setActiveState] = useState({ i: 0 });
  const active = activeState.i;
  /** Set when the focus is chosen; otherwise a reorder of the deck (F3 by activity) keeps it on its column. */
  const chosen = useRef(true);
  const defaultFocusPending = useRef(true);
  const setActive = (i: number) => { defaultFocusPending.current = false; chosen.current = true; setActiveState({ i }); };
  const activeId = useRef<string | undefined>(undefined);
  const [selection, setSelection] = useState<Record<string, number>>({});
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [flash, setFlash] = useState<number | null>(null);
  const [drawer, setDrawerState] = useState(() => {
    if (detached) return false;
    try { const v = localStorage.getItem(DRAWER_KEY); if (v != null) return v === '1' && !isNarrow(); } catch { /* ignore */ }
    return !isNarrow();
  });
  const [denying, setDenying] = useState<Approval | null>(null);
  const [grantApprovalId,setGrantApprovalId]=useState<string>();
  const [grantListTask,setGrantListTask]=useState<string>();
  const grantApproval=grantApprovalId?hub.approvals.get(grantApprovalId):undefined;
  const denyingFromQueue = useRef(false);
  const [columnDialog, setColumnDialog] = useState<{ column?: ColumnDef } | null>(null);
  const [accountMenuSlot,setAccountMenuSlot]=useState<HTMLDivElement|null>(null);
  const [menu, setMenu] = useState<{ colId: string; x: number; y: number; trigger?: HTMLButtonElement } | null>(null);
  /** The column whose name is being edited in its header. */
  const [renamingProject, setRenamingProject] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [help, setHelp] = useState(false);
  /** `;`: the column finder. */
  const [finder, setFinder] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [accessOpen, setAccessOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [workspaceApproval, setWorkspaceApproval] = useState<string>();
  const [runnersOpen, setRunnersOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [channelsOpen, setChannelsOpen] = useState(false);
  const [phoneChannel, setPhoneChannel] = useState<string | null>(null);
  const [toast, showToast] = useState<{ text: string; at: number }>();
  // Each notice has its own time, one that says the same as the last included.
  const setToast = useCallback((text: string) => showToast(last => ({ text, at: (last?.at ?? 0) + 1 })), []);
  const composeRef = useRef<DeskInput>(null);
  const replyRef = useRef<DeskInput>(null);
  const focusDrawer = useRef(false);
  const [noteAttachment, setNoteAttachment] = useState<NoteContext[number]>();
  const pendingDelete = useRef<DeckKeyContext['pendingDelete']['current']>(null);
  const pendingNoteDelete = useRef<{ postId: number; at: number } | null>(null);
  const cuttingNote = useRef<number | null>(null);
  const [cuttingNoteId, setCuttingNoteId] = useState<number | null>(null);
  const pendingG = useRef(0);
  const jumpIndex = useRef<Record<string, number>>({});
  const [tick, setTick] = useState(0);
  // A question whose answer box should get focus once its thread has rendered it.
  const questionFocus = useRef<{ taskId: string; questionId: string } | null>(null);
  /** The floating search query; null closes the panel. Apply edits after a pause. */
  const [search, setSearch] = useState<string | null>(null);
  const [searchApplied, setSearchApplied] = useState('');
  const [libraryMode,setLibraryMode]=useState<'live'|'archive'|'backup'>('live');
  const [backupId,setBackupId]=useState('');
  useEffect(()=>{
    if(search==null||!hub.local){setLibraryMode('live');return;}
    let version=0;
    const refresh=()=>{
      const revision=++version;
      void fetch('/api/library/backup',{cache:'no-store'}).then(r=>r.ok?r.json():{selected:''})
        .then(data=>{if(version===revision)setBackupId(data.selected??'');})
        .catch(()=>{if(version===revision)setBackupId('');});
    };
    const invalidate=()=>{setBackupId('');refresh();};
    invalidate();
    window.addEventListener('desk-backup-change',invalidate);
    window.addEventListener('focus',refresh);
    window.addEventListener('storage',onStorage);
    function onStorage(e:StorageEvent){if(e.key==='desk-backup-change')invalidate();}
    return ()=>{
      version++;
      window.removeEventListener('desk-backup-change',invalidate);
      window.removeEventListener('focus',refresh);
      window.removeEventListener('storage',onStorage);
    };
  },[search!=null,hub.local]);
  const searchRef = useRef<HTMLInputElement>(null);
  const searchOrigin = useRef<string | undefined>(undefined);
  const searchReturn = useRef<{task: string | null; after: string | null; post: number | null; drawer: boolean; focus: HTMLElement | null} | null>(null);
  const searchFileOpened = useRef(false);
  const restoreWithoutReveal = useRef<string | undefined>(undefined);
  useEffect(() => {
    const t = setTimeout(() => setSearchApplied(search ?? ''), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [search]);

  // Re-render periodically so relative times and stall detection stay fresh.
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  const drafts = useDraftTasks();
  const visibleDrafts = useMemo(() => [...drafts].filter(id => visibleTasks.has(id)), [drafts, visibleTasks]);
  // Recomputed on every tick, since a task stalls without any new message.
  const stalled = useMemo(() => {
    const now = Date.now();
    return new Set([...hub.tasks.values()].filter((t) => stalledMinutes(t, now) != null).map((t) => t.id));
  }, [hub.tasks, tick]);
  // F1 is the user's columns; F2–F4 are built from the tasks and only change "작업별로 묶어 보기"
  // (and, on F2, the column order; F3 always follows recent activity).
  const editable = view === 'custom';
  const reorderable = editable || ORDERED.includes(view);
  /** Per column, its posts in all when the view opened or the "글 많은 순" sort was picked. */
  const [countSnap, setCountSnap] = useState<Record<string, number>>({});
  /** How many columns F2 and F3 show: VIEW_MAX, raised by going right past the last column (older ones). */
  const [viewLimit, setViewLimit] = useState(VIEW_MAX);
  const columns = useMemo(() => (view === 'custom' ? custom
    : applyOrder(viewColumns(view, visibleTasks, visibleProjects, stalled, drafts, viewByTask, viewLimit), ORDERED.includes(view) ? viewOrder[view] : undefined, (c) =>
      (c.filter.projectIds ? hub.projects.find((p) => p.id === c.filter.projectIds![0])?.created_at
        : hub.tasks.get(c.filter.taskIds?.[0] ?? '')?.created_at) ?? '', (c) => countSnap[c.id])),
  [view, custom, hub.tasks, hub.projects, visibleTasks, visibleProjects, stalled, drafts, viewByTask, viewOrder, countSnap, viewLimit]);
  /** F2 projects (with tasks) or F3 tasks not shown yet: older ones. */
  const olderCols = view === 'task' ? Math.max(0, visibleTasks.size - viewLimit)
    : view === 'project' ? Math.max(0, new Set([...visibleTasks.values()].map((t) => t.project_id)).size - viewLimit) : 0;
  const setColumns: typeof setCustom = editable ? setCustom : () => setToast(FIXED_NOTE);
  const switchView = (v: View, cancel?: () => void) => {
    if (detached || v === view) return;
    if(guardPermission(()=>switchView(v),cancel))return;
    messageNavigation.reset();
    closeCode();
    setView(v);
    setCountSnap({});
    setViewLimit(VIEW_MAX);
    // The open thread belonged to the old view's columns; the new view starts without it.
    if (threadTask) { if (history.state?.thread) history.back(); else setThreadTask(null); }
    searchOrigin.current = undefined;
    searchReturn.current = null; searchFileOpened.current = false;
    restoreWithoutReveal.current = undefined;
    setSearch(null); setSearchApplied('');
    setActive(0);
    defaultFocusPending.current = true;
    // A view opens at its top: no selection or kept scroll position carries over from the last visit.
    setSelection({});
    atTop.current.clear(); feedAnchor.current.clear(); seenTop.current.clear();
    const x = VIEWS.find((y) => y.id === v)!;
    setToast(`${x.key} ${x.label} 뷰`);
  };
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => showToast(undefined), 2500);
    return () => clearTimeout(t);
  }, [toast]);
  useEffect(() => {
    if (flash == null) return;
    const t = setTimeout(() => setFlash(null), 1000);
    return () => clearTimeout(t);
  }, [flash]);

  const setDrawer = (open: boolean) => {
    if (detached) return;
    if (open) setExpandedPane(null);
    if (!open) focusDrawer.current = false;
    setDrawerState(open);
    try { localStorage.setItem(DRAWER_KEY, open ? '1' : '0'); } catch { /* ignore */ }
  };
  const openDrawer = () => {
    if (drawer && composeRef.current) composeRef.current.focus();
    else focusDrawer.current = true;
    setDrawer(true);
  };
  useLayoutEffect(() => {
    if (!drawer || !focusDrawer.current) return;
    focusDrawer.current = false;
    const input = composeRef.current;
    input?.focus();
    if (input && 'value' in input) input.setSelectionRange(input.value.length, input.value.length);
  }, [drawer]);

  const messageNavigation = useMessageNavigation();
  const messageWindow = messageNavigation.window;
  const threadIsNote = !!threadTask && hub.tasks.get(threadTask)?.kind === 'note';
  useLayoutEffect(() => { activeThread.current = messageWindow ? null : threadTask; }, [messageWindow, threadTask]);
  const liveThread = useTaskEvents(messageWindow ? null : threadTask, hub.onEvent, threadFocus ?? undefined, hub.synced,
      threadTask ? hub.sourceSynced.get(splitId(threadTask)[0]) : undefined, threadIsNote, hub.gone);
  // The live subscription is off while a message window is open or opening; new events still offer the next page.
  const noteLive = messageNavigation.noteLive;
  const navigating = messageNavigation.active;
  useEffect(() => navigating ? hub.onEvent(event => noteLive(event.task_id, event.id)) : undefined, [navigating, hub.onEvent, noteLive]);
  // Events missed while the stream was down show up as the tasks' latest events once it reconnects.
  useEffect(() => {
    if (navigating) for (const task of hub.tasks.values()) if (task.last_event) noteLive(task.id, task.last_event.id);
  }, [navigating, hub.tasks, noteLive]);
  const threadEvents = messageWindow?.events ?? liveThread.events;
  const threadLoaded = !!messageWindow || liveThread.loaded;
  const threadMore = messageWindow?.more ?? liveThread.more;
  const threadLoadingEarlier = messageWindow ? messageNavigation.state.status === 'ready' && messageNavigation.state.paging === 'older' : liveThread.loadingEarlier;
  const threadHistoryStart = messageWindow?.events[0]?.id ?? liveThread.beforeCursor;
  const loadEarlier = messageWindow ? () => { void messageNavigation.page('older'); } : liveThread.loadEarlier;
  const threadPosts = useMemo(() => buildPosts(threadIsNote ? [...threadEvents].sort(compareEvents) : threadEvents), [threadEvents, threadIsNote]);
  const visibleThreadPosts=useMemo(()=>filterThreadPosts(threadPosts,threadFilter),[threadPosts,threadFilter]);
  const threadTaskInfo = threadTask ? hub.tasks.get(threadTask) : undefined;
  /** Only engine sessions the desk runs have subagents to show. */
  const subagentsShown = threadTaskInfo?.source === 'app' && threadTaskInfo.kind !== 'note' && !threadTaskInfo.shared;
  const subagentReload = hub.synced + (threadTask ? hub.sourceSynced.get(splitId(threadTask)[0]) ?? 0 : 0);
  const subagents = useSubagents(subagentsShown ? threadTask : null, subagentReload);
  const previousByPost = useRef(new Map<number, Subagent[]>());
  /** Subagents by the thread post whose tool call started them: chips under it. */
  const subagentsByPost = useMemo(() => {
    const byCall = new Map<string, Subagent[]>();
    for (const s of subagents) if (s.toolUseId && hasSubagentPaneTarget(s)) byCall.set(s.toolUseId, [...(byCall.get(s.toolUseId) ?? []), s]);
    const out = new Map<number, Subagent[]>();
    if (byCall.size) for (const p of threadPosts) {
      const items = p.activity.flatMap(e => e.kind === 'tool' ? byCall.get(e.payload.toolUseId) ?? [] : []);
      // The same list again keeps the post from drawing again (PostView compares it by reference).
      const previous = previousByPost.current.get(p.id);
      if (items.length) out.set(p.id, previous?.length === items.length && previous.every((s, i) => s === items[i]) ? previous : items);
    }
    previousByPost.current = out;
    return out;
  }, [subagents, threadPosts]);
  /** The thread task's context reset (컨텍스트 재구성), if one is being prepared; never for terminal tasks. */
  const handoff = useHandoff(threadTask && threadTaskInfo?.source === 'app' && !threadTaskInfo.shared ? threadTask : null);
  const phone = useMedia(PHONE);
  const narrow = useMedia(NARROW);
  const drawerOverlays = drawer && narrow;
  // The phone's one feed keeps its own grouping, apart from the PC's columns.
  const phoneFeed = useMemo<ColumnDef>(() => ({ ...PHONE_FEED, byTask: !!viewByTask[PHONE_FEED.id] }), [viewByTask[PHONE_FEED.id]]);
  // A menu belongs to the layout it was opened in.
  useEffect(() => setMenu(null), [phone]);
  // Search metadata for every column, without fetching the hidden columns' feeds.
  const finderColumns = useMemo(() => {
    if (phone) return phoneChannel && (!locationFilter||locationFilter==='local') ? [{ id: `phone-channel:${phoneChannel}`, title: hub.channels.get(phoneChannel)?.name ?? '채널', channelId: phoneChannel, filter: {} }] : [phoneFeed];
    if (!finder || (view !== 'project' && view !== 'task')) return columns.filter(c=>!c.channelId||!locationFilter||locationFilter==='local');
    const shown = new Set(columns.map((c) => c.id));
    return [...columns, ...viewColumns(view, visibleTasks, visibleProjects, stalled, drafts, viewByTask, Infinity)
      .filter((c) => !shown.has(c.id))];
  }, [finder, phone, phoneFeed, phoneChannel, hub.channels, columns, view, locationFilter, visibleTasks, visibleProjects, stalled, drafts, viewByTask]);
  /** One list per hub update, so the boxes given it keep their memoized suggestions between renders. */
  const taskList = useMemo(() => [...hub.tasks.values()], [hub.tasks]);
  /** What replies can @mention: an agent of this desk cannot ask a shared thread. */
  const ownProjects = useMemo(() => hub.projects.some(p => p.shared) ? hub.projects.filter(p => !p.shared) : hub.projects, [hub.projects]);
  const ownTasks = useMemo(() => taskList.some(t => t.shared) ? taskList.filter(t => !t.shared) : taskList, [taskList]);
  // The thread as a panel on the right half of the workspace, next to a narrower deck, instead of a column.
  const [floatPref, setFloatPref] = useState(() => { try { return localStorage.getItem(FLOAT_KEY) !== '0'; } catch { return true; } });
  /**
   * The thread's selected post and its offset from the feed's top across a float switch: the
   * thread is drawn anew elsewhere, and it should come back showing the same post at the same place.
   */
  const floatAnchor = useRef<'bottom' | { id: number; top: number } | null>(null);
  const [split, setSplit] = useState(() => {
    const v = Number((() => { try { return localStorage.getItem(SPLIT_KEY); } catch { return null; } })());
    return v >= PANE_MIN && v <= PANE_MAX ? v : PANE_DEFAULT;
  });
  const resizeSplit = (pct: number | null) => setSplit(pct ?? PANE_DEFAULT);
  // Saved once a drag settles, not on every pointer move; the default is stored as no value.
  useEffect(() => {
    const t = setTimeout(() => {
      try { if (split === PANE_DEFAULT) localStorage.removeItem(SPLIT_KEY); else localStorage.setItem(SPLIT_KEY, String(split)); } catch { /* ignore */ }
    }, SAVE_DELAY);
    return () => clearTimeout(t);
  }, [split]);
  const readingRequestedPost = () =>
    threadFocus != null && selection[THREAD] === threadFocus && !threadInteracted.current;
  const changeThreadLayout = (floating: boolean) => {
    if (floating === floatPref) return;
    const id = selection[THREAD];
    const feed = threadFeed();
    const el = id != null ? feed?.querySelector(`[data-post="${id}"]`) : null;
    floatAnchor.current = !feed ? null
      : !readingRequestedPost() && atThreadBottom(feed, 2) ? 'bottom'
      : id != null ? { id, top: el ? el.getBoundingClientRect().top - feed.getBoundingClientRect().top : 0 } : null;
    const last = threadPosts.at(-1)?.id;
    if (floatAnchor.current === 'bottom' && last != null && id !== last) {
      readerSelection.current = last;
      select(THREAD, last);
    }
    try { localStorage.setItem(FLOAT_KEY, floating ? '1' : '0'); } catch { /* ignore */ }
    setToast(floating ? '스레드를 오른쪽 절반에 보기' : '스레드를 컬럼으로 보기');
    setFloatPref(floating);
  };
  const floatThread = (!!detached || floatPref && !phone) && !!threadTask;
  const parsedSearch = useMemo(() => parseSearch(searchApplied, hub.projects, hub.tasks.values()),
    [searchApplied, hub.projects, hub.tasks]);
  const deckDefs = useMemo(() => {
    if (detached) return search == null ? [] : [{ id: SEARCH, title: '검색', filter: parsedSearch.filter }];
    if (phone) {
      const base = phoneChannel && (!locationFilter||locationFilter==='local') ? [{ id: `phone-channel:${phoneChannel}`, title: hub.channels.get(phoneChannel)?.name ?? '채널', channelId: phoneChannel, filter: {} }] : [phoneFeed];
      return search == null ? base : [...base, { id: SEARCH, title: '검색', filter: parsedSearch.filter }];
    }
    if (search == null) return columns.filter(c=>!c.channelId||!locationFilter||locationFilter==='local');
    const k = columns.findIndex((c) => !c.channelId && isAllFilter(c.filter));
    const next = columns.filter(c=>!c.channelId||!locationFilter||locationFilter==='local');
    next.splice(k + 1, 0, { id: SEARCH, title: '검색', filter: parsedSearch.filter });
    return next;
  }, [phone, phoneFeed, phoneChannel, hub.channels, columns, search != null, parsedSearch,locationFilter]);
  // Each feed column loads its own events, filtered by the hub, so older history is a page away.
  // An empty search shows a hint, not a second copy of everything.
  const searching = !!searchApplied.trim();
  const feedDefs = useMemo(() => (searching ? deckDefs : deckDefs.filter((c) => c.id !== SEARCH))
    .filter(c=>!c.channelId||!locationFilter||locationFilter==='local')
    .map(c=>!locationFilter||c.channelId?c:{...c,filter:{...c.filter,taskIds:[...visibleTasks.keys()].filter(id=>!c.filter.taskIds||c.filter.taskIds.includes(id))}}), [deckDefs, searching,locationFilter,visibleTasks]);
  // Every view's columns: their loaded events stay while any of them uses the query.
  const keptDefs = () => [...custom, ...(['project', 'task', 'status'] as const)
    .flatMap((v) => viewColumns(v, hub.tasks, hub.projects, stalled, drafts, viewByTask))];
  const { feeds, loadEarlier: loadEarlierColumn, setReading: keepColumnHistory } = useColumnFeeds(feedDefs, keptDefs, hub.tasks, hub.onEvent, hub.synced, hub.gone, hub.onEventBatch, hub.sourceSynced);
  // "글 많은 순": a column takes its place by its first count, and keeps it until the view opens again.
  useEffect(() => {
    if (viewOrder[view] !== 'count') return;
    const add: Record<string, number> = {};
    for (const c of columns) {
      const t = feeds.get(c.id)?.total;
      if (t && countSnap[c.id] == null) add[c.id] = t.posts;
    }
    if (Object.keys(add).length) setCountSnap((s) => ({ ...s, ...add }));
  }, [feeds, columns, view, viewOrder]);
  const postsCache = useRef(new WeakMap<HubEvent[], Post[]>());
  const columnPosts = useMemo(() => new Map([...feeds].map(([id, f]) => {
    if (!hub.removalsReady) return [id, [] as Post[]];
    let posts = postsCache.current.get(f.events);
    if (!posts) postsCache.current.set(f.events, posts = buildPosts(f.events).reverse());
    return [id, hub.hiddenTasks.size || hub.hiddenProjects.size ? posts.filter(post => !hub.hiddenTasks.has(post.taskId) && (!hub.hiddenProjects.size || hub.tasks.has(post.taskId))) : posts];
  })), [feeds, hub.hiddenTasks, hub.hiddenProjects, hub.tasks, hub.removalsReady]);
  const lookupModels = useMemo(createModelLookup, []);
  const models = useMemo(() => lookupModels(hub.events, threadEvents, ...[...feeds.values()].map((f) => f.events)),
    [hub.events, threadEvents, feeds, lookupModels]);
  const projectsById = useMemo(() => new Map(hub.projects.map((p) => [p.id, p])), [hub.projects]);
  useEffect(() => setCustom(columns => withoutSharedNames(columns, projectsById, hub.tasks)), [custom, projectsById, hub.tasks]);
  const titleOf = (def: ColumnDef) => columnTitle(def, projectsById, hub.tasks);

  // The newest post of a running task shows a "working" marker.
  const working = useMemo(() => {
    const last = new Map<string, number>();
    for (const posts of [...columnPosts.values(), threadPosts]) {
      for (const p of posts) last.set(p.taskId, Math.max(p.id, last.get(p.taskId) ?? 0));
    }
    return new Set([...last].filter(([t]) => taskRunning(hub.tasks.get(t))).map(([, id]) => id));
  }, [columnPosts, threadPosts, hub.tasks]);

  /** Deck index of the thread column when it sits right of column `after`. */
  const threadSlot = (after: string | null) => {
    if (detached) return deckDefs.length;
    if (phone) return 1;
    const k = deckDefs.findIndex((c) => c.id === after);
    return k < 0 ? deckDefs.length : k + 1;
  };
  const layoutFeed = useMemo(createFeedLayout, []);
  const lastDeck = useRef(new Map<string, DeckColumn>());
  const deck: DeckColumn[] = useMemo(() => {
    const column = (id: string, placed: PlacedPost[], def?: ColumnDef): DeckColumn => {
      // The same posts under the same filter: the same object, so the column is not drawn again.
      const old = lastDeck.current.get(id);
      if (old && (old.placed === placed || old.placed.length === placed.length
        && placed.every((x, k) => x.post === old.placed[k].post && x.up === old.placed[k].up && x.down === old.placed[k].down))
        && (old.def === def || JSON.stringify(old.def) === JSON.stringify(def))) return old;
      return { id, def, placed, posts: placed.map((x) => x.post) };
    };
    const cols = deckDefs.map((c) => {
      return column(c.id, layoutFeed(c.channelId ? [] : columnPosts.get(c.id) ?? [], c, hub.tasks), c);
    });
    if (threadTask) cols.splice(threadSlot(threadAfter), 0, column(THREAD, placeThread(visibleThreadPosts)));
    lastDeck.current = new Map(cols.map((c) => [c.id, c]));
    return cols;
  }, [deckDefs, columnPosts, hub.tasks, threadTask, visibleThreadPosts, threadAfter, layoutFeed]);

  // Feed columns follow new posts only while scrolled to the top; further down, the reading
  // position stays put and a "새 글 N개" button counts the posts that arrived above it.
  const atTop = useRef(new Map<string, boolean>());
  const seenTop = useRef(new Map<string, number>());
  const [unseen, setUnseen] = useState<Record<string, number>>({});
  /**
   * Per feed column scrolled away from the top: the first post in view and its offset from the
   * feed's top. Posts arriving above it are pushed out of view instead of pushing it down; done
   * here rather than by the browser's scroll anchoring, which WebKit (the desktop app) lacks.
   */
  const feedAnchor = useRef(new Map<string, { id: number; top: number; scrollTop: number }>());
  const markAnchor = (colId: string, feed: HTMLElement) => {
    const feedTop = feed.getBoundingClientRect().top;
    const el = firstPostBelow(feed, feedTop);
    if (el) feedAnchor.current.set(colId, { id: Number(el.dataset.post), top: el.getBoundingClientRect().top - feedTop, scrollTop: feed.scrollTop });
    else feedAnchor.current.delete(colId);
  };
  // Layout effect: runs before the browser's scroll anchoring reports the insert as a scroll.
  useLayoutEffect(() => {
    const next: Record<string, number> = {};
    const scrolls: { feed: HTMLElement; top: number; anchor?: { scrollTop: number } }[] = [];
    for (const col of deck) {
      const top = col.posts[0]?.id;
      if (col.id === THREAD || top == null) continue;
      const seen = seenTop.current.get(col.id);
      const anchor = atTop.current.get(col.id) === false ? feedAnchor.current.get(col.id) : undefined;
      if (anchor) {
        const feed = document.querySelector<HTMLElement>(`section[data-col="${col.id}"] .feed`);
        const el = feed?.querySelector<HTMLElement>(`[data-post="${anchor.id}"]`);
        // Scroll events can arrive after this layout effect. Respect a position
        // already changed by the reader instead of restoring the stale anchor.
        if (feed && el && Math.abs(feed.scrollTop - anchor.scrollTop) < 1) {
          const moved = el.getBoundingClientRect().top - feed.getBoundingClientRect().top - anchor.top;
          if (Math.abs(moved) >= 1) scrolls.push({ feed, top: feed.scrollTop + moved, anchor });
        }
      }
      if (seen == null || atTop.current.get(col.id) !== false) {
        seenTop.current.set(col.id, top);
        const feed = document.querySelector<HTMLElement>(`section[data-col="${col.id}"] .feed`);
        if (feed && seen != null && top !== seen) scrolls.push({ feed, top: 0 });
        continue;
      }
      const n = col.posts.findIndex((p) => p.id === seen);
      if (n !== 0) next[col.id] = n < 0 ? col.posts.length : n;
    }
    for (const { feed, top, anchor } of scrolls) {
      feed.scrollTop = top;
      if (anchor) anchor.scrollTop = feed.scrollTop;
    }
    setUnseen((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  }, [deck]);
  // Older posts (drawn or loaded as a feed nears its bottom) are FeedColumn's.
  const onFeedScroll = (colId: string, feed: HTMLElement) => {
    const top = feed.scrollTop < 40;
    keepColumnHistory(colId, !top);
    atTop.current.set(colId, top);
    if (!top) { markAnchor(colId, feed); return; }
    feedAnchor.current.delete(colId);
    const first = deck.find((c) => c.id === colId)?.posts[0];
    if (first) seenTop.current.set(colId, first.id);
    setUnseen(({ [colId]: _, ...rest }) => rest);
  };
  // After a while without input, a feed that new posts arrived above returns to the top and follows
  // them again. The mouse resting over a column does not hold it: on a desktop it nearly always does.
  const lastInput = useRef(Date.now());
  useEffect(() => {
    const mark = () => { lastInput.current = Date.now(); };
    const kinds = ['pointerdown', 'wheel', 'keydown', 'touchstart'] as const;
    for (const k of kinds) window.addEventListener(k, mark, { capture: true, passive: true });
    return () => { for (const k of kinds) window.removeEventListener(k, mark, { capture: true }); };
  }, []);
  useEffect(() => {
    const ids = Object.keys(unseen);
    if (!ids.length) return;
    const t = setInterval(() => {
      if (Date.now() - lastInput.current < IDLE_RETURN_MS) return;
      for (const id of ids) {
        document.querySelector(`section[data-col="${id}"] .feed`)?.scrollTo({ top: 0, behavior: 'smooth' });
      }
    }, 2000);
    return () => clearInterval(t);
  }, [unseen]);
  /** Jumps a feed column to its newest post. */
  const showNewest = (colId: string) => {
    const first = deck.find((c) => c.id === colId)?.posts[0];
    if (first) select(colId, first.id);
    document.querySelector(`section[data-col="${colId}"] .feed`)?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const activeIdx = Math.min(active, deck.length - 1);
  const activeCol = deck[activeIdx] as DeckColumn | undefined;
  // The focus follows its column when the columns move under it; a choice of column takes its place.
  useLayoutEffect(() => {
    if (!chosen.current) {
      const at = deck.findIndex((c) => c.id === activeId.current);
      if (at >= 0 && at !== activeIdx) { setActiveState({ i: at }); return; }
    }
    chosen.current = false;
    activeId.current = deck[activeIdx]?.id;
  }, [deck, activeState]);
  useLayoutEffect(() => {
    if (!defaultFocusPending.current || !hub.synced) return;
    const id = defaultColumn(deck.filter((column) => column.def && column.id !== SEARCH).map((column) => column.def?.channelId
      ? { id: column.id, posts: hub.channels.get(column.def.channelId)?.latest_entry_id ? [{}] : [] } : column), (id) => {
      if (deck.find((column) => column.id === id)?.def?.channelId) return true;
      const feed = feeds.get(id);
      return !!feed && !feed.loading && !feed.more;
    });
    if (id === undefined) return;
    defaultFocusPending.current = false;
    const at = deck.findIndex((column) => column.id === id);
    if (at >= 0) setActive(at);
  }, [hub.synced, deck, feeds, hub.channels]);
  const selectedPost = activeCol?.posts.find((p) => p.id === selection[activeCol.id]);

  const workspaceRequests=useWorkspaceRequests(hub.local);
  // The dock and thread shortcuts must still reach pending requests at other locations.
  const legacyReceiptOrder = useRef<ReadonlyMap<string, number>>(new Map());
  const queue = useMemo(() => queueItems(hub.approvals.values(), hub.questions.values(), hub.tasks.values(), workspaceRequests.requests, legacyReceiptOrder.current),
    [hub.approvals, hub.questions, hub.tasks, workspaceRequests.requests]);
  useLayoutEffect(() => {
    legacyReceiptOrder.current = new Map(queue.flatMap((item, index) => item.queue_order === undefined ? [[item.kind + '/' + item.id, index] as const] : []));
  }, [queue]);
  const visibleQueue = useMemo(() => locationFilter
    ? queue.filter(item => item.kind === 'workspace' || visibleTasks.has(item.task_id))
    : queue, [queue, locationFilter, visibleTasks]);
  useLayoutEffect(() => {
    const pending = new Set(queue.map(item => item.id));
    pendingQueueIds.current = pending;
    for (const [id, entry] of resolvingApprovals.current) {
      if (!pending.has(id) && entry.status === 'sent') resolvingApprovals.current.delete(id);
    }
    setQueueDecisionStates(previous => {
      const keep = (id: string) => pending.has(id) || resolvingApprovals.current.get(id)?.status === 'sending';
      if (![...previous.keys()].some(id => !keep(id))) return previous;
      return new Map([...previous].filter(([id]) => keep(id)));
    });
  }, [queue]);
  const threadFeedRef = useRef<HTMLDivElement>(null);
  const queueReturnTask = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!queueActive || queueReturnTask.current !== threadTask) queueReturnTask.current = null;
    if (!queueActive || queue.length) return;
    for (const guard of queueGuards.current.values()) guard.protectDeck = true;
    setQueueActive(false);
    if (queueReturnTask.current && activeCol?.id === THREAD && document.activeElement === document.body
      && !document.querySelector('[role="dialog"]')) {
      threadFeedRef.current?.focus({ preventScroll: true });
    }
  }, [queueActive, queue.length, threadTask, activeCol?.id]);
  const enterResponseQueue = () => {
    if (queueActive) return;
    queueReturnTask.current = document.activeElement === threadFeedRef.current ? threadTask : null;
    setQueueActive(true);
  };
  /** The key that opened it, here or in a thread's own window, pressed twice must not decide its first request. */
  const guardOpenedQueue = () => queueGuards.current.set('opened', { until: performance.now() + 450, protectDeck: false });
  const openResponseQueue = () => {
    if (detached) { void windows!.openMain({ queue: true }).catch(fail); return; }
    if (queueActive) setQueueActive(false);
    else if (queue.length) enterResponseQueue();
    else setToast('응답 대기가 없습니다.');
  };
  const sources = useAllSources();
  const queueLocationLabel = (item: QueueItem) => {
    if (item.kind === 'workspace') return `${item.request.workspaceName} · ${item.request.name} · ${item.request.ownerName}`;
    const task = hub.tasks.get(item.task_id);
    const source = splitId(item.task_id)[0];
    const workspace = source ? sources.find(s => s.id === source)?.name ?? source : undefined;
    if (requestOrigin(item.task_id) === 'shared') return [workspace, '공유'].filter(Boolean).join(' · ');
    const runnerId = task?.runner_id ? splitId(task.runner_id)[1] : undefined;
    const runner = task?.runner_label ?? (runnerId?.startsWith('remote-') ? runnerId : undefined);
    return [workspace, runner ?? (source ? '공유 러너' : '이 기기')].filter(Boolean).join(' · ');
  };
  const counts = useMemo(() => {
    const c = { running: 0, error: 0, stalled: 0 };
    for (const t of visibleTasks.values()) {
      if (taskRunning(t)) c.running++;
      if (t.status === 'error') c.error++;
      if (stalled.has(t.id)) c.stalled++;
    }
    return c;
  }, [visibleTasks, stalled]);
  // Drafts outlive nothing they belong to: a deleted task, or a question answered elsewhere.
  useEffect(() => {
    if (!hub.synced) return;
    const state = { tasks: rawHub.tasks, questions: rawHub.questions, approvals: rawHub.approvals,
      gone: hub.gone, availableSources: hub.availableSources,
      shared: new Set(sources.flatMap(s => s.shared ? [s.id] : [])), ended: endedSources() };
    pruneDrafts((k, d) => keepTaskDraft(k, d, state));
    if (hub.availableSources.has('')) pruneDrafts((k) => !k.startsWith('channel-chat:') && !k.startsWith('channel-sources:') || hub.channels.has(k.slice(k.indexOf(':') + 1)));
  }, [hub.synced, rawHub.tasks, rawHub.questions, rawHub.approvals, hub.channels, hub.gone, hub.availableSources, sources, endedSources()]);

  const widthOf = (id: string) => widths[id] ?? (id === THREAD ? THREAD_WIDTH : DEFAULT_WIDTH);

  const deckRef = useRef<HTMLElement>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);
  /** The workspace's width left for the deck and the split thread (the compose drawer's taken out). */
  const [workspaceWidth, setWorkspaceWidth] = useState(0);
  useLayoutEffect(() => {
    const el = workspaceRef.current;
    if (!el) return;
    const measure = () => setWorkspaceWidth(el.clientWidth - (el.querySelector<HTMLElement>(':scope > .compose')?.offsetWidth ?? 0));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [drawer]);
  const paneWidth = Math.max(Math.round(workspaceWidth * split / 100), PANE_MIN_PX);
  const paneCover = workspaceWidth - paneWidth < DECK_MIN_PX;
  const canReference = floatThread && !paneCover;
  const codeVisible = !attachmentImage && !!codeTask && codeTask === threadTask && hub.tasks.has(codeTask);
  const canPinPosts = !!detached || canReference || phone;
  const documentOverlay = !canReference && (!!detached || phone || !!references.files?.length || codeVisible);
  const canRead = canReference || documentOverlay;
  const referencesVisible = !attachmentImage && !codeVisible && canRead && references.open && !!threadTask && hub.tasks.has(threadTask);
  // The subagent pane takes the same place: opening the pinned posts or the code view closes it.
  const subagentsVisible = !attachmentImage && !!subagentTask && subagentTask === threadTask && canReference && !codeVisible && !referencesVisible
    && hub.tasks.has(subagentTask);
  const paneKind = codeVisible ? 'code' : subagentsVisible ? 'agents' : referencesVisible ? 'pins' : null;
  const paneExpanded = canReference && !!paneKind && expandedPane?.task === threadTask && expandedPane?.kind === paneKind;
  const overlayReading = paneExpanded || (documentOverlay && (referencesVisible || codeVisible));
  useLayoutEffect(() => {
    if (!paneExpanded && expandedPane) setExpandedPane(null);
  }, [paneExpanded, expandedPane]);
  useEffect(() => { if (codeVisible || referencesVisible) setSubagentTask(null); }, [codeVisible, referencesVisible]);
  useLayoutEffect(() => { window.dispatchEvent(new Event(PANE_VISIBILITY_EVENT)); }, [referencesVisible,codeVisible,subagentsVisible]);
  useEffect(() => {
    setReferenceTask(previous => referencesVisible ? threadTask : canRead && previous === threadTask ? previous : null);
  }, [threadTask, referencesVisible, canRead]);
  useEffect(() => {
    // A deck reorder briefly changes the column at the active index before the layout effect
    // restores focus by column ID. Only a settled move away from the thread closes this pane.
    if (!references.files?.length && !documentOverlay && referencesVisible && activeCol?.id !== THREAD && activeId.current === activeCol?.id) references.show(false);
  }, [referencesVisible, activeCol?.id]);
  /**
   * Glides the deck sideways just enough to show column `id` whole, and the column before it too
   * when both fit (a thread next to the column it was opened from). No movement if already shown.
   */
  const revealColumn = (id: string, keep?: string) => {
    if (phone) return;
    const deckEl = deckRef.current;
    const el = deckEl?.querySelector<HTMLElement>(`section[data-col="${id}"]`);
    if (!deckEl || !el) return;
    // Layout positions (the deck is the offsetParent), unaffected by the thread's entrance transform.
    const x = (e: HTMLElement) => e.offsetLeft;
    const pad = 8;
    const left = x(el) - pad;
    const right = x(el) + el.offsetWidth + pad;
    const keepEl = keep ? deckEl.querySelector<HTMLElement>(`section[data-col="${keep}"]`) : null;
    const start = keepEl && right - (x(keepEl) - pad) <= deckEl.clientWidth ? x(keepEl) - pad : left;
    const view = deckEl.scrollLeft;
    const target = start < view ? start : right > view + deckEl.clientWidth ? Math.min(right - deckEl.clientWidth, left) : view;
    if (Math.abs(target - view) > 1) glide(deckEl, target);
    else glideStop.current?.();
  };
  const glideStop = useRef<(() => void) | null>(null);
  /**
   * Scrolls the deck to `to` with a time-based ease-out. Slow frames must not stretch the
   * animation and leave keyboard navigation chasing an old target. Wheel or pointer input
   * takes over at once.
   */
  const glide = (deckEl: HTMLElement, to: number) => {
    glideStop.current?.();
    const from = deckEl.scrollLeft;
    const DURATION = 280;
    const started = performance.now();
    let firstFrame = true;
    let raf = 0;
    const stop = () => {
      cancelAnimationFrame(raf);
      deckEl.removeEventListener('wheel', stop);
      deckEl.removeEventListener('pointerdown', stop);
      deckEl.style.scrollSnapType = '';
      if (glideStop.current === stop) glideStop.current = null;
    };
    // Mandatory snapping (narrow screens) would pull every frame back to a column edge.
    deckEl.style.scrollSnapType = 'none';
    const step = (now: number) => {
      // Keep the first scroll step small while focus paints, but do not accumulate this
      // cap on later frames: slow rendering must not prolong the whole animation.
      const t = Math.min(firstFrame ? 20 : DURATION, Math.max(0, now - started));
      firstFrame = false;
      const k = 1 - (1 - t / DURATION) ** 3;
      deckEl.scrollLeft = from + (to - from) * k;
      if (t < DURATION) raf = requestAnimationFrame(step);
      else stop();
    };
    deckEl.addEventListener('wheel', stop, { passive: true });
    deckEl.addEventListener('pointerdown', stop);
    glideStop.current = stop;
    raf = requestAnimationFrame(step);
  };
  /**
   * Scrolls a column's feed (only it, not the deck) to show a post, with its group's head line
   * (project and task) too when both fit on screen. The post's top always shows: a post taller
   * than the feed lands at its top, not its bottom.
   */
  const revealPost = (colId: string, postId: number) => {
    const feed = document.querySelector(`section[data-col="${colId}"] .feed`);
    const el = feed?.querySelector(`[data-post="${postId}"]`);
    if (!feed || !el) return;
    const at = feed.getBoundingClientRect().top;
    const box = el.getBoundingClientRect();
    const elTop = box.top - at, bottom = box.bottom - at;
    // Thread posts have no group head line; then the post's own top is the line to show.
    const head = el.closest('.group')?.querySelector(':scope > .ctx');
    const headTop = head ? head.getBoundingClientRect().top - at : elTop;
    const top = bottom - headTop <= feed.clientHeight ? headTop : elTop;
    if (top < 0) feed.scrollTop += top;
    else if (bottom > feed.clientHeight) feed.scrollTop += Math.min(top, bottom - feed.clientHeight);
  };
  /** The post shows at least partly in its column's feed. */
  const postInView = (colId: string, postId: number) => {
    const feed = document.querySelector(`section[data-col="${colId}"] .feed`);
    const el = feed?.querySelector(`[data-post="${postId}"]`);
    if (!feed || !el) return false;
    const f = feed.getBoundingClientRect(), box = el.getBoundingClientRect();
    return box.bottom > f.top && box.top < f.bottom;
  };
  /** The first post whose top shows in the column's feed (else the first showing at all). */
  const topPostInView = (colId: string): number | null => {
    const feed = document.querySelector(`section[data-col="${colId}"] .feed`);
    if (!feed) return null;
    const f = feed.getBoundingClientRect();
    let partly: number | null = null;
    for (const el of feed.querySelectorAll<HTMLElement>('[data-post]')) {
      const box = el.getBoundingClientRect();
      if (box.bottom <= f.top) continue;
      if (box.top >= f.bottom) break;
      if (box.top >= f.top) return Number(el.dataset.post);
      partly ??= Number(el.dataset.post);
    }
    return partly;
  };
  // Pressed into a column with the pointer: its feed must not jump to an older selection under the
  // press, or the release lands on another post and the click is lost.
  const pressing = useRef(false);
  const press = () => {
    pressing.current = true;
    window.addEventListener('pointerup', () => { pressing.current = false; }, { once: true });
  };
  useLayoutEffect(() => {
    deckRef.current?.scrollTo({ left: 0 });
    for (const f of deckRef.current?.querySelectorAll<HTMLElement>('section[data-col] .feed') ?? []) f.scrollTop = 0;
  }, [view]);
  // Grouping makes a column start again at its top: a shorter list would leave it at its very bottom,
  // where nothing scrolls further to load older tasks. A selection no longer in view goes to the top too.
  const regrouped = useRef<string | null>(null);
  useLayoutEffect(() => {
    const colId = regrouped.current;
    if (!colId) return;
    regrouped.current = null;
    const feed = document.querySelector(`section[data-col="${colId}"] .feed`);
    if (feed) feed.scrollTop = 0;
    const first = deck.find((c) => c.id === colId)?.posts[0], id = selection[colId];
    if (first && id != null && !postInView(colId, id)) select(colId, first.id);
  }, [deck]);
  // Keep the selected post (or column) visible. Coming into a column whose post selected last is out
  // of view (scrolled away from, or pushed down by new posts), the post at the top of its view is
  // selected instead: the feed stays where the user left it.
  const revealedCol = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!activeCol) return;
    const entered = revealedCol.current !== activeCol.id;
    revealedCol.current = activeCol.id;
    // The split thread is always in view; the deck beside it stays where it is.
    if (restoreWithoutReveal.current === activeCol.id) {
      restoreWithoutReveal.current = undefined;
      return;
    }
    if (!(floatThread && activeCol.id === THREAD)) {
      const previous = activeCol.id === THREAD ? deck.slice(0, activeIdx).findLast((c) => c.id !== SEARCH)?.id : undefined;
      revealColumn(activeCol.id, previous);
    }
    const id = selection[activeCol.id];
    if (id == null || pressing.current) return;
    if (entered && activeCol.id !== THREAD) {
      const top = postInView(activeCol.id, id) ? id : topPostInView(activeCol.id);
      if (top != null && top !== id) { select(activeCol.id, top); return; }
    }
    if (activeCol.id === THREAD && readerSelection.current === id) readerSelection.current = null;
    else {
      const feed = entered && activeCol.id === THREAD ? threadFeed() : null;
      if (!feed || !atThreadBottom(feed, 2)) revealPost(activeCol.id, id);
    }
  }, [activeCol?.id, selection]);
  // The thread column eases in where it opens (or moves to) rather than popping up.
  const threadAt = threadTask ? deckDefs.slice(0, threadSlot(threadAfter)).filter((c) => c.id !== SEARCH).length : null;
  useLayoutEffect(() => {
    if (threadAt == null) return;
    deckRef.current?.querySelector(`section[data-col="${THREAD}"]`)?.animate(
      [{ opacity: 0, transform: 'translateX(-12px)' }, { opacity: 1, transform: 'none' }],
      { duration: 200, easing: 'ease-out' });
  }, [threadAt]);

  const select = (colId: string, postId: number) => setSelection((s) => ({ ...s, [colId]: postId }));
  const focusColumn = (i: number) => {
    const next = Math.max(0, Math.min(i, deck.length - 1));
    if (deck[next]?.id !== THREAD && (referencesVisible || codeVisible || subagentsVisible)) {
      closeCode();
      closeSubagents();
      references.show(false);
    }
    setActive(next);
  };
  /** The deck column focused last, for t and h/l to come back to from the thread. */
  const lastDeckCol = useRef<string | undefined>(undefined);
  useEffect(() => { if (activeCol && activeCol.id !== THREAD) lastDeckCol.current = activeCol.id; }, [activeCol?.id]);
  const backToDeck = () => {
    const at = deck.findIndex((c) => c.id === lastDeckCol.current);
    focusColumn(at >= 0 ? at : deck.findIndex((c) => c.id !== THREAD));
  };
  /**
   * h/l: the next column that way; on the status board (F4), empty columns are passed over. The
   * split thread is beside the deck, not in it: h/l pass it over, and from it they go back to the deck.
   */
  /** Columns h/l pass over: empty status columns, and the thread while it sits beside the deck. */
  const skipColumn = (c: DeckColumn) => (view === 'status' && c.id.startsWith('v:s:') && c.posts.length === 0)
    || (floatThread && c.id === THREAD);
  const stepColumn = (dir: -1 | 1) => {
    if (floatThread && activeCol?.id === THREAD) return backToDeck();
    for (let i = activeIdx + dir; i >= 0 && i < deck.length; i += dir) if (!skipColumn(deck[i])) return focusColumn(i);
    // Past F2's or F3's last column: older ones come in, and the focus moves on to the first of them.
    if (dir === 1 && olderCols > 0) showOlder(activeIdx + 1);
  };
  /** gh / gl: the deck's first or last column (the columns shown; F2/F3 load no older ones). */
  const edgeColumn = (dir: -1 | 1) => {
    const order = deck.map((_, i) => (dir === -1 ? i : deck.length - 1 - i));
    const i = order.find((k) => !skipColumn(deck[k]));
    if (i != null) focusColumn(i);
  };
  const focusAfterMore = useRef<number | null>(null);
  const showOlder = (focusAt?: number) => {
    focusAfterMore.current = focusAt ?? null;
    setViewLimit((n) => n + VIEW_MAX);
  };
  useEffect(() => {
    if (focusAfterMore.current == null) return;
    focusColumn(focusAfterMore.current);
    focusAfterMore.current = null;
  }, [viewLimit]);
  /** t: to the open thread, and from it back to the column focused before. */
  const toggleThreadFocus = () => {
    if (!threadTask) return setToast('열린 스레드가 없습니다.');
    if (activeCol?.id === THREAD) backToDeck();
    else focusColumn(deck.findIndex((c) => c.id === THREAD));
  };
  const toggleExpanded = (id: number) => setExpanded((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const notifyState = useNotifyState();
  useDeskNotifications(hub, (taskId) => openThread(taskId),workspaceRequests.requests, !detached);
  /**
   * Opens a task's thread. `from`: the column it was opened from; the thread column moves right of
   * it (otherwise it stays where it is). `post`: start reading at that post's top; otherwise the
   * thread lands on its newest post. Reopening the open thread lands again.
   */
  const openThread = (taskId: string, at: { from?: string; post?: number; message?: boolean; main?: boolean; focus?: boolean; answerAfter?: number } = {}) => {
    if (hub.gone.has(taskId)) return;
    if(taskId!==threadTask&&guardPermission(()=>openThread(taskId,at)))return;
    if (detached && taskId !== detached.taskId) {
      void windows!.openMain({ taskId, postId: at.post }).catch(fail);
      return;
    }
    if (!detached && !at.main && windows && window.__AGENT_DESK_DETACHED_TASKS__?.includes(taskId)) {
      void windows.detach({ taskId, postId: at.post }).catch(fail);
      return;
    }
    setThreadFilterState({taskId,value:'all'});
    if (!at.message) messageNavigation.reset();
    if (openedThreadFrame.current != null) cancelAnimationFrame(openedThreadFrame.current);
    threadInteracted.current = false;
    answerFollow.current = at.answerAfter != null ? { task: taskId, after: at.answerAfter } : null;
    readerSelection.current = null;
    questionFocus.current = null;
    const searchFrom = deckDefs.find((c) => c.id === searchOrigin.current && c.id !== SEARCH)?.id;
    const after = at.from === SEARCH ? searchFrom ?? threadAfter
      : at.from && at.from !== THREAD ? at.from : threadAfter;
    if (threadTask !== taskId) { closeCode(); references.enter(taskId); setThreadTask(taskId); }
    setThreadAfter(after);
    setThreadFocus(at.post ?? null);
    setSelection((s) => { const { [THREAD]: _, ...rest } = s; return rest; });
    if (at.focus !== false) setActive(threadSlot(after));
    // On a phone the thread fills the screen, so the system back gesture should close it.
    if (phone && !history.state?.thread) history.pushState({ thread: true }, '');
  };
  const [pendingFile, setPendingFile] = useState<{ taskId: string; href: string } | null>(() => detached?.fileHref ? { taskId: detached.taskId, href: detached.fileHref } : null);
  const queueReady = queue.length > 0 || (hub.initialStateLoaded && workspaceRequests.checked);
  const pendingQueueOpen = useRef(false);
  const nativeOpen = useRef<(target: MainWindowTarget) => void>(() => {});
  nativeOpen.current = target => {
    if (detached && target.taskId !== detached.taskId) return;
    pendingQueueOpen.current = false;
    if (target.taskId && target.fileHref) {
      setPendingFile({ taskId: target.taskId, href: target.fileHref });
      return;
    }
    if (detached && target.postId == null) return;
    if (target.queue) {
      if (!queueReady) pendingQueueOpen.current = true;
      else if (queue.length) { enterResponseQueue(); guardOpenedQueue(); }
      else if (workspaceRequests.failed || !hub.availableSources.has('')) setToast('응답 대기 목록을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.');
      else setToast('응답 대기가 없습니다.');
    } else if (target.taskId) {
      openThread(target.taskId, { post: target.postId, main: true });
    }
  };
  useLayoutEffect(() => {
    if (queueReady && pendingQueueOpen.current) nativeOpen.current({ queue: true });
  }, [queueReady]);
  useEffect(() => {
    if (!windows) return;
    const receive = (event: Event) => nativeOpen.current((event as CustomEvent<MainWindowTarget>).detail);
    const name = detached ? 'desk-thread-open' : 'desk-main-open';
    window.addEventListener(name, receive);
    void windows.sync().catch(fail);
    return () => window.removeEventListener(name, receive);
  }, [windows, detached]);
  const restoredPane = useRef(false);
  useEffect(() => {
    if (!detached || restoredPane.current || !hub.tasks.has(detached.taskId)) return;
    restoredPane.current = true;
    if (detached.fileHref || pendingFile) return;
    if (detached.referencesVisible) references.show(true);
    else if (detached.codeVisible) openCode(detached.taskId);
    else if (detached.subagentsVisible) setSubagentTask(detached.taskId);
  }, [detached, hub.tasks, pendingFile, references]);
  const permissionOpenHandler=useRef<(taskId:string,approvalId?:string)=>void>(()=>{});
  permissionOpenHandler.current=(taskId,approvalId)=>{
    const task=hub.tasks.get(taskId);
    if(!task||task.shared||task.source==='external'||task.kind==='note')return;
    if(approvalId){const approval=hub.approvals.get(approvalId);if(!approval||approval.task_id!==taskId||!approval.permission?.supported||!isPermissionApproval(approval))return;}
    const go=()=>{openThread(taskId,{ main:true });setPermissionContext({taskId,approvalId,opening:crypto.randomUUID()})};
    if(guardPermission(go))return;go();
  };
  useEffect(()=>{const listener=(event:Event)=>{const detail=(event as CustomEvent).detail;if(typeof detail?.taskId==='string')permissionOpenHandler.current(detail.taskId,detail.approvalId)};window.addEventListener('desk-whitelist',listener);return()=>window.removeEventListener('desk-whitelist',listener)},[]);
  const messageReceiver = useRef<(href: string) => void>(() => {});
  messageReceiver.current = href => {
    const target = parseMessageLink(href, location.href);
    if (!target) { setToast('잘못된 메시지 링크이거나 다른 허브의 링크입니다'); return; }
    void messageNavigation.open(target).then(resolved => {
      if (resolved) openThread(resolved.taskId, { post: resolved.eventId, message: true });
    });
  };
  useEffect(() => {
    const receive = (event: Event) => messageReceiver.current((event as CustomEvent<string>).detail);
    const native = async () => {
      if (detached) return;
      const invoke = (window as unknown as { __TAURI__?: { core?: { invoke: (command: string) => Promise<string | null> } } }).__TAURI__?.core?.invoke;
      const href = await invoke?.('desk_message_take').catch(() => null);
      if (href) messageReceiver.current(href);
    };
    window.addEventListener(MESSAGE_OPEN, receive);
    window.addEventListener('desk-message-pending', native);
    const start = new URL(location.href);
    if (start.searchParams.has('message')) {
      messageReceiver.current(start.href);
      // Like openTask: once taken, the link leaves the address, so a reload or "최신으로" stays where the user is.
      for (const key of ['message', 'source', 'task', 'event']) start.searchParams.delete(key);
      history.replaceState(history.state, '', start);
    }
    void native();
    return () => { window.removeEventListener(MESSAGE_OPEN, receive); window.removeEventListener('desk-message-pending', native); };
  }, []);
  useEffect(() => {
    if (messageNavigation.state.status === 'error') setToast(messageNavigation.state.message);
  }, [messageNavigation.state]);
  /** A shared thread shows the files of its server, never those of this computer. */
  const openCode = (taskId: string, at?: LineReference) =>
    setCodeRequest(hub.tasks.get(taskId)?.shared ? sharedCodeRequest(taskId, at) : startCodeOpening(taskId));
  // Only the thread on screen names lines to open.
  useEffect(() => onSharedCode((taskId, at) => {
    if (taskId !== threadTask || !hub.tasks.get(taskId)?.shared) return;
    setAttachmentImage(null); references.show(false); if (drawerOverlays) setDrawer(false);
    openCode(taskId, at);
  }));
  useEffect(() => {
    dropLoneLines(id => confirmedMissingTask(id, hub.tasks.has(id), hub.availableSources));
    // What was open does not come back by itself with the access.
    if (codeRequest && 'shared' in codeRequest && !hub.tasks.has(codeRequest.taskId)) closeCode();
  }, [hub.tasks, hub.availableSources, codeRequest]);
  const openFileInPane = (taskId:string,href:string) => {
    if(taskId!==threadTask&&guardPermission(()=>openFileInPane(taskId,href)))return;
    const task=hub.tasks.get(taskId);
    // Posts can be on screen before the tasks arrive. Opening it later would take over whatever the user went on to.
    if (!task) { setToast(removed(taskId) ? `${missingTaskName(taskId)}입니다.` : '작업 정보를 아직 불러오지 못했습니다. 잠시 뒤 다시 눌러 주세요.'); return; }
    if (task.shared) { setToast(sharedUnavailable('파일 열기를')); return; }
    if (windows && detached?.taskId !== taskId && window.__AGENT_DESK_DETACHED_TASKS__?.includes(taskId)) {
      void windows.detach({taskId, fileHref:href}).catch(fail);
      return;
    }
    if (detached && detached.taskId !== taskId) {
      void windows!.openMain({taskId, fileHref:href}).catch(fail);
      return;
    }
    if (search != null) searchFileOpened.current = true;
    setAttachmentImage(null);
    const cwd=task.cwd ?? projectsById.get(task.project_id)?.root_path;
    setDrawer(false);
    if(threadTask!==taskId)openThread(taskId);
    if(isCodeLink(href) && (!isDocumentLink(href) || projectConfigLink(href,cwd))) {
      references.show(false);setCodeRequest(startCodeOpening(taskId,href));
    } else { closeCode(); references.addFile(taskId,href); }
  };
  useEffect(() => {
    if (!pendingFile || !hub.tasks.has(pendingFile.taskId)) return;
    const { taskId, href } = pendingFile;
    setPendingFile(null);
    if (isDocumentLink(href) || isCodeLink(href)) openFileInPane(taskId, href);
  }, [pendingFile, hub.tasks]);
  useEffect(()=>{
    const receive=(event:Event)=>{
      const {taskId,href}=(event as CustomEvent<{taskId:string;href:string}>).detail;
      openFileInPane(taskId,href);
    };
    window.addEventListener(DOCUMENT_OPEN,receive);
    window.addEventListener(CODE_OPEN,receive);
    return()=>{window.removeEventListener(DOCUMENT_OPEN,receive);window.removeEventListener(CODE_OPEN,receive);};
  });
  useEffect(()=>{
    const url=new URL(location.href),taskId=url.searchParams.get('documentTask'),href=url.searchParams.get('documentPath');
    if(!taskId||!href||!hub.tasks.has(taskId)||!(isDocumentLink(href)||isCodeLink(href)))return;
    url.searchParams.delete('documentTask');url.searchParams.delete('documentPath');
    history.replaceState(history.state,'',url);
    openFileInPane(taskId,href);
  },[hub.tasks]);
  const dropThread = () => {
    if(guardPermission(dropThread))return;
    messageNavigation.reset();
    closeCode();
    setThreadTask(null);
    if (activeCol?.id === THREAD) setActive(Math.max(threadSlot(threadAfter) - 1, 0));
  };
  const closeThread = () => {if(guardPermission(closeThread))return;if(detached){void windows!.close().catch(fail);return;}history.state?.thread ? history.back() : dropThread()};
  // The thread's task was deleted (here or in another window).
  useEffect(() => {
    if (!hub.removalError) return;
    const lost = lostRules.current !== undefined && !removed(lostRules.current);
    if (lost) lostRules.current = undefined;
    setToast(hub.removalError.message + (lost ? ' 저장하지 않은 권한 규칙은 사라졌습니다.' : ''));
  }, [hub.removalError]);
  useEffect(() => { if (permissionContext && removed(permissionContext.taskId)) { if (permissionUnsaved.current) lostRules.current = permissionContext.taskId; setPermissionContext(undefined); } }, [hub.gone, hub.hiddenTasks, hub.removalsReady, permissionContext]);
  useEffect(() => { if (threadTask && removed(threadTask)) closeThread(); }, [hub.gone, hub.hiddenTasks, hub.removalsReady]);
  /** Deletes a task or a project for good (the menu asks twice first). */
  const remove = (what: 'task' | 'project', id: string) => {
    (what === 'task' ? api.deleteTask(id) : api.deleteProject(id))
      .then(() => setToast(what === 'task' ? '작업을 삭제했습니다' : '프로젝트를 삭제했습니다'))
      .catch((e) => {
        if (e instanceof SharedPending && e.operationId) {
          hub.acceptRemoval(what,id,e.operationId);
        } else setToast(`삭제하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
      });
  };
  /** What the ⋯ menu of a column can delete: the thread's or a task column's task, a project column's project. */
  const removable = (colId: string): { label: string; onRemove: () => void } | undefined => {
    const taskId = colId === THREAD ? threadTask : colId.startsWith('v:t:') ? colId.slice(4) : null;
    const task = taskId ? hub.tasks.get(taskId) : undefined;
    if (task?.shared) return;
    if (task) return { label: `작업 삭제 (${task.project_name}#${task.seq})`, onRemove: () => remove('task', task.id) };
    const project = colId.startsWith('v:p:') ? hub.projects.find((p) => p.id === colId.slice(4)) : undefined;
    if (!project || project.shared) return undefined;
    const n = [...hub.tasks.values()].filter((t) => t.project_id === project.id).length;
    return { label: `프로젝트 삭제 (@${project.name}, 작업 ${n}개)`, onRemove: () => remove('project', project.id) };
  };
  const currentThread = useRef(threadTask);
  currentThread.current = threadTask;
  const dropThreadRef = useRef(dropThread);
  dropThreadRef.current = dropThread;
  const permissionHistory=useRef({open:!!permissionContext,close:closeThread});
  permissionHistory.current={open:!!permissionContext,close:closeThread};
  useEffect(() => {
    const onPop = () => { if (!history.state?.thread) {
      if(permissionHistory.current.open){history.pushState({thread:true},'');permissionHistory.current.close();}
      else dropThreadRef.current();
    } };
    addEventListener('popstate', onPop);
    return () => removeEventListener('popstate', onPop);
  }, []);
  const autoScroll = useThreadAutoScroll();
  const followThread = autoScroll || threadIsNote;
  const threadAtBottom = useRef(true);
  const sentFrom = useRef<number | null>(null);
  const threadFeed = () => threadFeedRef.current;
  const leaveReply = () => {
    if (!detached && (editorMode !== 'emacs' || document.activeElement !== inputElement(replyRef.current))) {
      closeThread();
      return;
    }
    setActive(threadSlot(threadAfter));
    setQueueActive(false);
    const selected = selection[THREAD];
    // The thread-opening effect resolves a requested post once its history arrives.
    if (threadLoaded && threadFocus == null && !visibleThreadPosts.some(post => post.id === selected)) {
      const newest = visibleThreadPosts.at(-1);
      if (newest) select(THREAD, newest.id);
    }
    threadFeedRef.current?.focus({ preventScroll: true });
  };
  const stickThread = () => {
    const feed = threadFeed();
    if (feed && threadAtBottom.current) feed.scrollTop = feed.scrollHeight;
  };
  const atThreadBottom = (feed: HTMLElement, tolerance = 40) =>
    feed.scrollHeight - feed.scrollTop - feed.clientHeight < tolerance
    && Number(feed.querySelector('.thread-content > article:last-of-type')?.getAttribute('data-post')) === visibleThreadPosts.at(-1)?.id;
  const selectReadingPost = () => {
    const id = topPostInView(THREAD);
    if (id == null) return;
    readerSelection.current = id;
    select(THREAD, id);
  };
  useLayoutEffect(() => {
    threadAtBottom.current = true;
    sentFrom.current = null;
    threadAnchor.current = null;
    return () => { if (openedThreadFrame.current != null) cancelAnimationFrame(openedThreadFrame.current); };
  }, [threadTask]);

  // While following is off, arrivals change the bottom gap without a scroll event.
  useLayoutEffect(() => {
    const feed = threadFeed();
    if (followThread && feed) threadAtBottom.current = atThreadBottom(feed, 2);
    if (!followThread) sentFrom.current = null;
  }, [followThread]);

  // When a thread opens, reveal the requested post at the top, or land at the newest post.
  useEffect(() => {
    if (!threadTask || selection[THREAD] != null) return;
    // Cached posts are available to read immediately. A normal open lands at the real tail once
    // the history arrives, unless the user has started reading the provisional view.
    if (threadFocus == null && threadInteracted.current) { selectReadingPost(); return; }
    if (threadFocus == null && !threadLoaded) return;
    const last = visibleThreadPosts[visibleThreadPosts.length - 1];
    if (!last || last.taskId !== threadTask) return;
    const target = threadFocus != null ? visibleThreadPosts.find((p) => p.id === threadFocus) : undefined;
    // A live event can arrive before the history that holds the post to open at; wait for it.
    if (threadFocus != null && !target && !threadLoaded) return;
    if (!target) readerSelection.current = last.id;
    if (answerFollow.current?.task === threadTask) answerFollow.current.anchor = last.id;
    select(THREAD, (target ?? last).id);
    if (target && messageWindow) setFlash(target.id);
    openedThreadFrame.current = requestAnimationFrame(() => {
      openedThreadFrame.current = null;
      const feed = threadFeed();
      if (!feed) return;
      const el = target && feed.querySelector(`[data-post="${target.id}"]`);
      feed.scrollTop = el ? feed.scrollTop + el.getBoundingClientRect().top - feed.getBoundingClientRect().top : feed.scrollHeight;
      // Decided here, not by the scroll event that follows: the bottom-sticking below (a new event, the
      // resize observer's first call) would otherwise pull the thread off the post it just opened at.
      threadAtBottom.current = atThreadBottom(feed);
    });
  }, [threadTask, visibleThreadPosts, selection, threadFocus, threadLoaded]);

  /**
   * While earlier history loads, the post read at the top of the thread and its offset from the
   * feed's top: the older posts go in above it without moving it. `first`: the oldest post then.
   */
  const threadAnchor = useRef<{ id: number; top: number; first: number } | null>(null);
  const changeThreadFilter = (value:ThreadFilter) => {
    if (value===threadFilter) return;
    if (openedThreadFrame.current!=null) cancelAnimationFrame(openedThreadFrame.current);
    const next=filterThreadPosts(threadPosts,value);
    const current=selection[THREAD];
    const target=next.find(post=>post.id===current)??next.find(post=>current!=null&&post.id>=current)??next.at(-1);
    setThreadFilterState({taskId:threadTask,value});
    setThreadFocus(null);
    setSelection(state=>{const {[THREAD]:_,...rest}=state;return target?{...rest,[THREAD]:target.id}:rest;});
    readerSelection.current=target?.id??null;
    threadInteracted.current=true;
    threadAnchor.current=null;
    threadAtBottom.current=false;
    requestAnimationFrame(()=>{
      const feed=threadFeedRef.current;
      const post=target&&feed?.querySelector<HTMLElement>(`[data-post="${target.id}"]`);
      if(feed) {
        feed.scrollTop=post?feed.scrollTop+post.getBoundingClientRect().top-feed.getBoundingClientRect().top:0;
        lastThreadScroll.current = feed.scrollTop;
      }
    });
  };
  const loadEarlierThread = () => {
    const feed = threadFeed();
    if (!feed) return;
    if (!threadPosts.length) return loadEarlier();
    const feedTop = feed.getBoundingClientRect().top;
    const el = firstPostBelow(feed, feedTop);
    if (el) threadAnchor.current = { id: Number(el.dataset.post), top: el.getBoundingClientRect().top - feedTop,
      first: threadHistoryStart ?? threadPosts[0].id };
    loadEarlier();
  };
  // Only an explicit upward gesture starts a filtered search. Skip sparse pages,
  // but never scan an entire long thread or retry an unchanged cursor.
  const filteredSearch = useRef<{ before:number; remaining:number; keyboard:boolean; selected?:number } | null>(null);
  const lastThreadScroll = useRef(0);
  const touchStartY = useRef<number | null>(null);
  useLayoutEffect(() => {
    filteredSearch.current = null;
    lastThreadScroll.current = 0;
    touchStartY.current = null;
  }, [threadTask, threadFilter, messageWindow?.eventId]);
  const stopFilteredSearch = () => {
    if (!filteredSearch.current) return;
    filteredSearch.current = null;
    threadAnchor.current = null;
  };
  useLayoutEffect(() => {
    if (filteredSearch.current?.keyboard && selection[THREAD] !== filteredSearch.current.selected) stopFilteredSearch();
  }, [selection[THREAD]]);
  const previousFilteredPage = (keyboard = false) => {
    if (threadFilter === 'all' || !threadLoaded || !threadMore || threadLoadingEarlier || threadHistoryStart == null || filteredSearch.current) return;
    if (!threadFeed() || (messageWindow && messageNavigation.state.status === 'ready' && messageNavigation.state.paging)) return;
    const first = threadFeed()?.querySelector<HTMLElement>('.thread-content > article');
    if (!keyboard && visibleThreadPosts.length && first?.dataset.post !== String(visibleThreadPosts[0].id)) return;
    filteredSearch.current = { before:threadHistoryStart, remaining:5, keyboard, selected:selection[THREAD] };
    loadEarlierThread();
  };
  useEffect(() => {
    const search = filteredSearch.current;
    if (!search || threadLoadingEarlier) return;
    filteredSearch.current = null;
    if (threadHistoryStart == null || threadHistoryStart >= search.before) return;
    const match = visibleThreadPosts.findLast(post => post.id < search.before);
    if (match) {
      if (search.keyboard && selection[THREAD] === search.selected) select(THREAD,match.id);
      return;
    }
    if (!threadMore) return;
    if (search.remaining <= 1) {
      setToast('최근 5페이지에 조건에 맞는 글이 없습니다. 위로 이동하면 더 찾습니다.');
      return;
    }
    filteredSearch.current = { ...search, before:threadHistoryStart, remaining:search.remaining-1 };
    loadEarlierThread();
  }, [threadHistoryStart, threadLoadingEarlier, threadMore]);
  // The newest page can be all tool calls (a long agent turn): go back until there is a post to show.
  // Once per page, so a failing request leaves the button instead of retrying forever.
  const autoEarlier = useRef<number | null>(null);
  useEffect(() => {
    const oldest = threadEvents[0]?.id ?? null;
    if (threadFilter !== 'all' || !threadLoaded || threadPosts.length || !threadMore || threadLoadingEarlier || autoEarlier.current === oldest) return;
    autoEarlier.current = oldest;
    loadEarlier();
  }, [threadFilter, threadLoaded, threadEvents, threadPosts, threadMore, threadLoadingEarlier, loadEarlier]);
  // The answer receipt often precedes the agent post. Follow it once, even with
  // continuous scrolling off, unless the reader has since navigated elsewhere.
  useLayoutEffect(() => {
    const pending = answerFollow.current;
    if (!pending) return;
    if (pending.task !== threadTask || threadInteracted.current || threadFilter !== 'all' ||
        messageWindow || (pending.anchor != null && selection[THREAD] !== pending.anchor)) {
      answerFollow.current = null;
      return;
    }
    if (pending.anchor == null) return;
    for (let i = threadPosts.length - 1; i >= 0 && threadPosts[i].id > pending.after; i--) {
      const post = threadPosts[i];
      if (post.kind !== 'assistant') continue;
      answerFollow.current = null;
      if (post.id === pending.anchor) return;
      readerSelection.current = post.id;
      select(THREAD, post.id);
      if (openedThreadFrame.current != null) cancelAnimationFrame(openedThreadFrame.current);
      openedThreadFrame.current = requestAnimationFrame(() => {
        openedThreadFrame.current = null;
        if (threadInteracted.current) return;
        revealPost(THREAD, post.id);
        const feed = threadFeed();
        if (feed) threadAtBottom.current = atThreadBottom(feed);
      });
      return;
    }
  }, [threadTask, threadPosts, selection, threadFilter, messageWindow]);
  // A page that brought no older posts (or failed) has nothing to hold in place.
  useEffect(() => { if (!threadLoadingEarlier) threadAnchor.current = null; }, [threadLoadingEarlier]);
  /** Puts the anchored post back where it was read; false when the thread should stick to its bottom. */
  const holdThreadAnchor = () => {
    const anchor = threadAnchor.current;
    const feed = threadFeed();
    const el = anchor && feed?.querySelector<HTMLElement>(`[data-post="${anchor.id}"]`);
    if (!anchor || !feed || !el) return false;
    feed.scrollTop += el.getBoundingClientRect().top - feed.getBoundingClientRect().top - anchor.top;
    // Live posts arriving meanwhile land below; only the earlier page ends the hold.
    if (threadHistoryStart != null && threadHistoryStart < anchor.first) threadAnchor.current = null;
    threadAtBottom.current = atThreadBottom(feed);
    return !threadAtBottom.current;
  };
  useLayoutEffect(() => {
    // Until the open effect has landed, the thread is where that effect puts it.
    if (selection[THREAD] == null) return;
    const last = threadIsNote ? threadEvents.at(-1) : threadPosts.at(-1);
    if (followThread && sentFrom.current != null && last && last.id > sentFrom.current && last.kind === 'user') {
      sentFrom.current = null;
      threadAnchor.current = null;
      threadAtBottom.current = true;
      select(THREAD, last.id);
    }
    if (!holdThreadAnchor() && followThread) stickThread();
  }, [threadPosts]);
  useEffect(() => {
    const feed = threadFeed();
    if (!feed || !followThread) return;
    return observeThreadSize(feed, stickThread);
  }, [threadTask, threadAt, floatThread, followThread]);
  useLayoutEffect(() => {
    const anchor = floatAnchor.current;
    floatAnchor.current = null;
    const feed = threadFeed();
    if (!anchor || !feed) return;
    if (anchor === 'bottom') {
      threadAtBottom.current = true;
      stickThread();
      return;
    }
    const el = feed.querySelector(`[data-post="${anchor.id}"]`);
    if (!el) return;
    // A narrower or wider thread rewraps the posts; keep at least the post's top in view.
    const top = Math.max(0, Math.min(anchor.top, feed.clientHeight - 40));
    feed.scrollTop += el.getBoundingClientRect().top - feed.getBoundingClientRect().top - top;
    threadAtBottom.current = atThreadBottom(feed);
  }, [floatThread]);
  const onThreadSend = () => {
    answerFollow.current = null;
    setThreadFilterState({taskId:threadTask,value:'all'});
    if (messageWindow && threadTask) openThread(threadTask);
    if (!followThread) { sentFrom.current = null; return; }
    sentFrom.current = (threadIsNote ? threadEvents.at(-1) : threadPosts.at(-1))?.id ?? 0;
    threadAtBottom.current = true;
    stickThread();
  };
  const beforeReplyResize = () => {
    const feed = threadFeed();
    if (!feed || readingRequestedPost() || !atThreadBottom(feed, 2)) return;
    return () => {
      if (threadFeed() !== feed) return;
      threadAtBottom.current = true;
      stickThread();
    };
  };

  /** Focuses the pending answer box, if the thread has rendered it yet. */
  const tryFocusQuestion = useCallback(() => {
    const pending = questionFocus.current;
    const feed = threadFeedRef.current;
    if (!pending || feed?.closest('section')?.dataset.task !== pending.taskId) return;
    const el = feed.querySelector<HTMLElement>(`[data-question="${pending.questionId}"]`);
    if (!el) return;
    questionFocus.current = null;
    threadInteracted.current = true;
    if (openedThreadFrame.current != null) cancelAnimationFrame(openedThreadFrame.current);
    el.scrollIntoView({ block: 'nearest' });
    el.focus();
  }, []);
  useEffect(() => {
    if (!questionFocus.current) return;
    const frame = requestAnimationFrame(tryFocusQuestion);
    return () => cancelAnimationFrame(frame);
  }, [threadPosts]);
  /** Opens the task's thread with the cursor in that question's answer box (or first option). */
  const answerQuestion = (taskId: string, questionId: string) => {
    if (detached && taskId !== detached.taskId) { openResponseQueue(); return; }
    setQueueActive(false);
    openThread(taskId, { main: true });
    questionFocus.current = { taskId, questionId };
    requestAnimationFrame(() => requestAnimationFrame(tryFocusQuestion));
  };
  /** The task's oldest unanswered question. */
  const questionOf = (taskId: string) => queue.find((x) => x.kind === 'question' && x.task_id === taskId)?.id;

  /**
   * `r`: open the task's thread and put the cursor in its reply box (a terminal task: its question's box).
   * `from`: the column the post was picked in, so the thread opens beside it.
   */
  const replyTo = (taskId: string, from?: string) => {
    if (paneExpanded) flushSync(() => setExpandedPane(null));
    if (hub.tasks.get(taskId)?.source === 'external') {
      const q = questionOf(taskId);
      if (q) answerQuestion(taskId, q);
      else setToast(EXTERNAL_NOTE);
      return;
    }
    if (hub.gone.has(taskId)) return;
    // Commit the new reply target before the next keystroke can reach the deck.
    const editingSelectedThread = editorMode === 'emacs' && taskId === threadTask && from === THREAD;
    if (!editingSelectedThread) flushSync(() => openThread(taskId, { from }));
    const input = replyRef.current;
    input?.focus();
    if (threadTask !== taskId && input && 'value' in input) input.setSelectionRange(input.value.length, input.value.length);
  };

  const fail = (err: unknown) => setToast(err instanceof Error ? err.message : String(err));
  const approvalReady = (a: Approval) => {
    if (!hub.approvals.has(a.id)) {
      setToast('이미 처리되었거나 종료된 요청입니다. 현재 대기 목록을 확인해 주세요.');
      return false;
    }
    if (requestOrigin(a.task_id) === 'unknown') { setToast(UNKNOWN_ORIGIN); return false; }
    if (!resolvingApprovals.current.has(a.id)) return true;
    setToast('요청을 처리하고 있습니다. 결과가 반영될 때까지 기다려 주세요.');
    return false;
  };
  /** Why a decision has to wait a moment, if it has to. */
  const queueHeld = (deck = false) => {
    const now = performance.now(), held = [...queueGuards.current].filter(([, guard]) => guard.until > now && (!deck || guard.protectDeck));
    return held.length && `${held.every(([key]) => key === 'opened') ? '응답 대기를 방금 열었습니다' : '방금 요청을 처리했습니다'}. 잠시 뒤 다시 눌러 주세요.`;
  };
  const queueDecisionReady = (deck = false) => {
    const held = queueHeld(deck);
    if (held) setToast(held);
    return !held;
  };
  const resolveQueueDecision = (id: string, present: boolean, action: () => Promise<unknown>, fromQueue = false): Promise<void> => {
    const pending = resolvingApprovals.current.get(id);
    if (pending) return Promise.reject(new Error(pending.status === 'sending'
      ? '요청을 전송 중입니다. 결과가 반영될 때까지 기다려 주세요.'
      : '이미 처리를 요청했습니다. 대기 목록에 결과가 반영될 때까지 기다려 주세요.'));
    if (!present) return Promise.reject(new Error('이미 처리되었거나 종료된 요청입니다. 현재 대기 목록을 확인해 주세요.'));
    const held = fromQueue && queueHeld();
    if (held) { setToast(held); return Promise.reject(new Error(held)); }
    // Only a submission from this screen starts the guard. Queue changes never reset it.
    const started = performance.now();
    for (const [key, { until }] of queueGuards.current) {
      if (until <= started) queueGuards.current.delete(key);
    }
    queueGuards.current.set(id, { until: started + 450, protectDeck: false });
    setQueueDecisionStates(previous => new Map(previous).set(id, 'sending'));
    const operation = Promise.resolve().then(action).catch(error => {
      // A shared workspace can acknowledge durable receipt before the runner reconnects.
      if (error instanceof SharedPending) return error;
      throw error;
    }).then(receipt => {
      const entry = resolvingApprovals.current.get(id);
      if (entry?.operation === operation) {
        if (pendingQueueIds.current.has(id)) {
          entry.status = 'sent';
          setQueueDecisionStates(previous => new Map(previous).set(id, 'sent'));
        } else {
          resolvingApprovals.current.delete(id);
          setQueueDecisionStates(previous => { const next = new Map(previous); next.delete(id); return next; });
        }
      }
      setToast(receipt instanceof SharedPending ? receipt.message : '요청을 전송했습니다. 처리 결과를 기다립니다.');
    }).catch(error => {
      // A failed submission can be retried; a successful HTTP response still awaits hub state.
      if (resolvingApprovals.current.get(id)?.operation === operation) {
        resolvingApprovals.current.delete(id);
        queueGuards.current.delete(id);
        setQueueDecisionStates(previous => {
          const next = new Map(previous);
          if (pendingQueueIds.current.has(id)) next.set(id, 'failed');
          else next.delete(id);
          return next;
        });
      }
      throw error;
    });
    resolvingApprovals.current.set(id, { operation, status: 'sending' });
    return operation;
  };
  /** The one place that sends a decision, so every button and key passes the check for shared changes. */
  const resolveApproval = (a: Approval, allowed: boolean, message?: string, fromQueue = false) => {
    const origin = requestOrigin(a.task_id);
    if (origin === 'unknown') return Promise.reject(new Error(UNKNOWN_ORIGIN));
    // A shared change is allowed only from the list, where all of it is open: that is its first request.
    if (allowed && origin === 'shared' && (detached || !fromQueue || queue[0]?.id !== a.id)) {
      if (!queueActive) {
        openResponseQueue();
        guardOpenedQueue();
      }
      return Promise.reject(new Error('공유 변경은 응답 대기의 첫 요청에서 전체 내용을 확인한 뒤 승인할 수 있습니다.'));
    }
    return resolveQueueDecision(a.id, hub.approvals.has(a.id), () => api.resolve(a.id, allowed, message), fromQueue);
  };
  const beginDeny = (a: Approval, fromQueue = false) => {
    if (detached && a.task_id !== detached.taskId) { openResponseQueue(); return; }
    if (!approvalReady(a) || fromQueue && !queueDecisionReady()) return;
    // The shared server takes only a yes or a no.
    if (requestOrigin(a.task_id) === 'shared') { void resolveApproval(a, false, undefined, fromQueue).catch(fail); return; }
    denyingFromQueue.current = fromQueue;
    setDenying(a);
  };
  // An agent's question can't be approved blindly: `y` takes the user to its options instead.
  const allow = (a: Approval, fromQueue = false) => {
    if (detached && a.task_id !== detached.taskId) { openResponseQueue(); return; }
    if (!approvalReady(a)) return;
    if (isAsk(a.tool_name)) answerQuestion(a.task_id, a.id);
    else void resolveApproval(a, true, undefined, fromQueue).catch(fail);
  };
  /** A new shared thread comes with the next check. It opens unless another was opened since. */
  const [arriving, setArriving] = useState<{ id: string; over: string | null; until: number }>();
  const openArrived = (taskId: string) => openThread(taskId, { from: columns.find((c) => !c.channelId && isAllFilter(c.filter))?.id });
  const openWhenReady = (id: string) => { if (hub.tasks.has(id)) openArrived(id); else setArriving({ id, over: threadTask, until: Date.now() + 20_000 }); };
  useEffect(() => {
    if (!arriving) return;
    if (threadTask !== arriving.over || Date.now() > arriving.until) setArriving(undefined);
    else if (hub.tasks.has(arriving.id)) { setArriving(undefined); openArrived(arriving.id); }
  }, [arriving, hub.tasks, threadTask]);
  /** A project of a shared server opens as its own column, with its latest thread. One just joined comes a moment later. */
  const [openingShared, setOpeningShared] = useState<{ project: string; switched?: boolean }>();
  useEffect(() => onOpenShared(({ server, project }) => {
    setDrawer(false); setOpeningShared({ project: scopeId(server, project) });
    void discoverSources(true).catch(() => {});
  }), []);
  useEffect(() => {
    // Once it has come, only the user can hold it back.
    if (!openingShared || openingShared.switched) return;
    const timer = setTimeout(() => {
      const source = sharedSource(openingShared.project), problem = source && sharedProblem(source);
      setOpeningShared(undefined); setToast(`${problem ?? '공유 프로젝트를 아직 받지 못했습니다'}. 연결 상태를 확인한 뒤 다시 여세요.`);
    }, 20_000);
    return () => clearTimeout(timer);
  }, [openingShared]);
  useEffect(() => {
    if (!openingShared) return;
    const { project, switched } = openingShared, [server] = splitId(project);
    if (!projectsById.has(project) || !hub.availableSources.has(server)) {
      const source = sources.find(s => s.id === server);
      // Waiting does not help with these.
      if (source?.shared?.state === 'outdated' || source?.shared?.state === 'denied') { setOpeningShared(undefined); setToast(`${sharedProblem(source)}.`); }
      return;
    }
    const threads = [...hub.tasks.values()].filter(t => t.project_id === project);
    if (!threads.length) { setOpeningShared(undefined); setToast('이 프로젝트에는 볼 수 있는 스레드가 없습니다. 새 작업 창에서 시작하세요.'); return; }
    const { id: task } = threads.reduce((a, b) => b.updated_at > a.updated_at ? b : a), column = 'v:p:' + project;
    // Columns are in the main window, which opens the thread.
    if (detached) { setOpeningShared(undefined); openThread(task); return; }
    if (view !== 'project' || (switched && threadTask)) {
      if (!switched) { setOpeningShared({ project, switched: true }); switchView('project', () => setOpeningShared(undefined)); }
      return;
    }
    setOpeningShared(undefined);
    if (!visibleTasks.has(task)) changeLocation('');
    // One used long ago has no column until older ones are shown.
    const limit = viewColumnLimit('project', column, hub.tasks, hub.projects, viewLimit);
    if (limit != null) setViewLimit(limit);
    setFinderThread({ column, task });
  }, [openingShared, projectsById, hub.tasks, hub.availableSources, sources, view, threadTask]);
  const openQueueItem = (item: QueueItem) => {
    // A Codex async question: answered by a reply in its thread.
    if (item.kind === 'workspace') {
      // Release the queue's DOM focus before Modal captures its opener. Otherwise
      // closing it restores the row and silently starts queue keyboard mode again.
      const opener = document.activeElement;
      if (opener instanceof HTMLElement && opener.closest('.queue-dock')) opener.blur();
      setQueueActive(false);
      setWorkspaceApproval(item.request.linkId);
    }
    else if (item.kind === 'ask') {
      setQueueActive(false);
      void messageLink(item.task_id, item.event_id).then(href => messageReceiver.current(href)).catch(fail);
    }
    else if (item.kind === 'question' || isAsk(item.approval.tool_name)) answerQuestion(item.task_id, item.id);
    else { setQueueActive(false); openThread(item.task_id); }
  };
  /** The approval a post refers to: its own if it is a request, else its task's oldest pending one. */
  const approvalFor = (post: Post | undefined) => {
    if (!post) return undefined;
    if (post.kind === 'approval') return hub.approvals.get(post.event.payload.approvalId);
    const item = queue.find((x) => x.kind === 'approval' && x.task_id === post.taskId);
    return item?.kind === 'approval' ? item.approval : undefined;
  };

  /** Topbar chips: cycle through matching tasks and show each one's newest post. */
  /** Per column, the newest post of each task holding a draft: where "작성 중" shows. */
  const draftPosts = useMemo(() => {
    const out = new Set<string>();
    if (!drafts.size) return out;
    for (const col of deck) {
      if (col.id === THREAD) continue;
      const seen = new Set<string>();
      for (const p of col.posts) {
        if (drafts.has(p.taskId) && !seen.has(p.taskId)) { seen.add(p.taskId); out.add(`${col.id}:${p.id}`); }
      }
    }
    return out;
  }, [deck, drafts]);
  /** "작성 중": opens the threads holding an unsent reply in turn, with the cursor in the reply box. */
  const jumpDraft = () => {
    const list = [...visibleDrafts]
      .sort((a, b) => hub.tasks.get(b)!.updated_at.localeCompare(hub.tasks.get(a)!.updated_at));
    if (!list.length) return;
    const i = (jumpIndex.current.draft ?? -1) + 1;
    jumpIndex.current.draft = i;
    replyTo(list[i % list.length], activeCol?.id);
  };
  const jumpTo = (key: TaskStatus | 'stalled') => {
    const hit = (t: TaskView) => (key === 'stalled' ? stalled.has(t.id) : key === 'running' ? taskRunning(t) : t.status === key);
    const list = [...visibleTasks.values()].filter(hit).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    if (!list.length) return;
    const i = (jumpIndex.current[key] ?? -1) + 1;
    jumpIndex.current[key] = i;
    const task = list[i % list.length];
    const order = [activeIdx, ...deck.map((_, k) => k).filter((k) => k !== activeIdx)];
    for (const k of order) {
      const col = deck[k];
      if (col.id === THREAD) continue;
      const newest = col.posts.filter((p) => p.taskId === task.id).sort((a, b) => b.id - a.id)[0];
      if (newest) { setActive(k); select(col.id, newest.id); setFlash(newest.id); return; }
    }
    openThread(task.id);
  };

  /** `from` is a deck index; the thread column, wherever it sits, is not one of `columns`. */
  const moveColumn = (from: number, dir: -1 | 1) => {
    const id = deck[from]?.def?.id;
    const k = columns.findIndex((c) => c.id === id);
    const to = k + dir;
    if (k < 0 || to < 0 || to >= columns.length) return;
    const next = [...columns];
    [next[k], next[to]] = [next[to], next[k]];
    if (editable) setColumns(next);
    // A built view keeps the order it is left in; new projects and tasks still come in automatically.
    else if (reorderable) setViewOrder((o) => ({ ...o, [view]: next.map((c) => c.id) }));
    else { setToast(FIXED_NOTE); return; }
    setFocusCol(id!);
  };
  /** `null`: back to the view's own order, dropping a sort picked or columns moved. */
  const sortColumns = (sort: ViewSort | null) => {
    setViewOrder((o) => { const next = { ...o }; if (sort) next[view] = sort; else delete next[view]; return next; });
    setCountSnap({});
    setToast(`${VIEWS.find((x) => x.id === view)!.label} 뷰: ${sort ? `${SORT_LABEL[sort]} 정렬` : `자동 순서 (${AUTO_ORDER[view] ?? '기본'})`}`);
  };
  /**
   * Shows a task as its own feed column (`p`), right of the column it is viewed from, or focuses
   * the column that already shows it.
   */
  const [finderThread, setFinderThread] = useState<{ column: string; task: string } | null>(null);
  useEffect(() => {
    if (!finderThread || !deck.some(c => c.id === finderThread.column)) return;
    setFinderThread(null);
    openThread(finderThread.task, { from: finderThread.column });
  }, [deck, finderThread]);
  const [focusCol, setFocusCol] = useState<string | null>(null);
  useEffect(() => {
    const k = deck.findIndex((c) => c.id === focusCol);
    if (k >= 0) { setActive(k); setFocusCol(null); }
  }, [deck, focusCol]);
  const openChannel = (channel: Channel) => {
    if(guardPermission(()=>openChannel(channel)))return;
    messageNavigation.reset();
    setChannelsOpen(false);
    setSettingsOpen(false);
    closeCode();
    setThreadTask(null);
    if (phone) { setPhoneChannel(channel.id); setActive(0); return; }
    switchView('custom');
    const existing = custom.find((column) => column.channelId === channel.id);
    if (existing) { setFocusCol(existing.id); return; }
    const def: ColumnDef = { id: crypto.randomUUID(), title: channel.name, channelId: channel.id, filter: {} };
    setCustom((columns) => [...columns, def]);
    setFocusCol(def.id);
  };
  useEffect(() => {
    // Remote workspaces can sync while the local channel list is still unavailable.
    if (!hub.synced || !hub.availableSources.has('')) return;
    setCustom((columns) => columns.some((column) => column.channelId && !hub.channels.has(column.channelId))
      ? columns.filter((column) => !column.channelId || hub.channels.has(column.channelId)) : columns);
    if (phoneChannel && !hub.channels.has(phoneChannel)) setPhoneChannel(null);
  }, [hub.synced, hub.availableSources, hub.channels, phoneChannel]);
  /** Toggles "작업별로 묶기" on a column, or on the phone's feed. */
  const toggleByTask = (colId: string) => {
    const onPhone = colId === phoneFeed.id;
    const col = onPhone ? phoneFeed : columns.find((c) => c.id === colId);
    if (!col || col.channelId) return;
    if (editable && !onPhone) setColumns((cs) => cs.map((c) => (c.id === colId ? { ...c, byTask: !c.byTask } : c)));
    else setViewByTask((b) => ({ ...b, [colId]: !col.byTask }));
    regrouped.current = colId;
    setToast(col.byTask ? `“${titleOf(col)}”: 글을 모두 봅니다.` : `“${titleOf(col)}”: 작업마다 최근 글 하나만 봅니다.`);
  };
  /**
   * "작업별 컬럼으로 나누기": a column per task shown in the column, right after it. Active tasks
   * first, then the most recent, at most SPLIT_MAX; tasks that already have their own column are skipped.
   */
  const splitColumn = (colId: string) => {
    if (phone) { setToast('컬럼은 PC 화면에서 쓸 수 있습니다.'); return; }
    const col = deck.find((c) => c.id === colId);
    if (!col) return;
    const own = new Set(custom.filter((c) => c.filter.taskIds?.length === 1).map((c) => c.filter.taskIds![0]));
    const ids = [...new Set(col.posts.map((p) => p.taskId))].filter((id) => hub.tasks.has(id) && !own.has(id));
    const active = (id: string) => ['running', 'waiting'].includes(hub.tasks.get(id)!.status);
    const pick = [...ids.filter(active), ...ids.filter((id) => !active(id))].slice(0, SPLIT_MAX);
    if (!pick.length) { setToast(ids.length || !col.posts.length ? '나눌 작업이 없습니다.' : '이 컬럼의 작업은 모두 이미 컬럼이 있습니다.'); return; }
    const made: ColumnDef[] = pick.map((id) => ({ id: crypto.randomUUID(), title: hub.tasks.get(id)!.title, filter: { taskIds: [id] } }));
    // From a built view the columns go to the end of F1, which then shows.
    const k = custom.findIndex((c) => c.id === colId);
    const next = [...custom];
    next.splice(k < 0 ? next.length : k + 1, 0, ...made);
    setCustom(next);
    setView('custom');
    setFocusCol(made[0].id);
    setToast(`작업 ${made.length}개를 컬럼으로 나눴습니다${ids.length > made.length ? ` (진행 중·최근 순으로 ${SPLIT_MAX}개까지)` : ''}.`);
  };
  const pinTask = (taskId: string) => {
    if (phone) { setToast('컬럼은 PC 화면에서 쓸 수 있습니다.'); return; }
    const have = custom.find((c) => c.filter.taskIds?.length === 1 && c.filter.taskIds[0] === taskId);
    setView('custom');
    if (have) { setFocusCol(have.id); setToast('이미 컬럼으로 고정한 작업입니다.'); return; }
    const def: ColumnDef = { id: crypto.randomUUID(), title: hub.tasks.get(taskId)?.title ?? '작업', filter: { taskIds: [taskId] } };
    const from = activeCol?.id === THREAD ? threadAfter : activeCol?.def?.id;
    const k = custom.findIndex((c) => c.id === from);
    const next = [...custom];
    next.splice(k < 0 ? next.length : k + 1, 0, def);
    setCustom(next);
    setFocusCol(def.id);
  };
  /** Adds a task to a column that already lists tasks (a column without one shows every task). */
  const addToColumn = (colId: string, taskId: string) => {
    const col = custom.find((c) => c.id === colId);
    if (!col?.filter.taskIds?.length) return;
    setView('custom');
    if (!col.filter.taskIds.includes(taskId)) {
      setCustom(custom.map((c) => (c.id === colId ? { ...c, filter: { ...c.filter, taskIds: [...col.filter.taskIds!, taskId] } } : c)));
    }
    setFocusCol(colId);
    setToast(`“${titleOf(col)}” 컬럼에 추가했습니다.`);
  };
  const deleteColumn = (id: string) => {
    if (id === SEARCH) { closeSearch(); return; }
    if (!editable) { setToast(FIXED_NOTE); return; }
    setColumns(columns.filter((c) => c.id !== id));
    setToast('컬럼을 삭제했습니다.');
  };

  const goRecent = () => {
    if (phone && threadTask) closeThread();
    const k = deck.findIndex((c) => c.id !== SEARCH && !!c.def && !c.def.channelId && isAllFilter(c.def.filter));
    if (k < 0) { setToast('전체 컬럼이 없습니다.'); return; }
    setActive(k);
    showNewest(deck[k].id);
  };
  const openSearch = () => {
    setAttachmentImage(null);
    if (phone) setDrawer(false);
    if (search == null) {
      searchReturn.current = {task: threadTask, after: threadAfter, post: selection[THREAD] ?? threadFocus, drawer, focus: document.activeElement instanceof HTMLElement ? document.activeElement : null};
      searchFileOpened.current = false;
    }
    if (activeCol?.id !== SEARCH) searchOrigin.current = activeCol?.id;
    glideStop.current?.();
    if (referencesVisible || codeVisible || subagentsVisible) { closeCode(); closeSubagents(); references.show(false); }
    const task = activeCol?.id === THREAD && threadTask ? hub.tasks.get(threadTask) : undefined;
    if (task) {
      const query = taskSearchQuery(task);
      setSearch(query);
      // Scope immediately, so an already open global search does not flash unrelated results.
      setSearchApplied(query);
    } else if (search == null) setSearch('');
    setFocusCol(SEARCH);
    requestAnimationFrame(() => {
      const input = searchRef.current;
      if (!input) return;
      input.focus({ preventScroll: true });
      if (task) input.setSelectionRange(input.value.length, input.value.length);
    });
  };
  const closeSearch = (restoreOrigin = false) => {
    if (restoreOrigin || activeCol?.id === SEARCH) {
      const withoutSearch = deck.filter((c) => c.id !== SEARCH);
      const origin = Math.max(0, withoutSearch.findIndex((c) => c.id === searchOrigin.current));
      if (withoutSearch[origin]) {
        restoreWithoutReveal.current = withoutSearch[origin].id;
        setActive(origin);
      }
    }
    searchOrigin.current = undefined;
    searchReturn.current = null;
    searchFileOpened.current = false;
    setSearch(null);
    setSearchApplied('');
  };
  /** Close the reading surface, retaining pinned items and returning from a search-file detour. */
  const closeFilePane = () => {
    closeCode();
    references.show(false);
    const origin = search != null && searchFileOpened.current ? searchReturn.current : null;
    if (origin) {
      if (threadTask !== origin.task) {
        messageNavigation.reset();
        setThreadTask(origin.task && hub.tasks.has(origin.task) ? origin.task : null);
      }
      setThreadAfter(origin.after);
      setThreadFocus(origin.post);
      if (origin.post != null) select(THREAD, origin.post);
      setDrawer(origin.drawer);
      closeSearch(true);
    }
    const closingFocus = document.activeElement;
    requestAnimationFrame(() => {
      // A new click or shortcut may already have moved focus into an editor.
      const active = document.activeElement;
      if (active && active !== document.body && active !== closingFocus && !active.closest('[inert]')) return;
      const focus = origin?.focus;
      if (focus?.isConnected && !focus.closest('[inert]')) {
        (document.activeElement as HTMLElement | null)?.blur();
        focus.focus({preventScroll: true});
      } else threadFeedRef.current?.focus({preventScroll: true});
    });
  };
  /** Leaves the search field for its results, selecting the first. */
  const searchResults = () => {
    searchRef.current?.blur();
    const k = deck.findIndex((c) => c.id === SEARCH);
    if (k < 0) return;
    setActive(k);
    const first = deck[k].posts[0];
    if (first) select(SEARCH, first.id);
  };
  /** Saves the query as a column in the custom view. */
  const saveSearch = () => {
    const text = (search ?? '').trim();
    if (!text) return;
    const def: ColumnDef = { id: crypto.randomUUID(), title: text, filter: parseSearch(text, hub.projects, hub.tasks.values()).filter };
    const k = custom.findIndex((c) => !c.channelId && isAllFilter(c.filter));
    const next = [...custom];
    next.splice(k + 1, 0, def);
    setCustom(next);
    setView('custom');
    closeSearch();
    restoreWithoutReveal.current = undefined;
    setFocusCol(def.id);
    setToast('검색을 컬럼으로 저장했습니다.');
  };

  const togglePaneSize = () => {
    if (!canReference || !threadTask) return;
    if (paneExpanded) { setExpandedPane(null); return; }
    if (!paneKind && !references.ids.length && !references.files?.length) {
      setToast('고정한 항목이 없습니다. 글을 고정하거나 파일 링크를 여세요.');
      return;
    }
    if (drawer) setDrawer(false);
    if (!paneKind) {
      setActive(threadSlot(threadAfter));
      references.show(true);
    }
    setExpandedPane({task:threadTask,kind:paneKind ?? 'pins'});
  };
  const toggleReferences = () => {
    if (attachmentImage) { setAttachmentImage(null); references.show(true); return; }
    if (codeVisible) {
      // Nothing pinned: there is no pane to change to, so the code view just closes.
      if (!references.ids.length && !references.files?.length) { closeFilePane(); return; }
      closeCode(); references.show(true); return;
    }
    if (!canRead || !threadTask) return;
    if (phone && !references.ids.length && !references.files?.length) {
      setToast('고정한 항목이 없습니다. 글의 고정 버튼을 누르거나 파일 링크를 여세요.');
      return;
    }
    if (references.open) { closeFilePane(); return; }
    setDrawer(false); setActive(threadSlot(threadAfter));
    references.show(true);
  };
  const toggleSubagents = () => {
    setAttachmentImage(null);
    if (subagentsVisible) { closeSubagents(); return; }
    if (!threadTask) return;
    if (!canReference) { setToast('서브 에이전트 창은 스레드를 옆에 띄운 넓은 화면에서 열 수 있습니다.'); return; }
    closeCode();
    references.show(false);
    setDrawer(false);
    setActive(threadSlot(threadAfter));
    setSubagentTask(threadTask);
  };
  /** Opens the pane at subagent `s` (a chip under a post). */
  const openSubagent = (s: Subagent) => {
    if (!subagentsVisible) toggleSubagents();
    if (canReference) setSubagentReveal(r => ({ key: subagentKey(s), n: (r?.n ?? 0) + 1 }));
  };
  const togglePostReference = (post: Post) => {
    setAttachmentImage(null);
    if (!canPinPosts || threadTask !== post.taskId) return;
    if (!references.ids.includes(post.id)) setDrawer(false);
    closeCode(); references.toggle(post.id);
  };
  const cutNote = async (post: Post, control: HTMLButtonElement) => {
    const { text, clipped } = post.event.payload;
    if (cuttingNote.current != null || clipped || typeof text !== 'string' || !text) return;
    cuttingNote.current = post.id;
    setCuttingNoteId(post.id);
    let copied = false;
    try {
      const removed = await api.cutNote(post.taskId, post.id, noteRevision(post.event) ?? 0, async () => {
        copied = await writeClipboardText(text, control).catch(() => false);
        return copied;
      });
      if (removed) setToast('메모 글을 삭제했습니다. 클립보드의 원문을 다시 붙여넣을 수 있습니다.');
      else setToast('클립보드에 복사하지 못했습니다. 메모 글은 그대로 있습니다.');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setToast(error instanceof SharedPending ? `원문을 복사했습니다. ${message}`
        : `${copied ? '원문은 복사했습니다. ' : ''}메모 글을 삭제하지 못했습니다: ${message}`);
    } finally {
      pendingNoteDelete.current = null;
      cuttingNote.current = null;
      setCuttingNoteId(null);
    }
  };
  const detachThread = windows && !detached && threadTask ? () => {
    const target: ThreadWindowTarget = { taskId: threadTask, postId: selection[THREAD], referencesVisible, codeVisible, subagentsVisible };
    setMenu(null);
    const separate = () => {
      if (handoffDelivering(target.taskId)) { setToast('컨텍스트 전송이 끝나면 창을 분리할 수 있습니다.'); return; }
      if (!flushDrafts()) { setToast('초안을 저장하지 못해 스레드를 현재 창에 유지합니다.'); return; }
      void windows.detach(target).then(() => {
        if (currentThread.current === target.taskId) dropThreadRef.current();
      }).catch(fail);
    };
    if (!guardPermission(separate)) separate();
  } : undefined;
  const taskDeleteEnabled = view === 'task' && !drawerOverlays && !attachmentImage && !phone && !detached
    && !referencesVisible && !codeVisible && !subagentsVisible;
  useLayoutEffect(() => {
    const reset = () => { pendingDelete.current = null; };
    reset();
    window.addEventListener('pointerdown', reset, true);
    window.addEventListener('focusin', reset);
    window.addEventListener('blur', reset);
    return () => {
      window.removeEventListener('pointerdown', reset, true);
      window.removeEventListener('focusin', reset);
      window.removeEventListener('blur', reset);
    };
  }, [activeCol?.id, view, taskDeleteEnabled]);
  // The deck's keys (deckKeys.ts). Registered again each render, so the handler sees the current state.
  useEffect(() => {
    const clear = () => { pendingNoteDelete.current = null; };
    clear();
    window.addEventListener('pointerdown', clear);
    window.addEventListener('focusin', clear);
    return () => { window.removeEventListener('pointerdown', clear); window.removeEventListener('focusin', clear); };
  }, [activeCol?.id, selectedPost?.id, threadTask]);
  // Publish only committed handlers. A discarded render must not change an approval target.
  const deckHandlers=useRef<DeckHandlers|null>(null);
  useLayoutEffect(() => {
    const keys: DeckKeyContext = {
      previousFilteredPage:threadFilter !== 'all' && threadMore ? () => previousFilteredPage(true) : undefined,
      cycleThreadFilter:direction=>changeThreadFilter(nextThreadFilter(threadFilter,direction)),
      help, menu, phone, drawer, searchOpen: search != null, editable, queue, queueActive, activeCol, activeIdx, selectedPost, threadTask, tasks: hub.tasks,
      taskRemoval: taskDeleteEnabled && activeCol?.def?.id.startsWith('v:t:') ? removable(activeCol.def.id) : undefined,
      handoff, pendingG, pendingDelete, pendingNoteDelete,
      noteAction: (postId, action) => {
        const button = threadFeed()?.querySelector<HTMLButtonElement>(`[data-post="${postId}"] button[data-note-action="${action}"]:not(:disabled)`);
        if (!button?.getClientRects().length || button.closest('[inert]') || getComputedStyle(button).visibility !== 'visible') return;
        return () => button.click();
      },
      detachThread, detachedThread: !!detached,
      renameThread: () => {
        const button = threadFeed()?.closest('.thread')?.querySelector<HTMLButtonElement>('.thread-title-button');
        if (!button?.getClientRects().length || button.closest('[inert]') || getComputedStyle(button).visibility !== 'visible') return;
        button.click();
      },
      switchView, setHelp, setQueueActive, openResponseQueue, setToast, fail, openQueueItem, select, stepColumn, edgeColumn,
      allow: a => { if (queueDecisionReady(true)) allow(a); },
      setDenying: a => { if (queueDecisionReady(true)) beginDeny(a); },
      queueAllow: a => allow(a, true), queueDeny: a => beginDeny(a, true),
      moveColumn, focusColumn, openThread, closeThread, toggleThreadFocus, openSearch, closeSearch, setDrawer,
      openDrawer, toggleExpanded, replyTo, approvalFor, setColumnDialog, pinTask, toggleByTask, setFinder, deleteColumn,
      closeCode: paneExpanded ? () => setExpandedPane(null) : codeVisible ? closeFilePane : subagentsVisible ? closeSubagents : undefined,
      stepReference: referencesVisible && !drawerOverlays ? referenceNavigation.current ?? undefined : undefined,
      paneExpanded,
      togglePaneSize: canReference && !attachmentImage && !drawerOverlays &&
        (paneKind || activeCol?.id === THREAD) ? togglePaneSize : undefined,
      closeReferences: referencesVisible ? closeFilePane : undefined,
      toggleSubagents: subagentsShown ? toggleSubagents : undefined,
      subagentPane: subagentsVisible ? subagentKeys : undefined,
      setWidth, widthOf, toggleReferences: canRead ? toggleReferences : undefined,
      toggleCode: hub.tasks.has(threadTask ?? '') ? toggleThreadCode : undefined,
      togglePostReference: canPinPosts ? togglePostReference : undefined,
    };
    const onKey = (ev: KeyboardEvent) => {
      onDeckKey(ev, keys);
    };
    const onDocumentKey = (event: MessageEvent) => {
      const type = event.data?.type;
      if (!referencesVisible || (type !== 'desk-document-escape' && type !== 'desk-document-step' && type !== 'desk-document-expand' && type !== 'desk-document-find')) return;
      const frame = [...document.querySelectorAll<HTMLIFrameElement>('.thread-references:not([inert]) iframe[data-selection-task]')]
        .find(frame => frame.contentWindow === event.source);
      if (!frame || document.activeElement !== frame || !frame.getClientRects().length || frame.closest('[inert]')) return;
      if(type==='desk-document-find'){
        frame.dispatchEvent(new KeyboardEvent('keydown',{key:'f',code:'KeyF',ctrlKey:true,bubbles:true,cancelable:true}));
        return;
      }
      if (type === 'desk-document-expand') {
        frame.dispatchEvent(new KeyboardEvent('keydown', {key:'F', code:'KeyF', shiftKey:true, bubbles:true, cancelable:true}));
        return;
      }
      // Bubble through the same selection/menu handlers before the deck closes its reading pane.
      const key = type === 'desk-document-escape' ? 'Escape' : event.data.key;
      if (key === 'Escape' || key === '[' || key === ']')
        frame.dispatchEvent(new KeyboardEvent('keydown', {key, code: key === '[' ? 'BracketLeft' : key === ']' ? 'BracketRight' : 'Escape', bubbles: true, cancelable: true}));
    };
    deckHandlers.current={onKey,onDocumentKey};
  });
  useLayoutEffect(()=>listenForDeckKeys(window,deckHandlers),[]);

  const threadTaskView = threadTask ? hub.tasks.get(threadTask) : undefined;
  const runnerOk = hub.runnerConnected !== false;
  const now = Date.now();
  const menuCol = menu ? deck.findIndex((c) => c.id === menu.colId) : -1;
  const menuDef = menu ? columns.findIndex((c) => c.id === menu.colId) : -1;

  // The global answer shortcut must open the thread using the latest App state.
  const latestEvent = Math.max(threadEvents.at(-1)?.id ?? 0, threadTaskInfo?.last_event?.id ?? 0);
  const postActions = useRef({ openThread, threadTask, latestEvent });
  useEffect(() => {
    const openAnswer = (event: Event) => {
      const taskId = (event as CustomEvent).detail?.taskId;
      if (typeof taskId !== 'string') return;
      const box = [...document.querySelectorAll<HTMLElement>('[data-answer-task]')].find(el => el.dataset.answerTask === taskId);
      if (box) box.querySelector<HTMLElement>(deskInputSelector)?.focus();
      else postActions.current.openThread(taskId);
    };
    // A live response can beat the POST receipt. Pair each attempt by object identity.
    const starts = new WeakMap<object, number>();
    const started = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.taskId === postActions.current.threadTask) starts.set(detail, postActions.current.latestEvent);
    };
    const answered = (event: Event) => {
      const taskId = (event as CustomEvent).detail?.taskId;
      if (typeof taskId === 'string' && taskId === postActions.current.threadTask)
        postActions.current.openThread(taskId, { focus: false, answerAfter: starts.get((event as CustomEvent).detail) });
    };
    window.addEventListener(ANSWER_COMPOSE, openAnswer);
    window.addEventListener(ANSWER_START, started);
    window.addEventListener(ANSWER_SENT, answered);
    return () => {
      window.removeEventListener(ANSWER_COMPOSE, openAnswer);
      window.removeEventListener(ANSWER_START, started);
      window.removeEventListener(ANSWER_SENT, answered);
    };
  }, []);

  postActions.current = { openThread, threadTask, latestEvent };
  const threadActions = useRef<ThreadPostActions>(null!);
  threadActions.current = {
    select: p => { const k = deck.findIndex(c => c.id === THREAD); if (k >= 0) setActive(k); select(THREAD, p.id); },
    toggle: p => toggleExpanded(p.id),
    allow: p => { const a = approvalFor(p); if (a) allow(a); },
    deny: p => { const a = approvalFor(p); if (a) beginDeny(a); },
    reference: togglePostReference,
    pick: p => togglePick(p.taskId, p.event.id),
    cutNote: (p, control) => { void cutNote(p, control); },
    attach: p => {
      const task = hub.tasks.get(p.taskId);
      const text = p.event.payload.text;
      if (task?.kind !== 'note' || typeof text !== 'string') return;
      setNoteAttachment({ title: task.title, text });
      openDrawer();
    },
    subagent: openSubagent,
  };

  // Per feed column, what it shows of the tasks, approvals and the rest; kept the same object while
  // that part is unchanged, so a hub update or a move between columns redraws only the columns it touches.
  const lastCtx = useRef(new Map<string, ColumnCtx>());
  const columnCtx = useMemo(() => {
    const out = new Map<string, ColumnCtx>();
    for (const col of deck) {
      if (col.def?.channelId) continue;
      const c: ColumnCtx = { tasks: new Map(), models: new Map(), approvals: new Map(), questions: new Map(), working: new Set(), drafts: new Set() };
      const addTask = (id: string) => { const t = hub.tasks.get(id); if (t) c.tasks.set(id, t); };
      for (const id of col.def?.filter.taskIds ?? []) addTask(id);
      for (const p of col.posts) {
        addTask(p.taskId);
        const m = models.get(p.taskId)?.model;
        if (m) c.models.set(p.taskId, m);
        if (p.kind === 'approval') { const k = p.event.payload.approvalId, a = hub.approvals.get(k); if (a) c.approvals.set(k, a); }
        if (p.kind === 'question') { const k = p.event.payload.questionId, q = hub.questions.get(k); if (q) c.questions.set(k, q); }
        if (working.has(p.id)) c.working.add(p.id);
        if (draftPosts.has(`${col.id}:${p.id}`)) c.drafts.add(p.id);
      }
      const old = lastCtx.current.get(col.id);
      out.set(col.id, old && sameCtx(old, c) ? old : c);
    }
    lastCtx.current = out;
    return out;
  }, [deck, hub.tasks, models, hub.approvals, hub.questions, working, draftPosts]);
  /** Opens a column's ⋯ menu under its button; on a phone the same button closes it again. */
  const openMenu = (colId: string, button: HTMLButtonElement) => {
    const r = button.getBoundingClientRect();
    setMenu((m) => phone && m?.colId === colId ? null : { colId, x: r.right, y: r.bottom, trigger: phone ? button : undefined });
  };
  // Column handlers go through the latest state, like the posts' (a memoized column keeps old closures).
  const columnActions = useRef<ColumnActions>(null!);
  columnActions.current = {
    press: (colId) => { press(); setActive(deck.findIndex((c) => c.id === colId)); setQueueActive(false); },
    select: (colId, postId) => { const k = deck.findIndex((c) => c.id === colId); if (k >= 0) setActive(k); select(colId, postId); },
    toggle: (postId) => toggleExpanded(postId),
    allow: (p) => { const a = approvalFor(p); if (a) allow(a); },
    deny: (p) => { const a = approvalFor(p); if (a) beginDeny(a); },
    openThread: (taskId, from, post) => openThread(taskId, post == null ? { from } : { from, post }),
    renaming: (colId, on) => setRenaming(on && editable ? colId : null),
    rename: (colId, title) => setColumns((cs) => cs.map((c) => (c.id === colId ? { ...c, title } : c))),
    menu: openMenu,
    scroll: (colId, el) => onFeedScroll(colId, el),
    showNewest: (colId) => showNewest(colId),
    older: (colId) => loadEarlierColumn(colId),
    resize: (colId, px) => setWidth(colId, px),
  };

  const searchNote = [...new Set(sources.flatMap(s => s.shared && s.shared.state !== 'ready' ? sharedProblem(s) ?? [] : []))].join(' · ') || undefined;
  const threadIdx = deck.findIndex((c) => c.id === THREAD);
  const searchIdx = deck.findIndex((c) => c.id === SEARCH);
  const togglePermissions = threadTaskView && !threadTaskView.shared && threadTaskView.source !== 'external' && threadTaskView.kind !== 'note'
    ? () => {
        if (permissionContext) permissionLeave.current(() => {});
        else setPermissionContext({taskId: threadTaskView.id, opening: crypto.randomUUID()});
      } : undefined;
  const [managing, setManaging] = useState<SharedManaging>();
  const stopManaging = useCallback(() => setManaging(undefined), []);
  /** The menu of a shared thread or project offers what this member may do there. */
  const sharedActions = () => {
    const task = menu?.colId === THREAD ? threadTaskView : undefined;
    const project = task?.shared ? task.project_id : menu?.colId.startsWith('v:p:') ? menu.colId.slice(4) : undefined;
    if (!project || !projectsById.get(project)?.shared) return undefined;
    const item = (label: string, next: SharedManaging) => <button className="item" role="menuitem" onClick={() => { setMenu(null); setManaging(next); }}>{label}</button>;
    return <>
      {task?.shared?.actions.includes('access') && item('공개 범위 변경', { kind: 'access', task: task.id })}
      {task?.shared?.access && item('포크', { kind: 'fork', task: task.id })}
      {item('멤버 및 권한', { kind: 'members', project })}
    </>;
  };
  /** The last change a request of this thread made to the project's files. */
  const sharedChange = threadTaskView?.shared && threadEvents.findLast(e => e.kind === 'tool')?.id;
  const toggleThreadCode = () => {
    setAttachmentImage(null);
    if (codeVisible) { closeFilePane(); return; }
    if (!threadTask) return;
    if (drawerOverlays) setDrawer(false);
    setActive(threadSlot(threadAfter));
    openCode(threadTask);
  };
  const searchCovered = !!attachmentImage || codeVisible || referencesVisible || subagentsVisible || (activeCol?.id === THREAD && (!floatThread || paneCover));
  /** One deck column; the thread is drawn outside the deck when it floats. */
  const renderColumn = (col: DeckColumn, i: number) => {
    const isThread = col.id === THREAD;
    if (col.def?.channelId) return <ChannelColumn key={col.id} def={col.def} channel={hub.channels.get(col.def.channelId)}
      active={i === activeIdx} keyboardEnabled={!queueActive && !menu && !help && !drawerOverlays} width={widthOf(col.id)} synced={hub.synced + (hub.sourceSynced.get('') ?? 0)} onEntry={hub.onChannelEntry}
      onPress={() => { setActive(i); setQueueActive(false); }} onResize={(px) => setWidth(col.id, px)} onManage={() => setChannelsOpen(true)}
      onClose={() => phone ? setPhoneChannel(null) : deleteColumn(col.id)} onError={setToast} onRead={() => {}}
      chat={{ projects: hub.projects.filter(p=>!splitId(p.id)[0]), tasks: hub.tasks, approvals: hub.approvals, questions: hub.questions, onEvent: hub.onEvent,
        onOpenTask: (taskId) => openThread(taskId, { from: col.id }), onApproval: (approval, yes) => yes ? allow(approval) : beginDeny(approval) }}
      onEdge={edgeColumn} onRecent={goRecent} onBack={phone ? () => setPhoneChannel(null) : undefined} />;
    if (!isThread) {
      const f = feeds.get(col.id);
      const cursor = col.def?.byTask && f ? feedCursor(f) : undefined;
      return (
        <FeedColumn key={col.id} col={col} active={i === activeIdx} selected={i === activeIdx ? selection[col.id] : undefined}
          width={widthOf(col.id)} ctx={columnCtx.get(col.id)!} projects={projectsById} flash={flash} expanded={expanded}
          tick={tick} unseen={unseen[col.id] ?? 0} phone={phone} menuOpen={menu?.colId === col.id} more={!!f?.more} loading={!!f?.loading} renaming={renaming === col.id}
          total={f?.total && (col.def?.byTask ? f.total.tasks : f.total.posts)}
          pageCursor={col.def?.byTask && cursor ? `${cursor.id}:${cursor.edited_at ?? cursor.ts}` : undefined}
          pageGeneration={col.def?.byTask ? f?.token : undefined}
          olderPage={col.def?.byTask ? f?.olderPage : undefined}
          empty={col.posts.length ? '' : col.id === SEARCH && !searching ? '검색어나 #project: 같은 필터를 입력하세요.' : hub.events.length === 0
            ? <>첫 작업을 시작하세요. <button className="btn" onClick={openDrawer}>새 작업</button> <kbd>i</kbd></> : f?.loading ? '불러오는 중…' : '조건에 맞는 글이 없습니다.'}
          head={col.id === SEARCH ? (
            <SearchHead value={search ?? ''} onChange={setSearch} inputRef={searchRef} projects={hub.projects}
              tasks={taskList} count={f?.total ? `${col.posts.length} / ${Math.max(f.total.posts, col.posts.length)}` : `${col.posts.length}${f?.more ? '+' : ''}`}
              unknown={parsedSearch.unknown} note={searchNote} onDone={searchResults} onClose={closeSearch} onSave={phone ? undefined : saveSearch} />
          ) : undefined}
          onError={setToast} act={columnActions} />
      );
    }
    return (
      <ThreadFrame key={col.id} data-col={col.id} data-task={threadTask} className={`thread${permissionContext?.taskId===threadTask?' permission-open':''}`}
        focused={i === activeIdx} width={widthOf(col.id)} accent={threadTaskView && taskColor(threadTaskView.id)}
        onMouseDown={() => { press(); setActive(i); setQueueActive(false); }}>
        <ThreadHead filter={
          <div className="thread-filter" role="group" aria-label="스레드 내용 필터">
            <Select aria-label="스레드 내용" value={threadFilter} onValueChange={value=>changeThreadFilter(value as ThreadFilter)} title="' 다음 필터 · Shift+' 이전 필터">
              {THREAD_FILTERS.map(filter=><option key={filter.value} value={filter.value}>{filter.label}</option>)}
            </Select>
            {
              threadFilter !== 'all' && <span role="status" title="불러온 대화 기준">{visibleThreadPosts.length}/{threadPosts.length}</span>
            }
          </div>
        } phone={phone} menuOpen={menu?.colId === col.id} accountMenuSlot={accountMenuSlot} onCloseMenu={()=>setMenu(null)} task={threadTaskView} project={threadTaskView && projectsById.get(threadTaskView.project_id)} projects={hub.projects}
          onMoved={() => { if (threadTaskView) void hub.refresh(true, splitId(threadTaskView.id)[0]).catch(e => setToast(String(e))); }}
          model={threadTask ? models.get(threadTask)?.model : undefined} defaultEffort={threadTask ? models.get(threadTask)?.effort : undefined} events={threadEvents} now={now} draft={!!threadTask && drafts.has(threadTask)}
          onClose={closeThread}
          handoff={handoff ? (handoff.open ? 'open' : 'kept') : null} onHandoff={() => threadTask && toggleHandoff(threadTask)}
          references={canRead ? { open: referencesVisible, count: references.ids.length+(references.files?.length??0) } : undefined}
          onReferences={toggleReferences}
          subagents={threadTaskView && subagentsShown ? { open: subagentsVisible,
            running: subagents.length ? subagents.filter(s => isCommand(s) ? isCurrentCommand(s) : isActive(s)).length : backgroundRunningCount(threadTaskView.background) } : undefined}
          onSubagents={toggleSubagents}
          permissionOpen={permissionContext?.taskId===threadTask} onPermissions={phone ? undefined : togglePermissions}
          codeOpen={codeTask===threadTask} onCode={phone ? undefined : toggleThreadCode}
          onMenu={button => openMenu(col.id, button)} onNotice={setToast} onRenamed={hub.updateTaskTitle} />
        <ThreadFeed ref={threadFeedRef} tabIndex={-1}
          onPointerDown={() => { threadInteracted.current = true; }}
          onTouchStart={e => { threadInteracted.current = true; touchStartY.current = e.touches[0]?.clientY ?? null; }}
          onTouchMove={e => {
            if (touchStartY.current != null && e.touches.length === 1 && e.currentTarget.scrollTop <= 0 && e.touches[0].clientY - touchStartY.current > 12) {
              touchStartY.current = null;
              previousFilteredPage();
            }
          }}
          onWheel={e => {
            threadInteracted.current = true;
            if (e.deltaY > 0) stopFilteredSearch();
            if (e.deltaY < 0 && !e.ctrlKey && e.currentTarget.scrollTop <= 80) previousFilteredPage();
          }}
          onScroll={(e) => {
            const f = e.currentTarget;
            if (f.scrollTop > lastThreadScroll.current && f.scrollTop > 80) stopFilteredSearch();
            const movedUp = f.scrollTop < lastThreadScroll.current;
            lastThreadScroll.current = f.scrollTop;
            threadAtBottom.current = atThreadBottom(f);
            if (movedUp && f.scrollTop < 80) previousFilteredPage();
            if (threadInteracted.current && threadFocus == null && selection[THREAD] == null) selectReadingPost();
            if (threadFilter === 'all' && f.scrollTop < 80 && !threadAtBottom.current && threadLoaded && threadMore && !threadLoadingEarlier
              && f.querySelector('.thread-content > article')?.getAttribute('data-post') === String(visibleThreadPosts[0]?.id)) loadEarlierThread();
          }}>
          <div className={threadIsNote ? 'thread-content' : 'thread-content conversation'}>
            {!threadIsNote && threadFilter === 'all' && <ThreadPrompt key={threadTask} onJump={id => {
              readerSelection.current = id;
              setActive(i);
              select(THREAD, id);
            }} />}
            {threadMore && (
              <div className="older-posts">
                <button disabled={threadLoadingEarlier} onClick={threadFilter === 'all' ? loadEarlierThread : () => previousFilteredPage()}>
                  {threadLoadingEarlier ? '불러오는 중…' : <><ArrowUp /> 이전 기록 더 보기</>}
                </button>
              </div>
            )}
            <ThreadPosts key={`${threadTask}:${threadFilter}`} col={col} ctx={columnCtx.get(col.id)!} feed={threadFeedRef} atBottom={followThread ? threadAtBottom : undefined}
              cuttingNoteId={cuttingNoteId} noteOrder={threadIsNote} unsettled={!!messageWindow?.newer}
              target={selection[THREAD] ?? threadFocus ?? (!threadInteracted.current ? visibleThreadPosts.at(-1)?.id : undefined)}
              onPostsMounted={tryFocusQuestion}
              selected={i === activeIdx ? selection[col.id] : undefined} flash={flash} expanded={expanded}
              picked={handoff?.open ? handoff.picked : undefined} referenced={canPinPosts ? referencedIds : undefined}
              taskId={threadTask} actions={threadActions} onError={setToast} subagents={subagentsByPost} />
            {messageWindow && <div className="older-posts">
              {messageWindow.newer && <button disabled={messageNavigation.state.status === 'loading' || messageNavigation.state.status === 'ready' && messageNavigation.state.paging !== null}
                onClick={() => { void messageNavigation.page('newer'); }}>다음 기록 더 보기</button>}
              <button onClick={() => openThread(messageWindow.taskId)}>최신으로</button>
            </div>}
            {col.posts.length === 0 && (
              <p className="empty">{threadLoaded && threadFilter !== 'all' ? '불러온 대화에 조건에 맞는 글이 없습니다.' : threadLoaded && !threadMore && !threadLoadingEarlier ? threadTaskView?.shared?.failed ? '아직 글을 불러오지 못했습니다.' : '글이 없습니다.' : '불러오는 중…'}</p>
            )}
          </div>
        </ThreadFeed>
        {threadTaskView && (threadTaskView.kind === 'note' ? (
          <NoteReply key={threadTaskView.id} task={threadTaskView} inputRef={replyRef} onError={setToast} onSend={onThreadSend} onEscape={leaveReply} onBeforeResize={beforeReplyResize} />
        ) : handoff?.open && threadTaskView.source !== 'external' ? (
          <HandoffPanel key={threadTaskView.id} task={threadTaskView} state={handoff} model={models.get(threadTaskView.id)?.model} events={threadEvents}
            onError={setToast} onDone={(message, taskId) => { setToast(message); if (taskId) { if (detached) void windows!.openMain({ taskId }).catch(fail); else openThread(taskId); } }} />
        ) : threadTaskView.shared ? (
          <SharedReplyBox key={threadTaskView.id} stopShortcutActive={i === activeIdx && !queueActive && !menu && !help && !paneExpanded} task={threadTaskView} inputRef={replyRef} onNotice={setToast} onSend={onThreadSend} onEscape={leaveReply} onBeforeResize={beforeReplyResize} />
        ) : (
          <ReplyBox key={threadTaskView.id} stopShortcutActive={i === activeIdx && !queueActive && !menu && !help && !paneExpanded} task={threadTaskView} projects={ownProjects} tasks={ownTasks} inputRef={replyRef} onError={setToast} onSend={onThreadSend} onEscape={leaveReply} onBeforeResize={beforeReplyResize} />
        ))}
        {permissionContext?.taskId===threadTask&&threadTaskView&&<PermissionPanel key={permissionContext.opening} task={threadTaskView}
          approvalId={permissionContext.approvalId} approval={permissionContext.approvalId?hub.approvals.get(permissionContext.approvalId):undefined}
          onClose={()=>setPermissionContext(undefined)} onAllowOnly={()=>{const a=permissionContext.approvalId&&hub.approvals.get(permissionContext.approvalId);return a?resolveApproval(a,true):Promise.reject(new Error('승인 요청이 이미 종료됐습니다'))}} unsaved={permissionUnsaved} register={leave=>{permissionLeave.current=leave}}/>}
        <ResizeHandle width={widthOf(col.id)} onResize={(px) => setWidth(col.id, px)} />
      </ThreadFrame>
    );
  };

  /** Puts a quote after the draft of a thread, whose own text stays as it is; throws when it could not stay a quote there. */
  const quoteIntoDraft = (id: string, quote: string) => {
    const key = 'reply:' + id, draft = getDraft<{ text: string; pick?: string | null }>(key), before = draft?.text ?? '';
    const quoted = quoteAfter(before, quote);
    if (quoted === undefined) throw new Error('입력란의 초안에 닫히지 않은 HTML, 수식이나 코드가 있어 안전하게 인용할 수 없습니다. 초안을 고친 뒤 다시 인용하세요.');
    const text = quoted + '\n';
    // The line and the takeover of a shared reply stay with it.
    if (hub.tasks.get(id)?.shared) changeSharedDraft(id, { text }); else setSharedDraft(key, { text, pick: draft?.pick ?? null }, { taskId: id, empty: false });
    return { caret: text.length, closed: !!before && quoted !== `${before}\n\n${quote}` };
  };
  const showDraft = (id: string, caret: number) => {
    openThread(id);
    // The code view may cover the reply box of a shared thread.
    if (id === threadTask && codeRequest && 'shared' in codeRequest) { if (documentOverlay) closeCode(); if (paneExpanded) setExpandedPane(null); }
    requestAnimationFrame(() => { const input = replyRef.current; input?.focus(); input?.setSelectionRange(caret, caret); });
  };

  return (
    <RequestTasks value={hub.tasks}><RequestGrantOpener value={setGrantApprovalId}><AttachmentImageContext value={(image,fullscreen=false) => setAttachmentImage({image,fullscreen})}><div className={detached ? 'app detached-thread' : 'app'}>
      <SelectionActions canSelect={id=>{const task=hub.tasks.get(id);return !!task&&task.source!=='external'&&task.kind!=='note'&&!handoff?.open;}} title={id=>hub.tasks.get(id)?.title??'작업'}
        shared={id=>{const task=hub.tasks.get(id);return task?.shared?task:undefined;}} onNotice={setToast}
        onSend={async(id,text)=>sendCode(id,text)} onQuote={(id,quote)=>{
          const {caret,closed}=quoteIntoDraft(id,quote);
          showDraft(id,caret);
          setToast('해당 스레드의 메시지 초안에 인용했습니다.'+(closed?' '+QUOTE_CLOSED:''));
        }} onWrite={(id,{text,caret})=>{
          changeSharedDraft(id,{text});
          showDraft(id,caret);
          setToast('쓰기를 요청하는 템플릿이라 보내지 않고 입력란에 넣었습니다. 권한을 확인하고 전송하세요.');
        }}/>

      {!detached && <header className="topbar">
        <div className="brand">
          <button type="button" className="icon-btn brand-refresh" title="앱 새로고침" aria-label="앱 새로고침" onClick={() => window.location.reload()}
            onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); }}>
            <img className="logo" src="/favicon.png?v=sage-20261103" alt="" />
          </button>
          <span className="word">Agent Desk</span>
        </div>
        <span className="conns">
          <span className={`conn${hub.connected ? ' on' : ''}`} title={hub.connected ? '허브 연결됨' : '허브 연결 끊김'} />
          <span className={`conn${hub.connected && runnerOk ? ' on' : ''}`}
            title={!hub.connected ? '러너: 허브 연결이 끊겨 알 수 없음' : runnerOk ? '러너 연결됨' : '러너 연결 끊김'} />
        </span>
        {!phone && (
          <nav className="views" aria-label="뷰">
            {VIEWS.map((v) => {
              const Icon = VIEW_ICON[v.id];
              return <button key={v.id} aria-pressed={view === v.id} title={`${v.title} (${v.key})`}
                aria-label={`${v.label} (${v.key})`} aria-keyshortcuts={v.key} onClick={() => switchView(v.id)}>
                <Icon aria-hidden="true" /><span>{v.label}</span>
              </button>;
            })}
          </nav>
        )}
        <nav className="attn" aria-label="주의가 필요한 작업">
          <Chip kind="wait" n={visibleQueue.length} disabled={!queue.length}
            detail={queue.length > visibleQueue.length ? `다른 위치 ${queue.length - visibleQueue.length}개` : undefined} label="응답 대기" hint="a"
            title="응답 대기열 키보드 모드 켜기 / 끄기 (a)" onMouseDown={e => { if (queueActive) e.preventDefault(); }} onClick={openResponseQueue} />
          <Chip kind="run" n={counts.running} label="실행 중" title="실행 중인 작업을 차례로 보기" onClick={() => jumpTo('running')} />
          <Chip kind="stall" n={counts.stalled} label="멈춤" title="3분 넘게 응답이 없는 실행 중 작업을 차례로 보기" onClick={() => jumpTo('stalled')} />
          <Chip kind="draft" n={visibleDrafts.length} label="작성 중" title="전송하지 않은 메시지가 있는 스레드를 차례로 열기" onClick={jumpDraft} />
          <Chip kind="err" n={counts.error} label="오류" title="오류 난 작업을 차례로 보기" onClick={() => jumpTo('error')} />
        </nav>
        <div className="top-actions">
          <button className="btn primary" title="새 작업 (i)" aria-label="새 작업" onClick={() => (drawer ? setDrawer(false) : openDrawer())}>
            <SquarePen />
          </button>
          <button className="btn" aria-pressed={notifyState === 'on'} aria-label="알림"
            title={notifyState === 'on' ? '알림 켜짐: 데스크를 보고 있지 않을 때 승인 요청·질문·작업 끝남·오류를 OS 알림으로 (누르면 끄기)'
              : notifyState === 'blocked' ? '알림이 차단되어 있습니다. 브라우저나 시스템 설정에서 이 사이트의 알림을 허용하세요'
              : notifyState === 'unsupported' ? '이 화면에서는 알림을 쓸 수 없습니다 (데스크톱 앱이나 PC 브라우저에서 사용)'
              : '알림 켜기: 데스크를 보고 있지 않을 때 승인 요청·질문·작업 끝남·오류를 OS 알림으로'}
            onClick={() => {
              if (notifyState === 'unsupported') { setToast('이 화면에서는 알림을 쓸 수 없습니다. 데스크톱 앱이나 PC 브라우저에서 켜 주세요.'); return; }
              void setNotify(notifyState !== 'on').then((s) => {
                if (s === 'blocked') setToast('알림이 차단되어 있습니다. 브라우저나 시스템 설정에서 허용해 주세요.');
                else if (s === 'off' && notifyState !== 'on') setToast(window.__AGENT_DESK_APP__
                  ? 'macOS가 알림을 허용하지 않았습니다. 시스템 설정 > 알림 > Agent Desk에서 허용한 뒤 다시 켜 주세요.' : '알림을 허용하지 않아 켜지 않았습니다.');
                else setToast(s === 'on' ? '알림을 켰습니다.' : '알림을 껐습니다.');
              });
            }}>
            {notifyState === 'on' ? <Bell /> : <BellOff />}</button>
          <ThemeToggle />
          <button className="btn" title="검색 (/)" aria-label="검색 열기" aria-expanded={search != null} onClick={openSearch}><Search /></button>
          <button className="btn location-filter" aria-pressed={!!locationFilter} title={`실행 위치 필터${locationFilter ? ' (필터 적용 중)' : ''}`} aria-label="실행 위치 필터"
            aria-haspopup="dialog" aria-expanded={workspaceOpen} onClick={() => setWorkspaceOpen(true)}><Network /></button>
          {!workspaceId && <button className="btn" title="스킬 관리: #스킬이름으로 메시지에 적용" aria-label="스킬" aria-haspopup="dialog" onClick={() => setSkillsOpen(true)}><Puzzle /></button>}
          <UpdateSettingsButton available={newVersion} open={settingsOpen} onOpen={() => setSettingsOpen(true)} />
          {hub.local && <button className="btn" title="다른 기기 연결: 접속 요청, 연결한 기기, QR 코드" aria-label="다른 기기 연결" onClick={() => setAccessOpen(true)}><Smartphone /></button>}
          <button className="btn help-btn" title="단축키 (?)" aria-label="단축키" onClick={() => setHelp(true)}><Keyboard /></button>
        </div>
      </header>}

      {!hub.connected && <div className="runner-warn" role="alert">허브 연결이 끊겼습니다. 최신 상태를 확인할 수 없습니다. 네트워크와 허브 실행 상태를 확인해 주세요. 연결을 자동으로 다시 시도합니다.</div>}
      {hub.connected && hub.runnerConnected === false && (
        <div className="runner-warn" role="alert">{hub.runnerProblem ? runnerGuidance[hub.runnerProblem] : '러너 연결이 끊겼습니다. 실행 중인 세션 상태를 확인할 수 없습니다.'} <button className="link" onClick={() => setSettingsOpen(true)}>설정 열기</button></div>
      )}

      <div className="app-body">
      {!detached && <ApprovalQueue onError={setToast} items={queue} visibleCount={visibleQueue.length} tasks={hub.tasks} queueActive={queueActive} locationLabel={queueLocationLabel}
        decisionStates={queueDecisionStates} onAllow={a => allow(a, true)} onDeny={a => beginDeny(a, true)}
        onOpen={openQueueItem} onFocus={setQueueActive} />}

      <div className={`workspace${detached && search == null && !(attachmentImage || referencesVisible || codeVisible || subagentsVisible) ? ' thread-only' : ''}${overlayReading?' document-overlay':''}`} ref={workspaceRef}>
        {!hub.removalsReady && <p className="empty" role="status">삭제 처리 상태를 확인하고 있습니다…</p>}
        {drawer && (
          <ComposeDrawer sharedProjects={hub.local?<SharedProjects active drawer/>:null} projects={hub.projects} tasks={taskList} availableSources={hub.availableSources} inputRef={composeRef}
            onNotice={setToast} onSharedSent={id => { setToast('보냈습니다.'); setDrawer(false); openWhenReady(id); }}
            noteAttachment={noteAttachment}
            onClearNoteAttachment={(attachment) => setNoteAttachment(current => current === attachment ? undefined : current)}
            onClose={() => setDrawer(false)}
            onSent={(task) => {
              setToast(task.kind === 'note' ? '메모 작업을 저장했습니다.' : '보냈습니다.');
              void hub.refresh();
              // The drawer has done its job; the thread opens beside the column that shows everything.
              setDrawer(false);
              openThread(task.id, { from: columns.find((c) => !c.channelId && isAllFilter(c.filter))?.id });
            }} />
        )}
        <div className="deck-space" inert={drawerOverlays && !attachmentImage}>
        {attachmentImage && <AttachmentImagePane key={attachmentImage.image.id} image={attachmentImage.image} fullscreen={attachmentImage.fullscreen || phone} onClose={() => setAttachmentImage(null)} />}
        {canRead && threadTaskView && (referencesVisible || (referenceTask === threadTask && (references.ids.length > 0 || !!references.files?.length))) && <ThreadReferences navigation={referenceNavigation} key={threadTaskView.id} task={threadTaskView}
          visible={referencesVisible} expanded={paneExpanded && referencesVisible}
          onExpand={canReference ? togglePaneSize : undefined}
          ids={references.ids} files={references.files} order={references.order} fileFocus={references.fileFocus} onMove={references.move} onResolveFile={references.resolveFile}
          onRemoveFile={references.removeFile} events={threadEvents} reload={hub.synced} onRemove={references.toggle} onClear={references.clear}
          onClose={closeFilePane} onReveal={(id) => {
            setExpandedPane(null);
            if (documentOverlay) references.show(false);
            openThread(threadTaskView.id, { post: id });
          }} onError={setToast} />}
        {codeVisible && codeTask && codeRequest && <CodePanelBoundary key={codeTask} onClose={closeFilePane}>
          {'shared' in codeRequest ? threadTaskView?.shared && <DeferredSharedCodePanel key={codeRequest.id} task={threadTaskView} request={codeRequest} changed={sharedChange}
            expanded={paneExpanded} onExpand={canReference ? togglePaneSize : undefined} onClose={closeFilePane}
            onReply={() => { if (documentOverlay) closeCode(); if (paneExpanded) setExpandedPane(null); requestAnimationFrame(() => replyRef.current?.focus()); }} />
          : <DeferredCodePanel expanded={paneExpanded} onExpand={canReference ? togglePaneSize : undefined} key={`${codeTask}:${codeRequest.id}`} taskId={codeTask} opening={codeRequest} title={hub.tasks.get(codeTask)?.title??'작업'} onClose={closeFilePane}
            onDocument={href=>{closeCode();references.addFile(codeTask,href);}}
            onSend={async text=>{onThreadSend();return sendCode(codeTask,text);}} onNotice={setToast}
            onQuote={threadTaskView && threadTaskView.source!=='external' && threadTaskView.kind!=='note' && !handoff?.open ? quote=>{
              const {caret,closed}=quoteIntoDraft(codeTask,quote);
              if(closed)setToast(QUOTE_CLOSED);
              if(documentOverlay)closeCode();
              if(paneExpanded)setExpandedPane(null);
              requestAnimationFrame(()=>{const input=replyRef.current;input?.focus();input?.setSelectionRange(caret,caret);});
            }:undefined} />}
        </CodePanelBoundary>}
        {subagentsVisible && threadTaskView && <SubagentPanel expanded={paneExpanded} onExpand={togglePaneSize} key={threadTaskView.id} task={threadTaskView} subagents={subagents} reload={subagentReload}
          projectColor={taskColor(threadTaskView.id)} reveal={subagentReveal} keys={subagentKeys} onClose={closeSubagents} onError={setToast} />}
        <ColumnDeck inactive={!!attachmentImage || referencesVisible || codeVisible || subagentsVisible} phone={phone} elementRef={deckRef}>
          {deck.map((col, i) => (col.id === SEARCH || (floatThread && col.id === THREAD) ? null : renderColumn(col, i)))}
          {!detached && hub.local && view==='project' && !locationFilter && <SharedProjects active/>}
          {!detached && !phone && editable && (
            <button className="add-col" title="컬럼 추가 (c)" onClick={() => setColumnDialog({})}>
              <Plus aria-label="컬럼 추가" /><kbd>c</kbd>
            </button>
          )}
          {!detached && olderCols > 0 && (
            <button className="add-col more-tasks" title={`더 이전 ${view === 'project' ? '프로젝트' : '작업'} 보기 (마지막 컬럼에서 l)`} onClick={() => showOlder()}>
              <ArrowRight aria-hidden />이전 {view === 'project' ? '프로젝트' : '작업'}<small>{Math.min(VIEW_MAX, olderCols)}개 더 · 남은 {olderCols}개</small>
            </button>
          )}
        </ColumnDeck>
        {searchIdx >= 0 && <aside className="search-float" aria-label="검색" aria-hidden={searchCovered} inert={searchCovered}
          style={{ width: widthOf(SEARCH),flexDirection:'column' }}>
          {hub.local&&<div className="library-tabs">{(['live','archive','backup'] as const).map(mode=>
            <button key={mode} className="btn" aria-pressed={libraryMode===mode} onClick={()=>{setLibraryMode(mode);if(mode==='live')requestAnimationFrame(()=>searchRef.current?.focus());}}>
            {{live:'대화',archive:'보관 문서',backup:'백업'}[mode]}</button>)}</div>}
          {libraryMode==='live'||!hub.local?renderColumn(deck[searchIdx],searchIdx):<LibraryResults key={libraryMode==='backup'?libraryMode+backupId:libraryMode} copy={libraryMode==='backup'?backupId:''} mode={libraryMode} close={()=>closeSearch()}/>}</aside>}
        </div>
        {floatThread && threadIdx >= 0 && (
          // Covering the whole workspace, the thread steps aside (keeping its place) while the focus is in the deck.
          <div inert={drawerOverlays || overlayReading} className={`thread-split${paneCover ? ` cover${activeCol?.id === THREAD ? '' : ' away'}` : ''}`}
            style={paneCover ? undefined : { flexBasis: paneWidth }}>
            {!paneCover && (!detached || referencesVisible || codeVisible || subagentsVisible) && <SplitHandle split={split} onResize={resizeSplit} />}
            {renderColumn(deck[threadIdx], threadIdx)}
          </div>
        )}

      </div>

      {toast && <div key={toast.at} className="toast" role="status">{toast.text}</div>}
      </div>
      <FileAppPickerHost />
      {!detached && hub.local && !accessOpen && hub.access && <AccessRequests requests={hub.access.requests} onError={setToast} />}

      {menu && menuCol >= 0 && (
        <ColumnMenu trigger={menu.trigger} onRequestGrants={menu.colId===THREAD&&threadTaskView&&!threadTaskView.shared&&threadTaskView.kind!=='note'?()=>{
          setMenu(null);setGrantListTask(threadTaskView.id);
        }:undefined} phone={phone} sharedActions={sharedActions()} mobileThreadActions={phone && menu.colId === THREAD ? <>
          {togglePermissions && <button className="item" role="menuitem" onClick={() => { setMenu(null); togglePermissions(); }}>권한 규칙 관리</button>}
          <button className="item" role="menuitem" onClick={() => { setMenu(null); toggleThreadCode(); }}>코드뷰</button>
        </> : undefined} accountMenuRef={setAccountMenuSlot} x={menu.x} y={menu.y} width={widthOf(menu.colId)} thread={menu.colId === THREAD}
          fixed={!editable} reorderable={reorderable}
          sort={editable || !reorderable ? undefined : typeof viewOrder[view] === 'string' ? viewOrder[view] as ViewSort : null}
          autoOrder={!editable && reorderable && AUTO_ORDER[view] ? { label: AUTO_ORDER[view]!, on: viewOrder[view] === undefined } : undefined}
          onSort={(k) => { sortColumns(k); setMenu(null); }}
          onRenameProject={menu.colId.startsWith('v:p:') && !projectsById.get(menu.colId.slice(4))?.shared ? () => { setRenamingProject(menu.colId.slice(4)); setMenu(null); } : undefined}
          onRename={menuDef >= 0 && editable ? () => { setRenaming(menu.colId); setMenu(null); } : undefined}
          addTo={menu.colId === THREAD && threadTask ? custom.filter((c) => c.filter.taskIds?.length && !c.filter.taskIds.includes(threadTask)).map((c) => ({ ...c, title: titleOf(c) })) : []}
          onAddTo={(colId) => { if (threadTask) addToColumn(colId, threadTask); setMenu(null); }}
          onPin={() => { if (threadTask) pinTask(threadTask); setMenu(null); }}
          onDetach={menu.colId === THREAD ? detachThread : undefined}
          floating={floatThread} onFloat={phone || detached ? undefined : () => { changeThreadLayout(!floatPref); setMenu(null); }}
          byTask={menu.colId === phoneFeed.id ? !!phoneFeed.byTask : menuDef >= 0 && !columns[menuDef].channelId ? !!columns[menuDef].byTask : undefined}
          onByTask={() => { toggleByTask(menu.colId); menu.trigger?.focus({ preventScroll: true }); setMenu(null); }}
          onSplit={() => { splitColumn(menu.colId); setMenu(null); }}
          canLeft={menuDef > 0} canRight={menuDef >= 0 && menuDef < columns.length - 1} onClose={() => setMenu(null)}
          onWidth={(px) => setWidth(menu.colId, px)}
          onEdit={() => { if (menu.colId === SEARCH) openSearch(); else setColumnDialog({ column: deck[menuCol].def }); setMenu(null); }}
          onMove={(dir) => { moveColumn(menuCol, dir); setMenu(null); }}
          onDelete={() => { if (menu.colId === THREAD) closeThread(); else deleteColumn(menu.colId); setMenu(null); }}
          remove={removable(menu.colId)} onRemoved={() => setMenu(null)} />
      )}
      {managing && <SharedManage key={JSON.stringify(managing)} managing={managing} projects={hub.projects} tasks={hub.tasks} onClose={stopManaging}
        onForked={id => { stopManaging(); setToast('포크를 만들었습니다.'); openWhenReady(id); }} />}
      {renamingProject && hub.projects.some(p => p.id === renamingProject) && <ProjectRenameDialog
        key={renamingProject} project={hub.projects.find(p => p.id === renamingProject)!}
        onClose={() => setRenamingProject(null)} onRenamed={hub.updateProject} onNotice={setToast} />}
      {grantApproval?.input?.request_pair?.can_grant === true && <RequestGrantDialog key={grantApproval.id} approval={grantApproval}
        onApprove={(minutes,expiresAt)=>resolveQueueDecision(grantApproval.id,hub.approvals.has(grantApproval.id),()=>api.allowRequestGrant(grantApproval.id,minutes,expiresAt))}
        onClose={()=>setGrantApprovalId(undefined)}/>}
      {grantListTask&&<RequestGrantList key={grantListTask} taskId={grantListTask} onClose={()=>setGrantListTask(undefined)}/>}
      {denying && <DenyDialog key={denying.id} approval={denying} onClose={() => setDenying(null)} onDone={() => setDenying(current => current?.id === denying.id ? null : current)}
        onResolve={(approval, message) => resolveApproval(approval, false, message || undefined, denyingFromQueue.current)} />}
      {columnDialog && (
        <ColumnDialog column={columnDialog.column} projects={hub.projects} tasks={taskList} channels={[...hub.channels.values()]}
          onManageChannels={() => { setColumnDialog(null); setChannelsOpen(true); }}
          onClose={() => setColumnDialog(null)}
          onSave={(c) => {
            setColumns(columnDialog.column ? columns.map((x) => (x.id === c.id ? c : x)) : [...columns, c]);
            if (!columnDialog.column) setFocusCol(c.id);
            setColumnDialog(null);
          }}
          onDelete={columnDialog.column ? () => { deleteColumn(columnDialog.column!.id); setColumnDialog(null); } : undefined} />
      )}
      {help && <Help onClose={() => setHelp(false)} />}
      {finder && (
        <ColumnFinder onClose={() => setFinder(false)}
          items={finderColumns.map((c) => ({ id: c.id, title: titleOf(c), sub: c.note, canOpenThread: !c.channelId && !c.note && c.filter.taskIds?.length === 1 && hub.tasks.has(c.filter.taskIds[0]) && !hub.gone.has(c.filter.taskIds[0]) }))}
          onPick={(id, withThread) => {
            const column = finderColumns.find(c => c.id === id);
            const task = withThread && !column?.channelId && !column?.note && column?.filter.taskIds?.length === 1 ? column.filter.taskIds[0] : undefined;
            const at = deck.findIndex((c) => c.id === id);
            if (at >= 0) { if (task) openThread(task, { from: id }); else focusColumn(at); return; }
            const limit = viewColumnLimit(view, id, hub.tasks, hub.projects, viewLimit);
            if (limit == null) return;
            setViewLimit(limit);
            if (task) setFinderThread({ column: id, task }); else setFocusCol(id);
          }} />
      )}
      {settingsOpen && <SettingsDialog onLibrary={()=>{openSearch();setLibraryMode('archive');}} onManagePeers={setWorkspaceApproval} local={hub.local} onClose={() => setSettingsOpen(false)}
        channels={[...hub.channels.values()]} onOpenChannel={openChannel} tasks={hub.tasks} onOpenSession={openThread}
        floatingThread={floatPref} onThreadLayoutChange={phone ? undefined : changeThreadLayout}
        onChanged={hub.refresh} manageChannels={!workspaceId} updates={updates} updateAvailable={newVersion} runnerProblem={hub.runnerProblem} />}
      {skillsOpen && <SkillsDialog onClose={() => setSkillsOpen(false)} />}
      {accessOpen && <AccessDialog access={hub.access} onError={setToast} onClose={() => setAccessOpen(false)} />}
      {modelOpen && <ModelDialog onClose={() => setModelOpen(false)} />}
      {runnersOpen && <RunnersDialog onManagePeers={setWorkspaceApproval} onClose={() => setRunnersOpen(false)} />}
      {workspaceApproval && <SshPeers workspaceId={workspaceApproval} requestsView={workspaceRequests}
        decisionStates={queueDecisionStates}
        onDecision={(request, action) => resolveQueueDecision(`workspace:${request.linkId}:${request.id}`,
          workspaceRequests.requests.some(item => item.linkId === request.linkId && item.id === request.id), action, true)}
        onClose={()=>{setWorkspaceApproval(undefined);void workspaceRequests.refresh();}} />}
      <SharedInvitation active={hub.local&&!detached}/>
      {workspaceOpen && <WorkspaceDialog value={locationFilter} onChange={changeLocation} onClose={() => setWorkspaceOpen(false)} />}
      {channelsOpen && <ChannelsDialog channels={[...hub.channels.values()]} onClose={() => setChannelsOpen(false)} onChanged={hub.refresh} onOpen={openChannel} />}
    </div></AttachmentImageContext></RequestGrantOpener></RequestTasks>
  );
}
