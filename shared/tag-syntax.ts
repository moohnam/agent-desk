import { Tokenizer, TokenizerMode } from 'parse5';

type Range = { start: number; end: number };
export const tagPattern = /(^|\s)#([a-z0-9][a-z0-9-]*)(?=\s|$)/gi;

/** Routing syntax is shared with permission admission, before either interprets tags. */
export function splitComposeTarget(text: string) {
  const m = /(^|\s)@([^\s:@#]+)(?:#(\d+))?(?::(\S+))?/.exec(text);
  if (!m || !/^(\s*#[^\s#@]+)*\s*$/.test(text.slice(0, m.index))) return { text };
  return { mention: { name: m[2], no: m[3] ? Number(m[3]) : undefined, path: m[4] },
    text: text.slice(0, m.index) + m[1] + text.slice(m.index + m[0].length) };
}

function maskRanges(text: string, ranges: Range[]) {
  const parts: string[] = [];
  let end = 0;
  for (const r of ranges.sort((a,b)=>a.start-b.start)) {
    if (r.end <= end) continue;
    if (r.start > end) parts.push(text.slice(end,r.start));
    parts.push(text.slice(Math.max(end,r.start),r.end).replace(/[^\r\n]/g,'\0')); end=r.end;
  }
  parts.push(text.slice(end)); return parts.join('');
}

/** Linear scans, independent of Markdown lazy continuation and inline emphasis parsing. */
export function codeMask(text: string) {
  const ranges: Range[]=[];
  let fence: {char:string;length:number;start:number;quotes:number;indent:number}|undefined;
  const stripQuotes=(line:string,count:number)=>{
    for(let i=0;i<count;i++){const q=/^ {0,3}> ?/.exec(line);if(!q)return undefined;line=line.slice(q[0].length);}
    return line;
  };
  for (const m of text.matchAll(/[^\n]*(?:\n|$)/g)) {
    const line=m[0]; if(!line)continue;
    if(fence) {
      let logical=stripQuotes(line,fence.quotes);
      if(logical!==undefined && fence.indent) {
        if(logical.trim() && !logical.startsWith(' '.repeat(fence.indent)))logical=undefined;
        else logical=logical.slice(fence.indent);
      }
      if(logical===undefined) {ranges.push({start:fence.start,end:m.index});fence=undefined;}
      else {
        const f=/^ {0,3}(`{3,}|~{3,})(.*)/.exec(logical);
        if(f && f[1][0]===fence.char && f[1].length>=fence.length && !f[2].trim()) {
          ranges.push({start:fence.start,end:m.index+line.length});fence=undefined;
        }
        continue;
      }
    }
    let logical=line,quotes=0;
    for(let q; (q=/^ {0,3}> ?/.exec(logical));){logical=logical.slice(q[0].length);quotes++;}
    const list=/^ {0,3}(?:[-+*]|\d+[.)])\s+/.exec(logical);
    const indent=list?.[0].length??0;
    if(list)logical=logical.slice(indent);
    const f=/^ {0,3}(`{3,}|~{3,})(.*)/.exec(logical);
    if(f)fence={char:f[1][0],length:f[1].length,start:m.index,quotes,indent};
    else if(/^(?: {4}|\t)/.test(line))ranges.push({start:m.index,end:m.index+line.length});
  }
  if(fence)ranges.push({start:fence.start,end:text.length});
  const masked=maskRanges(text,ranges);
  const ticks=[...masked.matchAll(/`+/g)];
  const next=new Map<number,number>(),pairs=new Map<number,number>();
  for(let i=ticks.length-1;i>=0;i--) { const n=next.get(ticks[i][0].length); if(n!==undefined)pairs.set(i,n); next.set(ticks[i][0].length,i); }
  for(let i=0;i<ticks.length;i++) { const j=pairs.get(i); if(j!==undefined) {ranges.push({start:ticks[i].index,end:ticks[j].index+ticks[j][0].length});i=j;} }
  return maskRanges(text,ranges);
}

/** Literal controls are bounded syntax, not a full Markdown document parse. */
export function controlMask(text: string, listDirectives: ReadonlySet<string> = new Set()) {
  const code=codeMask(text), ranges:Range[]=[];
  // Actual closed HTML elements and markup tokens; unmatched generic types never capture the tail.
  const stack:{tag:string;start:number;previous:number|undefined}[]=[],top=new Map<string,number>();
  const noop=()=>{};
  const tokenizer=new Tokenizer({sourceCodeLocationInfo:true},{
    onComment:tag=>{if(tag.location)ranges.push({start:tag.location.startOffset,end:tag.location.endOffset});},
    onDoctype:noop,onEof:noop,onCharacter:noop,onNullCharacter:noop,onWhitespaceCharacter:noop,
    onStartTag:tag=>{
      if(!tag.location)return;
      ranges.push({start:tag.location.startOffset,end:tag.location.endOffset});
      if(!['area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr'].includes(tag.tagName)) {
        stack.push({tag:tag.tagName,start:tag.location.startOffset,previous:top.get(tag.tagName)});top.set(tag.tagName,stack.length-1);
      }
      if(tag.tagName==='script')tokenizer.state=TokenizerMode.SCRIPT_DATA;
      else if(['style','xmp','iframe','noembed','noframes'].includes(tag.tagName))tokenizer.state=TokenizerMode.RAWTEXT;
      else if(['title','textarea'].includes(tag.tagName))tokenizer.state=TokenizerMode.RCDATA;
    },
    onEndTag:tag=>{
      if(!tag.location)return;
      ranges.push({start:tag.location.startOffset,end:tag.location.endOffset});
      const index=top.get(tag.tagName);
      if(index===undefined)return;
      ranges.push({start:stack[index].start,end:tag.location.endOffset});
      while(stack.length>index) {const old=stack.pop()!;if(old.previous===undefined)top.delete(old.tag);else top.set(old.tag,old.previous);}
    },
  });
  tokenizer.write(code,true);
  const html=maskRanges(code,ranges);
  // Pair each quote type independently, so an unmatched apostrophe cannot swallow a later quote.
  const paragraphEnds=new Set([...html.matchAll(/\r?\n[ \t]*\r?\n/g)].map(m=>m.index));
  const quotePairs=new Map<number,number>(),nextQuote=new Map<string,number>();
  const escaped=new Set<number>();
  for(let i=0;i<html.length;i++)if(html[i]==='\\'){escaped.add(++i);}
  for(let i=html.length-1;i>=0;i--) {
    if(paragraphEnds.has(i))nextQuote.clear();
    if(escaped.has(i))continue;
    const c=html[i], close=c==='“'?'”':c==='‘'?'’':c;
    if(['"',"'",'“','‘'].includes(c) && (i===0||/[\s([{]/.test(html[i-1]))) {
      const end=nextQuote.get(close);if(end!==undefined)quotePairs.set(i,end+1);
    }
    if(['"',"'",'”','’'].includes(c) && !(c==="'" && /\p{L}/u.test(html[i+1]??'')))nextQuote.set(c,i);
  }
  for(let i=0;i<html.length;i++) {const end=quotePairs.get(i);if(end!==undefined){ranges.push({start:i,end});i=end-1;}}
  // Balanced bracketed examples, links and reference destinations.
  const brackets:number[]=[]; let noClosingParen=false;
  for(let i=0;i<html.length;i++) {
    if(html[i]==='[')brackets.push(i);
    else if(html[i]===']'&&brackets.length) {const start=brackets.pop()!;let end=i+1;
      if(html[end]==='(' && !noClosingParen) {const close=html.indexOf(')',end+1);if(close!==-1){end=close+1;i=close;}else noClosingParen=true;}
      ranges.push({start,end});
    }
  }
  for(const m of html.matchAll(/~~[^\n]*?~~/g))ranges.push({start:m.index,end:m.index+m[0].length});
  const lines=[...html.matchAll(/[^\n]*(?:\n|$)/g)].filter(m=>m[0]);
  let continuationIndent: number | undefined;
  let inTable=false;
  for(let i=0;i<lines.length;i++) {
    const m=lines[i],line=m[0];
    if(!line.trim())continuationIndent=undefined;
    const indent=/^[ \t]*/.exec(line)![0].length;
    if(continuationIndent!==undefined && line.trim() && indent>continuationIndent) {
      ranges.push({start:m.index,end:m.index+line.length});continue;
    }
    continuationIndent=undefined;
    const separator=(s:string)=>/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(s);
    const table: boolean=line.includes('|') && (inTable || (i+1<lines.length && separator(lines[i+1][0])));
    inTable=table;
    const list=/^ {0,3}(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/.exec(line);
    if(list) {
      continuationIndent=indent;
      const first=/^#([a-z0-9][a-z0-9-]*)(?=\s|$)/i.exec(line.slice(list[0].length));
      const end=m.index+line.length;
      if(first && listDirectives.has(first[1].toLowerCase())) {
        ranges.push({start:m.index,end:m.index+list[0].length});
        ranges.push({start:m.index+list[0].length+first[0].length,end});
      } else ranges.push({start:m.index,end});
    } else if(/^ {0,3}>/.test(line)||/^ {0,3}#{1,6}\s/.test(line)||/^ {0,3}\[[^\]]+\]:/.test(line)||table||
      (i+1<lines.length && /^\s*(?:={3,}|-{3,})\s*$/.test(lines[i+1][0]))) ranges.push({start:m.index,end:m.index+line.length});
  }
  return maskRanges(code,ranges);
}
