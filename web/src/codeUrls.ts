import { createElement, type ReactNode } from 'react';
import { parseFragment } from 'parse5';
import { markdownExternalUrl } from './markdownExternalUrl.ts';

export function codeUrls(text:string) {
  const found:{start:number;end:number;href:string}[]=[];
  const starts=/https?:\/\//gi;
  let scanned=0;
  const quotes:string[]=[];
  for(let match; (match=starts.exec(text));){
    for(;scanned<match.index;scanned++){
      const char=text[scanned];
      if(char==='\\'){scanned++;continue;}
      const closing=quotes.lastIndexOf(char);
      if(closing>=0)quotes.length=closing;
      else if("\"'`".includes(char)&&(!scanned||/[\s=:(\[{]/.test(text[scanned-1])))quotes.push(char);
    }
    const adjacent=text[match.index-1];
    const delimiter=adjacent&&"\"'`".includes(adjacent)?adjacent:quotes.at(-1);
    let finish=starts.lastIndex,query=false,ambiguous=false;
    while(finish<text.length){
      const char=text[finish];
      if(quotes.length>1&&quotes.includes(char)&&char!==delimiter)ambiguous=true;
      if(/[\s<>"]/.test(char)||(delimiter?char===delimiter:"\"`|".includes(char)))break;
      if(!delimiter&&!query&&text.startsWith('&&',finish))break;
      if(char===','&&/^https?:\/\//i.test(text.slice(finish+1,finish+10)))break;
      if(char==='?'||char==='#')query=true;
      finish++;
    }
    if(quotes.length>1&&text[finish]===delimiter&&! /^[,;)}\]]*(?:\s|["'`]|$)/.test(text.slice(finish+1)))ambiguous=true;
    starts.lastIndex=finish;
    scanned=finish;
    const value=text.slice(match.index,finish), counts:Record<string,number>={};
    for(const char of value)if('()[]{}'.includes(char))counts[char]=(counts[char]??0)+1;
    let end=value.length;
    const quoted=text[finish]==='"'||(!!delimiter&&text[finish]===delimiter);
    while(end&&!quoted){
      const char=value[end-1],open=char===')'?'(':char===']'?'[':char==='}'?'{':undefined;
      if('.,;:!?'.includes(char)){end--;continue;}
      if(open&&(counts[char]??0)>(counts[open]??0)){counts[char]--;end--;continue;}
      break;
    }
    const href=markdownExternalUrl(value.slice(0,end));
    if(!ambiguous && href && /^(?:[a-z0-9_.-]+|\[[0-9a-f:.]+\])$/i.test(new URL(href).hostname))found.push({start:match.index,end:match.index+end,href});
  }
  return found;
}

export function linkedCode(text:string,html?:string):ReactNode {
  const urls=codeUrls(text);
  const leaves:{text:string;classes:string[]}[]=[];
  if(html){
    const tree=parseFragment(html.replace(/\r/g,'&#13;'));
    function collect(node:(typeof tree.childNodes)[number],classes:string[]){
      if(node.nodeName==='#text'&&'value' in node)leaves.push({text:node.value,classes});
      else if('childNodes' in node){
        const cls='attrs' in node?node.attrs.find(a=>a.name==='class')?.value:undefined;
        for(const child of node.childNodes)collect(child,cls?[...classes,cls]:classes);
      }
    }
    for(const node of tree.childNodes)collect(node,[]);
  }else leaves.push({text,classes:[]});
  let index=0,offset=0,position=0;
  function take(end:number):ReactNode[]{
    const parts:ReactNode[]=[];
    while(position<end&&index<leaves.length){
      const leaf=leaves[index],length=Math.min(end-position,leaf.text.length-offset);
      let part:ReactNode=leaf.text.slice(offset,offset+length);
      for(let i=leaf.classes.length-1;i>=0;i--)part=createElement('span',{className:leaf.classes[i],key:position},part);
      parts.push(part);offset+=length;position+=length;
      if(offset===leaf.text.length){index++;offset=0;}
    }
    return parts;
  }
  const result:ReactNode[]=[];
  for(const url of urls){
    result.push(...take(url.start));
    result.push(createElement('a',{key:url.start,href:url.href,target:'_blank',rel:'noopener noreferrer',className:'code-url'},take(url.end)));
  }
  result.push(...take(text.length));return result;
}
