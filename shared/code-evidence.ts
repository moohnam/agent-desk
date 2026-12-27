import type {CodeFact,CodeResultEvidence} from './code-activity.ts';
export interface CodeIntent {kind:CodeFact['kind'];cwd:string;paths?:string[]}
const AND='\0&&', NEXT='\0;';
/** A deliberately small literal grammar, never evaluated by a shell. */
function words(command:string):string[]|undefined {
 if(command.includes('\0'))return;
 const out:string[]=[];let word='',quote='',active=false;
 for(let i=0;i<command.length;i++){
  const c=command[i];
  if(quote){if(c===quote)quote='';else {if(quote==='"'&&/[\\$`]/.test(c))return;word+=c;}active=true;continue;}
  if(c==='"'||c==="'"){quote=c;active=true;continue;}
  if(c==='\n'||c==='\r')return;
  if(/\s/.test(c)){if(active){out.push(word);word='';active=false;}continue;}
  if(c==='#'&&!active){if(/[\r\n]/.test(command.slice(i)))return;break;}
  if(c===';'||(c==='&'&&command[i+1]==='&')){
   if(active)out.push(word);
   out.push(c===';'?NEXT:AND);word='';active=false;
   if(c==='&')i++;
   continue;
  }
  if(/[;|<>$`\\&()\n]/.test(c))return;
  word+=c;active=true;
 }
 if(quote)return;if(active)out.push(word);return out;
}
/** Codex records `zsh -lc '<script>'`; the script is what matters. */
export function script(command:string):string {
 const match=/^\S*sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(command);
 if(!match)return command;
 return match[1]==="'"?match[2].replaceAll(`'"'"'`,"'"):match[2].replace(/\\(["\\$`])/g,'$1');
}
const MOVES=/(?:^|[\s;&|({"'])(?:(?:cd|pushd)\s|git\s+(?:-\S+\s+)*-C\s)/;
/** Where a command worked: its literal leading `cd`, else the recorded folder.
 * Undefined without any location, null when it moved somewhere unreadable. */
export function workFolder(command:string,recorded:string|undefined,resolve:(...paths:string[])=>string):string|undefined|null {
 command=script(command);
 const match=/^\s*cd[ \t]+(?:'([^'\n]+)'|"([^"$`\\\n]+)"|([^\s;&|<>$`\\'"()*?[\]{}~-][^\s;&|<>$`\\'"()*?[\]{}]*))[ \t]*(?:&&|;|\n|$)/.exec(command);
 if(MOVES.test(match?command.slice(match[0].length):command))return null;
 if(!match)return recorded;
 const folder=match[1]??match[2]??match[3];
 return folder.startsWith('/')?folder:recorded?resolve(recorded,folder):null;
}
const LOOK=/^(?:(?:cd|ls|pwd|cat|head|tail|wc|rg|grep|uniq|cut|tr|awk|nl|stat|file|du|jq|echo|printf|date|true)(?=\s|$)|sort(?!.*\s-o)(?=\s|$)|sed(?!.*\s(?:-i|--in-place))\s|find(?!.*\s-(?:exec|delete|ok|fprint))\s|git\s+(?:-C\s+\S+\s+)?(?:status|log|show|diff|rev-parse|grep|blame|ls-files|fetch|worktree\s+list)(?=\s|$)(?!.*\s--output)|gh\s+(?:pr|run|issue)\s+(?:view|list|diff|checks)(?=\s|$))/;
/** Every command only reads. Anything unrecognized counts as work. */
export function onlyLooks(command:string):boolean {
 const text=script(command).replace(/\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g,'_').replace(/\d?>(?:&\d|\s*\/dev\/null)/g,' ');
 return !/[<>`]|\$\(/.test(text)&&text.split(/[;|&\n]+/).every(part=>!part.trim()||LOOK.test(part.trim()));
}
/** Checkouts whose HEAD is this commit, from `git worktree list --porcelain -z`. */
export function treesAt(porcelain:string,sha:string):string[] {
 return porcelain.split('\0\0').map(entry=>entry.split('\0')).filter(fields=>fields.some(f=>f.startsWith('HEAD '+sha.toLowerCase())))
  .flatMap(fields=>fields.filter(f=>f.startsWith('worktree ')).map(f=>f.slice(9)));
}
export function codeIntent(name:string,input:unknown,cwd:string, {resolve,isAbsolute}:{resolve:(...paths:string[])=>string;isAbsolute:(path:string)=>boolean}):CodeIntent {
 const a=input&&typeof input==='object'?input as Record<string,unknown>:{};
 if(typeof a.cwd==='string'&&isAbsolute(a.cwd))cwd=a.cwd;
 const unknown:CodeIntent={kind:'unknown',cwd};
 if(['AskUserQuestion','TodoWrite','request_user_input','request_user_input_async','Read','Glob','Grep','LS','WebSearch','WebFetch','view_file','list_dir','grep_search'].includes(name))return {kind:'read',cwd};
 if(['Edit','Write','MultiEdit','write_to_file','replace_file_content','multi_replace_file_content'].includes(name)){
  const paths=Array.isArray(a.changes)?a.changes.flatMap((c:any)=>typeof c?.path==='string'?[c.path,...(typeof (c?.move_path??c?.kind?.move_path)==='string'?[c.move_path??c.kind.move_path]:[])]:[]):typeof a.file_path==='string'?[a.file_path]:[];
  if(!paths.length||paths.length>1000||JSON.stringify(paths).length>262144)return unknown;
  return {kind:'edit',cwd,paths:paths.map(p=>resolve(cwd,p))};
 }
 if(name.endsWith('desk_settings')&&a.section==='code_context')return {kind:'read',cwd};
 if(name!=='Bash')return unknown;
 if(typeof a.command!=='string'||a.command.length>65536)return unknown;
 let args=words(a.command);if(!args)return unknown;
 if(args.length===3&&/^(?:.*\/)?(?:ba|z)?sh$/.test(args[0])&&['-lc','-c'].includes(args[1]))args=words(args[2]);
 if(!args)return unknown;
 if(args[0]==='cd'&&(args[2]===AND||args[2]===NEXT)){cwd=resolve(cwd,args[1]);args=args.slice(3);}
 if(args.at(-1)===NEXT)args.pop();
 if(args.includes(AND)||args.includes(NEXT)){
  // The commit must directly follow successful staging in the same checkout.
  // Earlier commands are harmless: the caller matches the SHA to that HEAD.
  const commands:string[][]=[[]];
  for(const token of args){
   if(token===AND||token===NEXT)commands.push([]);
   else commands[commands.length-1].push(token);
  }
  const commit=commands.pop()!,add=commands.pop()!;
  if(args.lastIndexOf(AND)<args.lastIndexOf(NEXT)||commands.some(c=>c[0]==='cd'))return unknown;
  const offset=commit[1]==='-C'?3:1;
  if(commit[0]!=='git'||commit[offset]!=='commit'||add[offset]!=='add'||!add[offset+1]||
     commit.slice(0,offset).join('\0')!==add.slice(0,offset).join('\0'))return unknown;
  if(offset===3)cwd=resolve(cwd,commit[2]);
  // Restrict compound commands to explicit messages. Options such as --short
  // can print a successful dry run after a log has already printed an old SHA.
  const flags=commit.slice(offset+1);
  if(!flags.length)return unknown;
  for(let i=0;i<flags.length;i++){
   if(flags[i].startsWith('--message='))continue;
   if(!['-m','-am','--message'].includes(flags[i])||++i===flags.length)return unknown;
  }
  return {kind:'commit',cwd};
 }
 if(args[0]==='git'){
  args=args.slice(1);if(args[0]==='-C'&&args[1]){cwd=resolve(cwd,args[1]);args=args.slice(2);}
  if(args[0]==='commit')return {kind:'commit',cwd};
  if(['status','log','show','diff','rev-parse','branch'].includes(args[0])&&!args.some(x=>x==='--output'||x.startsWith('--output=')||x==='--exec'||x.startsWith('--exec='))&& !args.some(x=>['-d','-D','-m','-M','-c','-C','--delete','--move','--copy'].includes(x)))return {kind:'read',cwd};
  return {kind:'unknown',cwd};
 }
 if(args[0]==='gh'&&args[1]==='pr'){
  if(args[2]==='create')return {kind:'pr',cwd};
  if(['view','list','diff','checks'].includes(args[2]))return {kind:'read',cwd};
 }
 return {kind:'unknown',cwd};
}
/** Called before clipResult. Only typed, bounded evidence leaves the adapter. */
export function resultEvidence(text:string):CodeResultEvidence {
 const commits:string[]=[];for(const m of text.matchAll(/^\[[^\]\n]+? ([a-f0-9]{7,64})\](?: |$)/gm)){commits.push(m[1]);if(commits.length===2)break;}
 const prs:string[]=[];for(const m of text.matchAll(/^https:\/\/github\.com\/[\w.-]{1,100}\/[\w.-]{1,100}\/pull\/[1-9]\d{0,19}[ \t]*$/gm)){prs.push(m[0].trim());if(prs.length===2)break;}
 return {...(commits.length&&{commits:commits.slice(0,2)}),...(prs.length&&{prs:prs.slice(0,2)})};
}
export function codeCompletion(intent:CodeIntent,isError:boolean,evidence:CodeResultEvidence):CodeFact {
 if(intent.kind==='read')return {kind:'read',cwd:intent.cwd};
 if(isError)return {kind:'unknown',cwd:intent.cwd};
 if(intent.kind==='edit')return {...intent};
 if(intent.kind==='commit'&&evidence.commits?.length===1)return {kind:'commit',cwd:intent.cwd,commit:evidence.commits[0]};
 if(intent.kind==='pr'&&evidence.prs?.length===1)return {kind:'pr',cwd:intent.cwd,pr:evidence.prs[0]};
 return {kind:'unknown',cwd:intent.cwd};
}
