// How a message to a shared thread is read. Pages show the result before sending and the hub sends
// exactly it, so what is shown as read-only can never go out as a request to write.
import type { CollaborationEngine, MemberRole } from './collaboration.ts';
import { EFFORT_TAGS, ENGINE_LABEL, ENGINES, MODEL_TAGS, modelEngine, type Effort, type EngineName, type ModelName } from './compose.ts';
import { CONNECTOR_SCOPES } from './connector-tags.ts';
import { codeMask, normalizeTagInput } from './tag-syntax.ts';

export interface SharedRequestOptions {
  /** The choice made beside the send button. */
  write: boolean;
  role: MemberRole;
  /** What the server accepts. */
  engines: readonly EngineName[];
  modelTags?: Readonly<Record<string, ModelName>>;
  skills?: Iterable<string>;
}
export interface SharedRequest {
  /** What the server receives: `#write` exactly once and first, or not at all. */
  text: string;
  /** What this request may do, whichever way it was chosen. */
  write: boolean;
  /** Writing came from a typed tag, which applies to this request only. */
  typedWrite: boolean;
  engine?: CollaborationEngine;
  model?: ModelName;
  effort?: Effort;
  /** Why it cannot be sent; the typed text stays as it is. */
  problem?: string;
}

const UNSUPPORTED: Record<string, string> = {
  now: '공유 스레드에는 끼워넣을 수 없습니다. 다른 작업을 이어받으려면 인수를 사용하세요',
  auto: '공유 요청의 편집과 명령은 하나씩 승인해야 합니다',
  new: '새 스레드는 새 작업 창에서 만드세요',
  fork: '포크는 스레드 메뉴에서 하세요',
  repeat: '공유 요청은 예약할 수 없습니다',
};
const LEADING_TAG = /\s*#([a-z0-9](?:[a-z0-9-]|\.(?=[a-z0-9]))*)(?=\s|$)/iy;

/** The text with its code blanked, as personal threads read tags. */
function withoutCode(text: string): { mask: string; problem?: string } {
  try { return { mask: codeMask(text) }; }
  // Too large or too deep to tell: no tag counts, and it is not sent.
  catch (error) { return { mask: '', problem: error instanceof Error ? error.message : String(error) }; }
}

/** Reads only the unbroken run of tags at the very start; tags inside the text, a quote or code are just text. */
export function readSharedRequest(input: string, options: SharedRequestOptions): SharedRequest {
  const source = normalizeTagInput(input);
  const code = source.trimStart().startsWith('#') ? withoutCode(source) : { mask: source };
  let at = 0, typedWrite = false, problem = code.problem;
  let engine: EngineName | undefined, model: ModelName | undefined, effort: Effort | undefined;
  const skills = new Set(options.skills), modelTags = options.modelTags ?? {};
  for (;;) {
    LEADING_TAG.lastIndex = at;
    const match = LEADING_TAG.exec(source);
    if (!match || code.mask[at + match[0].indexOf('#')] !== '#') break;
    const tag = match[1].toLowerCase();
    if (tag === 'write') typedWrite = true;
    else if ((ENGINES as string[]).includes(tag)) engine = tag as EngineName;
    else if ((MODEL_TAGS as string[]).includes(tag)) model = tag as ModelName;
    else if ((EFFORT_TAGS as string[]).includes(tag)) effort = tag as Effort;
    // Shared requests already run in order, and every edit already asks.
    else if (tag === 'later' || tag === 'ask') { /* already so */ }
    else if (Object.hasOwn(UNSUPPORTED, tag)) problem ??= UNSUPPORTED[tag];
    else if ((CONNECTOR_SCOPES as readonly string[]).includes(tag)) problem ??= '공유 요청에서는 외부 연결을 사용할 수 없습니다';
    else if (skills.has(tag)) problem ??= '공유 요청에서는 스킬을 사용할 수 없습니다';
    else if (Object.hasOwn(modelTags, tag)) model = modelTags[tag];
    else break;
    at += match[0].length;
  }
  const rest = source.slice(at), start = at + rest.search(/\S/);
  // Code keeps the indent that makes it code: without it, its first `#write` would ask the server to write.
  // On the tag's own line it is inline code, which needs none.
  const isCode = start >= at && code.mask[start] !== source[start] && (at === 0 || source.slice(at, start).includes('\n'));
  // Left behind by `#later {…}` and `#repeat:…`, which only a scheduled reply understands.
  if (!isCode && /^\s*(?:\{|#(?:later\s*\{|repeat[(:{]))/i.test(rest) && /#(?:later|repeat)/i.test(input)) problem ??= UNSUPPORTED.repeat;
  if (model) {
    if (engine && engine !== modelEngine(model)) problem ??= '엔진과 모델이 맞지 않습니다';
    engine ??= modelEngine(model);
  }
  if (engine && !options.engines.includes(engine)) problem ??= `${ENGINE_LABEL[engine]}는 공유 요청에서 사용할 수 없습니다`;
  const write = typedWrite || options.write;
  if (write && options.role === 'Viewer') problem ??= 'Viewer는 쓰기를 요청할 수 없습니다';
  const body = isCode ? rest.replace(/^(?:[^\S\n]*\n)+/, '').trimEnd() : rest.trim();
  if (!body) problem ??= '요청할 내용을 입력하세요';
  return { text: write ? `#write${isCode ? '\n\n' : ' '}${body}` : body, write, typedWrite, ...(engine && { engine: engine as CollaborationEngine }),
    ...(model && { model }), ...(effort && { effort }), ...(problem && { problem }) };
}
