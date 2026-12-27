import {execFileSync} from 'node:child_process';
import {statSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,relative,resolve,sep} from 'node:path';
import type {CodeFact} from '../../shared/code-activity.ts';
import {treesAt} from '../../shared/code-evidence.ts';
function git(root:string,...args:string[]){return execFileSync('git',['--no-optional-locks','-c','core.fsmonitor=false','-C',root,...args],{timeout:2000,maxBuffer:1024*1024,stdio:['ignore','pipe','pipe'],env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('GIT_'))),GIT_TERMINAL_PROMPT:'0',LC_ALL:'C'}}).toString().replace(/\n$/,'');}
const identity=(path:string)=>{const s=statSync(path);return JSON.stringify([realpathSync(path),s.dev,s.ino,s.birthtimeMs]);};
const inside=(root:string,path:string)=>{const p=relative(root,path);return !p||p!=='..'&&!p.startsWith('..'+sep)&&!isAbsolute(p);};
export function normalizeCodePaths(paths:string[],roots:string[],workspace:{path:string;root:string}):string[]{
 const cache=new Map<string,string>();
 const visit=(path:string):string=>{
  const cached=cache.get(path);if(cached!==undefined)return cached;
  const parent=dirname(path);let result:string;
  if(parent===path)result=realpathSync(path);
  else{
   const resolvedParent=visit(parent);
   // Internal links remain literal so the preview boundary still checks them.
   if(roots.some(root=>inside(root,resolvedParent)))result=resolve(resolvedParent,relative(parent,path));
   else try{result=realpathSync(path);}catch(error){
    if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
    result=resolve(resolvedParent,relative(parent,path));
   }
  }
  cache.set(path,result);return result;
 };
 return paths.map(path=>inside(workspace.path,path)?resolve(workspace.root,relative(workspace.path,path)):roots.some(root=>inside(root,path))?path:visit(path));
}
/** An edit recorded without a repository whose files are all outside its folder. */
export function scratchEdit(fact:CodeFact):boolean {
 if(fact.kind!=='edit'||!fact.paths?.length||!fact.observed||fact.observed.repo||fact.locations)return false;
 try{
  const root=realpathSync(fact.cwd);
  return normalizeCodePaths(fact.paths,[root],{path:fact.cwd,root}).every(path=>!inside(root,path));
 }catch{return false;}
}
/** Captured on the executing machine, before a later checkout can reuse this path. */
export function observedCodeFact(fact:CodeFact,workspace?:string):CodeFact {
 if(!['edit','commit','pr'].includes(fact.kind))return fact;
 try{
  const inputs=fact.kind==='edit'?fact.paths:[fact.cwd];if(!inputs?.length)return {kind:'unknown',cwd:fact.cwd};
  const directories=[...new Set(inputs.map(input=>fact.kind==='edit'?dirname(input):input))];
  // Bound synchronous filesystem work in the adapter callback.
  if(directories.length>32)return {kind:'unknown',cwd:fact.cwd};
  const locations=new Map<string,NonNullable<CodeFact['observed']>>();
  const scratch=new Set<string>();
  for(const original of directories){
   let directory=original;
   while(!statSync(directory,{throwIfNoEntry:false})){const parent=dirname(directory);if(parent===directory)throw Error('missing');directory=parent;}
   let observed:NonNullable<CodeFact['observed']>;
   try{
    if(fact.kind==='commit'&&fact.commit){
     // Worktrees share objects, so an existing SHA does not prove where it was
     // made, and a shell can stay in another checkout. The matching HEAD does.
     const sha=fact.commit.toLowerCase();
     if(!git(directory,'rev-parse','--verify','HEAD').startsWith(sha)){
      const trees=treesAt(git(directory,'worktree','list','--porcelain','-z'),sha);
      if(trees.length!==1)return {kind:'unknown',cwd:fact.cwd};
      directory=trees[0];fact={...fact,cwd:directory};
     }
     fact={...fact,commit:git(directory,'rev-parse','--verify','HEAD')};
    }
    const root=git(directory,'rev-parse','--show-toplevel'),common=git(directory,'rev-parse','--path-format=absolute','--git-common-dir'),admin=git(directory,'rev-parse','--absolute-git-dir');
    observed={root,repo:identity(common),checkout:identity(admin)};
   }catch{
    if(fact.kind!=='edit')throw Error('not git');
    // A standalone scratch folder is not the task's checkout.
    if(workspace&&!inside(realpathSync(workspace),realpathSync(directory))){
     scratch.add(original);
     continue;
    }
    observed={root:fact.cwd,checkout:identity(fact.cwd)};
   }
   locations.set(observed.root,observed);
  }
  if(!locations.size)return {kind:'unknown',cwd:fact.cwd};
  if(scratch.size)fact={...fact,paths:inputs.filter(path=>!scratch.has(dirname(path)))};
  const values=[...locations.values()];
  return {...fact,...(values.length===1?{observed:values[0]}:{locations:values})};
 }catch{return {kind:'unknown',cwd:fact.cwd};}
}
