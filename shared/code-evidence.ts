import type {CodeFact,CodeResultEvidence} from './code-activity.ts';
export interface CodeIntent {kind:CodeFact['kind'];cwd:string;paths?:string[]}
/** A deliberately small literal grammar, never evaluated by a shell. */
function words(command:string):string[]|undefined {
 const out:string[]=[];let word='',quote='',active=false;
 for(let i=0;i<command.length;i++){
  const c=command[i];
  if(quote){if(c===quote)quote='';else {if(quote==='"'&&/[\\$`]/.test(c))return;word+=c;}active=true;continue;}
  if(c==='"'||c==="'"){quote=c;active=true;continue;}
  if(c==='\n'||c==='\r')return;
  if(/\s/.test(c)){if(active){out.push(word);word='';active=false;}continue;}
  if(c==='&'&&command[i+1]==='&'){if(active)out.push(word);out.push('&&');word='';active=false;i++;continue;}
  if(/[;|<>$`\\&()\n]/.test(c))return;
  word+=c;active=true;
 }
 if(quote)return;if(active)out.push(word);return out;
}
export function codeIntent(name:string,input:unknown,cwd:string, {resolve,isAbsolute}:{resolve:(...paths:string[])=>string;isAbsolute:(path:string)=>boolean}):CodeIntent {
 const unknown:CodeIntent={kind:'unknown',cwd};
 const a=input&&typeof input==='object'?input as Record<string,unknown>:{};
 if(typeof a.cwd==='string'&&isAbsolute(a.cwd))cwd=a.cwd;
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
 if(args[0]==='cd'&&args[2]==='&&'){cwd=resolve(cwd,args[1]);args=args.slice(3);}
 if(args.includes('&&'))return {kind:'unknown',cwd};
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
