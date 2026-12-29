import { normalizeTagInput } from '../../shared/tag-syntax.ts';
import type { SharedPlan } from './sharedPlan.ts';

type Read = Pick<SharedPlan, 'write' | 'engine' | 'model' | 'named' | 'asks' | 'problem'>;

/**
 * The reply box once a request to write is put before the draft in it. Tags count only at the very start, so those
 * of the draft go there too. When the two choose differently it throws, and the draft stays as it is.
 */
export function writeDraft(request: string, draft: string, read: (text: string) => Read): { text: string; caret: number } {
  if (!draft.trim()) return { text: request + '\n', caret: request.length };
  const part = (input: string) => {
    const source = normalizeTagInput(input), plan = read(source);
    const start = source.slice(0, source.trimEnd().length - plan.asks.length);
    return { plan, tags: start.split(/\s+/).filter(Boolean), gap: /\s*$/.exec(start)![0], rest: source.slice(start.length) };
  };
  const ours = part(request), theirs = part(draft), a = ours.plan, b = theirs.plan;
  const clash = a.named.engine && b.named.engine && a.engine !== b.engine ? '엔진' : a.named.model && b.named.model && a.model !== b.model ? '모델'
    : a.named.effort && b.named.effort && a.named.effort !== b.named.effort ? '추론 강도' : undefined;
  if (clash) throw new Error(`템플릿과 입력란의 초안이 서로 다른 ${clash === '추론 강도' ? '추론 강도를' : clash + '을'} 고릅니다. 한쪽의 태그를 지운 뒤 템플릿을 다시 고르세요.`);
  // The last tag of a kind counts, so of the same ones those of the draft stay.
  const known = new Set(['#write', ...theirs.tags.map(tag => tag.toLowerCase())]);
  const tags = ['#write', ...ours.tags.filter(tag => !known.has(tag.toLowerCase())), ...theirs.tags.filter(tag => tag.toLowerCase() !== '#write')];
  const head = tags.join(' ') + (ours.gap || ' ') + ours.rest.trimEnd(), text = head + (theirs.rest.trim() ? '\n\n' + theirs.rest : '\n');
  const merged = read(text), alone = read([...theirs.tags, '글'].join(' '));
  // What was wrong with the draft must not go away with its place: it would ask something else.
  const own = theirs.rest.trim() ? b.problem : alone.problem;
  if (own && own !== read('글').problem && merged.problem !== own) throw new Error(`입력란의 초안을 먼저 고친 뒤 템플릿을 다시 고르세요. ${own}`);
  if (!merged.write || merged.problem && !a.problem && !alone.problem)
    throw new Error(`템플릿과 입력란의 초안을 합칠 수 없습니다. ${merged.problem ?? '초안 맨 앞의 태그를 확인하세요'}`);
  return { text, caret: head.length };
}
