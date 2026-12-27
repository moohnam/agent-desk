import { createHash } from 'node:crypto';
import { parseSearchQuery, searchExcerptPosition } from '../../shared/search-query.ts';
import { conversationKinds, type Event, type Store } from './db.ts';
import { HttpError } from './errors.ts';

const queryLimit = 500;
const pageSize = 8000;

function stringArg(value: unknown, field: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new HttpError(400, `${field}에는 1~${max}자의 문자열을 입력하세요`);
  return value.trim();
}

function integerArg(value: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw new HttpError(400, `${field}의 정수 범위가 올바르지 않습니다`);
  return value;
}

function body(event: Event) {
  const value = (event.payload as {text?: unknown}).text;
  return typeof value === 'string' ? value : '';
}

function splitsCharacter(text: string, offset: number) {
  return /[\uD800-\uDBFF]/.test(text.charAt(offset - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(offset));
}

/** A reply still being written: people the workspace is shared with see it once it is whole. */
function unfinished(event: Event | undefined) {
  const { streamId, streamComplete } = (event?.payload ?? {}) as {streamId?: string; streamComplete?: true};
  return event?.kind === 'assistant' && !!streamId && !streamComplete;
}

export function searchMessages(store: Store, args: Record<string, unknown>, shared = false) {
  const query = stringArg(args.query, 'query', queryLimit);
  const task = args.task_id === undefined ? undefined : stringArg(args.task_id, 'task_id', 256);
  const project = args.project_id === undefined ? undefined : stringArg(args.project_id, 'project_id', 256);
  const limit = args.limit === undefined ? 10 : integerArg(args.limit, 'limit', 1, 50);
  let before: {ts: string; id: number} | undefined;
  if (args.before !== undefined) {
    if (!args.before || typeof args.before !== 'object') throw new HttpError(400, 'before에는 직전 결과의 next_before가 필요합니다');
    const cursor = args.before as Record<string,unknown>;
    // A cursor must preserve even malformed legacy timestamps exactly as returned.
    if (typeof cursor.ts !== 'string') throw new HttpError(400, 'before.ts에는 원본 시각 문자열이 필요합니다');
    before = {ts: cursor.ts, id: integerArg(cursor.event_id, 'before.event_id', 1)};
  }
  const page = store.conversationMatches(query, limit + 1, task, project, before);
  const parsed = parseSearchQuery(query);
  const results = page.slice(0, limit).filter(row => !shared || !unfinished(store.eventsByIds(row.task_id, [row.event_id])[0])).map(({text: message, ...metadata}) => {
    let start = Math.max(0, searchExcerptPosition(parsed, message) - 80);
    if (splitsCharacter(message, start)) start--;
    let end = Math.min(message.length, start + 320);
    if (splitsCharacter(message, end)) end--;
    return {...metadata, excerpt: message.slice(start, end),
      truncated: start > 0 || message.length > end};
  });
  const last = page.slice(0, limit).at(-1);
  return {results, next_before: last && page.length > limit ? {ts:last.ts,event_id:last.event_id} : null};
}

export function readMessage(store: Store, args: Record<string, unknown>, shared = false) {
  const task = stringArg(args.task_id, 'task_id', 256);
  const id = integerArg(args.event_id, 'event_id', 1);
  const offset = args.offset === undefined ? 0 : integerArg(args.offset, 'offset', 0);
  const [event] = store.eventsByIds(task, [id]);
  if (!event || !conversationKinds.includes(event.kind)) throw new HttpError(404, '이 작업에서 해당 대화 메시지를 찾을 수 없습니다');
  if (shared && unfinished(event)) throw new HttpError(409, '아직 작성 중인 답변입니다. 완료된 뒤 다시 조회하세요');
  const message = body(event);
  const version = createHash('sha256').update(message, 'utf16le').digest('hex');
  if (offset > 0 && args.message_version === undefined)
    throw new HttpError(400, '이어 읽으려면 직전 응답의 message_version을 함께 전달하세요');
  if (args.message_version !== undefined && stringArg(args.message_version, 'message_version', 64) !== version)
    throw new HttpError(409, '대화 원문이 변경되었습니다. 이전에 읽은 내용을 버리고 offset=0으로 message_version 없이 처음부터 다시 읽으세요');
  if (offset > message.length) throw new HttpError(400, 'offset이 본문 길이를 초과합니다');
  if (splitsCharacter(message, offset)) throw new HttpError(400, 'offset이 문자 경계에 있지 않습니다');
  let end = Math.min(message.length, offset + pageSize);
  if (splitsCharacter(message, end)) end--;
  return {task_id: task, event_id: id, kind: event.kind, ts: event.ts, message_version: version, text: message.slice(offset, end),
    next_offset: end < message.length ? end : null};
}
