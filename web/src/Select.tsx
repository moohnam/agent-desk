import { Children, isValidElement, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type SelectHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { ContextMenu } from './ContextMenu.tsx';
import { imeKey } from './keys.ts';
import './select.css';

type Option={value:string;label:string;description?:string;/** Said whole, before the description. */note?:string;disabled:boolean};
function optionsOf(children:ReactNode,disabled=false):Option[] {
  return Children.toArray(children).flatMap(child=>{
    if(!isValidElement<{value?:string|number;children?:ReactNode;disabled?:boolean;label?:string;'data-description'?:string;'data-note'?:string}>(child))return [];
    const p=child.props;
    if(child.type==='option')return [{value:String(p.value??textOf(p.children)),label:p.label??textOf(p.children),description:p['data-description'],note:p['data-note'],disabled:disabled||!!p.disabled}];
    return optionsOf(p.children,disabled||!!p.disabled);
  });
}
function textOf(node:ReactNode):string {return Children.toArray(node).map(child=>isValidElement<{children?:ReactNode}>(child)?textOf(child.props.children):String(child)).join('');}

type Props=SelectHTMLAttributes<HTMLSelectElement>&{notifyReselect?:boolean;onValueChange?:(value:string)=>void;searchable?:boolean;icon?:ReactNode;footer?:ReactNode;optionsClassName?:string;
  /** What picking an option does, shown instead of a value: nothing stays picked, and only a click or Enter on an option picks. */action?:string};
/** A single-value picker that forwards selections through onChange or onValueChange. */
export function Select({children,className='',autoFocus,id,searchable,icon,footer,optionsClassName='',onValueChange,notifyReselect,action,...props}:Props) {
  const generated=useId(),listId=generated+'-list',valueId=generated+'-value';
  const typed=useRef({text:'',time:0});
  const native=useRef<HTMLSelectElement>(null),trigger=useRef<HTMLButtonElement>(null),menu=useRef<HTMLDivElement>(null),search=useRef<HTMLInputElement>(null);
  const [position,setPosition]=useState<{x:number;y:number;width:number;portal:HTMLElement;search:boolean}>();
  const [height,setHeight]=useState<number>();
  const [query,setQuery]=useState(''),[at,setAt]=useState(''),[label,setLabel]=useState('');
  const options=optionsOf(children),selected=action!==undefined?'':String(props.value??props.defaultValue??options[0]?.value??'');
  const indexes=new Map(options.map((option,index)=>[option,index]));
  const canSearch=position?.search??(searchable??options.length>8);
  const found=options.filter(o=>(o.label+' '+(o.description??'')).normalize('NFC').toLocaleLowerCase().includes(query.normalize('NFC').toLocaleLowerCase()));
  const enabled=found.filter(o=>!o.disabled);
  const active=enabled.find(o=>o.value===at)??enabled[0];
  const close=(focus=false)=>{setPosition(undefined);if(focus)trigger.current?.focus({preventScroll:true});};
  useLayoutEffect(()=>{
    const owner=trigger.current?.closest('label')??(id?document.querySelector(`label[for="${CSS.escape(id)}"]`):null);
    const copy=owner?.cloneNode(true) as HTMLElement|undefined;copy?.querySelectorAll('button,select,input,textarea').forEach(el=>el.remove());
    setLabel(props['aria-label']??copy?.textContent?.trim()??'선택');
  },[id,props['aria-label'],children]);
  useLayoutEffect(()=>{if(position&&native.current?.matches(':disabled'))close();});
  // Names and descriptions wrap, so the rows themselves tell the height. A guess that is too low
  // opens the list scrolled, with its first choices under the search box.
  useLayoutEffect(()=>{const list=menu.current;if(position&&list&&!query)setHeight(list.scrollHeight+list.offsetHeight-list.clientHeight);},[position,query,options.length]);
  useLayoutEffect(()=>{if(position)(search.current??menu.current?.querySelector<HTMLElement>('[role=option][aria-selected=true]:not(:disabled)')??menu.current?.querySelector<HTMLElement>('[role=option]:not(:disabled)')??menu.current)?.focus({preventScroll:true});},[position]);
  useLayoutEffect(()=>{if(!position)return;const list=menu.current,option=list?.querySelector('[data-active="true"]');if(!list||!option)return;const box=list.getBoundingClientRect(),row=option.getBoundingClientRect(),top=box.top+(search.current?.offsetHeight??0);if(row.bottom>box.bottom)list.scrollTop+=row.bottom-box.bottom;else if(row.top<top)list.scrollTop-=top-row.top;},[active?.value,position,height]);
  const open=()=>{
    if(position){close();return;}if(native.current?.matches(':disabled'))return;
    const el=trigger.current;if(!el)return;const r=el.getBoundingClientRect();
    typed.current={text:'',time:0};setQuery('');setAt(selected);setHeight(undefined);setPosition({x:r.left,y:r.bottom+6,width:Math.max(240,Math.min(420,r.width)),portal:el.closest<HTMLElement>('[role="dialog"]')??document.body,search:searchable??options.length>8});
  };
  const choose=(value:string)=>{
    const option=options.find(o=>o.value===value);if(!option||option.disabled||native.current?.matches(':disabled'))return;
    if(value===selected&&!notifyReselect&&action===undefined){close(true);return;}
    if(onValueChange)onValueChange(value);
    else if(native.current){native.current.value=value;native.current.dispatchEvent(new Event('change',{bubbles:true}));}
    close(true);
  };
  const findByTyping=(event:KeyboardEvent,commit:boolean)=>{
    if(canSearch||event.ctrlKey||event.metaKey||event.altKey||imeKey(event.nativeEvent)||event.key.length!==1||!event.key.trim())return false;
    event.preventDefault();event.stopPropagation();
    const now=performance.now(),key=event.key.normalize('NFC').toLocaleLowerCase();
    const text=(now-typed.current.time<700?typed.current.text:'')+key;
    typed.current={text,time:now};
    const prefix=Array.from(text).every(char=>char===key)?key:text;
    const candidates=options.filter(option=>!option.disabled);
    const index=candidates.findIndex(option=>option.value===(commit?selected:at));
    const start=prefix.length===1?index+1:Math.max(0,index);
    for(let n=0;n<candidates.length;n++){
      const option=candidates[(start+n)%candidates.length];
      if(!option.label.normalize('NFC').toLocaleLowerCase().startsWith(prefix))continue;
      if(commit)choose(option.value);
      else {setAt(option.value);document.getElementById(generated+'-'+indexes.get(option))?.focus({preventScroll:true});}
      break;
    }
    return true;
  };
  return <span className="select-control">
    <button ref={trigger} id={id} type="button" data-desk-select autoFocus={autoFocus} disabled={props.disabled} className={`select-trigger ${className}`} aria-label={label||props['aria-label']} aria-describedby={[valueId,props['aria-describedby']].filter(Boolean).join(' ')} aria-haspopup="listbox" aria-expanded={!!position} aria-controls={position?listId:undefined} title={props.title}
      onClick={open} onFocus={()=>{typed.current={text:'',time:0};}} onKeyDown={e=>{if(imeKey(e.nativeEvent))return;if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){e.preventDefault();e.stopPropagation();open();}else if(action===undefined)findByTyping(e,true);}}>
      {icon}<span id={valueId}>{action??options.find(o=>o.value===selected)?.label??selected}</span><ChevronDown size={14}/>
    </button>
    <select {...props} className={className} id={id?id+'-native':undefined} ref={native} hidden aria-hidden="true" tabIndex={-1} onChange={props.onChange}>{children}</select>
    {position&&createPortal(<ContextMenu x={position.x} y={position.y} width={position.width} height={Math.min(360,height??360,innerHeight-16)} label={label||'선택'} rootRef={menu} anchorRef={trigger} role="presentation" navigation={false} onClose={close}>
      <div className="select-popup" onKeyDown={e=>{
        if(imeKey(e.nativeEvent)){e.stopPropagation();return;}
        // The key that opened the list may still be held down.
        if(action!==undefined&&e.repeat&&(e.key==='Enter'||e.key===' ')){e.preventDefault();e.stopPropagation();return;}
        if(findByTyping(e,false))return;
        if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){
          if((e.key==='Home'||e.key==='End')&&e.target===search.current)return;
          e.preventDefault();e.stopPropagation();typed.current={text:'',time:0};
          const buttons=Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')??[]);
          const focused=e.target===search.current?document.getElementById(generated+'-'+(active?indexes.get(active):'')):(e.target as Element).closest('button');
          const index=buttons.indexOf(focused as HTMLButtonElement);
          const next=e.key==='Home'?0:e.key==='End'?buttons.length-1:Math.max(0,Math.min(buttons.length-1,index+(e.key==='ArrowUp'?-1:1)));
          const button=buttons[next];
          if(button){
            if(e.target===search.current&&button.getAttribute('role')==='option')setAt(button.dataset.value!);
            else {
              button.focus({preventScroll:true});
              const list=menu.current;if(list){const box=list.getBoundingClientRect(),row=button.getBoundingClientRect();if(row.bottom>box.bottom)list.scrollTop+=row.bottom-box.bottom;else if(row.top<box.top)list.scrollTop-=box.top-row.top;}
            }
          }
        }else if(e.key==='Enter'&&e.target===search.current){e.preventDefault();e.stopPropagation();if(active&&!e.repeat)choose(active.value);}
      }}>
        {canSearch&&<input ref={search} className="input select-search" aria-label={`${label} 검색`} role="combobox" aria-controls={listId} aria-expanded="true" aria-activedescendant={active?generated+'-'+indexes.get(active):undefined} value={query} onChange={e=>{setQuery(e.target.value);setAt('');}}/>}
        <div className={`select-options ${optionsClassName}`} id={listId} role="listbox" aria-label={label}>
          {found.map(o=><button key={o.value} id={generated+'-'+indexes.get(o)} type="button" role="option" data-value={o.value} aria-selected={o.value===selected} disabled={o.disabled} data-active={o.value===active?.value} onFocus={()=>setAt(o.value)} onClick={e=>{/* The second click of a double click on the trigger. */if(action===undefined||e.detail<2)choose(o.value);}}>
            <span><b>{o.label}</b>{o.value===selected&&<Check size={14}/>}</span>{o.note&&<small className="option-note">{o.note}</small>}{o.description&&<small>{o.description}</small>}
          </button>)}
          {!found.length&&<p role="status" className="muted small">검색 결과가 없습니다.</p>}
        </div>
        {footer&&<div className="select-footer" onClick={()=>close()}>{footer}</div>}
      </div>
    </ContextMenu>,position.portal)}
  </span>;
}
