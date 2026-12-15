import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CodeActions, quoteLines } from './CodeActions.tsx';
import { messageLink } from './messageLinks.ts';
import type { CodeSendResult } from './codeSend.ts';
import { writeClipboardText as copyText } from './clipboard.ts';
import { markdownSelectionText } from './markdownSelection.ts';
import './code-panel.css';
import './selection-actions.css';

type Pick={taskId:string;text:string;source:string;quote:string;x:number;y:number;key:number;copyText?:string};
const element=(node:Node|null)=>node instanceof Element?node:node?.parentElement;
export function SelectionActions({canSelect,title,onQuote,onSend}:{canSelect:(task:string)=>boolean;title:(task:string)=>string;onQuote:(task:string,text:string)=>void;onSend:(task:string,text:string)=>Promise<CodeSendResult|undefined>}) {
  const [pick,setPick]=useState<Pick>();const [visible,setVisible]=useState(false);const root=useRef<HTMLDivElement>(null),generation=useRef(0);
  const pointerPosition=useRef<{x:number;y:number}|undefined>(undefined);
  const [position,setPosition]=useState<{key:number;left:number;top:number;maxHeight:number}>();
  const latest=useRef({canSelect,title});latest.current={canSelect,title};
  useEffect(()=>{
    let alive=true;
    const capture=async(text:string,taskId:string,source:string,x:number,y:number,eventId?:number,fromPointer=false,copyText?:string)=>{
      const key=++generation.current;
      if(!text.trim()||text.length>100_000||!latest.current.canSelect(taskId))return;
      if(eventId!==undefined){try{source=await messageLink(taskId,eventId);}catch{source='메시지 '+eventId+' · '+latest.current.title(taskId);}}
      if(!alive||key!==generation.current||!latest.current.canSelect(taskId))return;
      // A code fence keeps quoted tags from becoming new execution instructions.
      const quoted=quoteLines(text.split(/\r\n?|\n/),line=>line).join('\n');
      const fence='`'.repeat(Math.max(3,...Array.from(quoted.matchAll(/`+/g),m=>m[0].length+1)));
      if(fromPointer&&pointerPosition.current)({x,y}=pointerPosition.current);
      setVisible(true);setPick({taskId,text,source,quote:fence+'text\n'+quoted+'\n'+fence,x,y,key,copyText});
    };
    const select=(point?:{x:number;y:number})=>{
      const selection=getSelection();if(!selection||selection.isCollapsed)return;
      const first=element(selection.anchorNode),last=element(selection.focusNode),container=first?.closest<HTMLElement>('[data-selection-task]');
      if(!first||!container||last?.closest('[data-selection-task]')!==container||first?.closest('input,textarea,[contenteditable=true]'))return;
      const body=first.closest('.body,.textLayer');if(!body||!body.contains(selection.focusNode))return;
      const rect=selection.getRangeAt(0).getBoundingClientRect();
      const page=first.closest<HTMLElement>('[data-pdf-page]')?.dataset.pdfPage;
      void capture(selection.toString(),container.dataset.selectionTask!,container.dataset.selectionSource+(page?' · '+page+'쪽':''),point?.x??rect.left,point?.y??rect.bottom,container.dataset.selectionEvent?Number(container.dataset.selectionEvent):undefined,!!point,markdownSelectionText(selection));
    };
    const trackPointer=(e:PointerEvent)=>{pointerPosition.current={x:e.clientX,y:e.clientY};};
    const pointer=(e:PointerEvent)=>{trackPointer(e);if(e.button===0&&e.target instanceof Element&&e.target.closest('[data-selection-task]')&&e.target.closest('.body,.textLayer')&&!e.target.closest('button,input,textarea,select,[contenteditable=true]'))select(pointerPosition.current);};
    const keyboard=(e:KeyboardEvent)=>{if(e.shiftKey&&['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key))select();};
    const frame=(e:MessageEvent)=>{
      const data=e.data;if(!data||!['desk-document-selection','desk-document-selection-clear'].includes(data.type))return;
      const iframe=[...document.querySelectorAll<HTMLIFrameElement>('iframe[data-selection-task]')].find(frame=>frame.contentWindow===e.source);
      if(!iframe)return;
      if(data.type==='desk-document-selection-clear'){generation.current++;setVisible(false);return;}
      if(typeof data.text!=='string'||!Number.isFinite(data.x)||!Number.isFinite(data.y))return;
      const box=iframe.getBoundingClientRect();if(box.bottom<=0||box.top>=innerHeight||box.right<=0||box.left>=innerWidth)return;
      void capture(data.text,iframe.dataset.selectionTask!,iframe.dataset.selectionSource??'',box.left+Math.max(0,Math.min(box.width,data.x)),box.top+Math.max(0,Math.min(box.height,data.y)));
    };
    const cancelPending=()=>{generation.current++;};
    const cancelKey=(e:KeyboardEvent)=>{if(e.key==='Escape')cancelPending();};
    document.addEventListener('pointermove',trackPointer);document.addEventListener('keydown',cancelKey);document.addEventListener('pointerdown',cancelPending);document.addEventListener('pointerup',pointer);document.addEventListener('keyup',keyboard);window.addEventListener('message',frame);
    return()=>{alive=false;generation.current++;document.removeEventListener('pointermove',trackPointer);document.removeEventListener('keydown',cancelKey);document.removeEventListener('pointerdown',cancelPending);document.removeEventListener('pointerup',pointer);document.removeEventListener('keyup',keyboard);window.removeEventListener('message',frame);};
  },[]);
  useEffect(()=>{
    if(!pick||!visible)return;
    const close=(e:Event)=>{
      const target=e.target instanceof Element?e.target:undefined;
      if(target?.closest('.selection-actions,.template-picker,.template-options,[role=dialog],dialog,.overlay')||target?.closest('.menu')?.querySelector('.template-options'))return;
      generation.current++;setVisible(false);
    };
    const key=(e:KeyboardEvent)=>{if(!e.defaultPrevented&&e.key==='Escape'&&!document.querySelector('[role=dialog],dialog[open],.template-options')){e.preventDefault();e.stopPropagation();generation.current++;setVisible(false);}};
    document.addEventListener('pointerdown',close);window.addEventListener('resize',close);document.addEventListener('scroll',close,true);document.addEventListener('keydown',key);
    return()=>{document.removeEventListener('pointerdown',close);window.removeEventListener('resize',close);document.removeEventListener('scroll',close,true);document.removeEventListener('keydown',key);};
  },[pick?.key,visible]);
  useLayoutEffect(()=>{
    const node=root.current;if(!node||!pick||!visible)return;
    const place=()=>{
      const edge=8,gap=12,y=Math.max(0,Math.min(pick.y,innerHeight));
      const below=Math.max(0,innerHeight-y-gap-edge),above=Math.max(0,y-gap-edge);
      const height=node.scrollHeight+node.offsetHeight-node.clientHeight;
      const down=height<=below||below>=above,maxHeight=down?below:above;
      const top=down?y+gap:y-gap-Math.min(height,maxHeight);
      const left=Math.max(edge,Math.min(pick.x,innerWidth-node.getBoundingClientRect().width-edge));
      const next={key:pick.key,left,top,maxHeight};
      setPosition(old=>old&&Object.keys(next).every(k=>old[k as keyof typeof next]===next[k as keyof typeof next])?old:next);
    };
    place();
    const observer=new ResizeObserver(place);observer.observe(node);if(node.firstElementChild)observer.observe(node.firstElementChild);
    return()=>observer.disconnect();
  },[pick?.key,visible]);
  if(!pick||!canSelect(pick.taskId))return null;
  const placed=position?.key===pick.key?position:undefined;
  return createPortal(<div className={visible?"selection-actions":"selection-actions-hidden"} ref={root} style={{left:placed?.left??0,top:placed?.top??0,maxHeight:placed?.maxHeight,visibility:placed?'visible':'hidden'}}>
    <CodeActions key={pick.taskId} taskId={pick.taskId} quote={visible?pick.quote:undefined} source={pick.source} anchor={pick.key} count={pick.text.split('\n').length} range={title(pick.taskId)} compact
      onQuote={text=>{onQuote(pick.taskId,text);setVisible(false);}} onSend={text=>onSend(pick.taskId,text)} onCopy={control=>copyText(pick.copyText??pick.text,control)} onClear={()=>setVisible(false)}/>
  </div>,document.body);
}
