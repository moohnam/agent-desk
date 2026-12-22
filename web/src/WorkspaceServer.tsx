import {ColumnHeader} from './ColumnHeader.tsx';
import {useEffect,useState} from 'react';
import type {CollaborationLink} from '../../shared/collaboration.ts';
import {linkRequest,linksChanged,openShared,useLinks} from './collaborationLinks.ts';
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

export function ServerRole({link}:{link:CollaborationLink}){
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  async function run(action:string){
    if(action==='disconnect'&&!confirm('워크스페이스 연결을 끊을까요? 대기 요청은 재연결할 때까지 실행되지 않습니다. 원격 러너와 서버 파일은 유지됩니다.'))return;
    setBusy(true);setError('');
    try{await linkRequest(link.id,{action});linksChanged();}
    catch(e){setError((e as Error).message);}
    finally{setBusy(false);}
  }
  return <section className="field">
    <strong>워크스페이스 서버 · {link.connected?'연결됨':'연결 대기'}{link.admin?' · 관리자':''}</strong>
    <span className="small muted">모델 실행 · 이 허브</span>
    {link.connected&&link.projects.map(p=><button className="btn" key={p.id} onClick={()=>openShared({link,project:p.id})}>{p.name}</button>)}
    {link.connected&&link.admin&&<button className="btn" onClick={()=>openShared({link,create:true})}>프로젝트 추가</button>}
    {link.connected&&!link.projects.length&&<span>참여 중인 프로젝트가 없습니다.</span>}
    {(error||link.error)&&<p className="error" role="alert">{error||link.error}</p>}
    <div><button className="btn" disabled={busy} onClick={()=>run('refresh')}>연결 확인</button>{' '}
      <button className="btn" disabled={busy} onClick={()=>run('disconnect')}>서버 연결 해제</button></div>
  </section>;
}

export function SharedProjects({active,drawer=false}:{active:boolean;drawer?:boolean}){
  const links=useLinks(active);
  if(!links.length)return null;
  const items=links.map(link=><section key={link.id} className={drawer?'field':'column'} aria-label={link.address+' 공유 프로젝트'}>
    <ColumnHeader><h2>{link.address} · 워크스페이스</h2></ColumnHeader>
    <div className={drawer?'field':'feed'}>
      {!link.connected?<p className="muted">연결 대기 중</p>:<>
        {link.projects.map(p=><button className="btn" key={p.id} onClick={()=>openShared({link,project:p.id})}>{p.name}</button>)}
        {link.admin&&<button className="btn" onClick={()=>openShared({link,create:true})}>＋ 프로젝트 추가</button>}
      </>}
    </div>
  </section>);
  return drawer?<details><summary>공유 프로젝트 · 이 허브에서 실행</summary>{items}</details>:<>{items}</>;
}
