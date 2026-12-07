import {useEffect,useRef,useState} from 'react';
import {api} from './api.ts';
import {openSourceStream} from './sourceStream.ts';
import {splitId} from './federation.ts';
import {Modal} from './Modal.tsx';
import {useSettingsPanel} from './settingsPanel.tsx';
import {ENGINE_LABEL,type EngineName} from '../../shared/compose.ts';
import type {AccountProfileView,ProfileAction,ProfileReport} from '../../shared/account-profiles.ts';
import type {TaskView} from './types.ts';

const statusLabel={unknown:'확인 필요',ready:'로그인 확인됨',login_required:'재로그인 필요'};
export function AccountProfiles({runner}:{runner:string}){
 const [engine,setEngine]=useState<EngineName>('claude');
 const [view,setView]=useState<AccountProfileView>();const [name,setName]=useState('');
 const [busy,setBusy]=useState(false);const [error,setError]=useState('');const [login,setLogin]=useState('');
 const panel=useSettingsPanel(!!name.trim(),busy);
 const mounted=useRef(true);useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
 const run=async(request:ProfileAction)=>{
  if(busy)return;setBusy(true);setError('');
  try{const result=await api.accountProfiles(runner,request);if(mounted.current){setView(result.view);setLogin(result.loginCommand??'');if(request.action==='create')setName('');}}
  catch(e){if(mounted.current)setError(e instanceof Error?e.message:String(e));}
  finally{if(mounted.current)setBusy(false);}
 };
 useEffect(()=>{if(panel.active)void run({action:'list'});},[runner,panel.active]);
 return <section className="field-group">
  <strong>계정 프로필</strong>
  <div>{(['claude','codex','agy'] as const).map(e=><button type="button" className="btn" key={e} aria-pressed={engine===e} onClick={()=>setEngine(e)}>{ENGINE_LABEL[e]}</button>)}</div>
  {engine!=='claude'?<p role="status">{ENGINE_LABEL[engine]} 계정 프로필 기능은 추후 지원 예정입니다.</p>:<>
   <p className="small">로그인은 이 러너 머신의 터미널에서 진행합니다. 작업 폴더와 대화 이력은 공유하고 로그인은 계정별로 분리합니다.</p>
   <button className="btn" disabled={busy} onClick={()=>void run({action:'list'})}>목록 새로고침</button>
   {view&&<label>새 세션의 기본 계정<select className="input" value={view.defaultId??''} disabled={busy} onChange={e=>void run({action:'default',id:e.target.value})}>
    <option value="">기존 CLI 로그인</option>{view.profiles.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
   </select></label>}
   {view?.profiles.map(p=><div className="field-group" key={p.id}>
    <span>{p.name} · {statusLabel[p.status]}{p.checkedAt?` · 확인 ${new Date(p.checkedAt).toLocaleString()}`:''}</span>
    <div><button className="btn" disabled={busy} onClick={()=>void run({action:'login',id:p.id})}>로그인 방법</button>
    <button className="btn" disabled={busy} onClick={()=>void run({action:'check',id:p.id})}>로그인 확인</button>
    <button className="btn" disabled={busy} onClick={()=>void run({action:'remove',id:p.id})}>목록에서 제거</button></div>
   </div>)}
   <label>계정 이름<input className="input" maxLength={60} value={name} onChange={e=>setName(e.target.value)} placeholder="개인 계정 / 업무 계정" /></label>
   <button className="btn" disabled={busy||!name.trim()} onClick={()=>void run({action:'create',name})}>계정 추가</button>
   {login&&<div><p>대상 러너의 터미널에 아래 명령을 붙여넣으세요. 다른 계정은 브라우저의 프라이빗 창에서 로그인하고, 인증 코드는 공식 Claude CLI에 직접 입력하세요. 완료 후 ‘로그인 확인’을 누르세요.</p>
    <textarea className="input" readOnly value={login} aria-label="Claude 공식 로그인 명령" rows={5}/>
    <button className="btn" onClick={()=>void navigator.clipboard.writeText(login).catch(()=>setError('명령을 직접 선택해서 복사해 주세요'))}>명령 복사</button></div>}
   <p className="muted small">기본 계정 변경은 새 세션에 적용합니다. 목록에서 제거해도 CLI 로그인 파일과 대화는 삭제하지 않습니다. 자동 전환은 아직 지원하지 않습니다.</p>
   {busy&&<p role="status">계정 정보를 처리하고 있습니다…</p>}{error&&<p className="error" role="alert">{error}</p>}
  </>}
 </section>;
}

export function TaskAccountProfile({task,onNotice,onSelected}:{task:TaskView;onNotice:(text:string)=>void;onSelected:(id:string|null|undefined)=>void}){
 const [open,setOpen]=useState(false);const [result,setResult]=useState<ProfileReport>();
 const [busy,setBusy]=useState(false);const [error,setError]=useState('');const version=useRef(0);const selecting=useRef<number|undefined>(undefined);const refreshPending=useRef(false);
 useEffect(()=>{version.current++;selecting.current=undefined;refreshPending.current=false;setOpen(false);setResult(undefined);setBusy(false);setError('');return()=>{version.current++;selecting.current=undefined;refreshPending.current=false;};},[task.id,task.reply_session_id,task.runner_id,task.engine]);
 const run=async(action:'list'|'select',id?:string)=>{
  let failed=false;const token=++version.current;if(action==='select')selecting.current=token;setBusy(true);setError('');
  try{const next=await api.taskAccountProfiles(task.id,action,id);if(version.current!==token)return;setResult(next);onSelected(next.view?.selectedId??null);if(action==='select')onNotice('계정을 변경했습니다. 다음 메시지부터 같은 대화를 선택한 계정으로 이어갑니다.');}
  catch(e){failed=true;if(version.current===token){setError(e instanceof Error?e.message:String(e));if(action==='select'){setResult(undefined);onSelected(undefined);}}}
  finally{if(version.current===token)setBusy(false);if(selecting.current===token){selecting.current=undefined;if(refreshPending.current){refreshPending.current=false;if(!failed)refresh();}}}
 };
 const refresh=()=>{
  setResult(undefined);onSelected(undefined);
  if(selecting.current!==undefined){refreshPending.current=true;return;}
  void run('list');
 };
 useEffect(()=>{
  if(task.engine!=='claude')return;
  const [source,id]=splitId(task.id),stream=openSourceStream(source);let disconnected=false;
  stream.onerror=()=>{disconnected=true;setResult(undefined);onSelected(undefined);if(selecting.current===undefined){version.current++;setBusy(false);}};
  stream.onopen=()=>{if(disconnected){disconnected=false;refresh();}};
  stream.onmessage=message=>{
   let value;try{value=JSON.parse(message.data);}catch{return;}
   const event=value?.type==='event'?value.event:undefined;
   if(event?.task_id===id&&(!task.reply_session_id||event.session_id===task.reply_session_id)&&event.kind==='status'&&event.payload?.state==='account_changed')refresh();
  };
  void run('list');return()=>stream.close();
 },[task.id,task.reply_session_id,task.runner_id,task.engine]);
 const selected=result?.view?.profiles.find(p=>p.id===result.view?.selectedId)?.name??'기존 CLI 로그인';
 return <>
  <button type="button" className="btn" onClick={()=>{if(task.engine!=='claude'){onNotice(`${ENGINE_LABEL[task.engine as EngineName]??task.engine} 계정 프로필 기능은 추후 지원 예정입니다.`);return;}setOpen(true);void run('list');}}>계정{result?` · ${selected}`:''}</button>
  {open&&<Modal title="이 에이전트의 계정" onClose={()=>{if(!busy)setOpen(false);}}>
   <div className="form"><p>실행·승인·백그라운드 작업이 끝난 뒤 변경할 수 있습니다. 기존 세션의 종료를 확인한 다음 적용하며, 작업 폴더와 대화는 유지합니다.</p>
    {result?.view&&<label>사용할 계정<select className="input" disabled={busy} value={result.view.selectedId??''} onChange={e=>void run('select',e.target.value)}>
     <option value="">기존 CLI 로그인</option>{result.view.profiles.map(p=><option key={p.id} value={p.id}>{p.name} · {statusLabel[p.status]}</option>)}
    </select></label>}
    <p className="small">계정 추가와 로그인은 설정 → 러너·세션 → 러너 연결 관리 → 계정 프로필에서 관리합니다. 등록한 프로필의 사용량 표시는 아직 지원하지 않습니다.</p>
    {busy&&<p role="status">처리 중…</p>}{error&&<><p className="error" role="alert">{error}</p><button className="btn" disabled={busy} onClick={()=>void run('list')}>계정 다시 조회</button></>}
   </div>
  </Modal>}
 </>;
}
