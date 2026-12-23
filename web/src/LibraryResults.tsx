import {useEffect,useMemo,useRef,useState} from 'react';
import type {ArchiveInfo} from '../../shared/library-archive.ts';
import {ArchiveDocument} from './ArchiveDocument.tsx';
import {Modal} from './Modal.tsx';
import {SearchHead} from './Search.tsx';
import {matchesSearchText} from '../../shared/search-query.ts';

import {parseLibrarySearch,type LibraryOrigin} from './search.ts';

interface Thread extends LibraryOrigin {id:string}
interface Message {id:number;ts:string;role:string;text:string;incomplete?:boolean}
interface Results {documents:ArchiveInfo[];threads:Thread[]}
async function post(path:string,data:unknown,signal:AbortSignal){
  const res=await fetch('/api/library/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),signal});
  const body=await res.json();
  if(!res.ok)throw Error(body.error??'조회 실패');
  return body;
}

export function LibraryResults({copy,close,mode}:{copy:string;close:()=>void;mode:'archive'|'backup'}){
  const [value,setValue]=useState(''),[raw,setRaw]=useState<Results>(),[error,setError]=useState('');
  const [doc,setDoc]=useState<ArchiveInfo>(),[thread,setThread]=useState<Thread>(),[messages,setMessages]=useState<Message[]>();
  const input=useRef<HTMLInputElement>(null),list=useRef<HTMLDivElement>(null);
  const {query,matches}=useMemo(()=>parseLibrarySearch(value),[value]);
  const origins=useMemo(()=>raw?[...raw.documents,...raw.threads]:[],[raw]);
  const result=useMemo(()=>raw&&{documents:raw.documents.filter(matches),threads:raw.threads.filter(matches)},[raw,matches]);
  useEffect(()=>{input.current?.focus();},[]);
  useEffect(()=>{
    const controller=new AbortController();
    setError('');setRaw(undefined);
    if(mode==='backup'&&!copy)return;
    const timer=setTimeout(()=>{
      void post('search',{query,backup:copy},controller.signal).then((r:Results)=>{
        if(controller.signal.aborted)return;
        setRaw(r);
      }).catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    },180);
    return()=>{clearTimeout(timer);controller.abort();};
  },[query,copy,mode]);
  useEffect(()=>{
    if(!thread)return;
    const ctrl=new AbortController();
    void post('thread',{id:thread.id,backup:copy},ctrl.signal).then(r=>{if(!ctrl.signal.aborted)setMessages(r.thread.messages);})
      .catch(e=>{if(!ctrl.signal.aborted){setThread(undefined);setError(e.message);}});
    return()=>ctrl.abort();
  },[thread,copy]);
  const count=result?result.documents.length+result.threads.length:0;
  return <section className="column library-view">
    <SearchHead value={value} inputRef={input} projects={[]} tasks={[]} library={origins} count={String(count)} unknown={[]} onChange={setValue}
      onClose={close} onDone={()=>list.current?.querySelector('button')?.focus()}/>
    <div ref={list} className="feed" style={{overflowY:'auto',padding:12}}>
      {error?<p role="alert">{error}</p>:mode==='backup'&&!copy?<p>설정 → 저장 공간 → 백업에서 읽을 사본을 열어 주세요.</p>:
        !result?<p>검색 중…</p>:!count?<p className="muted">일치하는 자료가 없습니다.</p>:null}
      {copy&&<p className="muted small">{new Date(Number(copy.slice(0,13))).toLocaleString()} 백업 · 읽기 전용</p>}
      {result?.threads.map(t=><button key={t.id} className="settings-row" onClick={()=>setThread(t)}><span><strong>{t.title}</strong><small>@{t.project}#{t.seq} · 대화</small></span></button>)}
      {result?.documents.map(d=><button key={d.id} className="settings-row" onClick={()=>setDoc(d)}><span><strong>{d.name}</strong><small>@{d.project}#{d.seq} · {new Date(d.updated).toLocaleDateString()}</small></span></button>)}
    </div>
    {doc&&<ArchiveDocument item={doc} url={copy?'/api/library/archive/'+doc.id+'?backup='+encodeURIComponent(copy):undefined} onClose={()=>setDoc(undefined)}/>}
    {thread&&<Modal wide title={thread.title+' · 읽기 전용'} onClose={()=>{setThread(undefined);setMessages(undefined);}}>
      <div style={{overflow:'auto',maxHeight:'70vh'}}>{messages?.map(m=><article key={m.id} style={{padding:14,borderBottom:'1px solid var(--line)'}}>
      <strong>{m.role==='user'?'사용자':'에이전트'}</strong> <small>{new Date(m.ts).toLocaleString()} {m.incomplete?'· 작성 중 저장됨':''}</small>
      <div style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',background:query&&matchesSearchText(query,m.text)?'var(--accent-soft)':undefined}}>{m.text}</div></article>)??'불러오는 중…'}</div>
    </Modal>}
  </section>;
}
