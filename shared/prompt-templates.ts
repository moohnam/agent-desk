import { codeMask, normalizeTagInput } from './tag-syntax.ts';

export interface PromptTemplate { id: string; name: string; text: string }
export interface PromptTemplates { revision: string; items: PromptTemplate[] }

/** What ends a block the text may have left open: its own code fences and math, or HTML. */
function closers(text: string) {
  const runs = [...text.matchAll(/`{3,}|~{3,}|\${2,}/g)].map(match => match[0]);
  return ['', ...new Set(runs.reverse()), '-->', '?>', ']]>', '>', '</pre>'];
}
/**
 * Puts the quote after a text that stays as it is. A block the text left open would take in the start of the
 * quote, and its tags would count: such a block is closed first, by a line of its own. Undefined when none does.
 */
export function quoteAfter(text: string, quote: string): string | undefined {
  if (!text) return quote;
  // Blank lines leave nothing open.
  if (!text.trim()) return `${text}\n\n${quote}`;
  const inert = codeMask(normalizeTagInput(quote)).trimEnd();
  // Spaces around a message may go on its way, and with them the indent that made its start code.
  const safe = (prompt: string) => [prompt, prompt.trim()].every(sent => codeMask(normalizeTagInput(sent)).trimEnd().endsWith('\n\n' + inert));
  for (const closer of closers(text)) {
    const prompt = `${text}${closer && '\n' + closer}\n\n${quote}`;
    if (safe(prompt)) return prompt;
  }
}
/** Template text never substitutes inside source code. */
export function codePrompt(text: string, quote: string): string {
  const prompt = quoteAfter(text.trim(), quote);
  if (prompt === undefined) throw new Error('템플릿에 닫히지 않은 HTML, 수식이나 코드가 있어 선택한 내용을 안전하게 붙일 수 없습니다. 템플릿을 고친 뒤 다시 고르세요.');
  return prompt;
}
