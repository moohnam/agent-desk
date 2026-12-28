import {useEffect,useRef,useState} from 'react';
import type {CollaborationLink,ProjectMember,ProjectState,ThreadAccess,ThreadVisibility} from '../../shared/collaboration.ts';
import {ApiError} from './api.ts';
import {linkRequest,useLinks} from './collaborationLinks.ts';
import {getDraft} from './drafts.ts';
import {sharedSource,splitId} from './federation.ts';
import {Modal} from './Modal.tsx';
import {Select} from './Select.tsx';
import {ProjectInvitations} from './SharedInvitation.tsx';
import {ROLE_LABEL,sharedProblem,visibilityLabel} from './sharedProjects.ts';
import {useSharedSend} from './sharedSend.ts';
import type {Project,TaskView} from './types.ts';
import './collaboration.css';

export type Act=(name:string,args:Record<string,unknown>,then?:(result:any)=>void)=>void;

const scopes={project:'프로젝트 전체',selected:'지정 멤버',private:'나만 보기'} as const;

/** Who can read a thread: the present choice, or the first one of a thread about to be made. */
export function ThreadAccessDialog({me,members,access,busy,error,close,save}:{
  me:string;members:ProjectMember[];access?:ThreadAccess;busy:boolean;error:string;close:()=>void;
  save:(visibility:ThreadVisibility,users:string[],title:string)=>void;
}){
  const [title,setTitle]=useState('');
  const [visibility,setVisibility]=useState<ThreadVisibility>(access?.visibility??'project');
  const [users,setUsers]=useState(access?.users??[]);
  const creator=access?.creator??me;
  const editable=creator===me&&!access?.restrictedFork;
  const candidates=members.filter(m=>m.id!==creator);
  const selected=visibility==='selected'?users.filter(id=>candidates.some(m=>m.id===id)):[];
  const invalid=(!access&&!title.trim())||(visibility==='selected'&&!selected.length);
  const form=<>
    <form className="form ws-members" onSubmit={e=>{
      e.preventDefault();
      if(editable&&!busy&&!invalid)save(visibility,selected,title.trim());
    }}>
      {!access&&<label className="field">스레드 이름<input className="input" aria-label="스레드 이름" required disabled={busy} value={title} onChange={e=>setTitle(e.target.value)}/></label>}
      {access&&<p>작성자 · {members.find(m=>m.id===creator)?.name??'이전 멤버'}</p>}
      {access?.restrictedFork?<p>원본 스레드의 공개 범위가 제한되어 있어 변경할 수 없습니다.</p>:
        !editable&&<p>작성자만 공개 범위를 변경할 수 있습니다.</p>}
      <div className="ws-row" role="radiogroup" aria-label="공개 범위">
        {(['project','selected','private'] as const).map(scope=><label key={scope}>
          <input type="radio" name="visibility" value={scope} checked={scope===visibility} disabled={!editable||busy} onChange={()=>setVisibility(scope)}/> {scopes[scope]}
        </label>)}
      </div>
      {visibility==='selected'&&<>
        <p>작성자와 선택한 멤버만 볼 수 있습니다.</p>
        {candidates.map(m=><label key={m.id}>
          <input type="checkbox" aria-label={m.name} disabled={!editable||busy} checked={users.includes(m.id)}
            onChange={e=>setUsers(e.target.checked?[...users,m.id]:users.filter(id=>id!==m.id))}/> {m.name} · {ROLE_LABEL[m.role]}
        </label>)}
        {!candidates.length&&<p>선택할 다른 멤버가 없습니다.</p>}
      </>}
      <p className="muted small">공개 범위는 스레드의 제목과 대화에 적용됩니다. 프로젝트 권한은 그대로 유지되며 공유 파일과 변경 내용은 프로젝트 멤버가 볼 수 있습니다.</p>
      {error&&<p role="alert">{error}</p>}
      {editable&&<button className="btn primary" disabled={busy||invalid}>{access?'저장':'만들기'}</button>}
      <button type="button" className="btn" disabled={busy} onClick={close}>닫기</button>
    </form>
  </>;
  return access?<Modal title="스레드 공개 범위" onClose={close}>{form}</Modal>:<section aria-label="새 스레드">{form}</section>;
}

export function Members({state,act,close,error,link,busy}:{
  link?:Pick<CollaborationLink,'id'|'workspace'|'port'>;busy:boolean;error:string;state:Pick<ProjectState,'id'|'name'|'me'|'members'>;act:Act;close:()=>void;
}){
  const owner=state.members.some(m=>m.id===state.me&&m.role==='Owner');
  const [name,setName]=useState(''),[key,setKey]=useState(''),[role,setRole]=useState('Viewer');
  return <Modal title={state.name+' · 멤버 및 권한'} onClose={close} wide>
    <div className="ws-members">{error&&<div role="alert">{error}</div>}
      <p>요청은 기본으로 읽기 전용입니다. 소유자와 편집자만 쓰기를 고르거나 글 맨 앞에 <code>#write</code>를 붙여 편집과 명령을 요청할 수 있습니다.</p>
      {state.members.map(m=><div className="ws-row" key={m.id}><b>{m.name}{m.id===state.me?' (나)':''}</b><small>{ROLE_LABEL[m.role]}</small>
        {owner&&m.id!==state.me&&([m.role==='Editor'?'Viewer':'Editor','Owner',null] as const).map(r=>
          <button className="btn" key={r??'remove'} disabled={busy} onClick={()=>{
            if(confirm(!r?`${m.name} 님을 프로젝트에서 내보낼까요? 이 프로젝트의 공유 스레드를 더 볼 수 없고, 실행 중이거나 대기 중인 요청도 멈춥니다.`
              :r==='Owner'?`${m.name} 님에게 소유권을 이전할까요? 나는 편집자가 되고, 되돌리려면 ${m.name} 님이 다시 이전해야 합니다.`
              :`${m.name} 님의 역할을 ${ROLE_LABEL[r]}로 바꿀까요?${r==='Viewer'?' 진행 중인 쓰기 요청은 멈춥니다.':''}`))act('role',{user:m.id,role:r});
          }}>{r==='Owner'?'소유권 이전':r?ROLE_LABEL[r]+'로 변경':'내보내기'}</button>)}</div>)}
      {owner&&<>
        <ProjectInvitations project={state.id} link={link} act={act} busy={busy}/>
        <h3>SSH 공개키로 초대</h3>
        <div className="ws-row"><input className="input" placeholder="이름" value={name} onChange={e=>setName(e.target.value)}/>
        <Select className="input" aria-label="초대 역할" value={role} onChange={e=>setRole(e.target.value)}><option value="Viewer">뷰어</option><option value="Editor">편집자</option></Select></div>
        <textarea className="input" placeholder="SSH 공개키 한 줄" value={key} onChange={e=>setKey(e.target.value)}/>
        <button className="btn primary" disabled={busy||!name.trim()||!key.trim()} onClick={()=>act('invite',{name,key,role},()=>{setName('');setKey('');})}>초대</button>
      </>}
    </div>
  </Modal>;
}

/** What of a shared project is being managed. IDs carry their workspace. */
export type SharedManaging={kind:'members';project:string}|{kind:'access'|'fork';task:string};

/** The dialogs above over the desk: what they show follows the server, which also decides every change. */
export function SharedManage({managing,projects,tasks,onClose,onForked}:{
  managing:SharedManaging;projects:readonly Project[];tasks:ReadonlyMap<string,TaskView>;onClose:()=>void;onForked:(id:string)=>void;
}){
  const task='task' in managing?tasks.get(managing.task):undefined;
  const project=projects.find(p=>p.id===('task' in managing?task?.project_id:managing.project));
  const info=project?.shared,access=task?.shared?.access;
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;};},[]);
  const owner=managing.kind==='members'&&info?.me!==undefined&&info.members.some(m=>m.id===info.me&&m.role==='Owner');
  const {links}=useLinks(owner);
  const open=!!project&&!!info&&(managing.kind==='members'||!!access);
  // Access ended while this was open.
  useEffect(()=>{if(!open)onClose();},[open,onClose]);
  if(!open)return null;
  const [server,id]=splitId(project.id),source=sharedSource(project.id),offline=source&&sharedProblem(source);
  const act:Act=(action,args,then)=>{
    if(busy)return;
    if(offline){setError(offline+'. 연결되면 다시 시도하세요.');return;}
    setBusy(true);setError('');
    void linkRequest<any>(server,{...args,action,project:id}).then(value=>{if(mounted.current)then?.(value);})
      .catch(e=>{if(mounted.current)setError(e.message);}).finally(()=>{if(mounted.current)setBusy(false);});
  };
  const close=()=>{if(!busy)onClose();},shown=error||(offline?offline+'. 연결되면 바꿀 수 있습니다.':'');
  if(managing.kind==='members')return <Members link={links.find(l=>l.id===server)} state={{id,name:project.name,me:info.me,members:info.members}}
    act={act} busy={busy||!!offline} error={shown} close={close}/>;
  const thread=splitId(managing.task)[1];
  // Keyed by what the server has, so a choice made on an older one is made again.
  if(managing.kind==='access')return <ThreadAccessDialog key={JSON.stringify(access)} me={info.me} members={info.members} access={access}
    busy={busy||!!offline} error={shown} close={close}
    save={(visibility,users)=>act('access',{thread,visibility,users,version:access!.version},onClose)}/>;
  return <ForkDialog task={task!.id} title={task!.title} access={access!} offline={!!offline} error={shown} close={onClose}
    fork={(title,key)=>linkRequest<string>(server,{action:'fork',project:id,title,parent:thread,key})} onForked={made=>onForked(`w:${server}:${made}`)}/>;
}

/** The fork is asked for like a reply: one whose answer was lost keeps its key, also when this is opened again. */
function ForkDialog({task,title,access,offline,error,close,fork,onForked}:{
  task:string;title:string;access:ThreadAccess;offline:boolean;error:string;close:()=>void;
  fork:(title:string,key:string)=>Promise<string>;onForked:(id:string)=>void;
}){
  const key=`shared-send:fork:${task}`,sender=useSharedSend(key,()=>{},task);
  const [name,setName]=useState(()=>{
    const kept=getDraft<{text:string;unsure:boolean}>(key);
    return kept?.unsure?JSON.parse(kept.text) as string:title;
  });
  const wanted=name.trim(),disabled=sender.busy||offline;
  const save=async()=>{
    if(disabled||!wanted)return;
    const made=await sender.send(wanted,id=>fork(wanted,id).then(task_id=>({task_id,seq:0}),
      e=>{throw e.status?new ApiError(e.status,e.message):e;}));
    if(made&&sender.mounted.current)onForked(made.task_id);
  };
  const leave=()=>{if(!sender.busy)close();};
  return <Modal title="스레드 포크" onClose={leave}>
    <form className="form ws-members" onSubmit={e=>{e.preventDefault();void save();}}>
      <p>지금까지의 대화를 복사해 새 공유 스레드를 만듭니다. 원본은 그대로 남습니다.</p>
      <label className="field">스레드 이름<input className="input" aria-label="스레드 이름" required disabled={sender.busy} value={name} onChange={e=>setName(e.target.value)}/></label>
      <p role="note"><b>공개 범위 · {access.visibility==='project'?visibilityLabel(access):'원본을 볼 수 있는 사람만'}</b><br/>
        원본의 공개 제한을 물려받습니다. 원본을 제한하면 포크도 함께 제한되고, 그동안에는 포크의 공개 범위를 따로 바꿀 수 없습니다.</p>
      {error&&<p role="alert">{error}</p>}
      {sender.unsure?<div role="alert">포크 결과를 확인하지 못했습니다. 다시 만들기 전에 스레드 목록에 포크가 생겼는지 확인하세요.
        같은 이름으로 다시 만들면 하나만 생기지만, 이전 버전의 공유 서버에서는 두 개가 생길 수 있습니다.
        {sender.again&&<><br/>{sender.refused}</>}{' '}
        <button type="button" className="link" disabled={disabled||!wanted} onClick={()=>{sender.renew();void save();}}>목록을 확인했고, 새로 하나 더 만들기</button>
      </div>:sender.refused&&<p role="alert">{sender.refused}</p>}
      <button className="btn primary" disabled={disabled||!wanted}>포크 만들기</button>
      <button type="button" className="btn" disabled={sender.busy} onClick={leave}>닫기</button>
    </form>
  </Modal>;
}
