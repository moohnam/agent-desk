import {diffLines} from './code-view.ts';
// Supported Node and browser runtimes provide the Encoding API. Keep the shared
// package independent of DOM/Node libraries by declaring only the two operations used.
declare const TextEncoder: {new():{encode(input:string):Uint8Array}};
declare const TextDecoder: {new():{decode(input:Uint8Array):string}};

// Git quotes unusual paths using C escapes and UTF-8 octal bytes.
function unquote(value:string):string {
 if(!value.startsWith('"'))return value;
 const bytes:number[]=[];
 const inner=value.slice(1,-1);
 for(let i=0;i<inner.length;){
  if(inner[i]==='\\'){
   const octal=/^[0-7]{1,3}/.exec(inner.slice(i+1));
   if(octal){bytes.push(parseInt(octal[0],8));i+=octal[0].length+1;continue;}
   const escapes:Record<string,string>={n:'\n',t:'\t',r:'\r',b:'\b',f:'\f',v:'\v',a:'\x07'};
   const next=inner[++i]??'';bytes.push(...new TextEncoder().encode(escapes[next]??next));i++;continue;
  }
  const cp=String.fromCodePoint(inner.codePointAt(i)!);bytes.push(...new TextEncoder().encode(cp));i+=cp.length;
 }
 return new TextDecoder().decode(new Uint8Array(bytes));
}
export function parsePrDiff(text:string){
 return text.split(/^(?=diff --git )/m).filter(block=>block.startsWith('diff --git ')).map((block,index)=>{
  const lines=block.split('\n');
  const hunk=lines.findIndex(line=>line.startsWith('@@ '));
  const metadata=hunk<0?lines:lines.slice(0,hunk);
  const pathLine=metadata.find(line=>line.startsWith('+++ ')&&line!=='+++ /dev/null')??metadata.find(line=>line.startsWith('--- ')&&line!=='--- /dev/null');
  const destination=metadata.find(line=>/^(rename|copy) to /.test(line));
  // Without rename/copy metadata, both header paths refer to the same file.
  const samePath=/^diff --git a\/(.*) b\/\1$/.exec(lines[0]);
  const quotedPath=/^diff --git "(?:[^"\\]|\\.)*" ("(?:[^"\\]|\\.)*")$/.exec(lines[0]);
  const path=destination?unquote(destination.replace(/^(rename|copy) to /,'')):pathLine?unquote(pathLine.slice(4).replace(/\t.*$/,'')).replace(/^[ab]\//,''):samePath?samePath[1]:quotedPath?unquote(quotedPath[1]).replace(/^b\//,''):`파일 ${index+1}`;
  const rows=diffLines(block).filter(row=>! /^(diff --git |index |--- |\+\+\+ )/.test(row.text)||row.kind!=='header');
  const blobs=/^index ([a-f0-9]+)\.\.([a-f0-9]+)/m.exec(block);
  return {path,rows,binary:metadata.some(line=>line.startsWith('Binary files ')||line==='GIT binary patch'),deleted:metadata.includes('+++ /dev/null')||metadata.some(line=>line.startsWith('deleted file mode ')),oldBlob:blobs?.[1],newBlob:blobs?.[2],additions:rows.filter(row=>row.kind==='add').length,deletions:rows.filter(row=>row.kind==='delete').length};
 });
}
