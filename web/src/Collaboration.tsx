import {useEffect,useRef,useState} from 'react';
import {Modal} from './Modal.tsx';
import {Select} from './Select.tsx';
import {writeRequested,type ProjectState,type LineReference,type RecordEntry,type RunState} from '../../shared/collaboration.ts';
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
type State=ProjectState & {approvals:{id:string;seq:number;proposal:unknown}[]};
type FileView={path:string;text:string;revision:string};
type Action=(name:string,args:Record<string,unknown>,then?:(result:any)=>void)=>void;

function Members({state,act,close,error}:{error:string;state:State;act:Action;close:()=>void}){
  const owner=state.members.some(m=>m.id===state.me&&m.role==='Owner');
  const [name,setName]=useState(''),[key,setKey]=useState(''),[role,setRole]=useState('Viewer');
  const label=(id:string)=>state.members.find(m=>m.id===id)?.name??id;
  return <Modal title={state.name+' · 멤버 및 권한'} onClose={close} wide>
    <div className="ws-members">{error&&<div role="alert">{error}</div>}
      <p>기본은 읽기 전용입니다. Owner와 Editor만 문장 맨 앞에 <code>#write</code>를 붙여 한 요청의 편집과 명령을 허용할 수 있습니다.</p>
      {state.members.map(m=><div className="ws-row" key={m.id}><b>{m.name}{m.id===state.me?' (나)':''}</b><small>{m.role}</small>
        {owner&&m.id!==state.me&&<>{[m.role==='Editor'?'Viewer':'Editor','Owner',null].map(r=>
          <button className="btn" key={r??'remove'} onClick={()=>{
            if(confirm(m.name+' 님의 권한을 '+(r??'회수')+' 상태로 변경할까요?'))act('role',{user:m.id,role:r});
          }}>{r==='Owner'?'소유권 이전':r??'접근 회수'}</button>)}</>}</div>)}
      {owner&&<>
        <h3>SSH 공개키로 초대</h3>
        <div className="ws-row"><input className="input" placeholder="이름" value={name} onChange={e=>setName(e.target.value)}/>
        <Select className="input" aria-label="초대 역할" value={role} onChange={e=>setRole(e.target.value)}><option>Viewer</option><option>Editor</option></Select></div>
        <textarea className="input" placeholder="SSH 공개키 한 줄" value={key} onChange={e=>setKey(e.target.value)}/>
        <button className="btn primary" disabled={!name||!key} onClick={()=>act('invite',{name,key,role},()=>{setName('');setKey('');})}>초대</button>
        <details><summary>변경 이력</summary>{state.audit.map(c=><p key={c.id}>{new Date(c.at).toLocaleString()} · {label(c.actor)} → {label(c.subject)} · {c.action}</p>)}</details>
      </>}
    </div>
  </Modal>;
}

function Workspace({project,call,onDraft}:{project:string;call:Call;onDraft?:(dirty:boolean)=>void}){
  const [thread,setThread]=useState(''),[state,setState]=useState<State>();
  const [error,setError]=useState(''),[members,setMembers]=useState(false);
  const [draft,setDraft]=useState(''),[engine,setEngine]=useState('codex'),[busy,setBusy]=useState(false);
  const [paths,setPaths]=useState<string[]>([]),[file,setFile]=useState<FileView>(),[reference,select]=useState<LineReference>();
  useEffect(()=>{onDraft?.(!!draft||busy);},[draft,busy,onDraft]);
  const [takeover,setTakeover]=useState<number>();
  const version=useRef(-1),request=useRef({key:'',payload:''}),fileLoad=useRef(0);
  useEffect(()=>{
    let live=true,loading=false;
    const entries:RecordEntry[]=[];
    async function refresh(){
      if(loading)return;
      loading=true;
      try{
        const next:State=await call('state',{project,thread,after:entries.at(-1)?.id??0});
        if(!live)return;
        if(!thread){setThread(next.threads[0].id);return;}
        entries.push(...next.entries);
        setState({...next,entries:entries.slice()});
        if(version.current!==entries.length){
          version.current=entries.length;
          const files=await call('files',{project});
          if(live)setPaths(files);
        }
      }catch(e){if(live){version.current=-1;fileLoad.current++;select(undefined);setError(String(e));setState(undefined);setFile(undefined);setPaths([]);}}
      finally{loading=false;}
    }
    void refresh();const timer=setInterval(refresh,1500);
    return ()=>{live=false;clearInterval(timer);};
  },[thread,project,call]);
  const go=(id:string)=>{version.current=-1;fileLoad.current++;setFile(undefined);setThread(id);setState(undefined);setTakeover(undefined);select(undefined);setDraft('');};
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
  if(!state)return <p role="status">{error||'작업공간을 불러오는 중…'}</p>;
  const me=state.members.find(m=>m.id===state.me)!;
  const who=(id:string)=>state.members.find(m=>m.id===id)?.name??'이전 멤버';
  const send=()=>{
    const payload=JSON.stringify([thread,engine,draft,reference,takeover]);
    if(request.current.payload!==payload)request.current={payload,key:crypto.randomUUID()};
    act('submit',{input:{thread,engine,text:draft,key:request.current.key,reference,takeover}},()=>{
      request.current.payload='';setDraft('');select(undefined);setTakeover(undefined);
    });
  };
  return <main className="ws-grid">
    <aside>
      <div className="ws-row"><b>{me.name} · {me.role}</b></div>
      <button className="btn" onClick={()=>setMembers(true)}>멤버 및 권한</button>
      <h3>공유 스레드</h3>
      {state.threads.map(t=><button key={t.id} className="ws-item" aria-current={thread===t.id} disabled={busy}
        onClick={()=>{if(t.id!==thread&&(!draft||confirm('작성 중인 글을 버리고 이동할까요?')))go(t.id);}}>{t.parent?'↳ ':''}{t.title}</button>)}
      <div className="ws-row">{['새 스레드','포크'].map((label,i)=><button className="btn" key={label} disabled={!!draft||busy}
        onClick={()=>{const title=prompt('스레드 이름');if(title)act('fork',{title,parent:i?thread:undefined},go);}}>{label}</button>)}</div>
      <h3>프로젝트 파일</h3>
      {paths.map(path=><button className="ws-item" key={path} onClick={()=>open(path)}>{path}</button>)}
      <button className="btn" onClick={()=>act('files',{},setPaths)}>파일 새로고침</button>
    </aside>
    <section>
      <div className="col-head"><h2>{state.threads.find(t=>t.id===thread)?.title}</h2></div>
      <div className="ws-log">
        {!state.entries.length&&<p className="muted">메시지를 보내면 본인의 러너에서 선택한 모델을 실행합니다.</p>}
        {state.entries.map(e=><article key={e.id}>
          <b>{who(e.author)} · {state.turns.find(t=>t.seq===e.seq)?.engine} · #{e.seq}</b> <small>{{question:'요청',answer:'답변',change:'파일 변경',failure:'실패',stop:'중단'}[e.kind]}</small>
          {e.reference&&<button className="btn" onClick={()=>open(e.reference!.path)}>{e.reference.path} · {e.reference.line}행</button>}
          <pre>{e.text}</pre>
        </article>)}
      </div>
      <footer>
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
        {takeover&&<button className="btn danger" onClick={()=>setTakeover(undefined)}>#{takeover} 중단 후 인수 ×</button>}
        <textarea className="input" aria-label="요청" disabled={busy} placeholder="읽기 전용 · 수정은 #write로 시작" value={draft} onChange={e=>setDraft(e.target.value)}/>
        <div className="ws-row"><Select className="input" aria-label="엔진" value={engine} onChange={e=>setEngine(e.target.value)}>
          <option value="codex">Codex</option><option value="claude">Claude</option></Select>
          <span>{writeRequested(draft)?'이번 요청만 쓰기':'읽기 전용'}</span>
          <button className="btn primary" disabled={busy||!draft.trim()||(writeRequested(draft)&&me.role==='Viewer')} onClick={send}>{takeover?'중단하고 인수':'전송'}</button>
        </div>
      </footer>
    </section>
    <aside>
      <div className="ws-row"><b>{file?.path??'파일 보기'}</b>{file&&<button className="btn" onClick={()=>open(file.path)}>새로고침</button>}</div>
      {!file&&<p>파일을 열고 줄을 선택해 후속 요청에 첨부하세요.</p>}
      {file?.text.split('\n').map((line,i)=><button key={i} className="ws-line" aria-pressed={reference?.line===i+1}
        onClick={()=>select({path:file.path,line:i+1,revision:file.revision})}><small>{i+1}</small>{line}</button>)}
    </aside>
    {members&&<Members error={error} state={state} act={act} close={()=>setMembers(false)}/>}
  </main>;
}

type Projects={id:string;name:string}[];
export function Collaboration({call,initial,onDraft}:{call:Call;initial?:Projects;onDraft?:(dirty:boolean)=>void}){
  const [projects,list]=useState(initial),[project,choose]=useState(initial?.[0]?.id??''),[error,setError]=useState('');
  const [dirty,setDirty]=useState(false);
  useEffect(()=>onDraft?.(dirty),[dirty,onDraft]);
  useEffect(()=>{
    if(initial)return;
    let live=true;
    void call('projects').then(items=>{if(live){list(items);choose(items[0]?.id??'');}}).catch(e=>{if(live)setError(String(e));});
    return ()=>{live=false;};
  },[call,initial]);
  return <div className="ws-shell"><header className="ws-row"><strong>Agent Desk</strong> 공유 작업공간
    {project&&<Select className="input" aria-label="프로젝트" value={project} onChange={e=>{if(!dirty||confirm('작성 중인 글이나 진행 중인 요청이 있습니다. 프로젝트를 바꿀까요?'))choose(e.target.value);}}>
      {projects?.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</Select>}
  </header>{project?<Workspace key={project} project={project} call={call} onDraft={setDirty}/>:<p>{error||(projects?'초대받은 프로젝트가 없으면 오너에게 공개키 등록을 요청하세요.':'프로젝트를 불러오는 중…')}</p>}</div>;
}

// Keeps the capability out of the hub, URL history and persistent storage.
export function CollaborationDialog({onClose}:{onClose:()=>void}){
  const [session,setSession]=useState<{call:Call;initial:Projects}>();
  const [dirty,setDirty]=useState(false);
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
  return <Modal title="공유 작업공간" wide onClose={()=>{if(!dirty||confirm('작성 중인 글이나 진행 중인 요청이 있습니다. 창을 닫을까요?'))onClose();}}>
    {session?<Collaboration {...session} onDraft={setDirty}/>:<form className="form" onSubmit={e=>{e.preventDefault();if(!busy)void pair();}}>
      <label className="field"><span className="lbl">개인 러너 연결 주소</span>
        <input disabled={busy} ref={input} className="input" autoComplete="off" type="password" placeholder="http://127.0.0.1:4451/#…" required/>
      </label>
      <p className="muted small">이 기기에서 실행한 개인 러너의 주소를 붙여 넣으세요. 주소는 이 창을 닫으면 잊어버립니다.</p>
      {error&&<p role="alert">{error}</p>}
      <button className="btn primary" disabled={busy}>{busy?'연결 중…':'연결'}</button>
    </form>}
  </Modal>;
}
