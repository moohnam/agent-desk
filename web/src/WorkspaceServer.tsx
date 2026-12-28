import {ColumnHeader} from './ColumnHeader.tsx';
import {useEffect,useRef,useState} from 'react';
import {flushSync} from 'react-dom';
import type {CollaborationLink} from '../../shared/collaboration.ts';
import {linkRequest,linksChanged,onAddSharedProject,openShared,useLinks,type Links} from './collaborationLinks.ts';
import {Select} from './Select.tsx';
import {useSettingsPanel} from './settingsPanel.tsx';
import {workspaceCall} from './Workspaces.tsx';

type Key={fingerprint:string;comment:string};
export function AddServer({address,clear}:{address:string;clear:()=>void}){
  const [keys,setKeys]=useState<Key[]>([]);
  const [workspace,setWorkspace]=useState(''),[port,setPort]=useState('4450'),[key,setKey]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  useSettingsPanel(!!workspace,busy);
  useEffect(()=>{
    let live=true;
    void workspaceCall<Key[]>('/ssh-keys').then(list=>{
      if(live){setKeys(list);if(list.length===1)setKey(list[0].fingerprint);}
    }).catch(e=>{if(live)setError(e.message);});
    return ()=>{live=false;};
  },[]);
  return <fieldset className="field-group" disabled={busy}>
    <legend>워크스페이스 서버</legend>
    <p className="muted small">파일은 서버에 두고 각자의 허브에서 모델을 실행합니다. SSH 접속에는 이 기기의 SSH 설정을 사용합니다.</p>
    <label className="field">서버 ID<input className="input" value={workspace} onChange={e=>setWorkspace(e.target.value)} placeholder="서버 시작 시 표시된 UUID"/></label>
    <label className="field">서버 포트<input className="input" type="number" min={1024} max={65535} value={port} onChange={e=>setPort(e.target.value)}/></label>
    <label className="field">워크스페이스 인증 키<Select className="input" value={key} onChange={e=>setKey(e.target.value)}>
      <option value="">{keys.length?'개인 키 선택':'ssh-agent에 등록한 키가 필요합니다'}</option>
      {keys.map(k=><option key={k.fingerprint} value={k.fingerprint}>{k.comment} · {k.fingerprint}</option>)}
    </Select></label>
    {error&&<p className="error" role="alert">{error}</p>}
    <button type="button" className="btn primary" disabled={!address.trim()||!workspace.trim()||!key||!port} onClick={async()=>{
      setBusy(true);setError('');
      try{
        await linkRequest('',{address:address.trim(),workspace:workspace.trim(),port:Number(port),fingerprint:key});
        linksChanged();clear();
      }catch(e){setError((e as Error).message);}
      finally{setBusy(false);}
    }}>{busy?'확인 중…':'서버 확인 및 연결'}</button>
  </fieldset>;
}

/** Why the list of servers is empty or may be out of date. `quiet`: having none needs no word. */
export function LinksState({links,state,quiet}:Links&{quiet?:boolean}){
  if(state==='failed')return <p className="muted small" role="status">공유 서버 목록을 불러오지 못했습니다. 자동으로 다시 시도합니다.{links.length>0&&' 마지막으로 확인한 목록입니다.'}</p>;
  if(state==='loading')return <p className="muted small" role="status">공유 서버 목록을 불러오는 중…</p>;
  return links.length||quiet?null:<p className="muted small">연결한 워크스페이스 서버가 없습니다.</p>;
}

export type OpenProject=(link:CollaborationLink,project:string)=>void;
const showProject:OpenProject=(link,project)=>openShared({server:link.id,project});

/** `summoned`: `addSharedProject` asked for this one. */
function AddProject({link,onOpenProject=showProject,summoned,onSummoned}:{link:CollaborationLink;onOpenProject?:OpenProject;summoned?:boolean;onSummoned?:()=>void}){
  const [expanded,expand]=useState(false);
  useEffect(()=>{if(summoned){expand(true);onSummoned?.();}},[summoned]);
  if(!expanded)return <button type="button" className="btn" onClick={()=>expand(true)}>＋ 프로젝트 추가</button>;
  return <ProjectForm link={link} close={()=>expand(false)} onOpenProject={onOpenProject}/>;
}

function ProjectForm({link,close,onOpenProject}:{link:CollaborationLink;close:()=>void;onOpenProject:OpenProject}){
  const [create,setCreate]=useState(false);
  const [name,setName]=useState(''),[path,setPath]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  useSettingsPanel(!!name||!!path||create,busy);
  return <form className="form" onSubmit={async e=>{
    e.preventDefault();
    if(busy||!name.trim()||!path.trim())return;
    setBusy(true);setError('');
    try{
      const id=await linkRequest<string>(link.id,{action:'register',name:name.trim(),path:path.trim(),create});
      linksChanged();
      // Release the settings panel guard before asking the dialog to close.
      flushSync(close);
      onOpenProject({...link,projects:[...link.projects,{id,name:name.trim()}]},id);
    }catch(e){setError((e as Error).message);setBusy(false);}
  }}>
    <fieldset className="field-group" disabled={busy}>
      <legend>공유 프로젝트 추가</legend>
      <label className="field">프로젝트 이름<input className="input" autoFocus required value={name} onChange={e=>setName(e.target.value)}/></label>
      <label className="field">서버 폴더<input className="input" required placeholder="~/projects/demo" value={path} onChange={e=>setPath(e.target.value)}/></label>
      <label><input type="checkbox" checked={create} onChange={e=>setCreate(e.target.checked)}/> 빈 폴더 새로 만들기</label>
      <p className="muted small">{link.address}의 홈 폴더 아래에 등록합니다. 초대한 멤버가 폴더의 파일을 볼 수 있으니 공유할 소스만 있는 폴더를 선택하세요.</p>
      {error&&<p className="error" role="alert">{error}</p>}
      <div><button type="button" className="btn" onClick={close}>취소</button>{' '}
        <button type="submit" className="btn primary" disabled={!name.trim()||!path.trim()}>{busy?'등록 중…':'프로젝트 등록'}</button></div>
    </fieldset>
  </form>;
}

export function ServerRole({link,onOpenProject=showProject}:{link:CollaborationLink;onOpenProject?:OpenProject}){
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  async function run(action:string){
    if(action==='disconnect'&&!confirm('워크스페이스 연결을 끊을까요? 대기 요청은 재연결할 때까지 실행되지 않습니다. 이 서버의 공유 글과 아직 보내지 않은 답장 초안은 이 기기에서 지워집니다. 원격 러너와 서버 파일은 유지됩니다.'))return;
    setBusy(true);setError('');
    try{await linkRequest(link.id,{action});linksChanged();}
    catch(e){setError((e as Error).message);}
    finally{setBusy(false);}
  }
  return <section className="field">
    <strong>워크스페이스 서버 · {link.connected?'연결됨':'연결 대기'}{link.admin?' · 관리자':''}</strong>
    <span className="small muted">모델 실행 · 이 허브</span>
    {link.connected&&link.projects.map(p=><button className="btn" key={p.id} onClick={()=>onOpenProject(link,p.id)}>{p.name}</button>)}
    {link.connected&&link.admin&&<AddProject link={link} onOpenProject={onOpenProject}/>}
    {link.connected&&!link.projects.length&&<span>참여 중인 프로젝트가 없습니다.</span>}
    {(error||link.error)&&<p className="error" role="alert">{error||link.error}</p>}
    <div><button className="btn" disabled={busy} onClick={()=>run('refresh')}>연결 확인</button>{' '}
      <button className="btn" disabled={busy} onClick={()=>run('disconnect')}>서버 연결 해제</button></div>
  </section>;
}

export function SharedProjects({active,drawer=false}:{active:boolean;drawer?:boolean}){
  const known=useLinks(active),{links}=known,details=useRef<HTMLDetailsElement>(null);
  const [adding,add]=useState<string>();
  useEffect(()=>drawer?onAddSharedProject(server=>{
    if(details.current)details.current.open=true;
    add(server);
    // This list may not know yet that the server is connected.
    linksChanged();
  }):undefined,[drawer]);
  // While it waits for the server, doing anything else calls it off: a form that comes late takes the focus. Moving the focus or going to another app is not that yet.
  useEffect(()=>{
    if(!adding)return;
    const off=(e:Event)=>{if(!(e instanceof KeyboardEvent)||!['Shift','Control','Alt','Meta','Tab'].includes(e.key))add(undefined);};
    // Dictated text comes without a key.
    const events=['pointerdown','keydown','input'];
    for(const event of events)window.addEventListener(event,off,true);
    return ()=>{for(const event of events)window.removeEventListener(event,off,true);};
  },[adding]);
  // Without a server there is nothing to show; not knowing yet is something else.
  if(!links.length)return drawer||known.state==='failed'?<LinksState {...known} quiet/>:null;
  const items=links.map(link=><section key={link.id} className={drawer?'field':'column'} aria-label={link.address+' 공유 프로젝트'}>
    <ColumnHeader><h2>{link.address} · 워크스페이스</h2></ColumnHeader>
    <div className={drawer?'field':'feed'}>
      {!link.connected?<p className="muted">연결 대기 중</p>:<>
        {link.projects.map(p=><button className="btn" key={p.id} onClick={()=>showProject(link,p.id)}>{p.name}</button>)}
        {link.admin&&<AddProject link={link} summoned={adding===link.id} onSummoned={()=>add(undefined)}/>}
      </>}
    </div>
  </section>);
  return drawer?<details ref={details}><summary>공유 프로젝트 · 이 허브에서 실행</summary><LinksState {...known} quiet/>{items}</details>:<>{items}</>;
}
