import {previewFormat} from '../../shared/file-preview.ts';
import {useEffect,useMemo,useRef,useState,type MouseEvent,type ReactNode} from 'react';
import {WrapText} from 'lucide-react';
import {CodeFileDivider} from './CodeFileDivider.tsx';
import {setDiffWrap,useDiffWrap} from './diffWrap.ts';
import {parsePrDiff} from './prDiff.ts';

export function PrDiffView({text,onRender,onFileMenu}:{text:string;onFileMenu?:(event:MouseEvent<HTMLElement>,path:string)=>void;onRender?:(path:string,signal:AbortSignal)=>Promise<void>}){
 const files=useMemo(()=>{
  const occurrences=new Map<string,number>();
  return parsePrDiff(text).map(file=>{
   const occurrence=occurrences.get(file.path)??0;
   occurrences.set(file.path,occurrence+1);
   return {...file,id:JSON.stringify([file.path,occurrence])};
  });
 },[text]);
 const [selected,setSelected]=useState<string>();
 const [rendering,setRendering]=useState(false),[error,setError]=useState('');
 const wrap=useDiffWrap();
 const file=files.find(entry=>entry.id===selected)??files[0];
 const pending=useRef<AbortController|undefined>(undefined);
 useEffect(()=>{setRendering(false);setError('');return()=>pending.current?.abort();},[file?.id,text,onRender]);
 if(selected!==file?.id)setSelected(file?.id);
 if(!file)return <pre aria-label="PR 변경 내용" className="code-pr-diff">{text||'표시할 변경이 없습니다.'}</pre>;
 return <div className="code-main" aria-label="PR 변경 내용">
  <nav className="code-files" aria-label="PR 변경 파일">{files.map(entry=><button type="button" className="code-file" key={entry.id} aria-pressed={entry===file} title={entry.path} onClick={()=>setSelected(entry.id)} onContextMenu={event=>onFileMenu?.(event,entry.path)}>
   <span className="code-file-name">{entry.path}</span><span className="code-count">+{entry.additions} −{entry.deletions}</span>
  </button>)}</nav>
  <CodeFileDivider/>
  <section className="code-view">
   <header className="code-file-head"><span className="code-file-name" title={file.path}>{file.path}</span>{(previewFormat(file.path)||file.binary)&&<button type="button" aria-label="PR 파일 렌더링" disabled={!previewFormat(file.path)||!onRender||rendering} onClick={()=>{pending.current?.abort();const controller=new AbortController();pending.current=controller;setError('');setRendering(true);void onRender?.(file.path,controller.signal).catch(e=>{if(!controller.signal.aborted)setError(e.message);}).finally(()=>{if(!controller.signal.aborted)setRendering(false);});}}>렌더링</button>}<button type="button" className="icon" aria-label="긴 줄 접기" title="긴 줄 접기" aria-pressed={wrap} onClick={()=>setDiffWrap(!wrap)}><WrapText size={16}/></button></header>
   {error&&<p role="alert">{error}</p>}
   {file.binary?<p>텍스트로 표시할 수 없는 파일입니다.{!previewFormat(file.path)&&' 렌더링을 지원하지 않는 파일 형식입니다.'}</p>:<PrDiffRows key={file.id+':'+text} rows={file.rows} wrap={wrap}/>}
  </section>
 </div>;
}
export function PrDiffRows({rows,wrap,label='선택한 PR 파일 변경 내용',show}:{rows:ReturnType<typeof parsePrDiff>[number]['rows'];wrap:boolean;label?:string;show?:(text:string)=>ReactNode}){
 const [limit,setLimit]=useState(300);
 return <div className={wrap?'code-diff wrap':'code-diff'} tabIndex={0} aria-label={label}>
  {rows.slice(0,limit).map((row,index)=><div className={'code-line '+row.kind} key={index}><span className="code-number">{row.old}</span><span className="code-number">{row.next}</span><span className="code-sign">{row.kind==='add'?'+':row.kind==='delete'?'−':''}</span><code>{show?show(row.text):row.text}</code></div>)}
  {rows.length===0&&<p>표시할 텍스트 변경이 없습니다.</p>}
  {rows.length>limit&&<button className="code-more" onClick={()=>setLimit(limit+300)}>다음 300줄 보기 ({rows.length-limit}줄 남음)</button>}
 </div>;
}
