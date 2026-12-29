import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CodeActions, quoteLines } from './CodeActions.tsx';
import { SharedCodeActions } from './SharedCodeActions.tsx';
import type { TaskView } from './types.ts';
import { messageLink } from './messageLinks.ts';
import type { CodeSendResult } from './codeSend.ts';
import { writeClipboardText as copyText } from './clipboard.ts';
import { markdownSelectionText } from './markdownSelection.ts';
import './code-panel.css';
import { SelectionPopup } from './SelectionPopup.tsx';

type Pick={taskId:string;text:string;source:string;quote:string;x:number;y:number;key:number;copyText?:string};
const element=(node:Node|null)=>node instanceof Element?node:node?.parentElement;
/** The lines of a file the selection covers, where the file is shown by lines. */
function lines(range:Range) {
  const row=(node:Node)=>element(node)?.closest<HTMLElement>('[data-diff-row]')?.dataset.diffRow;
  const first=row(range.startContainer),last=row(range.endContainer);
  if(first===undefined||last===undefined)return '';
  const from=Number(first)+1,to=Number(last)+(range.endOffset||first===last?1:0);
  return ` · ${from===to?from:from+'-'+to}행`;
}
export function SelectionActions({canSelect,title,shared,onQuote,onWrite,onNotice,onSend}:{/** The task, when it is a shared thread. */ shared:(task:string)=>TaskView|undefined;/** What a shared thread sends only from its reply box. */ onWrite:(task:string,text:string)=>void;onNotice:(message:string)=>void;canSelect:(task:string)=>boolean;title:(task:string)=>string;onQuote:(task:string,text:string)=>void;onSend:(task:string,text:string)=>Promise<CodeSendResult|undefined>}) {
  const [pick,setPick]=useState<Pick>();const [visible,setVisible]=useState(false);const generation=useRef(0);
  const pointerPosition=useRef<{x:number;y:number}|undefined>(undefined);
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
      const body=first.closest('.body,.textLayer,.code-diff');if(!body||!body.contains(selection.focusNode))return;
      const rect=selection.getRangeAt(0).getBoundingClientRect();
      const page=first.closest<HTMLElement>('[data-pdf-page]')?.dataset.pdfPage;
      void capture(selection.toString(),container.dataset.selectionTask!,container.dataset.selectionSource+(page?' · '+page+'쪽':'')+lines(selection.getRangeAt(0)),point?.x??rect.left,point?.y??rect.bottom,container.dataset.selectionEvent?Number(container.dataset.selectionEvent):undefined,!!point,markdownSelectionText(selection));
    };
    const trackPointer=(e:PointerEvent)=>{pointerPosition.current={x:e.clientX,y:e.clientY};};
    const pointer=(e:PointerEvent)=>{trackPointer(e);if(e.button===0&&e.target instanceof Element&&e.target.closest('[data-selection-task]')&&e.target.closest('.body,.textLayer,.code-diff')&&!e.target.closest('button,input,textarea,select,[contenteditable=true]'))select(pointerPosition.current);};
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
  if(!pick||!canSelect(pick.taskId))return null;
  const task=shared(pick.taskId);
  const actions={quote:visible?pick.quote:undefined,source:pick.source,anchor:pick.key,count:pick.text.split('\n').length,range:title(pick.taskId),compact:true,
    onQuote:(text:string)=>{onQuote(pick.taskId,text);setVisible(false);},onCopy:(control:HTMLElement)=>copyText(pick.copyText??pick.text,control),onClear:()=>setVisible(false)};
  return createPortal(<SelectionPopup point={visible?pick:undefined}>
    {task?<SharedCodeActions key={pick.taskId} {...actions} task={task} onNotice={onNotice} onWrite={text=>{onWrite(pick.taskId,text);setVisible(false);}}/>
      :<CodeActions key={pick.taskId} {...actions} taskId={pick.taskId} onSend={text=>onSend(pick.taskId,text)}/>}
  </SelectionPopup>,document.body);
}
