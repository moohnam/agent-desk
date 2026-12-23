import { lazy, Suspense, useEffect, useState } from 'react';
import type { ArchiveInfo } from '../../shared/library-archive.ts';
import { previewFormat } from '../../shared/file-preview.ts';
import { Modal } from './Modal.tsx';
import { ImagePreview } from './ImagePreview.tsx';
import { TablePreview } from './TablePreview.tsx';
const PdfPreview=lazy(()=>import('./PdfPreview.tsx'));

export function ArchiveDocument({item,url,onClose}:{item:ArchiveInfo;url?:string;onClose:()=>void}) {
  const endpoint=url??'/api/library/archive/'+item.id;
  return <Modal wide title={item.name} onClose={onClose}>
    <div className="small muted">보관함 #{item.id} · {item.project}#{item.seq} · {item.title} · 읽기 전용</div>
    <ArchiveBody key={endpoint+item.updated} endpoint={endpoint} name={item.name}/>
  </Modal>;
}

function ArchiveBody({endpoint,name}:{endpoint:string;name:string}){
  const [body,setBody]=useState<string>(),[error,setError]=useState('');
  const kind=previewFormat(name)?.kind;
  useEffect(()=>{
    const controller=new AbortController();
    let objectUrl='';
    void (async()=>{
      const response=await fetch(endpoint,{signal:controller.signal});
      if(!response.ok)throw new Error('보관 문서를 열지 못했습니다');
      const blob=await response.blob();
      if(controller.signal.aborted)return;
      if(kind==='image'||kind==='pdf'){
        const ext=name.toLowerCase().split('.').at(-1);
        objectUrl=URL.createObjectURL(blob.slice(0,blob.size,kind==='pdf'?'application/pdf':'image/'+(ext==='jpg'?'jpeg':ext)));
        setBody(objectUrl);
      } else {
        const text=new TextDecoder('utf-8',{fatal:true}).decode(await blob.arrayBuffer());
        if(!controller.signal.aborted)setBody(text);
      }
    })().catch(e=>{if(!controller.signal.aborted)setError(e instanceof Error?e.message:String(e));});
    return()=>{controller.abort();if(objectUrl)URL.revokeObjectURL(objectUrl);};
  },[endpoint,kind]);
  // Raw source prevents embedded links, images and scripts from contacting the original project.
  return <div className="document-card" style={{overflow:'auto',maxHeight:'72vh'}}>
    {error?<p role="alert" className="error">{error}</p>:body===undefined?<p role="status">불러오는 중…</p>:
      kind==='pdf'?<Suspense fallback="PDF 준비 중…"><PdfPreview url={body} onNotice={setError}/></Suspense>:
      kind==='image'?<ImagePreview url={body} name={name}/>:
      kind==='table'?<TablePreview text={body} separator={/\.tsv$/i.test(name)?'\t':','}/>:
      <pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{body}</pre>}
  </div>;
}
