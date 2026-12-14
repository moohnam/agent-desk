import { codeMask, normalizeTagInput } from './tag-syntax.ts';
import { InputLimitError } from './input-limits.ts';

const scheduleStart = /(?<!\S)#later\s*\{/i;

export const hasScheduledReply = (text: string) => scheduleStart.test(text) && scheduleStart.test(codeMask(text));
export const scheduledReplyHint = '#later {시각}은 스레드 입력창에서 전송을 예약할 때 사용하세요';
export const scheduledReplyPlainText = '예약할 메시지는 본문으로 작성해 주세요. 스킬·외부 조회·실행 설정 태그는 일반 메시지에서 사용할 수 있습니다';

export function scheduledReplyInstant(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-/.test(value)) return NaN;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value ? date.getTime() : NaN;
}

/** Resolve a typed schedule only on the authoring device. Servers receive the UTC instant. */
export function parseScheduledReply(text: string, now = Date.now()):
  { text: string; at: string; relativeMinutes?: number } | { error: string } | undefined {
  if (!scheduleStart.test(text)) return undefined;
  text = normalizeTagInput(text);
  try { return parseMarkedReply(text, now); }
  catch (error) {
    if (error instanceof InputLimitError) return { error: error.message };
    throw error;
  }
}

function parseMarkedReply(text: string, now: number) {
  const mask = codeMask(text);
  const start = scheduleStart.exec(mask);
  if (!start) return undefined;
  const tail = mask.slice(start.index);
  const input = /^#later[^\S\r\n]+\{([^{}\r\n]*)\}(?=\s|$)/i.exec(tail);
  if (!input) return { error: '#later {+5m} 또는 #later {YYYY-MM-DD HH:mm} 형식으로 입력해 주세요' };
  const before = text.slice(0, start.index);
  const after = text.slice(start.index + input[0].length);
  // Only consume the separator belonging to the marker. Leading spaces can be Markdown code.
  const body = !before.trim() ? after.replace(/^[^\S\n]*\n|^[^\S\n]/, '')
    : !after.trim() ? before.trimEnd()
    : before.replace(/[^\S\n]+$/, '') + after;
  if (hasScheduledReply(body))
    return { error: '예약 시각을 하나만 지정해 주세요' };
  if (!body.trim()) return { error: '예약할 메시지를 입력해 주세요' };
  const relative = /^\+([1-9]\d{0,5})m$/i.exec(input[1]);
  if (relative) {
    const minutes = Number(relative[1]);
    return { text: body, at: new Date(Math.ceil(now / 1000) * 1000 + minutes * 60_000).toISOString(), relativeMinutes: minutes };
  }
  const absolute = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2})(\.\d{3})?)?(Z)?$/.exec(input[1]);
  if (!absolute) return { error: '예약 시각은 YYYY-MM-DD HH:mm 또는 +2m 형식으로 입력해 주세요' };
  const [, year, month, day, hour, minute, second = '00', millis = '', utc = ''] = absolute;
  const inputTime = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
  const date = new Date(inputTime + millis + utc);
  const actual = new Date(date.getTime() - (utc ? 0 : date.getTimezoneOffset() * 60_000));
  if (!Number.isFinite(actual.getTime()) || actual.toISOString().slice(0, 19) !== inputTime)
    return { error: '이 기기의 시간대에서 유효한 예약 시각을 입력해 주세요' };
  if (date.getTime() <= now) return { error: '현재보다 나중 시각으로 예약해 주세요' };
  return { text: body, at: date.toISOString() };
}

export function scheduledReplyDraft(at: string, text: string) {
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = [String(date.getFullYear()).padStart(4, '0'), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
  const clock = [date.getHours(), date.getMinutes(), ...(date.getSeconds() ? [date.getSeconds()] : [])].map(pad).join(':');
  const wallTime = new Date(`${day}T${clock}`);
  const atDraft = wallTime.getTime() === date.getTime() ? `${day} ${clock}` : date.toISOString().replace('T', ' ').replace('.000Z', 'Z');
  return `#later {${atDraft}} ${text}`;
}
