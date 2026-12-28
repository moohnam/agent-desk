import { requestText } from '../../shared/collaboration.ts';
import type { CollaborationEngine, SharedEngines, SharedMessageInput, SharedProjectInfo, SharedTaskInfo } from '../../shared/collaboration.ts';
import { EFFORT_TAGS, ENGINE_LABEL, ENGINE_MODELS, modelLabel, modelProblem, modelReference, TAG_HELP, type Effort, type ModelName } from '../../shared/compose.ts';
import { readSharedRequest } from '../../shared/shared-request.ts';

/** The engines a shared request can name; Antigravity cannot turn off personal MCP servers. */
export const SHARED_ENGINES: CollaborationEngine[] = ['claude', 'codex', 'pi'];

/** What tags chose for one thread, as in the desk's own: kept until another tag. Never the right to write. */
export interface SharedChoice {
  engine?: CollaborationEngine;
  model?: string;
  effort?: string;
  /** What my last request here ran with: another model starts without the files that one read. */
  last?: { engine: CollaborationEngine; model?: string };
}

/** The tags of a shared request, for completion. */
export const SHARED_TAGS = [
  { tag: 'write', help: '이 요청에만 쓰기 허용 · 편집과 명령은 하나씩 승인' },
  ...SHARED_ENGINES.map(tag => ({ tag: tag as string, help: `${ENGINE_LABEL[tag]}로 실행 (작업에 유지)` })),
  ...TAG_HELP.filter(({ tag }) => ([...SHARED_ENGINES.flatMap(e => ENGINE_MODELS[e]), ...EFFORT_TAGS] as string[]).includes(tag)),
];

export interface SharedPlan {
  /** The text starts with `#write`: the only way to ask for writing. */
  write: boolean;
  engine: CollaborationEngine;
  model?: string;
  effort?: string;
  /** What is asked, without its tags. */
  asks: string;
  /** What it runs with, in words. */
  runs: string;
  /** A tag names an engine, model or effort, which the thread then keeps. */
  tagged: boolean;
  /** The model differs from that of my last request here. */
  changed: boolean;
  problem?: string;
  body: Omit<SharedMessageInput, 'write' | 'write_epoch'> & { shown_write: boolean };
}

/** Reads a request by the hub's own rules, for what the page shows and sends. */
export function sharedPlan(text: string, choice: SharedChoice, project: Pick<SharedProjectInfo, 'role'>, known: {
  engines?: SharedEngines; modelTags?: Readonly<Record<string, ModelName>>; skills?: Iterable<string>;
}): SharedPlan {
  const find = (engine: CollaborationEngine) => known.engines?.engines.find(o => o.engine === engine);
  const chosen = choice.engine ?? SHARED_ENGINES.find(e => find(e)?.available) ?? SHARED_ENGINES[0];
  const read = readSharedRequest(text, { write: false, role: project.role, engines: SHARED_ENGINES, modelTags: known.modelTags, skills: known.skills });
  // Another engine leaves behind what was chosen for the first one. Pi has its model and effort in the settings
  // only, and a server that keeps no model or effort yet gets none.
  const kept: SharedChoice = chosen !== 'pi' && known.engines?.engineChoice ? choice : {};
  const engine = read.engine ?? chosen, mine = engine === chosen ? kept : {};
  const model = read.model === undefined ? mine.model : modelReference(read.model)?.id ?? read.model;
  const effort = read.effort ?? mine.effort;
  const option = find(engine);
  const row = option?.models.find(m => model === undefined ? m.isDefault : m.id === model);
  const modelName = row?.label ?? (model === undefined ? '기본 모델' : modelLabel(model as ModelName));
  const shownEffort = effort ?? (model === undefined ? row?.defaultEffort : undefined);
  const problem = !known.engines ? '이 컴퓨터에서 쓸 수 있는 엔진을 확인하고 있습니다'
    : read.problem ?? modelProblem(engine, read) ?? (option && !option.available ? option.reason : undefined)
    ?? (engine === 'pi' && !row ? '설정 → 에이전트 실행에서 Pi 모델을 고르세요' : undefined);
  return { write: read.write, asks: requestText(read.text), engine, model, effort,
    runs: [ENGINE_LABEL[engine], modelName, shownEffort].filter(Boolean).join(' · '),
    tagged: !!(read.engine || read.model || read.effort),
    changed: !!choice.last && (choice.last.engine !== engine || choice.last.model !== model),
    problem,
    // A model's tag alone keeps the effort, as in the desk's own threads; the hub is told with its tag.
    body: { text: read.model && !read.effort && EFFORT_TAGS.includes(effort as Effort) ? `#${effort} ${text}` : text, engine: chosen,
      ...(kept.model && { model: kept.model }), ...(kept.effort && { effort: kept.effort }), shown_write: read.write } };
}

type Request = SharedTaskInfo['requests'][number];
/** My request that is running: the only one `s` and the stop button may stop. */
export const myRunning = (shared: Pick<SharedTaskInfo, 'requests'>, me: string | undefined): Request | undefined =>
  shared.requests.find(r => r.author === me && (r.state === 'running' || r.state === 'stopping'));
export const isWaiting = (r: Request) => r.state === 'queued' || r.state === 'confirm';
