import {lstat,readdir,readFile,stat} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {script} from '../../shared/code-evidence.ts';

/** A command this thread ran, with its wall-clock window. */
export interface CommitRun {command:string;sha?:string;failed?:boolean;start:number;end:number;order:number;tree?:()=>Promise<string|undefined>}
export interface MadeCommit {worktree:string;commit:string;at:number;order:number;guessed?:boolean}
interface Entry {old:string;id:string;at:number;action:string;subject:string}
type Git=(cwd:string,...args:string[])=>Promise<string>;

const MADE=/^(?:commit\b|(?:rebase|pull)\b.*\((?:pick|reword|edit|squash|fixup|continue)\)$|cherry-pick\b|revert\b|am\b)/;
// Shell quoting changes how a subject is spelled in the command, not its words.
const plain=(text:string)=>text.replace(/[\\'"`]/g,'').replace(/\s+/g,' ').trim();
/** Only a candidate: Git's own record decides. Kept linear, since any command may come through here. */
export const commitCommand=(command:string)=>command.replace(/\\\r?\n/g,' ').split(/[\n;&|]/).some(part=>{
 const at=part.search(/\bgit\b/);
 return at>=0&&/\scommit\b/.test(part.slice(at));
});
/** Whether the command spells this subject in full, not just a part of a longer one. */
function spells(command:string) {
 // `\n` is a line break in $'…' and two characters elsewhere.
 const readings=(command.includes('\\n')?[true,false]:[true]).map(breaks=>{
  let text='',space=true;const edges=new Set<number>();
  const gap=()=>{if(!space){text+=' ';space=true;}};
  // Git drops spaces around a subject.
  const edge=()=>{edges.add(text.length);if(space)edges.add(text.length-1);};
  const line=()=>{edge();gap();edge();};
  for(const [part] of command.matchAll(/\\["'`]|\\n|["'`]|\s+|\\|[^\\"'`\s]+/g)){
   if(part==='\\n'&&breaks||/^\s/.test(part)&&part.includes('\n'))line();
   else if(/^\s/.test(part))gap();
   else if(/^["'`]$/.test(part))edge();
   else{const words=part.replace(/[\\"'`]/g,'');if(words){text+=words;space=false;}}
  }
  edge();
  return {text,edges};
 });
 return (subject:string)=>!!subject&&readings.some(({text,edges})=>{
  for(let at=text.indexOf(subject);at>=0;at=text.indexOf(subject,at+1)){
   const end=at+subject.length;
   if(edges.has(at)?edges.has(end):!subject.includes(' ')&&(edges.has(end)||/[\s;&|)]/.test(text[end]))&&/(?:^|\s)(?:-\w*m|--message)[ =]?$/.test(text.slice(Math.max(0,at-24),at)))return true;
  }
  return false;
 });
}

function parse(log:string):Entry[] {
 const entries=log.split('\n').flatMap(line=>{
  const match=/^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) .*> (\d+) [+-]\d{4}\t((?:rebase|pull)\b.*?\((?:pick|reword|edit|squash|fixup|continue|start)\)|[^:]*)(?:: (.*))?$/.exec(line);
  return match?[{old:match[1],id:match[2],at:Number(match[3]),action:match[4],subject:plain(match[5]??'')}]:[];
 });
 // What an aborted rebase made is gone.
 const kept:Entry[]=[];
 for(const entry of entries){
  if(entry.action==='rebase (abort)'){
   const start=kept.findLastIndex(({action})=>/^(?:rebase|pull)\b.*\(start\)$/.test(action));
   if(start>=0)kept.length=start;
  }else kept.push(entry);
 }
 return kept;
}
/** HEAD logs written since `since`, by worktree. */
async function headLogs(common:string,since:number):Promise<{worktree:string;entries:Entry[]}[]> {
 const linked=await readdir(join(common,'worktrees')).catch(()=>[]);
 const logs=await Promise.all([common,...linked.map(name=>join(common,'worktrees',name))].map(async dir=>{
  try{
   const path=join(dir,'logs/HEAD');
   if((await stat(path)).mtimeMs<since)return [];
   const worktree=dir===common?dirname(common):dirname(resolve(dir,(await readFile(join(dir,'gitdir'),'utf8')).trim()));
   return [{worktree,entries:parse(await readFile(path,'utf8'))}];
  }catch{return [];}
 }));
 return logs.flat();
}
/**
 * The newest commit these commands made. A quiet commit prints no SHA and a shell
 * can stay in any worktree, but Git records where and when each commit was made.
 * It is this thread's own only when it appeared while the command ran and the
 * command printed its SHA or spells its subject. Without either, being the only
 * commit in the command's folder is a guess.
 */
export async function madeCommit(git:Git,common:string,runs:CommitRun[]):Promise<MadeCommit|undefined> {
 if(!runs.length)return;
 const logs=await headLogs(common,Math.min(...runs.map(run=>run.start))-1000);
 for(const run of [...runs].sort((a,b)=>b.order-a.order)){
  let spelled:ReturnType<typeof spells>|undefined;
  let tree:Promise<string|undefined>|undefined;
  const place=()=>tree??=Promise.resolve(run.tree?.()).catch(()=>undefined);
  const found:{worktree:string;entries:Entry[];index:number;guessed?:boolean}[]=[];
  for(const {worktree,entries} of logs){
   const during=entries.flatMap((entry,index)=>MADE.test(entry.action)&&entry.at>=Math.floor(run.start/1000)&&entry.at*1000<=run.end?[index]:[]);
   if(!during.length)continue;
   const index=during.findLast(index=>run.sha?entries[index].id.startsWith(run.sha):(spelled??=spells(script(run.command)))(entries[index].subject));
   if(index!==undefined){
    // A short subject such as "fix" can occur in any command.
    if(run.sha||entries[index].subject.length>=8||await place()===worktree)found.push({worktree,entries,index});
   }else if(!run.sha&&!run.failed&&during.length===1&&await place()===worktree)found.push({worktree,entries,index:during[0],guessed:true});
  }
  const sure=found.filter(item=>!item.guessed),[only,...others]=sure.length?sure:found;
  if(!only||others.length)continue;
  const {worktree,entries,index,guessed}=only;
  // Amending replaces the commit; rebasing makes it again under the same subject.
  let last=index;
  for(let next=index+1;next<entries.length;next++){
   const {action,old,subject}=entries[next];
   if(action==='commit (amend)'?old===entries[last].id:/^(?:rebase|pull)\b/.test(action)&&MADE.test(action)&&subject===entries[last].subject)last=next;
  }
  const entry=entries[last];
  if(entries.slice(last+1).some(next=>next.action.startsWith('reset')&&next.id!==entry.id)&&
     !await git(worktree,'merge-base','--is-ancestor',entry.id,'HEAD').then(()=>true,()=>false)&&
     // Also when stashing after a switch: the commit is still on its own branch.
     !await git(worktree,'for-each-ref','--count=1','--contains',entry.id,'refs/heads','refs/remotes','refs/tags').catch(()=>''))continue;
  return {worktree,commit:entry.id,at:entry.at*1000,order:run.order,guessed};
 }
}
/** Uncommitted files of a worktree that changed after `since`, newest first. */
export async function changedSince(git:Git,worktree:string,since:number):Promise<string[]> {
 const lists=await Promise.all([
  git(worktree,'diff','--name-only','--no-renames','-z','HEAD'),git(worktree,'ls-files','--others','--exclude-standard','-z'),
 ].map(list=>list.catch(()=>'')));
 const changed=await Promise.all(lists.flatMap(list=>list.split('\0').filter(Boolean)).slice(0,1000).map(async name=>{
  const path=resolve(worktree,name);
  // A deleted file leaves its time on the folder.
  const info=await lstat(path).catch(()=>lstat(dirname(path)).catch(()=>undefined));
  const at=!info||info.isSymbolicLink()?0:info.mtimeMs;
  return {path,at};
 }));
 return changed.filter(({at})=>at>=since).sort((a,b)=>b.at-a.at).map(({path})=>path);
}
