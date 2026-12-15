/** Trusted selection and Escape bridge. Static documents never run their own scripts. */
export const DOCUMENT_SELECTION_SCRIPT = `(()=>{
let disconnect;
addEventListener('message',e=>{
  if(e.source!==parent || e.data!=='desk-measure-html' || !e.ports[0] || document.readyState!=='complete')return;
  disconnect?.();
  const port=e.ports[0];
  let width=0,height=0,previous=0,overflow=0;
  const report=()=>{
    if(!innerWidth || !innerHeight || !document.body)return;
    const full=document.scrollingElement?.scrollHeight || document.documentElement.scrollHeight;
    const bottom=document.body.getBoundingClientRect().bottom+scrollY+(parseFloat(getComputedStyle(document.body).marginBottom)||0);
    const grew=height && innerHeight>height;
    const resized=height && height!==innerHeight && width===innerWidth;
    width=innerWidth;
    height=innerHeight;
    // A vh-based layout may grow with its own viewport. Never chase that growth.
    if(resized && grew){overflow=Math.max(0,full-height);return;}
    if(overflow && full-height===overflow)return;
    overflow=0;
    // After shrinking, include overflow from positioned children and collapsed margins.
    const next=full>height || !bottom ? full : Math.ceil(bottom);
    if(next!==previous){previous=next;port.postMessage(next);}
  };
  const observer=new ResizeObserver(report);
  observer.observe(document.body);
  addEventListener('resize',report);
  disconnect=()=>{observer.disconnect();removeEventListener('resize',report);port.close();};
  report();
});
const send=(point)=>{const s=getSelection();if(!s||s.isCollapsed||!s.rangeCount)return;const text=s.toString();if(!text.trim()||text.length>100000)return;const r=s.getRangeAt(0).getBoundingClientRect();parent.postMessage({type:'desk-document-selection',text,x:point?point.clientX:r.left,y:point?point.clientY:r.bottom},'*');};
addEventListener('pointerdown',()=>parent.postMessage({type:'desk-document-selection-clear'},'*'));addEventListener('scroll',()=>parent.postMessage({type:'desk-document-selection-clear'},'*'),true);
addEventListener('keydown',e=>{if(e.key==='Escape'&&!e.repeat&&!e.defaultPrevented&&!e.ctrlKey&&!e.metaKey&&!e.altKey)parent.postMessage({type:'desk-document-escape'},'*')});
addEventListener('keydown',e=>{
  if(!e.isTrusted || e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey ||
    !['[',']'].includes(e.key) || e.target?.isContentEditable || e.target?.closest?.('input,textarea,select'))return;
  parent.postMessage({type:'desk-document-step',key:e.key},'*');
});
addEventListener('pointerup',e=>{if(e.button===0)send(e)});addEventListener('keyup',e=>{if(e.shiftKey&&e.key.startsWith('Arrow'))send()});
})();`;
