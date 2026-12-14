/** Trusted selection and Escape bridge. Static documents never run their own scripts. */
export const DOCUMENT_SELECTION_SCRIPT = `(()=>{
const send=(point)=>{const s=getSelection();if(!s||s.isCollapsed||!s.rangeCount)return;const text=s.toString();if(!text.trim()||text.length>100000)return;const r=s.getRangeAt(0).getBoundingClientRect();parent.postMessage({type:'desk-document-selection',text,x:point?point.clientX:r.left,y:point?point.clientY:r.bottom},'*');};
addEventListener('pointerdown',()=>parent.postMessage({type:'desk-document-selection-clear'},'*'));addEventListener('scroll',()=>parent.postMessage({type:'desk-document-selection-clear'},'*'),true);
addEventListener('keydown',e=>{if(e.key==='Escape'&&!e.repeat&&!e.defaultPrevented&&!e.ctrlKey&&!e.metaKey&&!e.altKey)parent.postMessage({type:'desk-document-escape'},'*')});
addEventListener('pointerup',e=>{if(e.button===0)send(e)});addEventListener('keyup',e=>{if(e.shiftKey&&e.key.startsWith('Arrow'))send()});
})();`;
