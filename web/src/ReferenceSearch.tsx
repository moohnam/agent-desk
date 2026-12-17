import {useEffect,useLayoutEffect,useRef,useState,type RefObject} from 'react';
import {ChevronUp,ChevronDown,X} from 'lucide-react';
import {scanPins,showRange,type Hit} from './referenceFind.ts';

export function ReferenceSearch({feed,query,change,close}:{
  feed:RefObject<HTMLDivElement|null>;query:string;change:(text:string)=>void;close:()=>void;
}){
  const [results,setResults]=useState<{hits:Hit[];partial:boolean}|null>(null);
  const [index,setIndex]=useState(0),[error,setError]=useState('');
  const [revision,refresh]=useState(0);
  const term=query.trim(), count=results?.hits.length??0;
  const move=(by:number)=>{if(count)setIndex(i=>(i+by+count)%count);};
  const input=useRef<HTMLInputElement>(null);
  useLayoutEffect(()=>{
    input.current?.focus();
    const root=feed.current!;
    const invalidate=()=>refresh(n=>n+1);
    const observer=new MutationObserver(records=>{
      if(records.some(r=>!(r.target instanceof Element?r.target:r.target.parentElement)?.closest('[data-find-source],.pdf-preview,.text-file-preview,.reference-tools')))invalidate();
    });
    observer.observe(root,{childList:true,subtree:true,characterData:true});
    root.addEventListener('pin-source',invalidate);
    root.addEventListener('load',invalidate,true);
    return ()=>{observer.disconnect();root.removeEventListener('pin-source',invalidate);root.removeEventListener('load',invalidate,true);};
  },[feed]);
  useLayoutEffect(()=>{
    setResults(null);setError('');
    if(!term)return;
    const controller=new AbortController(), hits:Hit[]=[];
    const timer=setTimeout(async()=>{
      const pattern=new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'giu');
      const partial=await scanPins(feed.current!,{pattern,signal:controller.signal,add:hit=>{
        if(hits.length>=2000)return false;
        hits.push(hit);return true;
      }});
      if(controller.signal.aborted)return;
      const ranges=hits.filter(h=>h instanceof Range);
      if(CSS.highlights)CSS.highlights.set('pin-match',new Highlight(...ranges));
      setIndex(0);setResults({hits,partial});
    },120);
    return ()=>{controller.abort();clearTimeout(timer);CSS.highlights?.delete('pin-match');};
  },[term,revision,feed]);
  useEffect(()=>{
    const hit=results?.hits[index];
    if(!hit)return;
    const c=new AbortController();
    setError('');
    void (async()=>{
      const range=hit instanceof Range?hit:await hit(c.signal);
      if(range && !c.signal.aborted)showRange(range,feed.current!);
    })().catch(()=>{if(!c.signal.aborted)setError('결과 위치를 표시하지 못했습니다.');});
    return ()=>{c.abort();CSS.highlights?.delete('pin-current');};
  },[results,index,feed]);
  return <div className="pin-find" role="search">
    <input ref={input} aria-label="고정한 글과 문서 검색" placeholder="고정한 글과 문서 검색" value={query}
      onChange={e=>change(e.target.value)} onKeyDown={e=>{
        if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();move(e.shiftKey?-1:1);}
      }}/>
    <span role="status">{!term?'':!results?'찾는 중…':count? `${index+1}/${count}${count===2000?'+':''}`:'결과 없음'}</span>
    <button className="icon-btn" aria-label="이전 검색 결과" disabled={!count} onClick={()=>move(-1)}><ChevronUp/></button>
    <button className="icon-btn" aria-label="다음 검색 결과" disabled={!count} onClick={()=>move(1)}><ChevronDown/></button>
    <button className="icon-btn" aria-label="고정창 검색 닫기" onClick={close}><X/></button>
    {(error||results?.partial)&&<small>{error||'일부 항목은 검색할 수 없습니다.'}</small>}
  </div>;
}
