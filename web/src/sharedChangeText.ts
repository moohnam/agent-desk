import type {SharedApprovalInput} from '../../shared/collaboration.ts';

/**
 * Characters that look like nothing, or like a plain space, or that reorder what is read around them:
 * control, format, unassigned and private characters, separators, and what Unicode itself lets a font leave out.
 * The rest are the blanks it counts as symbols, letters or marks: no property tells them.
 */
const HIDDEN=/(?![\n\t ])[\p{C}\p{Default_Ignorable_Code_Point}\p{Z}\u2800\uFFFC\u{1107F}\u{13441}\u{13442}\u{16FE4}\u{1D159}]|[ \t]+(?=\r?(?:\n|$))/gu;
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
