import { checkInputSize, MAX_INPUT_DEPTH, inputDepthExceeded } from './input-limits.ts';
import { parse, postprocess, preprocess } from '@agent-desk/micromark-code';
import { gfm } from 'micromark-extension-gfm';
import { math } from 'micromark-extension-math';

// A dot only between letters or digits, so `#gpt-6.1-sol` is a tag and a trailing `.` never is.
export const tagPattern = /(^|\s)#([a-z0-9](?:[a-z0-9-]|\.(?=[a-z0-9]))*)(?=\s|$)/gi;
export const normalizeTagInput = (text: string) => text.replace(/\r\n?/g, '\n');

/** Routing syntax is shared with permission admission, before either interprets tags. */
export function splitComposeTarget(text: string, source = text) {
  const m = /(^|\s)@([^\s:@#]+)(?:#(\d+))?(?::(\S+))?/.exec(text);
  if (!m || !/^(\s*#[^\s#@]+)*\s*$/.test(text.slice(0, m.index))) return { text: source };
  return { mention: { name: m[2], no: m[3] ? Number(m[3]) : undefined, path: m[4] },
    text: source.slice(0, m.index) + source.slice(m.index, m.index + m[1].length) + source.slice(m.index + m[0].length) };
}

// Same code grammar as remark-parse + remark-gfm + remark-math, without building or recursively
// walking an AST. The local subset optimizes event compaction and stack snapshots,
// while retaining all grammar events; see its public entry point.
// Strikethrough only wraps already-tokenized inline events; it cannot create code.
// Its backwards delimiter matching is quadratic on repeated unmatched ~~ runs.
const extensions = [gfm({singleTilde:false}), math(), { disable: { null: ['strikethrough'] } }];
const codeTypes = new Set(['codeFenced', 'codeIndented', 'codeText']);
const masks = new Map<string, string>();
const cacheLimit = 16 * 1024 * 1024;
let cacheBytes = 0;

export function codeMask(text: string): string {
  checkInputSize(text);
  const cached = masks.get(text);
  if (cached !== undefined) {
    masks.delete(text);
    masks.set(text, cached);
    return cached;
  }
  const events = postprocess(parse({ extensions, maxContainerDepth: MAX_INPUT_DEPTH, onDepthExceeded: inputDepthExceeded }).document().write(preprocess()(text, undefined, true)));
  const parts: string[] = [];
  let offset = 0;
  for (const [action, token] of events) {
    if (action !== 'enter' || !codeTypes.has(token.type)) continue;
    const start = token.start.offset, end = token.end.offset;
    if (start < offset) continue;
    parts.push(text.slice(offset, start), text.slice(start, end).replace(/[^\r\n]/g, '\0'));
    offset = end;
  }
  parts.push(text.slice(offset));
  // Bound both entries and retained UTF-16 content; parser events are never cached.
  const masked = parts.join(''), bytes = 2 * (text.length + masked.length);
  if (bytes <= cacheLimit) {
    while (masks.size && (masks.size >= 32 || cacheBytes + bytes > cacheLimit)) {
      const oldest = masks.keys().next().value!;
      cacheBytes -= 2 * (oldest.length + masks.get(oldest)!.length);
      masks.delete(oldest);
    }
    masks.set(text, masked);
    cacheBytes += bytes;
  }
  return masked;
}

// All tag categories share this exact mask; there are no list/quote exceptions.
export const controlMask = codeMask;
