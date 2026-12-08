import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import hljs from 'highlight.js/lib/common';
import type { PreviewResult, TextPreviewPage } from '../../shared/file-preview.ts';
import './text-file-preview.css';

/** Whitespace-only formatting preserves numeric spelling, duplicate keys and key order. */
export function prettyJson(source:string) {
  JSON.parse(source);
  const tokens=source.match(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:]+/g)??[];
  let depth=0,out='';
  const newline=()=>{out+='\n'+'  '.repeat(depth);};
  tokens.forEach((token,index)=>{
    if(token==='{'||token==='['){out+=token;depth++;if(depth>256)throw Error('중첩이 너무 깊어 정돈할 수 없습니다.');if(tokens[index+1]!=='}'&&tokens[index+1]!==']')newline();}
    else if(token==='}'||token===']'){depth--;if(tokens[index-1]!=='{'&&tokens[index-1]!=='[')newline();out+=token;}
    else if(token===','){out+=token;newline();}
    else if(token===':')out+=': ';
    else out+=token;
    if(out.length>10*1024*1024)throw Error('정돈한 내용이 너무 큽니다.');
  });
  return out;
}
const ROW=21;
export function TextFilePreview({preview}:{preview:PreviewResult}) {
  const [page,setPage]=useState<TextPreviewPage>(preview.page!);
  const [pretty,setPretty]=useState(false),[loading,setLoading]=useState(false),[error,setError]=useState('');
  const [top,setTop]=useState(0),[height,setHeight]=useState(500);
  const root=useRef<HTMLDivElement>(null),active=useRef(true);
  useLayoutEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
  const structured=preview.format==='json'||preview.format==='jsonl';
  const parsed=useMemo(()=>{
    if(!structured)return {};
    try {
      if(preview.format==='jsonl') {
        const lines=page.text.split('\n');
        for(let index=0;index<lines.length;index++)if(lines[index].trim())try{JSON.parse(lines[index]);}catch{throw Error(`${page.firstLine+index}행의 JSON 문법을 확인해 주세요.`);}
        return {};
      }
      return {formatted:prettyJson(page.text)};
    }catch(error){return {error:error instanceof Error?error.message:String(error)};}
  },[page.text,page.firstLine,preview.format,structured]);
  const text=pretty&&parsed.formatted!==undefined?parsed.formatted:page.text;
  const lines=useMemo(()=>{const result=text?text.split('\n'):[];if(result.at(-1)===''&&text.endsWith('\n'))result.pop();return result;},[text]);
  const start=Math.max(0,Math.floor(top/ROW)-10),end=Math.min(lines.length,Math.ceil((top+height)/ROW)+10);
  const highlighted=useMemo(()=>new Map<string,string>(),[text,preview.language]);
  const highlight=(line:string)=>{
    if(!preview.language||line.length>8000||!hljs.getLanguage(preview.language))return undefined;
    if(!highlighted.has(line))highlighted.set(line,hljs.highlight(line,{language:preview.language,ignoreIllegals:true}).value);
    return highlighted.get(line);
  };
  useLayoutEffect(()=>{
    if(!root.current)return;
    const update=()=>setHeight(root.current!.clientHeight);
    update();if(preview.format==='log'){root.current.scrollTop=root.current.scrollHeight;setTop(root.current.scrollTop);}
    const observer=new ResizeObserver(update);observer.observe(root.current);return()=>observer.disconnect();
  },[]);
  const earlier=async()=>{
    if(loading||!page.before)return;
    setLoading(true);setError('');
    const oldHeight=root.current?.scrollHeight??0;
    try {
      const response=await fetch('/api/preview/text',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:preview.url.split('/')[2],before:page.before})});
      const previous=await response.json();if(!response.ok)throw Error(previous.error??`HTTP ${response.status}`);
      if(!active.current)return;
      const next=previous as TextPreviewPage;
      setPage({...next,text:next.text+page.text});
      requestAnimationFrame(()=>{if(active.current&&root.current){root.current.scrollTop+=root.current.scrollHeight-oldHeight;setTop(root.current.scrollTop);}});
    }catch(error){if(active.current)setError(error instanceof Error?error.message:String(error));}
    finally{if(active.current)setLoading(false);}
  };
  return <div className="text-file-preview">
    <div className="text-file-tools">
      {preview.format==='json'&&<><button type="button" className="btn" aria-pressed={!pretty} onClick={()=>{setPretty(false);if(root.current)root.current.scrollTop=0;setTop(0);}}>원문</button>
        <button type="button" className="btn" aria-pressed={pretty} disabled={!!parsed.error} onClick={()=>{setPretty(true);if(root.current)root.current.scrollTop=0;setTop(0);}}>정돈 보기</button></>}
      <span className="muted small">{pretty?'정돈한 보기의 행 번호':`원본 ${page.firstLine.toLocaleString()}–${Math.max(page.firstLine,page.firstLine+lines.length-1).toLocaleString()}행 · 전체 ${page.totalLines.toLocaleString()}행`}</span>
      {page.before>0&&<button type="button" className="btn" disabled={loading} onClick={()=>{void earlier();}}>{loading?'앞부분을 불러오는 중…':'앞부분 더 읽기'}</button>}
    </div>
    {page.partialFirstLine&&<p className="muted small">첫 행이 길어 뒷부분부터 표시합니다. 앞부분을 더 읽으면 이어집니다.</p>}
    {parsed.error&&<p className="error" role="status">문법 오류: {parsed.error} 원문을 표시합니다.</p>}
    {error&&<p className="error" role="alert">{error}</p>}
    <div ref={root} className="text-file-scroll" role="region" aria-label="파일 원문" tabIndex={0} onScroll={event=>setTop(event.currentTarget.scrollTop)}>
      <div className="text-file-lines" style={{height:Math.max(ROW,lines.length*ROW)}}>
        <div style={{position:'absolute',top:start*ROW,minWidth:'100%'}}>
          {lines.slice(start,end).map((line,index)=>{const number=(pretty?1:page.firstLine)+start+index,html=highlight(line);return <div className="text-file-line" key={number} data-line={number}>
            <span className="text-file-number" aria-hidden="true">{number}</span>{html===undefined?<code>{line||' '}</code>:<code dangerouslySetInnerHTML={{__html:html||' '}}/>}
          </div>;})}
        </div>
      </div>
    </div>
  </div>;
}
