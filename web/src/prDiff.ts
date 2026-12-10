import {diffLines} from '../../shared/code-view.ts';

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
  const lines=block.trimEnd().split('\n');
  const hunk=lines.findIndex(line=>line.startsWith('@@ '));
  const metadata=hunk<0?lines:lines.slice(0,hunk);
  const pathLine=metadata.find(line=>line.startsWith('+++ ')&&line!=='+++ /dev/null')??metadata.find(line=>line.startsWith('--- ')&&line!=='--- /dev/null');
  const rename=metadata.find(line=>line.startsWith('rename to '));
  const header=/^diff --git (?:"(?:[^"\\]|\\.)*"|a\/.*?) ("(?:[^"\\]|\\.)*"|b\/.*)$/.exec(lines[0]);
  const path=rename?unquote(rename.slice(10)):pathLine?unquote(pathLine.slice(4)).replace(/^[ab]\//,''):header?unquote(header[1]).replace(/^b\//,''):`파일 ${index+1}`;
  const rows=diffLines(block).filter(row=>! /^(diff --git |index |--- |\+\+\+ )/.test(row.text)||row.kind!=='header');
  return {path,rows,additions:rows.filter(row=>row.kind==='add').length,deletions:rows.filter(row=>row.kind==='delete').length};
 });
}
