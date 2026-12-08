import { useEffect, useRef, useState } from 'react';

const release=(url:string)=>fetch('/api/preview',{method:'DELETE',headers:{'content-type':'application/json'},
  body:JSON.stringify({id:url.split('/')[2]}),keepalive:true}).catch(()=>{});

/** Explicitly trusted document code runs in an opaque-origin frame, never in the app. */
export function InteractiveDocument({ id, version, title, taskId, href, onChanged, onFailure }: {
  id: string; version: string; title: string; taskId:string; href:string; onChanged: () => void; onFailure: (message: string) => void;
}) {
  const ref=useRef<HTMLDivElement>(null);
  const [url,setUrl]=useState('');
  const [visible,setVisible]=useState(false);
  useEffect(()=>{
    const el=ref.current;if(!el)return;
    let within=typeof IntersectionObserver==='undefined';
    const changed=()=>setVisible(within&&!document.hidden);
    const observer=typeof IntersectionObserver==='undefined'?undefined
      :new IntersectionObserver(([entry])=>{within=!!entry?.isIntersecting;changed();});
    observer?.observe(el);document.addEventListener('visibilitychange',changed);changed();
    return()=>{observer?.disconnect();document.removeEventListener('visibilitychange',changed);};
  },[]);
  useEffect(()=>{
    setUrl('');if(!visible)return;
    const controller=new AbortController();let active='',timer:ReturnType<typeof setInterval>|undefined,pending=false;
    const fail=(error:unknown)=>{if(!controller.signal.aborted)onFailure(error instanceof Error?error.message:String(error));};
    const run=async()=>{
      const response=await fetch('/api/preview/interactive',{method:'POST',signal:controller.signal,
        headers:{'content-type':'application/json'},body:JSON.stringify({id,version})});
      const data=await response.json();
      if(controller.signal.aborted){if(response.ok&&typeof data.url==='string')void release(data.url);return;}
      if(response.status===409){onChanged();return;}
      if(!response.ok)throw new Error(data.error??'JS 미리보기를 열지 못했습니다.');
      if(typeof data.url!=='string'||!/^\/_preview\/[\w-]+\/[^/]+$/.test(data.url))throw new Error('잘못된 문서 주소입니다.');
      active=data.url;setUrl(active);
      timer=setInterval(()=>{
        if(pending||controller.signal.aborted)return;
        pending=true;
        void fetch('/api/preview',{method:'PUT',signal:controller.signal,headers:{'content-type':'application/json'},
          body:JSON.stringify({id:active.split('/')[2]})})
          .then(r=>{if(!r.ok)throw new Error('JS 미리보기 권한이 만료되었습니다. 다시 열어 주세요.');})
          .catch(fail).finally(()=>{pending=false;});
      },30_000);
    };
    void run().catch(fail);
    return()=>{controller.abort();clearInterval(timer);if(active)void release(active);};
  },[id,version,visible,onChanged,onFailure]);
  return <div ref={ref} className="document-interactive">
    {visible&&url?<iframe data-selection-task={taskId} data-selection-source={href} title={title} src={url} sandbox="allow-scripts" referrerPolicy="no-referrer" className="document-frame"/>
      :<div className="document-frame">{visible&&<p role="status">JS 미리보기를 여는 중…</p>}</div>}
  </div>;
}
