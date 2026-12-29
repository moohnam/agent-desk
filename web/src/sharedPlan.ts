import { requestText } from '../../shared/collaboration.ts';
import type { CollaborationEngine, SharedEngines, SharedMessageInput, SharedProjectInfo, SharedTaskInfo } from '../../shared/collaboration.ts';
import { catalogModelName, EFFORT_TAGS, ENGINE_LABEL, ENGINE_MODELS, MODEL_TAGS, modelLabel, modelProblem, modelReference, TAG_HELP, type Effort, type ModelName } from '../../shared/compose.ts';
import { catalogEffort, catalogModel, catalogModelTags, catalogProblem, type CatalogModel, type EngineModelCatalog, type ModelCatalogs } from '../../shared/model-catalog.ts';
import { readSharedRequest, type SharedRequest } from '../../shared/shared-request.ts';

/** The engines a shared request can name; Antigravity cannot turn off personal MCP servers. */
export const SHARED_ENGINES: CollaborationEngine[] = ['claude', 'codex', 'pi'];

/** What tags chose for one thread, as in the desk's own: kept until another tag. Never the right to write. */
export interface SharedChoice {
  engine?: CollaborationEngine;
  /** An ID, or a family's name. */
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
  /** Its ID, whatever name it was chosen by. */
  model?: string;
  effort?: string;
  /** What its tags name. */
  named: Pick<SharedRequest, 'engine' | 'model' | 'effort'>;
  /** What is asked, without its tags. */
  asks: string;
  /** What it runs with, in words. */
  runs: string;
  /** What the thread keeps from then on, when a tag names an engine, model or effort: as chosen, though a model may run with another effort. */
  keep?: Pick<SharedChoice, 'engine' | 'model' | 'effort'>;
  /** The model differs from that of my last request here. */
  changed: boolean;
  /** Why it is not sent. */
  problem?: string;
  /** The same, except that nothing is asked yet: that is no mistake to point out. */
  fault?: string;
  body: Omit<SharedMessageInput, 'write' | 'write_epoch'> & { shown_write: boolean };
}

/** The models of an engine as the hub has them: those it can run, with the short names only the desk's own lists have. */
function catalogOf(engine: CollaborationEngine, rows: SharedEngines['engines'][number]['models'], lists: readonly ModelCatalogs[] = []): EngineModelCatalog {
  const own = lists.flatMap(l => l[engine]?.updatedAt ? l[engine].models : []), ids = new Set(rows.map(m => m.id));
  // A model that has just appeared is in the desk's lists first. Which one is the default is only in the rows.
  const added = own.filter(m => !ids.has(m.id) && ids.add(m.id)).map(({ isDefault: _, ...m }) => m);
  return { engine, checkedAt: '', updatedAt: 'read', models: [...rows.map(m => ({ ...m, aliases: own.find(o => o.id === m.id)?.aliases }) as CatalogModel), ...added] };
}

/** A Claude family's newest model, for when its short name is not known: the models' order says nothing. */
function newestClaude(models: CatalogModel[], family: string): CatalogModel | undefined {
  const version = (id: string) => id.replace(/\[.*$/, '').replace(/-\d{8}$/, '');
  return models.filter(m => new RegExp(`^claude-${family}(?:-|$)`).test(m.id))
    .sort((a, b) => version(b.id).localeCompare(version(a.id), 'en', { numeric: true }))[0];
}

/** Reads a request by the hub's own rules, for what the page shows and sends. */
export function sharedPlan(text: string, choice: SharedChoice, project: Pick<SharedProjectInfo, 'role'>, known: {
  engines?: SharedEngines; modelTags?: Readonly<Record<string, ModelName>>; lists?: readonly ModelCatalogs[]; skills?: Iterable<string>; /** Why the engines are not known yet. */ failed?: string;
}): SharedPlan {
  const find = (engine: CollaborationEngine) => known.engines?.engines.find(o => o.engine === engine);
  const chosen = choice.engine ?? SHARED_ENGINES.find(e => find(e)?.available) ?? SHARED_ENGINES[0];
  // Without the desk's own lists, the tags the hub will read come from the models it can run.
  const modelTags = known.lists?.some(l => SHARED_ENGINES.some(e => l[e]?.updatedAt)) ? known.modelTags
    : { ...catalogModelTags([Object.fromEntries(SHARED_ENGINES.map(e => [e, catalogOf(e, find(e)?.models ?? [])]))], known.skills), ...known.modelTags };
  const options = { write: false, role: project.role, engines: SHARED_ENGINES, modelTags, skills: known.skills };
  const read = readSharedRequest(text, options), asks = requestText(read.text), blank = !asks.trim();
  // Another engine leaves behind what was chosen for the first one. Pi has its model and effort in the settings
  // only, and a server that keeps no model or effort yet gets none.
  const kept: SharedChoice = chosen !== 'pi' && known.engines?.engineChoice ? choice : {};
  const engine = read.engine ?? chosen, mine = engine === chosen ? kept : {};
  const named = read.model === undefined ? mine.model : modelReference(read.model)?.id ?? read.model;
  const option = find(engine), wanted = read.effort ?? mine.effort;
  const catalog = catalogOf(engine, option?.models ?? [], known.engines?.engineChoice ? known.lists : []);
  // A family's name stays with the thread and means its latest model, as in the desk's own threads. The hub
  // knows no short names of Codex, so what is shown, judged and sent is always the model's own ID.
  const family = (name: string | undefined) => (MODEL_TAGS as string[]).includes(name ?? '');
  const refer = (name: string) => family(name) ? name as ModelName : catalogModelName(engine, name);
  const idOf = (name: string | undefined) => name === undefined ? undefined
    : (catalog.models.find(m => m.id === name || m.aliases?.includes(name))
      ?? (engine === 'claude' && family(name) ? newestClaude(catalog.models, name) : undefined) ?? catalogModel(catalog, refer(name)))?.id;
  const id = idOf(named), model = id ?? named, exact = id === undefined ? undefined : catalogModelName(engine, id);
  // A model nobody lists is left as it is.
  const unlisted = named !== undefined && !id;
  const unfit = read.effort && exact && !family(named) ? catalogProblem(engine, exact, read.effort, catalog) : null;
  const effort = unfit || unlisted ? wanted : catalogEffort(catalog, exact, wanted as Effort | undefined);
  const row = catalog.models.find(m => model === undefined ? m.isDefault : m.id === model);
  const modelName = row?.label ?? (model === undefined ? '기본 모델' : modelLabel(model as ModelName));
  const shownEffort = effort ?? (model === undefined ? row?.defaultEffort : undefined);
  // Tags alone are judged as if something followed them.
  const fault = !known.engines ? known.failed ? `엔진 목록을 불러오지 못해 다시 시도하고 있습니다: ${known.failed}` : '이 컴퓨터에서 쓸 수 있는 엔진을 확인하고 있습니다'
    : (blank ? readSharedRequest(`${text} 글`, options) : read).problem ?? modelProblem(engine, read) ?? unfit ?? (option && !option.available ? option.reason : undefined)
    ?? (unlisted && known.engines.engineChoice ? catalog.models.length ? `${ENGINE_LABEL[engine]} 모델 목록에 ${modelName} 모델이 없습니다. 다른 모델을 고르세요`
      : `${ENGINE_LABEL[engine]} 모델 목록을 확인하고 있습니다. 잠시 뒤 다시 시도하세요` : undefined)
    ?? (engine === 'pi' && !row ? '설정 → 에이전트 실행에서 Pi 모델을 고르세요' : undefined);
  // What a tag stands for goes beside the text, without the tags.
  const told = read.model && id || read.effort && effort !== wanted;
  // The hub trims a text that starts with spaces, but not code after a tag.
  const untagged = /^\s/.test(read.text) ? `#${engine}\n\n${read.text}` : read.text;
  return { write: read.write, named: { engine: read.engine, model: read.model, effort: read.effort }, asks, engine, model, effort,
    runs: [ENGINE_LABEL[engine], modelName, shownEffort].filter(Boolean).join(' · '),
    ...((read.engine || read.model || read.effort) && { keep: { engine, model: named, effort: wanted } }),
    // Earlier versions kept the short name of what ran.
    changed: !!choice.last && (choice.last.engine !== engine || (idOf(choice.last.model) ?? choice.last.model) !== model),
    problem: fault ?? read.problem, fault,
    body: { text: told ? untagged : text, engine: told ? engine : chosen,
      ...((told || engine === chosen && !read.model) && { ...(model && { model }), ...(effort && { effort }) }), shown_write: read.write } };
}

type Request = SharedTaskInfo['requests'][number];
/** My request that is running: the only one `s` and the stop button may stop. */
export const myRunning = (shared: Pick<SharedTaskInfo, 'requests'>, me: string | undefined): Request | undefined =>
  shared.requests.find(r => r.author === me && (r.state === 'running' || r.state === 'stopping'));
export const isWaiting = (r: Request) => r.state === 'queued' || r.state === 'confirm';
