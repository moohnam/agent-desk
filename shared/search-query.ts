/**
 * The search box's text query, in fzf's extended syntax as `fzf --exact` reads it: a plain word is
 * found as written and `'` asks for fuzzy instead. Space-separated terms must all match; `|` binds
 * the terms beside it as alternatives (`^core go$ | rb$`: a line starts with core, and a line, not
 * necessarily the same, ends with go or rb). `&&` and `||` may stand for a space and `|`.
 * Matching ignores case.
 *
 *   abc     the string anywhere ("a b" also: a quoted phrase keeps its spaces)
 *   'abc    fuzzy: a, b, c appear in this order within one line
 *   ^abc    a line starts with abc        abc$   a line ends with abc (spaces around a line aside;
 *           a phrase takes them too: ^"a b"$ is a whole line)
 *   !abc    the text does not contain abc (also !^abc, !abc$, !"a b", and !'abc: no fuzzy match)
 */
export type SearchTerm = { mode: 'fuzzy' | 'exact' | 'prefix' | 'suffix' | 'line'; text: string; negate: boolean };
/** Every group must match (AND); a group matches when one of its terms does (OR). */
export type SearchQuery = SearchTerm[][];

/** A quoted phrase stays one token, also with `!`, `^`, `$` or after a `#key:`; the rest splits on spaces. */
const TOKEN = /!?\^?"(?:\\.|[^"\\])*(?:"\$?)?|#[^\s:]+:"(?:\\.|[^"\\])*"?|\S+/g;
const CLOSED_THEN_END = /^"(?:\\.|[^"\\])*"\$$/;
const unquote = (s: string) => s.replace(/^"|"$/g, '').replace(/\\(["\\])/g, '$1');

function term(token: string): SearchTerm | null {
  let rest = token, negate = false;
  if (rest.startsWith('!')) { negate = true; rest = rest.slice(1); }
  // An operator with nothing after it yet (`!`, `'`, `^`, `!^`, `^$`) adds nothing, as in fzf.
  if (!rest || rest === "'" || rest === '^') return null;
  if (rest.startsWith('"') || rest.startsWith('^"')) {
    const start = rest.startsWith('^');
    if (start) rest = rest.slice(1);
    const end = CLOSED_THEN_END.test(rest);
    // A quote with nothing in it yet (typing `"` or `!"`) adds nothing.
    const text = unquote(end ? rest.slice(0, -1) : rest);
    return text ? { mode: start && end ? 'line' : start ? 'prefix' : end ? 'suffix' : 'exact', text, negate } : null;
  }
  if (rest.startsWith("'")) {
    // fzf drops an end anchor here: 'ab$ is fuzzy ab.
    const text = rest.slice(1).replace(/(?<!\\)\$$/, '');
    return text ? { mode: 'fuzzy', text, negate } : null;
  }
  const start = rest.startsWith('^'), end = rest.length > 1 && rest.endsWith('$') && !rest.endsWith('\\$');
  const text = rest.slice(start ? 1 : 0, end ? -1 : undefined).replace(/\\\$$/, '$');
  if (!text) return null;
  return { mode: start && end ? 'line' : start ? 'prefix' : end ? 'suffix' : 'exact', text, negate };
}

export function parseSearchQuery(query: string): SearchQuery {
  const groups: SearchTerm[][] = [];
  let or = false, empty = false;
  for (const token of query.match(TOKEN) ?? []) {
    if (token === '|' || token === '||') { or = groups.length > 0; continue; }
    if (token === '&&') { or = false; continue; }
    const t = term(token);
    // A term with nothing in it is skipped, as in fzf: `a | ! b` is still a or b.
    if (!t) { empty = true; continue; }
    if (or) groups.at(-1)!.push(t); else groups.push([t]);
    or = false;
  }
  // `|` or `&&` alone still searches for what was typed.
  return groups.length || empty || !query.trim() ? groups : [[{ mode: 'exact', text: query.trim(), negate: false }]];
}

function fuzzyLine(line: string, text: string): boolean {
  let at = 0;
  for (const char of text) {
    if (/\s/.test(char)) continue;
    at = line.indexOf(char, at);
    if (at < 0) return false;
    at += char.length;
  }
  return true;
}

function termMatches(t: SearchTerm, text: string, lines: string[]): boolean {
  const needle = t.text.toLowerCase();
  // Spaces around a line count only when the term itself starts or ends with one, as in fzf.
  const head = (line: string) => /^\s/.test(needle) ? line : line.trimStart();
  const tail = (line: string) => /\s$/.test(needle) ? line : line.trimEnd();
  const found = t.mode === 'exact' ? text.includes(needle)
    : t.mode === 'fuzzy' ? lines.some(line => fuzzyLine(line, needle))
    : t.mode === 'prefix' ? lines.some(line => head(line).startsWith(needle))
    : t.mode === 'suffix' ? lines.some(line => tail(line).endsWith(needle))
    : lines.some(line => tail(head(line)) === needle);
  return found !== t.negate;
}

/** Whether a post's text matches the query. An empty query matches everything. */
export function matchesSearch(query: SearchQuery, text: string): boolean {
  if (!query.length) return true;
  const folded = text.toLowerCase(), lines = folded.split(/\r\n|\r|\n/);
  return query.every(group => group.some(t => termMatches(t, folded, lines)));
}

const parsed = new Map<string, SearchQuery>();
/** matchesSearch for a query string, parsing each recent query once (callers test many posts). */
export function matchesSearchText(query: string, text: string): boolean {
  let q = parsed.get(query);
  if (!q) {
    if (parsed.size >= 64) parsed.delete(parsed.keys().next().value!);
    parsed.set(query, q = parseSearchQuery(query));
  }
  return matchesSearch(q, text);
}
