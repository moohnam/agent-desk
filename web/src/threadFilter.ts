import {unified} from 'unified';
import remarkParse from 'remark-parse';
import type {Root,RootContent} from 'mdast';
import {codeIntent,codeCompletion} from '../../shared/code-evidence.ts';
import {sentImages} from './sentImages.ts';
import type {HubEvent,Post} from './types.ts';

export const THREAD_FILTERS = [
  {value:'all',label:'전체'}, {value:'user',label:'내 질문'},
  {value:'implementation',label:'구현'}, {value:'attachments',label:'첨부 자료'},
] as const;
export type ThreadFilter = typeof THREAD_FILTERS[number]['value'];
export function nextThreadFilter(current:ThreadFilter,direction:1|-1):ThreadFilter {
  return THREAD_FILTERS[(THREAD_FILTERS.findIndex(f=>f.value===current)+direction+THREAD_FILTERS.length)%THREAD_FILTERS.length].value;
}
const parser=unified().use(remarkParse);
const attachmentCache=new WeakMap<HubEvent,boolean>();
function localFile(href:string,format:'url'|'path'='url'):boolean {
  try {
    const decoded=format==='url'?decodeURIComponent(href):href;
    const path=decoded.replace(/(?:#L|:)\d+(?::\d+)?(?:-L?\d+)?$/,'');
    if (/^file:/i.test(path)) { const url=new URL(path);return (!url.hostname||url.hostname==='localhost')&&!!url.pathname&&!url.pathname.endsWith('/'); }
    return !!path&&!path.endsWith('/')&&!/[\x00-\x1f]/.test(path)&&!path.startsWith('//')&&!/^[a-z][a-z\d+.-]*:|^[?#]/i.test(path)
      && (/^(?:\/|~\/|\.\.?\/)/.test(path)||/\.[a-z\d]{1,16}$/i.test(path));
  } catch {return false;}
}
function hasAttachment(event:HubEvent):boolean {
  const cached=attachmentCache.get(event);if(cached!==undefined)return cached;
  const text=typeof event.payload?.text==='string'?event.payload.text:'';
  let found=sentImages(text).paths.length>0;
  if(!found) {
    const root=parser.parse(text) as Root;
    const definitions=new Map<string,string>();
    const collectDefinitions=(node:Root|RootContent):void=>{
      if(node.type==='definition'&&!definitions.has(node.identifier))definitions.set(node.identifier,node.url);
      if('children' in node)node.children.forEach(collectDefinitions);
    };
    collectDefinitions(root);
    const visit=(node:Root|RootContent):boolean=>{
      if(node.type==='code')return false;
      if((node.type==='link'||node.type==='image')&&localFile(node.url))return true;
      if((node.type==='linkReference'||node.type==='imageReference')&&localFile(definitions.get(node.identifier)??''))return true;
      // File drops insert a quoted absolute path (files.ts:pathText), not a Markdown link.
      if(node.type==='inlineCode')return /^(?:\/|~\/)/.test(node.value)&&localFile(node.value,'path')&&!/[\n`]/.test(node.value);
      if(node.type==='text'&&[...node.value.matchAll(/(?:^|\s)"((?:\/|~\/)[^"\n]+)"(?=\s|$)/g)].some(match=>localFile(match[1],'path')))return true;
      return 'children' in node&&node.children.some(visit);
    };
    found=visit(root);
  }
  attachmentCache.set(event,found);return found;
}
// Only kind is consumed here. Path resolution stays in the hub's Node wrapper.
const classificationPaths={isAbsolute:(path:string)=>path.startsWith('/'),resolve:(...paths:string[])=>paths.join('/')};
export function filterThreadPosts(posts:Post[],events:HubEvent[],filter:ThreadFilter):Post[] {
  if(filter==='all')return posts;
  if(filter==='user')return posts.filter(p=>p.kind==='user'&&!p.event.payload?.request&&p.event.payload?.handoff!=='request');
  if(filter==='attachments')return posts.filter(p=>hasAttachment(p.event));
  const calls=new Map<string,HubEvent>();
  const key=(e:HubEvent)=>JSON.stringify([e.session_id,e.payload.toolUseId]);
  for(const event of events)if(event.kind==='tool'&&typeof event.payload?.toolUseId==='string'&&event.payload.toolUseId)calls.set(key(event),event);
  const implemented=new Set<number>();
  const awaitingSummary=new Set<string|null|undefined>();
  for(const result of events) {
    if(!result.payload||typeof result.payload!=='object')continue;
    if(result.kind==='user')awaitingSummary.clear();
    if(result.kind==='status'&&['turn_done','finished'].includes(result.payload.state)) {
      if(result.session_id)awaitingSummary.delete(result.session_id);else awaitingSummary.clear();
    }
    if(result.kind==='assistant'&&awaitingSummary.delete(result.session_id))implemented.add(result.id);
    if(result.kind!=='tool_result'||!result.payload.toolUseId||result.payload.isError!==false)continue;
    const call=calls.get(key(result));if(!call||typeof call.payload.name!=='string')continue;
    const intent=codeIntent(call.payload.name,call.payload.input,'/',classificationPaths);
    const raw=result.payload.codeEvidence;
    const evidence={
      commits:Array.isArray(raw?.commits)&&raw.commits.length===1&&typeof raw.commits[0]==='string'&&/^[a-f0-9]{7,64}$/.test(raw.commits[0])?raw.commits:undefined,
      prs:Array.isArray(raw?.prs)&&raw.prs.length===1&&typeof raw.prs[0]==='string'&&/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(raw.prs[0])?raw.prs:undefined,
    };
    const fact=codeCompletion(intent,false,evidence);
    if(['edit','commit','pr'].includes(fact.kind)){implemented.add(call.id);implemented.add(result.id);awaitingSummary.add(result.session_id);}
  }
  return posts.filter(p=>implemented.has(p.id)||p.activity.some(e=>implemented.has(e.id)));
}
