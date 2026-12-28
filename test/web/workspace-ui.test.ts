import * as projectAddress from '../../web/src/projectAddress.ts';
import * as collaborationLinks from '../../web/src/collaborationLinks.ts';
import * as markdownEdit from '../../web/src/markdownEdit.ts';
import * as notifyTasks from '../../web/src/notifyTasks.ts';
import * as threadUsage from '../../web/src/threadUsage.ts';
import * as taskColors from '../../web/src/task-colors.ts';
import * as layout from '../../web/src/layout.ts';
import { createModelLookup } from '../../web/src/feedDerivations.ts';
import assert from 'node:assert/strict';
import * as federation from '../../web/src/federation.ts';
import * as draftRetention from '../../web/src/draftRetention.ts';
import * as posts from '../../web/src/posts.ts';
import * as feedCache from '../../web/src/feedCache.ts';
import * as noteEvents from '../../web/src/noteEvents.ts';
import * as keys from '../../web/src/keys.ts';
import * as editorIndent from '../../web/src/editorIndent.ts';
import * as composeSubmit from '../../web/src/composeSubmit.ts';
import * as remote from '../../shared/remote.ts';
import * as emacsKeys from '../../web/src/emacsKeys.ts';
import * as slackEmoji from '../../web/src/slackEmoji.ts';
import * as documentLinks from '../../web/src/documentLinks.ts';
import type { HubEvent } from '../../web/src/types.ts';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as compose from '../../shared/compose.ts';
import * as modelCatalog from '../../shared/model-catalog.ts';
import * as format from '../../web/src/format.ts';
import * as scheduledReply from '../../shared/scheduled-reply.ts';
import * as runnerUsage from '../../shared/runner-usage.ts';
import * as questionInput from '../../shared/question-input.ts';
import * as sharedPlan from '../../web/src/sharedPlan.ts';
import * as sharedProjects from '../../web/src/sharedProjects.ts';
import * as sharedTarget from '../../web/src/sharedTarget.ts';
import * as searchQuery from '../../shared/search-query.ts';

// Execute the real browser modules with deterministic hooks and browser boundaries.
function load(file: string, imports: Record<string, unknown>, globals: Record<string, unknown> = {}, extra = ''): any {
  if (file === 'Compose.tsx') globals = {navigator:{platform:'MacIntel'},...globals};
  if (file === 'ThreadUsage.tsx') globals = {document:{body:{}},...globals};
  imports = {'./editorHeight.ts':{useEditorHeight:()=>({remember:false,rows:{}}),saveEditorHeight(){},trackEditorHeight(){return ()=>{};}},'react-dom':{createPortal:(node:unknown)=>node},'./composeSubmit.ts':composeSubmit,'./booleanSetting.ts':{useEnterSends:()=>false,useThreadAutoScroll:()=>true,useMarkdownAssist:()=>true},...imports};
  const source = readFileSync(new URL(`../../web/src/${file}`, import.meta.url), 'utf8') + extra;
  imports={ './pathCompletion.ts':{pathToken:()=>null,usePathCompletion:()=>null}, './modelCatalogs.ts':{useModelCatalogs:()=>({runners:[],loading:false,error:'',refresh(){}})},'../../shared/model-catalog.ts':modelCatalog,'../../shared/search-query.ts':searchQuery,'../../shared/scheduled-reply.ts':scheduledReply,'./sourceStream.ts':{openSourceStream:()=>new (globals.EventSource as any)()},'./answerComposer.tsx':{useAnswerTarget:()=>undefined,AnswerDestination:()=>null},'./federation.ts':federation,'./sharedProjects.ts':sharedProjects,'./draftRetention.ts':draftRetention,'./sharedPlan.ts':sharedPlan,'./sharedTarget.ts':sharedTarget,'./sharedEngines.ts':{sharedModelTags:()=>({})},'./SharedOptions.tsx':{SharedRefusal:()=>null},'./SharedStart.tsx':{storedStart(){},mergeStart(){},useSharedStart:()=>({busy:false,edited(){}})},'./Workspaces.tsx':{useSources:()=>[],useAllSources:()=>[]},'./noteEvents.ts':noteEvents,'./NotePreview.tsx':{NotePreview:()=>null},'./subagents.tsx':{reportSubagent(){},SubagentChips:()=>null},'./layout.ts':layout,'./threadUsage.ts':threadUsage,'../../shared/runner-usage.ts':runnerUsage,...imports};
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const context = { window: { addEventListener() {}, removeEventListener() {} }, exports: {}, require: (name: string) => {
    if (name === './usageReader.ts' && !(name in imports)) return load('usageReader.ts', {}, globals);
    if (name === './AccountProfiles.tsx' && !(name in imports)) return {TaskAccountProfile:'TaskAccountProfile'};
    if (name === './ThreadUsage.tsx' && !(name in imports)) return { ThreadUsage: 'ThreadUsage' };
    if (name === './Select.tsx') return {Select:'select'};
    if (name === './sending.ts' && !(name in imports)) return load('sending.ts', {react: imports.react}, {setTimeout, clearTimeout, ...globals});
    if (name === './projectAddress.ts') return projectAddress;
    if (name === './collaborationLinks.ts') return collaborationLinks;
    if (name === './keys.ts') return keys;
    if (name === './markdownEdit.ts') return markdownEdit;
    if (name === '../../shared/remote.ts') return remote;
    if (name === './emacsKeys.ts') return emacsKeys;
    if (name === './imageAttachments.tsx' && !(name in imports)) return {useImageAttachments:()=>({images:[],blocked:false}),draftImages:()=>[],withImages:(text:string)=>text,removeImages(){},ImageAttachments:()=>null};
    if (name === './slackEmoji.ts') return slackEmoji;
    if (name === './EditorInput.tsx' && !(name in imports)) return { EditorInput: () => null, editorText: (text: string) => text, inputElement: (input: any) => input?.element ?? input };
    if (name === './format.ts' && !(name in imports)) return format;
    assert.ok(name in imports, `missing mock: ${name}`);
    return imports[name];
  }, ...globals };
  runInNewContext(code, context);
  return context.exports;
}

function hooks() {
  const slots: any[] = [];
  let cursor = 0, effects: (() => void)[] = [];
  const react = {
    useSyncExternalStore<T>(_subscribe: unknown, snapshot: () => T, serverSnapshot = snapshot) { return serverSnapshot(); },
    useState(initial: any) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], (value: any) => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }];
    },
    useRef(value: any) { const i = cursor++; return slots[i] ??= { current: value }; },
    useReducer(reduce: (state: number) => number, initial: number) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], () => { slots[i] = reduce(slots[i]); }];
    },
    useMemo(fn: () => any) { return fn(); },
    useCallback(fn:any,deps:any[]) {const i=cursor++,old=slots[i];if(!old||!deps.every((v,j)=>Object.is(v,old.deps[j])))slots[i]={deps,fn};return slots[i].fn;},
    useEffect(fn: () => any, deps: any[]) {
      const i = cursor++, old = slots[i];
      if (old && deps.every((v, j) => Object.is(v, old.deps[j]))) return;
      effects.push(() => { old?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
    },
  };
  return { react: {...react, useLayoutEffect:react.useEffect}, render<T>(fn: () => T): T {
    cursor = 0; const value = fn(); const pending = effects; effects = []; pending.forEach(f => f()); return value;
  }, unmount() { slots.forEach(slot => slot?.cleanup?.()); } };
}

function workspace(id: string) {
  return { workspaceId: id, workspaceKey: (key: string) => id ? `${key}.workspace.${id}` : key };
}

test('Enter sending preference persists, follows other tabs and survives unavailable storage', () => {
  const events: Record<string, (event: any) => void> = {};
  let stored: string | null = null, blocked = false, notices = 0;
  let unsubscribe: (() => void) | undefined;
  const store = load('booleanSetting.ts', {
    react: { useSyncExternalStore: (subscribe: (listener: () => void) => () => void, snapshot: () => boolean) => {
      unsubscribe ??= subscribe(() => { notices++; });
      return snapshot();
    } },
  }, {
    localStorage: { getItem: () => stored, setItem: (_key: string, value: string) => {
      if (blocked) throw new Error('storage unavailable');
      stored = value;
    } },
    window: { addEventListener: (name: string, listener: (event: any) => void) => { events[name] = listener; },
      removeEventListener: (name: string) => { delete events[name]; } },
  });
  assert.equal(store.useEnterSends(), false);
  store.setEnterSends(true);
  assert.equal(stored, 'on');
  assert.equal(store.useEnterSends(), true);
  assert.equal(notices, 1);
  events.storage({ key: 'unrelated', newValue: 'off' });
  assert.equal(store.useEnterSends(), true);
  stored = 'off'; events.storage({ key: 'agent-desk.enter-sends', newValue: stored });
  assert.equal(store.useEnterSends(), false);
  unsubscribe!(); unsubscribe = undefined;
  stored = 'on';
  assert.equal(store.useEnterSends(), true, 'a setting changed while no subscriber existed is refreshed');
  blocked = true;
  store.setEnterSends(false);
  unsubscribe!(); unsubscribe = undefined;
  assert.equal(store.useEnterSends(), false, 'failed writes remain usable in this tab');
  events.storage({ key: null, newValue: null });
  assert.equal(store.useEnterSends(), false);
  unsubscribe!();
});

test('clearing the reference pane closes it, resets the document focus and preserves another thread', () => {
  const h = hooks(), saved = new Map<string, string>(), gone = new Set<string>();
  const { useThreadReferences } = load('threadReferences.ts', { react: h.react, './workspace.ts': workspace(''), './documentLinks.ts': documentLinks }, {
    localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) },
  });
  const render = (task: string) => h.render(() => useThreadReferences(task, gone));
  render('other').toggle(10);
  const first = render('current');
  first.toggle(20);
  first.addFile('current', '/preview.md');
  const open = render('current');
  assert.equal(open.open, true);
  assert.equal(open.fileFocus?.href, '/preview.md');
  open.clear();
  const cleared = render('current');
  assert.equal(cleared.open, false);
  assert.equal(cleared.ids.length, 0);
  assert.equal(cleared.files, undefined);
  assert.equal(cleared.fileFocus, undefined);
  assert.equal(render('other').ids[0], 10);
  cleared.show(true);
  assert.equal(render('current').open, false, 'an empty pane cannot be reopened');
  render('current').addFile('current', '/preview.md');
  render('current').toggle(20);
  render('current').removeFile('/preview.md');
  assert.equal(render('current').open, true, 'a remaining post keeps the pane open');
  render('current').toggle(20);
  assert.equal(render('current').open, false, 'removing the last post closes the pane');
  render('current').addFile('current', '/preview.md');
  render('current').toggle(20);
  render('current').toggle(20);
  assert.equal(render('current').open, true, 'a remaining document keeps the pane open');
  render('current').removeFile('/preview.md');
  assert.equal(render('current').open, false, 'removing the last document closes the pane');
  assert.equal(render('other').open, true, 'another thread is unaffected');
});

const askOptions = [{ label: '표준' }];
test('durable deletion intent hides stale tasks and restores a rejected deletion', async () => {
  const h = hooks();
  let next: any[] = [], poll = () => {}, finish: ((value:any)=>void) | undefined;
  const {useRemovalView} = load('useRemovalView.ts', {react:h.react}, {
    AbortController,
    fetch: async () => ({ok:true,headers:new Headers(),json:() => finish ? new Promise(resolve => {finish=resolve;}) : Promise.resolve(next)}),
    setTimeout:(fn:()=>void) => {poll=fn;return 1;}, clearTimeout() {},
  });
  const hub:any = {projects:[{id:'p'},{id:'other'}], tasks:new Map([['t',{id:'t',project_id:'p'}],['keep',{id:'keep',project_id:'other'}]]),
    approvals:new Map([['a',{task_id:'t'}]]), questions:new Map(), events:[{task_id:'t'}], gone:new Set(), connected:true};
  const render=()=>h.render(()=>useRemovalView(hub));
  assert.equal(render().tasks.size,0,'initial source state waits for durable deletion intent');
  await new Promise(resolve=>setImmediate(resolve));
  render().acceptRemoval('task','t','delete-1');
  assert.equal(render().tasks.has('t'),false);
  assert.equal(render().approvals.size,0);
  assert.equal(render().hiddenTasks.has('t'),true);
  assert.equal(render().gone.has('t'),false,'pending deletion must not discard drafts or history');
  assert.equal(hub.tasks.has('t'),true,'raw cached state is retained until the runner decides');
  next=[{id:'delete-1',taskId:'t',status:null}];poll();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(render().tasks.has('t'),false,'polling the durable queue preserves the hidden state');
  next=[{id:'delete-1',taskId:'t',status:403,error:'권한 없음'}];poll();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(render().tasks.has('t'),true);
  assert.match(render().removalError.message,/권한 없음/);
  render().acceptRemoval('task','t','delete-1');
  assert.equal(render().tasks.has('t'),true,'a late 202 response cannot overwrite the final rejection');
  next=[{id:'delete-project',projectId:'p',status:null}];poll();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(render().tasks.has('t'),false);
  assert.equal(render().projects.length,1);
  assert.equal(render().hiddenProjects.has('p'),true,'project mask also guards feeds before task metadata arrives');
  assert.equal(render().tasks.has('keep'),true);
  next=[{id:'delete-project',projectId:'p',status:200}];poll();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(render().tasks.has('t'),false,'an old snapshot cannot restore a confirmed deletion');
  hub.connected=false;assert.equal(render().connected,false,'unrelated hub state remains current');
  finish=()=>{};poll();await new Promise(resolve=>setImmediate(resolve));
  render().acceptRemoval('task','keep','delete-2');
  finish!([]);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(render().tasks.has('keep'),false,'a response started before deletion cannot reveal it');
  h.unmount();
});

function askCardHarness(questions: { question: string; options?: typeof askOptions; multiSelect?: boolean; secret?: boolean }[], stored = new Map<string, string>()) {
  const h = hooks();
  const react = { ...h.react, useSyncExternalStore<T>(_subscribe: unknown, snapshot: () => T) { return snapshot(); } };
  const jsx = (type: unknown, props: unknown) => ({ type, props });
  const imports = { react, 'react/jsx-runtime': { jsx, jsxs: jsx } };
  let flush = () => {};
  const drafts = load('drafts.ts', { ...imports, './workspace.ts': workspace('') }, {
    localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) },
    addEventListener: (name: string, listener: () => void) => { if (name === 'pagehide') flush = listener; },
    setTimeout: () => 1, clearTimeout() {},
  });
  const composer = load('answerComposer.tsx', { ...imports, './drafts.ts': drafts }, {
    window: { dispatchEvent() {} }, CustomEvent,
  });
  const answers: Record<string, string>[] = [];
  const module = load('AskCard.tsx', {
    ...imports, './drafts.ts': drafts, './answerComposer.tsx': composer, '../../shared/protocol.ts': {},
    '../../shared/question-input.ts': questionInput,
    './api.ts': { api: { resolve: async (_id: string, _allow: boolean, _message: string, answer: Record<string, string>) => { answers.push({ ...answer }); } } },
  });
  const taskId = 'task', approval = { id: 'approval' };
  const post = { taskId, event: { payload: { approvalId: approval.id, input: { questions } } } };
  const render = () => h.render(() => ({
    card: module.AskCard({ post, approval }), target: composer.useAnswerTarget(taskId),
  }));
  const option = (index: number, choice: number) => render().card.props.children[1][index].props.children[1].props.children.flat()[choice].props;
  return {
    option, answers,
    target: () => render().target?.title,
    ready: () => !render().card.props.children[2].props.children.at(-1).props.disabled,
    field: (index: number) => render().card.props.children[1][index].props.children[3],
    write: () => render().card.props.children[1][0].props.children[3].props.children[0].props.onClick(),
    send: async () => { render().card.props.children[2].props.children.at(-1).props.onClick(); await new Promise<void>(resolve => setImmediate(resolve)); },
    submit: (text: string) => composer.submitAnswer(render().target, text),
    reload() { flush(); h.unmount(); return askCardHarness(questions, stored); },
  };
}

test('AskCard keeps Other in the card, restores its draft and sends it explicitly', async () => {
  const x = askCardHarness([{ question: '첫 질문', options: askOptions }]);
  x.option(0, 0).onClick();
  x.option(0, 1).onClick();
  assert.equal(x.option(0, 0)['aria-checked'], false);
  assert.equal(x.option(0, 1)['aria-checked'], true);
  assert.equal(x.target(), undefined);
  assert.equal(x.ready(), false);
  assert.equal(x.field(0).type, 'textarea');
  x.field(0).props.onChange({ target: { value: '직접 입력' } });
  const reloaded = x.reload();
  assert.equal(reloaded.field(0).props.value, '직접 입력');
  assert.equal(reloaded.target(), undefined);
  assert.deepEqual(reloaded.answers, []);
  await reloaded.send();
  assert.deepEqual(reloaded.answers, [{ '첫 질문': '직접 입력' }]);
});

test('AskCard keeps a batch in the card and collects every answer', async () => {
  const x = askCardHarness([{ question: '첫 질문', options: askOptions, multiSelect: true }, { question: '둘째 질문' }]);
  x.option(0, 0).onClick();
  x.option(0, 1).onClick();
  x.field(0).props.onChange({ target: { value: '첫 번째 입력' } });
  assert.equal(x.option(0, 0)['aria-checked'], true);
  assert.equal(x.target(), undefined);
  assert.equal(x.ready(), false);
  x.field(1).props.onChange({ target: { value: '두 번째 입력' } });
  await x.send();
  assert.deepEqual(x.answers, [{ '첫 질문': '표준, 첫 번째 입력', '둘째 질문': '두 번째 입력' }]);
});

test('AskCard routes only a single non-secret open question to the reply composer', async () => {
  const stored = new Map([['agent-desk.drafts.v1', JSON.stringify({
    'answer-target:task': { taskId: 'task', value: { key: 'task:approval:approval', taskId: 'task', title: '이전 대상', index: 0 }, at: Date.now() },
  })]]);
  const x = askCardHarness([{ question: '열린 질문' }], stored);
  assert.equal(x.target(), undefined);
  x.write();
  assert.equal(x.target(), '열린 질문');
  await x.submit('답변');
  assert.deepEqual(x.answers, [{ '열린 질문': '답변' }]);
  const secret = askCardHarness([{ question: '비밀 질문', secret: true }]);
  assert.equal(secret.field(0).props.type, 'password');
  assert.equal(secret.target(), undefined);
});

function threadTitleHarness() {
  const h = hooks();
  const requests: { id: string; title: string; resolve: (task: any) => void; reject: (error: Error) => void }[] = [];
  const renamed: { id: string; title: string; revision: number }[] = [], notices: string[] = [];
  const moves: { id: string; projectId: string; resolve: (task: any) => void; reject: (error: Error) => void }[] = [];
  class SharedPending extends Error {}
  const jsx = (type: any, props: any) => ({ type, props });
  const runtime = { jsx, jsxs: jsx };
  const layout = load('ThreadLayout.tsx', { 'react/jsx-runtime': runtime });
  const module = load('ThreadHead.tsx', {
    './ThreadLayout.tsx': layout,
    './task-colors.ts': taskColors,
    react: h.react, 'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react': {},
    '../../shared/compose.ts': compose,
    './projects.ts': { modelShort: (s: string) => s, projectColor: () => '#123456' },
    './badges.tsx': { DraftBadge: 'DraftBadge', StatusBadge: 'StatusBadge', TerminalBadge: 'TerminalBadge' },
    './api.ts': { api: {
      renameTask: (id: string, title: string) => new Promise((resolve, reject) => requests.push({ id, title, resolve, reject })),
      moveTask: (id: string, projectId: string) => new Promise((resolve, reject) => moves.push({ id, projectId, resolve, reject })),
    } },
    './workspace.ts': { SharedPending },
  });
  const task = (id: string) => ({ id, title: `기존 ${id}`, project_id: 'project', project_name: 'project', seq: 1,
    status: 'done', engine: 'codex', source: 'app', live: false, runner_connected: true });
  const render = (current: any, projects: any[] = [], events: HubEvent[] = [], observation?: {model?: string; effort?: string}) => h.render(() => layout.ThreadHeader(module.ThreadHead({ task: current, project: undefined, projects, menuOpen: true, accountMenuSlot: {}, model: observation?.model, defaultEffort: observation?.effort,
    events, now: 0, draft: false, handoff: null, onClose() {}, onPin() {}, onHandoff() {}, onMenu() {},
    onNotice: (message: string) => notices.push(message), onRenamed: (id: string, title: string, revision: number) => renamed.push({ id, title, revision }) }).props));
  const find = (node: any, match: (node: any) => boolean): any => {
    if (!node || typeof node !== 'object') return undefined;
    if (match(node)) return node;
    for (const child of [node.props?.children].flat(Infinity)) { const found = find(child, match); if (found) return found; }
  };
  const titleButton = (tree: any) => find(tree, node => node.type === 'button' && node.props?.className === 'thread-title-button');
  const input = (tree: any) => find(tree, node => node.type === 'input' && node.props?.['aria-label'] === '작업 제목');
  const alert = (tree: any) => find(tree, node => node.props?.role === 'alert');
  const key = (name: string, composing = false) => ({ key: name, nativeEvent: { isComposing: composing }, preventDefault() {}, stopPropagation() {} });
  return { h, requests, moves, renamed, notices, SharedPending, task, render, titleButton, input, alert, key, find };
}
const settleTitle = () => new Promise<void>(resolve => setImmediate(resolve));

test('thread moves list only the current workspace, preserve the displayed cwd and guard duplicate submits', async () => {
  const x=threadTitleHarness(),task={...x.task('one'),cwd:'/original'};
  const projects=[{id:'project',name:'current'},{id:'destination',name:'destination',root_path:'/destination'},
    {id:'w:other:project',name:'other workspace',root_path:'/other'}];
  const render=()=>x.render(task,projects);
  const button=x.find(render(),n=>n.props?.['aria-label']==='프로젝트로 이동');
  button.props.onClick();
  let tree=render();
  assert.equal(x.find(tree,n=>n.type==='code')?.props.children,'/original');
  const select=x.find(tree,n=>n.type==='select');
  const options=select.props.children.flat(Infinity).filter((n:any)=>n?.type==='option');
  assert.deepEqual(Array.from(options,(n:any)=>n.props.value),['','destination']);
  select.props.onChange({target:{value:'destination'}});
  const form=x.find(render(),n=>n.type==='form');
  form.props.onSubmit({preventDefault(){}});form.props.onSubmit({preventDefault(){}});
  assert.equal(x.moves.length,1);
  assert.equal(x.moves[0].id,'one');assert.equal(x.moves[0].projectId,'destination');
  assert.equal(x.find(render(),n=>n.type==='select').props.disabled,true);
  x.moves[0].reject(new Error('다른 머신으로 이동할 수 없습니다'));
  await settleTitle();
  assert.ok(x.alert(render()).props.children.endsWith('다른 머신으로 이동할 수 없습니다'));
  x.find(render(),n=>n.type==='form').props.onSubmit({preventDefault(){}});
  assert.equal(x.moves.length,2);
  x.moves[1].reject(new x.SharedPending('접수 대기'));
  await settleTitle();
  assert.equal(x.find(render(),n=>n.type==='form'),undefined);
  assert.deepEqual(x.notices,['접수 대기']);
  x.h.unmount();
});

test('thread title ignores pointer clicks and edits on double-click or keyboard activation', () => {
  const x = threadTitleHarness(), task = x.task('one');
  x.titleButton(x.render(task)).props.onClick({ detail: 1 });
  assert.equal(x.input(x.render(task)), undefined);
  x.titleButton(x.render(task)).props.onClick({ detail: 2 });
  assert.equal(x.input(x.render(task)), undefined);
  x.titleButton(x.render(task)).props.onDoubleClick();
  assert.ok(x.input(x.render(task)));
  x.input(x.render(task)).props.onKeyDown(x.key('Escape'));
  // Native button activation from Enter/Space, assistive technology and .click() has detail zero.
  x.titleButton(x.render(task)).props.onClick({ detail: 0 });
  assert.ok(x.input(x.render(task)));
});

test('thread title Enter and blur save once; Escape, IME Enter and empty input do not save', async () => {
  const x = threadTitleHarness(), task = x.task('one');
  x.titleButton(x.render(task)).props.onClick({ detail: 0 });
  let input = x.input(x.render(task));
  input.props.onChange({ target: { value: '  새 제목  ' } });
  input = x.input(x.render(task));
  input.props.onKeyDown(x.key('Enter', true));
  assert.equal(x.requests.length, 0, 'IME confirmation does not submit');
  input.props.onKeyDown(x.key('Enter'));
  input.props.onBlur();
  assert.deepEqual(x.requests.map(r => [r.id, r.title]), [['one', '새 제목']]);
  x.requests[0].resolve({ ...task, title: '새 제목', title_revision: 1 });
  await settleTitle();
  assert.equal(x.input(x.render({ ...task, title: '새 제목' })), undefined);
  assert.deepEqual(x.renamed, [{ id: 'one', title: '새 제목', revision: 1 }]);

  x.titleButton(x.render(task)).props.onClick({ detail: 0 });
  input = x.input(x.render(task));
  input.props.onChange({ target: { value: '취소' } });
  input = x.input(x.render(task));
  input.props.onKeyDown(x.key('Escape'));
  input.props.onBlur();
  assert.equal(x.requests.length, 1, 'Escape suppresses the following blur');
  assert.equal(x.input(x.render(task)), undefined);

  x.titleButton(x.render(task)).props.onClick({ detail: 0 });
  input = x.input(x.render(task));
  input.props.onChange({ target: { value: '  ' } });
  x.input(x.render(task)).props.onBlur();
  assert.equal(x.requests.length, 1);
  assert.match(x.alert(x.render(task)).props.children, /제목을 입력/);
});

test('thread title failures stay editable, durable pending closes, and old completions preserve the next task draft', async () => {
  const x = threadTitleHarness(), first = x.task('first'), next = x.task('next');
  x.titleButton(x.render(first)).props.onClick({ detail: 0 });
  x.input(x.render(first)).props.onChange({ target: { value: '실패 제목' } });
  x.input(x.render(first)).props.onKeyDown(x.key('Enter'));
  x.requests[0].reject(new Error('저장 실패'));
  await settleTitle();
  assert.match(x.alert(x.render(first)).props.children, /저장 실패/);
  x.input(x.render(first)).props.onChange({ target: { value: '보관 제목' } });
  x.input(x.render(first)).props.onKeyDown(x.key('Enter'));
  x.requests[1].reject(new x.SharedPending('전달 대기'));
  await settleTitle();
  assert.equal(x.input(x.render(first)), undefined);
  assert.deepEqual(x.notices, ['전달 대기']);

  x.titleButton(x.render(first)).props.onClick({ detail: 0 });
  x.input(x.render(first)).props.onChange({ target: { value: '첫 작업 제목' } });
  x.input(x.render(first)).props.onKeyDown(x.key('Enter'));
  x.titleButton(x.render(next)).props.onClick({ detail: 0 });
  x.input(x.render(next)).props.onChange({ target: { value: '다음 작업 초안' } });
  x.requests[2].resolve({ ...first, title: '첫 작업 제목' });
  await settleTitle();
  assert.equal(x.input(x.render(next)).props.value, '다음 작업 초안');
  assert.deepEqual(x.renamed, [], 'a response for a left task does not change another draft');
});

test('late title responses from an earlier edit or unmounted head do not reverse a newer title', async () => {
  const x = threadTitleHarness(), first = x.task('first'), other = x.task('other');
  x.titleButton(x.render(first)).props.onClick({ detail: 0 });
  x.input(x.render(first)).props.onChange({ target: { value: '오래된 제목' } });
  x.input(x.render(first)).props.onKeyDown(x.key('Enter'));
  x.render(other);
  x.titleButton(x.render(first)).props.onClick({ detail: 0 });
  x.input(x.render(first)).props.onChange({ target: { value: '최신 제목' } });
  x.input(x.render(first)).props.onKeyDown(x.key('Enter'));
  x.requests[1].resolve({ ...first, title: '최신 제목', title_revision: 2 });
  await settleTitle();
  x.requests[0].resolve({ ...first, title: '오래된 제목' });
  await settleTitle();
  assert.deepEqual(x.renamed, [{ id: 'first', title: '최신 제목', revision: 2 }]);

  x.titleButton(x.render(first)).props.onClick({ detail: 0 });
  x.input(x.render(first)).props.onChange({ target: { value: '언마운트 뒤 응답' } });
  x.input(x.render(first)).props.onKeyDown(x.key('Enter'));
  x.h.unmount();
  x.requests[2].resolve({ ...first, title: '언마운트 뒤 응답' });
  await settleTitle();
  assert.deepEqual(x.renamed, [{ id: 'first', title: '최신 제목', revision: 2 }]);
});

test('a late rename response preserves SSE metadata and cannot reverse an ABA title change', async () => {
  const h = hooks(), streams: any[] = [], remembered: any[] = [];
  const task = { id: 'task', project_id: 'project', title: '기존 제목', title_revision: 0, status: 'running', updated_at: 'old', live: true };
  const module = load('useHub.ts', {
    react: h.react,
    './api.ts': { api: { state: async () => ({ projects: [{ id: 'project', name: 'project' }], tasks: [task],
      approvals: [], questions: [], channels: [], runner: { connected: true } }), feed: async () => [],
      remember: (_source: string, message: any) => remembered.push(message) }, FEED_PAGE: 1000 },
    './federation.ts': { ...federation, discoverSources: async () => {}, getSources: () => [], subscribeSources: () => () => {} },
    './posts.ts': { mergeEvents: (_a: any, b: any) => b }, './projects.ts': { assignProjectColors() {}, forgetProjectColors() {} },
    './feedCache.ts': {},
  }, { EventSource: class { onmessage: any; constructor() { streams.push(this); } close() {} },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {} });
  const render = () => h.render(() => module.useHub());
  await render().refresh();
  const latest = { ...task, status: 'waiting', updated_at: 'newer', pending_questions: 1 };
  streams[0].onmessage({ data: { type: 'task', task: latest } });
  await new Promise(resolve => setTimeout(resolve, 70));
  render().updateTaskTitle('task', '바꾼 제목', 1);
  const updated = render().tasks.get('task');
  assert.equal(updated.title, '바꾼 제목');
  assert.equal(updated.status, 'waiting');
  assert.equal(updated.pending_questions, 1);
  assert.equal(updated.updated_at, 'newer');
  assert.equal(remembered.at(-1).task.status, 'waiting');
  assert.equal(remembered.at(-1).task.title, '바꾼 제목');
  const otherHub = { ...latest, title: '기존 제목', title_revision: 2, updated_at: 'newest' };
  streams[0].onmessage({ data: { type: 'task', task: otherHub } });
  await new Promise(resolve => setTimeout(resolve, 70));
  const cacheCount = remembered.length;
  render().updateTaskTitle('task', '바꾼 제목', 1);
  assert.equal(render().tasks.get('task').title, '기존 제목', 'the other hub restored the original title at revision 2');
  assert.equal(render().tasks.get('task').title_revision, 2);
  assert.equal(render().tasks.get('task').updated_at, 'newest');
  assert.equal(remembered.length, cacheCount, 'a stale response cannot replace the cached task');
  h.unmount();
});

test('different workspaces neither claim each other’s questions nor suppress background notifications', () => {
  const stored = new Map<string, string>();
  const localStorage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v) };
  const tags: string[] = [], nativeIds: string[] = [];
  const window: any = { addEventListener() {} };
  const globals = { localStorage, window, document: { hasFocus: () => false }, Date,
    Notification: class { constructor(_title: string, options: { tag: string }) { tags.push(options.tag); } } };
  const make = (id: string) => load('notify.ts', { react: {}, './notifyTasks.ts': notifyTasks, './workspace.ts': workspace(id), './RequestGrants.tsx': {}, '../../shared/protocol.ts': {} }, globals,
    '\nexport const review = { claim, deskInFront, deliver };').review;
  const local = make(''), shared = make('runner-a'), other = make('runner-b');
  assert.equal(local.claim('ask:42'), true);
  assert.equal(shared.claim('ask:42'), true);
  assert.equal(other.claim('ask:42'), true);
  assert.equal(shared.claim('ask:42'), false);
  stored.set('agent-desk.front', String(Date.now()));
  assert.equal(local.deskInFront(), true);
  assert.equal(shared.deskInFront(), false);
  stored.set('agent-desk.front.workspace.runner-a', String(Date.now()));
  assert.equal(shared.deskInFront(), true);
  assert.equal(other.deskInFront(), false);
  for (const item of [local, shared, other]) item.deliver({ id: 'ask:42', title: '', body: '' }, () => {});
  assert.equal(new Set(tags).size, 3);
  window.__TAURI__ = { core: { invoke: async (_cmd: string, args: { id: string }) => { nativeIds.push(args.id); } } };
  for (const item of [local, shared, other]) item.deliver({ id: 'ask:42', title: '', body: '' }, () => {});
  assert.equal(new Set(nativeIds).size, 3);
});

test('native editor guards WebKit Enter after a trusted IME commit without delaying Chrome or normal typing', () => {
  for (const browser of ['WebKit', 'Chrome']) for (const trusted of [false, true]) {
    const h = hooks();
    const jsx = (type: unknown, props: unknown) => ({ type, props });
    let now = 1000, enters = 0, letters = 0, stopped = 0;
    const { EditorInput } = load('EditorInput.tsx', {
      react: h.react, 'react/jsx-runtime': { jsx, jsxs: jsx },
      './editorMode.ts': { useEditorMode: () => 'emacs' }, './editorIndent.ts': editorIndent,
    }, {
      navigator: { userAgent: browser === 'WebKit' ? 'AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15' : 'AppleWebKit/537.36 Chrome/133.0.0.0 Safari/537.36' },
      performance: { now: () => now },
    });
    const render = () => h.render(() => EditorInput({ inputRef: { current: null }, id: 'reply', rows: 2, value: '한글',
      onChange() {}, onKey: (event: KeyboardEvent) => { if (event.key === 'Enter') enters++; else letters++; },
    })).props.children[0].props;
    const key = (name: string) => ({ key: name, nativeEvent: { key: name },
      currentTarget: { value: '한글', selectionStart: 2, selectionEnd: 2 }, stopPropagation() { stopped++; } });
    const field = render();
    field.onCompositionStart();
    field.onKeyDown(key('Enter'));
    assert.equal(enters, 0, 'active composition needs no keyboard IME flag');
    field.onCompositionEnd({ nativeEvent: { isTrusted: trusted } });
    field.onKeyDown(key('Enter'));
    const protectedCommit = browser === 'WebKit' && trusted;
    assert.equal(enters, protectedCommit ? 0 : 1);
    assert.equal(stopped, protectedCommit ? 1 : 0);
    field.onKeyDown(key('a'));
    assert.equal(letters, 1, 'ordinary typing is never delayed');
    now += 100;
    field.onKeyDown(key('Enter'));
    assert.equal(enters, protectedCommit ? 1 : 2, 'a later deliberate Enter works');
    h.unmount();
  }
});

test('loading Vim keeps a focused draft intact and carries Escape into normal mode', async () => {
  const h = hooks();
  const jsx = (type: unknown, props: unknown) => ({ type, props });
  const VimInput = () => null;
  const native = { value: 'draft', selectionStart: 1, selectionEnd: 3 };
  const document = { activeElement: native as unknown };
  const { EditorInput } = load('EditorInput.tsx', {
    react: h.react, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: Symbol('Fragment') },
    './editorMode.ts': { useEditorMode: () => 'vim' }, './VimInput.tsx': { VimInput },
    './editorIndent.ts': editorIndent, './emacsKeys.ts': emacsKeys,
  }, { document });
  const inputRef = { current: null };
  let edits = 0, exits = 0, sends = 0, blurs = 0;
  const render = () => h.render(() => EditorInput({
    inputRef, id: 'reply', rows: 2, value: native.value,
    onChange: () => { edits++; }, onKey: (e: KeyboardEvent) => { if (e.key === 'Enter') sends++; else exits++; },
  }));
  const textarea = render().props.children[0].props;
  assert.equal(textarea.readOnly, false);
  textarea.ref(native);
  assert.equal(inputRef.current, native);
  textarea.onChange({ target: { value: 'accidental edit', selectionStart: 2 } });
  assert.equal(edits, 1);
  textarea.onKeyDown({ key: 'Enter', metaKey: true, nativeEvent: { key: 'Enter', metaKey: true } });
  assert.equal(sends, 1);
  let blocked = 0;
  textarea.onKeyDown({
    key: 'Escape', nativeEvent: { isComposing: false },
    preventDefault() { blocked++; }, stopPropagation() { blocked++; },
  });
  assert.equal(blocked, 2);
  assert.equal(exits, 0);
  textarea.onKeyUp({ nativeEvent: { key: 'Escape', code: 'Escape', timeStamp: 1 } });
  const normal = render().props.children[0].props;
  assert.equal(normal.readOnly, true);
  normal.onChange({ target: { value: 'blocked', selectionStart: 2 } });
  assert.equal(edits, 1);
  normal.onKeyDown({ key: 'Escape', nativeEvent: { key: 'Escape' }, currentTarget: { blur() { blurs++; } },
    preventDefault() {}, stopPropagation() {} });
  assert.equal(blurs, 1);
  assert.equal(exits, 0);
  await new Promise<void>(resolve => setImmediate(resolve));
  const editor = render();
  assert.equal(editor.type, VimInput);
  assert.equal(editor.props.startInInsert, false);
  assert.equal(editor.props.value, 'draft');
  assert.equal(JSON.stringify(editor.props.handoff), JSON.stringify({ focused: true, start: 1, end: 3 }));
  document.activeElement = null;
  textarea.ref(null);
  assert.equal(editor.props.handoff.focused, false);
});

test('note forms keep IME Escape local and close once on the next plain Escape', () => {
  for (const name of ['NoteReply', 'NoteEditor']) {
    const h = hooks();
    const jsx = (type: unknown, props: unknown) => ({ type, props });
    const { [name]: component } = load('Note.tsx', {
      react: h.react, 'react/jsx-runtime': { jsx, jsxs: jsx }, './api.ts': { api: {} },
      './Compose.tsx': { ResizableEditor: () => null },
      './useConfirm.tsx': { useConfirm: () => ({ confirm: async () => false, confirmation: null }) },
      './drafts.ts': { getDraft: (key: string) => key.startsWith('reply:') ? { text: 'draft' } : undefined, setDraft() {}, useDraftSync() {} },
      './workspace.ts': {},
    });
    let closed = 0;
    const close = () => { closed++; };
    const rendered = h.render(() => component({
      task: { id: 'note' }, post: { event: { payload: { text: 'saved note' } } },
      inputRef: { current: null }, onEscape: close, onClose: close,
    }));
    const form = rendered.type === 'form' ? rendered : rendered.props.children.find((child: any) => child?.type === 'form');
    for (const { composing, repeat, metaKey, expected } of [
      { composing: true, expected: 0 }, { metaKey: true, expected: 0 },
      { repeat: true, expected: 0 }, { expected: 1 },
    ]) {
      let prevented = false, stopped = false;
      form.props.onKeyDown({
        key: 'Escape', repeat, metaKey, nativeEvent: { isComposing: composing },
        preventDefault() { prevented = true; }, stopPropagation() { stopped = true; },
      });
      assert.equal(closed, expected, name);
      assert.equal(prevented, !composing && !metaKey, name);
      assert.equal(stopped, !composing && !metaKey, name);
    }
  }
});

test('native file drops remain local and explain why shared runner paths must be supplied separately', () => {
  for (const id of ['', 'runner-a']) {
    const h = hooks(), events: Record<string, (event: any) => void> = {};
    let inserted = '';
    const input = { selectionStart: 0, selectionEnd: 0, focus() {}, setSelectionRange() {} };
    const files = load('files.ts', { react: h.react, './api.ts': { api: {} }, './workspace.ts': workspace(id) }, {
      window: { addEventListener: (name: string, fn: (event: any) => void) => { events[name] = fn; } },
      document: { addEventListener() {}, querySelector: () => input, activeElement: input },
      requestAnimationFrame: (fn: () => void) => fn(),
    });
    const ref = { current: input };
    const render = () => h.render(() => files.useFileDrop(ref, '', (value: string) => { inserted = value; }, !!id && files.REMOTE_FILES));
    render(); events['desk-drop']({ detail: { paths: ['/local/report.txt'] } });
    const result = render();
    if (id) { assert.equal(inserted, ''); assert.match(result.error, /공유 러너에 먼저 옮긴 뒤 원격 경로/); }
    else { assert.equal(inserted, '`/local/report.txt` '); assert.equal(result.error, null); }
  }
});

test('a delayed file upload cannot insert into a different composer reusing the old ref', async () => {
  const h = hooks();
  let finish!: (value: { path: string }) => void;
  let inserted = false;
  const input = { selectionStart: 0, selectionEnd: 0, focus() {}, setSelectionRange() {}, replaceRange() { inserted = true; } };
  const ref = { current: { ...input } };
  const files = load('files.ts', { react: h.react,
    './api.ts': { api: { upload: () => new Promise(resolve => { finish = resolve; }) } },
  }, {
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, activeElement: null },
  });
  const upload = h.render(() => files.useFileDrop(ref, '첫 작업 초안', () => {})).upload([{ name: 'report.md' }]);
  h.unmount();
  ref.current = input;
  finish({ path: '/uploads/report.md' });
  await upload;
  assert.equal(inserted, false);
});

test('web drops prefer an address, fall back to a file, and explain unavailable addresses', async () => {
  for (const remote of [false, true]) {
    const h = hooks(), events: Record<string, (event: unknown) => void> = {};
    const uploaded: string[] = [];
    const photo = { name: 'photo.jpg' };
    let inserted = '';
    const input = { selectionStart: 0, selectionEnd: 0, focus() {}, setSelectionRange() {} };
    const files = load('files.ts', { react: h.react, './api.ts': { api: { upload: async (file: { name: string }) => {
      uploaded.push(file.name);
      return { path: '/uploads/photo.jpg' };
    } } } }, {
      URL,
      window: { addEventListener: (name: string, fn: (event: unknown) => void) => { events[name] = fn; } },
      document: {
        addEventListener() {}, querySelector: () => input, activeElement: input,
        createElement: (tag: string) => {
          assert.equal(tag, 'template');
          return { innerHTML: '', content: { querySelector: () => ({ getAttribute: () => 'https://example.invalid/photo.png' }) } };
        },
      },
      requestAnimationFrame: (fn: () => void) => fn(),
    });
    const ref = { current: input };
    const render = () => h.render(() => files.useFileDrop(ref, '', (value: string) => { inserted = value; }, remote && files.REMOTE_FILES));
    const drop = render();
    assert.equal(drop.fromWeb('# Source\nfile:///local/photo.png\nhttps://example.invalid/photo.jpg', null, [photo]), true);
    assert.equal(inserted, 'https://example.invalid/photo.jpg ');
    assert.deepEqual(uploaded, []);
    render();
    events['desk-drop']({ detail: { paths: [], html: '<img src="https://example.invalid/photo.png">', url: 'https://example.invalid/article' } });
    assert.equal(inserted, 'https://example.invalid/photo.png ');
    assert.equal(drop.fromWeb('data:image/png;base64,AA==', null), true);
    assert.match(render().error, /파일로 저장한 뒤 첨부하세요/);
    assert.equal(drop.fromWeb('https://name:password@example.invalid/image.png', null), true);
    assert.equal(inserted, 'https://example.invalid/photo.png ');
    assert.equal(drop.fromWeb('file:///local/photo.jpg', null, [photo]), true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (remote) {
      assert.deepEqual(uploaded, []);
      assert.match(render().error, /공유 러너에 먼저 옮긴 뒤/);
    } else {
      assert.deepEqual(uploaded, ['photo.jpg']);
      assert.equal(inserted, '`/uploads/photo.jpg` ');
      assert.equal(render().error, null);
    }
  }
});

function findField(node: any): any {
  if (!node || typeof node !== 'object') return undefined;
  if (node.type?.name === 'ComposeField') return node.props;
  for (const child of [node.props?.children].flat()) { const found = findField(child); if (found) return found; }
}

for (const pending of [false, true]) {
  for (const edit of ['none', 'same drawer', 'reopened drawer']) {
    test(`compose ${pending ? 'durable pending' : 'success'} preserves edits in ${edit}`, async () => {
      const h = hooks();
      const submitted = '@demo:/tmp/demo first instruction', revised = '@demo:/tmp/demo second instruction';
      let draft: string | undefined = submitted, sent = 0;
      let finish: (value: any) => void = () => {}, fail: (error: Error) => void = () => {};
      const response = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
      class SharedPending extends Error {}
      const jsx = (type: any, props: any) => ({ type, props });
      const module = load('Compose.tsx', {
        react: h.react, 'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react': {},
        '../../shared/compose.ts': compose, './api.ts': { api: { compose: () => response } }, './workspace.ts': { SharedPending },
        './drafts.ts': { getDraftShared(){},getDraft: (key:string) => key==='drawer'?draft:undefined, setDraft: (key: string, value: string, options: { empty: boolean }) => { if(key==='drawer')draft = options.empty ? undefined : value; }, useDraftSync() {} },
        './files.ts': {}, './projects.ts': { rankProjects: () => [] }, './skills.ts': { useSkills: () => [] },
        './settings.ts': { useSettings: () => ({ claude: {}, codex: {}, agy: {} }) }, './Modal.tsx': {}, './queuedShortcut.ts': {},
      });
      const render = () => h.render(() => module.ComposeDrawer({ projects: [], tasks: [], inputRef: { current: null }, onClose() {}, onSent() { sent++; } }));
      let field = findField(render());
      const request = field.onSubmit();
      if (edit === 'same drawer') { field.onChange(revised); field = findField(render()); }
      if (edit === 'reopened drawer') { h.unmount(); draft = revised; }
      if (pending) fail(new SharedPending('보관됨')); else finish({ id: 'task-created' });
      await request;
      if (edit === 'none') { assert.equal(draft, undefined); assert.equal(sent, pending ? 0 : 1); }
      else { assert.equal(draft, revised); assert.equal(sent, 0); }
      if (edit === 'same drawer') assert.equal(findField(render()).value, revised);
    });
  }
}


test('a new shared project draft keeps its execution target after closing and reopening',async()=>{
 const saved=new Map<string,string>();const sent:{text:string;source:string}[]=[];
 const make=(sources=[{id:'shared-a',name:'srv19'}])=>{
   const h=hooks();const jsx=(type:any,props:any)=>({type,props});
   const module=load('Compose.tsx',{
     react:h.react,'react/jsx-runtime':{jsx,jsxs:jsx},'lucide-react':{},'../../shared/compose.ts':compose,
     './Workspaces.tsx':{useAllSources:()=>sources},
     './api.ts':{api:{compose:async(text:string,source:string)=>{sent.push({text,source});return{id:'new'};}}},'./workspace.ts':{},
     './drafts.ts':{getDraftShared(){},getDraft:(key:string)=>saved.get(key),setDraft:(key:string,value:string,opts:{empty:boolean})=>{if(opts.empty)saved.delete(key);else saved.set(key,value);},useDraftSync(){}},
     './files.ts':{},'./projects.ts':{rankProjects:()=>[]},'./skills.ts':{useSkills:()=>[]},'./settings.ts':{useSettings:()=>({claude:{},codex:{},agy:{}})},'./Modal.tsx':{},'./queuedShortcut.ts':{},
   });
   return {h,render:()=>h.render(()=>module.ComposeDrawer({projects:[],tasks:[],inputRef:{current:null},onClose(){},onSent(){}}))};
 };
 const find=(node:any):any=>node?.props?.['aria-label']==='새 지시의 실행 대상'?node:[node?.props?.children].flat().filter(Boolean).map(find).find(Boolean);
 const first=make();let tree=first.render();find(tree).props.onChange({target:{value:'shared-a'}});tree=first.render();findField(tree).onChange('@new:~/test-proj #claude do work');first.render();first.h.unmount();
 const reopened=make();tree=reopened.render();assert.equal(find(tree).props.value,'shared-a');await findField(tree).onSubmit();
 assert.deepEqual(sent,[{text:'@new:~/test-proj #claude do work',source:'shared-a'}]);reopened.h.unmount();
 const removed=make([]);tree=removed.render();assert.ok(find(tree));assert.equal(find(tree).props.value,'shared-a');find(tree).props.onChange({target:{value:'auto'}});assert.equal(find(removed.render()),undefined);removed.h.unmount();
});


test('approval and question SSE updates survive delayed workspace snapshots',async()=>{
 const h=hooks();const streams:any[]=[];let finish:(events:any[])=>void=()=>{};
 const feed=new Promise<any[]>(r=>{finish=r;});
 const request=(id:string,status:string)=>({id,task_id:'task',session_id:'session',status,created_at:'',text:'?',answer:null,answered_at:null,tool_name:'Bash',input:{}});
 const module=load('useHub.ts',{
   react:h.react,'./api.ts':{api:{state:async(progress:any)=>{const value={projects:[],tasks:[],approvals:[request('old','pending')],questions:[request('old','pending')],runner:{connected:true}};progress?.(value);await feed;return value;},feed:()=>{throw Error('global feed should not be fetched');},remember(){}},FEED_PAGE:1000},
   './federation.ts':{...federation,discoverSources:async()=>{},getSources:()=>[],subscribeSources:()=>()=>{}},
   './posts.ts':{mergeEvents:(_a:any,b:any)=>b},'./projects.ts':{assignProjectColors(){},forgetProjectColors(){}},'./feedCache.ts':{},
 },{
   EventSource:class {onopen:any;onmessage:any;constructor(){streams.push(this);}close(){}},
   setTimeout,clearTimeout,setInterval:()=>0,clearInterval(){},
 });
 h.render(()=>module.useHub());streams[0].onopen();await new Promise(r=>setTimeout(r,0));
 streams[0].onmessage({data:{type:'runner',connected:true}});
 for(const [type,value] of [['approval',request('old','allowed')],['approval',request('new','pending')],['question',request('old','answered')],['question',request('new','pending')]] as const)streams[0].onmessage({data:{type,[type]:value}});
 await new Promise(r=>setTimeout(r,0));let result=h.render(()=>module.useHub());assert.deepEqual([...result.approvals.keys()],['new']);assert.deepEqual([...result.questions.keys()],['new']);
 finish([]);await new Promise(r=>setTimeout(r,0));result=h.render(()=>module.useHub());assert.deepEqual([...result.approvals.keys()],['new']);assert.deepEqual([...result.questions.keys()],['new']);h.unmount();
});

test('an empty shared project deleted during a delayed workspace read does not reappear', async () => {
  const h = hooks(), streams: any[] = [];
  let finish: (events: any[]) => void = () => {};
  const feed = new Promise<any[]>(resolve => { finish = resolve; });
  const project = { id: federation.scopeId('shared-a', 'project'), name: 'shared-test' };
  const module = load('useHub.ts', {
    react: h.react,
    './api.ts': { api: { state: async (progress:any) => { const value={ projects: [project], tasks: [], approvals: [], questions: [] };progress?.(value);await feed;return value; }, feed: () => { throw Error('global feed should not be fetched'); }, remember() {} }, FEED_PAGE: 1000 },
    './federation.ts': { ...federation, discoverSources: async () => {}, getSources: () => [], subscribeSources: () => () => {} },
    './posts.ts': { mergeEvents: (_a: any, b: any) => b },
    './projects.ts': { assignProjectColors() {}, forgetProjectColors() {} }, './feedCache.ts': {},
  }, {
    EventSource: class { onopen: any; onmessage: any; constructor() { streams.push(this); } close() {} },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
  });
  try {
    h.render(() => module.useHub()); streams[0].onopen();
    await new Promise(resolve => setTimeout(resolve, 0));
    streams[0].onmessage({ data: { type: 'removed', taskIds: [], projectIds: [project.id] } });
    await new Promise(resolve => setTimeout(resolve, 65));
    finish([]); await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(h.render(() => module.useHub()).projects.length, 0);
    await h.render(() => module.useHub()).refresh();
    assert.equal(h.render(() => module.useHub()).projects.length, 0);
  } finally { h.unmount(); }
});

test('a project column receives the first event of a task created in the same SSE batch', async () => {
  const h = hooks(), streams: any[] = [];
  const batches: number[] = [];
  const project = { id: 'project', name: 'project' };
  const task = { id: 'new-task', project_id: project.id, title: 'new', status: 'running', title_revision: 0 };
  const event = { id: 13001, task_id: task.id, session_id: 'session', kind: 'user', ts: '2026-11-12T00:00:00Z', payload: { text: 'first' } };
  const defs = ['project-column', 'same-query'].map(id => ({ id, filter: { projectIds: [project.id] } }));
  const module = load('useHub.ts', {
    react: h.react, './api.ts': { api: {
      state: async () => ({ projects: [project], tasks: [], approvals: [], questions: [], channels: [] }),
      feed: async () => [], feedPage: async () => ({ events: [], complete: true }),
      feedCount: async () => ({ posts: 0, tasks: 0 }), remember() {},
    }, FEED_PAGE: 1000 },
    './federation.ts': { ...federation, discoverSources: async () => {}, getSources: () => [], subscribeSources: () => () => {} },
    './posts.ts': { ...posts, mergeEvents: (a: HubEvent[], b: HubEvent[], cap?: number) => {
      batches.push(b.length); return posts.mergeEvents(a, b, cap);
    } }, './projects.ts': { assignProjectColors() {}, forgetProjectColors() {} },
    './feedCache.ts': feedCache, './noteEvents.ts': noteEvents,
  }, { EventSource: class { onmessage: any; constructor() { streams.push(this); } close() {} },
    AbortController, window: { setTimeout }, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {} });
  const render = () => h.render(() => {
    const hub = module.useHub();
    const columns = module.useColumnFeeds(defs, () => defs, hub.tasks, hub.onEvent, hub.synced, hub.gone, hub.onEventBatch);
    return { hub, columns };
  });
  try {
    await render().hub.refresh();
    render();
    await Promise.resolve();
    batches.length = 0;
    streams[0].onmessage({ data: { type: 'event', event } });
    const whole = { ...event, id: 13002, payload: { text: 'whole' } };
    streams[0].onmessage({ data: { type: 'event', event: { ...whole, payload: { text: 'cut', clipped: true } } } });
    streams[0].onmessage({ data: { type: 'event', event: whole } });
    streams[0].onmessage({ data: { type: 'task', task } });
    await new Promise(resolve => setTimeout(resolve, 65));
    const result = render();
    assert.equal(result.hub.tasks.has(task.id), true);
    assert.equal(result.columns.feeds.get('project-column')?.events.map((e: any) => e.id).join(','), '13001,13002');
    assert.equal(result.columns.feeds.get('project-column')?.events[1].payload.text, 'whole');
    assert.deepEqual(batches, [3, 3], 'one global merge and one query merge, not one merge per event');
    assert.equal(result.columns.feeds.get('same-query'), result.columns.feeds.get('project-column'));
    const send = (message: unknown) => streams[0].onmessage({ data: message });
    const note = { ...event, id: 13003, payload: { text: 'before', revision: 1 } };
    send({ type: 'event', event: note });
    send({ type: 'event_updated', event: { ...note, payload: { text: 'edited', revision: 2 } } });
    send({ type: 'event', event: { ...note, id: 13004 } });
    send({ type: 'event_removed', event_id: 13004, task_id: task.id });
    await new Promise(resolve => setTimeout(resolve, 65));
    const updated = render().columns.feeds.get('project-column').events;
    assert.equal(updated.find((e: any) => e.id === 13003)?.payload.text, 'edited');
    assert.equal(updated.some((e: any) => e.id === 13004), false);
    const streamTask = { ...task, id: 'new-stream-task' };
    const snapshot = { ...event, task_id: streamTask.id, id: 13006, kind: 'assistant', payload: { text: '작성 중', streamId: '55555555-5555-4555-8555-555555555555', revision: 1 } };
    send({ type: 'event', event: snapshot });
    send({ type: 'event_updated', event: { ...snapshot, payload: { ...snapshot.payload, text: '작성 완료', revision: 3 } } });
    send({ type: 'event_updated', event: { ...snapshot, payload: { ...snapshot.payload, text: '오래된 응답', revision: 2 } } });
    send({ type: 'task', task: streamTask });
    await new Promise(resolve => setTimeout(resolve, 65));
    const streaming = render();
    for (const events of [streaming.hub.events, streaming.columns.feeds.get('project-column').events]) {
      assert.equal(events.filter((e: any) => e.id === snapshot.id).length, 1);
      assert.equal(events.find((e: any) => e.id === snapshot.id)?.payload.text, '작성 완료');
    }
    send({ type: 'event', event: { ...note, id: 13005 } });
    send({ type: 'removed', taskIds: [task.id, streamTask.id], projectIds: [] });
    await new Promise(resolve => setTimeout(resolve, 65));
    assert.equal(render().columns.feeds.get('project-column').events.length, 0);

  } finally { h.unmount(); }
});

test('a task changing projects reloads project history even without a new event', async () => {
  const h=hooks(),streams:any[]=[],pages:string[]=[];
  const task={id:'moved-task',project_id:'source',title:'task',status:'running'};
  const projects=[{id:'source',name:'source'},{id:'destination',name:'destination'}];
  const defs=projects.map(p=>({id:p.id,filter:{projectIds:[p.id]}}));
  const module=load('useHub.ts',{
    react:h.react,'./api.ts':{api:{state:async()=>({projects,tasks:[task],approvals:[],questions:[],channels:[]}),
      feed:async()=>[],feedPage:async(_limit:any,_before:any,q:any)=>{pages.push(q.projectIds.join(','));return {events:[],complete:true};},
      feedCount:async()=>({posts:0,tasks:0}),remember(){}},FEED_PAGE:1000},
    './federation.ts':{...federation,discoverSources:async()=>{},getSources:()=>[],subscribeSources:()=>()=>{}},
    './projects.ts':{assignProjectColors(){},forgetProjectColors(){}},'./posts.ts':posts,'./feedCache.ts':feedCache,
  },{EventSource:class{onmessage:any;constructor(){streams.push(this);}close(){}},AbortController,
    window:{setTimeout},setTimeout,clearTimeout,setInterval:()=>0,clearInterval(){}});
  const render=()=>h.render(()=>{const hub=module.useHub();module.useColumnFeeds(defs,()=>defs,hub.tasks,hub.onEvent,hub.synced,hub.gone,hub.onEventBatch);return hub;});
  try {
    await render().refresh();render();await settleTitle();render();pages.length=0;
    const epoch=render().synced;
    streams[0].onmessage({data:{type:'task',task:{...task,project_id:'destination'}}});
    await new Promise(resolve=>setTimeout(resolve,65));
    assert.equal(render().synced,epoch+1);
    await settleTitle();
    assert.deepEqual(pages.sort(),['destination','source']);
    assert.equal(render().tasks.get(task.id).project_id,'destination');
  }finally{h.unmount();}
});

test('an incomplete newest page preserves cached posts and retries until every source responds', async () => {
  const h = hooks();
  const events = [1, 2, 3].map(id => ({ id, task_id: 'task', session_id: 'session', kind: 'assistant',
    ts: `2026-11-12T00:00:0${id}Z`, payload: { text: String(id) } }));
  const pages = [
    { events: [events[0]], complete: true },
    { events: [events[1]], complete: false },
    { events: [events[1]], complete: false },
    { events, complete: true },
    { events: [], complete: false },
    { events, complete: true },
    { events: [], complete: false },
    { events, complete: true },
    { events: [], complete: false },
  ];
  let calls = 0;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimer = 0;
  const setTimer = (fn: () => void, ms: number) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; };
  const clearTimer = (id: number) => { timers.delete(id); };
  const defs: any[] = [{ id: 'column', filter: {} }];
  const module = load('useHub.ts', {
    react: h.react, './api.ts': { api: { feed: async () => pages[calls++].events, feedPage: async () => pages[calls++],
      feedCount: async () => ({ posts: 3, tasks: 1 }) }, FEED_PAGE: 1000 },
    './federation.ts': federation, './posts.ts': posts, './feedCache.ts': feedCache,
    './projects.ts': {}, './draftRetention.ts': draftRetention,
  }, { AbortController, window: { setTimeout: setTimer }, setTimeout: setTimer, clearTimeout: clearTimer });
  let synced = 0;
  const render = () => h.render(() => module.useColumnFeeds(defs, () => defs, new Map(), () => () => {}, synced));
  const settle = async () => { await Promise.resolve(); await Promise.resolve(); };
  try {
    render(); await settle();
    assert.equal(render().feeds.get('column')?.events.map((e: any) => e.id).join(','), '1');
    synced = 1;
    render(); await settle();
    assert.equal(calls, 2);
    assert.equal(render().feeds.get('column')?.events.map((e: any) => e.id).join(','), '1,2');
    assert.equal(render().feeds.get('column')?.loading, false);
    const retry = [...timers].find(([, timer]) => timer.ms >= 1000);
    assert.ok(retry, 'a failed source must schedule a bounded retry');
    assert.equal(retry[1].ms, 1000);
    timers.delete(retry[0]); retry[1].fn(); await settle();
    assert.equal(calls, 3);
    const secondRetry = [...timers].find(([, timer]) => timer.ms >= 1000);
    assert.equal(secondRetry?.[1].ms, 2000);
    timers.delete(secondRetry![0]); secondRetry![1].fn(); await settle();
    assert.equal(calls, 4);
    assert.equal(render().feeds.get('column')?.events.map((e: any) => e.id).join(','), '1,2,3');
    assert.equal([...timers.values()].filter(timer => timer.ms >= 1000).length, 0);
    synced = 2;
    render(); await settle();
    const staleRetry = [...timers].find(([, timer]) => timer.ms >= 1000);
    assert.ok(staleRetry);
    synced = 3;
    render(); await settle();
    assert.equal(timers.has(staleRetry[0]), false, 'a new sync cancels the old retry');
    synced = 4;
    render(); await settle();
    const oldQueryRetry = [...timers].find(([, timer]) => timer.ms >= 1000);
    assert.ok(oldQueryRetry);
    defs[0] = { id: 'column', filter: { projectIds: ['other'] } };
    render(); await settle();
    assert.equal(timers.has(oldQueryRetry[0]), false, 'a query change cancels the old retry');
    synced = 5;
    render(); await settle();
    assert.ok([...timers.values()].some(timer => timer.ms >= 1000));
  } finally { h.unmount(); }
  assert.equal(timers.size, 0, 'unmount cancels every remaining timer');
});

test('a recovered full newest page paginates the gap before an older cached post', async () => {
  const h = hooks();
  const event = (id: number) => ({ id, task_id: 'task', session_id: 'session', kind: 'assistant',
    ts: String(id).padStart(4, '0'), payload: { text: String(id) } });
  const localOld = event(1);
  const newest = Array.from({ length: 1000 }, (_, i) => event(i + 1001));
  const middle = Array.from({ length: 100 }, (_, i) => event(i + 901));
  const pages = [{ events: [localOld], complete: false }, { events: newest, complete: true }];
  const cursors: number[] = [];
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const setTimer = (fn: () => void) => { const id = ++nextTimer; timers.set(id, fn); return id; };
  const clearTimer = (id: number) => { timers.delete(id); };
  const defs = [{ id: 'column', filter: {} }];
  const module = load('useHub.ts', {
    react: h.react, './api.ts': { api: {
      feedPage: async () => pages.shift(),
      feed: async (_limit: number, before: any) => { cursors.push(before.id); return middle; },
      feedCount: async () => ({ posts: 1101, tasks: 1 }),
    }, FEED_PAGE: 1000 },
    './federation.ts': federation, './posts.ts': posts, './feedCache.ts': feedCache,
    './projects.ts': {}, './draftRetention.ts': draftRetention,
  }, { AbortController, window: { setTimeout: setTimer }, setTimeout: setTimer, clearTimeout: clearTimer });
  let synced = 0;
  const render = () => h.render(() => module.useColumnFeeds(defs, () => defs, new Map(), () => () => {}, synced));
  const settle = async () => { await Promise.resolve(); await Promise.resolve(); };
  try {
    render(); await settle();
    synced = 1;
    render(); await settle();
    let column = render().feeds.get('column');
    assert.equal(column?.events.length, 1001);
    assert.equal(column?.more, true, 'a full newest page still has earlier posts despite an older cached post');
    render().loadEarlier('column'); await settle();
    column = render().feeds.get('column');
    assert.equal(cursors.join(','), '1001', 'pagination must start at the recovered page, not the old local post');
    assert.equal(column?.events.length, 1101);
    assert.equal(column?.events[0].id, 1, 'the old cached post remains visible');
    assert.equal(column?.events.some((e: any) => e.id === 901), true, 'the missing middle was fetched');
    assert.equal(column?.more, false);
  } finally { h.unmount(); }
});

test('reconnecting keeps valid older notes and removes deleted or newly unmatched notes', async () => {
  const h = hooks();
  const make = (id: number): HubEvent => ({ id, task_id: 'notes', session_id: 'session', kind: 'user',
    ts: String(id), payload: { text: 'needle', revision: 0 } });
  const [deleted, unmatched, kept] = [12001, 12002, 12003].map(make);
  const changed = { ...kept, payload: { text: 'needle changed while offline', revision: 1 } };
  const newest = Array.from({ length: 200 }, (_, i): HubEvent => ({ ...make(12004 + i), task_id: 'work', kind: 'assistant' }));
  const rechecked: number[][] = [];
  const module = load('useHub.ts', {
    react: h.react, './api.ts': { api: {
      feedPage: async () => ({ events: newest, complete: true }),
      feed: async () => [deleted, unmatched, kept],
      events: async (_task: string, { ids }: { ids: number[] }) => {
        rechecked.push(ids);
        return { events: [{ ...unmatched, payload: { text: 'other text', revision: 1 } }, changed], more: false };
      },
      feedCount: async () => ({ posts: 203, tasks: 2 }),
    }, FEED_PAGE: 1000 },
    './posts.ts': posts, './feedCache.ts': feedCache, './projects.ts': {},
  }, { AbortController, window: { setTimeout: () => 1 }, setTimeout: () => 1, clearTimeout() {} });
  const defs = [{ id: 'search', filter: { query: 'needle' } }];
  const tasks = new Map([['notes', { title: 'Memo' }]]);
  const onEvent = () => () => {};
  let synced = 0;
  const render = () => h.render(() => module.useColumnFeeds(defs, () => defs, tasks, onEvent, synced));
  const settle = async () => { await Promise.resolve(); await Promise.resolve(); };
  try {
    render(); await settle();
    render().loadEarlier('search'); await settle();
    assert.equal(render().feeds.get('search').events.length, 203);
    synced++;
    render(); await settle();
    assert.equal(rechecked.map(ids => ids.join(',')).join('/'), '12001,12002,12003');
    const recovered = render().feeds.get('search').events;
    assert.equal(recovered.length, 201);
    assert.equal(recovered[0], changed);
    noteEvents.reportNoteChange({ type: 'event_updated', event: { ...kept, payload: { text: 'live nonmatch', revision: 2 } } });
    assert.equal(render().feeds.get('search').events.length, 200);
  } finally { h.unmount(); }
});

test('pagination resumes at the oldest retained post after live compaction', async () => {
  const h = hooks(), listeners = new Set<(e: any) => void>();
  const event = (id: number) => ({ id, task_id: 'task', session_id: 'session', kind: 'assistant',
    ts: String(id).padStart(4, '0'), payload: { text: String(id) } });
  const cursors: number[] = [];
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const setTimer = (fn: () => void) => { const id = ++nextTimer; timers.set(id, fn); return id; };
  const clearTimer = (id: number) => { timers.delete(id); };
  const module = load('useHub.ts', {
    react: h.react, './api.ts': { api: {
      feedPage: async () => ({ events: [event(1), event(2)], complete: true }),
      feed: async (_limit: number, before: any) => { cursors.push(before.id); return [event(1)]; },
      feedCount: async () => ({ posts: 4, tasks: 1 }),
    }, FEED_PAGE: 2 },
    './federation.ts': federation, './posts.ts': posts, './feedCache.ts': { ...feedCache, LIVE_FEED_LIMIT: 3 },
    './projects.ts': {}, './draftRetention.ts': draftRetention,
  }, { AbortController, window: { setTimeout: setTimer }, setTimeout: setTimer, clearTimeout: clearTimer });
  const defs = [{ id: 'column', filter: {} }];
  const onEvent = (fn: (e: any) => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
  const render = () => h.render(() => module.useColumnFeeds(defs, () => defs, new Map(), () => () => {}, 0, new Set(), onEvent));
  try {
    render(); await Promise.resolve(); await Promise.resolve();
    for (const listener of listeners) listener([3, 4].map(id => ({ event: event(id) })));
    assert.equal(render().feeds.get('column')?.events.map((e: any) => e.id).join(','), '2,3,4');
    render().loadEarlier('column');
    await Promise.resolve(); await Promise.resolve();
    assert.equal(cursors.join(','), '2', 'the evicted first page must be fetched again');
    assert.equal(render().feeds.get('column')?.events.map((e: any) => e.id).join(','), '1,2,3,4');
  } finally { h.unmount(); }
});

test('a reconnect refreshes only its workspace and leaves the other workspaces available', async () => {
  const h=hooks(),streams:any[]=[],reads:{scope?:string;progress:(s:any)=>void;finish:(s:any)=>void}[]=[];
  const retries: (() => void)[] = [];
  const sources=[{id:'a'},{id:'b'}];
  const value={projects:[{id:'project'}],tasks:[{id:'local-task',project_id:'project'},{id:'w:a:task',project_id:'project'}],approvals:[],questions:[],availableSources:[''],unavailableSources:[]};
  const module=load('useHub.ts',{
    react:h.react,'./api.ts':{api:{state:(progress:any,scope?:string)=>new Promise(resolve=>reads.push({scope,progress,finish:resolve})),
      feed:()=>{throw Error('columns own feed requests');},remember(){}},FEED_PAGE:1000},
    './federation.ts':{...federation,discoverSources:async()=>{},getSources:()=>sources,subscribeSources:()=>()=>{},sourceConnected(){}},
    './posts.ts':posts,'./projects.ts':{assignProjectColors(){},forgetProjectColors(){}},'./feedCache.ts':{},
  },{EventSource:class{onopen:any;constructor(){streams.push(this);}close(){}},
    setTimeout:(fn:()=>void,ms:number) => ms === 1000 ? retries.push(fn) : setTimeout(fn,ms),
    clearTimeout,setInterval:()=>0,clearInterval(){}});
  const render=()=>h.render(()=>module.useHub());
  try {
    render();streams[0].onopen();
    reads[0].progress(value);
    assert.ok(render().tasks.has('local-task'),'the remote state is still pending');
    const other={id:'w:b:other',project_id:'w:b:p',title:'유지'};
    reads[0].finish({...value,tasks:[...value.tasks,other],availableSources:['','a','b']});
    await new Promise(r=>setTimeout(r,0));
    streams[1].onopen();
    assert.equal(reads.length,2);
    assert.equal(reads[1].scope,'a');
    reads[1].finish({...value,projects:[],tasks:[],availableSources:[],unavailableSources:['a']});
    await new Promise(r=>setTimeout(r,0));
    assert.equal(render().sourceSynced.size,0,'recover missed events only after the source is readable');
    assert.equal(retries.length,1);
    retries[0]();
    assert.equal(reads[2].scope,'a');
    reads[2].finish({...value,projects:[],tasks:[],availableSources:['a']});
    await new Promise(r=>setTimeout(r,0));
    const result=render();
    assert.equal(result.synced,1);
    assert.equal(result.sourceSynced.size,1);
    assert.equal(result.sourceSynced.get('a'),1);
    assert.equal(result.tasks.get(other.id),other);
    assert.equal(result.tasks.has('local-task'),true);
    assert.equal(result.tasks.has('w:a:task'),false);
    assert.deepEqual([...result.availableSources].sort(),['','a','b']);
  }finally{h.unmount();}
});

test('partial column pages remain visible and do not move the paging cursor before completion', async () => {
  const h=hooks();const requests:any[]=[],older:any[]=[];
  const event=(id:number)=>({id,task_id:'t',session_id:'s',ts:String(id).padStart(4,'0'),kind:'assistant',payload:{text:String(id)}});
  const defs:any[]=[{id:'column',filter:{}}];
  const module=load('useHub.ts',{
    react:h.react,'./api.ts':{api:{
      feedPage:(limit:number,_before:any,_q:any,signal:AbortSignal,progress:any)=>new Promise(resolve=>requests.push({limit,signal,progress,finish:resolve})),
      feed:async(limit:number,before:any)=>{older.push({limit,before});return[event(0)];},feedCount:async()=>({posts:500,tasks:1})},FEED_PAGE:1000},
    './posts.ts':posts,'./feedCache.ts':feedCache,'./projects.ts':{},
  },{AbortController,window:{setTimeout:()=>0},setTimeout:()=>0,clearTimeout(){}});
  const render=()=>h.render(()=>module.useColumnFeeds(defs,()=>defs,new Map(),()=>()=>{},0));
  try {
    render();assert.equal(requests[0].limit,200,'initial pages have a smaller transfer budget');
    requests[0].progress({events:[event(150)],complete:false});
    const partial=render();assert.equal(partial.feeds.get('column').events[0].id,150);
    assert.equal(partial.feeds.get('column').loading,true);
    partial.loadEarlier('column');assert.equal(older.length,0);
    defs.push({id:'other',filter:{projectIds:['other']}});render();
    assert.equal(requests[0].signal.aborted,false,'another workspace arriving must not restart this read');
    requests[0].finish({events:Array.from({length:200},(_,i)=>event(i+1)),complete:true});
    await new Promise(r=>setTimeout(r,0));
    const complete=render();assert.equal(complete.feeds.get('column').more,true);
    complete.loadEarlier('column');await new Promise(r=>setTimeout(r,0));
    assert.equal(older[0].before.id,1);
    assert.equal(render().feeds.get('column').events[0].id,0);
    h.unmount();requests[1].progress({events:[event(999)],complete:false});
    assert.equal(requests[1].signal.aborted,true);
    requests[1].finish({events:[],complete:true});await new Promise(r=>setTimeout(r,0));
  }finally{h.unmount();}
});

test('scoped feed recovery covers the gap even when a newer live event has already arrived', async () => {
  const h = hooks();
  const event = (id: number) => ({ id, task_id: 'w:a:t', session_id: 'w:a:s', ts: String(id).padStart(4, '0'), kind: 'assistant', payload: {} });
  const page = (first: number, length: number) => Array.from({ length }, (_, i) => event(first + i));
  const calls: Array<{ scope?: string; before?: number }> = [];
  let receive: (event: ReturnType<typeof page>[number]) => void = () => {};
  const onEvent = (fn: typeof receive) => { receive = fn; return () => {}; };
  const defs = [{ id: 'column', filter: {} }];
  const module = load('useHub.ts', {
    react: h.react, './api.ts': { api: {
      feedPage: async (_limit: number, before: { id: number } | undefined, _q: unknown, _signal: AbortSignal, _progress: unknown, scope?: string) => {
        calls.push({ scope, before: before?.id });
        return { complete: true, events: !scope ? [event(1)] : before ? page(1, 2) : page(3, 200) };
      }, feedCount: async () => ({ posts: 0, tasks: 0 }),
    }, FEED_PAGE: 1000 }, './posts.ts': posts, './feedCache.ts': feedCache, './federation.ts': federation, './projects.ts': {},
  }, { AbortController, window: { setTimeout: () => 0 }, setTimeout, clearTimeout });
  let epochs = new Map<string, number>();
  const render = () => h.render(() => module.useColumnFeeds(defs, () => defs, new Map(), onEvent, 0, new Set(), undefined, epochs));
  try {
    render();
    await new Promise(resolve => setTimeout(resolve, 0));
    receive(event(203));
    epochs = new Map([['a', 1]]);
    render();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(calls, [{ scope: undefined, before: undefined }, { scope: 'a', before: undefined }, { scope: 'a', before: 3 }]);
    assert.equal(render().feeds.get('column').events.length, 203);
  } finally { h.unmount(); }
});

test('SSE connects after a snapshot starts always recovers changes missed before connection', async()=> {
 const h=hooks(), streams:any[]=[], reads:any[]=[];
 const source={id:'a',view_index:1};
 const stale={projects:[{id:'w:a:p'}],tasks:[{id:'w:a:t',project_id:'w:a:p',status:'running',queued:[{id:'old-queue'}]}],approvals:[],questions:[],availableSources:['','a'],unavailableSources:[]};
 const module=load('useHub.ts', {
  react:h.react,'./api.ts':{api:{state:(progress:any)=>new Promise(resolve=>reads.push({progress,finish:resolve})),remember(){}},FEED_PAGE:1000},
  './federation.ts':{...federation,discoverSources:async()=>{},getSources:()=>[source],subscribeSources:()=>()=>{},sourceConnected(){}},
  './posts.ts':posts,'./projects.ts':{assignProjectColors(){},forgetProjectColors(){}},'./feedCache.ts':{},
 }, {EventSource:class{onopen:any;onerror:any;constructor(){streams.push(this);}close(){}},setTimeout,clearTimeout,setInterval:()=>0,clearInterval(){}});
 const render=()=>h.render(()=>module.useHub());
 try {
  render(); streams[0].onopen(); streams[1].onopen();
  // The server has already produced stale, but response delivery remains pending.
  // The remote SSE disconnects; task finishes/queue drains while disconnected.
  streams[1].onerror(); streams[1].onopen();
  reads[0].finish(stale); await new Promise(r=>setTimeout(r,0));
  assert.equal(reads.length,2,'late connections coalesce into one mandatory catch-up');
  assert.equal(render().tasks.get('w:a:t').status,'running');
  assert.equal(render().tasks.get('w:a:t').queued[0].id,'old-queue');
  reads[1].finish({...stale,tasks:[{...stale.tasks[0],status:'done',queued:[]}]});
  await new Promise(r=>setTimeout(r,0));
  assert.equal(render().tasks.get('w:a:t').status,'done');
  assert.equal(render().tasks.get('w:a:t').queued.length,0);
 } finally { h.unmount(); }
});


test('idle thread schedules middle and trailing markers and keeps malformed drafts', async () => {
  const h = hooks();
  const calls: string[] = [];
  const jsx = (type: any, props: any) => ({type, props});
  const module = load('Compose.tsx', {
    react: h.react, 'react/jsx-runtime': {jsx, jsxs: jsx}, 'lucide-react': {},
    '../../shared/compose.ts': compose, './api.ts': {workspaceOperationId: () => 'op', api: {
      scheduleReply: async (_id: string, body: string, at: string) => {
        assert.ok(Math.abs(Date.parse(at) - Date.now() - 300_000) < 2000);
        calls.push(body);
        return {task_id: 'task'};
      },
      send: () => assert.fail('scheduled input reached immediate delivery'),
    }},
    './workspace.ts': {}, './drafts.ts': {getDraft() {}, setDraft() {}, useDraftSync() {}},
    './files.ts': {}, './projects.ts': {}, './settings.ts': {}, './skills.ts': {useSkills: () => []},
    './Modal.tsx': {}, './queuedShortcut.ts': {QueuedShortcut: class { reset() {} }},
  });
  const render = () => h.render(() => module.ReplyBox({task: {id:'task', engine:'claude', status:'done'},
    projects: [], tasks: [], inputRef: {current:null}, onError: assert.fail})).props.children.at(-1).props;
  try {
    for (const [input, action] of [['진행 #later {+5m} 상황','onSubmit'], ['진행 상황 #later {+5m}','onSendClick'], ['    #later {+2m}\n\n다시 확인 #later {+5m}', 'onSubmit']]) {
      render().onChange(input);
      const editor = render();
      assert.equal(editor.submitLabel, '예약');
      assert.equal(editor.submitDisabled, false);
      editor[action]();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    for (const input of ['진행 #later {+5} 상황', '다시 확인 #later{+5m}', '진행 #later {+5m} 상황 #later {+2m}']) {
      render().onChange(input);
      const editor = render();
      assert.equal(editor.submitDisabled, true);
      editor.onSubmit();
      assert.equal(render().value, input);
    }
    assert.deepEqual(calls, ['진행 상황','진행 상황','    #later {+2m}\n\n다시 확인']);
  } finally { h.unmount(); }
});

test('editing a durably pending queue deletion preserves text and drafts after leaving the thread', async()=>{
 const h=hooks();let draft:any={text:'existing draft',pick:null};let reject!:(e:Error)=>void;
 class SharedPending extends Error {}
 const jsx=(type:any,props:any)=>({type,props});
 const module=load('Compose.tsx',{
  react:{...h.react,Fragment:'fragment'},'react/jsx-runtime':{jsx,jsxs:jsx},'lucide-react':{},
  '../../shared/compose.ts':compose,'./api.ts':{api:{cancelQueued:()=>new Promise((_resolve,r)=>{reject=r;})}},
  './workspace.ts':{SharedPending},'./drafts.ts':{getDraft:()=>draft,setDraft:(_key:string,value:any)=>{draft=value;},useDraftSync(){}},
  './files.ts':{},'./projects.ts':{},'./settings.ts':{},'./skills.ts':{useSkills:()=>[]},'./Modal.tsx':{},
  './queuedShortcut.ts':{QueuedShortcut:class{reset(){}}},
 },{requestAnimationFrame(){}});
 const task={id:'task',engine:'claude',status:'running',queued:[{id:'q',text:'queued original'}]};
 const render=()=>h.render(()=>module.ReplyBox({task,projects:[],tasks:[],inputRef:{current:null},onError(){}}));
 const find=(node:any):any=>{
  if(!node||typeof node!=='object')return;
  if(node.props?.title==='대기열에서 빼서 입력창에서 고치기')return node;
  for(const child of [node.props?.children].flat(Infinity)){const result=find(child);if(result)return result;}
 };
 try {
  find(render()).props.onClick();
  assert.equal(draft.text,'queued original\nexisting draft','original is saved before DELETE responds');
  draft={text:draft.text+'\nnewer draft',pick:'now'};h.unmount();
  reject(new SharedPending());await new Promise(r=>setTimeout(r,0));
  assert.equal(draft.text,'queued original\nexisting draft\nnewer draft');assert.equal(draft.pick,'now');
 } finally {h.unmount();}
});


test('dynamic model autocomplete and compose preview share the checked Fable reference',()=>{
  const jsx=(type:any,props:any)=>({type,props});
  const module=load('Compose.tsx',{
    react:hooks().react,'react/jsx-runtime':{jsx,jsxs:jsx},'lucide-react':{},'../../shared/compose.ts':compose,
    './api.ts':{},'./workspace.ts':{},'./drafts.ts':{},'./files.ts':{},'./projects.ts':{},'./skills.ts':{},'./settings.ts':{},'./Modal.tsx':{},'./queuedShortcut.ts':{},
  },{},'\nexport {suggest,interpretNew};');
  const catalog={engine:'claude' as const,checkedAt:'2026-11-17T00:00:00Z',updatedAt:'2026-11-17T00:00:00Z',
    models:[{id:'claude-fable-5-1[1m]',resolvedId:'claude-fable-5-1',label:'Fable',efforts:['high' as const,'max' as const]}]};
  const runners=[{runnerId:'local-test',label:'local',connected:true,catalogs:{claude:catalog}}];
  const tags=modelCatalog.catalogModelTags(runners.map(r=>r.catalogs));
  const suggestions=module.suggest('#fa',3,[],[],'route',[],tags);
  assert.ok(suggestions.items.some((item:any)=>item.insert==='fable'));
  const settings={claude:{model:null,effort:null},codex:{model:null,effort:null},agy:{model:null,effort:null}};
  const preview=module.interpretNew('@demo:/tmp/demo #fable 검토',[],[],[],settings,runners);
  assert.equal(preview.ok,true);
  assert.ok(preview.rows.some((row:any)=>row.label==='모델'&&row.value.includes('claude-fable-5-1[1m]')));
  assert.ok(preview.rows.some((row:any)=>row.label==='할 일'&&row.value==='검토'));
});

test('existing model dialog selects actual models and supported effort while retaining a disappeared selection',async()=>{
  const h=hooks(),jsx=(type:any,props:any)=>({type,props});
  let runners:any[]=[{runnerId:'local-test',label:'local',connected:true,catalogs:{
    claude:{engine:'claude',checkedAt:'2026-11-17T00:00:00Z',updatedAt:'2026-11-17T00:00:00Z',models:[{id:'claude-fable-5-1[1m]',resolvedId:'claude-fable-5-1',label:'Fable',efforts:['low','medium','high','xhigh','max']}]},
    agy:{engine:'agy',checkedAt:'2026-11-17T00:00:00Z',updatedAt:'2026-11-17T00:00:00Z',models:[{id:'gemini-4-hydrogen-xhigh',label:'Hydrogen XHigh',efforts:['xhigh']}]},
  }}];
  const saved:any[]=[];
  const settings={claude:{model:null,effort:'high'},codex:{model:null,effort:null},agy:{model:null,effort:'high'}};
  const module=load('ModelDialog.tsx',{
    react:h.react,'react/jsx-runtime':{jsx,jsxs:jsx},'lucide-react':{},'../../shared/compose.ts':compose,
    './modelCatalogs.ts':{useModelCatalogs:()=>({runners,loading:false,error:'',refresh(){}})},
    './workspace.ts':{workspaceId:''},'./settingsPanel.tsx':{SettingsEditor:'SettingsEditor',useSettingsPanel:()=>({active:false,embedded:true})},
    './settings.ts':{normalizeSettings:(s:any)=>s.pi?s:{...s,pi:{model:null,effort:null}},saveSettings:async(value:any)=>{saved.push(value);}},'./format.ts':{},'./model-dialog.css':{},
    '../../shared/runner-usage.ts':runnerUsage,
  },{AbortController,AbortSignal,fetch:async()=>({ok:true,json:async()=>settings})});
  const render=()=>h.render(()=>module.ModelDialog({onClose(){}}));
  const all=(node:any,match:(node:any)=>boolean):any[]=>!node||typeof node!=='object'?[]:Array.isArray(node)?node.flatMap(child=>all(child,match)):[...(match(node)?[node]:[]),...all(node.props?.children,match)];
  render();await new Promise(resolve=>setImmediate(resolve));
  let tree=render();
  const select=(name:string)=>all(tree,node=>node.type==='select'&&node.props['aria-label']===name)[0];
  const fable=compose.catalogModelName('claude','claude-fable-5-1[1m]');
  assert.ok(all(select('Claude 기본 모델'),node=>node.type==='option').some(node=>node.props.value===fable));
  select('Claude 기본 모델').props.onChange({target:{value:fable}});tree=render();
  const hydrogen=compose.catalogModelName('agy','gemini-4-hydrogen-xhigh');
  select('Antigravity 기본 모델').props.onChange({target:{value:hydrogen}});tree=render();
  const effort=all(tree,node=>node.props?.role==='radiogroup'&&node.props['aria-label']==='Antigravity effort')[0];
  assert.deepEqual(all(effort,node=>node.type==='input').map(node=>node.props.value),['','xhigh']);
  assert.equal(all(effort,node=>node.type==='input'&&node.props.value==='')[0].props.checked,true,'changing a variant clears an incompatible old effort');
  runners=[{...runners[0],catalogs:{...runners[0].catalogs,claude:{...runners[0].catalogs.claude,models:[],error:'offline'}}}];
  tree=render();
  assert.equal(select('Claude 기본 모델').props.value,fable);
  assert.ok(all(select('Claude 기본 모델'),node=>node.type==='option').some(node=>node.props.value===fable&&node.props.disabled));
  const form=all(tree,node=>node.type==='form')[0];await form.props.onSubmit({preventDefault(){}});
  assert.equal(saved[0].claude.model,fable);assert.equal(saved[0].agy.model,hydrogen);
  h.unmount();
});

test('model usage switches runners without letting the former response overwrite the selected runner', async () => {
  const h = hooks();
  const jsx = (type: any, props: any) => ({ type, props });
  const settings = Object.fromEntries(compose.ENGINES.map(engine => [engine, { model: null, effort: null }]));
  const local = { id: 'local', label: '이 Mac' };
  const remote = { id: 'default', label: 'srv19', source: 'shared-source' };
  const requests: { params: URLSearchParams; signal: AbortSignal; resolve: (response: Response) => void }[] = [];
  const module = load('ModelDialog.tsx', {
    react: h.react, 'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react': {}, '../../shared/compose.ts': compose,
    './settingsPanel.tsx': { SettingsEditor: 'SettingsEditor', useSettingsPanel: () => ({ active: true, embedded: true }) },
    './settings.ts': {}, './format.ts': {}, './model-dialog.css': {}, '../../shared/runner-usage.ts': runnerUsage,
  }, {
    AbortController, AbortSignal, URLSearchParams,
    fetch: (path: string, { signal }: { signal: AbortSignal }) => {
      if (path === '/api/settings') return Promise.resolve(Response.json(settings));
      if (path === '/api/runner-usage') return Promise.resolve(Response.json([local, remote]));
      const { searchParams } = new URL(path, 'http://desk');
      return new Promise<Response>(resolve => requests.push({ params: searchParams, signal, resolve }));
    },
  });
  const render = () => h.render(() => module.ModelDialog({ onClose() {} }));
  function find(node: any, matches: (node: any) => boolean): any {
    if (!node || typeof node !== 'object') return;
    if (matches(node)) return node;
    const children = Array.isArray(node) ? node : [node.props?.children];
    for (const child of children) {
      const hit = find(child, matches);
      if (hit) return hit;
    }
  }
  render();
  await new Promise(resolve => setImmediate(resolve));
  let tree = render();
  const selector = find(tree, node => node.type === 'select' && node.props.value === '/local');
  assert.ok(selector);
  assert.equal(requests.length, 4);
  selector.props.onChange({ target: { value: 'shared-source/default' } });
  tree = render();
  assert.ok(requests.slice(0, 4).every(request => request.signal.aborted));
  assert.ok(requests.slice(4).every(request => request.params.get('source') === remote.source));
  assert.equal(requests.length, 8);
  const reply = (request: typeof requests[number], usedPercent: number, status: string) => request.resolve(Response.json({
    status, value: { engine: request.params.get('engine'), plan: null, fetchedAt: '2026-11-19T03:00:00Z',
      windows: [{ label: '5시간', usedPercent, resetsAt: null }] },
  }));
  requests.slice(4).forEach(request => reply(request, 60, 'offline'));
  requests.slice(0, 4).forEach(request => reply(request, 9, 'ready'));
  await new Promise(resolve => setImmediate(resolve));
  tree = render();
  const row = find(tree, node => node.type?.name === 'UsageRows' && node.props.reading?.value?.engine === 'codex');
  assert.equal(row.props.reading.status, 'offline');
  assert.equal(row.props.reading.value.windows[0].usedPercent, 60);
  h.unmount();
});


for (const remoteAt of ['1900-01-01T00:00:00.000Z','2099-01-01T00:00:00.000Z']) test(`manual model refresh compares changed snapshots across remote clock skew ${remoteAt.slice(0,4)}`,async()=>{
  const h=hooks();let now=Date.parse('2026-11-17T00:00:00Z'),poll=()=>{};
  const calls:boolean[]=[];
  const make=(checkedAt:string)=>[{runnerId:'remote-clock',label:'remote',connected:true,supported:true,catalogs:Object.fromEntries(['claude','codex','agy'].map(engine=>[engine,{engine,checkedAt,updatedAt:checkedAt,models:[{id:'fixture-model',label:'fixture',efforts:null}]}]))}];
  let response=make(remoteAt);
  const module=load('modelCatalogs.ts',{
    react:h.react,'./api.ts':{api:{modelCatalogs:async(_source:string,force:boolean)=>{calls.push(force);return response;}}},
  },{Date:{now:()=>now},AbortSignal:{timeout:()=>new AbortController().signal},setInterval:(callback:()=>void)=>{poll=callback;return 1;},clearInterval(){},setTimeout:()=>1,clearTimeout(){}});
  const render=()=>h.render(()=>module.useModelCatalogs());
  render();await new Promise(resolve=>setImmediate(resolve));let state=render();assert.equal(state.loading,false);
  now+=1000;state.refresh();await new Promise(resolve=>setImmediate(resolve));state=render();
  assert.equal(state.loading,true,'an unchanged snapshot cannot complete a refresh even if its remote clock is in the future');
  response=make(new Date(Date.parse(remoteAt)+1000).toISOString());now+=2001;poll();await new Promise(resolve=>setImmediate(resolve));state=render();
  assert.equal(state.loading,false,'a changed snapshot completes even if its timestamp is behind the browser clock');
  assert.deepEqual(calls,[false,true,false]);h.unmount();
});


test('grouped history stays readable with bounded SSE and releases on same-query ungrouping', async () => {
  const h = hooks();
  const event = (id: number) => ({id, task_id: `task-${Math.floor(id / 1000)}`, session_id:'s', kind:'assistant',
    ts: String(id).padStart(8, '0'), payload:{text:String(id)}});
  const timers = new Map<number, () => void>();
  let timer = 0, receive: (batch: any[]) => void = () => {}, reads = 0;
  const setTimer = (fn: () => void) => {timers.set(++timer, fn); return timer;};
  const defs: any[] = [{id:'column', filter:{}, byTask:true}];
  const module = load('useHub.ts', {
    react:h.react, './api.ts':{api:{
      feedPage:async()=>({events:Array.from({length:200}, (_,i)=>event(11801+i)),complete:true}),
      feed:async()=>{ reads++; return Array.from({length:11800}, (_,i)=>event(i+1)); },
      feedCount:async()=>({posts:60000,tasks:60}),
    }, FEED_PAGE:1000},
    './federation.ts':federation, './posts.ts':posts, './feedCache.ts':feedCache,
    './projects.ts':{}, './draftRetention.ts':draftRetention,
  }, {AbortController, window:{setTimeout:setTimer},setTimeout:setTimer,clearTimeout:(id:number)=>timers.delete(id)});
  const subscribe = (fn: (batch:any[])=>void) => {receive=fn; return ()=>{};};
  const render = () => h.render(()=>module.useColumnFeeds(defs,()=>defs,new Map(),()=>()=>{},0,new Set(),subscribe));
  const settle = async () => {await Promise.resolve();await Promise.resolve();};
  try {
    render(); await settle();
    render().loadEarlier('column'); await settle();
    assert.equal(render().feeds.get('column').events.length,12000);
    render().setReading('column',true);
    render().setReading('column',false);
    for(let batch=0;batch<3;batch++) {
      receive(Array.from({length:12000},(_,i)=>({event:event(12001+batch*12000+i)})));
      const result=render();
      assert.equal(result.feeds.get('column').events.length,15000);
      assert.equal(result.feeds.get('column').events[0].id,1);
      result.setReading('column',true); result.setReading('column',false);
      assert.equal(reads,1,'revisiting retained cards does not refetch history');
    }
    defs[0]={...defs[0],byTask:false}; render();
    assert.equal(render().feeds.get('column').events.length,3000,'same ID and filter must not preserve grouping protection');
    receive(Array.from({length:12000},(_,i)=>({event:event(48001+i)})));
    assert.equal(render().feeds.get('column').events.length,3000);
    assert.equal(reads,1);
  } finally {h.unmount();}
});

for (const edited of [false, true]) test(`retained middle gaps recover through real API cursors (edited=${edited})`, async () => {
  const {api, FEED_PAGE} = await import('../../web/src/api.ts');
  const originalFetch = globalThis.fetch;
  const h = hooks();
  const event = (id:number): any => ({id,task_id:id===500?'gap-only':'task',session_id:'s',kind:'assistant',
    ts:String(id).padStart(8,'0'),payload:{text:String(id)}});
  const make = (id:number) => edited && id===1301 ? {...event(50),edited_at:'00001301'} : event(id);
  let data = Array.from({length:200},(_,i)=>make(i+101));
  const requests: {id:number;ts:string}[]=[];
  let fail=false, receive:(batch:any[])=>void=()=>{};
  const timers=new Map<number,()=>void>();let timer=0;
  const setTimer=(fn:()=>void)=>{timers.set(++timer,fn);return timer;};
  globalThis.fetch=async input=>{
    const url=new URL(String(input),'http://desk');
    if(url.pathname==='/api/workspaces') return Response.json([]);
    if(url.pathname==='/api/feed/count') return Response.json({posts:data.length,tasks:2});
    assert.equal(url.pathname,'/api/feed');
    const id=Number(url.searchParams.get('cursor_id')),ts=url.searchParams.get('before_ts')!;
    if(id!==Number.MAX_SAFE_INTEGER) requests.push({id,ts});
    if(fail && id!==Number.MAX_SAFE_INTEGER) {fail=false;return new Response('{}',{status:503});}
    assert.equal(url.searchParams.get('edited_order'),'1');
    const before={id,ts};
    return Response.json(data.filter(e=>federation.compareEvents(e,before)<0)
      .sort(federation.compareEvents).slice(-Number(url.searchParams.get('limit'))));
  };
  const defs=[{id:'column',filter:{},byTask:true}];
  const module=load('useHub.ts',{
    react:h.react,'./api.ts':{api,FEED_PAGE},'./federation.ts':federation,'./posts.ts':posts,'./feedCache.ts':feedCache,
    './projects.ts':{},'./draftRetention.ts':draftRetention,
  },{AbortController,window:{setTimeout:setTimer},setTimeout:setTimer,clearTimeout:(id:number)=>timers.delete(id)});
  const subscribe=(fn:(batch:any[])=>void)=>{receive=fn;return()=>{};};
  const render=()=>h.render(()=>module.useColumnFeeds(defs,()=>defs,new Map(),()=>()=>{},0,new Set(),subscribe));
  const settle=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
  try {
    await federation.discoverSources(true);
    render();await settle();render().loadEarlier('column');await settle();
    assert.equal(render().feeds.get('column').events.length,200);
    data=Array.from({length:4200},(_,i)=>make(i+101));
    receive(data.filter(e=>Number(e.edited_at??e.ts)>300).map(event=>({event})));
    let feed=render().feeds.get('column');
    assert.equal(feed.events.length,3200);
    assert.equal(feed.events.some((e:any)=>e.task_id==='gap-only'),false);
    assert.equal(feedCache.feedCursor(feed)!.id,edited?50:1301);
    fail=true;render().loadEarlier('column');await settle();
    assert.equal(feedCache.feedCursor(render().feeds.get('column'))!.id,edited?50:1301,'failed response preserves recovery cursor');
    for(let i=0;i<5 && render().feeds.get('column').more;i++) {render().loadEarlier('column');await settle();}
    feed=render().feeds.get('column');
    assert.equal(feed.more,false);
    assert.ok(feed.events.some((e:any)=>e.task_id==='gap-only'),'unique task inside evicted range is reachable');
    assert.equal(feed.events.length,4200);
    assert.equal(new Set(feed.events.map((e:any)=>e.id)).size,4200);
    assert.deepEqual(requests.map(r=>r.id),[101,edited?50:1301,edited?50:1301,301]);
    assert.equal(requests[1].ts,'00001301','edited_at is the exclusive boundary, not original ts');
    render().loadEarlier('column');await settle();assert.equal(requests.length,4,'exhaustion cannot repeat the cursor chain');
  } finally {h.unmount();globalThis.fetch=originalFetch;}
});

for (const boundary of ['gap', 'history']) for (const failure of [false, true]) test(`an empty cache recovers the surviving task (${boundary}, failure=${failure})`, async () => {
  const {api,FEED_PAGE}=await import('../../web/src/api.ts');
  const originalFetch=globalThis.fetch,h=hooks();
  const survivor=boundary==='gap'?301:100, cursor=boundary==='gap'?302:101;
  const event=(id:number):any=>({id,task_id:id===survivor?'B':'A',session_id:'s',kind:'assistant',
    ts:String(id).padStart(8,'0'),payload:{text:String(id)}});
  let data=Array.from({length:200},(_,i)=>event(i+101));
  let receive:(batch:any[])=>void=()=>{},fail=false;
  const cursors:number[]=[],timers=new Map<number,()=>void>();let timer=0;
  const setTimer=(fn:()=>void)=>{timers.set(++timer,fn);return timer;};
  globalThis.fetch=async input=>{
    const url=new URL(String(input),'http://desk');
    if(url.pathname==='/api/workspaces')return Response.json([]);
    if(url.pathname==='/api/feed/count')return Response.json({posts:data.length,tasks:2});
    assert.equal(url.pathname,'/api/feed');
    const id=Number(url.searchParams.get('cursor_id')),ts=url.searchParams.get('before_ts')!;
    if(id!==Number.MAX_SAFE_INTEGER)cursors.push(id);
    if(fail){fail=false;return new Response('{}',{status:503});}
    return Response.json(data.filter(e=>federation.compareEvents(e,{id,ts})<0)
      .sort(federation.compareEvents).slice(-Number(url.searchParams.get('limit'))));
  };
  const defs=[{id:'column',filter:{},byTask:true}];let gone=new Set<string>();
  const module=load('useHub.ts',{
    react:h.react,'./api.ts':{api,FEED_PAGE},'./federation.ts':federation,'./posts.ts':posts,'./feedCache.ts':feedCache,
    './projects.ts':{},'./draftRetention.ts':draftRetention,
  },{AbortController,window:{setTimeout:setTimer},setTimeout:setTimer,clearTimeout:(id:number)=>timers.delete(id)});
  const subscribe=(fn:(batch:any[])=>void)=>{receive=fn;return()=>{};};
  const render=()=>h.render(()=>module.useColumnFeeds(defs,()=>defs,new Map(),()=>()=>{},0,gone,subscribe));
  const settle=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
  try {
    await federation.discoverSources(true);render();await settle();
    if(boundary==='gap'){
      render().loadEarlier('column');await settle();
      receive(Array.from({length:3001},(_,i)=>({event:event(i+301)})));
    }
    gone=new Set(['A']);data=[event(survivor)];render();
    let feed=render().feeds.get('column');
    assert.equal(feed.events.length,0);assert.equal(feed.more,true);
    assert.equal(feedCache.feedCursor(feed)!.id,cursor);
    cursors.length=0;
    if(failure){fail=true;render().loadEarlier('column');await settle();
      assert.deepEqual(cursors,[cursor]);
      assert.equal(feedCache.feedCursor(render().feeds.get('column'))!.id,cursor);
      assert.equal(render().feeds.get('column').more,true);
    }
    render().loadEarlier('column');await settle();feed=render().feeds.get('column');
    assert.deepEqual(cursors,failure?[cursor,cursor]:[cursor]);
    assert.equal(feed.events.length,1);assert.equal(feed.events[0].task_id,'B');
    assert.equal(posts.buildPosts(feed.events)[0].taskId,'B');
    assert.equal(feed.more,false);
    const count=cursors.length;render().loadEarlier('column');await settle();assert.equal(cursors.length,count);
  }finally{h.unmount();globalThis.fetch=originalFetch;}
});


test('thread usage ignores late former runner responses and keeps only same-runner offline values', async () => {
  const h=hooks(), jsx=(type:any,props:any)=>({type,props});
  const pending: {path:string; resolve:(value:any)=>void}[]=[];
  let poll:()=>void=()=>{};
  const module=load('ThreadUsage.tsx',{
    react:h.react,'react/jsx-runtime':{jsx,jsxs:jsx},'../../shared/compose.ts':compose,
    '../../shared/runner-usage.ts':runnerUsage,'./threadUsage.ts':threadUsage,'./thread-usage.css':{},
    './usageReader.ts':{readUsageApi:(path:string)=>path==='runner-usage'
      ? Promise.resolve([{id:'local',runnerId:'mac',label:'Mac'},{id:'server',runnerId:'server',label:'Server'}])
      : new Promise(resolve=>pending.push({path,resolve}))},
  },{AbortController,URLSearchParams,setTimeout:(fn:()=>void)=>{poll=fn;return 1;},clearTimeout(){}});
  let task:any={id:'task',runner_id:'mac',engine:'codex',source:'app',runner_connected:true};
  const render=()=>h.render(()=>module.ThreadUsage({task,model:'gpt-5'}));
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  const reading=(usedPercent:number)=>({status:'ready',value:{engine:'codex',plan:null,fetchedAt:'2026-11-25T00:00:00Z',windows:[{label:'5시간',usedPercent,resetsAt:null,applicability:'all'}]}});
  render();await tick();
  pending[0].resolve(reading(10));await tick();
  let tree=render();assert.match(tree.props.children[0].props['aria-label'],/90% 남음/);
  task={...task,runner_id:'server'};
  assert.equal(render(),null,'old runner value hidden synchronously');await tick();
  pending[1].resolve(reading(70));await tick();tree=render();assert.match(tree.props.children[0].props['aria-label'],/30% 남음/);
  poll();await tick();
  task={...task,runner_id:'mac'};assert.equal(render(),null);await tick();
  pending[2].resolve(reading(99));await tick();assert.equal(render(),null,'late former request cannot fill new runner');
  pending[3].resolve(reading(20));await tick();tree=render();assert.match(tree.props.children[0].props['aria-label'],/80% 남음/);
  task={...task,runner_connected:false};tree=render();assert.match(tree.props.className,/stale/);
  tree.props.children[0].props.onClick({currentTarget:{getBoundingClientRect:()=>({left:20,bottom:50})}});tree=render();assert.ok(tree.props.children[1]);
  tree.props.onKeyDown({key:'Escape',preventDefault(){},stopPropagation(){}});tree=render();assert.equal(tree.props.children[1],false);
  h.unmount();
});

for (const stage of ['targets','reading']) for (const failure of ['network',401,403,404,408,410,429]) test(`thread usage cache after ${failure} at ${stage} from actual API reader`, async () => {
  const h=hooks(),jsx=(type:any,props:any)=>({type,props});
  let poll:()=>void=()=>{}, failed=false;
  const value={engine:'codex',plan:null,fetchedAt:'2026-11-25T00:00:00Z',windows:[{label:'5시간',usedPercent:25,resetsAt:null,applicability:'all'}]};
  const globals={AbortController,AbortSignal,URLSearchParams,setTimeout:(fn:()=>void)=>{poll=fn;return 1;},clearTimeout(){},
    fetch:async(path:string)=>{
      if (failed && (stage==='targets' || path.includes('engine='))) {
        if(failure==='network')throw new TypeError('Failed to fetch');
        // Permission errors can be HTML; the reader must retain the HTTP status.
        return new Response('<html>unavailable</html>',{status:Number(failure)});
      }
      return Response.json(path==='runner-usage'||path==='/api/runner-usage'
        ?[{id:'local',runnerId:'mac',label:'Mac'}]:{status:'ready',value});
    }};
  const module=load('ThreadUsage.tsx',{
    react:h.react,'react/jsx-runtime':{jsx,jsxs:jsx},'../../shared/compose.ts':compose,
    '../../shared/runner-usage.ts':runnerUsage,'./threadUsage.ts':threadUsage,'./thread-usage.css':{},
  },globals);
  const render=()=>h.render(()=>module.ThreadUsage({task:{id:'task',runner_id:'mac',engine:'codex',source:'app',runner_connected:true},model:'gpt-5'}));
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  render();await tick();assert.ok(render());
  failed=true;poll();await tick();const tree=render();
  if(failure==='network'||failure===408||failure===429){assert.match(tree.props.className,/stale/);assert.match(tree.props.children[0].props['aria-label'],/75% 남음/);}
  else assert.equal(tree,null,'confirmed rejection removes the former measurement');
  failed=false;poll();await tick();assert.ok(render(),'a later authorized response can restore the bar');
  h.unmount();
});

for(const engines of [['claude','codex','agy','pi'],['codex']])test(`catalog polling waits for advertised engines: ${engines.join(',')}`,async()=>{
 const h=hooks();let now=Date.parse('2026-11-17T00:00:00Z'),poll=()=>{},reads=0;
 const catalog=(engine:string)=>({engine,checkedAt:'2026-11-17T00:00:00Z',updatedAt:'2026-11-17T00:00:00Z',models:[]});
 let response:any[]=[{runnerId:'fixture',label:'fixture',connected:true,supported:true,engines,catalogs:Object.fromEntries(engines.filter(e=>e!=='codex').map(e=>[e,catalog(e)]))}];
 const module=load('modelCatalogs.ts',{react:h.react,'./api.ts':{api:{modelCatalogs:async()=>{reads++;return response;}}}},
 {Date:{now:()=>now},AbortSignal:{timeout:()=>new AbortController().signal},setInterval:(fn:()=>void)=>{poll=fn;return 1;},clearInterval(){},setTimeout:()=>1,clearTimeout(){}});
 const render=()=>h.render(()=>module.useModelCatalogs());
 render();await new Promise(r=>setImmediate(r));assert.equal(render().loading,true);
 response=[{...response[0],catalogs:{...response[0].catalogs,codex:catalog('codex')}}];now+=2001;poll();
 await new Promise(r=>setImmediate(r));assert.equal(render().loading,false);assert.equal(reads,2);
 now+=2001;poll();await new Promise(r=>setImmediate(r));assert.equal(reads,2,'complete catalogs retain the normal cache interval');h.unmount();
});


test('project SSE renames update all task labels and survive an in-flight snapshot', async () => {
  const h = hooks(), streams: any[] = [];
  const project = { id: 'project', name: 'before', root_path: '/tmp', created_at: '' };
  const task = { id: 'task', project_id: project.id, project_name: project.name, title: 'title', status: 'running', updated_at: 'same' };
  let release!: () => void;
  let block = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const module = load('useHub.ts', {
    react: h.react,
    './api.ts': { api: { state: async () => { if (block) await gate; return { projects: [project], tasks: [task],
      approvals: [], questions: [], channels: [], runner: { connected: true } }; }, remember() {} }, FEED_PAGE: 1000 },
    './federation.ts': { ...federation, discoverSources: async () => {}, getSources: () => [], subscribeSources: () => () => {} },
    './posts.ts': { mergeEvents: (_a: any, b: any) => b }, './projects.ts': { assignProjectColors() {}, forgetProjectColors() {} }, './feedCache.ts': {},
  }, { EventSource: class { onmessage: any; constructor() { streams.push(this); } close() {} },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {} });
  const render = () => h.render(() => module.useHub());
  await render().refresh(); block = true;
  const pending = render().refresh();
  streams[0].onmessage({ data: { type: 'project', project: { ...project, name: 'after' } } });
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(render().projects[0].name, 'after');
  assert.equal(render().tasks.get(task.id).project_name, 'after');
  release(); await pending;
  assert.equal(render().projects[0].name, 'after');
  assert.equal(render().tasks.get(task.id).project_name, 'after');
  assert.equal(render().tasks.get(task.id).status, 'running');
  render().updateProject({ ...project, name: 'stale HTTP response' }, project);
  assert.equal(render().projects[0].name, 'after', 'late HTTP response must preserve the newer SSE name');
});


test('a partial workspace refresh keeps a concurrent local project rename exactly once', async () => {
  const h = hooks(), streams:any[] = [];
  const local = {id:'local-project',name:'before',root_path:'/tmp',created_at:''};
  const remote = {id:federation.scopeId('shared-a','remote-project'),name:'remote',root_path:'/remote',created_at:''};
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const module = load('useHub.ts', {
    react:h.react,
    './api.ts':{api:{state:async (_progress:unknown, scope?:string) => {
      if (scope) {started.resolve();await release.promise;}
      return {projects:scope ? [remote] : [local,remote],tasks:[],approvals:[],questions:[],channels:[],availableSources:['','shared-a']};
    },remember(){}},FEED_PAGE:1000},
    './federation.ts':{...federation,discoverSources:async()=>{},getSources:()=>[],subscribeSources:()=>()=>{}},
    './posts.ts':{mergeEvents:(_a:any,b:any)=>b},'./projects.ts':{assignProjectColors(){},forgetProjectColors(){}},'./feedCache.ts':{},
  }, {EventSource:class {onmessage:any;constructor(){streams.push(this);}close(){}},setTimeout,clearTimeout,setInterval:()=>0,clearInterval(){}});
  const render = () => h.render(() => module.useHub());
  try {
    await render().refresh();
    const pending = render().refresh(true, 'shared-a');await started.promise;
    streams[0].onmessage({data:{type:'project',project:{...local,name:'after'}}});
    await new Promise(resolve => setTimeout(resolve,70));
    assert.equal(render().projects.find((p:any)=>p.id===local.id).name,'after');
    release.resolve();await pending;
    assert.equal(render().projects.length,2);
    assert.equal(new Set(render().projects.map((p:any)=>p.id)).size,2);
    assert.equal(render().projects.find((p:any)=>p.id===local.id).name,'after');
  } finally {release.resolve();h.unmount();}
});


test('compose preview uses the final control tags including non-code quotes',()=>{
 const jsx=(type:any,props:any)=>({type,props});
 const module=load('Compose.tsx',{
  react:hooks().react,'react/jsx-runtime':{jsx,jsxs:jsx},'lucide-react':{},'../../shared/compose.ts':compose,
  './api.ts':{},'./workspace.ts':{},'./drafts.ts':{},'./files.ts':{},'./projects.ts':{},'./skills.ts':{},'./settings.ts':{},'./Modal.tsx':{},'./queuedShortcut.ts':{},
 },{},'\nexport {interpretNew};');
 const input='@demo:/tmp/demo #codex #ask #opus #high #later 설명 #claude #auto #sonnet #low #now\n> #codex #ask #astra #high #later';
 const settings={claude:{model:null,effort:null},codex:{model:null,effort:null},agy:{model:null,effort:null}};
 const view=module.interpretNew(input,[],[],[],settings,[]);
 const row=(label:string)=>view.rows.find((r:any)=>r.label===label)?.value??'';
 assert.equal(view.ok,true);
 assert.match(row('엔진'),/Codex/);
 assert.match(row('모델'),/astra/i);assert.match(row('모델'),/high/);
 assert.equal(row('요청할 승인 모드'),'#ask');
 assert.match(row('전달'),/#later/);
 assert.equal(row('할 일'),compose.parseCompose(input).body);
 for(const invalid of ['@demo '+ 'a'.repeat(65537),'> '.repeat(33)+'#auto']) {
 const rejected=module.interpretNew(invalid,[],[],[],settings,[]);
 assert.equal(rejected.ok,false);assert.equal(rejected.rows[0].label,'입력 제한');
 }

});
function taskProfileHarness() {
  const h=hooks(),requests:{resolve:(value:any)=>void;reject:(error:Error)=>void}[]=[],selected:(string|null|undefined)[]=[],streams:any[]=[],notices:string[]=[];
  const jsx=(type:any,props:any)=>({type,props});
  const {TaskAccountProfile}=load('AccountProfiles.tsx',{
    react:h.react,'react/jsx-runtime':{jsx,jsxs:jsx},'../../shared/compose.ts':compose,
    'react-dom':{createPortal:(tree:any)=>tree},'./settingsPanel.tsx':{useSettingsPanel:()=>({active:true})},
    './api.ts':{api:{taskAccountProfiles:()=>new Promise((resolve,reject)=>requests.push({resolve,reject}))}},
    './sourceStream.ts':{openSourceStream:()=>{const stream={onopen:null,onerror:null,onmessage:null,close(){}};streams.push(stream);return stream;}},
  });
  const slot={getBoundingClientRect:()=>({left:500})};
  const render=(session:string)=>h.render(()=>TaskAccountProfile({slot,task:{id:'same-task',engine:'claude',reply_session_id:session},onNotice:(message:string)=>notices.push(message),onSelected:(id:string|null|undefined)=>selected.push(id)}));
  const reply=(index:number,id:string|null)=>requests[index].resolve({view:{selectedId:id,defaultId:id,profiles:[{id:'work',name:'업무',status:'ready'},{id:'personal',name:'개인',status:'ready'}]}});
  const label=(tree:any)=>tree.props.children[0].props.children[1].props.children[0];
  function selectPersonal(session:string){
    render(session).props.children[0].props.onClick();
    const options=render(session).props.children[1].props.children[0];
    options.find((b:any)=>b.props.children[0]==='개인').props.onClick();
  }
  return {h,requests,selected,streams,notices,render,reply,label,selectPersonal};
}

test('account label refreshes when context reset replaces the session of the same task',async()=>{
  const x=taskProfileHarness();x.render('old');x.reply(0,'work');await settleTitle();
  assert.equal(x.label(x.render('old')),'업무');
  x.render('new');
  assert.equal(x.requests.length,2,'the new session must query its own account');
  assert.equal(x.label(x.render('new')),'계정 확인 중','the former account is cleared while loading');
  x.reply(1,'personal');await settleTitle();
  assert.equal(x.label(x.render('new')),'개인');
  assert.equal(x.selected.at(-1),'personal');x.h.unmount();
});

test('a delayed account response from before context reset cannot replace the new selection',async()=>{
  const x=taskProfileHarness();x.render('old');x.render('new');
  assert.equal(x.requests.length,2);
  x.reply(1,'personal');await settleTitle();x.reply(0,'work');await settleTitle();
  assert.equal(x.label(x.render('new')),'개인');
  assert.deepEqual(x.selected,['personal']);x.h.unmount();
});

test('thread usage waits for the new session account and then passes that profile to the meter',()=>{
  const x=threadTitleHarness(),old={...x.task('same'),engine:'claude',reply_session_id:'old'},next={...old,reply_session_id:'new'};
  const account=(tree:any)=>x.find(tree,n=>n.type==='TaskAccountProfile');
  const usage=(tree:any)=>x.find(tree,n=>n.type==='ThreadUsage');
  account(x.render(old)).props.onSelected(null);
  assert.ok(usage(x.render(old)),'the known CLI account has usage');
  assert.equal(usage(x.render(next)),undefined,'old CLI usage must not leak into a new managed session');
  account(x.render(next)).props.onSelected('personal');
  assert.equal(usage(x.render(next)).props.profileId,'personal');
  account(x.render(next)).props.onSelected(undefined);
  assert.equal(usage(x.render(next)),undefined,'an uncertain account hides the last meter');
  account(x.render(next)).props.onSelected(null);
  assert.equal(usage(x.render(next)).props.profileId,undefined);x.h.unmount();
});


test('another window account change refreshes the same session and invalidates its old usage',async()=>{
 const x=taskProfileHarness();x.render('same-session');x.reply(0,null);await settleTitle();
 assert.equal(x.label(x.render('same-session')),'기존 CLI 로그인');
 assert.equal(x.streams.length,1,'account changes subscribe to the shared source stream');
 x.streams[0].onmessage({data:{type:'event',event:{task_id:'same-task',session_id:'same-session',kind:'status',payload:{state:'account_changed'}}}});
 assert.equal(x.selected.at(-1),undefined,'the previous CLI usage is no longer authoritative');
 assert.equal(x.requests.length,2);x.reply(1,'personal');await settleTitle();
 assert.equal(x.label(x.render('same-session')),'개인');x.h.unmount();
});

test('reconnecting revalidates an account change missed while disconnected',async()=>{
 const x=taskProfileHarness();x.render('same-session');x.reply(0,'work');await settleTitle();
 assert.equal(x.streams.length,1);x.streams[0].onerror();
 assert.equal(x.selected.at(-1),undefined);x.streams[0].onopen();
 assert.equal(x.requests.length,2);x.reply(1,'personal');await settleTitle();
 assert.equal(x.label(x.render('same-session')),'개인');x.h.unmount();
});


test('account stream ignores unrelated updates and does not duplicate the initial query',async()=>{
 const x=taskProfileHarness();x.render('session');x.streams[0].onopen();assert.equal(x.requests.length,1);
 for(const [task,session,state] of [['other','session','account_changed'],['same-task','old','account_changed'],['same-task','session','turn_done']])
  x.streams[0].onmessage({data:{type:'event',event:{task_id:task,session_id:session,kind:'status',payload:{state}}}});
 assert.equal(x.requests.length,1);x.reply(0,'work');await settleTitle();x.h.unmount();
});

test('the selecting window retains its completion notice when its own change arrives over SSE',async()=>{
 const x=taskProfileHarness();x.render('session');x.reply(0,'work');await settleTitle();
 x.selectPersonal('session');
 x.streams[0].onmessage({data:{type:'event',event:{task_id:'same-task',session_id:'session',kind:'status',payload:{state:'account_changed'}}}});
 assert.equal(x.requests.length,2,'the in-flight selection is not replaced by a read');
 x.reply(1,'personal');await settleTitle();assert.equal(x.notices.length,1);assert.equal(x.requests.length,3);
 x.reply(2,'personal');await settleTitle();assert.equal(x.label(x.render('session')),'개인');x.h.unmount();
});


test('an uncertain account selection hides the old account and retains an explicit read-only recovery',async()=>{
 const x=taskProfileHarness();x.render('session');x.reply(0,null);await settleTitle();
 const find=(node:any,match:(n:any)=>boolean):any=>match(node)?node:[node?.props?.children].flat(Infinity).filter(Boolean).map(child=>typeof child==='object'?find(child,match):undefined).find(Boolean);
 x.selectPersonal('session');
 x.requests[1].reject(new Error('처리 여부를 확인하지 못했습니다'));await settleTitle();
 const tree=x.render('session');assert.equal(x.label(tree),'계정 확인 중');assert.equal(x.selected.at(-1),undefined);
 assert.match(find(tree,n=>n?.props?.role==='alert').props.children,/처리 여부를 확인하지 못했습니다/);
 assert.equal(x.requests.length,2,'the uncertain write is not repeated automatically');
 find(tree,n=>n?.type==='button'&&n.props.children==='계정 다시 조회').props.onClick();
 x.reply(2,'personal');await settleTitle();assert.equal(x.label(x.render('session')),'개인');x.h.unmount();
});

test('closing a thread cancels the refresh queued behind its account selection',async()=>{
 const x=taskProfileHarness();x.render('session');x.reply(0,'work');await settleTitle();
 x.selectPersonal('session');
 x.streams[0].onmessage({data:{type:'event',event:{task_id:'same-task',session_id:'session',kind:'status',payload:{state:'account_changed'}}}});
 x.h.unmount();const callbacks=x.selected.length;
 x.reply(1,'personal');await settleTitle();
 assert.equal(x.requests.length,2,'a closed thread must not start another account query');
 assert.equal(x.selected.length,callbacks,'a closed thread must not update its parent');
});

test('completion notifications use the latest streamed snapshot and older cards cannot replace it', () => {
  const h=hooks(), events=new Set<(e:HubEvent)=>void>(), notices:any[]=[];
  const stored=new Map([['agent-desk.notify','1']]);
  const window={addEventListener(){}, removeEventListener(){}, setInterval:()=>0, clearInterval(){},
    __TAURI__:{core:{invoke:async(command:string,args:any)=>{if(command==='desk_notify')notices.push(args);}}}};
  const module=load('notify.ts', {react:h.react,'./notifyTasks.ts':notifyTasks,'./workspace.ts':workspace(''),'../../shared/protocol.ts':{},'./noteEvents.ts':noteEvents,'./RequestGrants.tsx':{isSendCard:()=>false}}, {
    window, document:{hasFocus:()=>false}, localStorage:{getItem:(key:string)=>stored.get(key)??null,setItem:(key:string,value:string)=>stored.set(key,value)},
    location:{href:'http://localhost/'}, URL, Date,
  });
  const task={id:'stream-notify',title:'스트리밍',status:'running',updated_at:'running'};
  const hub={synced:1,tasks:new Map([[task.id,task]]),approvals:new Map(),questions:new Map(),gone:new Set(),access:null,
    onEvent:(fn:(e:HubEvent)=>void)=>{events.add(fn);return()=>events.delete(fn);}};
  const render=()=>h.render(()=>module.useDeskNotifications(hub,()=>{}));
  const snapshot=(id:number,revision:number,text:string):HubEvent=>({id,session_id:'s',task_id:task.id,ts:'',kind:'assistant',payload:{text,streamId:'77777777-7777-4777-8777-777777777777',revision}});
  try {
    render();
    events.forEach(fn=>fn(snapshot(790001,1,'첫 토막')));
    noteEvents.reportNoteChange({type:'event_updated',event:snapshot(790001,3,'완성된 최종 응답')});
    hub.tasks=new Map([[task.id,{...task,status:'done',updated_at:'done-1'}]]);
    render();
    assert.equal(notices.at(-1)?.body,'완성된 최종 응답');
    hub.tasks=new Map([[task.id,{...task,updated_at:'running-2'}]]);
    render();
    events.forEach(fn=>fn(snapshot(790002,1,'다음 응답')));
    noteEvents.reportNoteChange({type:'event_updated',event:snapshot(790001,4,'이전 카드의 늦은 갱신')});
    hub.tasks=new Map([[task.id,{...task,status:'done',updated_at:'done-2'}]]);
    render();
    assert.equal(notices.at(-1)?.body,'다음 응답');
  } finally { h.unmount(); }
});


test('thread header keeps default effort when the session event remains outside recent thread history', () => {
  const x = threadTitleHarness(), lookup = createModelLookup();
  const started = {id: 1, task_id: 'task', session_id: 'session', ts: '2026-12-10T00:00:00Z', kind: 'status', payload: {state: 'started', detail: {model: 'claude-opus-5-5', reasoning_effort: 'medium'}}} satisfies HubEvent;
  const recent = Array.from({length: 500}, (_, i) => ({id: i + 2, task_id: 'task', session_id: 'session', ts: '2026-12-10T00:00:00Z', kind: 'assistant', payload: {text: 'fixture'}} satisfies HubEvent));
  const observations = lookup([started, ...recent], recent);
  const observation = observations.get('task');
  const text = (node: any): string => typeof node === 'string' ? node : !node || typeof node !== 'object' ? '' : [node.props?.children].flat(Infinity).map(text).join('');
  const rendered = text(x.render({...x.task('task'), engine: 'claude'}, [], recent, observation));
  assert.match(rendered, /claude-opus-5-5/);
  assert.match(rendered, /effort medium \(기본\)/);
  const explicit = text(x.render({...x.task('task'), engine: 'claude', effort: 'high'}, [], recent, observation));
  assert.match(explicit, /effort high/);
  assert.doesNotMatch(explicit, /effort medium/);
  x.h.unmount();
});

test('file inputs attach image bytes and keep ordinary file paths in the editor', async () => {
  const h = hooks(), uploaded: string[] = [], attached: string[] = [];
  let inserted = '';
  const input = {selectionStart:0,selectionEnd:0,focus(){},setSelectionRange(){}};
  const files = load('files.ts', {react:h.react,'./api.ts':{api:{upload:async(file:{name:string})=>{
    uploaded.push(file.name);return {path:`/uploads/${file.name}`};
  }}}}, {
    window:{addEventListener(){},removeEventListener(){}},
    document:{addEventListener(){},activeElement:input},requestAnimationFrame:(fn:()=>void)=>fn(),
  });
  const result=h.render(()=>files.useFileDrop({current:input},'',(text:string)=>{inserted=text;},false,{
    onImages:(images:{name:string}[])=>attached.push(...images.map(image=>image.name)),
  }));
  await result.upload([{name:'image.png',type:'image/png'},{name:'report.txt',type:'text/plain'}]);
  assert.deepEqual(attached,['image.png']);assert.deepEqual(uploaded,['report.txt']);
  assert.equal(inserted,'`/uploads/report.txt` ');
});

test('file completions accumulate text and replace the selection only once before React renders', async () => {
  const h=hooks();
  const input={value:'abc replace tail',selectionStart:4,selectionEnd:11,focus(){},
    setSelectionRange(start:number,end:number){this.selectionStart=start;this.selectionEnd=end;}};
  let inserted=input.value;
  const files=load('files.ts',{react:h.react,'./api.ts':{api:{upload:async(file:{name:string})=>({path:`/uploads/${file.name}`})}}},{
    window:{addEventListener(){},removeEventListener(){}},document:{addEventListener(){},activeElement:input},
    requestAnimationFrame(){},
  });
  const result=h.render(()=>files.useFileDrop({current:input},input.value,(text:string)=>{inserted=text;}));
  await Promise.all([0,1,2,3].map(n=>result.upload([{name:`file${n}.txt`,type:'text/plain'}])));
  for(let n=0;n<4;n++)assert.ok(inserted.includes(`\`/uploads/file${n}.txt\``),inserted);
  assert.ok(inserted.startsWith('abc '));assert.ok(inserted.endsWith(' tail'));
  assert.equal(inserted.includes('replace'),false);assert.equal(input.value,inserted);
  h.unmount();
});

for(const fallback of [false,true])test(`native image tickets preserve bytes and avoid duplicate paths (array=${fallback})`, async () => {
  const bytes=Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64'));
  const h=hooks(), events:Record<string,(event:any)=>void>={}, calls:unknown[]=[];
  const input={selectionStart:0,selectionEnd:0,focus(){},setSelectionRange(){}};
  let inserted='', pending:{name:string;size:number;load:()=>Promise<File>}[]=[];
  const files=load('files.ts',{react:h.react,'./api.ts':{api:{}}},{
    File,
    window:{addEventListener:(name:string,fn:(event:any)=>void)=>{events[name]=fn;},__TAURI__:{core:{invoke:async(command:string,args:unknown)=>{calls.push({command,args});return fallback ? Array.from(bytes) : bytes.buffer;}}}},
    document:{addEventListener(){},querySelector:()=>input,activeElement:input},requestAnimationFrame:(fn:()=>void)=>fn(),
  });
  h.render(()=>files.useFileDrop({current:input},'',(text:string)=>{inserted=text;},false,{onPendingImages:(images:typeof pending)=>{pending=images;}}));
  events['desk-drop']({detail:{paths:['/local/photo.png','/local/report.txt'],images:[{id:'ticket-1',path:'/local/photo.png',name:'photo.png',size:bytes.length,type:'image/png'}]}});
  assert.equal(pending.length,1);assert.equal(pending[0].name,'photo.png');assert.equal(pending[0].size,bytes.length);
  assert.deepEqual(calls,[]);assert.equal(inserted,'`/local/report.txt` ');
  const image=await pending[0].load();
  assert.equal(calls.length,1);assert.equal((calls[0] as any).command,'desk_take_dropped_image');assert.equal((calls[0] as any).args.id,'ticket-1');
  assert.equal(image.name,'photo.png');assert.equal(image.type,'image/png');
  assert.deepEqual([...new Uint8Array(await image.arrayBuffer())],[...bytes]);assert.equal(image.size,bytes.length);
});

test('open thread posts expedite the whole pending SSE batch without reconnecting', () => {
  const h = hooks(), streams: any[] = [];
  const active = {current:'a'};
  const timers = new Map<number,{fn:()=>void, ms:number}>();
  let seq=0;
  const module = load('useHub.ts', {
    react:h.react, './api.ts':{api:{remember(){}}},
    './federation.ts':{...federation,discoverSources:async()=>{},getSources:()=>[],subscribeSources:()=>()=>{}},
    './posts.ts':posts,'./feedCache.ts':feedCache,'./projects.ts':{assignProjectColors(){}},
  }, {EventSource:class {constructor(){streams.push(this);} close(){}},
    setTimeout(fn:()=>void,ms:number){timers.set(++seq,{fn,ms});return seq;},
    clearTimeout(id:number){timers.delete(id);},setInterval:()=>0,clearInterval(){}});
  try {
    const hub = h.render(()=>module.useHub(active));
    const received:number[]=[];
    hub.onEvent((e:HubEvent)=>received.push(e.id));
    const send=(id:number,task_id:string,kind:string)=>streams[0].onmessage({data:{
      type:'event',event:{id,task_id,kind,ts:'2026-01-01T00:00:00Z',payload:{text:'post'}}
    }});
    const flush=(delay:number)=>{
      assert.equal(timers.size,1);
      const [timer]=timers.values();
      assert.equal(timer.ms,delay);
      timers.clear();
      timer.fn();
    };
    send(1,'b','assistant');
    send(2,'a','tool');
    flush(50);
    send(3,'b','user');
    send(4,'a','user');
    send(5,'a','assistant');
    flush(0);
    active.current='b';
    send(6,'b','assistant');
    flush(0);
    assert.deepEqual(received,[1,2,3,4,5,6]);
    assert.equal(streams.length,1);
  } finally {h.unmount();}
});

test('answer completion notifies only after acceptance and keeps the destination task identity',async()=>{
 const events:CustomEvent[]=[];
 const module=load('answerComposer.tsx',{react:hooks().react,'react/jsx-runtime':{},'./drafts.ts':{}},{window:{dispatchEvent:(event:CustomEvent)=>events.push(event)},CustomEvent});
 let resolve!:(value:string)=>void;
 const pending=module.answerOperation('question',()=>new Promise<string>(done=>{resolve=done;}),'w:source:task');
 assert.equal(events.length,1);assert.equal(events[0].type,module.ANSWER_START);
 await assert.rejects(()=>module.answerOperation('question',async()=>{},'w:source:task'),/전송 중/);
 resolve('accepted');assert.equal(await pending,'accepted');
 assert.equal(events.length,2);assert.equal(events[1].type,module.ANSWER_SENT);assert.equal(events[1].detail,events[0].detail);assert.equal(events[1].detail.taskId,'w:source:task');
 await assert.rejects(()=>module.answerOperation('failed',async()=>{throw Error('failed');},'task'),/failed/);
 await module.answerOperation('skip',async()=>{});
 assert.equal(events.length,3);assert.equal(events[2].type,module.ANSWER_START);
});

test('워크스페이스 주소에서 명시한 프로젝트 이름과 SSH 계정을 구분한다',()=>{
  assert.deepEqual(projectAddress.projectAddress('@주간보고:srv51:~/workspace-test #claude 확인'),{address:'srv51',path:'~/workspace-test',name:'주간보고',explicitName:'주간보고',message:'#claude 확인'});
  assert.equal(projectAddress.projectAddress('@보고서:mhnam@srv51:~/workspace-test 질문')?.name,'보고서');
  assert.equal(projectAddress.projectAddress('srv51:~/workspace-test 질문')?.explicitName,undefined);
  assert.equal(projectAddress.projectAddress('@보고서:~/workspace-test 질문'),undefined);
  assert.deepEqual(projectAddress.addressTarget('srv51',[],[],true),{legacy:true});
  assert.ok('error' in projectAddress.addressTarget('srv51',[],[]));
  const link={id:'workspace',address:'srv51',workspace:'server',fingerprint:'key',port:4450,connected:true,admin:true,projects:[]};
  assert.deepEqual(projectAddress.addressTarget('srv51',[link],[],true),{link});
  assert.deepEqual(projectAddress.addressTarget('another',[link],[],true),{legacy:true});
  assert.equal(projectAddress.projectAddress('@보고서:/Users/test 질문'),undefined);
});

test('late aggregate counts preserve a newer workspace reconnect count', async () => {
  const h = hooks(), defs = [{ id: 'column', filter: {} }];
  const timers: (() => void)[] = [];
  const counts = new Map<string | undefined, (value: any) => void>();
  const module = load('useHub.ts', {
    react: h.react, './api.ts': { api: {
      feedPage: async () => ({ events: [], complete: true }),
      feedCount: (_q: unknown, _signal: AbortSignal, scope?: string) =>
        new Promise(resolve => counts.set(scope, resolve)),
    }, FEED_PAGE: 1000 },
    './federation.ts': { ...federation, getSources: () => [{ id: 'remote' }] },
    './posts.ts': posts, './feedCache.ts': feedCache, './projects.ts': {},
  }, { AbortController, window: { setTimeout: (fn: () => void) => timers.push(fn) }, setTimeout, clearTimeout });
  const epochs = new Map<string, number>();
  const render = () => h.render(() => module.useColumnFeeds(defs, () => defs, new Map(),
    () => () => {}, 0, new Set(), undefined, new Map(epochs)));
  try {
    render();
    timers.shift()!();
    epochs.set('remote', 1);
    render();
    counts.get('remote')!({ bySource: new Map([['remote', { posts: 7, tasks: 2 }]]) });
    await Promise.resolve();
    counts.get(undefined)!({ bySource: new Map([['', { posts: 3, tasks: 1 }]]) });
    await Promise.resolve();
    const total = render().feeds.get('column').total;
    assert.equal(total?.posts, 10);
    assert.equal(total?.tasks, 3);
  } finally { h.unmount(); }
});

test('new-work drawer previews and submits fresh work while preserving explicit task numbers', async()=>{
 const h=hooks(), jsx=(type:any,props:any)=>({type,props});
 let draft='@demo 새 요청';const sent:any[][]=[];
 const projects=[{id:'p',name:'demo',root_path:'/tmp/demo'}];
 const tasks=[{id:'old',project_id:'p',seq:1,title:'기존 작업',engine:'codex',status:'running',updated_at:'2026-12-23',permission_mode:'auto'}];
 const settings={claude:{model:null,effort:null},codex:{model:null,effort:null},agy:{model:null,effort:null}};
 const module=load('Compose.tsx',{
  react:h.react,'react/jsx-runtime':{jsx,jsxs:jsx},'lucide-react':{},'../../shared/compose.ts':compose,
  './api.ts':{api:{compose:async(...args:any[])=>{sent.push(args);return{id:'new'};}}},'./workspace.ts':{},
  './drafts.ts':{getDraftShared(){},getDraft:(key:string)=>key==='drawer'?draft:undefined,setDraft:(key:string,value:string)=>{if(key==='drawer')draft=value;},useDraftSync(){}},
  './files.ts':{},'./projects.ts':{rankProjects:()=>[]},'./skills.ts':{useSkills:()=>[]},'./settings.ts':{useSettings:()=>settings},'./Modal.tsx':{},'./queuedShortcut.ts':{},
 },{},'\nexport {interpretNew};');
 const preview=(text:string)=>module.interpretNew(text,projects,tasks,[],settings,[]);
 const row=(view:any,label:string)=>view.rows.find((r:any)=>r.label===label)?.value??'';
 assert.equal(row(preview(draft),'대상'),'@demo · 새 작업');
 assert.match(row(preview(draft),'엔진'),/Claude.*기본/);
 assert.match(row(preview('@demo#1 이어서'),'대상'),/@demo#1.*이어가기/);
 assert.match(row(preview('@demo#1 이어서'),'엔진'),/Codex.*작업 유지/);
 assert.equal(preview('@demo#2 없는 작업').ok,false);
 const tree=h.render(()=>module.ComposeDrawer({projects,tasks,inputRef:{current:null},onClose(){},onSent(){}}));
 await findField(tree).onSubmit();
 assert.equal(sent.length,1);assert.equal(sent[0][0],'@demo 새 요청');assert.equal(sent[0][4],true);
 h.unmount();
});

test('a live answer settles questions in a column whose kinds leave answers out', async () => {
  const h = hooks(), listeners = new Set<(batch: any[]) => void>();
  const event = (id: number, kind: string, payload: any, task_id = 'task') => ({ id, task_id, session_id: 'session', kind, ts: String(id).padStart(4, '0'), payload });
  const page = [event(1, 'question', { questionId: 'q', text: '배포 대상', decision: 'pending' }),
    event(2, 'assistant', { text: '배포 시점', questions: [{ title: '시점', options: ['내일'] }] }),
    event(3, 'assistant', { text: '배포 방식', questions: [{ title: '방식', options: ['무중단'] }] }, 'other')];
  const module = load('useHub.ts', {
    react: h.react, './api.ts': { api: { feedPage: async () => ({ events: page, complete: true }), feedCount: async () => ({ posts: 3, tasks: 2 }) }, FEED_PAGE: 1000 },
    './federation.ts': federation, './posts.ts': posts, './feedCache.ts': feedCache, './projects.ts': {}, './draftRetention.ts': draftRetention,
  }, { AbortController, window: { setTimeout: () => 1 }, setTimeout: () => 1, clearTimeout() {} });
  const defs = [{ id: 'column', filter: { query: '배포', kinds: ['question', 'assistant'] } }];
  const onEvent = (fn: (e: any) => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
  const render = () => h.render(() => module.useColumnFeeds(defs, () => defs, new Map(), () => () => {}, 0, new Set(), onEvent)).feeds.get('column')?.events ?? [];
  const states = () => posts.buildPosts(render()).map((p: any) => p.resolution?.payload.text);
  try {
    render(); await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(states(), [undefined, undefined, undefined]);
    for (const listener of listeners) listener([{ event: event(4, 'user', { text: '스테이징', answers: 'q', async_question_id: 99 }) }]);
    assert.deepEqual(states(), ['스테이징', undefined, undefined]);
    for (const listener of listeners) listener([{ event: event(5, 'user', { text: '내일' }) }]);
    assert.deepEqual(states(), ['스테이징', '내일', undefined]);
    assert.equal(render().length, 3, 'the answer itself is not added to the column');
    const held = render();
    for (const listener of listeners) listener([{ event: event(6, 'user', { text: '무관한 말' }) }]);
    assert.equal(render(), held);
  } finally { h.unmount(); }
});

test('questions keep answers that arrive during a page read or were held before narrowing', async () => {
  const h = hooks(), listeners = new Set<(batch: any[]) => void>(), waiting: ((page: any) => void)[] = [];
  const event = (id: number, kind: string, payload: any) => ({ id, task_id: 'task', session_id: 'session', kind, ts: String(id).padStart(4, '0'), payload });
  const ask = (id: number) => event(id, 'assistant', { text: '배포 질문', questions: [{ title: '시점', options: ['내일'] }] });
  const module = load('useHub.ts', {
    react: h.react, './api.ts': { api: { feedPage: () => new Promise(resolve => waiting.push(resolve)), feedCount: async () => ({ posts: 1, tasks: 1 }) }, FEED_PAGE: 1000 },
    './federation.ts': federation, './posts.ts': posts, './feedCache.ts': feedCache, './projects.ts': {}, './draftRetention.ts': draftRetention,
  }, { AbortController, window: { setTimeout: () => 1 }, setTimeout: () => 1, clearTimeout() {} });
  let defs: any[] = [{ id: 'column', filter: { kinds: ['assistant'] } }];
  const onEvent = (fn: (e: any) => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
  const render = () => h.render(() => module.useColumnFeeds(defs, () => defs, new Map(), () => () => {}, 0, new Set(), onEvent)).feeds.get('column')?.events ?? [];
  const states = () => posts.buildPosts(render()).filter((p: any) => p.event.payload.questions).map((p: any) => p.resolution?.payload.text);
  const settle = async () => { await Promise.resolve(); await Promise.resolve(); };
  try {
    render();
    for (const listener of listeners) listener([{ event: event(2, 'user', { text: '내일' }) }]);
    waiting.shift()!({ events: [ask(1)], complete: true }); await settle();
    assert.deepEqual(states(), ['내일'], 'the page was read before the answer');
    defs = [{ id: 'column', filter: {} }];
    render(); waiting.shift()!({ events: [ask(1), event(2, 'user', { text: '내일' }), ask(3), event(4, 'user', { text: '모레' })], complete: true }); await settle();
    defs = [{ id: 'column', filter: { kinds: ['assistant', 'question'] } }];
    render();
    assert.deepEqual(states(), ['내일', '모레'], 'narrowing keeps the known answers before its page comes');
  } finally { h.unmount(); }
});
