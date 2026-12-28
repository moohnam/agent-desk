import {useEffect,useState} from 'react';
import type {CollaborationLink} from '../../shared/collaboration.ts';
import {connectInvitation,invitationPrefix,linkRequest,linksChanged,openShared,parseInvitation,sharedInvitationUrl,type Invitation} from './collaborationLinks.ts';
import {workspaceCall} from './Workspaces.tsx';
import {CopyButton} from './CopyButton.tsx';
import {Modal} from './Modal.tsx';
import {Select} from './Select.tsx';
import {ROLE_LABEL} from './sharedProjects.ts';

type RequestEntry={id:string;name:string;fingerprint:string;at:number};
type Act=(action:string,args:Record<string,unknown>,then?:(response:any)=>void)=>void;

type Invite={id:string;expires:number};
export function ProjectInvitations({project,link,act,busy}:{
  project:string;link?:Pick<CollaborationLink,'id'|'workspace'|'port'>;act:Act;busy:boolean;
}){
  const [invite,setInvite]=useState<Invite&{url:string}>();
  /** Undefined until read; false when the server is too old to list and cancel them. */
  const [invites,setInvites]=useState<Invite[]|false>();
  const [requests,setRequests]=useState<RequestEntry[]>([]);
  const [notice,setNotice]=useState('');
  const [error,setError]=useState(''),[invitesError,setInvitesError]=useState('');
  const [revision,reload]=useState(0);
  const id=link?.id;
  useEffect(()=>{
    if(!id)return;
    let live=true;
    const timers=new Set<ReturnType<typeof setTimeout>>();
    // Each on its own: neither list waits for the other, or is hidden by its failure.
    async function poll<T>(read:()=>Promise<T>,show:(value:T)=>void,fail:(message:string)=>void){
      try{const value=await read();if(live){show(value);fail('');}}
      catch(e){if(live)fail((e as Error).message);}
      if(!live)return;
      const timer=setTimeout(()=>{timers.delete(timer);void poll(read,show,fail);},5000);
      timers.add(timer);
    }
    void poll(()=>linkRequest<RequestEntry[]>(id,{action:'listRequests',project}),setRequests,setError);
    void poll(()=>linkRequest<Invite[]>(id,{action:'listInvites',project}).catch(e=>{if(e.status===404)return false as const;throw e;}),setInvites,setInvitesError);
    return ()=>{live=false;timers.forEach(clearTimeout);};
  },[id,project,revision]);
  if(!link)return null;
  return <>
    <h3>초대 링크</h3>
    <p className="small muted">링크와 함께 SSH 접속 주소를 따로 알려 주세요. 소유자가 승인해야 프로젝트에 참여할 수 있습니다.</p>
    <button className="btn" disabled={busy} onClick={()=>act('createInvite',{},({id,token,expires})=>{
      try{
        const url=sharedInvitationUrl({workspace:link.workspace,project,port:link.port,token});
        setInvite({id,url,expires});setNotice('');reload(v=>v+1);
      }catch(e){setNotice((e as Error).message);}
    })}>{invite?'새 초대 링크 만들기':'초대 링크 만들기'}</button>
    {invite&&<>
      <div className="ws-row">
        <input className="input" aria-label="초대 링크" readOnly onFocus={e=>e.target.select()} value={invite.url}/>
        <CopyButton text={invite.url} label="초대 링크 복사" onNotice={setNotice}/>
      </div>
      <small>{new Date(invite.expires).toLocaleString()} 만료 · 이 창을 닫으면 링크를 다시 볼 수 없습니다.</small>
    </>}
    {notice&&<p role="status">{notice}</p>}
    {invites===false&&<p className="small muted">만든 링크의 목록과 취소는 공유 서버를 업데이트하면 쓸 수 있습니다.</p>}
    {invitesError&&<p role="alert">만든 링크의 목록을 불러오지 못했습니다. {invitesError}</p>}
    {!!invites&&invites.map(row=><div className="ws-row" key={row.id}>
      <span>{row.id===invite?.id?'방금 만든 링크':'사용할 수 있는 링크'} · {new Date(row.expires).toLocaleString()} 만료</span>
      <button className="btn" disabled={busy} onClick={()=>{
        if(confirm('이 초대 링크를 취소할까요? 이 링크로는 더 신청할 수 없습니다. 이미 받은 참여 요청은 아래에 남습니다.'))
          act('cancelInvite',{id:row.id},()=>{if(row.id===invite?.id)setInvite(undefined);reload(v=>v+1);});
      }}>초대 취소</button>
    </div>)}
    <h3>참여 요청 · {requests.length}</h3>
    {error&&<p role="alert">{error}</p>}
    {requests.length>0&&<p className="small muted">신청자에게 SSH 키 지문을 확인한 뒤 승인하세요.</p>}
    {requests.map(row=><div className="field-group" key={row.id}>
      <strong>{row.name}</strong> · {new Date(row.at).toLocaleString()}
      <div className="ws-row"><code>{row.fingerprint}</code></div>
      <div className="ws-row">
        {(['Viewer','Editor',null] as const).map(role=><button className="btn" key={role??'deny'} disabled={busy}
          onClick={()=>act('decideRequest',{id:row.id,role},()=>reload(v=>v+1))}>
          {role?ROLE_LABEL[role]+'로 승인':'거절'}
        </button>)}
      </div>
    </div>)}
  </>;
}

export function SharedInvitation({active}:{active:boolean}){
  const [entry,setEntry]=useState<Invitation|string>();
  useEffect(()=>{
    if(!active)return;
    const read=()=>{
      if(!location.hash.startsWith(invitationPrefix))return;
      try{setEntry(parseInvitation(location.hash));}
      catch(e){setEntry((e as Error).message);}
      history.replaceState(history.state,'',location.pathname+location.search);
    };
    read();
    window.addEventListener('hashchange',read);
    return ()=>window.removeEventListener('hashchange',read);
  },[active]);
  if(!active||!entry)return null;
  const close=()=>setEntry(undefined);
  if(typeof entry==='string')return <Modal title="공유 프로젝트 초대" onClose={close}><p role="alert">{entry}</p></Modal>;
  return <JoinProject key={JSON.stringify(entry)} invitation={entry} close={close}/>;
}

type Key={fingerprint:string;comment:string};
function JoinProject({invitation,close}:{invitation:Invitation;close:()=>void}){
  const [name,setName]=useState(''),[address,setAddress]=useState(''),[fingerprint,setFingerprint]=useState('');
  const [keys,setKeys]=useState<Key[]>([]);
  const [saved,setSaved]=useState<CollaborationLink>();
  const [stage,setStage]=useState<'loading'|'apply'|'pending'|'member'>('loading');
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const {workspace,project,port}=invitation;
  useEffect(()=>{
    let live=true;
    async function load(){
      const links=await linkRequest<CollaborationLink[]>();
      const current=links.find(item=>item.workspace===workspace);
      if(!live)return;
      if(current){
        if(current.port!==port)throw Error('초대 링크의 포트가 등록된 서버와 다릅니다.');
        setSaved(current);setAddress(current.address);setFingerprint(current.fingerprint);
        setStage(current.projects.some(p=>p.id===project)?'member':'apply');
      }else{
        const items=await workspaceCall<Key[]>('/ssh-keys');
        if(!live)return;
        setKeys(items);
        if(items.length===1)setFingerprint(items[0].fingerprint);
        setStage('apply');
      }
    }
    void load().catch(e=>{if(live)setError(e.message);});
    return ()=>{live=false;};
  },[workspace,project,port]);
  const ready=!!address.trim()&&!!fingerprint&&!busy;
  const send=async(apply:boolean)=>{
    if(!ready)return;
    setBusy(true);setError('');
    try{
      if(apply){
        const result=await linkRequest<{status:'pending'|'member'}>('',{
          action:'joinRequest',...invitation,address:address.trim(),fingerprint,name:name.trim()
        });
        setStage(result.status);
      }else{
        const target=await connectInvitation(invitation,address.trim(),fingerprint);
        linksChanged();close();openShared(target);
      }
    }catch(e){setError((e as Error).message);}
    finally{setBusy(false);}
  };
  return <Modal title="공유 프로젝트 초대" onClose={()=>{if(!busy)close();}}>
    <div className="form">
      <p className="small muted">서버 ID {workspace} · 포트 {port}</p>
      <p className="small">프로젝트 {saved?.projects.find(p=>p.id===project)?.name??project}</p>
      <label className="field">SSH 접속 주소<input className="input" placeholder="사용자@호스트" value={address}
        disabled={busy||!!saved||stage!=='apply'} onChange={e=>setAddress(e.target.value)}/></label>
      {saved?<p className="small">등록된 SSH 키 · {fingerprint}</p>:<label className="field">참여할 SSH 키
        <Select className="input" value={fingerprint} disabled={busy||stage!=='apply'} onValueChange={setFingerprint}>
          <option value="">{keys.length?'키 선택':'ssh-agent에 등록된 키가 필요합니다'}</option>
          {keys.map(k=><option key={k.fingerprint} value={k.fingerprint}>{k.comment} · {k.fingerprint}</option>)}
        </Select>
      </label>}
      {stage==='apply'&&<>
        <label className="field">표시 이름<input className="input" disabled={busy} value={name} onChange={e=>setName(e.target.value)}/></label>
        <p className="muted small">초대한 사람에게 주소와 서버 ID를 확인하세요. 신청하면 서버에 이름과 SSH 공개키를 보냅니다.</p>
        <button className="btn primary" disabled={!ready||!name.trim()} onClick={()=>void send(true)}>참여 신청</button>
      </>}
      {stage==='pending'&&<p role="status">참여를 신청했습니다. 소유자가 승인한 뒤 아래 버튼으로 연결하세요. 창을 닫았다면 같은 초대 링크를 다시 열 수 있습니다.</p>}
      {error&&<p role="alert">{error}</p>}
      <button className="btn" disabled={!ready} onClick={()=>void send(false)}>
        {stage==='apply'?'이미 승인을 받았다면 연결하기':'연결하고 프로젝트 열기'}
      </button>
    </div>
  </Modal>;
}
