import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, FileText, Plus, Settings2 } from 'lucide-react';
import { ContextMenu } from './ContextMenu.tsx';
import type { PromptTemplate } from '../../shared/prompt-templates.ts';
import './template-picker.css';

/** Shared template selector. Selection/send state stays with the caller. */
export function TemplatePicker({items,value,loading,disabled,onChange,onAdd,onManage}:{
  items:PromptTemplate[];value:string;loading:boolean;disabled:boolean;
  onChange:(id:string)=>void;onAdd:()=>void;onManage:()=>void;
}) {
  const trigger=useRef<HTMLButtonElement>(null),menu=useRef<HTMLDivElement>(null);
  const [position,setPosition]=useState<{x:number;y:number}>();
  const close=(focus=false)=>{setPosition(undefined);if(focus)trigger.current?.focus();};
  useEffect(()=>{if(disabled||loading)setPosition(undefined);},[disabled,loading]);
  useEffect(()=>{if(position)menu.current?.focus();},[position]);
  const open=()=>{if(position){close();return;}const rect=trigger.current?.getBoundingClientRect();if(rect)setPosition({x:rect.left,y:rect.bottom+6});};
  const options=[{id:'',name:'템플릿 없이 인용',text:'선택한 내용만 담습니다.'},...items];
  return <div className="template-picker">
    <button ref={trigger} className="template-trigger" aria-label="코드 프롬프트 템플릿" aria-haspopup="menu" aria-expanded={!!position} disabled={disabled||loading}
      onClick={open} onKeyDown={e=>{if(e.key==='ArrowDown'){e.preventDefault();e.stopPropagation();open();}}}>
      <FileText size={14}/><span>{loading&&!items.length?'템플릿 불러오는 중…':options.find(item=>item.id===value)?.name??'템플릿 없이 인용'}</span><ChevronDown size={13}/>
    </button>
    <button className="template-add" aria-label="템플릿 추가" title="템플릿 추가" disabled={disabled||loading||items.length>=100} onClick={onAdd}><Plus size={16}/></button>
    {position&&createPortal(<ContextMenu {...position} label="프롬프트 템플릿" width={300} height={Math.min(360,(items.length+1)*64+50,window.innerHeight-16)} rootRef={menu} onClose={close}>
      <div className="template-options">{options.map(item=><button key={item.id} role="menuitemradio" aria-checked={item.id===value} onClick={()=>{onChange(item.id);close(true);}}>
        <span><b>{item.name}</b>{item.id===value&&<Check size={14}/>}</span><small>{item.text}</small>
      </button>)}<button role="menuitem" className="template-manage" aria-label="템플릿 관리" onClick={()=>{close();onManage();}}><Settings2 size={14}/> 템플릿 관리</button></div>
    </ContextMenu>,document.body)}
  </div>;
}
