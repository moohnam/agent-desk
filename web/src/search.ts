import { taskColor } from './task-colors.ts';
import { KIND_LABEL, STATUS_LABEL } from './format.ts';
import { projectColor, rankProjects } from './projects.ts';
import type { ColumnFilter, PostKind, Project, TaskStatus, TaskView } from './types.ts';

/**
 * The search column's query: `#key:value` filters (OR within a key, AND across keys) and plain
 * words, which match post text in fzf's extended syntax (shared/search-query.ts).
 */
export type FilterKey = 'project' | 'task' | 'status' | 'kind';

const KEYS: { key: FilterKey; label: string; aliases: string[] }[] = [
  { key: 'project', label: '프로젝트', aliases: ['프로젝트', 'p'] },
  { key: 'task', label: '작업 (프로젝트#번호)', aliases: ['작업', 't'] },
  { key: 'status', label: '작업 상태', aliases: ['상태', 's'] },
  { key: 'kind', label: '글 종류', aliases: ['종류', 'k'] },
];
const KINDS = Object.keys(KIND_LABEL) as PostKind[];
const STATUSES: TaskStatus[] = ['running', 'waiting', 'done', 'idle', 'error'];
const squash = (s: string) => s.toLowerCase().replace(/[\s·]/g, '');

function keyOf(name: string): FilterKey | undefined {
  const n = name.toLowerCase();
  return KEYS.find((k) => k.key === n || k.aliases.includes(n))?.key;
}

/** Splits a query into words, keeping a quoted value (`#project:"my app"`) whole. */
function tokens(text: string): string[] {
  return text.match(/#[^\s:]+:"(?:\\.|[^"\\])*"?|!?\^?"(?:\\.|[^"\\])*(?:"\$?)?|\S+/g) ?? [];
}

const unquote = (value: string) => value.startsWith('"')
  ? value.replace(/^"|"$/g, '').replace(/\\(["\\])/g, '$1') : value;

export interface LibraryOrigin {
  project: string; projectId: string; seq: number; title: string;
}

/** Archive labels outlive their projects. Match the saved origin, never the current project list. */
export function parseLibrarySearch(text: string) {
  const names = new Set<string>(), ids = new Set<string>(), tasks = new Set<string>(), taskIds = new Set<string>();
  const words: string[] = [];
  for (const token of tokens(text)) {
    const match = /^#([^\s:]+):(.*)$/.exec(token);
    const raw = match?.[1].toLowerCase();
    const key = raw === 'project-id' || raw === 'task-id' ? raw : raw && keyOf(raw);
    if (!match || (key !== 'project-id' && key !== 'task-id' && key !== 'project' && key !== 'task')) {
      words.push(token);
      continue;
    }
    const value = unquote(match[2]);
    if (!value) continue;
    if (key === 'task-id') taskIds.add(value);
    else if (key === 'project-id') ids.add(value);
    else if (key === 'project') names.add(value.toLowerCase());
    else tasks.add(value.toLowerCase().replace(/#(\d+)$/, (_, n) => '#' + Number(n)));
  }
  const matches = (origin: LibraryOrigin) => {
    const project = origin.project.toLowerCase();
    return ((!names.size && !ids.size) || names.has(project) || ids.has(origin.projectId))
      && ((!tasks.size && !taskIds.size) || tasks.has(project + '#' + origin.seq) || taskIds.has(origin.projectId + '#' + origin.seq));
  };
  return { query: words.join(' '), matches };
}

export interface ParsedSearch { filter: ColumnFilter; unknown: string[] }

export function parseSearch(text: string, projects: Project[], tasks: Iterable<TaskView>): ParsedSearch {
  const f: Required<Pick<ColumnFilter, 'projectIds' | 'taskIds' | 'statuses' | 'kinds'>> = { projectIds: [], taskIds: [], statuses: [], kinds: [] };
  const words: string[] = [];
  const unknown: string[] = [];
  const all = [...tasks];
  const projectNamed = (name: string) => projects.find((p) => p.name.toLowerCase() === name.toLowerCase());
  for (const tok of tokens(text)) {
    const m = /^#([^\s:]+):(.*)$/.exec(tok);
    const exactProject = m?.[1].toLowerCase() === 'project-id';
    const key = exactProject ? 'project' : m && keyOf(m[1]);
    // Words keep their quotes: a quoted phrase is one exact term in the text query.
    if (!m || !key) { words.push(tok); continue; }
    const value = unquote(m[2]);
    if (!value) continue;
    let ok = true;
    if (key === 'project') {
      let p = exactProject ? projects.find(project => project.id === value) : projectNamed(value);
      if (!p && !exactProject) {
        const atPath = projects.filter(project => project.root_path === value);
        if (atPath.length === 1) p = atPath[0];
      }
      if (p) f.projectIds.push(p.id); else ok = false;
    } else if (key === 'task') {
      const t = /^(.+)#(\d+)$/.exec(value);
      const p = t && projectNamed(t[1]);
      const task = p && all.find((x) => x.project_id === p.id && x.seq === Number(t![2]));
      if (task) f.taskIds.push(task.id); else ok = false;
    } else if (key === 'status') {
      const s = STATUSES.find((x) => x === value.toLowerCase() || squash(STATUS_LABEL[x]) === squash(value));
      if (s) f.statuses.push(s); else ok = false;
    } else {
      const k = KINDS.find((x) => x === value.toLowerCase() || squash(KIND_LABEL[x]) === squash(value));
      if (k) f.kinds.push(k); else ok = false;
    }
    if (!ok) unknown.push(tok);
  }
  const query = words.join(' ').trim();
  return {
    filter: Object.fromEntries(Object.entries({ ...f, query }).filter(([, v]) => v.length)) as ColumnFilter,
    unknown,
  };
}

export interface SearchOption { key: string; insert: string; label: string; desc?: string; workdir?: string; color?: string; more?: boolean }
export interface Suggestions { start: number; end: number; items: SearchOption[] }

const quote = (v: string) => (/[\s"\\]/.test(v) ? `"${v.replace(/["\\]/g, '\\$&')}"` : v);

/** A visible, editable task filter for the thread's `/` search. */
export const taskSearchQuery = (task: Pick<TaskView, 'project_name' | 'seq'>) =>
  `#task:${quote(`${task.project_name}#${task.seq}`)} `;
const MAX = 30;

/** Completions for the `#key:value` being typed at the caret. `more`: picking it keeps completing. */
export function suggestSearch(text: string, caret: number, projects: Project[], tasks: TaskView[], library?: LibraryOrigin[]): Suggestions | null {
  const start = text.slice(0, caret).search(/\S*$/);
  const rest = /^\S*/.exec(text.slice(caret))![0];
  const word = text.slice(start, caret);
  const end = caret + rest.length;
  if (!word.startsWith('#')) return null;
  const colon = word.indexOf(':');
  if (colon < 0) {
    const q = word.slice(1).toLowerCase();
    const items = KEYS.filter(k => !library || k.key === 'project' || k.key === 'task').filter((k) => k.key.startsWith(q) || k.aliases.some((a) => a.startsWith(q)))
      .map((k) => ({ key: k.key, insert: `#${k.key}:`, label: `#${k.key}:`, desc: k.label, more: true }));
    return items.length ? { start, end, items } : null;
  }
  const key = keyOf(word.slice(1, colon));
  if (!key) return null;
  const q = word.slice(colon + 1).replace(/^"/, '').toLowerCase();
  const head = `#${key}:`;
  let items: SearchOption[] = [];
  if (library) {
    if (key !== 'project' && key !== 'task') return null;
    // Results can expand when a search word is removed. Always bind selections by ID.
    const labelOf = (o: LibraryOrigin) => key === 'project' ? o.project : o.project + '#' + o.seq;
    const owners = new Map<string, string | null>();
    for (const origin of library) {
      const name = labelOf(origin).toLowerCase();
      if (!owners.has(name)) owners.set(name, origin.projectId);
      else if (owners.get(name) !== origin.projectId) owners.set(name, null);
    }
    const seen = new Set<string>();
    for (const origin of library) {
      const label = labelOf(origin), name = label.toLowerCase();
      const id = key === 'project' ? origin.projectId : origin.projectId + '#' + origin.seq;
      if (seen.has(id) || !(name.includes(q) || key === 'task' && origin.title.toLowerCase().includes(q))) continue;
      seen.add(id);
      const ambiguous = owners.get(name) === null;
      items.push({key:id, label, insert: '#' + key + '-id:' + quote(id),
        desc:key === 'task' ? origin.title : undefined, workdir: ambiguous ? origin.projectId : undefined});
      if (items.length >= MAX) break;
    }
  } else if (key === 'project') {
    const names = new Map<string, number>(), paths = new Map<string, number>();
    for (const project of projects) {
      const name = project.name.toLowerCase(), path = project.root_path;
      names.set(name, (names.get(name) ?? 0) + 1);
      paths.set(path, (paths.get(path) ?? 0) + 1);
    }
    items = rankProjects(projects, tasks, q).slice(0, MAX).map(({ project, last }) => {
      const { id, name, root_path: path } = project;
      const insert = names.get(name.toLowerCase()) === 1 ? head + quote(name)
        : paths.get(path) === 1 && !names.has(path.toLowerCase()) ? head + quote(path)
          : '#project-id:' + quote(id);
      return { key: id, insert, label: name, color: projectColor(id),
        desc: last ? `› ${last.title}` : undefined, workdir: path };
    });
  } else if (key === 'task') {
    items = tasks.filter((t) => `${t.project_name}#${t.seq}`.toLowerCase().includes(q) || t.title.toLowerCase().includes(q))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, MAX)
      .map((t) => ({ key: t.id, insert: head + quote(`${t.project_name}#${t.seq}`), label: `${t.project_name}#${t.seq}`,
        color: taskColor(t.id), desc: `› ${t.title}` }));
  } else if (key === 'status') {
    items = STATUSES.filter((s) => s.startsWith(q) || STATUS_LABEL[s].includes(q))
      .map((s) => ({ key: s, insert: head + s, label: s, desc: STATUS_LABEL[s] }));
  } else {
    items = KINDS.filter((k) => k.startsWith(q) || KIND_LABEL[k].includes(q))
      .map((k) => ({ key: k, insert: head + k, label: k, desc: KIND_LABEL[k] }));
  }
  return items.length ? { start, end, items } : null;
}
