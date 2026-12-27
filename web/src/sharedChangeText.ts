import type {SharedApprovalInput} from '../../shared/collaboration.ts';

/** Characters that look like nothing, or like a plain space, or that reorder what is read around them. */
const HIDDEN=/(?![\n\t ])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Z}]|[ \t]+(?=\r?(?:\n|$))/gu;
const label=(found:string)=>found==='\r'?'\\r':/^[ \t]/.test(found)?found.replaceAll(' ','·').replaceAll('\t','→')
  :'U+'+found.codePointAt(0)!.toString(16).toUpperCase().padStart(4,'0');

/** `text` in parts, those a reader would miss written out. */
export function visibleParts(text:string){
  const parts:{text:string;hidden?:true}[]=[];
  let at=0;
  for(const match of text.matchAll(HIDDEN)){
    if(match.index>at)parts.push({text:text.slice(at,match.index)});
    parts.push({text:label(match[0]),hidden:true});
    at=match.index+match[0].length;
  }
  if(at<text.length)parts.push({text:text.slice(at)});
  return parts;
}
export const visibleText=(text:string)=>visibleParts(text).map(part=>part.text).join('');

/** The lines of a shared edit, as `PrDiffRows` shows them. */
export function sharedRows({file_path='',diff,content=''}:SharedApprovalInput){
  if(diff===undefined)return content===''?[]:content.split('\n').map((text,i)=>({kind:'add' as const,next:i+1,text}));
  const [,start,rest]=/^(\d+) @@(?:\n([^]*))?$/.exec(diff.slice(`@@ ${file_path}:`.length))??[];
  let old=Number(start),next=old;
  return (rest===undefined?[]:rest.split('\n')).map(line=>line[0]==='-'
    ?{kind:'delete' as const,old:old++,text:line.slice(1)}:{kind:'add' as const,next:next++,text:line.slice(1)});
}
