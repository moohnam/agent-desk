import {EditorInput,type DeskInput} from './EditorInput.tsx';
import {composeEnterAction} from './composeSubmit.ts';
import {useEnterSends} from './booleanSetting.ts';
import {useReadingClass} from './reading.ts';
import {Markdown} from './Markdown.tsx';
import {CopyButton} from './CopyButton.tsx';
import {Members,ThreadAccessDialog,type Act} from './SharedManage.tsx';
import {visibilityLabel} from './sharedProjects.ts';
import {ThreadFrame,ThreadFeed,ThreadHeader} from './ThreadLayout.tsx';
import {useLinks,linkRequest,type SharedTarget} from './collaborationLinks.ts';
import {useEffect,useRef,useState} from 'react';
import {Select} from './Select.tsx';
import {inheritedRequests,writeRequested,type ProjectState,type LineReference,type RecordEntry,type DirectoryPage,type RunState} from '../../shared/collaboration.ts';
import './styles.css';
import './collaboration.css';

export function connect(origin:string,secret:string){
  return async (action:string,args:Record<string,unknown>={})=>{
    const r=await fetch(origin+'/rpc',{method:'POST',redirect:'error',credentials:'omit',
      referrerPolicy:'no-referrer',signal:AbortSignal.timeout(30000),
      headers:{'content-type':'application/json',authorization:'Bearer '+secret},
      body:JSON.stringify({...args,action})});
    const data=await r.json();
    if(!r.ok)throw Error(data.error);
    return data;
  };
}
type Call=ReturnType<typeof connect>;
const states:Record<RunState,string>={running:'진행 중',queued:'대기',stopping:'종료 확인 중',confirm:'다시 확인',cancelled:'취소',done:'완료',failed:'실패'};
type State=ProjectState & {approvals:{id:string;seq:number;proposal:unknown}[];problems?:{seq:number;text:string}[]};
type FileView={path:string;text:string;revision:string};
type Action=Act;

function ProjectFiles({project,call,open,revision}:{project:string;call:Call;open:(path:string)=>void;revision:number}){
  const [folder,setFolder]=useState('');
  const [cursors,page]=useState<string[]>(['']);
  const [reload,refresh]=useState(0);
  const [data,setData]=useState<DirectoryPage>();
  const [error,setError]=useState('');
  const after=cursors.at(-1);
  useEffect(()=>{
    let live=true;
    setError('');
    void call('browse',{project,folder,after}).then(result=>{
      if(live)setData(result);
    }).catch(e=>{if(live){setData(undefined);setError(String(e));}});
    return ()=>{live=false;};
  },[call,project,folder,after,reload,revision]);
  function navigate(path:string){
    setData(undefined);setFolder(path);page(['']);
  }
  return <>
    <h3>프로젝트 파일</h3>
    {folder&&<button className="ws-item" onClick={()=>navigate(folder.split('/').slice(0,-1).join('/'))}>↑ 상위 폴더 · {folder}</button>}
    {error?<p role="alert">{error}</p>:!data?<p>목록을 불러오는 중…</p>:!data.items.length?<p>{after?'이 페이지에 파일이 없습니다.':'빈 폴더입니다.'}</p>:null}
    {data?.items.map(({name,directory})=>{
      const path=folder?folder+'/'+name:name;
      return <button className="ws-item" key={name} onClick={()=>directory?navigate(path):open(path)}>{name}{directory?'/':''}</button>;
    })}
    <div className="ws-row">
      {after&&<button className="btn" onClick={()=>{setData(undefined);page(cursors.slice(0,-1));}}>이전 페이지</button>}
      {data?.next&&<button className="btn" onClick={()=>{setData(undefined);page([...cursors,data.next!]);}}>다음 페이지</button>}
      <button className="btn" onClick={()=>refresh(n=>n+1)}>파일 새로고침</button>
    </div>
  </>;
}

function Workspace({project,call,onDraft,initialThread,link}:{link?:SharedTarget["link"];project:string;initialThread?:string;call:Call;onDraft?:(dirty:boolean)=>void}){
  const editor=useRef<DeskInput|null>(null);
  const reading=useReadingClass('chat');
  const enterSends=useEnterSends();
  const feed=useRef<HTMLDivElement>(null);
  const follow=useRef(true);
  const [thread,setThread]=useState(initialThread??''),[state,setState]=useState<State>();
  const [error,setError]=useState(''),[members,setMembers]=useState(false);
  const [draft,setDraft]=useState(''),[pickedEngine,setEngine]=useState<string>(),[busy,setBusy]=useState(false);
  const [file,setFile]=useState<FileView>(),[reference,select]=useState<LineReference>();
  useEffect(()=>{onDraft?.(!!draft||busy);},[draft,busy,onDraft]);
  const [dialog,setDialog]=useState<'create'|'access'|'fork'>();
  const [title,rename]=useState('');
  const [revision,reload]=useState(0);
  const [loadError,setLoadError]=useState('');
  const [takeover,setTakeover]=useState<number>();
  const request=useRef({key:'',payload:''}),fileLoad=useRef(0);
  useEffect(()=>{
    let live=true,loading=false,checkMembership=false;
    const entries:RecordEntry[]=[];
    async function refresh(){
      if(loading)return;
      loading=true;
      try{
        if(checkMembership){
          const list:State=await call('state',{project,thread:'',after:0});
          if(!live)return;
          if(!list.threads.some(t=>t.id===thread)){go(list.threads[0]?.id??'');return;}
          checkMembership=false;
        }
        const next:State=await call('state',{project,thread,after:entries.at(-1)?.id??0});
        if(!live)return;
        if(!thread&&next.threads.length){go(next.threads[0].id);return;}
        if(thread&&!next.threads.some(t=>t.id===thread)){go(next.threads[0]?.id??'');return;}
        entries.push(...next.entries);
        setLoadError('');
        setState({...next,entries:entries.slice()});
      }catch(e){
        if(!live)return;
        checkMembership=!!thread;
        entries.length=0;
        fileLoad.current++;
        select(undefined);setFile(undefined);setDialog(undefined);
        setLoadError(String(e));setState(undefined);
      }
      finally{loading=false;}
    }
    void refresh();const timer=setInterval(refresh,1500);
    return ()=>{live=false;clearInterval(timer);};
  },[thread,project,call,revision]);
  const go=(id:string)=>{
    fileLoad.current++;
    follow.current=true;setThread(id);setState(undefined);setLoadError('');setError('');setDialog(undefined);
    setFile(undefined);setTakeover(undefined);select(undefined);setDraft('');setEngine(undefined);
  };
  const act:Action=(action,args,then)=>{
    if(busy)return;
    setBusy(true);setError('');
    void call(action,{project,...args}).then(value=>then?.(value)).catch(e=>setError(String(e))).finally(()=>setBusy(false));
  };
  function open(path:string){
    const seq=++fileLoad.current;
    void call('source',{project,path}).then(data=>{
      if(seq===fileLoad.current){setFile({path,...data});select(undefined);}
    }).catch(e=>setError(String(e)));
  }
  useEffect(()=>{
    if(feed.current&&follow.current)feed.current.scrollTop=feed.current.scrollHeight;
  },[thread,state?.entries.at(-1)?.id]);
  if(!state)return <p role="status">{loadError||'작업공간을 불러오는 중…'}</p>;
  const current=state.threads.find(t=>t.id===thread);
  const access=current?.access;
  const me=state.members.find(m=>m.id===state.me)!;
  const who=(id:string)=>state.members.find(m=>m.id===id)?.name??'이전 멤버';
  const target=state.turns.find(t=>t.seq===takeover&&t.state==='running');
  const canTakeOver=target&&me.role!=='Viewer';
  const engine=pickedEngine??state.turns.findLast(t=>t.author===state.me)?.engine??'codex';
  const mayLeave=()=>!draft||confirm('작성 중인 글을 버리고 이동할까요?');
  const blocked=busy||(takeover!==undefined&&!canTakeOver)||!draft.trim()||(writeRequested(draft)&&me.role==='Viewer');
  const send=()=>{
    if(blocked)return;
    const payload=JSON.stringify([thread,engine,draft,reference,takeover]);
    if(request.current.payload!==payload)request.current={payload,key:crypto.randomUUID()};
    act('submit',{input:{thread,engine,text:draft,key:request.current.key,reference,takeover}},()=>{
      request.current.payload='';setDraft('');select(undefined);setTakeover(undefined);
    });
  };
  return <main className="ws-grid">
    <aside>
      <div className="ws-row"><b>{me.name} · {me.role}</b></div>
      {!current&&<button className="btn" onClick={()=>setMembers(true)}>멤버 및 권한</button>}
      <h3>공유 스레드</h3>
      {state.threads.map(t=><button key={t.id} className="ws-item" aria-current={thread===t.id} disabled={busy}
        onClick={()=>{if(t.id!==thread&&mayLeave())go(t.id);}}>{t.parent?'↳ ':''}{t.number!==undefined?`#${t.number} · `:''}{t.title}</button>)}
      <div className="ws-row">{['새 스레드','포크'].map((label,i)=><button className="btn" key={label} disabled={!!draft||busy||(i===1&&!current)}
        onClick={()=>{
          setError('');rename('');setDialog(i?'fork':'create');
        }}>{label}</button>)}</div>
      {(dialog==='fork'||(dialog==='create'&&!state.canSetThreadAccess))&&<form onSubmit={e=>{
        e.preventDefault();if(!busy&&title.trim()&&mayLeave())act('fork',{title:title.trim(),parent:dialog==='fork'?thread:undefined},go);
      }}>
        <input autoFocus required className="input" placeholder="스레드 이름" value={title} onChange={e=>rename(e.target.value)}/>
        <button className="btn" disabled={busy} type="button" onClick={()=>setDialog(undefined)}>취소</button>
        <button className="btn primary" disabled={busy||!title.trim()}>만들기</button>
      </form>}
    {((dialog==='create'&&state.canSetThreadAccess)||(dialog==='access'&&access))&&<ThreadAccessDialog key={dialog==='create'?'create':JSON.stringify(access)}
      me={state.me} members={state.members} access={dialog==='access'?access:undefined} busy={busy} error={error}
      close={()=>{if(!busy)setDialog(undefined);}}
      save={(visibility,users,title)=>{
        if(dialog==='create'){
          if(mayLeave())act('createThread',{title,visibility,users},go);
          return;
        }
        if(dialog==='access'&&access)act('access',{thread,visibility,users,version:access.version},()=>{setDialog(undefined);reload(v=>v+1);});
      }}/>}
      <ProjectFiles project={project} call={call} open={open} revision={state.entries.findLast(e=>e.kind==='change')?.id??0}/>
    </aside>
    <ThreadFrame focused className="thread">
      {!current?<ThreadFeed className="ws-log"><p>볼 수 있는 공유 스레드가 없습니다.</p>{error&&<p role="alert">{error}</p>}</ThreadFeed>:<>
      <ThreadHeader meta={<><span>실행 · 내 허브</span><span>{me.name} · {me.role}</span></>}><h2>{current.title}</h2>
        <button className="btn" onClick={()=>{setError('');setMembers(true);}}>멤버 및 권한</button>
        {access&&<button className="btn" title="스레드 공개 범위" disabled={busy} onClick={()=>{setError('');setDialog('access');}}>
          {visibilityLabel(access)}
        </button>}
      </ThreadHeader>
      <ThreadFeed ref={feed} onScroll={e=>{const f=e.currentTarget;follow.current=f.scrollHeight-f.scrollTop-f.clientHeight<32;}}>
        <div className="thread-content">
        {!state.entries.length&&<p className="muted">메시지를 보내면 본인의 러너에서 선택한 모델을 실행합니다.</p>}
        {state.entries.map((e,i)=>{
          const kind=e.kind==='question'?'user':e.kind==='answer'?'assistant':'alert';
          const person=who(e.author);
          const model=e.engine??state.turns.find(t=>t.seq===e.seq)?.engine;
          return <article key={e.id} className={['post',kind,kind==='user'&&'own-prompt',i>0&&'chain-up',i+1<state.entries.length&&'chain-down'].filter(Boolean).join(' ')}>
            <div className="av-wrap"><div className={'av '+kind}>{Array.from(kind==='user'?person:model??'!')[0]}</div></div>
            <div className="main">
              <div className="ph"><span className="name">{person}</span><span className="handle">{model} · #{e.seq} · {{question:'요청',answer:'답변',change:'파일 변경',failure:'실패',stop:'중단'}[e.kind]}</span>
                <span className="spacer"/><CopyButton text={e.text} label="메시지 Markdown 원문 복사" className="reference-button"/>
              </div>
              {e.reference&&<button className="btn" onClick={()=>open(e.reference!.path)}>{e.reference.path} · {e.reference.line}행</button>}
              {e.kind==='failure'&&state.problems?.filter(p=>p.seq===e.seq).map(p=><p key={p.seq}><b>나에게만 표시</b> · {p.text}</p>)}
              {kind==='alert'?<pre>{e.text}</pre>:<div className={'body md '+reading}><Markdown text={e.text} emoji linkPolicy={{kind:'external'}}/></div>}
            </div>
          </article>;
        })}
        </div>
      </ThreadFeed>
      <footer className="reply-box">
        {state.turns.filter(t=>['queued','running','confirm','stopping'].includes(t.state)).map(t=><div className="ws-row" key={t.seq}>
          <span>#{t.seq} {who(t.author)} · {t.engine} · {t.write?'쓰기':'읽기'} · {states[t.state]}</span>
          {t.state==='running'&&me.role!=='Viewer'&&<button className="btn" onClick={()=>setTakeover(t.seq)}>인수 준비</button>}
          {t.state==='confirm'&&t.author===me.id&&<button className="btn" onClick={()=>reference?.path===t.reference?.path&&reference?
            act('confirm',{seq:t.seq,reference},()=>select(undefined)):open(t.reference!.path)}>{reference?'선택한 줄로 재확인':'파일 열고 다시 선택'}</button>}
          {(me.id===t.author||me.role==='Owner')&&t.state!=='stopping'&&<button className="btn" onClick={()=>act('cancel',{seq:t.seq})}>취소</button>}
        </div>)}
        {state.approvals.filter(a=>state.turns.some(t=>t.seq===a.seq&&t.state==='running')).map(a=><div key={a.id}><b>#{a.seq} 실행 확인</b><pre>{JSON.stringify(a.proposal,null,2)}</pre>
          {[true,false].map(allow=><button className="btn" key={String(allow)} onClick={()=>act('approve',{id:a.id,allow})}>{allow?'허용':'거절'}</button>)}</div>)}
        {error&&<div role="alert">{error}</div>}
        {reference&&<button className="btn" onClick={()=>select(undefined)}>{reference.path} · {reference.line}행 ×</button>}
        {takeover&&<div>
          <button className="btn danger" onClick={()=>setTakeover(undefined)}>#{takeover} 인수 취소 ×</button>
          {canTakeOver?<><b> 남은 작업과 새 요청을 함께 수행합니다.</b>
            {inheritedRequests(target.seq,seq=>state.turns.find(t=>t.seq===seq)).map(r=>
              <pre key={r.seq}>#{r.seq} {who(r.author)} · {r.text}</pre>)}
            <small>내 계정과 권한을 사용합니다. 수정하려면 새 요청 맨 앞에 #write를 붙이세요.</small>
          </>:<p role="alert">{target?'Viewer는 작업을 인수할 수 없습니다.':'인수 대상이 종료되었습니다.'} 인수를 취소해 주세요.</p>}
        </div>}
        <EditorInput id="shared-reply" label="요청" inputRef={editor} rows={3} disabled={busy} placeholder="읽기 전용 · 수정은 #write로 시작" value={draft} onChange={setDraft}
          onKey={(e,mode)=>{
            if(composeEnterAction(e,enterSends,mode.insert,false)==='send'){e.preventDefault();if(!e.repeat)send();}
          }}/>
        <div className="ws-row"><Select className="input" aria-label="엔진" value={engine} onChange={e=>setEngine(e.target.value)}>
          <option value="codex">Codex</option><option value="claude">Claude</option></Select>
          <span>{writeRequested(draft)?'이번 요청만 쓰기':'읽기 전용'}</span>
          <button className="btn primary" disabled={blocked} onClick={send}>{takeover?'중단하고 인수':'전송'}</button>
        </div>
      </footer>
      </>}
    </ThreadFrame>
    {file&&<aside>
      <button className="btn" onClick={()=>setFile(undefined)}>파일 닫기</button>
      <div className="ws-row"><b>{file?.path??'파일 보기'}</b>{file&&<button className="btn" onClick={()=>open(file.path)}>새로고침</button>}</div>

      {file?.text.split('\n').map((line,i)=><button key={i} className="ws-line" aria-pressed={reference?.line===i+1}
        onClick={()=>select({path:file.path,line:i+1,revision:file.revision})}><small>{i+1}</small>{line}</button>)}
    </aside>}
    {members&&<Members link={link} busy={busy} error={error} state={state} act={act} close={()=>setMembers(false)}/>}
  </main>;
}

type Projects={id:string;name:string}[];
export function Collaboration({call,initial,onDraft,target,onClose}:{onClose?:()=>void;call:Call;initial?:Projects;onDraft?:(dirty:boolean)=>void;target?:SharedTarget}){
  const [projects,list]=useState(initial),[project,choose]=useState(target?.project??initial?.[0]?.id??''),[error,setError]=useState('');
  const [dirty,setDirty]=useState(false);

  useEffect(()=>onDraft?.(dirty),[dirty,onDraft]);
  useEffect(()=>{
    let live=true;
    const load=()=>void call('projects').then((items:Projects)=>{
      if(!live)return;
      list(items);choose(old=>old||items[0]?.id||'');
    }).catch(e=>{if(live)setError(String(e));});
    if(!initial)load();
    const interval=setInterval(load,15000);
    return ()=>{live=false;clearInterval(interval);};
  },[call,initial]);
  return <div className="ws-shell"><header className="ws-row"><strong>Agent Desk</strong> {target?.link.address??'공유 작업공간'}
    {project&&<Select className="input" aria-label="프로젝트" value={project} onChange={e=>{if(!dirty||confirm('작성 중인 글이나 진행 중인 요청이 있습니다. 프로젝트를 바꿀까요?'))choose(e.target.value);}}>
      {projects?.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</Select>}
    {onClose&&<button className="btn" data-close-shared onClick={onClose}>스레드 닫기</button>}
  </header>{project?<Workspace link={target?.link} key={project} project={project} initialThread={target?.project===project?target.thread:undefined} call={call} onDraft={setDirty}/>:<p>{error||(projects?'초대받은 프로젝트가 없으면 오너에게 공개키 등록을 요청하세요.':'프로젝트를 불러오는 중…')}</p>}</div>;
}

// Keeps the capability out of the hub, URL history and persistent storage.
export function CollaborationPane({onClose,target,onDraft}:{onDraft:(dirty:boolean)=>void;onClose:()=>void;target?:SharedTarget}){
  const links=useLinks(!target);
  const [selected,select]=useState(target);
  const [session,setSession]=useState<{call:Call;initial:Projects} | undefined>(()=>target?{
    call:(action,args)=>linkRequest(target.link.id,{...args,action}),initial:target.link.projects
  }:undefined);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const input=useRef<HTMLInputElement>(null);
  async function pair(){
    const match=input.current?.value.trim().match(/^http:\/\/127\.0\.0\.1:(\d{4,5})\/#([a-f0-9]{64})$/);
    if(!match||Number(match[1])<1024||Number(match[1])>65535||Number(match[1])===Number(location.port)){
      setError('개인 러너가 출력한 로컬 주소 전체를 입력하세요.');return;
    }
    const rpc=connect('http://127.0.0.1:'+match[1],match[2]);
    setBusy(true);setError('');
    try{
      const initial=await rpc('projects');
      if(!Array.isArray(initial))throw Error();
      setSession({call:rpc,initial});
    }catch{setError('개인 러너의 실행 상태와 주소, 허용한 데스크 주소를 확인하세요.');}
    finally{setBusy(false);}
  }
  if(session)return <Collaboration {...session} target={selected} onDraft={onDraft} onClose={onClose}/>;
  return <section className="column ws-pair">
    <header className="ws-row">공유 작업공간 <button className="btn" data-close-shared onClick={onClose}>닫기</button></header>
    <form className="form" onSubmit={e=>{e.preventDefault();if(!busy)void pair();}}>
      {links.map(link=><fieldset key={link.id} disabled={!link.connected} className="field">
        <legend>{link.address} · {link.connected?'이 허브에서 실행':'연결 대기'}</legend>
        {link.projects.map(project=><button type="button" className="btn" key={project.id} onClick={()=>{
          select({link,project:project.id});
          setSession({call:(action:string,args?:Record<string,unknown>)=>linkRequest(link.id,{...args,action}),initial:link.projects});
        }}>{project.name}</button>)}
      </fieldset>)}
      <label className="field"><span className="lbl">개인 러너 연결 주소</span>
        <input disabled={busy} ref={input} className="input" autoComplete="off" type="password" placeholder="http://127.0.0.1:4451/#…" required/>
      </label>
      <p className="muted small">이 기기에서 실행한 개인 러너의 주소를 붙여 넣으세요. 주소는 이 창을 닫으면 잊어버립니다.</p>
      {error&&<p role="alert">{error}</p>}
      <button className="btn primary" disabled={busy}>{busy?'연결 중…':'연결'}</button>
    </form>
  </section>;
}
