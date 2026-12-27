export interface CodeViewFile { path: string; status: 'modified' | 'added' | 'deleted' | 'untracked' | 'unchanged'; additions?: number; deletions?: number; binary?: boolean }
export const REGISTERED_WORKTREE_UNAVAILABLE = '등록된 작업 폴더를 사용할 수 없습니다. 작업 폴더 등록을 확인해 주세요';
export interface CodeViewResult {
  rendered?: {name:string;base64:string;revision?:string;resource?:string};
  opening?:import('./code-activity.ts').CodeOpeningPlan;
  /** Git 상태를 조회한 응답에서만 설정합니다. 파일 탐색은 Git을 조회하지 않습니다. */
  git?: boolean;
  folder?: { path: string; directories: string[] };
  githubRepo?: string;
  root: string; head: string | null; files: CodeViewFile[];
  commit?: string; commits?: { id: string; subject: string }[];
  firstPreview?: {path:string;kind:'tracked'|'untracked'} & ({diff?:string;binary?:boolean} | {error:string});
  registeredWorktree?:string|null;
  /** Where this task runs, whichever folder is being shown. */
  sessionRoot?:string;
  branches?: {ref:string;id:string}[]; worktrees?: {path:string;branch?:string}[];
  base?: string; target?: string; baseId?: string; targetId?: string;
  path?: string; diff?: string; source?: string; line?: number; binary?: boolean;
}
export interface DiffLine { kind: 'add' | 'delete' | 'context' | 'header'; text: string; old?: number; next?: number }
export function diffLines(diff: string): DiffLine[] {
  let old = 0, next = 0, hunk = false;
  return diff.split('\n').filter((line, index, all) => index < all.length - 1 || line !== '').map(line => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (match) { old = Number(match[1]); next = Number(match[2]); hunk = true; return { kind:'header', text:line }; }
    if (hunk && line.startsWith('+')) return {kind:'add',text:line.slice(1),next:next++};
    if (hunk && line.startsWith('-')) return {kind:'delete',text:line.slice(1),old:old++};
    if (hunk && line.startsWith(' ')) return {kind:'context',text:line.slice(1),old:old++,next:next++};
    return {kind:'header',text:line};
  });
}

export function firstCodeFile(files: CodeViewResult['files']) {
  return files.find(file => !file.path.includes('/')) ?? files[0];
}

/** File kinds that can be read as source in the code panel, shared by dispatch and the server. */
export function isCodeFile(path: string) {
  const name = path.split('/').at(-1)?.toLowerCase() ?? '';
  return /\.(?:[cm]?[jt]sx?|py|pyi|rb|rs|go|sh|zsh|bash|fish|sql|c|h|cc|hh|cpp|hpp|cxx|hxx|cs|java|kt|kts|swift|m|mm|php|vue|svelte|css|scss|sass|less|xml|svg|json|jsonc|json5|ya?ml|toml|ini|conf|cfg|properties|env|txt|proto|graphql|gql|tf|hcl|ex|exs|erl|hrl|hs|lua|pl|r|dart|lock|cmake)$/.test(name)
    || /^(?:dockerfile(?:\..+)?|makefile|gnumakefile|cmakelists\.txt|gemfile|rakefile|procfile|justfile|\.(?:gitignore|gitattributes|gitmodules|editorconfig|npmrc|nvmrc|prettierrc|eslintrc|env(?:\..+)?))$/.test(name);
}
