import { useLayoutEffect, type RefObject } from 'react';

export type Hit = Range | ((signal:AbortSignal)=>Promise<Range | void>);
export type Scan = {
  pattern: RegExp;
  signal: AbortSignal;
  add: (hit:Hit)=>boolean;
};
type Source = (scan:Scan)=>Promise<void>|void;
const sources = new WeakMap<Element,Source>();

// Paged and virtualized documents search their data, then mount the selected result.
export function useFindSource(ref:RefObject<HTMLElement|null>, source:Source, deps:unknown[]) {
  useLayoutEffect(()=>{
    const el=ref.current;
    if (!el) return;
    sources.set(el,source);
    el.dataset.findSource='';
    el.dispatchEvent(new Event('pin-source',{bubbles:true}));
    return ()=>{ sources.delete(el); delete el.dataset.findSource; };
  },deps);
}

export function* ranges(root:Element, pattern:RegExp) {
  const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT|NodeFilter.SHOW_ELEMENT,{
    acceptNode:node=>node.nodeType===Node.TEXT_NODE||node.nodeName==='BR'?NodeFilter.FILTER_ACCEPT:NodeFilter.FILTER_SKIP,
  });
  let group:Element|null=null, nodes:Node[]=[], text='';
  function* matches(){
    let i=0, start=0;
    for(const m of text.matchAll(pattern)){
      while(start+nodes[i].textContent!.length<=m.index!) start+=nodes[i++].textContent!.length;
      const r=new Range();
      r.setStart(nodes[i],m.index!-start);
      const end=m.index!+m[0].length;
      while(start+nodes[i].textContent!.length<end) start+=nodes[i++].textContent!.length;
      r.setEnd(nodes[i],end-start);
      yield r;
    }
  }
  for(let node=walker.nextNode();node;node=walker.nextNode()){
    if(node.nodeName==='BR'){yield* matches();nodes=[];text='';continue;}
    const parent=node.parentElement!;
    if(!node.textContent || parent.closest('button,script,style,[hidden],.reference-author,.katex-mathml'))continue;
    const block=parent.closest('p,div,h1,h2,h3,h4,h5,h6,li,td,th,pre,blockquote,summary');
    if(block!==group){yield* matches();nodes=[];text='';group=block;}
    text+=node.textContent;
    nodes.push(node);
  }
  yield* matches();
}

export async function mountedMatch(get:()=>Element|null|undefined, pattern:RegExp, index:number, signal:AbortSignal){
  const until=performance.now()+5000;
  while(!signal.aborted && performance.now()<until){
    await new Promise(requestAnimationFrame);
    const target=get();
    if(target) {
      let n=0;
      for(const r of ranges(target,pattern))if(n++===index)return r;
    }
  }
  if(!signal.aborted)throw Error('결과 위치를 표시하지 못했습니다.');
}

// Only the static viewer has this bridge. Never send the search string to a frame.
async function scanFrame(frame:HTMLIFrameElement,{pattern,signal,add}:Scan){
  const {port1,port2}=new MessageChannel();
  const blocks=await new Promise<string[]>((resolve,reject)=>{
    const timer=setTimeout(()=>{port1.close();reject(Error('HTML 응답 지연'));},2000);
    signal.addEventListener('abort',()=>{clearTimeout(timer);port1.postMessage(null);port1.close();resolve([]);},{once:true});
    port1.onmessage=e=>{clearTimeout(timer);resolve(e.data);};
    frame.contentWindow?.postMessage('desk-find-html','*',[port2]);
  });
  for(const [i,block] of blocks.entries())for(const m of block.matchAll(pattern)){
    if(!add(async active=>{
      active.addEventListener('abort',()=>port1.postMessage(null),{once:true});
      port1.onmessage=e=>{
        if(active.aborted || !Number.isFinite(e.data))return;
        const feed=frame.closest('.reference-feed')!;
        feed.scrollTop+=frame.getBoundingClientRect().top+e.data-feed.getBoundingClientRect().top-feed.clientHeight/2;
      };
      port1.postMessage([i,m.index,m[0].length]);
    }))return;
  }
}

export async function scanPins(feed:HTMLElement,scan:Scan){
  let partial=false;
  for(const card of feed.querySelectorAll(':scope > .reference-card')){
    if(scan.signal.aborted)break;
    const source=sources.get(card.querySelector('[data-find-source]')!);
    const frame=card.querySelector<HTMLIFrameElement>('iframe[data-static-preview]');
    const body=card.querySelector('.reference-body, :scope > .body.md');
    try{
      if(source)await source(scan);
      else if(frame)await scanFrame(frame,scan);
      else if(body){for(const range of ranges(body,scan.pattern))if(!scan.add(range))return partial;}
      else partial=true;
    }catch{partial=true;}
  }
  return partial;
}

export function showRange(range:Range,feed:HTMLElement){
  let el=range.startContainer.parentElement;
  while(el && feed.contains(el)){
    if(el instanceof HTMLDetailsElement)el.open=true;
    el=el.parentElement;
  }
  el=range.startContainer.parentElement;
  while(el && feed.contains(el)){
    if(el.scrollHeight>el.clientHeight || el.scrollWidth>el.clientWidth){
      const box=range.getBoundingClientRect(), view=el.getBoundingClientRect();
      if(box.top<view.top+10 || box.bottom>view.bottom-10)el.scrollTop+=box.top-view.top-el.clientHeight/2;
      if(box.left<view.left || box.right>view.right)el.scrollLeft+=box.left-view.left-el.clientWidth/2;
    }
    el=el.parentElement;
  }
  if(CSS.highlights)CSS.highlights.set('pin-current',new Highlight(range));
  else{const s=getSelection();s?.removeAllRanges();s?.addRange(range);}
}
