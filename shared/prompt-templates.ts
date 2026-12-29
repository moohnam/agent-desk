import { codeMask, normalizeTagInput } from './tag-syntax.ts';

export interface PromptTemplate { id: string; name: string; text: string }
export interface PromptTemplates { revision: string; items: PromptTemplate[] }

/** What ends a block the text may have left open: its own code fences and math, or HTML. */
function closers(text: string) {
  const runs = [...text.matchAll(/`{3,}|~{3,}|\${2,}/g)].map(match => match[0]);
  return ['', ...new Set(runs.reverse()), '-->', '?>', ']]>', '>', '</pre>'];
}
/**
 * The quote is appended verbatim; template text never substitutes inside source code. A block the template left
 * open would take in the start of the quote, and its tags would count: such a block is closed first.
 */
export function codePrompt(text: string, quote: string): string {
  const template = text.trim();
  if (!template) return quote;
  const inert = codeMask(normalizeTagInput(quote));
  for (const closer of closers(template)) {
    const prompt = `${template}${closer && '\n' + closer}\n\n${quote}`;
    if (codeMask(normalizeTagInput(prompt)).endsWith('\n\n' + inert)) return prompt;
  }
  throw new Error('템플릿에 닫히지 않은 HTML, 수식이나 코드가 있어 선택한 내용을 안전하게 붙일 수 없습니다. 템플릿을 고친 뒤 다시 고르세요.');
}
