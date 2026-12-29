import { splitId } from './federation.ts';
import { createPortal } from 'react-dom';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Copy, Quote, X } from 'lucide-react';
import { TemplatePicker } from './TemplatePicker.tsx';
import { promptTemplates, subscribePromptTemplates } from './promptTemplates.ts';
import { PromptTemplates } from './PromptTemplates.tsx';
import { codePrompt, type PromptTemplate } from '../../shared/prompt-templates.ts';
import type { CodeSendResult } from './codeSend.ts';

const sourceKey = 'agent-desk.quote-include-source';
let includeSourceDefault = true;
function readSourcePreference() {
  try { includeSourceDefault = localStorage.getItem(sourceKey) !== 'off'; } catch { /* keep the in-memory choice */ }
}
readSourcePreference();
const sourceListeners = new Set<() => void>();
function notifySourceChange() {
  sourceListeners.forEach(notify => notify());
}
function sourceStorageChanged(event: StorageEvent) {
  if (event.key !== sourceKey && event.key !== null) return;
  readSourcePreference();
  notifySourceChange();
}
// A later write in another window supersedes an unsaved choice even while the panel is closed.
if (typeof window !== 'undefined') window.addEventListener('storage', sourceStorageChanged);
function subscribeSource(notify: () => void) {
  sourceListeners.add(notify);
  return () => { sourceListeners.delete(notify); };
}
function setIncludeSource(value: boolean) {
  includeSourceDefault = value;
  try { localStorage.setItem(sourceKey, value ? 'on' : 'off'); } catch { /* keep the in-memory choice */ }
  notifySourceChange();
}

export function quoteLines<T>(lines: T[], text: (line: T) => string): T[] {
  let first = 0, end = lines.length;
  while (first < end && !text(lines[first]).trim()) first++;
  while (end > first && !text(lines[end - 1]).trim()) end--;
  return lines.slice(first, end);
}

export interface CodeActionsProps {taskId:string;quote?:string;source?:string;quoteWithoutSource?:string;compact?:boolean;anchor?:number;count:number;range:string;
  /** Throws why the text cannot be put there. */ onQuote:(text:string)=>void;onSend:(text:string)=>Promise<CodeSendResult|undefined>;onCopy:(control:HTMLElement)=>Promise<boolean>;onClear:()=>void;
  /** The desk whose templates are offered, when it is not that of the task. */ templatesFrom?:string;
  /** Says, wherever the user is by then, why a text was not sent whose pick is gone. */ onNotice?:(message:string)=>void;
  /** What to know before sending. */ note?:ReactNode;
  /** Nothing can be sent just now. */ blocked?:boolean;
  /** What a template with this text does beyond the usual. */ describe?:(text:string)=>string|undefined;
  /** Why the last text of this pick was not taken; `again` sends it once more. */ refusal?:(again:()=>void)=>ReactNode}
/** The bar under the diff while lines are picked: what to do with them (quote, send as is or with a template, copy).
 * Stays mounted without a pick (quote undefined) so the templates and the sent state carry over. */
export function CodeActions({taskId,quote,anchor,count,range,onQuote,onSend,onCopy,onClear,source:quoteSource,quoteWithoutSource,compact=false,templatesFrom,onNotice,note,blocked=false,describe,refusal}:CodeActionsProps) {
  const source=templatesFrom??splitId(taskId)[0];
  const includeSource=useSyncExternalStore(subscribeSource,()=>includeSourceDefault);
  const [items,setItems]=useState<PromptTemplate[]>([]);
  const [manage,setManage]=useState<'manage'|'add'|false>(false);
  const [reload,setReload]=useState(0);
  const [error,setError]=useState('');
  const [loadError,setLoadError]=useState('');
  const [notice,setNotice]=useState('');
  const [loading,setLoading]=useState(true);
  const [sending,setBusy]=useState(false),busy=sending||blocked;
  const lock=useRef(false);
  const templateRevision=useRef(0);
  const bar=useRef<HTMLDivElement>(null);
  const sentFromBar=useRef(false);
  // Whole messages, so that the same template with other lines is another request.
  const [delivered,setDelivered]=useState<ReadonlySet<string>>(new Set());
  const [pending,setPending]=useState<ReadonlySet<string>>(new Set());
  /** What was last sent from this pick, with its template. */
  const [attempt,setAttempt]=useState<string>();
  const pick=JSON.stringify([anchor,quoteSource,quote]),currentPick=useRef(pick);
  currentPick.current=pick;
  const mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  // Templates load when the panel opens and after the manager saves.
  useEffect(()=>{
    const controller=new AbortController(),revision=++templateRevision.current;setLoading(true);setLoadError('');
    void promptTemplates(undefined,controller.signal,source).then(data=>{
      if(controller.signal.aborted||revision!==templateRevision.current)return;setItems(data.items);
    },e=>{if(!controller.signal.aborted&&revision===templateRevision.current)setLoadError(e.message);}).finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return()=>controller.abort();
  },[reload,source]);
  useEffect(()=>subscribePromptTemplates((changed,data)=>{
    if(changed!==source)return;
    templateRevision.current++;setLoading(false);setItems(data.items);setLoadError('');
  }),[source]);
  const described=useMemo(()=>describe&&new Map(items.map(item=>[item,describe(item.text)])),[items,describe]);
  // A new pick has not been sent: the last result belongs to the lines before it.
  useEffect(()=>{setNotice('');setError('');setAttempt(undefined);},[pick]);
  // A failed template load is tried again on each new pick (a new anchor), not on every line a drag crosses.
  useEffect(()=>{if(quote&&loadError&&!loading)setReload(n=>n+1);},[anchor]);
  // The send button disables itself once sent; right after that render, keep focus in the bar so Escape still lets the pick go first.
  // Only when the send started from the bar: focus the user moved elsewhere meanwhile stays where they put it.
  useEffect(()=>{if(busy)return;if(sentFromBar.current&&document.activeElement===document.body)bar.current?.focus();sentFromBar.current=false;},[busy]);
  const sourceFence='`'.repeat(Math.max(3,...Array.from((quoteSource??'').matchAll(/`+/g),m=>m[0].length+1)));
  const message=!quote?'':includeSource?(quoteSource?sourceFence+'text\n출처: '+quoteSource+'\n'+sourceFence+'\n\n':'')+quote:(quoteWithoutSource??quote);
  const disabled=busy||!message;
  const send=async(template?:PromptTemplate)=>{
    if(disabled||lock.current)return;
    let submitted;
    setError('');setNotice('');
    try{submitted=codePrompt(template?.text??'',message);}catch(e){setAttempt(undefined);setError(e instanceof Error?e.message:String(e));return;}
    const from=pick;setAttempt(submitted);
    if(delivered.has(submitted)){setNotice('이미 보낸 내용입니다. 다시 보내려면 ‘같은 내용으로 새 요청’을 누르세요.');return;}
    await submit(submitted,from,!!template);
  };
  const submit=async(submitted:string,from:string,fromBar=false)=>{
    if(busy||lock.current)return;
    // The list of templates is outside the bar and gives focus back to it.
    lock.current=true;sentFromBar.current=fromBar||!!bar.current?.contains(document.activeElement);setBusy(true);setError('');setNotice('');
    const mark=(set:typeof setPending,on:boolean)=>set(old=>{const next=new Set(old);if(on)next.add(submitted);else next.delete(submitted);return next;});
    try {
      const result = await onSend(submitted);
      if (result?.unsent) return;
      mark(setPending,!!result?.shared_pending);
      if (!result?.shared_pending) mark(setDelivered,true);
      if(currentPick.current===from)setNotice([result?.existing&&result.notice ? '' : result?.shared_pending ? '공유 러너 전달 대기열에 접수했습니다. 연결이 돌아오면 전송 결과를 확인해 주세요.'
        : result?.queued_id ? '메시지 대기열에 넣었습니다. 보낼 수 있을 때 전달합니다.'
        : '전송했습니다. 기존 메시지 초안은 유지됩니다.',result?.notice].filter(Boolean).join(' '));
    } catch (e) {
      const why=e instanceof Error?e.message:String(e);mark(setPending,false);
      if(mounted.current&&currentPick.current===from)setError(why);else onNotice?.(`앞서 선택한 내용을 보내지 못했습니다. ${why}`);
    }
    finally{lock.current=false;setBusy(false);}
  };
  const quoteIt=()=>{
    setError('');setNotice('');
    try{onQuote(message);}catch(e){setError(e instanceof Error?e.message:String(e));}
  };
  const renew=()=>{
    setDelivered(old=>new Set([...old].filter(text=>text!==message&&text!==attempt)));
    setNotice('새 요청을 준비했습니다. 바로 전송을 누르거나 템플릿을 고르면 같은 내용을 다시 보냅니다.');
  };
  const dialog=manage&&createPortal(<PromptTemplates source={source} createNew={manage==='add'} onClose={()=>setManage(false)} onSaved={data=>{setLoadError('');setItems(data.items);if(manage==='add')setManage(false);}}/>,document.body);
  if(quote===undefined)return dialog||null;
  return <div className={`code-actions${compact?' compact':''}`} role="region" aria-label="선택한 줄" tabIndex={-1} ref={bar} onKeyDown={e=>{if(compact&&!e.metaKey&&!e.ctrlKey&&!e.altKey&&e.key!=='Escape')e.stopPropagation();}}>
    <div className="row">
      <Quote size={14} aria-hidden/><b>{count}줄 선택</b><span className="code-range" title={range}>{range}</span><span className="spacer"/>
      {note&&<div className="send-note">{note}</div>}
      <TemplatePicker items={items} loading={loading} disabled={sending} blocked={blocked} empty={!message} describe={item=>described?.get(item)} onPick={template=>void send(template)} onAdd={()=>setManage('add')} onManage={()=>setManage('manage')}/>
      {/* A template is picked over these buttons: the second click of a double click is not for them. */}
      <button className="quote-code" disabled={sending||!message} onClick={e=>{if(e.detail<2)quoteIt();}}>입력창에 인용</button>
      <button className="send-code" disabled={disabled||delivered.has(message)} onClick={e=>{if(e.detail<2)void send();}}>{pending.has(message)?'전송 결과 확인':'바로 전송'}</button>
      {attempt!==undefined&&attempt!==message&&pending.has(attempt)&&<button disabled={busy} onClick={()=>void submit(attempt,pick)}>전송 결과 확인</button>}
      {(delivered.has(message)||attempt!==undefined&&delivered.has(attempt))&&<button disabled={busy} onClick={renew}>같은 내용으로 새 요청</button>}
      <button className="icon" aria-label="선택한 줄 복사" title="선택한 줄 복사" onClick={e=>{const control=e.currentTarget;void onCopy(control).then(ok=>setNotice(ok?'선택한 줄을 복사했습니다.':'복사하지 못했습니다.'));}}><Copy size={14}/></button>
      <button className="icon" aria-label="선택 해제" title="선택 해제 (Esc)" onClick={onClear}><X size={14}/></button>
    </div>
    {!quote&&<p role="status">빈 줄만 선택했습니다. 인용할 내용을 선택하세요.</p>}
    <div className="quote-preview">
      {message&&<details><summary>선택 내용 미리보기</summary><pre aria-label="코드 전송 내용">{message}</pre></details>}
      {(quoteSource!==undefined||quoteWithoutSource!==undefined)&&<label className="quote-source"><input type="checkbox" checked={includeSource} onChange={e=>setIncludeSource(e.target.checked)}/>출처 포함</label>}
    </div>
    {/* Loading shows in the template box, not as its own line, so the buttons do not move under the pointer. */}
    {loadError&&<p role="alert">템플릿을 불러오지 못했습니다: {loadError}</p>}{error&&<p role="alert">{error}</p>}{attempt!==undefined&&refusal?.(()=>void submit(attempt,pick))}{notice&&<p role="status">{notice}</p>}
    {dialog}
  </div>;
}
