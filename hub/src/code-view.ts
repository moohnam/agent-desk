import {randomUUID} from 'node:crypto';
import {previewFormat} from '../../shared/file-preview.ts';
import {codeActivities} from './code-activities.ts';
import { beneath, nestedCodeRoot, registeredWorktrees, resolveRegisteredWorktree, storedCodeContext, taskCodeRoot } from './code-context.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { access, lstat, open, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { filePath } from './open.ts';
import { basename, dirname, isAbsolute, resolve, relative, sep } from 'node:path';
import type { Hub } from './hub.ts';
import { HttpError } from './errors.ts';
import { firstCodeFile, diffLines, isCodeFile, REGISTERED_WORKTREE_UNAVAILABLE, type CodeViewResult } from '../../shared/code-view.ts';
const exec = promisify(execFile);
const MAX = 512 * 1024;
const INLINE_BYTES = 32 * 1024;
const INLINE_GIT_MS = 120;
// History is scoped to the authorized directory and the exact Git tips used by log.
const histories = new Map<string, NonNullable<CodeViewResult['commits']>>();
class UntrackedPreviewUnavailable extends HttpError {}
// Bound both individual previews and the aggregate work of untracked list statistics.
function binaryDocument(path:string){const kind=previewFormat(path)?.kind;return kind==='image'||kind==='pdf';}
async function readUntracked(target: string, limit = MAX, reserve?: (size:number)=>void, mode:'preview'|'render'='preview') {
  const headerOnly=mode==='preview'&&binaryDocument(target);
  if(await realpath(target)!==target)throw new UntrackedPreviewUnavailable(409,'심볼릭 링크 파일은 미리 볼 수 없습니다');
  const before=await lstat(target);
  if(!before.isFile()||!headerOnly&&before.size>limit)throw new UntrackedPreviewUnavailable(413,limit>MAX?'파일이 너무 큽니다 (렌더링 최대 5 MB)':'파일이 너무 큽니다 (최대 512 KiB)');
  const file=await open(target,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=await file.stat();
    if(!stat.isFile()||!headerOnly&&stat.size>limit)throw new UntrackedPreviewUnavailable(413,limit>MAX?'파일이 너무 큽니다 (렌더링 최대 5 MB)':'파일이 너무 큽니다 (최대 512 KiB)');
    const current=await lstat(target);
    if(await realpath(target)!==target||current.dev!==stat.dev||current.ino!==stat.ino)
      throw new HttpError(409,'파일 경로가 바뀌었습니다. 다시 읽어 주세요');
    // One extra byte detects growth without reserving MAX for every tiny file.
    const size=headerOnly?Math.min(stat.size,8192,limit):stat.size;
    reserve?.(size);
    const buffer=Buffer.alloc(size+(headerOnly?0:1));
    let total=0;
    while(total<buffer.length) {
      const {bytesRead}=await file.read(buffer,total,buffer.length-total,total);
      if(bytesRead===0)break;
      total+=bytesRead;
    }
    const after=await file.stat();
    if(total!==size||after.size!==stat.size||after.mtimeMs!==stat.mtimeMs||after.ctimeMs!==stat.ctimeMs)
      throw new HttpError(409,'파일 내용이 바뀌었습니다. 다시 읽어 주세요');
    return buffer.subarray(0,total);
  }finally{await file.close();}
}
function textLines(bytes: Buffer) {
  const lines=bytes.toString('utf8').split('\n');if(lines.at(-1)==='')lines.pop();return lines;
}
function folderEntry(root: string, path: string) {
  if (path && (isAbsolute(path) || path.includes('\0') || path.split(sep).some(part => !part || part === '.' || part === '..')))
    throw new HttpError(400, '작업 폴더 안의 상대 경로를 선택해 주세요');
  const target = resolve(root, path);
  if (target.split(sep).some(part => part.toLowerCase() === '.git'))
    throw new HttpError(403, 'Git 메타데이터는 탐색할 수 없습니다');
  return target;
}
async function listSourceFolder(root: string, path: string, browseFiles = false): Promise<CodeViewResult> {
  const dir = folderEntry(root, path);
  if (await realpath(dir) !== dir) throw new HttpError(403, '이 폴더를 탐색할 수 없습니다');
  const before = await lstat(dir);
  const entries = await readdir(dir, {withFileTypes:true});
  const after = await lstat(dir);
  if (!before.isDirectory() || before.ino !== after.ino || before.dev !== after.dev || await realpath(dir) !== dir)
    throw new HttpError(409, '폴더가 바뀌었습니다. 다시 읽어 주세요');
  const files: CodeViewResult['files'] = [], directories: string[] = [];
  for (const entry of entries.sort((a,b) => a.name.localeCompare(b.name))) {
    if (entry.name.toLowerCase() === '.git') continue;
    const child = path ? path + sep + entry.name : entry.name;
    if (entry.isDirectory()) directories.push(child);
    else if (entry.isFile() && (browseFiles || isCodeFile(child))) files.push({path:child,status:'unchanged'});
  }
  return {root, head:null, ...(browseFiles ? {} : {git:false}), files, folder:{path,directories}};
}
function folderReadError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') throw new HttpError(404, '파일 또는 폴더가 이동되거나 삭제됐습니다. 목록을 새로고침해 주세요');
  if (code === 'EACCES' || code === 'EPERM') throw new HttpError(403, '이 파일 또는 폴더를 읽을 권한이 없습니다');
  throw error;
}
async function nestedRoot(root: string, worktree: string) {
  const nested = await nestedCodeRoot(root, worktree);
  if (!nested) throw new HttpError(403, '이 저장소에 등록된 worktree만 선택할 수 있습니다');
  return nested;
}
async function browseWorkspace(root: string, directory?: string, path?: string, renderFile=false): Promise<CodeViewResult> {
  if (path === undefined) return listSourceFolder(root, directory ?? '', true);
  if (!path || directory !== undefined) throw new HttpError(400, '조회할 폴더나 파일 하나를 선택해 주세요');
  const target = folderEntry(root, path);
  if (!(await lstat(target)).isFile()) throw new HttpError(400, '일반 파일만 열 수 있습니다');
  const bytes = await readUntracked(target,renderFile?5*1024*1024:MAX,undefined,renderFile?'render':'preview');
  if(renderFile)return {root,head:null,files:[],path,rendered:{name:basename(path),base64:bytes.toString('base64')}};
  const binary = binaryDocument(path) || bytes.includes(0) || !isUtf8(bytes);
  return {root, head:null, files:[], path, source:binary ? '' : bytes.toString('utf8'), binary};
}
export async function readCodeView(cwd: string, path?: string, kind?: 'tracked' | 'untracked', commit?: string, options: {renderFile?:boolean;base?:string;target?:string;worktree?:string;refreshMetadata?:boolean;metadataOnly?:boolean;firstPreview?:boolean;directory?:string;browseFiles?:boolean;linkLookup?:boolean;verifiedActivityCommit?:string;allowedPaths?:string[]} = {}): Promise<CodeViewResult> {
  if(options.renderFile && (typeof path!=='string'||!previewFormat(path)))throw new HttpError(400,'렌더링을 지원하지 않는 파일 형식입니다');
  let root = await (options.browseFiles ? realpath(cwd).catch(folderReadError) : realpath(cwd));
  if (options.browseFiles) {
    if (kind !== undefined || commit !== undefined || options.base !== undefined || options.target !== undefined)
      throw new HttpError(400, '파일 탐색은 현재 작업 폴더에서만 사용할 수 있습니다');
    if (options.worktree !== undefined) {
      const available = await registeredWorktrees(root).catch(() => []);
      root = available.some(item => item.path === options.worktree)
        ? await resolveRegisteredWorktree(root, options.worktree) : await nestedRoot(root, options.worktree);
    }
    return browseWorkspace(root, options.directory, path, options.renderFile).catch(folderReadError);
  }
  // A repository inside the task's folder is shown as itself, also when the folder has no repository of its own.
  const workspace=root,registered=options.worktree===undefined?[]:await registeredWorktrees(root).catch(()=>[]);
  const nested=options.worktree===undefined||registered.some(item=>item.path===options.worktree)?undefined:await nestedCodeRoot(root,options.worktree);
  if(nested){root=nested;options={...options,worktree:undefined};}
  let target=resolve(root,path??'.'),rel=relative(root,target);
  if(path!==undefined&&(!rel||rel==='..'||rel.startsWith(`..${sep}`)||path.includes('\0')))
    throw new HttpError(400,'작업 폴더 밖의 파일은 볼 수 없습니다');
  const overrides = ['-c','core.fsmonitor=false'];
  const git = async (args: string[], inline = false) => {
    const running=exec('git', ['--no-optional-locks', ...overrides, '-C', root, ...args],
      {...(inline?{signal:AbortSignal.timeout(INLINE_GIT_MS)}:{timeout:5000}),maxBuffer:inline?INLINE_BYTES:2*1024*1024,env:{...Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('GIT_'))),GIT_TERMINAL_PROMPT:'0',GIT_LITERAL_PATHSPECS:'1',LC_ALL:'C'}});
    running.child.stdin?.end();
    return (await running).stdout;
  };
  let graftsPath:string|undefined;
  try {
    if(path===undefined){
      // Both the shallow boundary and grafts belong to the common repository across worktrees.
      const repository=await git(['rev-parse','--is-inside-work-tree','--is-shallow-repository','--path-format=absolute','--git-path','info/grafts']);
      const [inside,shallow,...grafts]=repository.slice(0,-1).split('\n');
      if(inside!=='true')throw new Error('No worktree');
      if(shallow==='false')graftsPath=grafts.join('\n');
    }else await git(['rev-parse','--show-toplevel']);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & {stderr?:string};
    if(failure.stderr?.startsWith('fatal: not a git repository:'))throw new HttpError(409,'Git 저장소 메타데이터를 찾을 수 없습니다. 작업 폴더의 Git 연결을 확인해 주세요');
    if (!options.linkLookup && path===undefined && !commit && !options.base && !options.target && !options.worktree)
    {
      if (failure.code!=='ENOENT') {
        for(let dir=root;;dir=dirname(dir)) {
          const marker=await lstat(resolve(dir,'.git')).catch(error=>{
            if ((error as NodeJS.ErrnoException).code==='ENOENT') return undefined;
            throw error;
          });
          if(marker)throw new HttpError(409,'Git 저장소 메타데이터를 확인할 수 없습니다. 작업 폴더의 Git 연결을 확인해 주세요');
          if(dirname(dir)===dir)break;
        }
      }
      if (failure.code==='ENOENT' || failure.stderr?.startsWith('fatal: not a git repository (or any '))
        return listSourceFolder(root, options.directory ?? '').catch(folderReadError);
    }
    throw new HttpError(409,'이 작업 폴더는 Git 저장소가 아닙니다');
  }
  if (options.directory!==undefined && options.directory!=='') throw new HttpError(409,'작업 폴더가 Git 저장소로 바뀌었습니다. 코드 뷰를 다시 열어 주세요');
  const worktrees=nested ? (await registeredWorktrees(root)).filter(item=>beneath(workspace,item.path))
    : registered.length ? registered : path===undefined || options.worktree!==undefined ? await registeredWorktrees(root) : [];
  if(options.worktree!==undefined){
    if(typeof options.worktree!=='string'||!worktrees.some(item=>item.path===options.worktree))throw new HttpError(403,'이 저장소에 등록된 worktree만 선택할 수 있습니다');
    root=await resolveRegisteredWorktree(root,options.worktree);target=resolve(root,path??'.');rel=relative(root,target);
    if(path!==undefined&&(!rel||rel==='..'||rel.startsWith(`..${sep}`)))throw new HttpError(400,'작업 폴더 밖의 파일은 볼 수 없습니다');
  }
  // Gather independent Git metadata before diff; configured filters stay disabled for every diff.
  const needsTips=!!commit || path===undefined;
  const needsRefs=path===undefined || options.base!==undefined || options.target!==undefined;
  const [filters,head,upstream,refs,origin]=await Promise.all([
    git(['config','--null','--name-only','--get-regexp','^filter\\..*\\.(clean|process|required)$']).catch(error=>{
      if(error.code===1)return '';throw error;
    }),
    git(['rev-parse','--verify','HEAD']).then(s=>s.trim(),()=>null),
    needsTips ? git(['rev-parse','--verify','@{upstream}^{commit}']).then(s=>s.trim(),()=>null) : null,
    needsRefs ? git(['for-each-ref','--format=%(refname)%09%(objectname)','refs/heads/','refs/remotes/','refs/replace/']) : '',
    path===undefined ? git(['remote','get-url','origin']).catch(()=> '') : '',
  ]);
  // Return only the repository slug, never URL credentials or a local remote path.
  const slug = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(origin.trim())?.[1];
  const github = slug ? {githubRepo:slug} : {};
  for(const key of filters.split('\0').filter(Boolean))overrides.push('-c',`${key}=${key.endsWith('.required')?'false':''}`);
  const tips=head ? [...new Set(upstream?[head,upstream]:[head])] : [];
  const emptyTree = async () => (await git(['hash-object','-t','tree','--stdin'])).trim();
  let comparison: string[];
  const allRefs=refs.trimEnd().split('\n').filter(Boolean).map(line=>{const [ref,id]=line.split('\t');return {ref,id};});
  const branches=allRefs.filter(item=>!item.ref.startsWith('refs/replace/'));
  async function history(starts:string[]) {
    // Grafts and replacement refs can change a commit's parents without moving any tip.
    const cacheHistory=graftsPath!==undefined && branches.length===allRefs.length &&
      await access(graftsPath).then(()=>false,error=>error.code==='ENOENT');
    const key=JSON.stringify([root,...starts]);
    const cached=cacheHistory && !options.refreshMetadata ? histories.get(key) : undefined;
    if(cached) {
      histories.delete(key);
      histories.set(key,cached);
      return cached;
    }
    const log=starts.length?await git(['log','--full-history','--no-show-signature','--format=%H%x09%s','-50',...starts,'--','.']):'';
    const commits=log.trimEnd().split('\n').filter(Boolean).map(line=>{
      const [id,...subject]=line.split('\t');
      return {id,subject:subject.join(' ')};
    });
    histories.delete(key);
    if(cacheHistory && log.length<=65536){
      histories.set(key,commits);
      if(histories.size>32)histories.delete(histories.keys().next().value!);
    }
    return commits;
  }
  if(options.metadataOnly && path===undefined && !commit && !options.base && !options.target)
    return {root,head,...github,files:[],branches,worktrees,commits:await history(tips)};
  let baseId:string|undefined,targetId:string|undefined;
  if(options.base!==undefined||options.target!==undefined){
    if(commit!==undefined||typeof options.base!=='string'||typeof options.target!=='string')throw new HttpError(400,'비교할 기준과 대상 브랜치가 필요합니다');
    const base=branches.find(item=>item.ref===options.base),targetBranch=branches.find(item=>item.ref===options.target);
    if(!base||!targetBranch)throw new HttpError(404,'로컬에서 찾을 수 없는 브랜치입니다. 브랜치 목록을 새로고침하세요');
    baseId=base.id;targetId=targetBranch.id;
    comparison=[baseId,targetId];
  } else if (commit !== undefined) {
    if (typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
      throw new HttpError(400,'올바른 커밋 ID가 필요합니다');
    let reachable=options.verifiedActivityCommit===commit;
    for(const tip of reachable?[]:tips) {
      reachable=await git(['merge-base','--is-ancestor',commit,tip]).then(()=>true,()=>false);
      if(reachable)break;
    }
    if(!reachable)throw new HttpError(404,'현재 브랜치와 추적 브랜치에서 커밋을 찾을 수 없습니다');
    const parents = (await git(['show','--no-patch','--no-show-signature','--format=%P',commit])).trim();
    comparison = [parents.split(' ')[0] || await emptyTree(), commit];
  } else comparison = [head ?? await emptyTree()];
  const pathspec=path!==undefined?[path]:options.allowedPaths??['.'];
  if(options.allowedPaths)for(const entry of options.allowedPaths)folderEntry(root,entry);
  const status = (await git(['diff','--no-ext-diff','--no-textconv','--no-renames','--name-status','-z','--relative',...comparison,'--',...pathspec])).split('\0').filter(Boolean);
  const changed: CodeViewResult['files'] = [];
  for(let i=0;i<status.length;i+=2)changed.push({path:status[i+1],status:status[i]==='A'?'added':status[i]==='D'?'deleted':'modified'});
  const untracked = commit || baseId ? [] : (await git(['ls-files','--others','--exclude-standard','-z','--',...pathspec])).split('\0').filter(Boolean);
  const files: CodeViewResult['files'] = [...changed,...untracked.map(path=>({path,status:'untracked' as const}))];
  const numstat=await git(['diff','--no-ext-diff','--no-textconv','--no-renames','--numstat','-z','--relative',...comparison,'--',...pathspec]);
  const byPath=new Map(changed.map(file=>[file.path,file]));
  for(const record of numstat.split('\0').filter(Boolean)) {
    // Only the first two tabs delimit counts: paths may contain tabs and newlines.
    const first=record.indexOf('\t'),second=record.indexOf('\t',first+1);
    const added=record.slice(0,first),deleted=record.slice(first+1,second);
    const file=byPath.get(record.slice(second+1));
    if(file)Object.assign(file,binaryDocument(file.path)||added==='-'||deleted==='-'?{binary:true}:{additions:Number(added),deletions:Number(deleted)});
  }
  const first=path===undefined && options.firstPreview ? firstCodeFile(files) : undefined;
  let firstBytes:Buffer | undefined;
  let firstError:HttpError | undefined;
  if(path===undefined) {
    let budget=8*1024*1024;
    async function count(file:CodeViewResult['files'][number]) {
      try {
        const bytes=await readUntracked(resolve(root,file.path),Math.min(MAX,budget),size=>{budget-=size;});
        if(file===first && bytes.length<=INLINE_BYTES)firstBytes=bytes;
        Object.assign(file,binaryDocument(file.path)||bytes.includes(0)?{binary:true}:{additions:textLines(bytes).length,deletions:0});
      }catch(error){if(file===first && error instanceof UntrackedPreviewUnavailable && budget>=MAX)firstError=error;}
    }
    for(let index=changed.length;index<files.length && budget>0;) {
      const batch=files.slice(index,index+8);
      // Preserve per-file budget and first-preview error decisions in listing order.
      if(batch.length>1 && budget>=batch.length*MAX && (!first || !batch.includes(first))) {
        await Promise.all(batch.map(count));
        index+=batch.length;
      }else{
        await count(files[index++]);
      }
    }
  }
  const result: CodeViewResult = {root,head,files,...github,...(baseId?{base:options.base,target:options.target,baseId,targetId}:{})};
  if(commit)result.commit=commit;
  if(path===undefined) {
    result.branches=branches;result.worktrees=worktrees;
    const starts=commit?[commit]:tips;
    result.commits=await history(starts);

    if(first){
      const kind=first.status==='untracked'?'untracked':'tracked';
      if(firstError)result.firstPreview={path:first.path,kind,error:firstError.message};
      else if(kind==='tracked' || firstBytes){
        // Slow or large first files use the normal detail request, leaving the list usable.
        try {
          const detail=await preview(first,true,firstBytes);
          if(Buffer.byteLength(detail.diff??'')<=INLINE_BYTES)result.firstPreview={path:first.path,kind,...detail};
        }catch{/* The full read has its own size limit, timeout and error reporting. */}
      }
    }
    return result;
  }
  const selected=files.find(file=>file.path===path && (kind===undefined || (file.status==='untracked')===(kind==='untracked')));
  if(!selected)throw new HttpError(404,'변경 파일 목록에 없는 경로입니다');
  if(options.renderFile){
    folderEntry(root,path);
    const revision=selected.status==='deleted'?comparison[0]:comparison[1];
    let bytes:Buffer;
    if(revision)bytes=await renderGitBlob(root,revision,path);
    else bytes=await readUntracked(resolve(root,path),5*1024*1024,undefined,'render');
    return {...result,path,rendered:{name:basename(path),base64:bytes.toString('base64'),revision}};
  }
  return {...result,path,...await preview(selected)};

  async function preview(selected:CodeViewResult['files'][number],inline=false,knownBytes?:Buffer){
    const path=selected.path;
    let diff: string;
    if(selected.status!=='untracked'&&binaryDocument(path)){selected.binary=true;return {binary:true};}
    if(selected.status==='untracked') {
      const bytes=knownBytes??await readUntracked(resolve(root,path));
      if(binaryDocument(path)||bytes.includes(0)){selected.binary=true;return {binary:true};}
      const lines=textLines(bytes);
      Object.assign(selected,{additions:lines.length,deletions:0});
      diff=`--- /dev/null\n+++ ${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(line=>'+'+line).join('\n')}\n`;
    }else diff=await git(['diff','--no-ext-diff','--no-textconv','--no-color','--no-renames','--relative','--unified=3',...comparison,'--',path],inline);
    if(Buffer.byteLength(diff)>MAX)throw new HttpError(413,'diff가 너무 큽니다 (최대 512 KiB)');
    return {diff,binary:/^Binary files .* differ$/m.test(diff)};
  }
}
/** A deleted Git path may have several missing parents. Its existing ancestor still sets the canonical location. */
async function resolveCodeLinkPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error;
    return resolve(await resolveCodeLinkPath(parent), basename(path));
  }
}
/** Read a linked source file within the runner's existing task/temporary-file boundary. */
export async function readCodeLink(cwd: string, href: string, options: {worktree?:string;source?:boolean;literalPath?:boolean} = {}): Promise<CodeViewResult> {
  const originalRoot = await realpath(cwd);
  const root = options.worktree === undefined ? originalRoot
    : (await registeredWorktrees(originalRoot).catch(() => [])).some(item=>item.path===options.worktree)
      ? await resolveRegisteredWorktree(originalRoot, options.worktree) : await nestedRoot(originalRoot, options.worktree);
  const lexical = options.literalPath ? resolve(root, href) : filePath(href, root);
  if(lexical.includes('\0'))throw new HttpError(400,'올바른 파일 경로가 필요합니다');
  const path = await resolveCodeLinkPath(lexical);
  const inside = (base:string, target:string) => { const rel=relative(base,target); return rel!=='' && !isAbsolute(rel) && rel!=='..' && !rel.startsWith(`..${sep}`); };
  if (!isCodeFile(lexical) || !isCodeFile(path)) throw new HttpError(400,'지원하는 소스·설정 파일만 코드로 볼 수 있습니다');
  if ((!inside(root,path) && !inside(await realpath(tmpdir()),path)) || path.split(sep).includes('.git'))
    throw new HttpError(403,'작업 폴더 또는 임시 폴더 안의 코드 파일만 볼 수 있습니다');
  // No Git hooks or filters run while reading source. The bounded reader also verifies file identity.
  const decoded = options.literalPath ? '' : decodeURIComponent(href);
  const match = /(?:#L|:)(\d+)(?::\d+)?(?:-L?\d+)?$/.exec(decoded);
  const line = match ? Number(match[1]) : undefined;
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) throw new HttpError(400,'올바른 줄 번호가 필요합니다');
  let listing: CodeViewResult;
  try { listing = await readCodeView(root,undefined,undefined,undefined,{metadataOnly:options.source,linkLookup:true}); }
  catch (error) {
    if (!(error instanceof HttpError) || error.status!==409 || error.message!=='이 작업 폴더는 Git 저장소가 아닙니다') throw error;
    listing = {root,head:null,files:[],git:false};
  }
  const rel = inside(root,path) ? relative(root,path) : path;
  const changed = listing.files.find(file=>file.path===rel);
  if (!options.source && changed) {
    const detail = await readCodeView(root,rel,changed.status==='untracked'?'untracked':'tracked');
    if (detail.head!==listing.head) throw new HttpError(409,'코드 비교 기준이 바뀌었습니다. 다시 열어 주세요');
    if (line===undefined || diffLines(detail.diff??'').some(row=>row.next===line || changed.status==='deleted'&&row.old===line)) return {...listing,...detail,files:listing.files,line};
  }
  const bytes = await readUntracked(path);
  const files = listing.files.some(file=>file.path===rel) ? listing.files : [...listing.files,{path:rel,status:'unchanged' as const}];
  return {...listing,files,path:rel,line,source:bytes.includes(0)?'':bytes.toString('utf8'),...(bytes.includes(0)?{binary:true}:{})};
}
const renderResources=new Map<string,{task:string;owner:string;cwd:string;root:string;path:string;revision:string;at:number}>();
export async function taskCodeView(hub: Hub, input: Record<string,unknown>, shared=false, owner='local'):Promise<CodeViewResult> {
  for(const [id,value] of renderResources)if(Date.now()-value.at>24*3600_000)renderResources.delete(id);
  if(input&&input.renderResource!==undefined){
    const value=typeof input.renderResource==='string'?renderResources.get(input.renderResource):undefined;
    if(!value||value.task!==input.task_id||value.owner!==owner||taskCodeRoot(hub,value.task,shared)!==value.cwd)throw new HttpError(410,'문서 버전의 유효 기간이 끝났습니다. 다시 렌더링해 주세요');
    const asset=input.renderAsset;
    if(typeof asset!=='string'||!asset||asset.includes('\\')||asset.split('/').some(part=>!part||part.startsWith('.')))throw new HttpError(400,'문서 안의 부속 파일을 선택해 주세요');
    const path=relative(value.root,folderEntry(resolve(value.root,dirname(value.path)),asset));
    const bytes=await renderGitBlob(value.root,value.revision,path);
    return {root:value.root,head:null,files:[],rendered:{name:basename(path),base64:bytes.toString('base64'),revision:value.revision}};
  }
  const result=await taskCodeViewCore(hub,input,shared,owner);
  if(input.path===undefined&&input.renewOpening!==true&&input.releaseOpening!==true){
    // The folder picker names both, also while an activity in another worktree is open.
    result.registeredWorktree=storedCodeContext(hub,String(input.task_id)).worktree;
    result.sessionRoot=await realpath(taskCodeRoot(hub,String(input.task_id),shared)).catch(()=>undefined);
  }
  if(result.rendered?.revision&&typeof input.path==='string'){
    const id=randomUUID();
    renderResources.set(id,{task:String(input.task_id),owner,cwd:taskCodeRoot(hub,String(input.task_id),shared),root:result.root,path:input.path,revision:result.rendered.revision,at:Date.now()});
    while(renderResources.size>100)renderResources.delete(renderResources.keys().next().value!);
    result.rendered.resource=id;
  }
  return result;
}
async function renderGitBlob(root:string,revision:string,path:string){
  folderEntry(root,path);
  const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('GIT_'))),GIT_TERMINAL_PROMPT:'0',GIT_LITERAL_PATHSPECS:'1'};
  const args=['--no-optional-locks','-c','core.fsmonitor=false','-C',root];
  const git=async(tail:string[])=>(await exec('git',[...args,...tail],{timeout:5000,maxBuffer:5*1024*1024,env})).stdout;
  const prefix=(await git(['rev-parse','--show-prefix'])).trimEnd();
  const mode=(await git(['ls-tree',revision,'--',path])).split(' ')[0];
  if(!['100644','100755'].includes(mode))throw new HttpError(400,'일반 파일만 렌더링할 수 있습니다');
  try{return (await exec('git',[...args,'cat-file','blob',revision+':'+prefix+path],{encoding:'buffer',timeout:5000,maxBuffer:5*1024*1024,env})).stdout;}
  catch(error){if((error as NodeJS.ErrnoException).code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')throw new HttpError(413,'파일이 너무 큽니다 (렌더링 최대 5 MB)');throw new HttpError(409,'선택한 버전의 파일을 읽지 못했습니다. 코드뷰를 새로고침해 주세요');}
}
async function taskCodeViewCore(hub: Hub, input: Record<string,unknown>, shared = false, owner='local'):Promise<CodeViewResult> {
  if(!input||typeof input!=='object'||typeof input.task_id!=='string'||!input.task_id||input.path!==undefined&&(typeof input.path!=='string'||input.path.length>4096))
    throw new HttpError(400,'작업 ID와 올바른 파일 경로가 필요합니다');
  if(input.renderFile!==undefined&&typeof input.renderFile!=='boolean')throw new HttpError(400,'올바른 렌더링 옵션이 필요합니다');
  if(input.browseFiles!==undefined && typeof input.browseFiles!=='boolean')throw new HttpError(400,'올바른 파일 탐색 옵션이 필요합니다');
  if(input.browseFiles && (input.href!==undefined || input.sourceView===true))throw new HttpError(400,'파일 탐색에는 작업 폴더의 상대 경로가 필요합니다');
  if(input.href!==undefined&&(typeof input.href!=='string'||input.href.length>4096))throw new HttpError(400,'올바른 파일 링크가 필요합니다');
  if(input.sourceView!==undefined&&typeof input.sourceView!=='boolean')throw new HttpError(400,'올바른 원문 보기 옵션이 필요합니다');
  if(input.kind!==undefined&&input.kind!=='tracked'&&input.kind!=='untracked')throw new HttpError(400,'잘못된 변경 종류입니다');
  if (input.directory!==undefined && (typeof input.directory!=='string' || input.directory.length>4096))
    throw new HttpError(400,'올바른 폴더 경로가 필요합니다');
  const cwd=taskCodeRoot(hub,input.task_id,shared);
  if(input.openingContext===true){
    const opening=await codeActivities(hub).opening(input.task_id,owner,shared,input.retryOpening===true);
    if(opening.mode==='folder')return {...await taskCodeView(hub,{task_id:input.task_id,worktree:opening.worktree,browseFiles:true,directory:''},shared,owner),opening};
    if(opening.mode==='pr'||opening.mode==='unavailable'||opening.mode==='ambiguous')return {root:opening.worktree??cwd,head:null,files:[],opening};
    try{return {...await taskCodeView(hub,{task_id:input.task_id,openingHandle:opening.handle,firstPreview:true},shared,owner),opening};}
    catch(e){return {root:opening.worktree??cwd,head:null,files:[],opening:{...opening,mode:'unavailable' as const,reason:(e as Error).message}};}
  }
  if(input.openingHandle!==undefined){
    if(typeof input.openingHandle!=='string')throw new HttpError(400,'올바른 코드뷰 조회 ID가 필요합니다');
    const activities=codeActivities(hub);
    if(input.openingChoice!==undefined){
      if(typeof input.openingChoice!=='string')throw new HttpError(400,'작업 폴더를 선택해 주세요');
      const opening=await activities.choose(input.task_id,owner,input.openingHandle,input.openingChoice,shared);
      return {...await taskCodeView(hub,{task_id:input.task_id,openingHandle:opening.handle,firstPreview:true},shared,owner),opening};
    }
    if(input.releaseOpening===true){activities.release(input.task_id,owner,input.openingHandle);return {root:cwd,head:null,files:[]};}
    const target=await activities.handle(input.task_id,owner,input.openingHandle,shared);
    if(input.renewOpening===true)return {root:target.root,head:null,files:[]};
    if(input.commit!==undefined&&input.commit!==target.commit||input.worktree!==undefined&&input.worktree!==target.root||input.base!==undefined||input.target!==undefined||input.href!==undefined||input.browseFiles)throw new HttpError(400,'등록된 작업의 조회 범위를 바꿀 수 없습니다');
    if(target.kind==='pr')return {root:target.root,head:null,files:[]};
    if(target.kind==='commit')return readCodeView(target.root,input.path as string|undefined,input.kind as 'tracked'|'untracked'|undefined,target.commit,{renderFile:input.renderFile===true,verifiedActivityCommit:target.commit,firstPreview:input.firstPreview===true});
    if(input.path!==undefined&&!target.paths?.includes(String(input.path)))throw new HttpError(403,'이 작업에서 수정한 파일만 조회할 수 있습니다');
    if(!target.paths?.length)throw new HttpError(404,'수정 파일을 찾지 못했습니다');
    const selected=typeof input.path==='string'?input.path:target.paths[0];
    const listing=target.git?await readCodeView(target.root,undefined,undefined,undefined,{allowedPaths:target.paths}):{root:target.root,head:null,git:false,files:target.paths.map(path=>({path,status:'unchanged' as const}))};
    const file=listing.files.find(file=>file.path===selected&&(input.kind===undefined||((file.status==='untracked')===(input.kind==='untracked'))));
    const source=input.sourceView===true||!file||file.status==='unchanged';
    const detail=source?await readCodeView(target.root,selected,undefined,undefined,{browseFiles:true,renderFile:input.renderFile===true}):await readCodeView(target.root,selected,file.status==='untracked'?'untracked':'tracked',undefined,{renderFile:input.renderFile===true});
    if(!source&&listing.head!==detail.head)throw new HttpError(409,'코드 비교 기준이 바뀌었습니다. 다시 열어 주세요');
    return {...listing,...detail,head:listing.head,files:file?listing.files:[...listing.files,{path:selected,status:'unchanged' as const}]};
  }
  const context=storedCodeContext(hub,input.task_id);
  const chosen=input.worktree===undefined?context.worktree:input.worktree;
  if(chosen!==undefined&&chosen!==null&&typeof chosen!=='string')throw new HttpError(400,'올바른 worktree 경로가 필요합니다');
  if(input.href!==undefined || input.sourceView===true) {
    if(input.commit!==undefined||input.base!==undefined||input.target!==undefined)throw new HttpError(400,'원문은 현재 작업 폴더에서 읽습니다');
    const href=input.href??input.path;if(typeof href!=='string')throw new HttpError(400,'파일 경로가 필요합니다');
    const result=await readCodeLink(cwd,href,{literalPath:input.href===undefined,source:input.sourceView===true,worktree:chosen===null||chosen===''?undefined:chosen as string}).catch(error=>{
      const code=(error as NodeJS.ErrnoException).code;
      if(code==='ENOENT'||code==='ENOTDIR')throw new HttpError(404,'파일이 이동되거나 삭제됐습니다. 목록을 새로고침해 주세요');
      if(code==='EACCES'||code==='EPERM')throw new HttpError(403,'이 파일을 읽을 권한이 없습니다');
      if(input.worktree===undefined&&context.worktree&&error instanceof HttpError&&error.status===403&&error.message.includes('등록된 worktree'))throw new HttpError(403,REGISTERED_WORKTREE_UNAVAILABLE);
      throw error;
    });
    return {...result,registeredWorktree:context.worktree};
  }
  const result=await readCodeView(cwd,input.path as string|undefined,input.kind as 'tracked'|'untracked'|undefined,input.commit as string|undefined,{renderFile:input.renderFile===true,browseFiles:input.browseFiles===true,directory:input.directory as string|undefined,firstPreview:input.firstPreview===true,metadataOnly:input.metadataOnly===true,refreshMetadata:input.refreshMetadata===true,base:input.base as string|undefined,target:input.target as string|undefined,worktree:chosen===null||chosen===''?undefined:chosen as string}).catch(error => {
    if (input.worktree === undefined && context.worktree && error instanceof HttpError && error.status === 403 && error.message.includes('등록된 worktree'))
      throw new HttpError(403,REGISTERED_WORKTREE_UNAVAILABLE);
    throw error;
  });
  return {...result,registeredWorktree:context.worktree};
}
