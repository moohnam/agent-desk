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
addEventListener('keydown',e=>{
  if(e.isTrusted&&!e.defaultPrevented&&!e.isComposing&&(e.ctrlKey||e.metaKey)&&!e.altKey&&!e.shiftKey&&e.code==='KeyF'){
    e.preventDefault();
    parent.postMessage({type:'desk-document-find'},'*');
  }
});
addEventListener('message',e=>{
  if(e.source!==parent || e.origin!==new URL(location.href).origin || e.data!=='desk-find-html' || !e.ports[0])return;
  const port=e.ports[0], blocks=[], groups=[];
  const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT|NodeFilter.SHOW_ELEMENT,{
    acceptNode:node=>{
      if(node.nodeType===Node.TEXT_NODE)return NodeFilter.FILTER_ACCEPT;
      if(node.matches('style,script,noscript,template,[hidden]')||getComputedStyle(node).display==='none')return NodeFilter.FILTER_REJECT;
      return node.nodeName==='BR'?NodeFilter.FILTER_ACCEPT:NodeFilter.FILTER_SKIP;
    }
  });
  let prev;
  for(let node=walker.nextNode();node;node=walker.nextNode()){
    if(node.nodeName==='BR'){prev=undefined;continue;}
    const el=node.parentElement;
    if(!node.length||!el||getComputedStyle(el).visibility!=='visible')continue;
    const block=el.closest('p,div,li,td,th,pre,h1,h2,h3,h4,h5,h6,summary,body');
    if(prev!==block||!groups.length){groups.push([]);blocks.push('');prev=block;}
    groups.at(-1).push(node);
    blocks[blocks.length-1]+=node.data;
  }
  port.postMessage(blocks);
  let last;
  port.onmessage=({data})=>{
    const selection=getSelection();
    if(last&&selection.rangeCount&&selection.getRangeAt(0)===last)selection.removeAllRanges();
    if(!data)return;
    let [i,start,len]=data;
    const range=new Range();
    let end=start+len;
    for(const node of groups[i]){
      if(start>=0&&start<node.length)range.setStart(node,start);
      if(end<=node.length){range.setEnd(node,end);break;}
      start-=node.length;end-=node.length;
    }
    for(let el=range.startContainer.parentElement;el;el=el.parentElement)if(el.tagName==='DETAILS')el.open=true;
    selection.removeAllRanges();selection.addRange(range);last=range;
    for(let el=range.startContainer.parentElement;el&&el!==document.scrollingElement;el=el.parentElement){
      const r=range.getBoundingClientRect(), b=el.getBoundingClientRect();
      if(r.top<b.top||r.bottom>b.bottom)el.scrollTop+=r.top-b.top-el.clientHeight/2;
      if(r.left<b.left||r.right>b.right)el.scrollLeft+=r.left-b.left-el.clientWidth/2;
    }
    const box=range.getBoundingClientRect();
    if(box.top<0||box.bottom>innerHeight)scrollBy(0,box.top-innerHeight/2);
    port.postMessage(range.getBoundingClientRect().top);
  };
});
const send=(point)=>{const s=getSelection();if(!s||s.isCollapsed||!s.rangeCount)return;const text=s.toString();if(!text.trim()||text.length>100000)return;const r=s.getRangeAt(0).getBoundingClientRect();parent.postMessage({type:'desk-document-selection',text,x:point?point.clientX:r.left,y:point?point.clientY:r.bottom},'*');};
addEventListener('pointerdown',()=>parent.postMessage({type:'desk-document-selection-clear'},'*'));addEventListener('scroll',()=>parent.postMessage({type:'desk-document-selection-clear'},'*'),true);
addEventListener('keydown',e=>{if(e.key==='Escape'&&!e.repeat&&!e.defaultPrevented&&!e.ctrlKey&&!e.metaKey&&!e.altKey)parent.postMessage({type:'desk-document-escape'},'*')});
addEventListener('keydown',e=>{
  if(!e.isTrusted || e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey ||
    e.target?.isContentEditable || e.target?.closest?.('input,textarea,select'))return;
  if(e.shiftKey && e.code==='KeyF' && !e.repeat)parent.postMessage({type:'desk-document-expand'},'*');
  if(e.shiftKey || !['[',']'].includes(e.key))return;
  parent.postMessage({type:'desk-document-step',key:e.key},'*');
});
addEventListener('pointerup',e=>{if(e.button===0)send(e)});addEventListener('keyup',e=>{if(e.shiftKey&&e.key.startsWith('Arrow'))send()});
})();`;
