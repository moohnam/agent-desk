import {useEffect,useState} from 'react';
import {api} from './api.ts';
import {remoteLocation} from '../../shared/remote.ts';
import type {PathReport} from '../../shared/path-completion.ts';
import {codeMask} from '../../shared/tag-syntax.ts';

type LiteralMode='plain'|'code'|null;
export interface PathToken {start:number;end:number;path:string;route:boolean;quote:string;closedQuote:boolean;literalMode:{directory:LiteralMode;file:LiteralMode}}
function literalModes(text:string,start:number,end:number):PathToken['literalMode'] {
  const unavailable={directory:null,file:null};
  try{
    const original=codeMask(text),prefix=text.slice(0,start),suffix=text.slice(end);
    const modeFor=(directory:boolean):LiteralMode=>{
      for(const mode of ['plain','code'] as const){
        const path=directory?'./path/':'./path',quote=mode==='code'?'`':'';
        const insertion=quote+path+quote+(directory?'':' ');
        const masked=codeMask(prefix+insertion+suffix);
        // Compare unchanged text at its shifted offsets, including the actual
        // file separator. A locally masked path must not expose outside tags.
        if(masked.slice(start+quote.length,start+quote.length+path.length)==='\0'.repeat(path.length)
          &&masked.slice(0,start)===original.slice(0,start)
          &&masked.slice(start+insertion.length)===original.slice(end))return mode;
      }
      return null;
    };
    return {directory:modeFor(true),file:modeFor(false)};
  }catch{return unavailable;}
}
export function pathToken(text:string,caret:number,route:boolean):PathToken|null {
  const before=text.slice(0,caret);
  const target=route?/^\s*(?:#[\w-]+\s+)*@[^\s:@#]+:([^\s]*)$/.exec(before):null;
  if(target){
    const path=target[1];
    try{if(!/^(\/|~\/)/.test(path)&&!remoteLocation(path))return null;}catch{return null;}
    if(text[caret]&&!/\s/.test(text[caret]))return null;
    const start=caret-path.length,end=caret;
    return {start,end,path,route:true,quote:'',closedQuote:false,literalMode:{directory:'plain',file:'plain'}};
  }
  const match=/(?:^|[\s(])(?:(["'`])((?:\.\.?\/|~\/|\/|[\p{L}\p{N}_.-]+\/)(?:(?!\1)[^\r\n])*)|((?:\.\.?\/|~\/|\/|[\p{L}\p{N}_.-]+\/)[^\s"'`]*))$/u.exec(before);
  if(!match)return null;
  const quote=match[1]??'',path=match[2]??match[3];
  if(quote?path.includes(quote):/[\s"'`]/.test(path))return null;
  if(text[caret]&&!/\s|[)\]}`,"']/.test(text[caret]))return null;
  const start=caret-path.length-quote.length,end=caret+(quote&&text[caret]===quote?1:0);
  return {start,end,path,route:false,quote,closedQuote:!!quote&&text[caret]===quote,literalMode:literalModes(text,start,end)};
}
export function pathDirectory(path:string,base?:string) {
  let host='',value=path;
  try{const remote=remoteLocation(path);if(remote){host=remote.address+':';value=remote.path;}}catch{return null;}
  const slash=value.lastIndexOf('/');
  if(slash<0)return null;
  const relative=value.slice(0,slash+1),prefix=value.slice(slash+1);
  let directory=host+relative;
  if(!host&&!value.startsWith('/')&&!value.startsWith('~/')){
    if(!base)return null;
    directory=base.replace(/\/$/,'')+'/'+relative;
  }else if(!host&&base){
    try{const remote=remoteLocation(base);if(remote)directory=remote.address+':'+relative;}catch{return null;}
  }
  return {directory,prefix,insertPrefix:path.slice(0,path.lastIndexOf('/')+1)};
}

export function usePathCompletion(token:PathToken|null,base:string|undefined,source:string,runnerId?:string) {
  const query=token?pathDirectory(token.path,base):null;
  const key=query?JSON.stringify([query.directory,query.prefix,token!.route,source,runnerId]):'';
  const [state,setState]=useState<{key:string;result?:PathReport;error?:string}>({key:''});
  useEffect(()=>{
    if(!query||!key)return;
    const controller=new AbortController();
    const timer=setTimeout(()=>{
      void api.completePath(query.directory,query.prefix,token!.route,source,runnerId,controller.signal).then(
        result=>{if(!controller.signal.aborted)setState({key,result});},
        error=>{if(!controller.signal.aborted)setState({key,error:error instanceof Error?error.message:String(error)});});
    },180);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[key]);
  if(!token||!query)return null;
  const current=state.key===key?state:undefined;
  const items=(current?.result?.entries??[]).filter(e=>!token.route||!/[\s"'`]/.test(e.name)).map(e=>{
    const path=query.insertPrefix+e.name+(e.directory?'/':'');
    const mode=e.directory?token.literalMode.directory:token.literalMode.file;
    // Backticks and line breaks can change the surrounding code grammar, so
    // fixed probes only represent paths without those characters.
    // Plain directory insertion must remain a single recognizable token when
    // the next segment is typed inside the existing code context.
    const representable=token.route||(mode!==null&&!/[`\r\n]/.test(path)
      &&!(e.directory&&mode==='plain'&&/[\s"']/.test(path)));
    const quote=!token.route&&mode==='code'?'`':'';
    return {key:path,insert:quote+path+quote,caretOffset:e.directory?(quote+path).length:undefined,label:e.name+(e.directory?'/':''),desc:e.directory?'폴더':'파일',space:!e.directory,representable};
  }).filter(e=>e.representable);
  return {start:token.start,end:token.end,items:items.slice(0,50),total:current?.result?.truncated?101:items.length,
    notice:current?.error??(!current?'경로 조회 중…':!items.length?'일치하는 경로가 없습니다':undefined)};
}
