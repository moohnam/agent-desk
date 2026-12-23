import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import './selection-actions.css';

export type SelectionPoint = {x:number;y:number;touch?:boolean};

export function SelectionPopup({point,withinPanel=false,children}:{point?:SelectionPoint;withinPanel?:boolean;children:ReactNode}) {
  const root=useRef<HTMLDivElement>(null);
  const [position,setPosition]=useState<{point:SelectionPoint;left:number;top:number;maxHeight:number;width:number}>();
  useLayoutEffect(()=>{
    const node=root.current;if(!node||!point)return;
    const parent=withinPanel?node.offsetParent as HTMLElement:null;
    const place=()=>{
      const box=parent?.getBoundingClientRect();
      const width=parent?.clientWidth??innerWidth,height=parent?.clientHeight??innerHeight;
      const edge=8,gap=12,popupWidth=Math.max(1,Math.min(330,width-edge*2));
      const x=Math.max(edge,Math.min(point.x-(box?.left??0),width-edge));
      const y=Math.max(edge,Math.min(point.y-(box?.top??0),height-edge));
      node.style.width=popupWidth+'px';
      const needed=node.scrollHeight+node.offsetHeight-node.clientHeight;
      const beside=withinPanel&&(width-x-gap-edge>=popupWidth||x-gap-edge>=popupWidth);
      const verticalGap=point.touch ? Math.max(gap,Math.min(48,Math.max(y,height-y)-edge-needed)) : gap;
      const below=Math.max(0,height-y-verticalGap-edge),above=Math.max(0,y-verticalGap-edge);
      const down=needed<=below||below>=above;
      const maxHeight=beside?height-edge*2:down?below:above;
      const top=beside?Math.max(edge,Math.min(y,height-edge-Math.min(needed,maxHeight))):down?y+verticalGap:y-verticalGap-Math.min(needed,maxHeight);
      const left=beside?(width-x-gap-edge>=popupWidth?x+gap:x-gap-popupWidth):Math.max(edge,Math.min(x,width-popupWidth-edge));
      setPosition(old=>old?.point===point&&old.left===left&&old.top===top&&old.maxHeight===maxHeight&&old.width===popupWidth?old:{point,left,top,maxHeight,width:popupWidth});
    };
    place();const observer=new ResizeObserver(place);observer.observe(node);
    if(node.firstElementChild)observer.observe(node.firstElementChild);
    if(parent)observer.observe(parent);
    window.addEventListener('resize',place);
    return()=>{observer.disconnect();window.removeEventListener('resize',place);};
  },[point,withinPanel]);
  const placed=position?.point===point?position:undefined;
  return <div ref={root} className={point?'selection-actions':'selection-actions-hidden'} style={{left:placed?.left,top:placed?.top,width:placed?.width,maxHeight:placed?.maxHeight,visibility:placed?'visible':'hidden'}}>{children}</div>;
}
