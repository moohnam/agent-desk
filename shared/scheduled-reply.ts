import { codeMask, normalizeTagInput } from './tag-syntax.ts';
import { InputLimitError } from './input-limits.ts';

const scheduleStart = /(?<!\S)(?:#later\s*\{|#repeat(?=\s|\{|[(:]\+|$))/i;

export const hasScheduledReply = (text: string) => scheduleStart.test(text) && scheduleStart.test(codeMask(text));
export const scheduledReplyHint = '#later {시각}과 #repeat {간격}은 스레드 입력창에서 전송을 예약할 때 사용하세요';
export const scheduledReplyPlainText = '예약할 메시지는 본문으로 작성해 주세요. 스킬·외부 조회·실행 설정 태그는 일반 메시지에서 사용할 수 있습니다';
/** What the hub answers (409) when the thread went on in another session. The page tells it from other conflicts by these words. */
export const SCHEDULE_SESSION_CHANGED = '스레드의 세션이 바뀌었습니다. 현재 대화를 확인한 뒤 새로 예약해 주세요';

export type Repeat = { every: string; count?: number; until?: string };
export type ScheduleTime = string | { at:string; repeat:Repeat; catchUp?:true };
export type Series = Repeat & { sent:number; paused?:boolean };

export function durationMinutes(value: string) {
  const m = /^\+([1-9]\d{0,5})([mhdw])$/i.exec(value);
  return m ? Number(m[1]) * ({m:1,h:60,d:1440,w:10080} as Record<string,number>)[m[2].toLowerCase()] : NaN;
}

export function parseRepeat(value:unknown, first:number): Repeat | undefined {
  if (!value || typeof value!=='object') return;
  const {every:raw,count,until}=value as Repeat;
  if (typeof raw!=='string') return;
  const every=raw.toLowerCase();
  const step=durationMinutes(every)*60000;
  if (!step || !validTime(first) || !validTime(first+step)) return;
  if (count!==undefined) {
    if (until!==undefined || !Number.isInteger(count) || count<1 || count>999999 || !validTime(first+(count-1)*step)) return;
    return {every,count};
  }
  if (until!==undefined) {
    if (!(instant(until)>=first)) return;
    return {every,until};
  }
  return {every};
}
const validTime=(ms:number)=>Number.isFinite(ms) && ms<253402300800000;
// Resolve "now" on the receiving hub. A relative end travels with it to
// preserve the number of slots even when crossing a remote link.
export function resolveSchedule(value:unknown, now:number) {
  if (typeof value==='string') return {instant:instant(value),immediate:false,repeat:undefined};
  if (!value || typeof value!=='object') return;
  const {at,repeat:raw,catchUp}=value as Exclude<ScheduleTime,string>;
  const first=at==='now'?now:instant(at);
  const immediate=at==='now'||(catchUp===true&&first<=now);
  let rule=raw;
  if(at==='now' && typeof raw?.until==='string' && raw.until.startsWith('+')){
    const end=first+durationMinutes(raw.until)*60000;
    if(!validTime(end))return;
    rule={...raw,until:new Date(end).toISOString()};
  }
  const repeat=parseRepeat(rule,first);
  if(repeat && (!repeat.until || instant(repeat.until)>=now))return {instant:first,immediate,repeat};
}

function instant(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-/.test(value)) return NaN;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value ? date.getTime() : NaN;
}

/** Resolve a typed schedule only on the authoring device. Servers receive the UTC instant. */
export function parseScheduledReply(text: string, now = Date.now()):
  { text: string; at: string; relativeMinutes?: number; repeat?: Repeat; adjusted?:true;clockStart?:true; immediate?:true; relativeEnd?:string } | { error: string } | undefined {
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
  const input = /^#(later|repeat)[^\S\r\n]+\{([^{}\r\n]*)\}(?=\s|$)/i.exec(tail);
  if (!input && /^#repeat/i.test(tail)) return { error: '#repeat {+1h} 또는 #repeat {+1h:~+8h} 형식으로 입력해 주세요' };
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
  const base=Math.ceil(now/1000)*1000;
  const spec=input[2];
  if (input[1].toLowerCase()==='repeat') {
    const invalid={error:'반복 간격과 종료 조건을 확인하세요. 예: #repeat {+1h:5} 또는 #repeat {+1h:~+8h}'};
    const match=/^(now|(?:\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2}(?:\.\d{3})?)?Z?|\d{2}:\d{2}))?(\+\d+[mhdw])(?::(~[^@]+|[1-9]\d{0,5}))?$/i.exec(spec);
    if (!match) return invalid;
    const [,start,every,end]=match;
    const immediate=start?.toLowerCase()==='now';
    const step=durationMinutes(every)*60000;
    let first=base+step;
    let adjusted=false;
    if(immediate)first=now;
    else if(start){
      first=start.length===5?clockInstant(start,now,false):wallInstant(start);
      if(first<=now){
        adjusted=true;
      }
    }
    if(!validTime(first))return invalid;
    const rule:Repeat={every:every.toLowerCase()};
    if (end?.startsWith('~')) {
      const target=end.slice(1);
      const time=target.startsWith('+') ? (start?first:base)+durationMinutes(target)*60000
        : /^\d{2}:\d{2}$/.test(target) ? clockInstant(target,first,true)
        : wallInstant(/^\d{4}-\d\d-\d\d$/.test(target)?target+' 23:59:59.999':target);
      if (!validTime(time)) return invalid;
      if (time<first || time<now) return {error:'종료 시각까지 전송할 회차가 없습니다'};
      rule.until=new Date(time).toISOString();
    } else if (end) rule.count=Number(end);
    const repeat=parseRepeat(rule,first);
    if (!repeat) return invalid;
    return {text:body,at:new Date(first).toISOString(),repeat,
      ...(start?.length===5?{clockStart:true as const}:{}),
      ...(adjusted?{adjusted:true as const}:{}),
      ...(immediate?{immediate:true as const,...(end?.startsWith('~+')?{relativeEnd:end.slice(1)}:{})}:{})};
  }
  const minutes=durationMinutes(spec);
  if (minutes && validTime(base+minutes*60000))
    return { text:body,at:new Date(base+minutes*60000).toISOString(),relativeMinutes:minutes };
  const time=wallInstant(spec);
  if (!Number.isFinite(time)) return {error:'예약 시각은 유효한 YYYY-MM-DD HH:mm 또는 +2m 형식으로 입력해 주세요'};
  if (time<=now) return {error:'현재보다 나중 시각으로 예약해 주세요'};
  return {text:body,at:new Date(time).toISOString()};
}

export function scheduleTime(value:{at:string;repeat?:Repeat;immediate?:true;adjusted?:true;relativeEnd?:string}):ScheduleTime {
  if(!value.repeat)return value.at;
  if(!value.immediate)return {at:value.at,repeat:value.repeat,...(value.adjusted?{catchUp:true as const}:{})};
  return {at:'now',repeat:value.relativeEnd?{...value.repeat,until:value.relativeEnd}:value.repeat};
}

// A clock without a date means the next local occurrence. Endpoints include equality.
function clockInstant(clock:string,from:number,inclusive:boolean){
  const [hour,minute]=clock.split(':').map(Number);
  if(hour>23||minute>59)return NaN;
  const date=new Date(from);
  // Check both local offsets on a DST change. A skipped clock has no
  // matching instant; a repeated clock can have two.
  const day=86400000;
  const wall=Date.UTC(date.getFullYear(),date.getMonth(),date.getDate(),hour,minute);
  for(let i=0;i<3;i++){
    const local=wall+i*day;
    const offsets=new Set([local-day,local,local+day].map(t=>new Date(t).getTimezoneOffset()));
    const candidates=[...offsets].map(offset=>local+offset*60000).filter(t=>
      (t>from||(inclusive&&t===from))&&t-new Date(t).getTimezoneOffset()*60000===local);
    if(candidates.length)return Math.min(...candidates);
  }
  return NaN;
}

function wallInstant(spec:string) {
  const absolute = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2})(\.\d{3})?)?(Z)?$/.exec(spec);
  if (!absolute) return NaN;
  const [, year, month, day, hour, minute, second = '00', millis = '', utc = ''] = absolute;
  const inputTime = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
  const date = new Date(inputTime + millis + utc);
  const actual = new Date(date.getTime() - (utc ? 0 : date.getTimezoneOffset() * 60_000));
  if (!Number.isFinite(actual.getTime()) || actual.toISOString().slice(0, 19) !== inputTime)
    return NaN;
  return date.getTime();
}

export function scheduledReplyDraft(at: string, text: string, repeat?: Series) {
  const date = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = [String(date.getFullYear()).padStart(4, '0'), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
  const clock = [date.getHours(), date.getMinutes(), ...(date.getSeconds() ? [date.getSeconds()] : [])].map(pad).join(':');
  const wallTime = new Date(`${day}T${clock}`);
  const atDraft = wallTime.getTime() === date.getTime() ? `${day} ${clock}` : date.toISOString().replace('T', ' ').replace('.000Z', 'Z');
  if (repeat) {
    const end = repeat.until ? ':~' + repeat.until.replace('T', ' ')
      : repeat.count ? ':' + (repeat.count - repeat.sent) : '';
    return `#repeat {${atDraft}${repeat.every}${end}} ${text}`;
  }
  return `#later {${atDraft}} ${text}`;
}
