import type { CollaborationEngine, SharedEngine, SharedEngines, SharedMessageInput, SharedProjectInfo, SharedTaskInfo } from '../../shared/collaboration.ts';
import { EFFORT_TAGS, ENGINE_LABEL, modelLabel, modelReference, TAG_HELP, type ModelName } from '../../shared/compose.ts';
import { readSharedRequest } from '../../shared/shared-request.ts';

/** The engines a shared request can name; Antigravity cannot turn off personal MCP servers. */
export const SHARED_ENGINES: CollaborationEngine[] = ['claude', 'codex', 'pi'];
export const AGY_REASON = '개인 MCP를 끌 수 없어 공유 요청에는 쓸 수 없습니다';

/** What was chosen beside the send button for one thread, or for a thread about to start. */
export interface SharedChoice {
  /** Set while writing is chosen: the `write_epoch` it was chosen in, and good for no other. */
  write_epoch?: number;
  engine?: CollaborationEngine;
  model?: string;
  effort?: string;
  /** What my last request here ran with: another model starts without the files that one read. */
  last?: { engine: CollaborationEngine; model?: string };
}
type Rights = Pick<SharedProjectInfo, 'role' | 'write_epoch'>;
/** Losing the right to write raises the epoch, so a choice made before it never comes back. */
export const choosesWrite = (choice: SharedChoice, project: Rights) =>
  project.role !== 'Viewer' && choice.write_epoch !== undefined && choice.write_epoch === project.write_epoch;

/** The tags of a shared request, for completion. */
export const SHARED_TAGS = [
  { tag: 'write', help: '이 요청에만 쓰기 허용 · 편집과 명령은 하나씩 승인' },
  ...SHARED_ENGINES.map(tag => ({ tag: tag as string, help: `이 요청을 ${ENGINE_LABEL[tag]}로` })),
  ...EFFORT_TAGS.map(tag => ({ tag: tag as string, help: `이 요청의 추론 강도 ${tag}` })),
];

export interface SharedPlan {
  /** What this request may do, however it was chosen. */
  write: boolean;
  typedWrite: boolean;
  engine: CollaborationEngine;
  option?: SharedEngine;
  model?: string;
  modelName: string;
  effort?: string;
  /** A tag names another engine, model or effort than the choice shown. */
  tagged: boolean;
  /** The model differs from that of my last request here. */
  changed: boolean;
  problem?: string;
  body: Omit<SharedMessageInput, 'write' | 'write_epoch'> & { write: boolean; write_epoch?: number; shown_write: boolean };
}

/** Reads a request by the hub's own rules, for what the page shows and sends. */
export function sharedPlan(text: string, choice: SharedChoice, project: Rights, known: {
  engines?: SharedEngines; modelTags?: Readonly<Record<string, ModelName>>; skills?: Iterable<string>;
}): SharedPlan {
  const options = known.engines?.engines ?? [], find = (engine: CollaborationEngine) => options.find(o => o.engine === engine);
  const chosen = choice.engine ?? SHARED_ENGINES.find(e => find(e)?.available) ?? SHARED_ENGINES[0];
  // A server that keeps no model or effort yet gets none.
  const mine = known.engines?.engineChoice ? { model: choice.model, effort: choice.effort } : {};
  const write = choosesWrite(choice, project);
  const read = readSharedRequest(text, { write, role: project.role, engines: SHARED_ENGINES, modelTags: known.modelTags, skills: known.skills });
  const engine = read.engine ?? chosen, same = engine === chosen && read.model === undefined;
  const model = read.model === undefined ? same ? mine.model : undefined : modelReference(read.model)?.id ?? read.model;
  const effort = read.effort ?? (same ? mine.effort : undefined);
  const option = find(engine), row = option?.models.find(m => model === undefined ? m.isDefault : m.id === model);
  const modelName = row?.label ?? (read.model ? modelLabel(read.model) : model) ?? '기본 모델';
  const problem = !known.engines ? '이 컴퓨터에서 쓸 수 있는 엔진을 확인하고 있습니다'
    : read.problem ?? (option && !option.available ? option.reason : undefined)
    ?? (engine === 'pi' && model === undefined && !row ? 'Pi에서 사용할 모델을 고르세요' : undefined);
  return { write: read.write, typedWrite: read.typedWrite, engine, option, model, modelName, effort,
    tagged: !!(read.engine || read.model || read.effort),
    changed: !!choice.last && (choice.last.engine !== engine || choice.last.model !== model),
    problem,
    body: { text, engine: chosen, ...(mine.model && { model: mine.model }), ...(mine.effort && { effort: mine.effort }),
      write, ...(write && { write_epoch: choice.write_epoch }), shown_write: read.write } };
}

type Request = SharedTaskInfo['requests'][number];
/** My request that is running: the only one `s` and the stop button may stop. */
export const myRunning = (shared: Pick<SharedTaskInfo, 'requests'>, me: string | undefined): Request | undefined =>
  shared.requests.find(r => r.author === me && (r.state === 'running' || r.state === 'stopping'));
export const isWaiting = (r: Request) => r.state === 'queued' || r.state === 'confirm';
