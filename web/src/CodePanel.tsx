import { PaneSizeButton } from './PaneSizeButton.tsx';
import { Select } from './Select.tsx';
import {CodeSourceButton,type SourceChoice} from './CodeSourcePicker.tsx';
import { GithubCodeMenu } from './GithubCodeMenu.tsx';
import { imeKey, latinKey, paneToggle } from './keys.ts';
import { setDiffWrap, useDiffWrap } from './diffWrap.ts';
import { writeClipboardText } from './clipboard.ts';
import { previewFormat } from '../../shared/file-preview.ts';
import { checkBrowserListing, startCodeOpening } from './codeOpening.ts';
import { useFileMenu } from './FileMenu.tsx';
import { CodeFileDivider } from './CodeFileDivider.tsx';
import { SelectionPopup, type SelectionPoint } from './SelectionPopup.tsx';
import { CodeActions, quoteLines } from './CodeActions.tsx';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { FolderGit2, X, RefreshCw, ChevronUp, ChevronDown, WrapText, Quote } from 'lucide-react';
import hljs from 'highlight.js/lib/common';
import { api } from './api.ts';
import type { CodeSendResult } from './codeSend.ts';
import { firstCodeFile, diffLines, isCodeFile, REGISTERED_WORKTREE_UNAVAILABLE, type CodeViewResult } from '../../shared/code-view.ts';
const languages: Record<string,string> = {ts:'typescript',tsx:'typescript',js:'javascript',jsx:'javascript',py:'python',rb:'ruby',rs:'rust',go:'go',sh:'bash',yml:'yaml',yaml:'yaml',json:'json',css:'css',html:'xml',md:'markdown',sql:'sql',c:'c',h:'c',cpp:'cpp',hpp:'cpp',cc:'cpp',hh:'cpp',cxx:'cpp',hxx:'cpp',java:'java'};
/** A linked file outside the folder, such as a temporary one, is listed by its absolute path. */
const rootedPath = (root: string, path: string) => path.startsWith('/') ? path : root.replace(/\/$/, '') + '/' + path;
function language(path: string) {
  const extension = path.split('.').at(-1) ?? '';
  return Object.hasOwn(languages, extension) ? languages[extension] : undefined;
}
const STATUS: Record<CodeViewResult['files'][number]['status'], [string, string]> = { modified: ['M', '수정'], added: ['A', '추가'], deleted: ['D', '삭제'], untracked: ['U', '새 파일'], unchanged: ['=', '원문'] };
const branchLabel = (ref:string) => ref.startsWith('refs/remotes/')
  ? `${ref.slice('refs/remotes/'.length)} (원격 추적)`
  : `${ref.slice('refs/heads/'.length)} (로컬)`;
type CodePanelProps={expanded?:boolean;onExpand?:()=>void;taskId:string;title:string;opening:ReturnType<typeof startCodeOpening>;onClose:()=>void;onDocument?:(href:string)=>void;onQuote?:(text:string)=>void;onSend?:(text:string)=>Promise<CodeSendResult|undefined>};
export const CodePanel=memo(function CodePanel(props:CodePanelProps){
  const [requested,setRequested]=useState<{origin:number;opening:ReturnType<typeof startCodeOpening>}>();
  const active=requested?.origin===props.opening.id?requested.opening:props.opening;
  const [loaded,setLoaded]=useState<{id:number;data:CodeViewResult}>();
  const [failure,setFailure]=useState('');
  useEffect(()=>{let alive=true;setFailure('');void active.ready.then(data=>{if(alive)setLoaded({id:active.id,data});},e=>{if(alive)setFailure(e.message);});return()=>{alive=false;};},[active]);
  useEffect(()=>()=>{requested?.opening.controller.abort();},[requested]);
  const recent=()=>setRequested({origin:props.opening.id,opening:startCodeOpening(props.taskId,undefined,undefined,true)});
  if(loaded?.id!==active.id)return <aside className="code-panel" aria-label="코드뷰"><header><strong>코드뷰</strong><PaneSizeButton name="코드뷰" expanded={props.expanded} onExpand={props.onExpand}/><button aria-label="코드 창 닫기" onClick={props.onClose}><X size={16}/></button></header><p role="status">{failure||'마지막 작업 확인 중…'}</p>{failure&&<button onClick={recent}>다시 시도</button>}</aside>;
  return <LoadedCodePanel key={active.id} {...props} opening={active} initial={loaded.data} onRecent={recent} onChoose={(handle,id)=>setRequested({origin:props.opening.id,opening:startCodeOpening(props.taskId,undefined,{handle,id})})}/>;
});
const LoadedCodePanel=memo(function LoadedCodePanel({taskId,title,opening,expanded,onExpand,onClose,onDocument,onQuote,onSend,initial,onRecent,onChoose}:CodePanelProps&{initial:CodeViewResult;onRecent:()=>void;onChoose:(handle:string,id:string)=>void}) {
  const [snapshot,setSnapshot]=useState<{data:CodeViewResult;revision:number;prefetched:boolean}>();
  const [browse,setBrowse]=useState(!opening.href&&(!initial.opening||initial.opening.mode==='folder'));
  const [directLink,setDirectLink]=useState(opening.href);
  const [directory,setDirectory]=useState('');
  const savedFile=useRef<string|undefined>(undefined);
  const [pickerRequested,setPickerRequested]=useState(true);
  const pickerNeedsRefresh=useRef(false);
  const [metadata,setMetadata]=useState<CodeViewResult>();
  const [commit,setCommit]=useState(initial.opening?.commit??'');
  const [activityHandle,setActivityHandle]=useState(initial.opening?.handle);
  const [openingReason,setOpeningReason]=useState(initial.opening?.reason);
  const releases=useRef(new Map<string,ReturnType<typeof setTimeout>>());
  useEffect(()=>{
    const handle=initial.opening?.handle;if(!handle)return;
    clearTimeout(releases.current.get(handle));releases.current.delete(handle);
    const timer=setInterval(()=>{void api.codeView(taskId,undefined,undefined,undefined,undefined,{openingHandle:handle,renewOpening:true}).catch(e=>setOpeningReason(e.message));},5*60_000);
    return()=>{clearInterval(timer);releases.current.set(handle,setTimeout(()=>{releases.current.delete(handle);void api.codeView(taskId,undefined,undefined,undefined,undefined,{openingHandle:handle,releaseOpening:true}).catch(()=>{});},0));};
  },[taskId,initial]);
  const [worktree,setWorktree]=useState<string|null>(initial.opening?.worktree??'');
  const [base,setBase]=useState('');
  const [target,setTarget]=useState('');
  const [branches,setBranches]=useState<NonNullable<CodeViewResult['branches']>>([]);
  const [worktrees,setWorktrees]=useState<NonNullable<CodeViewResult['worktrees']>>([]);
  const [pr,setPr]=useState<SourceChoice|undefined>(initial.opening?.pr?{kind:'pr',value:initial.opening.pr,label:'마지막 작업 PR'}:undefined);
  const [prRefresh,setPrRefresh]=useState(0);
  const [outlet,setOutlet]=useState<HTMLElement|null>(null);
  const comparison=activityHandle?{openingHandle:activityHandle}:{...(base&&target?{base,target}:{}),...(worktree===''?{}:{worktree})};
  const [history,setHistory]=useState<NonNullable<CodeViewResult['commits']>>([]);
  const [selected,setSelected]=useState<string>();
  const [content,setContent]=useState<CodeViewResult>();
  const [viewMode,setViewMode]=useState<'auto'|'source'|'diff'>('auto');
  const [error,setError]=useState('');
  const [listError,setListError]=useState('');
  const [pickerError,setPickerError]=useState('');
  const [listing,setListing]=useState(false);
  const [reading,setReading]=useState(false);
  const [revision,setRevision]=useState(0);
  const [limit,setLimit]=useState(200);
  const refreshRevision=useRef(-1);
  const panel=useRef(null);
  const root=useRef<HTMLElement>(null);
  useLayoutEffect(()=>{
    const pane=root.current;
    if(expanded && pane && !pane.contains(document.activeElement) && !document.querySelector('[aria-modal=true]')) pane.focus({preventScroll:true});
  },[expanded]);
  const wrap=useDiffWrap();
  const scroll=useRef<HTMLDivElement>(null);
  const keyOf=(file:CodeViewResult['files'][number])=>JSON.stringify([file.status==='untracked'?'untracked':'tracked',file.path]);
  const file=snapshot?.data.files.find(file=>keyOf(file)===selected);
  const path=file?.path;
  const kind=file?.status==='untracked'?'untracked':'tracked';
  const docHref=file&&snapshot&&previewFormat(file.path)?rootedPath(snapshot.data.root,file.path).split('/').map(encodeURIComponent).join('/'):undefined;
  const format=path?previewFormat(path)?.kind:undefined;
  const binaryFormat=format==='pdf'||format==='image';
  const [rendering,setRendering]=useState(false);
  const renderRequest=useRef<AbortController|undefined>(undefined);
  useEffect(()=>{setRendering(false);return()=>renderRequest.current?.abort();},[path,snapshot]);
  const render=async()=>{
    if(!file||!snapshot||!onDocument)return;
    if(!commit&&!base&&!target&&file.status!=='deleted'&&docHref){onDocument(docHref);return;}
    renderRequest.current?.abort();const controller=new AbortController();renderRequest.current=controller;
    setRendering(true);setError('');
    try{
      const data=snapshot.data;
      const result=await api.renderCode(taskId,{path:file.path,kind:browse?undefined:kind,commit:commit||undefined,...comparison,...(activityHandle?{}:{worktree:worktree||(worktree===''&&data.registeredWorktree?data.root:null)}),expectedCommit:data.commit,expectedBase:data.baseId,expectedTarget:data.targetId,expectedHead:data.head},controller.signal);
      if(!controller.signal.aborted)onDocument(result.href);
    }catch(e){if(!controller.signal.aborted)setError((e as Error).message);}finally{if(!controller.signal.aborted)setRendering(false);}
  };
  const loading=listing||reading;
  // A folder listing or a PR says nothing about Git, so the choices are read once beside it and kept.
  const needsChoices=browse||!!pr||!!openingReason||!!snapshot&&snapshot.data.git!==false&&!snapshot.data.branches&&!snapshot.data.worktrees;
  useEffect(()=>{
    if(!needsChoices||!pickerRequested||metadata&&!pickerNeedsRefresh.current)return;
    const controller=new AbortController();
    setPickerError('');
    void api.codeView(taskId,undefined,controller.signal,undefined,undefined,{
      ...(worktree===''?{}:{worktree}),metadataOnly:true,refreshMetadata:pickerNeedsRefresh.current,
    }).then(data=>{
      if(controller.signal.aborted)return;
      pickerNeedsRefresh.current=false;
      setMetadata(data);setBranches(data.branches??[]);setHistory(data.commits??[]);setWorktrees(data.worktrees??[]);
    }).catch(e=>{if(!controller.signal.aborted){setPickerError(e.message);setPickerRequested(false);}});
    return ()=>controller.abort();
  },[needsChoices,pickerRequested,taskId,worktree,metadata,revision]);
  useEffect(()=>{
    const controller=new AbortController();
    setListing(true);setReading(false);setError('');setListError('');setPickerError('');
    const refresh=revision===refreshRevision.current;
    const refreshPicker=refresh && !!commit;
    // The current comparison can disappear. Refresh the selectors independently in that case.
    const updatePicker=()=>api.codeView(taskId,undefined,controller.signal,undefined,undefined,{
      ...(worktree===''?{}:{worktree}),refreshMetadata:true,metadataOnly:true,
    }).then(data=>{
      if(controller.signal.aborted)return;
      setMetadata(data);setBranches(data.branches??[]);setWorktrees(data.worktrees??[]);setHistory(data.commits??[]);
    });
    const picker=refreshPicker ? updatePicker().catch(e=>{if(!controller.signal.aborted)setPickerError(e.message);}) : undefined;
    const prefetched=revision===0 ? opening.takeList(panel) : undefined;
    const list=prefetched ?? api.codeView(taskId,undefined,controller.signal,undefined,commit||undefined,{
      ...comparison,...(browse?{browseFiles:true,directory}:{refreshMetadata:refresh,...(directLink?{href:directLink}:{})}),
    });
    void Promise.all([list,picker]).then(([data])=>{
      if(controller.signal.aborted)return;
      if(browse)checkBrowserListing(data,directory);
      if((base&&target&&(data.base!==base||data.target!==target)) || (worktree&&data.root!==worktree) || (commit && data.commit!==commit))throw new Error('이 러너를 업데이트하면 커밋별 변경을 볼 수 있습니다');
      if(!browse&&!refreshPicker&&(data.branches!==undefined||data.commits!==undefined||data.worktrees!==undefined)){setMetadata(data);setBranches(data.branches??[]);setWorktrees(data.worktrees??[]);}
      const page=data.commits??[];
      if(!browse)setHistory(previous=>{
        if(!commit)return refreshPicker?previous:page;
        const seen=new Set(previous.map(item=>item.id));
        return [...previous,...page.filter(item=>!seen.has(item.id))];
      });
      setReading(!browse&&data.files.length>0);
      setSnapshot({data,revision,prefetched:!!prefetched});
      // The tree lists root files first, so open on the first of those.
      const first=data.files.find(file=>file.path===data.path)??firstCodeFile(data.files);
      setSelected(previous=>{
        const preferred=browse?savedFile.current:previous;
        return data.files.some(file=>keyOf(file)===preferred)?preferred:!browse&&first?keyOf(first):undefined;
      });
    }).catch(e=>{if(!controller.signal.aborted){
      if(refresh && base && target)void updatePicker().catch(()=>{}); // A selected branch may have disappeared.
      setListError(e.message);
      setReading(!!snapshot?.data.files.length);
      // A failed refresh must not invalidate the last usable file list.
      setSnapshot(previous=>previous?{...previous,revision,prefetched:false}:previous);
    }})
      .finally(()=>{if(!controller.signal.aborted)setListing(false);});
    return()=>controller.abort();
  },[taskId,revision,commit,base,target,worktree,opening,directory,browse,directLink]);
  useEffect(()=>{
    if(snapshot?.revision!==revision)return;
    const controller=new AbortController();
    setError('');
    if(!path||binaryFormat){setContent(undefined);setReading(false);return;}
    setReading(true);setContent(undefined);
    const listing = snapshot.data;
    const selectedWorktree = worktree || (worktree === '' && listing.registeredWorktree ? listing.root : null);
    const inline=viewMode==='auto'&&listing.path===path&&(listing.source!==undefined||listing.diff!==undefined||listing.binary!==undefined)?Promise.resolve(listing):undefined;
    const first=(snapshot.prefetched && viewMode==='auto' ? opening.takeFirst(path,kind) : undefined)??inline;
    const source=browse||viewMode==='source'||file?.status==='unchanged'||(viewMode==='auto'&&listing.path===path&&listing.source!==undefined);
    const read=first ?? api.codeView(taskId,path,controller.signal,browse?undefined:kind,commit||undefined,browse?{browseFiles:true,worktree:selectedWorktree}:{...comparison,...(activityHandle?{}:{worktree:selectedWorktree}),...(source?{sourceView:true}:{}),...(source&&listing.path===path&&listing.line?{href:opening.href}:{} )});
    void read.then(result=>{
      if(controller.signal.aborted)return;
      if(browse&&result.path!==path)throw new Error('작업 폴더의 파일을 읽으려면 허브와 러너를 업데이트해 주세요');
      if(source&&result.source===undefined&&!result.binary)throw new Error('파일 원문을 보려면 허브와 러너를 업데이트해 주세요');
      const uncommitted = !listing.commit && !listing.baseId;
      if(result.root!==listing.root || result.commit!==listing.commit || result.baseId!==listing.baseId || result.targetId!==listing.targetId
        || (uncommitted && result.head!==listing.head))
        throw new Error('코드 비교 기준이 바뀌었습니다. 코드 목록을 새로고침해 주세요');
      setContent(result);
    }).catch(e=>{if(!controller.signal.aborted)setError(e.message);})
      .finally(()=>{if(!controller.signal.aborted)setReading(false);});
    return()=>{controller.abort();if(first)opening.controller.abort();};
  },[taskId,path,kind,snapshot,revision,commit,base,target,worktree,opening,viewMode,browse,binaryFormat]);
  useEffect(()=>{setLimit(200);setContent(undefined);if(scroll.current)scroll.current.scrollTop=0;},[selected]);
  // The diff --git, index and ---/+++ lines before a hunk repeat what the file head shows; mode and rename lines stay.
  const rows=useMemo(()=>{
    if(content?.source!==undefined){const lines=content.source.split(/\r\n?|\n/);if(lines.at(-1)==='')lines.pop();return lines.map((text,index)=>({kind:'context' as const,text,next:index+1,old:undefined}));}
    const all=diffLines(content?.diff??'');
    const first=all.findIndex(row=>row.kind==='header'&&row.text.startsWith('@@'));
    return all.filter((row,index)=>(first>=0&&index>=first)||!/^(diff --git |index |--- |\+\+\+ )/.test(row.text));
  },[content]);
  const [range,setRange]=useState<{source:CodeViewResult;anchor:number;end:number}>();
  const active=range && range.source===content && !loading ? range : undefined;
  const start=active?Math.min(active.anchor,active.end):-1;
  const end=active?Math.max(active.anchor,active.end):-1;
  const copySelection=()=>{
    // Keep the original separators between selected lines, even in mixed-ending files.
    if(content?.source!==undefined)return content.source.split(/(\r\n?|\n)/).slice(start*2,end*2+1).join('');
    return picked.map(row=>(row.kind==='add'?'+':row.kind==='delete'?'-':' ')+row.text).join('\n');
  };
  const selectedQuote=(includeSource=true)=>{
    if(!active || !path)return;
    const picked=quoteLines(rows.slice(start,end+1),row=>row.kind==='header'?'':row.text);
    if(!picked.length)return '';
    const positions=(side:'old'|'next')=>{
      const numbers=picked.flatMap(row=>row[side]===undefined?[]:[row[side]!]);
      return numbers.length ? numbers[0]===numbers.at(-1)?String(numbers[0]):numbers[0]+'–'+numbers.at(-1) : '없음';
    };
    const snippet=picked.map(row=>(content?.source!==undefined?'':row.kind==='add'?'+':row.kind==='delete'?'-':row.kind==='context'?' ':'')+row.text).join('\n');
    const metadata=JSON.stringify(content?.root)+' / '+JSON.stringify(path)+' · '+(content?.source!==undefined?'현재 파일 원문':content?.baseId?content.base+' ('+content.baseId+') → '+content.target+' ('+content.targetId+')':commit||'미커밋 (HEAD '+(content?.head??'없음')+')')+
      ' · 이전 '+positions('old')+' / 이후 '+positions('next');
    const body=(includeSource?metadata+'\n':'')+snippet;
    const fence='`'.repeat(Array.from(body.matchAll(/`+/g)).reduce((n,m)=>Math.max(n,m[0].length+1),3));
    return fence+(content?.source!==undefined?(language(path)??'text'):'diff')+'\n'+body+'\n'+fence;
  };
  const lang=path&&language(path);
  const changeWorktree=(path:string|null)=>{if(pr)setBrowse(false);setActivityHandle(undefined);setOpeningReason(undefined);setPr(undefined);setDirectLink(undefined);setDirectory('');savedFile.current=undefined;setMetadata(undefined);setPickerRequested(true);setBranches([]);setHistory([]);setCommit('');setBase('');setTarget('');setWorktree(path);setSnapshot(undefined);setContent(undefined);setSelected(undefined);setViewMode('auto');setRevision(n=>n+1);};
  const stats=snapshot?.data.files.reduce((sum,file)=>({
    added:sum.added+(file.additions??0),deleted:sum.deleted+(file.deletions??0),
    binary:sum.binary+(file.binary?1:0),unknown:sum.unknown+(file.status!=='unchanged'&&!file.binary&&(file.additions===undefined||file.deletions===undefined)?1:0),
  }),{added:0,deleted:0,binary:0,unknown:0});
  const sessionWorktree = 'session-worktree';
  const treeName=(path:string)=>worktrees.find(item=>item.path===path)?.branch?.replace('refs/heads/','')??path.split('/').at(-1)??path;
  // Kept while another folder loads.
  const folders=useRef<{registered?:string|null;session?:string}>({});
  if(snapshot)folders.current={registered:snapshot.data.registeredWorktree,session:snapshot.data.sessionRoot};
  const {registered,session}=folders.current;
  const defaultRoot=registered??session;
  const folderOption=(root:string|undefined,label:string)=>root?`${treeName(root)} · ${label}`:label;
  // Each folder has one entry, and the one in view always has one, even before the list arrives.
  const shownTree=worktree===defaultRoot||worktree===null&&!registered?'':worktree===session?null:worktree;
  const trees=[...worktrees,...(shownTree&&!worktrees.some(item=>item.path===shownTree)?[{path:shownTree,branch:undefined}]:[])]
    .filter(item=>item.path!==defaultRoot&&item.path!==session);
  // Files grouped by folder in the order they first appear; the tree and [ ] follow this order.
  const [filter,setFilter]=useState('');
  const groups=useMemo(()=>{
    const out=new Map<string,CodeViewResult['files']>();
    for(const item of snapshot?.data.files??[]){
      const folder=item.path.includes('/')?item.path.slice(0,item.path.lastIndexOf('/')):'';
      const group=out.get(folder);
      if(group)group.push(item);else out.set(folder,[item]);
    }
    return [...out].sort((a,b)=>Number(a[0]!=='')-Number(b[0]!==''));
  },[snapshot]);
  // The filter applies only while its box shows, so a shorter list after a scope change is never hidden by it.
  const query=(snapshot?.data.files.length??0)>6?filter.trim().toLowerCase():'';
  const shown=query?groups.map(([folder,items])=>[folder,items.filter(item=>item.path.toLowerCase().includes(query))] as const).filter(([,items])=>items.length):groups;
  const ordered=shown.flatMap(([,items])=>items);
  const position=ordered.findIndex(item=>keyOf(item)===selected);
  const folder=snapshot?.data.folder;
  const openFolder=(next:string)=>{
    setFilter('');savedFile.current=undefined;setViewMode('auto');setDirectory(next);setRevision(n=>n+1);
  };
  const {open:openFileMenu,menu:fileMenu,notice:fileNotice}=useFileMenu();
  // The clicked row, not the selected file, in the folder this list was read from.
  const showFileMenu=(event:MouseEvent<HTMLElement>,item:CodeViewResult['files'][number])=>{
    const data=snapshot?.data;if(!data)return;
    openFileMenu(event,{taskId,path:rootedPath(data.root,item.path),literal:true,current:data.commit||data.baseId?'이전 버전 화면입니다. 작업 폴더의 현재 파일을 엽니다.'
      :item.status==='deleted'?'삭제된 파일입니다. 같은 이름의 파일이 다시 생겼을 때만 열 수 있습니다.':undefined});
  };
  const choose=(item:CodeViewResult['files'][number]|undefined)=>{
    if(!item)return;
    if(browse&&snapshot){
      savedFile.current=keyOf(item);

    }
    if(keyOf(item)!==selected){setError('');setContent(undefined);setViewMode('auto');setSelected(keyOf(item));}
  };
  const nav=useRef<HTMLElement>(null);
  useEffect(()=>{if(selected)nav.current?.querySelector(`[data-file-key="${CSS.escape(selected)}"]`)?.scrollIntoView({block:'nearest'});},[selected]);
  // Hunks: the @@ rows; the current one follows the scroll position.
  const hunks=useMemo(()=>rows.flatMap((row,index)=>row.kind==='header'&&row.text.startsWith('@@')?[index]:[]),[rows]);
  const [hunk,setHunk]=useState(0);
  useEffect(()=>setHunk(0),[rows]);
  // A hunk near the end cannot scroll to the top, so the scroll a jump causes must not recount the hunk.
  const jumped=useRef<number|undefined>(undefined);
  const reveal=(index:number,hold=false)=>{
    if(index>=limit)setLimit(Math.ceil((index+1)/200)*200);
    requestAnimationFrame(()=>{scroll.current?.querySelector(`[data-diff-row="${index}"]`)?.scrollIntoView({block:'start'});if(hold)jumped.current=scroll.current?.scrollTop;});
  };
  const linkedRow = useMemo(()=>content?.line===undefined ? -1 :
    rows.findIndex(row=>(file?.status==='deleted' ? row.old : row.next)===content.line),[rows,content?.line,file?.status]);
  const revealedContent=useRef<typeof content>(undefined);
  useLayoutEffect(()=>{
    if (linkedRow<0 || revealedContent.current===content) return;
    if (linkedRow>=limit) { setLimit(Math.ceil((linkedRow+1)/200)*200); return; }
    const row=scroll.current?.querySelector(`[data-diff-row="${linkedRow}"]`);
    if (row) {
      row.scrollIntoView({block:'start'});
      jumped.current=scroll.current?.scrollTop;
      revealedContent.current=content;
    }
  },[linkedRow,content,limit]);
  const goHunk=(dir:1|-1)=>{const next=Math.max(0,Math.min(hunks.length-1,hunk+dir));if(hunks[next]===undefined)return;setHunk(next);reveal(hunks[next],true);};
  const followHunk=()=>{
    const pane=scroll.current;if(!pane||!hunks.length)return;
    if(jumped.current!==undefined&&pane.scrollTop===jumped.current)return;
    jumped.current=undefined;
    const top=pane.getBoundingClientRect().top+4;
    let current=0;
    hunks.forEach((index,i)=>{const row=pane.querySelector(`[data-diff-row="${index}"]`);if(row&&row.getBoundingClientRect().top<=top)current=i;});
    setHunk(current);
  };
  // Lines are picked by dragging over them (a click picks one, Shift+click extends); text selection is off in the diff.
  const dragFrom=useRef<number|null>(null);
  const pointer=useRef('');
  const [menuPoint,setMenuPoint]=useState<SelectionPoint>();
  const menuScroll=useRef({top:0,left:0});
  const showMenu=(point:SelectionPoint)=>{
    const pane=scroll.current;
    if(pane)menuScroll.current={top:pane.scrollTop,left:pane.scrollLeft};
    setMenuPoint(point);
  };
  const anchorToSign=(sign:HTMLElement)=>{
    const box=sign.getBoundingClientRect();
    showMenu({x:box.right,y:box.bottom});
  };
  // The line the keyboard returns to: the last sign focused or line picked, by any pointer.
  const [cursor,setCursor]=useState<{rows:typeof rows;index:number}>();
  const pick=(index:number,extend:boolean)=>{if(content){setRange({source:content,anchor:extend&&active?active.anchor:index,end:index});setCursor({rows,index});}};
  // Focus on a line sign stays there; otherwise it returns to the diff so the panel keys keep working.
  const clear=()=>{setRange(undefined);dragFrom.current=null;dragY.current=null;if(!document.activeElement?.closest('button.code-sign'))scroll.current?.focus({preventScroll:true});};
  // Held past the top or bottom edge, a drag scrolls the diff and keeps extending to the edge line.
  // NaN until the pointer moves: a plain click near the edge must not scroll.
  const dragY=useRef<number|null>(null);
  const pressY=useRef(0);
  // The release settles the pick on the line under the pointer, so a move that was not delivered before it is not lost.
  const release=useRef((_?:PointerEvent)=>{});
  release.current=e=>{
    if(dragFrom.current===null||!content)return;
    if(e?.type!=='pointerup'){
      const sign=scroll.current?.querySelector<HTMLElement>(`[data-diff-row="${active?.end??dragFrom.current}"] button.code-sign`);
      if(sign)anchorToSign(sign);
      return;
    }
    showMenu({x:e.clientX,y:e.clientY});
    const index=rowAt(document.elementFromPoint(e.clientX,e.clientY));
    if(index>=0&&rows[index].kind!=='header'&&index!==active?.end){setRange({source:content,anchor:dragFrom.current,end:index});setCursor({rows,index});}
  };
  const edgeScroll=useRef(()=>{});
  edgeScroll.current=()=>{
    const pane=scroll.current,y=dragY.current;if(!pane||y===null||dragFrom.current===null||!content)return;
    const box=pane.getBoundingClientRect(),dir=Number.isNaN(y)?0:y>box.bottom-12?1:y<box.top+12?-1:0;
    if(dir){
      // At the bottom of the rendered rows, render the next page as the arrow keys do.
      if(dir>0&&pane.scrollTop+pane.clientHeight>=pane.scrollHeight-2&&limit<rows.length)setLimit(limit+200);
      pane.scrollTop+=dir*12;
      const index=rowAt(document.elementFromPoint(box.left+box.width/2,Math.min(box.bottom-2,Math.max(box.top+2,y))));
      if(index>=0&&rows[index].kind!=='header'){setRange({source:content,anchor:dragFrom.current,end:index});setCursor({rows,index});}
    }
    requestAnimationFrame(()=>edgeScroll.current());
  };
  // A drag belongs to the diff it started in: switching file or scope mid-drag ends it.
  useEffect(()=>{dragFrom.current=null;dragY.current=null;},[content]);
  useEffect(()=>{
    const stop=(e?:PointerEvent)=>{
      release.current(e);
      dragFrom.current=null;dragY.current=null;
    };
    // A move with no button held ends the drag even if its pointerup was lost.
    // Edge scrolling waits for a few pixels of travel, so a click that wobbles is still a click.
    const move=(e:PointerEvent)=>{
      if(dragY.current===null)return;if(!(e.buttons&1)){stop();return;}
      if(!Number.isNaN(dragY.current)||Math.abs(e.clientY-pressY.current)>=4)dragY.current=e.clientY;
    };
    window.addEventListener('pointerup',stop);window.addEventListener('pointercancel',stop);window.addEventListener('pointermove',move);
    return()=>{dragFrom.current=null;dragY.current=null;window.removeEventListener('pointerup',stop);window.removeEventListener('pointercancel',stop);window.removeEventListener('pointermove',move);};
  },[]);
  // One tab stop for all line signs: the cursor above, else the picked end, else the first line.
  const signStop=cursor?.rows===rows?cursor.index:active?active.end:rows.findIndex(row=>row.kind!=='header');
  const moveSign=(from:number,dir:1|-1,extend:boolean)=>{
    let index=from+dir;while(index>=0&&index<rows.length&&rows[index].kind==='header')index+=dir;
    if(index<0||index>=rows.length||!content)return;
    const focus=()=>{
      const sign=scroll.current?.querySelector<HTMLElement>(`[data-diff-row="${index}"] button.code-sign`);
      sign?.focus();
      if(extend&&sign)anchorToSign(sign);
    };
    // Past the rendered rows, show the next page first, as the 다음 200줄 button would.
    if(index>=limit){setLimit(Math.ceil((index+1)/200)*200);requestAnimationFrame(focus);}else focus();
    // Shift+Arrow extends from the line it started on, like Shift+click and Shift+Enter.
    if(extend)setRange({source:content,anchor:active?active.anchor:from,end:index});
  };
  const rowAt=(target:EventTarget|null)=>{const row=(target as Element|null)?.closest?.<HTMLElement>('[data-diff-row]');return row&&scroll.current?.contains(row)?Number(row.dataset.diffRow):-1;};
  const picked=active?rows.slice(start,end+1).filter(row=>row.kind!=='header'):[];
  const pickedRange=()=>{
    // One side only: mixing old and new numbers gives ranges such as 10–4.
    const side=picked.some(row=>row.next!==undefined)?'next':'old';
    const numbers=picked.flatMap(row=>row[side]??[]);
    return numbers.length?numbers[0]===numbers.at(-1)?String(numbers[0]):`${numbers[0]}–${numbers.at(-1)}`:'';
  };
  const fileName=(item:CodeViewResult['files'][number])=>item.path.slice(item.path.lastIndexOf('/')+1);
  const counts=(item:CodeViewResult['files'][number])=>browse?null:item.status==='unchanged'?<span className="code-count">원문</span>:item.binary?<span className="code-count">바이너리</span>
    :item.additions===undefined||item.deletions===undefined?<span className="code-count">미집계</span>
    :<span className="code-count"><b className="add">+{item.additions}</b><b className="del">−{item.deletions}</b></span>;
  // One mark per kind and half percent of height, so a huge diff does not draw a mark per line.
  const marks=useMemo(()=>{
    const marks=[];
    const lastBucket={add:-1,delete:-1};
    for(let index=0;index<rows.length;index++){
      const {kind}=rows[index];
      if(kind!=='add'&&kind!=='delete')continue;
      const bucket=Math.floor(200*index/rows.length);
      if(lastBucket[kind]===bucket)continue;
      lastBucket[kind]=bucket;
      const top=(bucket/2).toFixed(1);
      marks.push(<i key={`${kind} ${top}`} className={kind} style={{top:`${top}%`}}/>);
    }
    return marks;
  },[rows]);
  const pickable=!content?.binary&&rows.some(row=>row.kind!=='header');
  // Highlighting runs once per row, not on every pick or scroll re-render.
  const highlighted=useMemo(()=>new Map<number,string|undefined>(),[rows,lang]);
  const highlight=(index:number)=>{
    if(!highlighted.has(index)){const row=rows[index];highlighted.set(index,row.kind!=='header'&&lang&&hljs.getLanguage(lang)&&row.text.length<8000?hljs.highlight(row.text,{language:lang,ignoreIllegals:true}).value:undefined);}
    return highlighted.get(index);
  };
  const choices=useMemo<SourceChoice[]>(()=>{
    const files:SourceChoice={kind:'files',value:'',label:'파일 탐색'};
    if(!metadata||metadata.git===false)return [files];
    return [
      files,
      {kind:'working',value:'',label:'미커밋 변경'},
      ...(branches.length>1?branches:[]).map(b=>({kind:'branch' as const,value:b.ref,label:branchLabel(b.ref)})),
      ...history.map(c=>({kind:'commit' as const,value:c.id,label:c.id.slice(0,8)+' · '+c.subject})),
    ];
  },[metadata,branches,history]);
  function selectLocal(nextCommit:string,nextBase:string,nextTarget:string,files=false) {
    setActivityHandle(undefined);setOpeningReason(undefined);
    if(browse&&snapshot?.data.folder){savedFile.current=selected;setDirectory(snapshot.data.folder.path);}
    setFilter('');setBrowse(files);setDirectLink(undefined);
    setPr(undefined);setCommit(nextCommit);setBase(nextBase);setTarget(nextTarget);
    setSnapshot(undefined);setContent(undefined);setSelected(undefined);setViewMode('auto');setRevision(n=>n+1);
  }
  function pickSource(choice:SourceChoice) {
    if(choice.kind==='pr'){setOpeningReason(undefined);setActivityHandle(undefined);setRange(undefined);setPr(choice);return;}
    if(choice.kind==='branch'){
      const alternatives=branches.filter(b=>b.ref!==choice.value);
      const defaultBase=alternatives.find(b=>b.ref===base)?.ref
        ?? alternatives.find(b=>b.ref==='refs/heads/main')?.ref ?? alternatives[0]?.ref;
      if(!defaultBase)return;
      selectLocal('',defaultBase,choice.value);
    }else selectLocal(choice.value,'','',choice.kind==='files');
  }
  function refreshCode() {
    if(pr){setPrRefresh(n=>n+1);return;}
    // Invalidate the old origin before the selector can request or open one of its PRs.
    setMetadata(current=>current?.githubRepo?{...current,githubRepo:undefined}:current);
    if(browse){
      if(folder)setDirectory(folder.path);
      setPickerRequested(true);
      pickerNeedsRefresh.current=true;
    }
    refreshRevision.current=revision+1;
    setRevision(revision+1);
  }
  const contextNotice=(activityHandle||browse&&revision===0)?initial.opening?.notice:undefined;
  const openingWarning=openingReason||(initial.opening?.estimated?contextNotice:undefined)||(contextNotice?.includes('러너 연결이 끊겨')?'러너 연결이 끊겼습니다. 다시 연결한 뒤 최근 작업을 눌러 주세요.':contextNotice?.includes('러너 업데이트')?'최근 작업을 열려면 러너를 업데이트하세요.':undefined);
  const comparisonLabel=pr?pr.value.replace('https://github.com/',''):browse?(folder?.path||'작업 폴더'):snapshot?.data.git===false?'Git 없는 작업 폴더':base&&target?`${base.replace(/^refs\/(heads|remotes)\//,'')} (${(content?.baseId??snapshot?.data.baseId??'').slice(0,12)}) → ${target.replace(/^refs\/(heads|remotes)\//,'')} (${(content?.targetId??snapshot?.data.targetId??'').slice(0,12)})`:`${commit?'첫 번째 부모 대비':'HEAD 대비 미커밋'} · ${(commit||content?.head||snapshot?.data.head)?.slice(0,12)??'첫 커밋 전'}`;
  // tabIndex -1: a click on plain text in the panel keeps focus here, so its keys and Escape order still apply.
  return <aside ref={root} className="code-panel" aria-label="코드뷰" tabIndex={-1} onKeyDown={e=>{
    // Portalled dialogs retain their own Escape handler on document.
    if(!e.currentTarget.contains(e.target as Node))return;
    const typing=(e.target as Element).closest('input, textarea, select, [data-desk-input], [data-desk-select]')||(e.target as HTMLElement).isContentEditable;
    // By key position like the desk's own shortcuts, so ㅜ (n) and ㅔ (p) work with a Korean input source.
    const key=latinKey(e.nativeEvent);
    if(!pr&&!typing&&!imeKey(e.nativeEvent)&&!e.metaKey&&!e.ctrlKey&&!e.altKey&&['[',']','n','p'].includes(key)){
      e.preventDefault();e.stopPropagation();
      if(key==='['||key===']'){
        const next=ordered[position+(key===']'?1:-1)];
        if(next&&!e.repeat){
          // The current line or action may disappear as the next file loads.
          scroll.current?.focus({preventScroll:true});
          choose(next);
        }
      }else goHunk(key==='n'?1:-1);
      return;
    }
    if(imeKey(e.nativeEvent)){e.stopPropagation();return;}
    if(!typing && e.shiftKey && e.code==='KeyF')return;
    if(e.key!=='Escape'){
      const help=e.key==='?'&&!e.ctrlKey&&!e.metaKey&&!e.altKey;
      if(!paneToggle(e)&&(e.target!==e.currentTarget||!help))e.stopPropagation();
      return;
    }
    if(e.defaultPrevented||e.repeat)return;
    const select=(e.target as Element).closest('select');
    if(select&&CSS.supports('selector(select:open)')&&select.matches(':open')){
      e.stopPropagation();return; // Keep the native default that dismisses its popup.
    }
    const disclosure=(e.target as Element).closest<HTMLDetailsElement>('details[open]')
      ??Array.from(e.currentTarget.querySelectorAll<HTMLDetailsElement>('details[open]')).find(node=>node.getClientRects().length>0);
    if(disclosure){
      e.preventDefault();e.stopPropagation();disclosure.open=false;
      disclosure.querySelector('summary')?.focus();
      return;
    }
    // Picked lines are let go before the panel closes, like an open disclosure.
    if(active){e.preventDefault();e.stopPropagation();clear();return;}
    // Otherwise let the desk close this panel through its existing close action.
  }}>
    <header><strong>코드뷰</strong><button aria-label="최근 작업 열기" title={contextNotice} onClick={onRecent}>최근 작업</button><span className="code-task" title={title}>{title}</span><GithubCodeMenu taskId={taskId} onDocument={onDocument} pr={pr?.value??''} repositories={activityHandle?initial.opening?.prRepositories:undefined} refreshKey={prRefresh} outlet={outlet}/><button aria-label="코드 새로고침" title={pr?'현재 PR 변경 내용 다시 읽기':browse?'현재 폴더와 선택한 파일 다시 읽기':'커밋·브랜치 목록과 현재 변경 다시 읽기'} disabled={!pr&&loading} onClick={refreshCode}><RefreshCw size={16}/></button><PaneSizeButton name="코드뷰" expanded={expanded} onExpand={onExpand}/><button aria-label="코드 창 닫기" onClick={onClose}><X size={16}/></button></header>
    {openingWarning&&<p className="code-opening-warning" role={openingReason?'alert':'status'}><span title={openingWarning}>{openingWarning}</span>{openingReason&&<button onClick={()=>{setWorktree(null);setDirectory('');selectLocal('','','',true);}}>작업 폴더 열기</button>}</p>}
    {initial.opening?.mode==='ambiguous'&&activityHandle&&<div role="group" aria-label="최근 작업 폴더 선택"><p>여러 작업 폴더를 수정했습니다. 열 작업을 선택해 주세요.</p>{initial.opening.choices?.map(choice=><button key={choice.id} onClick={()=>onChoose(activityHandle,choice.id)}>{choice.label}</button>)}</div>}
    <div className="code-scope-bar">
      <CodeSourceButton repo={metadata?.githubRepo} local={choices} localHint={pickerError||(browse&&pickerRequested&&!metadata?'작업 폴더의 Git 정보 확인 중…':undefined)} onOpen={()=>setPickerRequested(true)} onPick={pickSource}
        label={pr?.label??(browse?'파일 탐색':directLink&&snapshot?.data.git===false?'파일 링크':target?branchLabel(target):commit?history.find(c=>c.id===commit)?.subject??commit.slice(0,8):'미커밋 변경')}/>
      {!pr && target && <label>기준 <Select searchable aria-label="기준 브랜치" value={base} onChange={e=>selectLocal('',e.target.value,target)}>
        {branches.filter(b=>b.ref!==target).map(b=><option key={b.ref} value={b.ref}>{branchLabel(b.ref)}</option>)}
      </Select></label>}
      {snapshot?.data.git!==false&&metadata?.git!==false&&<Select searchable icon={<FolderGit2 size={14}/>} aria-label="코드 worktree" title={pr?'워크트리를 고르면 그 폴더의 변경을 엽니다':snapshot?.data.root} value={pr?'pr':shownTree??sessionWorktree} onChange={e=>changeWorktree(e.target.value===sessionWorktree?null:e.target.value)}>
        {pr&&<option value="pr" disabled>워크트리 선택</option>}
        <option value="" data-description={defaultRoot}>{folderOption(defaultRoot,registered?'등록된 작업 폴더':'세션 작업 폴더')}</option>
        {(shownTree===null||registered&&registered!==session)&&<option value={sessionWorktree} data-description={session}>{folderOption(session,'세션 작업 폴더')}</option>}
        {trees.map(item=><option key={item.path} value={item.path} data-description={item.path}>{treeName(item.path)}</option>)}
      </Select>}
      {!pr&&stats&&snapshot?.data.files.some(file=>file.status!=='unchanged')&&<span className="code-stats" aria-label="비교 범위 변경량">{snapshot!.data.files.filter(file=>file.status!=='unchanged').length}개 변경 파일 <b className="add">+{stats.added}</b> <b className="del">−{stats.deleted}</b>{stats.binary>0&&` · 바이너리 ${stats.binary}개`}{stats.unknown>0&&` · 미집계 ${stats.unknown}개 (합계 제외)`}</span>}
      <div className="code-scope">
        <span className="code-root" title={snapshot?.data.root}>{snapshot?.data.root??'작업 폴더 확인 중…'}</span>
        <small title={comparisonLabel}>{comparisonLabel} · 읽기 전용</small>
      </div>
    </div>
    {pr?<section className={wrap?"code-pr-pane wrap":"code-pr-pane"} ref={setOutlet}/>:<>
    {pickerError&&!listError&&!openingReason&&<p role="alert">커밋·브랜치 목록 갱신 실패: {pickerError}</p>}
    {listError&&<p role="alert">목록 갱신 실패: {listError}{snapshot?' · 마지막으로 읽은 목록입니다.':''}</p>}
    {(listError===REGISTERED_WORKTREE_UNAVAILABLE || (listError && worktree && !snapshot))&&<button onClick={()=>changeWorktree(null)}>세션 작업 폴더 보기</button>}
    <div className="code-main">
      <nav className="code-files" aria-label={browse||folder?'작업 폴더 파일':'변경 파일'} ref={nav}>
        {folder?.path&&<button className="code-file" onClick={()=>openFolder(folder.path.split('/').slice(0,-1).join('/'))}>↑ 상위 폴더</button>}
        {folder?.directories.map(dir=><button className="code-file" key={dir} title={dir} onClick={()=>openFolder(dir)}>▸ {dir.split('/').at(-1)}/</button>)}
        {snapshot&&snapshot.data.files.length>6&&<input className="code-file-filter" aria-label="파일 찾기" placeholder="파일 찾기" value={filter} onChange={e=>setFilter(e.target.value)}
          onKeyDown={e=>{if(e.key==='Escape'&&filter&&!imeKey(e.nativeEvent)){e.preventDefault();e.stopPropagation();setFilter('');}}}/>}
        {snapshot&&!browse&&!snapshot.data.files.length&&!folder?.directories.length&&!listing&&<p>{folder?'이 폴더에 표시할 파일이 없습니다.':'변경 파일 없음'}</p>}
        {query&&!shown.length&&<p>맞는 파일 없음</p>}
        {shown.map(([folder,items])=><div key={folder} className="code-dir">
          {folder&&<div className="code-dir-name" title={folder}>{folder}</div>}
          {items.map(item=><button key={keyOf(item)} type="button" className="code-file" aria-pressed={keyOf(item)===selected} data-file-key={keyOf(item)} title={item.path} onClick={()=>choose(item)} onContextMenu={event=>showFileMenu(event,item)}>
            {!browse&&<span className={`code-status ${item.status}`} aria-label={STATUS[item.status][1]}>{STATUS[item.status][0]}</span>}<span className="code-file-name">{fileName(item)}</span>{counts(item)}
          </button>)}
        </div>)}
      </nav>
      <CodeFileDivider/>
      <section className="code-view">
        {file&&<div className="code-file-head">
          <button aria-label="이전 파일" title="이전 파일 ([)" disabled={position<=0} onClick={()=>choose(ordered[position-1])}><ChevronUp size={15}/></button>
          <button aria-label="다음 파일" title="다음 파일 (])" disabled={position>=ordered.length-1} onClick={()=>choose(ordered[position+1])}><ChevronDown size={15}/></button>
          <span className="code-path" title={file.path} tabIndex={-1} onContextMenu={event=>{if(window.getSelection()?.isCollapsed!==false)showFileMenu(event,file);}}>{file.path.includes('/')&&<span>{file.path.slice(0,file.path.lastIndexOf('/')+1)}</span>}<b>{fileName(file)}</b></span>
          {(format||content?.binary||file.binary)&&<button type="button" aria-label="파일 렌더링" disabled={!format||!onDocument||rendering} onClick={()=>void render()} title={!format?'렌더링을 지원하지 않는 파일 형식입니다':file.status==='deleted'?'삭제 전 버전 렌더링':'선택한 파일 렌더링'}>{rendering?'렌더링 중…':'렌더링'}</button>}
          {position>=0&&<small>{position+1} / {ordered.length}</small>}{counts(file)}
          {hunks.length>1&&<span className="code-hunks"><button aria-label="이전 헝크" title="이전 헝크 (p)" disabled={hunk<=0} onClick={()=>goHunk(-1)}><ChevronUp size={15}/></button><small>헝크 {hunk+1} / {hunks.length}</small><button aria-label="다음 헝크" title="다음 헝크 (n)" disabled={hunk>=hunks.length-1} onClick={()=>goHunk(1)}><ChevronDown size={15}/></button></span>}
          {!browse&&!commit&&!base&&!target&&isCodeFile(file.path)&&<button disabled={loading||file.status==='unchanged'} aria-label={content?.source!==undefined?'diff 보기':'파일 원문 보기'} onClick={()=>setViewMode(content?.source!==undefined?'diff':'source')}>{content?.source!==undefined?'diff':'원문'}</button>}
          <button aria-label="긴 줄 줄바꿈" aria-pressed={wrap} title="긴 줄 줄바꿈" onClick={()=>setDiffWrap(!wrap)}><WrapText size={15}/></button>
        </div>}
        {fileNotice&&<p role="status">{fileNotice}</p>}
        {error&&<p role="alert">{error}</p>}
        {loading&&<p role="status">파일을 불러오는 중…</p>}
        <div className="code-diff-area">
          <div className={`${wrap?'code-diff wrap':'code-diff'}${onQuote?' pickable':''}`} ref={scroll} tabIndex={0} aria-label={browse||content?.source!==undefined?'파일 원문':'파일 diff'} onScroll={e=>{
            followHunk();
            if(e.currentTarget.scrollTop!==menuScroll.current.top||e.currentTarget.scrollLeft!==menuScroll.current.left){
              const focused=document.activeElement;
              if(focused?.closest('.selection-actions')&&focused.closest('.code-view')===e.currentTarget.closest('.code-view'))e.currentTarget.focus({preventScroll:true});
              setMenuPoint(undefined);
            }
          }}
            onPointerDown={e=>{
              pointer.current=e.pointerType;
              // A finger drag scrolls; touch picks on tap (see onClick).
              if(!onQuote||e.button!==0||!content||e.pointerType==='touch')return;
              const index=rowAt(e.target);
              if(index<0||rows[index]?.kind==='header')return;
              e.preventDefault();scroll.current?.focus({preventScroll:true});
              setMenuPoint(undefined);pick(index,e.shiftKey);dragFrom.current=e.shiftKey&&active?active.anchor:index;
              dragY.current=NaN;pressY.current=e.clientY;requestAnimationFrame(()=>edgeScroll.current());
            }}
            onPointerOver={e=>{
              if(dragFrom.current===null||!(e.buttons&1)||!content)return;
              const index=rowAt(e.target);
              if(index>=0&&rows[index].kind!=='header'){setRange({source:content,anchor:dragFrom.current,end:index});setCursor({rows,index});}
            }}
            onClick={e=>{
              // A tap picks a line; a second tap extends to it, since a finger has no Shift.
              if(!onQuote||pointer.current!=='touch'||e.detail===0)return;
              const index=rowAt(e.target);
              if(index>=0&&rows[index]?.kind!=='header'){pick(index,!!active);showMenu({x:e.clientX,y:e.clientY,touch:true});}
            }}>
            {browse&&snapshot&&!file&&!loading&&!error&&!listError&&<p>{snapshot.data.files.length?'목록에서 읽을 파일을 선택해 주세요.':folder?.directories.length?'하위 폴더를 선택해 주세요.':'빈 폴더입니다.'}</p>}
            {!browse&&!loading&&!error&&!listError&&!snapshot?.data.files.length&&<p>{folder?'폴더를 선택해 파일을 찾아보세요.':base&&target?'두 브랜치 사이에 변경된 파일이 없습니다.':commit?'이 커밋에서 변경된 파일이 없습니다.':'미커밋 변경이 없습니다.'}</p>}
            {binaryFormat||content?.binary?<p>텍스트로 표시할 수 없는 파일입니다.{!format&&' 렌더링을 지원하지 않는 파일 형식입니다.'}</p>:rows.slice(0,limit).map((row,index)=>{
              const html=highlight(index);
              const sign=row.kind==='add'?'+':row.kind==='delete'?'-':'';
              // The sign is a button for the keyboard: Enter picks the line, Shift+Enter extends to it.
              return <div key={index} data-diff-row={index} className={`code-line ${row.kind}${index===linkedRow?' linked-line':''}${index>=start && index<=end?' quoted':''}`}>{content?.source===undefined&&<span className="code-number">{row.old??''}</span>}<span className="code-number">{row.next??''}</span>
                {onQuote&&row.kind!=='header'
                  ?<button type="button" className="code-sign" aria-label={`${content?.source!==undefined?'원문':'diff'} ${index+1}번째 줄 선택`} aria-pressed={index>=start&&index<=end} tabIndex={index===signStop?0:-1} onFocus={()=>setCursor({rows,index})}
                    onClick={e=>{if(e.detail===0){pick(index,e.shiftKey);anchorToSign(e.currentTarget);}}}
                    onKeyDown={e=>{if((e.key==='ArrowDown'||e.key==='ArrowUp')&&!e.altKey&&!e.metaKey&&!e.ctrlKey){e.preventDefault();moveSign(index,e.key==='ArrowDown'?1:-1,e.shiftKey);}}}>{sign}</button>
                  :<span className="code-sign">{sign}</span>}
                {html===undefined?<code>{row.text||' '}</code>:<code dangerouslySetInnerHTML={{__html:html||' '}}/>}</div>;
            })}
            {rows.length>limit&&<button className="code-more" onClick={()=>setLimit(n=>n+200)}>다음 200줄 표시 ({rows.length-limit}줄 남음)</button>}
          </div>
          {marks.length>0&&<div className="code-minimap" aria-hidden onClick={e=>{
            scroll.current?.focus({preventScroll:true});
            const box=e.currentTarget.getBoundingClientRect();
            reveal(Math.max(0,Math.min(rows.length-1,Math.floor(rows.length*(e.clientY-box.top)/box.height))));
          }}>{marks}</div>}
        </div>
        {/* Mounted while nothing is picked too, so the chosen template and sent state outlive a pick. */}
        {onQuote&&onSend&&<SelectionPopup withinPanel point={active?menuPoint:undefined}><CodeActions taskId={taskId} quote={active?selectedQuote():undefined} quoteWithoutSource={active?selectedQuote(false):undefined} anchor={active?.anchor} count={picked.length} range={`${file?fileName(file):''} ${pickedRange()}`.trim()}
          onQuote={text=>{onQuote(text);setRange(undefined);}} onSend={onSend} onClear={clear}
          onCopy={control=>writeClipboardText(copySelection(),control)}/></SelectionPopup>}
        {onQuote&&onSend&&pickable&&<p className="code-hint"><Quote size={13}/>{matchMedia('(pointer: coarse)').matches?'줄을 눌러 고르고 다른 줄을 눌러 범위를 늘리면':'줄을 드래그해 고르면'} 입력창에 인용하거나 바로 전송할 수 있습니다</p>}
      </section>
    </div>
    </>}
    {fileMenu}
  </aside>;
});
