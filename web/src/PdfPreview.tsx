import { useEffect, useRef, useState } from 'react';
import { getDocument, GlobalWorkerOptions, TextLayer, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { TextContent } from 'pdfjs-dist/types/src/display/api';
import 'pdfjs-dist/web/pdf_viewer.css';
import { CopyButton } from './CopyButton.tsx';
import { pdfCanvasSize } from './pdfCanvasSize.ts';

// Ship the matching worker and fonts with the app; never execute PDF JavaScript,
// annotations, attachments or XFA. Only a canvas and selectable text are mounted.
GlobalWorkerOptions.workerSrc=workerUrl;
const textOf=(content:TextContent)=>
  content.items.map(item=>'str' in item?item.str+('hasEOL' in item&&item.hasEOL?'\n':''):'').join('');

export default function PdfPreview({url,onNotice}:{url:string;onNotice:(message:string)=>void}) {
  const [pdf,setPdf]=useState<PDFDocumentProxy|null>(null),[page,setPage]=useState(1),[zoom,setZoom]=useState(1);
  const [error,setError]=useState(''),[busy,setBusy]=useState(true),[pageText,setPageText]=useState('');
  const [query,setQuery]=useState(''),[matches,setMatches]=useState<number[]>([]),[match,setMatch]=useState(0),[searching,setSearching]=useState(false);
  const canvas=useRef<HTMLCanvasElement>(null),layer=useRef<HTMLDivElement>(null),scroll=useRef<HTMLDivElement>(null);
  const textCache=useRef(new Map<number,string>());
  useEffect(()=>{
    let alive=true;
    const loading=getDocument({url,disableRange:true,enableXfa:false,cMapUrl:'/pdfjs/cmaps/',standardFontDataUrl:'/pdfjs/standard_fonts/',wasmUrl:'/pdfjs/wasm/',maxImageSize:32*1024*1024});
    void loading.promise.then(document=>{if(alive){setPdf(document);setError('');}},reason=>{if(alive){setError(reason instanceof Error?reason.message:'PDF를 불러오지 못했습니다.');setBusy(false);}});
    return()=>{alive=false;void loading.destroy();};
  },[url]);
  useEffect(()=>{
    if(!pdf||!canvas.current||!layer.current)return;
    let alive=true,render:RenderTask|undefined,textLayer:TextLayer|undefined;
    setBusy(true);setPageText('');setError('');
    const target=canvas.current,container=layer.current;container.replaceChildren();
    void (async()=>{
      const documentPage=await pdf.getPage(page);if(!alive)return;
      const viewport=documentPage.getViewport({scale:zoom});
      const bitmap=pdfCanvasSize(viewport.width,viewport.height,devicePixelRatio);
      // Release the previous page before combining its height with the new width.
      target.width=0;target.height=bitmap.height;target.width=bitmap.width;
      target.style.width=`${viewport.width}px`;target.style.height=`${viewport.height}px`;
      container.style.setProperty('--total-scale-factor', String(viewport.scale * viewport.userUnit));
      render=documentPage.render({canvas:target,viewport,transform:[bitmap.width/viewport.width,0,0,bitmap.height/viewport.height,0,0]});
      const content=await documentPage.getTextContent();if(!alive)return;
      const text=textOf(content);textCache.current.set(page,text);setPageText(text);
      textLayer=new TextLayer({textContentSource:content,container,viewport});
      await Promise.all([render.promise,textLayer.render()]);
      if(alive){setBusy(false);scroll.current?.scrollTo(0,0);}
    })().catch(reason=>{if(alive){setBusy(false);setError(reason instanceof Error?reason.message:'PDF 페이지를 표시하지 못했습니다.');}});
    return()=>{alive=false;render?.cancel();textLayer?.cancel();};
  },[pdf,page,zoom]);
  useEffect(()=>{
    if(!pdf)return;
    const needle=query.trim().toLocaleLowerCase();let alive=true;
    if(!needle){setMatches([]);setMatch(0);setSearching(false);return;}
    setSearching(true);setMatches([]);
    const timer=setTimeout(()=>{
      void (async()=>{
        const found:number[]=[];
        for(let number=1;number<=pdf.numPages&&alive;number++){
          let text=textCache.current.get(number);
          if(text===undefined){text=textOf(await (await pdf.getPage(number)).getTextContent());textCache.current.set(number,text);}
          if(text.toLocaleLowerCase().includes(needle))found.push(number);
        }
        if(alive){setMatches(found);setMatch(0);setSearching(false);if(found.length)setPage(found[0]);}
      })().catch(reason=>{if(alive){setSearching(false);setError(reason instanceof Error?reason.message:'PDF를 검색하지 못했습니다.');}});
    },250);
    return()=>{alive=false;clearTimeout(timer);};
  },[pdf,query]);
  useEffect(()=>{
    for(const span of layer.current?.querySelectorAll('span')??[])
      span.classList.toggle('pdf-search-match',!!query.trim()&&!!span.textContent?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  },[query,page,busy]);
  const nextMatch=(direction:number)=>{const next=(match+direction+matches.length)%matches.length;setMatch(next);setPage(matches[next]);};
  return <div className="pdf-preview">
    <div className="media-preview-tools" role="group" aria-label="PDF 페이지와 확대">
      <button className="btn" disabled={!pdf||page===1} onClick={()=>setPage(value=>value-1)} aria-label="PDF 이전 페이지">이전</button>
      <label>페이지 <input aria-label="PDF 페이지" type="number" min={1} max={pdf?.numPages??1} value={page} onChange={event=>{const n=Number(event.target.value);if(pdf&&Number.isInteger(n)&&n>=1&&n<=pdf.numPages)setPage(n);}}/></label><span>/ {pdf?.numPages??'…'}</span>
      <button className="btn" disabled={!pdf||page===pdf.numPages} onClick={()=>setPage(value=>value+1)} aria-label="PDF 다음 페이지">다음</button>
      <label>확대 <select aria-label="PDF 확대" value={zoom} onChange={event=>setZoom(Number(event.target.value))}>{[0.5,0.75,1,1.25,1.5,2,3].map(value=><option key={value} value={value}>{value*100}%</option>)}</select></label>
      <CopyButton text={pageText} label="PDF 현재 페이지 텍스트 복사" onNotice={onNotice}/>
    </div>
    <div className="media-preview-tools" role="search" aria-label="PDF 텍스트 검색">
      <input type="search" aria-label="PDF 검색어" placeholder="PDF 텍스트 검색" value={query} onChange={event=>setQuery(event.target.value)}/>
      <button className="btn" disabled={!matches.length} onClick={()=>nextMatch(-1)} aria-label="PDF 이전 검색 페이지">이전</button>
      <button className="btn" disabled={!matches.length} onClick={()=>nextMatch(1)} aria-label="PDF 다음 검색 페이지">다음</button>
      <span role="status">{searching?'검색 중…':query.trim()?matches.length?`${match+1} / ${matches.length} 페이지`:'검색 결과 없음':''}</span>
    </div>
    {busy&&<p className="muted" role="status">PDF 페이지를 불러오는 중…</p>}
    {error&&<p className="error" role="alert">{error}</p>}
    <div className="pdf-preview-scroll" ref={scroll}><div className="pdf-preview-page"><canvas ref={canvas} aria-label={`PDF ${page}페이지`}/><div ref={layer} className="textLayer"/></div></div>
  </div>;
}
