import { appendImages, appendPendingImages, draftImages, ImageAttachments, removeImages, useImageAttachments, withImages } from './imageAttachments.tsx';
import { addressTarget, projectAddress, type AddressTarget } from './projectAddress.ts';
import { linkRequest, linksChanged } from './collaborationLinks.ts';
import type { CollaborationLink } from '../../shared/collaboration.ts';
import { remoteLocation } from '../../shared/remote.ts';
import { replaceFieldText, revealCaret } from './emacsKeys.ts';
import {pathToken,usePathCompletion} from './pathCompletion.ts';
import { Select } from './Select.tsx';
import { imeKey, isEditingTarget } from './keys.ts';
import { composeEnterAction } from './composeSubmit.ts';
import { useEnterSends } from './booleanSetting.ts';
import { EditorInput, editorText, inputElement, type DeskInput } from './EditorInput.tsx';
import {useModelCatalogs} from './modelCatalogs.ts';
import {catalogModelTags,catalogsForTarget,type RunnerModelCatalog} from '../../shared/model-catalog.ts';
import { isSending, isUnanswered, markUnanswered, sendWithin, useSending, useUnanswered } from './sending.ts';
import { ANSWER_COMPOSE, AnswerDestination, useAnswerTarget, submitAnswer, answerPending } from './answerComposer.tsx';
import { ArrowDown, ArrowUp, ArrowUpToLine, Paperclip, Square, X } from 'lucide-react';
import { createPortal, flushSync } from 'react-dom';
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type ReactNode, type RefObject } from 'react';
import {
  DEFAULT_ENGINE, DEFAULT_MODE, DELIVERY_LABEL, ENGINE_INFO, ENGINE_LABEL, ENGINES, MODE_LABEL, modelLabel, TAG_HELP, effortNote, modelEngine,
  modelHelpOf, modelProblem, modelTagsOf, parseCompose, parseComposeTarget, parseNoteCompose, wantedEngine, type Delivery, type Effort, type EngineName, type ModelName,
} from '../../shared/compose.ts';
import { api, ApiError, workspaceOperationId } from './api.ts';
import { composeSource, splitId } from './federation.ts';
import { useAllSources } from './Workspaces.tsx';
import { SharedPending } from './workspace.ts';
import type { MessageReceipt, NoteContext } from '../../shared/api.ts';
import { type ScheduleTime, type Series, type Repeat, durationMinutes, scheduleTime, SCHEDULE_SESSION_CHANGED, parseScheduledReply, scheduledReplyDraft, scheduledReplyHint, scheduledReplyPlainText } from '../../shared/scheduled-reply.ts';
import { getDraft, getDraftShared, setDraft, useDraftSync, setSharedDraft, type SharedStart } from './drafts.ts';
import { REMOTE_FILES, SHARED_FILES, useDeskApp, useFileDrop } from './files.ts';
import { projectColor, rankProjects } from './projects.ts';
import { useSettings } from './settings.ts';
import { trackEditorHeight, saveEditorHeight, useEditorHeight, type EditorHeightKind } from './editorHeight.ts';
import { useSkills } from './skills.ts';
import { Modal } from './Modal.tsx';
import { NotePreview } from './NotePreview.tsx';
import { inDraftCode, slackEmoji } from './slackEmoji.ts';
import { toolSummary } from './format.ts';
import { QueuedShortcut, type QueuedTarget } from './queuedShortcut.ts';
import { SHARED_TAGS } from './sharedPlan.ts';
import { sharedModelTags } from './sharedEngines.ts';
import { SharedRefusal, SharedRight } from './SharedOptions.tsx';
import { useSharedStart } from './SharedStart.tsx';
import { sharedTarget } from './sharedTarget.ts';
import type { Approval, Project, Settings, Skill, TaskView } from './types.ts';

// ── 자동 완성 ──
const scheduledTime = new Intl.DateTimeFormat('ko-KR', {
  month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
});

function repeatCount(r:Repeat, at:string, clock?:number) {
  const step=durationMinutes(r.every)*60000;
  const start=Date.parse(at);
  const first=clock===undefined?start:start+Math.max(0,Math.floor((clock-start)/step))*step;
  return r.until ? 1 + Math.floor((Date.parse(r.until) - first) / step) : r.count;
}

function repeatLabel(r:Repeat, at:string, clock?:number) {
  const unit=({m:'분',h:'시간',d:'일',w:'주'} as Record<string,string>)[r.every.slice(-1).toLowerCase()];
  const total = repeatCount(r, at, clock);
  return `${r.every.slice(1,-1)}${unit}마다 · ${r.until?scheduledTime.format(new Date(r.until))+'까지 · ':''}${total===undefined?'∞ 무기한':total+'회'}`;
}

interface Option { key: string; insert: string; label: string; desc?: string; workdir?: string; color?: string; space?: boolean; caretOffset?: number }
interface Suggestions { start:number; end?:number; items:Option[]; total:number }
interface CompletionCycle {
  value: string; caret: number; suggestions: Suggestions;
  original: string; originalCaret: number;
}
/** Rows rendered in the @ list; typing narrows it further. */
const MAX_OPTIONS = 50;

const TAG_OPTIONS: Option[] = TAG_HELP.map(({ tag, help }) => ({ key: tag, insert: tag, label: `#${tag}`, desc: help, space: true }));
const SHARED_OPTIONS: Option[] = SHARED_TAGS.map(({ tag, help }) => ({ key: tag, insert: tag, label: `#${tag}`, desc: help, space: true }));
const EMOJI_OPTIONS: Option[] = [...slackEmoji]
  .map(([code, emoji]) => ({ key: code, insert: code, label: code, desc: emoji }));

/**
 * Options for the @mention, #tag or emoji being typed just before the caret. `mentions`: 'route' where a
 * mention says where the text goes (and may define a new project), 'refer' where it names a project
 * or task the agent may ask (replies).
 */
function suggest(text: string, caret: number, projects: Project[], tasks: TaskView[], mentions: Mentions, skills: Skill[], models: Record<string,ModelName> = {}, emojiEnabled = true, only?: Option[]) {
  const before = text.slice(0, caret);
  const emoji = emojiEnabled ? /(?:^|[\s([{])(:[a-z0-9_+-]*)$/i.exec(before) : null;
  if (emoji && !/^[a-z0-9_+:-]/i.test(text.slice(caret))) {
    const prefix = emoji[1].toLowerCase();
    const items = EMOJI_OPTIONS.filter(option => option.insert.startsWith(prefix));
    if (items.length && !inDraftCode(before)) return { start: caret - prefix.length, items, total: items.length };
  }
  const no = mentions ? /(^|\s)@([^\s:@#]+)#(\d*)$/.exec(before) : null;
  const numbered = no && projects.find((p) => p.name.toLowerCase() === no[2].toLowerCase());
  if (no && numbered) {
    const q = no[3];
    const items: Option[] = tasks.filter((t) => t.project_id === numbered.id && String(t.seq).startsWith(q))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, MAX_OPTIONS)
      .map((t) => ({ key: t.id, insert: String(t.seq), label: `@${numbered.name}#${t.seq}`, space: true, desc: `› ${t.title}` }));
    return { start: caret - q.length, items, total: items.length };
  }
  const at = mentions ? /(^|\s)@([^\s:@#]*)$/.exec(before) : null;
  if (at) {
    const q = at[2];
    const ranked = rankProjects(projects, tasks, q);
    const items: Option[] = ranked.slice(0, MAX_OPTIONS).map(({ project, last }) => ({
      key: project.id, insert: project.name, label: `@${project.name}`, color: projectColor(project.id),
      desc: [project.shared && '공유', last && `› ${last.title}`].filter(Boolean).join(' ') || undefined, workdir: project.root_path,
    }));
    if (mentions === 'route' && q && !projects.some((p) => p.name.toLowerCase() === q.toLowerCase())) {
      items.push({ key: 'new', insert: `${q}:/`, label: `@${q}:/경로`, desc: '새 프로젝트 만들기' });
    }
    return { start: caret - q.length, items, total: ranked.length };
  }
  const hash = /(^|\s)#([a-z0-9.-]*)$/i.exec(before);
  if (hash && !inDraftCode(before)) {
    const q = hash[2].toLowerCase();
    const creatingNote = !only && mentions === 'route' && /^\s*(?:@[^\s:@#]+\s+)?$/.test(before.slice(0, hash.index + hash[1].length));
    const skillOptions: Option[] = skills.filter(k => !creatingNote || k.name !== 'note').map((k) => ({
      key: `skill:${k.name}`, insert: k.name, label: `#${k.name}`, desc: `스킬 · ${k.description || '설명 없음'}`, space: true,
    }));
    const modelOptions: Option[] = Object.entries(models).filter(([,model]) => !only || only.some(o => o.insert === modelEngine(model))).map(([tag,model]) => ({key:`model:${tag}`,insert:tag,label:`#${tag}`,desc:`${ENGINE_LABEL[modelEngine(model)]} · ${modelLabel(model)}`,space:true}));
    const noteOption: Option[] = creatingNote ? [{ key: 'create:note', insert: 'note', label: '#note', desc: '등록된 프로젝트에 메모 작업 만들기', space: true }] : [];
    const items = [...noteOption, ...only ?? TAG_OPTIONS, ...modelOptions, ...only ? [] : skillOptions].filter(t => t.insert.startsWith(q));
    // Replace a recognized tag across the caret without consuming adjacent prose.
    const suffix = /^[a-z0-9.-]+(?=\s|$)/i.exec(text.slice(caret))?.[0] ?? '';
    if (!suffix && items.length === 1 && items[0].insert === q) return null;
    const whole = q + suffix.toLowerCase();
    const end = suffix && items.some(t => t.insert.startsWith(whole)) ? caret + suffix.length : caret;
    const exact = items.findIndex(t => t.insert === whole);
    if (exact > 0) items.unshift(...items.splice(exact, 1));
    return { tag: true, start: caret - q.length, end, items, total: items.length };
  }
  return null;
}

type Mentions = 'route' | 'refer';

export function ResizableEditor({ inputRef, rows: defaultRows, resizeFrom = 'top', heightKind = 'reply', onBeforeResize, autoRows, onManualResize, children }: {
  inputRef: RefObject<DeskInput | null>;
  rows: number;
  resizeFrom?: 'top' | 'bottom';
  heightKind?: EditorHeightKind;
  /** Captures any scroll position that needs restoring after the new rows commit. */
  onBeforeResize?: () => (() => void) | undefined;
  autoRows?: number;
  onManualResize?: () => void;
  children: (control: { id: string; rows: number }) => ReactNode;
}) {
  const id = useId();
  const height = useEditorHeight();
  const rememberedRows = height.rows[heightKind];
  const [rows, setRows] = useState(rememberedRows);
  const previous = useRef({ remember: height.remember, kind: heightKind });
  useLayoutEffect(() => {
    // Enabling captures open editors. Applying the shared preference back to them here
    // would resize a second, independently sized reply editor during the toggle.
    if (previous.current.kind !== heightKind || (height.remember && previous.current.remember)) {
      setRows(rememberedRows);
    }
    previous.current = { remember: height.remember, kind: heightKind };
  }, [height.remember, rememberedRows, heightKind]);
  useLayoutEffect(() => trackEditorHeight(id, heightKind, rows), [id, heightKind, rows]);
  const afterResize = useRef<(() => void) | undefined>(undefined);
  const visibleRows = rows ?? autoRows ?? defaultRows;
  const changeRows = (next: number | undefined) => {
    if ((next ?? defaultRows) === visibleRows && next === rows) return;
    afterResize.current = (next ?? defaultRows) !== visibleRows ? onBeforeResize?.() : undefined;
    onManualResize?.();
    setRows(next);
    saveEditorHeight(id, heightKind, next);
  };
  useLayoutEffect(() => {
    const restore = afterResize.current;
    afterResize.current = undefined;
    restore?.();
  }, [visibleRows]);
  const measure = () => {
    const element = inputElement(inputRef.current);
    if (!element) return;
    const input = element.closest<HTMLElement>('.cm-editor') ?? element;
    const style = getComputedStyle(input), line = parseFloat(style.lineHeight);
    if (!Number.isFinite(line) || line <= 0) return;
    const inset = [style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth].reduce((total, value) => total + parseFloat(value), 0);
    const visible = Math.max(Math.min(2,defaultRows), Math.round((input.offsetHeight - inset) / line));
    const maxRows = Math.max(2, Math.floor((Math.min(620, window.innerHeight / 2) - inset) / line));
    return { visible, maxRows, line };
  };
  const drag = useRef<{ pointer: number; x: number; y: number; size: NonNullable<ReturnType<typeof measure>>; moved: boolean } | null>(null);
  const lastTap = useRef<{ time: number; pointerType: string } | null>(null);
  const resize = (next: number, max: number) => changeRows(defaultRows === 1 && next <= 1 ? undefined : Math.max(2, Math.min(next, max)));
  const resizeBy = ({ visible, maxRows, line }: NonNullable<ReturnType<typeof measure>>, dy: number) =>
    resize(visible + Math.round(dy / line * (resizeFrom === 'top' ? -1 : 1)), maxRows);
  const grip = <button type="button" className="compose-height-grip" aria-controls={id}
    aria-label="입력창 높이 조절" title="끌거나 방향키로 높이 조절 · 더블클릭 또는 Home으로 기본 크기"
    onMouseDown={e => e.preventDefault()}
    onPointerDown={e => {
      if (e.button !== 0 || drag.current) return;
      const size = measure();
      if (!size) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, size, moved: false };
    }}
    onPointerMove={e => {
      const start = drag.current;
      if (start?.pointer !== e.pointerId) return;
      const dy = e.clientY - start.y;
      start.moved ||= Math.abs(dy) >= 4 || Math.abs(e.clientX - start.x) >= 4;
      if (start.moved) resizeBy(start.size, dy);
    }}
    onPointerUp={e => {
      const start = drag.current;
      if (start?.pointer !== e.pointerId) return;
      const dy = e.clientY - start.y;
      const tap = !start.moved && Math.abs(dy) < 4 && Math.abs(e.clientX - start.x) < 4;
      if (!tap) resizeBy(start.size, dy);
      const last = lastTap.current;
      if (tap && last?.pointerType === e.pointerType && e.timeStamp - last.time <= 500) {
        changeRows(undefined);
        lastTap.current = null;
      } else lastTap.current = tap ? { time: e.timeStamp, pointerType: e.pointerType } : null;
    }}
    onLostPointerCapture={e => { if (drag.current?.pointer === e.pointerId) drag.current = null; }}
    onClick={e => { const size = e.detail === 0 && measure(); if (size) resize(size.visible + 1, size.maxRows); }}
    onKeyDown={e => {
      if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); return; }
      if (!['ArrowUp', 'ArrowDown', 'Home'].includes(e.key)) return;
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Home') changeRows(undefined);
      else { const size = measure(); if (size) resize(size.visible + (e.key === 'ArrowUp' ? 1 : -1), size.maxRows); }
    }} />;
  return <div className="compose-editor">
    {resizeFrom === 'top' && grip}
    {children({ id, rows: visibleRows })}
    {resizeFrom === 'bottom' && grip}
  </div>;
}

/**
 * A textarea with @project / #tag completion. Scales to many projects: the list is filtered by
 * what is typed (name or path), ranked by recent activity, and scrolls.
 */
export function ComposeField({ value: draft, onChange, onSubmit, onEscape, onBlur, inputRef, projects, tasks, mentions, placeholder, rows, source='', runnerId, completionTask, completionProject, resizeFrom = 'top', onBeforeResize, emojiEnabled = true, inlineReply = false, compactMeasure, completionSlot, imageDraft, imageDisabled, onImageEdit, onFileUploadingChange, shared, sharedRight }: {
  /** The text goes to a shared server: only its tags complete, and nothing of this computer is attached. */
  shared?: boolean;
  /** Stands where files are attached otherwise. */
  sharedRight?: ReactNode;
  value: string; onChange: (v: string) => void; onSubmit: (queuedShortcut?: boolean) => void;
  /** Esc with no list open; by default it is handled by the containing view. */
  onEscape?: () => void;
  onBlur?: () => void;
  onFileUploadingChange?: (count: number) => void;
  inputRef: RefObject<DeskInput | null>;
  projects: Project[]; tasks: TaskView[]; mentions: Mentions; placeholder: string; rows: number; source?:string; runnerId?:string; completionTask?:TaskView; completionProject?:Project;
  resizeFrom?: 'top' | 'bottom';
  onBeforeResize?: () => (() => void) | undefined;
  emojiEnabled?: boolean; inlineReply?: boolean; compactMeasure?: RefObject<HTMLSpanElement | null>; completionSlot?: HTMLDivElement | null; imageDraft?: string; imageDisabled?: boolean; onImageEdit?: () => void;
}) {
  const value = editorText(draft);
  const enterSends = useEnterSends();
  const [pasteError,setPasteError] = useState('');
  const [caret, setCaret] = useState(0);
  const [index, setIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [insert, setInsert] = useState(true);
  const pendingSelection = useRef<{value:string;pos:number}|null>(null);
  const list = useRef<HTMLDivElement>(null);
  const skills = useSkills(source);
  const inventory = useModelCatalogs(source);
  const modelTags = useMemo(() => {
    const mention = mentions === 'route' ? parseCompose(value).mention : undefined;
    const project = mention && projects.find(p=>p.name.toLowerCase()===mention.name.toLowerCase());
    if(shared)return sharedModelTags(inventory.runners,skillNames(skills));
    return catalogModelTags(catalogsForTarget(inventory.runners,{runnerId:runnerId && splitId(runnerId)[1],rootPath:mention?.path ?? project?.root_path}),skillNames(skills));
  },[inventory.runners,source,runnerId,value,projects,mentions,skills,shared]);
  const regular = useMemo(() => suggest(value, caret, projects, tasks, mentions, skills, modelTags, emojiEnabled, shared ? SHARED_OPTIONS : undefined),
    [value, caret, projects, tasks, mentions, skills, modelTags, emojiEnabled, shared]);
  const pathCompose=parseCompose(value,skillNames(skills),mentions==='route',modelTags);
  const route=pathCompose?.mention;
  const project=route?projects.find(p=>p.name.toLowerCase()===route.name.toLowerCase()):projects.find(p=>p.id===completionTask?.project_id)??completionProject;
  let targetTask=pathCompose.delivery==='new'?undefined:completionTask;
  if(!targetTask&&route&&!route.path&&pathCompose?.delivery!=='new'){
    targetTask=route.no?tasks.find(t=>t.project_id===project?.id&&t.seq===route.no):tasks.filter(t=>t.project_id===project?.id&&t.kind!=='note').sort((a,b)=>b.updated_at.localeCompare(a.updated_at))[0];
    const want=pathCompose&&wantedEngine(pathCompose);
    if(!route.no&&want&&want!==(targetTask?.engine??DEFAULT_ENGINE))targetTask=undefined;
  }
  const [preview, setPreview] = useState<CompletionCycle | null>(null);
  const cycle = preview?.value === value && preview.caret === caret ? preview : null;
  useLayoutEffect(() => { if (preview && !cycle) setPreview(null); }, [preview, cycle]);
  const token=cycle || shared ? null : pathToken(value,caret,mentions==='route');
  const paths=usePathCompletion(token,targetTask?.cwd??route?.path??project?.root_path,source,pathCompose.delivery==='new'?undefined:targetTask?.runner_id??runnerId);
  const sug: Suggestions | null = cycle?.suggestions ?? (token ? paths : regular);
  const horizontal = !!sug && (!!cycle || sug === paths || 'tag' in sug);
  const open = insert && !dismissed && !!sug?.items.length;
  // A completed tag can change routing or validation. Submit with the committed draft's handler.
  const committed = useRef({value, onSubmit});
  useLayoutEffect(() => { committed.current = {value, onSubmit}; }, [value, onSubmit]);
  const cur = Math.min(index, (sug?.items.length ?? 1) - 1);
  const app = useDeskApp();
  const imageTarget = () => {
    if (!imageDraft || imageDisabled) throw new Error('현재 입력창에는 이미지를 첨부할 수 없습니다');
    const root = targetTask?.cwd ?? route?.path ?? project?.root_path ?? '';
    if (source || targetTask?.runner_id?.startsWith('remote-') || remoteLocation(root))
      throw new Error('이미지 첨부는 이 허브와 같은 머신의 러너에서만 지원합니다');
    return imageDraft;
  };
  const addImages = (images: File[]) => {
    appendImages(imageTarget(),images); onImageEdit?.(); setPasteError('');
  };
  const files = useFileDrop(inputRef, value, onChange, shared ? SHARED_FILES : !!source && REMOTE_FILES, {
    onUploadingChange: onFileUploadingChange,
    onImages: imageDraft ? addImages : undefined,
    onPendingImages: imageDraft ? images => { appendPendingImages(imageTarget(),images); onImageEdit?.(); setPasteError(''); } : undefined,
  });
  const picker = useRef<HTMLInputElement>(null);

  const typedTag = !cycle && sug && 'tag' in sug ? value.slice(sug.start, caret) : undefined;
  useLayoutEffect(() => { if (typedTag !== undefined) setIndex(0); }, [typedTag]);
  useEffect(() => { setIndex(0); }, [sug?.start, sug?.items.length]);
  useLayoutEffect(() => {
    const options = list.current;
    const active = options?.querySelector<HTMLElement>('.opt.on');
    if (!options || !active) return;
    if (!horizontal) {
      const box = options.closest('.inline-reply')?.closest('.reply-box');
      const popup = options.parentElement;
      if (!box || !popup) { active.scrollIntoView({block:'nearest'}); return; }
      const toolbar = document.querySelector('.topbar');
      const fit = () => {
        const top = toolbar?.getBoundingClientRect().bottom ?? 0;
        const bounds = popup.getBoundingClientRect();
        const chromeHeight = bounds.height - options.getBoundingClientRect().height;
        options.style.setProperty('--available-height', Math.max(0, bounds.bottom - top - chromeHeight) + 'px');
        active.scrollIntoView({block:'nearest'});
      };
      const observer = new ResizeObserver(fit);
      observer.observe(box);
      if (toolbar) observer.observe(toolbar);
      window.addEventListener('resize', fit);
      fit();
      return () => { observer.disconnect(); window.removeEventListener('resize', fit); };
    }
    const reveal = () => {
      const item = active.getBoundingClientRect(), bounds = options.getBoundingClientRect();
      if (item.left < bounds.left) options.scrollLeft += item.left - bounds.left;
      else if (item.right > bounds.right) options.scrollLeft += item.right - bounds.right;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(options);
    return () => observer.disconnect();
  }, [cur, open, horizontal, sug?.items[cur]?.key]);
  useLayoutEffect(() => {
    const selection = pendingSelection.current;
    pendingSelection.current = null;
    const input = inputRef.current;
    if (!selection || selection.value !== value || !input || 'replaceRange' in input || input.value !== value) return;
    // Restore selection in the same commit as the new value, before another key can arrive.
    input.focus();
    input.setSelectionRange(selection.pos, selection.pos);
    revealCaret(input);
  }, [value, inputRef]);

  // The expanded editor gains the toolbar's width. Always measure the compact
  // grid cell so crossing the wrap boundary cannot make the two layouts alternate.
  const [sizeMode, setSizeMode] = useState<'compact' | 'expanded' | 'manual'>('compact');
  const manual = sizeMode === 'manual';
  useLayoutEffect(() => {
    const probe = compactMeasure?.current;
    if (!probe || !value) { setSizeMode('compact'); return; }
    if (manual) return;
    const check = () => {
      if (probe.clientWidth) setSizeMode(value.includes('\n') || probe.scrollHeight > probe.clientHeight + 2 ? 'expanded' : 'compact');
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(probe);
    return () => observer.disconnect();
  }, [compactMeasure, value, manual]);

  const placeCompletion = (element: ReactNode, compact: boolean) => compact && completionSlot ? createPortal(element, completionSlot) : element;

  const replaceCompletion = (sug: Suggestions, ins: string, pos: number) => {
    const next = value.slice(0, sug.start) + ins + value.slice(sug.end ?? caret);
    const input = inputRef.current;
    if (input && 'replaceRange' in input) {
      input.replaceRange(sug.start, sug.end ?? caret, ins);
      input.setSelectionRange(pos, pos);
      input.focus();
    } else {
      pendingSelection.current = next === value ? null : {value:next,pos};
      onChange(next);
      setCaret(pos);
      if (next === value) {
        input?.focus();
        input?.setSelectionRange(pos, pos);
        if (input) revealCaret(input);
      }
    }
    return next;
  };

  const pick = (o: Option) => {
    if (!sug) return;
    const ins = o.insert + (o.space ? ' ' : '');
    setPreview(null);
    const next = replaceCompletion(sug, ins, sug.start + (o.caretOffset ?? ins.length));
    if (o.workdir !== undefined) setDismissed(true);
    return next;
  };

  const previewOption = (sug: Suggestions, o: Option) => {
    const pos = sug.start + (o.caretOffset ?? o.insert.length);
    const next = replaceCompletion(sug, o.insert, pos);
    setPreview({
      value: next, caret: pos, suggestions: { ...sug, end: sug.start + o.insert.length },
      original: cycle?.original ?? value.slice(sug.start, sug.end ?? caret),
      originalCaret: cycle?.originalCaret ?? caret,
    });
  };

  // The app handles native desk-drop events. In a browser, web addresses go in as text and files are uploaded.
  const browserDrop = app ? {} : {
    onDragOver: (e: DragEvent) => {
      const t = e.dataTransfer.types;
      if (t.includes('Files') || t.includes('text/uri-list') || t.includes('text/html')) { e.preventDefault(); files.setOver(true); }
    },
    onDragLeave: (e: DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) files.setOver(false); },
    onDropCapture: (e: DragEvent) => {
      files.setOver(false);
      const url = e.dataTransfer.getData('text/uri-list'), html = e.dataTransfer.getData('text/html');
      if (files.fromWeb(url, html, [...e.dataTransfer.files])) e.preventDefault();
    },
  };

  return (
    <ResizableEditor inputRef={inputRef} rows={rows} resizeFrom={resizeFrom} heightKind={mentions === 'route' ? 'compose' : 'reply'} onBeforeResize={onBeforeResize}
      autoRows={inlineReply && sizeMode === 'expanded' && rows === 1 ? 2 : undefined}
      onManualResize={inlineReply && value ? () => setSizeMode('manual') : undefined}>{({ id, rows }) => (
    <div className={`cmp-field${inlineReply && rows > 1 ? ' multiline' : ''}${files.over ? ' drop-over' : ''}`} {...browserDrop}
      onClick={e => { if (inlineReply && e.target === e.currentTarget) inputRef.current?.focus(); }}
      onPasteCapture={event => {
      if (!imageDraft && !shared) return;
      const data = event.clipboardData;
      const itemFiles = [...data.items].filter(item => item.kind === 'file').map(item => item.getAsFile()).filter((file): file is File => !!file);
      const images = (itemFiles.length ? itemFiles : [...data.files]).filter(file => file.type.startsWith('image/'));
      if (!images.length) return;
      event.preventDefault(); event.stopPropagation();
      if (shared) { setPasteError(SHARED_FILES); return; }
      if (!insert || imageDisabled) { setPasteError('현재 입력창에는 이미지를 첨부할 수 없습니다'); return; }
      const input = inputRef.current;
      const pasted = editorText(data.getData('text/plain'));
      if (input && pasted) {
        if ('replaceRange' in input) input.replaceRange(input.selectionStart,input.selectionEnd,pasted);
        else replaceFieldText(input,input.selectionStart,input.selectionEnd,pasted);
      }
      try {
        addImages(images);
      } catch (error) { setPasteError(error instanceof Error ? error.message : String(error)); }
    }}>
      <EditorInput id={id} inputRef={inputRef} value={value} rows={rows} placeholder={placeholder} label={inlineReply ? placeholder || '대화 입력' : undefined}
        onChange={(text, position) => { onChange(text); if (pasteError) setPasteError(''); setCaret(position); setDismissed(false); }}
        onSelect={position => { if (!pendingSelection.current) setCaret(position); }} onMode={setInsert}
        onBlur={() => { setPreview(null); setDismissed(true); onBlur?.(); }} onFocus={() => setDismissed(false)}
        onKey={(e, mode) => {
          if (imeKey(e) || e.defaultPrevented) return;
          if (e.key === 'Escape' && e.repeat) { e.preventDefault(); e.stopPropagation(); return; }
          const enter = composeEnterAction(e, enterSends, mode.insert, open);
          if (enter === 'send') {
            e.preventDefault();
            if (e.repeat) return;
            const completeTag = sug && 'tag' in sug && value.slice(sug.start, sug.end ?? caret).toLowerCase() === sug.items[cur]?.insert;
            if (open && horizontal && sug && !completeTag) {
              const next = flushSync(() => pick(sug.items[cur]));
              if (committed.current.value === next) committed.current.onSubmit(true);
            } else onSubmit(e.metaKey || e.ctrlKey);
            return;
          }
          if (mode.insert && open && sug) {
            const plain = !e.metaKey && !e.ctrlKey && !e.altKey;
            const tab = horizontal && plain && e.key === 'Tab';
            const arrow = horizontal && plain && !e.shiftKey;
            if (tab || e.key === 'ArrowDown' || e.key === 'ArrowUp' ||
                (arrow && (e.key === 'ArrowRight' || e.key === 'ArrowLeft'))) {
              e.preventDefault();
              const back = tab ? e.shiftKey : e.key === 'ArrowUp' || e.key === 'ArrowLeft';
              const count = sug.items.length;
              const next = tab && !back && !cycle && 'tag' in sug
                ? cur : (cur + (back ? -1 : 1) + count) % count;
              setIndex(next);
              if (tab || cycle) previewOption(sug, sug.items[next]);
              return;
            }
            if ((!horizontal && e.key === 'Tab' && !e.shiftKey) || enter === 'complete') { e.preventDefault(); if (!e.repeat) pick(sug.items[cur]); return; }
            if (e.key === 'Escape') {
              e.preventDefault(); e.stopPropagation();
              if (cycle) replaceCompletion(sug, cycle.original, cycle.originalCaret);
              setPreview(null); setDismissed(true); return;
            }
          }
          if (e.key === 'Escape' && mode.leave && onEscape) { e.preventDefault(); e.stopPropagation(); onEscape(); }
        }} />
      {pasteError && <div className="upload-note warn" role="alert">{pasteError}</div>}
      {shared ? sharedRight : (!app || inlineReply) && (
        <>
          <button type="button" className="attach" title={imageDraft ? "파일 첨부: 이미지는 첨부 목록에, 일반 파일은 경로로 넣습니다" : "파일 첨부: 허브에 올리고 경로를 넣습니다"}
            aria-label="파일 첨부" onClick={() => picker.current?.click()}><Paperclip aria-hidden="true" /></button>
          <input ref={picker} type="file" multiple hidden
            onChange={(e) => { void files.upload([...(e.target.files ?? [])]); e.target.value = ''; }} />
        </>
      )}
      {insert && !dismissed && paths?.notice && placeCompletion(<div className="ac completion-notice small muted" role="status">{paths.notice}</div>, true)}
      {files.over && <div className="drop-hint">{imageDraft ? '놓으면 이미지를 첨부하고 일반 파일은 경로로 넣습니다' : app ? '놓으면 파일 경로를 넣습니다' : '놓으면 파일을 올리고 경로를 넣습니다'}</div>}
      {(files.uploading > 0 || files.error) && (
        <div className={`upload-note${files.error ? ' warn' : ''}`}>{files.uploading > 0 ? `파일 ${files.uploading}개 올리는 중…` : files.error}</div>
      )}
      {open && sug && placeCompletion(
        <div className={horizontal ? "ac tag-strip" : "ac"} role="listbox" aria-orientation={horizontal ? "horizontal" : "vertical"} onMouseDown={(e) => e.preventDefault()}>
          <div className="opts" ref={list}>
            {sug.items.map((o, i) => (
              <div key={o.key} role="option" aria-selected={i === cur} className={`opt${i === cur ? ' on' : ''}`}
                title={horizontal ? [o.label, o.desc].filter(Boolean).join(" · ") : undefined}
                onMouseEnter={horizontal ? undefined : () => setIndex(i)} onClick={() => pick(o)}>
                {o.color && <span className="pdot" style={{ background: o.color }} />}
                <span className="k">{o.label}</span>
                {o.desc && <span className="d">{o.desc}</span>}
                {o.workdir && <code className="option-workdir" dir="ltr">{o.workdir}</code>}
              </div>
            ))}
          </div>
          {!horizontal && <div className="foot">
            ↑↓ 이동 · Tab/Enter 선택 · Esc 닫기{sug.total > sug.items.length ? ` · ${sug.total}개 중 ${sug.items.length}개, 더 입력해 좁히기` : ''}
          </div>}
        </div>, horizontal
      )}
    </div>
    )}</ResizableEditor>
  );
}

// ── 해석 미리보기 ──

const engineName = (e: string | null | undefined) => ENGINE_LABEL[(e ?? DEFAULT_ENGINE) as EngineName] ?? e;

interface Row { label: string; value: ReactNode; action?: ReactNode; tone?: 'ok' | 'bad' | 'warn' }

const skillNames = (skills: Skill[]) => skills.map((s) => s.name);

const effortName = (e: Effort | null | undefined) => e ? `effort ${e}` : 'effort 모델 기본';

/** "Opus (태그) · effort high (기본 설정)": where the model and effort of a message come from. */
function modelRow(engine: EngineName, c: { model?: ModelName; effort?: Effort }, task: TaskView | undefined, s: Settings): string {
  const modelName = (m: ModelName | null) => m ? modelLabel(m) : engine === 'pi' ? 'Pi 모델 설정 안 됨' : `${ENGINE_LABEL[engine]} 기본`;
  const part = <T,>(tag: T | undefined, kept: T | null | undefined, def: T | null, name: (v: T | null) => string) =>
    tag ? `${name(tag)} (태그)` : task ? `${name(kept ?? null)}${kept ? ' (작업 유지)' : ''}`
      : def ? `${name(def)} (기본 설정)` : name(null);
  return `${part(c.model, task?.model, s[engine].model, modelName)} · ${part(c.effort, task?.effort, s[engine].effort, effortName)}`;
}

const isRunning = (t: TaskView) => t.status === 'running' || t.status === 'waiting';

/** What happens to a message for `task` given its delivery tag (hub.sendMessage). */
function deliveryText(task: TaskView, d: Delivery | undefined): string | null {
  if (task.runner_id?.startsWith('remote-') && task.runner_connected === false) return '러너 재연결 후 순서대로 전달 (#now도 대기열에 보관)';
  if (d === 'fork') return '이 작업의 대화를 이어받은 새 작업으로 동시에 진행';
  if (d === 'new') return '같은 프로젝트에서 새 작업 시작 (이전 대화 없이)';
  if (!isRunning(task)) return d ? `실행 중인 턴이 없어 바로 전송합니다 (#${d} 무시)` : null;
  if (d === 'now') return '실행 중인 턴에 바로 끼워넣기';
  return `현재 턴이 끝난 뒤 전송${(task.queued ?? []).length ? ` · 앞에 ${(task.queued ?? []).length}개 대기 중` : ''}${d ? '' : ' (기본)'}`;
}

function interpretNew(text: string, projects: Project[], tasks: TaskView[], skills: Skill[], settings: Settings,
  runners: RunnerModelCatalog[], noteAttachment?: NoteContext[number]): { ok: boolean; rows: Row[]; noteOnly?: boolean; createsNote?: boolean } {
  const route = parseComposeTarget(text);
  const { mention } = route;
  const project = mention && projects.find(p => p.name.toLowerCase() === mention.name.toLowerCase());
  const addressed = project && mention?.no && !mention.path && !/^\s*#note(?=\s|$)/.test(text)
    ? tasks.find(t => t.project_id === project.id && t.seq === mention.no) : undefined;
  const note = parseNoteCompose(text);
  if (addressed?.kind === 'note' || note) {
    const rows: Row[] = [];
    if (noteAttachment) rows.push({ label: '첨부', value: '첨부한 메모를 받을 에이전트 작업을 지정하세요', tone: 'bad' });
    if (addressed?.kind === 'note') {
      const body = route.text.trim();
      rows.push({ label: '대상', value: `@${project!.name}#${addressed.seq} › “${addressed.title}”` },
        body ? { label: '메모 글', value: body } : { label: '메모 글', value: '내용을 입력하세요', tone: 'bad' });
      return { ok: !!body && !noteAttachment, rows, noteOnly: true };
    }
    const destination = note?.mention;
    const registered = destination && projects.find(p => p.name.toLowerCase() === destination.name.toLowerCase());
    const valid = registered && destination?.no == null && !destination?.path;
    rows.push(valid ? { label: '대상', value: `@${registered.name} · 새 메모` }
      : { label: '대상', value: '등록된 @프로젝트를 입력하세요', tone: 'bad' });
    rows.push(note?.title ? { label: '제목', value: note.title } : { label: '제목', value: '메모 제목을 입력하세요', tone: 'bad' });
    return { ok: !!valid && !!note?.title && !noteAttachment, rows, createsNote: true };
  }
  if (parseScheduledReply(route.text)) return { ok: false, rows: [{ label: '예약', value: scheduledReplyHint, tone: 'bad' }] };
  const modelTags = catalogModelTags(catalogsForTarget(runners,{rootPath:mention?.path ?? project?.root_path}),skillNames(skills));
  const c = parseCompose(text, skillNames(skills),true,modelTags);
  if(c.problem)return {ok:false,rows:[{label:'입력 제한',value:c.problem,tone:'bad'}]};
  const rows: Row[] = [];
  let ok = true;
  let continuing: TaskView | undefined;
  if (!c.mention) {
    ok = false;
    rows.push({ label: '대상', value: '@프로젝트 또는 @이름:/경로가 필요합니다', tone: 'bad' });
  } else if (c.mention.path && c.mention.no) {
    ok = false;
    rows.push({ label: '대상', value: '작업 번호와 경로는 함께 쓸 수 없습니다', tone: 'bad' });
  } else if (c.mention.path) {
    rows.push({ label: '대상', value: project ? `@${project.name} · 새 작업` : `새 프로젝트 @${c.mention.name} (${c.mention.path})` });
  } else if (!project) {
    ok = false;
    rows.push({ label: '대상', value: `@${c.mention.name}은(는) 없는 프로젝트입니다. @${c.mention.name}:/경로로 만드세요`, tone: 'bad' });
  } else if (c.delivery === 'new') {
    rows.push({ label: '대상', value: `@${project.name} · 새 작업 (#new)` });
  } else if (c.mention.no) {
    continuing = tasks.find((t) => t.project_id === project.id && t.seq === c.mention!.no);
    if (!continuing) ok = false;
    rows.push(continuing ? { label: '대상', value: `@${project.name}#${continuing.seq} › “${continuing.title}” 이어가기` }
      : { label: '대상', value: `@${project.name}#${c.mention.no} 작업이 없습니다`, tone: 'bad' });
  } else {
    rows.push({ label: '대상', value: `@${project.name} · 새 작업` });
  }
  rows.push({ label: '엔진', value: continuing ? `${engineName(continuing.engine)} (작업 유지)`
    : c.engine ? `${ENGINE_LABEL[c.engine]} (태그)` : c.model ? `${ENGINE_LABEL[modelEngine(c.model)]} (#${c.model} 모델)`
    : `${ENGINE_LABEL[DEFAULT_ENGINE]} (기본)` });
  const engine = continuing ? (continuing.engine ?? DEFAULT_ENGINE) as EngineName : wantedEngine(c) ?? DEFAULT_ENGINE;
  const problem = modelProblem(engine, c);
  if (problem) ok = false;
  rows.push(problem ? { label: '모델', value: problem, tone: 'bad' } : { label: '모델', value: modelRow(engine, c, continuing, settings) });
  const mode = c.mode ?? (continuing ? continuing.permission_mode : null);
  rows.push({ label: '요청할 승인 모드', value: c.mode ? MODE_LABEL[c.mode] : mode ? `${MODE_LABEL[mode]} (작업 유지)` : `${MODE_LABEL[DEFAULT_MODE]} (기본)` });
  if (c.skills.length) rows.push({ label: '스킬', value: `${c.skills.map((k) => `#${k}`).join(' ')} (이 메시지에만)` });
  const delivery = continuing ? deliveryText(continuing, c.delivery) : c.delivery && c.delivery !== 'new' ? `새 작업이라 #${c.delivery}는 무시` : null;
  if (delivery) rows.push({ label: '전달', value: delivery });
  if (!c.body && !c.skills.length) ok = false;
  rows.push(c.body ? { label: '할 일', value: c.body }
    : c.skills.length ? { label: '할 일', value: '스킬 지침대로 진행 (추가 지시 없음)' }
    : { label: '할 일', value: '내용을 입력하세요', tone: 'bad' });
  return { ok, rows };
}

function Preview({ ok, rows }: { ok: boolean; rows: Row[] }) {
  return (
    <dl className="preview">
      <div className="title"><span>해석 미리보기</span><span className={ok ? 'ok' : 'bad'}>{ok ? '보낼 수 있음' : '입력 필요'}</span></div>
      {rows.map((r) => (
        <div key={r.label} style={{ display: 'contents' }}><dt>{r.label}</dt><dd className={r.tone}>{r.value}{r.action && <> {r.action}</>}</dd></div>
      ))}
    </dl>
  );
}

// ── 작성 서랍 ──

function useFileUploadBlock() {
  const pending = useRef(0);
  const [uploading,setUploading] = useState(false);
  const changed = (count: number) => { pending.current = count; setUploading(count > 0); };
  return {uploading, changed, blocked: () => pending.current > 0};
}

function useAddressTarget(address?: string, named=false) {
  const [result, setResult] = useState<{address: string; named:boolean; target: AddressTarget}>();
  useEffect(() => {
    setResult(undefined);
    if (!address) return;
    let generation = 0;
    let timer:ReturnType<typeof setTimeout>;
    const load = () => {
      clearTimeout(timer);
      const current = ++generation;
      void Promise.all([linkRequest<CollaborationLink[]>(), api.runners()]).then(([links, runners]) => {
        if (generation === current) setResult({ address, named, target: addressTarget(address, links, runners, named) });
      }).catch(() => {
        if (generation === current) setResult({ address, named, target: {error: '서버와 러너 목록을 확인하지 못했습니다'} });
      }).finally(()=>{if(generation===current)timer=setTimeout(load,5000);});
    };
    load();
    window.addEventListener('desk-collaboration-links', load);
    return () => { generation++; clearTimeout(timer); window.removeEventListener('desk-collaboration-links', load); };
  }, [address,named]);
  return result?.address === address && result?.named === named ? result?.target : undefined;
}

/** New work starts a fresh task unless an existing task number is addressed explicitly. */
export function ComposeDrawer({ sharedProjects, projects: allProjects, tasks: allTasks, inputRef, onClose, onSent, onSharedSent, onNotice, availableSources, noteAttachment, onClearNoteAttachment }: {
  /** Workspaces whose projects are all here. */
  availableSources: ReadonlySet<string>; onNotice: (message: string) => void;
  /** A shared thread got the request. A new one appears a moment later. */
  onSharedSent: (taskId: string) => void;
  sharedProjects?:import('react').ReactNode; projects: Project[]; tasks: TaskView[]; inputRef: RefObject<DeskInput | null>;
  onClose: () => void; onSent: (task: TaskView) => void;
  noteAttachment?: NoteContext[number]; onClearNoteAttachment?: (attachment: NoteContext[number]) => void;
}) {
  const images = useImageAttachments('drawer');
  const fileUploads = useFileUploadBlock();
  const sources=useAllSources();
  const [target,setTarget]=useState(()=>getDraft<string>('drawer-target')??'auto');
  const showTargetSelector = !!sources.length || (!!target && target !== 'auto');
  useEffect(()=>{setDraft('drawer-target',target,{empty:target==='auto'});},[target]);
  useDraftSync<string>('drawer-target',v=>{revision.current++;setTarget(v??'auto');});
  // Unsent text stays while the drawer is closed and across reloads (drafts.ts).
  const [text, setText] = useState(() => getDraft<string>('drawer') ?? '');
  // Kept and dropped with the text: what is still unsent is never open to more people than chosen for it.
  const [forShared, setForShared] = useState(() => getDraftShared('drawer'));
  const revision = useRef(0);
  const mounted = useRef(true);
  const latestAttachment = useRef(noteAttachment);
  latestAttachment.current = noteAttachment;
  const editText = (value: string) => { revision.current++; sharedStart.edited(); setText(value); };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setDraft('drawer', text, { empty: !text.trim() && (forShared?.audience?.visibility ?? 'project') === 'project', shared: forShared }); }, [text, forShared]);
  // A window of an earlier version saves the text alone: that chose nothing.
  useDraftSync<string>('drawer', (v, next) => { editText(v ?? ''); setForShared(was => next ?? (v ? was : undefined)); });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);
  const address = useMemo(() => projectAddress(text), [text]);
  const selected = useAddressTarget(address?.address,!!address?.explicitName);
  const location = selected && 'legacy' in selected ? undefined : address;
  const link = selected && 'link' in selected ? selected.link : undefined;
  const composeText = location && selected && 'runner' in selected
    ? `@${location.name}:${selected.runner.address}:${location.path} ${location.message}` : text;
  const source = location ? '' : target === 'auto' ? undefined : target;
  const projects=source===undefined?allProjects:allProjects.filter(p=>splitId(p.id)[0]===source);
  const tasks=source===undefined?allTasks:allTasks.filter(t=>splitId(t.id)[0]===source);
  const [showMissingInput, setShowMissingInput] = useState(false);
  const sharing = useMemo(() => location ? undefined : sharedTarget(text, { projects: allProjects, tasks: allTasks, target: source, sources, available: availableSources }),
    [location, text, allProjects, allTasks, source, sources, availableSources]);
  const toShared = sharing && 'project' in sharing ? sharing : undefined;
  // A folder of a shared server, whether or not its project is here.
  const folder = link && location && { link, address: location.address, path: location.path, alias: location.explicitName, body: location.message };
  const sharedStart = useSharedStart(toShared, sources, folder, forShared, (next: SharedStart) => { revision.current++; setForShared(next); });
  let selectedSource='';
  try{selectedSource=composeSource(composeText,allProjects,source);}catch{/* submit explains ambiguity */}
  const skills = useSkills(selectedSource);
  const settings = useSettings(selectedSource);
  const inventory = useModelCatalogs(selectedSource);
  const ownHint = useMemo((): ReturnType<typeof interpretNew> => {
    if (location) {
      const blocked = (value: string): ReturnType<typeof interpretNew> => ({ok:false, rows:[{label:'대상', value, tone:'bad'}]});
      if (!selected) return blocked('실행 대상 확인 중…');
      if ('error' in selected) return blocked(selected.error);
      if (images.images.length || noteAttachment) return blocked('주소로 시작하는 작업은 첨부 없이 보내세요');
      if (!location.name || /[@#:]/.test(location.name)) return blocked('프로젝트 이름을 지정하려면 @이름:서버:~/경로로 입력하세요');
    }
    return interpretNew(withImages(composeText,images.images), projects, tasks, skills, settings, inventory.runners, noteAttachment);
  }, [location, selected, composeText, images.images, projects, tasks, skills, settings, inventory.runners, noteAttachment]);
  const hint = sharing && 'problem' in sharing ? { ok: false, rows: [{ label: '대상', value: sharing.problem, tone: 'bad' as const }] }
    : !sharedStart.rows ? ownHint
    : images.images.length || noteAttachment ? { ok: false, rows: [...sharedStart.rows, { label: '첨부', value: '공유 요청은 첨부 없이 보내세요', tone: 'bad' as const }] }
    : { ok: sharedStart.ok, rows: sharedStart.rows };
  // The examples use what only the desk's own projects take.
  const recent = useMemo(() => rankProjects(projects.filter(p => !p.shared), tasks)[0]?.project.name, [projects, tasks]);
  useEffect(() => { if (hint.ok) setShowMissingInput(false); }, [hint.ok]);

  const submit = async () => {
    const attached = draftImages('drawer');
    if (busy || sending.current || fileUploads.blocked() || attached.some(image => image.status !== 'ready')) return;
    if (!hint.ok) { setShowMissingInput(true); return; }
    if (attached.length && (location || selectedSource || hint.noteOnly || hint.createsNote)) { setError('첨부 이미지는 이 허브의 에이전트 작업에만 보낼 수 있습니다'); return; }
    const unchanged = revision.current;
    const submittedDraft = getDraft('drawer');
    const clearSubmitted = (tell = false) => {
      // A delayed response must preserve edits made here or after reopening the drawer.
      if (draftImages('drawer').some(image => !attached.some(sent => sent.id === image.id)) || revision.current !== unchanged || latestAttachment.current !== noteAttachment || (!mounted.current && getDraft('drawer') !== submittedDraft)) return false;
      // A shared request can take long: the drawer may have been opened again since.
      if (tell && !mounted.current) setSharedDraft('drawer', '', { empty: true });
      else setDraft('drawer', '', { empty: true });
      setText(''); setForShared(undefined);
      return true;
    };
    sending.current = true;
    setBusy(true); setError(null);
    try {
      if (sharedStart.send) {
        const receipt = await sharedStart.send();
        if (!receipt) return;
        if (folder) linksChanged();
        const cleared = clearSubmitted(true);
        if (cleared && mounted.current) onSharedSent(receipt.task_id);
        else if (mounted.current) setError('이전 지시를 보냈습니다. 현재 작성 중인 내용은 보관했습니다.');
        if (receipt.notice) onNotice(receipt.notice);
        return;
      }
      const task = await api.compose(withImages(composeText,attached), source,
        noteAttachment ? [noteAttachment] : undefined, hint.noteOnly, true);
      removeImages('drawer',attached.map(image => image.id));
      if (noteAttachment) onClearNoteAttachment?.(noteAttachment);
      // onSent closes the drawer in the same render, before the effect would see the empty text.
      if (clearSubmitted() && mounted.current) onSent(task);
      else if (mounted.current) setError('이전 지시를 보냈습니다. 현재 작성 중인 내용은 보관했습니다.');
    } catch (e) {
      if (e instanceof SharedPending) {
        clearSubmitted();
        if (noteAttachment) onClearNoteAttachment?.(noteAttachment);
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally { sending.current = false; setBusy(false); }
  };
  const example = (s: string) => {
    const input = inputRef.current;
    if (input && 'replaceRange' in input) {
      input.replaceRange(0, editorText(text).length, s);
      input.focus();
      return;
    }
    editText(s);
    requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.setSelectionRange(s.length, s.length); });
  };

  return (
    <aside className="compose" aria-label="새 작업">
      <header className="cmp-head">
        <h2>새 작업 · 지시</h2>
        <button className="icon-btn" title="닫기" aria-label="닫기" onClick={onClose}><X /></button>
      </header>
      <div className="cmp-body">

        <div className="drawer-editor">
          <ComposeField shared={!!toShared || !!folder} sharedRight={sharedStart.right && <SharedRight {...sharedStart.right} text={editorText(text)} inputRef={inputRef} onNotice={onNotice} />}
            imageDraft="drawer" onImageEdit={() => { revision.current++; }} imageDisabled={busy || (!!location && !location.explicitName) || !!hint.noteOnly || !!hint.createsNote} value={text} onChange={editText} onSubmit={submit} onEscape={onClose} inputRef={inputRef} rows={10} resizeFrom="bottom"
            projects={projects} tasks={tasks} mentions="route" source={selectedSource} emojiEnabled={!hint.noteOnly && !hint.createsNote} onFileUploadingChange={fileUploads.changed}
            placeholder={noteAttachment ? '@프로젝트 지시 또는 @프로젝트#작업번호 지시'
              : '@프로젝트 할 일\n새 프로젝트는 @이름:/경로 · 원격은 @이름:서버:~/경로 할 일\n워크스페이스는 사용자@서버:~/경로 할 일'} />
        </div>
        {noteAttachment && <div className="note-attachment">
          <NotePreview note={noteAttachment} />
          <button type="button" className="icon-btn" title="메모 첨부 해제" aria-label="메모 첨부 해제" disabled={busy}
            onClick={() => onClearNoteAttachment?.(noteAttachment)}><X /></button>
        </div>}
        {sharedProjects}
        {sharedStart.controls}
        <Preview ok={hint.ok} rows={hint.rows} />
        {showMissingInput && !hint.ok && hint.rows.some(row => row.tone === 'bad') && <p className="error" role="alert">
          {hint.rows.filter(row => row.tone === 'bad').map(row => `${row.label}: ${row.value}`).join(' · ')}
        </p>}
        {sharedStart.sender && <SharedRefusal sender={sharedStart.sender} disabled={!hint.ok || busy} onRenew={() => void submit()} />}
        {error && <p className="error">{error}</p>}
        <div className="cmp-actions">
          <ImageAttachments draft="drawer" images={images.images} disabled={busy} onEdit={() => { revision.current++; }} />
          {!location && showTargetSelector&&<div className="cmp-target"><Select className="input" aria-label="새 지시의 실행 대상" value={target} onChange={e=>{revision.current++;setTarget(e.target.value);}}>
            {target&&target!=='auto'&&!sources.some(s=>s.id===target)&&<option value={target}>연결되지 않은 공유 실행 대상</option>}
            <option value="auto">새 지시의 실행 대상 (자동)</option><option value="">이 허브 · 로컬/원격 러너</option>
            {sources.map(s=><option key={s.id} value={s.id}>{s.name} · 공유</option>)}
          </Select></div>}
          <span className="spacer" />
          <button className="btn primary" disabled={!hint.ok || busy || fileUploads.uploading || images.blocked || (!!images.images.length && (!!selectedSource || !!hint.noteOnly || !!hint.createsNote))} onClick={submit}>{hint.createsNote ? '메모 만들기' : '게시'}</button>
          <SubmitShortcut className="cmp-shortcut" />
        </div>
        <div className="examples">
          <span className="lbl">예시 넣기</span>
          {recent && <button onClick={() => example(`@${recent} 테스트를 돌리고 결과를 정리해줘`)}>@{recent} 테스트를 돌리고…</button>}
          <button onClick={() => example('@demo:/tmp/demo 간단한 README를 써줘')}>@demo:/tmp/demo 간단한 README를…</button>
          {recent && <button onClick={() => example(`@${recent} #auto 린트 오류를 모두 고쳐줘`)}>@{recent} #auto 린트 오류를…</button>}
          {recent && !noteAttachment && <button onClick={() => example(`@${recent} #note 회의 메모`)}>@{recent} #note 회의 메모</button>}
        </div>
        <div className="syntax">
          <span className="lbl">문법</span>
          <code>@프로젝트</code><span>그 프로젝트에서 새 작업 시작</span>
          <code>@프로젝트#2</code><span>그 프로젝트의 2번 작업 이어가기</span>
          <code>@프로젝트 #note 제목</code><span>프로젝트에 메모 만들기</span>
          <code>#new</code><span>같은 프로젝트에서 새 작업 시작 (이전 대화 없이)</span>
          <code>@이름:/경로</code><span>프로젝트를 만들고 새 작업 시작</span>
          <code>#auto</code><span>자동 승인 (새 작업 기본, agy는 필요할 때 확인)</span>
          <code>#ask</code><span>도구 실행 확인 (agy는 설정에 따라 확인)</span>
          {ENGINES.map((e) => <Fragment key={e}><code>#{e}</code><span>새 작업을 {ENGINE_INFO[e].tagLabel}로{e === DEFAULT_ENGINE ? ' (기본)' : ''}</span></Fragment>)}
          {ENGINES.map((e) => <Fragment key={e}><code>{modelTagsOf(e)}</code><span>{modelHelpOf(e)} (작업에 유지)</span></Fragment>)}
          <code>#low … #max</code><span>effort 고르기 (작업에 유지, {effortNote()})</span>
          <code>#write</code><span>공유 프로젝트에서 이 요청에만 쓰기 허용 (맨 앞에 쓰거나 버튼으로 전환)</span>
          <code>#스킬이름</code><span>데스크 스킬을 이 메시지에만 사용</span>
          <code>#repeat</code><span>반복 예약 · {'{now+1h}'} 지금부터 매시간 · {'{09:00+1d}'} 다음 9시부터 매일</span>
          <code>#later</code><span>실행 중이면 현재 턴이 끝난 뒤 전송 · 스레드 입력창에서 #later {'{+2m}'}로 전송 예약</span>
          <code>#now</code><span>실행 중인 턴에 바로 끼워넣기</span>
          <code>#fork</code><span>작업의 대화를 이어받은 새 작업으로 동시에 진행</span>
        </div>
      </div>
    </aside>
  );
}

// ── 스레드 입력창 ──

export function SubmitShortcut({ className }: { className?: string }) {
  const enterSends = useEnterSends();
  return <span className={className} aria-label={enterSends ? 'Enter로 전송 · Shift+Enter로 줄바꿈' : 'Command 또는 Control Enter로 전송'}>
    {!enterSends && <kbd>⌘</kbd>}<kbd>↵</kbd>{enterSends && <> · <kbd>⇧</kbd><kbd>↵</kbd> 줄바꿈</>}
  </span>;
}

export function ReplyComposer({ stopTitle = '중단 (s) · 대기 중인 메시지도 취소', submitHint, submitLabel, submitDisabled, onSendClick, onStop, stopRef, children, attachments, ...input }:
  Omit<Parameters<typeof ComposeField>[0], 'mentions' | 'rows' | 'completionSlot'> & {
    submitHint?: ReactNode; submitLabel: string; stopTitle?: string; submitDisabled: boolean; onSendClick: () => void; onStop?: () => void;
    stopRef?: RefObject<HTMLButtonElement | null>; children?: ReactNode; attachments?: ReactNode;
  }) {
  const [completionSlot,setCompletionSlot] = useState<HTMLDivElement | null>(null);
  const fileUploads = useFileUploadBlock();
  const compactMeasure = useRef<HTMLSpanElement>(null);
  const editor = <ComposeField {...input} compactMeasure={input.inlineReply ? compactMeasure : undefined} onFileUploadingChange={fileUploads.changed} onSubmit={queuedShortcut => { if (!fileUploads.blocked()) input.onSubmit(queuedShortcut); }} completionSlot={completionSlot} mentions="refer" rows={input.inlineReply ? 1 : 2} />;
  const SubmitIcon = input.inlineReply && (submitLabel === '전송' ? ArrowUp : submitLabel === '대기' ? ArrowUpToLine : null);
  const tools = <div className="reply-tools">
      {attachments}
      <div className="spacer completion-slot" ref={setCompletionSlot} />
      {submitHint && !input.value && <span className="send-hint" onMouseDown={e => e.preventDefault()} onClick={() => input.inputRef.current?.focus()}>{submitHint}</span>}
      {onStop && <button ref={stopRef} className="btn stop-btn" title={stopTitle} aria-label="중단" aria-keyshortcuts="s" onClick={onStop}><Square aria-hidden="true" />{!input.inlineReply && <kbd>s</kbd>}</button>}
      <button className="btn primary" title={input.inlineReply && submitLabel === '대기' ? '대기열에 추가' : submitLabel} aria-label={submitLabel} disabled={submitDisabled || fileUploads.uploading} onClick={() => { if (!fileUploads.blocked()) onSendClick(); }}>{SubmitIcon ? <SubmitIcon aria-hidden="true" /> : submitLabel}</button>
      {!input.inlineReply && <SubmitShortcut />}
    </div>;
  if (!input.inlineReply) return <>{editor}{children}{tools}</>;
  return <>
    <div className="inline-reply">
      {editor}{tools}
      <span ref={compactMeasure} className="reply-measure" aria-hidden="true">{input.value.includes('\n') ? '' : input.value}</span>
    </div>
    {children}
  </>;
}

/**
 * The hub answers a reply at once, or within 3.5 seconds as waiting when it is for another hub; looking up
 * a mentioned project over SSH takes up to 20 more. Past this the answer is most likely lost.
 */
const REPLY_WAIT_MS = 30_000;
type ReplyDraft = { text: string; pick?: Delivery | null };
function replyDraftText(draft: ReplyDraft | undefined | null) {
  const text = draft?.text ?? '';
  // Older clients stored the delivery button separately. Make that choice editable as a tag.
  return draft?.pick && text.trim() && !parseScheduledReply(text) && !parseCompose(text, [], false).delivery
    ? `#${draft.pick}\n${text}` : text;
}

export function subscribeEditorFocus(update: () => void) {
  document.addEventListener('focusin', update);
  document.addEventListener('focusout', update);
  return () => {
    document.removeEventListener('focusin', update);
    document.removeEventListener('focusout', update);
  };
}
export const editorFocused = () => isEditingTarget(document.activeElement);

/** A reservation that may have arrived, by draft key: the same one sent again, also from a box opened again, is the same request. */
const reservations = new Map<string, { whole: string; at: ScheduleTime; operation: string; session?: string; /** An earlier try got no clear answer. */ unsure?: boolean }>();
/** The hub looks for an accepted request with the same ID before it judges a new one: a 400, or another session, says there is none. */
const surelyRefused = (error: unknown, unsure?: boolean) => error instanceof ApiError &&
  (error.status === 400 || error.status === 409 && error.message === SCHEDULE_SESSION_CHANGED || !unsure && !error.retried && error.status > 400 && error.status < 500 && error.status !== 408);
const sameDraft = (a: ReplyDraft, b: ReplyDraft) => a.text === b.text && (a.pick ?? null) === (b.pick ?? null);

export function ReplyBox({ task, stopShortcutActive, projects, tasks, inputRef, onError, onSend, onEscape, onBeforeResize }: {
  stopShortcutActive: boolean;
  task: TaskView; inputRef: RefObject<DeskInput | null>; onError: (msg: string) => void;
  /** For @mentions: naming another project or task lets this task's agent ask it (desk_request) without a card. */
  projects: Project[]; tasks: TaskView[];
  /** Right before a message goes out (its event can arrive before the reply); the thread then follows it. */
  onSend?: () => void;
  onEscape?: () => void;
  onBeforeResize?: () => (() => void) | undefined;
}) {
  // Mounted per task (keyed by its id): the box restores the task's unsent reply and keeps it as a
  // draft until it is sent, across other threads and reloads.
  const answerTarget = useAnswerTarget(task.id);
  const enterSends = useEnterSends();
  const sendKey = enterSends ? 'Enter' : /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ + ↩' : 'Ctrl + Enter';
  useEffect(() => {
    if (answerTarget) inputRef.current?.focus();
    const focus = (event: Event) => { if ((event as CustomEvent).detail?.taskId === task.id) inputRef.current?.focus(); };
    window.addEventListener(ANSWER_COMPOSE, focus);
    return () => window.removeEventListener(ANSWER_COMPOSE, focus);
  }, [answerTarget, inputRef, task.id]);
  const draftKey = `reply:${task.id}`;
  const images = useImageAttachments(draftKey);
  const [draft, updateDraft] = useState<ReplyDraft>(() => getDraft<ReplyDraft>(draftKey) ?? { text: '' });
  const text = answerTarget ? draft.text : replyDraftText(draft);
  // What the box holds, also before it is drawn.
  const written = useRef(draft);
  const write = (next: ReplyDraft) => { written.current = next; updateDraft(next); };
  const setText = (value: string) => write({ text: value });
  // Shared by every box of this thread in this window: one opened again knows that its text is still going out.
  const { busy } = useSending(draftKey), unanswered = useUnanswered(draftKey);
  const shortcut = useRef(new QueuedShortcut());
  const mounted = useRef(true);
  const edited = () => { shortcut.current.reset(); if (!isUnanswered(draftKey)) reservations.delete(draftKey); };
  /** Another thread may be open by the time an answer comes. */
  const tell = (message: string) => onError(mounted.current ? message : `‘${task.title.length > 40 ? task.title.slice(0, 40) + '…' : task.title}’ 스레드: ${message}`);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; shortcut.current.reset(); };
  }, []);
  useEffect(() => { setDraft(draftKey, draft, { taskId: task.id, empty: !draft.text.trim() }); }, [draftKey, draft, task.id]);
  useDraftSync<ReplyDraft>(draftKey, (v) => { edited(); write(v ?? { text: '' }); });
  const skills = useSkills(splitId(task.id)[0]);
  const inventory = useModelCatalogs(splitId(task.id)[0]);
  const modelTags = catalogModelTags(catalogsForTarget(inventory.runners,{runnerId:task.runner_id && splitId(task.runner_id)[1]}),skillNames(skills));
  const [previewRevision, refreshSchedule] = useState(0);
  const schedule = useMemo(() => {
    const previewAt=Date.now();
    const value=parseScheduledReply(text,previewAt);
    return value && {...value,previewAt};
  }, [text, previewRevision]);
  const scheduled = schedule && 'at' in schedule ? schedule : undefined;
  const c = parseCompose(scheduled?.text ?? text, skillNames(skills), false,modelTags);
  const scheduleError = schedule && (answerTarget ? '질문에 답하는 동안에는 메시지를 예약할 수 없습니다'
    : 'error' in schedule ? schedule.error : c.body !== schedule.text.trim() ? scheduledReplyPlainText : null);
  const name = engineName(task.engine);
  const delivery = schedule ? 'later' : c.delivery ?? undefined;
  // #new picks its own engine by tag (else this task's); #fork and plain replies stay on this task's.
  const fresh = delivery === 'new';
  const branch = fresh || delivery === 'fork';
  const taskEngine = (task.engine ?? DEFAULT_ENGINE) as EngineName;
  const otherEngine = !fresh && !!c.engine && c.engine !== taskEngine;
  const modelTag = !!(c.model || c.effort);
  const problem = c.problem ?? modelProblem(fresh ? wantedEngine(c) ?? taskEngine : taskEngine, c);
  const content = !!(c.body || c.skills.length || images.images.length);
  const running = isRunning(task);
  const editing = useSyncExternalStore(subscribeEditorFocus, editorFocused, () => false);
  const sendHint = running
    ? <><span className="queue-label">대기열에 추가 </span>{sendKey}{stopShortcutActive && !editing && ' · 중단 s'}</>
    : sendKey;
  const ok = !scheduleError && !otherEngine && !problem && !!(c.body || c.mode || modelTag || c.skills.length || images.images.length) && !(branch && !content);

  const send = async (body: string, attempt?: { at: ScheduleTime; operation: string; session?: string; unsure?: boolean }):Promise<({task_id:string;shared_pending?:boolean}&MessageReceipt)|null> => {
    try { return attempt ? await api.scheduleReply(task.id, body, attempt.at, attempt.operation, attempt.session) : await api.send(task.id, body); }
    catch (e) {
      if (e instanceof SharedPending) return {task_id:task.id,shared_pending:true};
      // Sent again after a sure refusal, it is another reservation, with its time counted anew.
      if (attempt && !surelyRefused(e, attempt.unsure)) attempt.unsure = true;
      else if (attempt && reservations.get(draftKey) === attempt) reservations.delete(draftKey);
      tell(e instanceof Error ? e.message : String(e)); return null;
    }
  };
  const elsewhere = () => { shortcut.current.reset(); tell('다른 창에서 이 스레드에 전송하는 중입니다. 잠시 뒤 다시 시도해 주세요.'); };
  /** One request of this thread at a time. Without an answer the box is freed, as the reply may never have arrived. */
  const once = (work: () => Promise<boolean>) => sendWithin(draftKey, REPLY_WAIT_MS, work, done => {
    // The next press must send, not wait for this request.
    shortcut.current.reset();
    markUnanswered(draftKey, done);
    tell('응답이 없습니다. 이미 전송됐을 수 있으니 스레드를 확인해 주세요.');
  }, elsewhere);
  const promote = async (target: QueuedTarget | null) => {
    if (!target) return;
    await sendWithin(draftKey, REPLY_WAIT_MS, async () => {
      try { await api.sendQueuedNow(target.taskId, target.queuedId); }
      catch (e) { tell(e instanceof Error ? e.message : String(e)); }
    }, () => tell('바로 보내기의 응답이 없습니다. 대기열을 확인해 주세요.'), elsewhere);
  };
  /** Empties what was sent, unless another text is there by now. A box opened again meanwhile has to be told. */
  const clearSent = (submitted: ReplyDraft) => {
    if (!sameDraft(mounted.current ? written.current : getDraft<ReplyDraft>(draftKey) ?? { text: '' }, submitted)) return;
    // Emptied first: saving may bring back what another window wrote.
    if (mounted.current) { setText(''); setDraft(draftKey, null, { empty: true, now: true }); }
    else setSharedDraft(draftKey, null, { empty: true, now: true });
  };
  const lastImageSet = useRef<string>(undefined);
  const submit = async (fromShortcut = false) => {
    const attached = draftImages(draftKey);
    const imageSet = attached.map(image => image.id).join(',');
    if (imageSet !== (lastImageSet.current ?? imageSet)) edited();
    lastImageSet.current = imageSet;
    if (attached.some(image => image.status !== 'ready')) return;
    if (attached.length && (answerTarget || splitId(task.id)[0] || task.runner_id?.startsWith('remote-'))) {
      onError('첨부 이미지는 이 허브의 에이전트 지시에만 보낼 수 있습니다'); return;
    }
    if (answerTarget) {
      if (isSending(draftKey) || !text.trim() || schedule || c.problem) return;
      shortcut.current.reset();
      await once(async () => {
        try { await submitAnswer(answerTarget, text); clearSent(draft); return true; }
        catch (e) { tell(e instanceof Error ? e.message : String(e)); return false; }
      });
      return;
    }
    if (task.source === 'external') return;
    if (fromShortcut && shortcut.current.active) { await promote(shortcut.current.repeat()); return; }
    if (!ok || isSending(draftKey)) return;
    shortcut.current.reset();
    const reservation = schedule && parseScheduledReply(text);
    if (reservation && "error" in reservation) { refreshSchedule(n => n + 1); onError(reservation.error); return; }
    const whole = withImages(text, attached), kept = reservations.get(draftKey), again = kept?.whole === whole ? kept : undefined;
    if (!again && scheduled?.repeat && reservation?.repeat &&
        (repeatCount(scheduled.repeat, scheduled.at, scheduled.adjusted?schedule?.previewAt:undefined) !== repeatCount(reservation.repeat, reservation.at, reservation.adjusted?Date.now():undefined)
          || (scheduled.clockStart && scheduled.at!==reservation.at) || scheduled.adjusted!==reservation.adjusted)) {
      refreshSchedule(n => n + 1);
      onError('시작 시각이나 남은 전송 횟수가 달라졌습니다. 새 일정을 확인하고 다시 예약해 주세요.');
      return;
    }
    const request = !reservation && fromShortcut && content && !branch && delivery !== 'now' ? shortcut.current.begin(task.id) : null;
    if (!reservation) onSend?.();
    const attempt = reservation ? again ?? { whole, at: scheduleTime(reservation), operation: workspaceOperationId(), session: task.reply_session_id } : undefined;
    let next: QueuedTarget | null = null;
    await once(async () => {
      if (attempt) { attempt.unsure ||= !!again && isUnanswered(draftKey); reservations.set(draftKey, attempt); }
      const r = await send(withImages(reservation ? reservation.text : text, attached), attempt);
      if (!r) { if (request !== null) shortcut.current.finish(request); return false; }
      if (attempt && reservations.get(draftKey) === attempt) reservations.delete(draftKey);
      removeImages(draftKey,attached.map(image => image.id));
      // A second window may add an image without blurring this editor. Only a
      // genuinely empty remainder can repeat the previous queue shortcut.
      const remaining = draftImages(draftKey);
      if (remaining.length) edited();
      lastImageSet.current = remaining.map(image => image.id).join(',');
      // An image added meanwhile is for the next message.
      clearSent(draft);
      if (request !== null) next = shortcut.current.finish(request, r.task_id === task.id ? r.queued_id : undefined);
      return true;
    });
    await promote(next);
  };

  /** Takes a queued message out of the queue into the box, above anything already typed there. */
  const editQueued = async (q: { id: string; text: string; scheduled_at?: string; repeat?:Series }) => {
    edited();
    // Preserve the original before any durable DELETE, including thread switches and timeouts.
    const message = q.scheduled_at ? scheduledReplyDraft(q.scheduled_at, q.text, q.repeat) : q.text;
    const next = text.trim() ? `${message}\n${text}` : message;
    setDraft(draftKey, { text: next }, { taskId: task.id, empty: false });
    const input = inputRef.current;
    if (input && 'replaceRange' in input) input.replaceRange(0, editorText(text).length, next);
    else setText(next);
    requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.setSelectionRange(message.length, message.length); });
    try { await api.cancelQueued(task.id, q.id); }
    catch (e) {
      onError(e instanceof SharedPending
        ? '편집할 내용을 입력창에 보존했습니다. 대기열 삭제는 전달 대기 중이니 항목이 사라진 뒤 다시 보내 주세요.'
        : `편집할 내용은 보존했지만 대기열에서 빼지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const warning = c.problem ?? scheduleError
    ?? (otherEngine ? `이 작업은 ${name}로 진행 중입니다. 엔진은 새 작업에서만 고를 수 있습니다.`
      : problem ? `${problem}.`
      : branch && !content ? `#${delivery}로 맡길 지시를 함께 쓰세요.` : null);
  const resend = unanswered && !busy && (text.trim() || images.images.length) && !warning;
  const answering = !!answerTarget && answerPending(task.id);
  const waitingCount = task.queued?.filter(q => !q.scheduled_at).length ?? 0;

  return (
    <div className="reply-box" data-answer-task={task.id}>
      {(task.queued ?? []).length > 0 && (
        <ol className="queued" aria-label="대기 중인 메시지">
          {(task.queued ?? []).map((q, i) => (
            <li key={q.id} className={q.repeat?'repeating':undefined}>
              {q.repeat && q.scheduled_at && <span className="repeat-rule">↻ {repeatLabel(q.repeat,q.scheduled_at)} · 대기열 등록 {q.repeat.sent}회</span>}
              <span className="n">{q.repeat?.paused ? '일시정지' : q.scheduled_at ? `${q.repeat?'다음':'예약'} ${scheduledTime.format(new Date(q.scheduled_at))}` : `대기 ${i + 1}`}</span>
              {q.kind ? <span className="t" title={q.text}>{q.kind === 'reset' ? '컨텍스트 재구성: 새 세션으로 넘기기' : '컨텍스트 재구성: 정리본 요청'}</span>
                : <span className="t" title={q.text}>{q.text}</span>}
              <span className="q-acts">
                {!q.scheduled_at && <><button className="icon-btn" disabled={i === 0} title="먼저 보내기"
                  aria-label="먼저 보내기" onClick={() => api.moveQueued(task.id, q.id, i - 1).catch((e) => onError(e.message))}><ArrowUp /></button>
                <button className="icon-btn" disabled={i === waitingCount - 1} title="나중에 보내기"
                  aria-label="나중에 보내기" onClick={() => api.moveQueued(task.id, q.id, i + 1).catch((e) => onError(e.message))}><ArrowDown /></button></>}
                {!q.kind && <>
                  {q.repeat && <button className="link" title="이미 대기열에 들어간 메시지는 유지됩니다" onClick={()=>api.pauseSeries(task.id,q.id,!q.repeat?.paused).catch(e=>onError(e.message))}>{q.repeat.paused?'재개':'일시정지'}</button>}
                  <button className="link" title={q.repeat?'반복 일정은 유지하고 한 번 더 전송':running ? '실행 중인 턴에 바로 끼워넣기 (#now)' : '바로 전송'}
                    onClick={() => { shortcut.current.reset(); api.sendQueuedNow(task.id, q.id).catch((e) => onError(e.message)); }}>지금 전송</button>
                  {q.channel_entry_count === undefined && q.note_context_count === undefined &&
                    <button className="link" title="대기열에서 빼서 입력창에서 고치기" onClick={() => void editQueued(q)}>편집</button>}
                  {q.channel_entry_count !== undefined && <span className="muted small">채널 자료 {q.channel_entry_count}개</span>}
                  {q.note_context_count !== undefined && <span className="muted small">첨부 메모 {q.note_context_count}개</span>}
                </>}
                <button className="link" onClick={() => { shortcut.current.reset(); api.cancelQueued(task.id, q.id).catch((e) => onError(e.message)); }}>취소</button>
              </span>
            </li>
          ))}
        </ol>
      )}
      <AnswerDestination taskId={task.id} />
      <ReplyComposer inlineReply attachments={<ImageAttachments key={draftKey} draft={draftKey} images={images.images} disabled={busy} onEdit={edited} />} imageDraft={draftKey} onImageEdit={edited} imageDisabled={busy || !!answerTarget || task.source === 'external'} value={text} onChange={(value) => { edited(); write(answerTarget ? { ...written.current, text: value } : { text: value }); }} onSubmit={queuedShortcut => void submit(queuedShortcut ?? true)} onEscape={onEscape} onBlur={() => shortcut.current.reset()} inputRef={inputRef} onBeforeResize={onBeforeResize}
        projects={projects} tasks={tasks} source={splitId(task.id)[0]} runnerId={task.runner_id} completionTask={task}
        placeholder={answerTarget ? '선택한 질문에 답하세요…' : task.source === 'external' ? '위 질문에서 ‘입력창에서 답하기’를 선택하세요…' : ''}
        submitHint={!answerTarget && task.source !== 'external' ? sendHint : undefined}
        submitLabel={answerTarget ? '답변 반영' : schedule ? '예약' : branch ? DELIVERY_LABEL[delivery] : running && delivery !== 'now' && content ? '대기' : '전송'}
        submitDisabled={busy || answering || images.blocked || (!!images.images.length && (!!answerTarget || !!splitId(task.id)[0] || !!task.runner_id?.startsWith('remote-'))) || (answerTarget ? !text.trim() || !!schedule || !!c.problem : task.source === 'external' || !ok)}
        onSendClick={() => void submit()} onStop={!answerTarget && task.source !== 'external' && running ? () => void api.interrupt(task.id).catch(e => onError(e.message)) : undefined}>
        {scheduled && !warning && <div className="reply-note" role="status">{scheduled.adjusted && '예정 시각이 지나 지금 한 번 전송하고 원래 주기로 이어갑니다. '}{scheduled.repeat ? '↻ '+repeatLabel(scheduled.repeat,scheduled.at,scheduled.adjusted?schedule?.previewAt:undefined)+' · 첫 전송 ' : '예약 '}{scheduled.immediate||scheduled.adjusted?'지금':scheduledTime.format(new Date(scheduled.at))}</div>}
        {resend && <div className="reply-note warn" role="status">앞서 보낸 글의 응답이 없습니다. 이미 전송됐을 수 있으니 {answering ? '스레드를 확인해 주세요. 응답이 오기 전에는 이 질문에 다시 답할 수 없습니다.' : '스레드를 확인한 뒤 다시 보내 주세요.'}</div>}
        {warning && <div className="reply-note warn">{warning}</div>}
      </ReplyComposer>
    </div>
  );
}

// ── 거절 사유 ──

export function DenyDialog({ approval, onClose, onDone, onResolve }: {
  approval: Approval; onClose: () => void; onDone: () => void;
  onResolve: (approval: Approval, message: string) => Promise<void>;
}) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { area.current?.focus(); }, []);
  const submit = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      await onResolve(approval, text.trim());
      onDone();
    }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { submitting.current = false; setBusy(false); }
  };
  return (
    <Modal title="거절 사유" onClose={onClose}>
      <div className="form">
        <blockquote className="quote"><b>{approval.tool_name}</b> 실행을 거절합니다.
          <pre className="deny-target">{toolSummary(approval.tool_name, approval.input)}</pre>
        </blockquote>
        <textarea ref={area} disabled={busy} className="input" rows={3} value={text} placeholder="에이전트에게 전달할 거절 사유 (비워도 됨)"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (!imeKey(e.nativeEvent) && !e.defaultPrevented && !e.repeat && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit(); } }} />
        {error && <p className="error" role="alert">{error}</p>}
        <div className="form-actions">
          <span className="muted"><kbd>⌘</kbd><kbd>↵</kbd> 거절 · Esc 취소</span>
          <span className="spacer" />
          <button className="btn" onClick={onClose}>취소</button>
          <button className="btn danger" disabled={busy} onClick={submit}>{busy ? '전송 중…' : error ? '다시 거절' : '거절'}</button>
        </div>
      </div>
    </Modal>
  );
}
