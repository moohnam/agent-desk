import { useFindSource, mountedMatch } from './referenceFind.ts';
import { Select } from './Select.tsx';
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

function searchPattern(query: string) {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
}

function highlightPage(layer: HTMLElement, text: string, query: string) {
  for (const mark of layer.querySelectorAll('mark.pdf-search-match')) mark.replaceWith(mark.textContent ?? '');
  if (!query) return;

  // PDF.js emits a positioned span for each text item and a br for each hasEOL.
  // Walk both in extraction order so a word can cross font or style boundaries.
  const matches = text.matchAll(searchPattern(query));
  let match = matches.next().value;
  let offset = 0;
  for (const item of layer.querySelectorAll('span[role="presentation"], br')) {
    if (!match) break;
    if (item.tagName === 'BR') { offset++; continue; }
    const value = item.textContent ?? '';
    const end = offset + value.length;
    if (match.index >= end) { offset = end; continue; }
    const parts = document.createDocumentFragment();
    let cursor = 0;
    while (match && match.index < end) {
      const start = Math.max(0, match.index - offset);
      const stop = Math.min(value.length, match.index + match[0].length - offset);
      const mark = document.createElement('mark');
      mark.className = 'pdf-search-match';
      mark.textContent = value.slice(start, stop);
      parts.append(value.slice(cursor, start), mark);
      cursor = stop;
      if (match.index + match[0].length > end) break;
      match = matches.next().value;
    }
    if (parts.hasChildNodes()) item.replaceChildren(parts, value.slice(cursor));
    offset = end;
  }
}

function revealMatch(layer: HTMLElement, scroll: HTMLElement) {
  const first = layer.querySelector('.pdf-search-match');
  if (!first) return;
  const box = first.getBoundingClientRect(), viewport = scroll.getBoundingClientRect();
  // Scroll only this PDF, preserving the position of the other pinned cards.
  if (box.top < viewport.top || box.bottom > viewport.top + scroll.clientHeight)
    scroll.scrollTop += box.top - viewport.top - (scroll.clientHeight - box.height) / 2;
  if (box.left < viewport.left || box.right > viewport.left + scroll.clientWidth)
    scroll.scrollLeft += box.left - viewport.left - (scroll.clientWidth - box.width) / 2;
}

export default function PdfPreview({url,onNotice}:{url:string;onNotice:(message:string)=>void}) {
  const [pdf,setPdf]=useState<PDFDocumentProxy|null>(null),[page,setPage]=useState(1),[zoom,setZoom]=useState(1);
  const [error,setError]=useState(''),[busy,setBusy]=useState(true),[pageText,setPageText]=useState('');
  const [query,setQuery]=useState(''),[matches,setMatches]=useState<number[]>([]),[searching,setSearching]=useState(false);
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
    const target=canvas.current,container=layer.current;delete container.dataset.rendered;container.replaceChildren();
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
      if(alive){container.dataset.rendered=String(page);setBusy(false);scroll.current?.scrollTo(0,0);}
    })().catch(reason=>{if(alive){setBusy(false);setError(reason instanceof Error?reason.message:'PDF 페이지를 표시하지 못했습니다.');}});
    return()=>{alive=false;render?.cancel();textLayer?.cancel();};
  },[pdf,page,zoom]);
  useEffect(()=>{
    if(!pdf)return;
    const needle=query.trim();let alive=true;
    if(!needle){setMatches([]);setSearching(false);return;}
    setSearching(true);setMatches([]);
    const timer=setTimeout(()=>{
      void (async()=>{
        const found:number[]=[],pattern=searchPattern(needle);
        for(let number=1;number<=pdf.numPages&&alive;number++){
          let text=textCache.current.get(number);
          if(text===undefined){text=textOf(await (await pdf.getPage(number)).getTextContent());textCache.current.set(number,text);}
          if(text.search(pattern)!==-1)found.push(number);
        }
        if(alive){setMatches(found);setSearching(false);if(found.length)setPage(found[0]);}
      })().catch(reason=>{if(alive){setSearching(false);setError(reason instanceof Error?reason.message:'PDF를 검색하지 못했습니다.');}});
    },250);
    return()=>{alive=false;clearTimeout(timer);};
  },[pdf,query]);
  useEffect(()=>{
    if (busy || !layer.current || !scroll.current) return;
    const active = matches.includes(page);
    highlightPage(layer.current, pageText, active ? query.trim() : '');
    if (active) revealMatch(layer.current, scroll.current);
  },[query,matches,page,pageText,busy]);
  const match = matches.indexOf(page);
  const nextMatch=(direction:1|-1)=>{
    const target = direction === 1
      ? matches.find(number => number > page) ?? matches[0]
      : matches.findLast(number => number < page) ?? matches[matches.length-1];
    if (target === undefined) return;
    if (page===target && layer.current && scroll.current) revealMatch(layer.current,scroll.current);
    setPage(target);
  };
  useFindSource(scroll,async({pattern,signal,add})=>{
    if(!pdf)throw Error('PDF 로딩 중');
    for(let number=1;number<=pdf.numPages&&!signal.aborted;number++){
      let text=textCache.current.get(number);
      if(text===undefined){
        text=textOf(await (await pdf.getPage(number)).getTextContent());
        if(signal.aborted)return;
        textCache.current.set(number,text);
      }
      let n=0;
      for(const _ of text.matchAll(pattern)){
        const occurrence=n++;
        if(!add(async active=>{
          setPage(number);
          return mountedMatch(()=>layer.current?.dataset.rendered===String(number)?layer.current:null,pattern,occurrence,active);
        }))return;
      }
    }
  },[pdf]);
  return <div className="pdf-preview">
    <div className="media-preview-tools" role="group" aria-label="PDF 페이지와 확대">
      <button className="btn" disabled={!pdf||page===1} onClick={()=>setPage(value=>value-1)} aria-label="PDF 이전 페이지">이전</button>
      <label>페이지 <input aria-label="PDF 페이지" type="number" min={1} max={pdf?.numPages??1} value={page} onChange={event=>{const n=Number(event.target.value);if(pdf&&Number.isInteger(n)&&n>=1&&n<=pdf.numPages)setPage(n);}}/></label><span>/ {pdf?.numPages??'…'}</span>
      <button className="btn" disabled={!pdf||page===pdf.numPages} onClick={()=>setPage(value=>value+1)} aria-label="PDF 다음 페이지">다음</button>
      <label>확대 <Select aria-label="PDF 확대" value={zoom} onChange={event=>setZoom(Number(event.target.value))}>{[0.5,0.75,1,1.25,1.5,2,3].map(value=><option key={value} value={value}>{value*100}%</option>)}</Select></label>
      <CopyButton disabled={busy || !pageText.trim()} text={pageText} label="PDF 현재 페이지 텍스트 복사" onNotice={onNotice}/>
    </div>
    <div className="media-preview-tools" role="search" aria-label="PDF 텍스트 검색">
      <input type="search" aria-label="PDF 검색어" placeholder="PDF 텍스트 검색" value={query} onChange={event=>setQuery(event.target.value)}/>
      <button className="btn" disabled={!matches.length} onClick={()=>nextMatch(-1)} aria-label="PDF 이전 검색 페이지">이전</button>
      <button className="btn" disabled={!matches.length} onClick={()=>nextMatch(1)} aria-label="PDF 다음 검색 페이지">다음</button>
      <span role="status">{searching?'검색 중…':query.trim()?match>=0?`${match+1} / ${matches.length} 페이지`:matches.length?`검색 결과가 있는 페이지 ${matches.length}개`:'검색 결과 없음':''}</span>
    </div>
    {busy&&<p className="muted" role="status">PDF 페이지를 불러오는 중…</p>}
    {error&&<p className="error" role="alert">{error}</p>}
    <div className="pdf-preview-scroll" ref={scroll}><div className="pdf-preview-page" data-pdf-page={page}><canvas ref={canvas} aria-label={`PDF ${page}페이지`}/><div ref={layer} className="textLayer"/></div></div>
  </div>;
}
