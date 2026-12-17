import { Select } from './Select.tsx';
import {useEffect,useRef,useState} from 'react';
import {api} from './api.ts';
import {openSourceStream} from './sourceStream.ts';
import {splitId} from './federation.ts';
import {createPortal} from 'react-dom';
import {useSettingsPanel} from './settingsPanel.tsx';
import {ENGINE_LABEL,type EngineName} from '../../shared/compose.ts';
import type {AccountIdentity,AccountProfile,AccountProfileView,ProfileAction,ProfileReport,QuotaRecovery} from '../../shared/account-profiles.ts';
import {checkUsageReading,type UsageReading} from '../../shared/runner-usage.ts';
import {readUsageApi} from './usageReader.ts';
import {missingWindows} from './threadUsage.ts';
import type {TaskView} from './types.ts';

const statusLabel={unknown:'확인 필요',ready:'로그인 확인됨',login_required:'재로그인 필요'};
function profileName(profile:AccountProfile,profiles:AccountProfile[]){
 const display=(name:string)=>name.normalize('NFC').replace(/[\t\n\f\r ]+/g,' ').trim();
 const labels=profiles.map(p=>{
  const same=profiles.filter(other=>other.name===p.name),number=p.number??same.findIndex(other=>other.id===p.id);
  const name=display(p.name);
  return {id:p.id,label:same.length>1||number>0||name==='기존 CLI 로그인'?`${name} #${number}`:name};
 });
 const reserved=new Set(['기존 CLI 로그인',...labels.map(p=>p.label)]),aliases=new Map<string,string>();
 // Resolve rendered-name collisions without changing the user-provided names.
 for(const p of labels.sort((a,b)=>a.id.localeCompare(b.id))){
  if(labels.filter(other=>other.label===p.label).length===1){aliases.set(p.id,p.label);continue;}
  let width=8,label=`${p.label} (${p.id.slice(0,width)})`;
  while(reserved.has(label)){
   width++;
   label=width<=p.id.length?`${p.label} (${p.id.slice(0,width)})`:`${p.label} (${p.id}) ${width-p.id.length}`;
  }
  reserved.add(label);aliases.set(p.id,label);
 }
 return aliases.get(profile.id)??profile.name;
}
function orderedProfiles(profiles:AccountProfile[]){
 return profiles.map((profile,index)=>({profile,rank:profile.priority??index+1})).sort((a,b)=>a.rank-b.rank).map(p=>p.profile);
}
function RecoveryNotice({recovery}:{recovery:QuotaRecovery}){
 const {until,estimated}=recovery;
 const [,setExpiredAt]=useState<number>();
 const visible=until>Date.now();
 useEffect(()=>{
  if(!visible)return;
  let timer:ReturnType<typeof setTimeout>;
  const check=()=>{
   const remaining=until-Date.now();
   if(remaining<=0)setExpiredAt(until);
   else timer=setTimeout(check,Math.min(remaining,2_147_483_647));
  };
  check();
  return ()=>clearTimeout(timer);
 },[until,visible]);
 if(!visible)return null;
 const label=estimated===undefined?'시각(추정 여부 미확인)':estimated?'추정':'예정';
 const text=`한도 회복 ${label}: ${new Date(until).toLocaleString()}`;
 return <small>{text}</small>;
}
function AccountLine({account}:{account?:AccountIdentity}){
 if(!account)return null;
 const text=[account.email??'이메일 정보 없음',account.org,account.plan].filter(Boolean).join(' · ');
 return <small className="account-identity">로그인: {text}</small>;
}
const usageStatus={offline:'러너 연결 대기 · 마지막 조회값',unsupported:'이 러너는 계정별 사용량 조회를 지원하지 않습니다. 러너를 재시작하거나 업데이트하세요.',error:'사용량을 조회하지 못했습니다.'};
/** One account's plan meters, from the runner's per-account minute cache unless refreshed. */
function AccountUsage({runner,profileId,attempt}:{runner:string;profileId?:string;attempt:number}){
 const [reading,setReading]=useState<UsageReading>();
 useEffect(()=>{
  const controller=new AbortController();setReading(undefined);
  const params=new URLSearchParams({runner,engine:'claude'});
  if(profileId)params.set('profile',profileId);
  if(attempt)params.set('refresh','1');
  readUsageApi<unknown>(`runner-usage?${params}`,controller.signal,45_000).then(value=>{
   if(!controller.signal.aborted)setReading(checkUsageReading(value,'claude',profileId)?value:{status:'error'});
  },error=>{if(!controller.signal.aborted)setReading({status:'error',message:error instanceof Error?error.message:String(error)});});
  return ()=>controller.abort();
 },[runner,profileId,attempt]);
 if(!reading)return <small className="muted">사용량 조회 중…</small>;
 const value=reading.value;
 return <div className="account-usage">
  {reading.status!=='ready'&&<small className="muted">{reading.message??usageStatus[reading.status]}</small>}
  {value?.windows.filter(w=>w.usedPercent!==null).map((w,i)=><small key={i}>{w.label} {Math.round((100-w.usedPercent!)*10)/10}% 남음 · 초기화 {w.resetsAt?new Date(w.resetsAt).toLocaleString('ko-KR'):'정보 없음'}</small>)}
  {value&&missingWindows(value).map(label=><small key={label} className="muted">{label}: 서버에서 받은 정보 없음</small>)}
  {value?.error&&<small className="muted">{value.error}</small>}
 </div>;
}
export function AccountProfiles({runner}:{runner:string}){
 const [engine,setEngine]=useState<EngineName>('claude');
 const [view,setView]=useState<AccountProfileView>();const [name,setName]=useState('');
 const [busy,setBusy]=useState(false);const [error,setError]=useState('');const [login,setLogin]=useState('');
 const [adding,setAdding]=useState(false);
 const [loginId,setLoginId]=useState('');
 const [usageAttempt,setUsageAttempt]=useState(0);
 const panel=useSettingsPanel(!!name.trim(),busy);
 const mounted=useRef(true);useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
 const run=async(request:ProfileAction)=>{
  if(busy)return;setBusy(true);setError('');
  try{
   const result=await api.accountProfiles(runner,request);
   if(!mounted.current)return;
   setView(result.view);
   if(request.action==='create'){
    setName('');setAdding(false);
    if(result.createdProfileId && result.loginCommand){
      setLoginId(result.createdProfileId);setLogin(result.loginCommand);return;
    }
    // Older runners return only the updated list.
    const added=result.view?.profiles.filter(p=>p.name===request.name && !view?.profiles.some(old=>old.id===p.id));
    if(added?.length!==1){setError('목록에서 추가한 계정의 로그인 방법을 선택하세요.');return;}
    setLoginId(added[0].id);
    const next=await api.accountProfiles(runner,{action:'login',id:added[0].id});
    if(mounted.current)setLogin(next.loginCommand??'');
   }else if(request.action==='login'){
    setLoginId(request.id);setLogin(result.loginCommand??'');
   }else if(request.action==='check'&&result.view?.profiles.find(p=>p.id===request.id)?.status==='ready'){
    setLoginId('');setLogin('');
   }
  }
  catch(e){if(mounted.current)setError(e instanceof Error?e.message:String(e));}
  finally{if(mounted.current)setBusy(false);}
 };
 useEffect(()=>{if(panel.active)void run({action:'list',identify:true});},[runner,panel.active]);
 const priorityLabel=view?.rankedDefault?'계정 우선순위':'자동 전환 우선순위';
 const loginProfile=view?.profiles.find(p=>p.id===loginId);
 // The account a new thread starts on: the highest ranked ready one not waiting for quota.
 const startProfile=view&&(view.rankedDefault?orderedProfiles(view.profiles).find(p=>p.status==='ready'&&!(p.recovery&&p.recovery.until>Date.now())):view.profiles.find(p=>p.id===view.defaultId));
 return <section className="field-group">
  <strong>계정 프로필</strong>
  <div>{(['claude','codex','agy'] as const).map(e=><button type="button" className="btn" key={e} aria-pressed={engine===e} onClick={()=>setEngine(e)}>{ENGINE_LABEL[e]}</button>)}</div>
  {engine!=='claude'?<p role="status">{ENGINE_LABEL[engine]} 계정 프로필 기능은 추후 지원 예정입니다.</p>:<>
   <p className="small">로그인은 이 러너 머신의 터미널에서 진행합니다. 작업 폴더와 대화 이력은 공유하고 로그인은 계정별로 분리합니다.</p>
   {!adding&&!loginId&&<button className="btn" disabled={busy||!view} onClick={()=>{setAdding(true);setError('');}}>＋ 계정 추가</button>}
   {!adding&&!loginId&&<><button className="btn" disabled={busy} onClick={()=>{setUsageAttempt(n=>n+1);void run({action:'list',identify:true});}}>목록·사용량 새로고침</button>
   {view&&!view.rankedDefault&&<label>새 세션의 기본 계정<Select className="input" aria-label="새 세션의 기본 계정" value={view.defaultId??''} disabled={busy} onChange={e=>void run({action:'default',id:e.target.value})}>
    <option value="">기존 CLI 로그인</option>{orderedProfiles(view.profiles).map(p=><option key={p.id} value={p.id}>{profileName(p,view.profiles)}</option>)}
   </Select></label>}
   {view&&<div className="field-group">
    <span>기존 CLI 로그인{!startProfile?' · 새 스레드 기본':''}</span>
    <AccountLine account={view.cliAccount}/>
    {view.cliRecovery&&<RecoveryNotice recovery={view.cliRecovery}/>}
    <AccountUsage key={JSON.stringify([runner,view.cliAccount??null])} runner={runner} attempt={usageAttempt}/>
   </div>}
   {view&&orderedProfiles(view.profiles).map(p=><div className="field-group" key={p.id}>
    <span>{profileName(p,view.profiles)} · {statusLabel[p.status]}{p.id===startProfile?.id?' · 새 스레드 기본':''}{p.checkedAt?` · 확인 ${new Date(p.checkedAt).toLocaleString()}`:''}</span>
    <AccountLine account={p.account}/>
    {p.previousEmail&&<p className="error small" role="alert">이전 확인 때는 {p.previousEmail}(으)로 로그인되어 있었습니다. 의도한 계정이 아니면 로그인 방법에 따라 다시 로그인하세요. 맞다면 로그인 확인을 누르면 이 알림이 사라집니다.</p>}
    {p.recovery&&<RecoveryNotice recovery={p.recovery}/>}
    {p.status==='ready'&&<AccountUsage key={JSON.stringify([runner,p.account??null])} runner={runner} profileId={p.id} attempt={usageAttempt}/>}
    {p.priority!==undefined&&<label>{priorityLabel}<Select className="input" aria-label={`${profileName(p,view.profiles)} ${priorityLabel}`} value={p.priority} disabled={busy} onChange={e=>void run({action:'priority',id:p.id,priority:Number(e.target.value)})}>
     {view.profiles.map((_,index)=><option key={index} value={index+1}>{index+1}순위</option>)}
    </Select></label>}
    <div><button className="btn" disabled={busy} onClick={()=>void run({action:'login',id:p.id})}>로그인 방법</button>
    <button className="btn" disabled={busy} onClick={()=>void run({action:'check',id:p.id})}>로그인 확인</button>
    <button className="btn" disabled={busy} onClick={()=>void run({action:'remove',id:p.id})}>목록에서 제거</button></div>
   </div>)}
   {view?.autoSwitch!==undefined&&<label><input type="checkbox" checked={view.autoSwitch} disabled={busy} onChange={e=>void run({action:'autoSwitch',enabled:e.target.checked})}/> 사용 한도 도달 시 계정 자동 전환</label>}
   <p className="muted small">{view?.rankedDefault?'1순위가 기본 계정입니다. 새 스레드는 마지막 확인에서 로그인되어 있고 한도 대기가 끝난 계정 중 가장 높은 순위로 시작합니다.':'기본 계정 변경은 새 세션에 적용합니다.'} 자동 전환은 1순위부터 로그인된 계정을 확인하며 한도 회복을 기다리는 계정은 건너뜁니다. 자동으로 이동한 스레드는 유휴 상태에서 다음 메시지를 보낼 때 더 높은 순위의 회복된 계정으로 돌아갑니다. 직접 선택한 계정은 유지합니다. 기존 백그라운드 명령이 실행 중이어도 새 계정은 기존 권한 설정에 따라 작업할 수 있습니다. 같은 파일을 동시에 수정할 수 있습니다. 전환 후 첫 응답이 한도 거절뿐이면 원문을 한 번 재시도하고, 이미 답변이나 도구 실행이 있었다면 기존 기록과 함께 재개 요청을 한 번 보냅니다.</p></>}
   {adding&&<form className="field-group" onSubmit={e=>{e.preventDefault();if(!busy&&name.trim())void run({action:'create',name:name.trim()});}}>
    <strong>1 / 2 · 계정 이름</strong>
    <label>계정 이름<input className="input" autoFocus maxLength={60} value={name} onChange={e=>setName(e.target.value)} placeholder="개인 계정 / 업무 계정"/></label>
    <div><button className="btn" disabled={busy||!name.trim()}>다음</button> <button type="button" className="btn" disabled={busy} onClick={()=>{setAdding(false);setName('');}}>취소</button></div>
   </form>}
   {loginId&&<div className="field-group"><strong>2 / 2 · {loginProfile&&profileName(loginProfile,view!.profiles)} 로그인</strong>
    <p>이 러너의 터미널에서 명령을 실행한 뒤 로그인을 확인하세요. 다른 계정은 브라우저의 프라이빗 창에서 로그인하세요.</p>
    {login?<><textarea className="input" readOnly value={login} aria-label="Claude 공식 로그인 명령" rows={4}/>
    <button className="btn" onClick={()=>void navigator.clipboard.writeText(login).catch(()=>setError('명령을 직접 선택해서 복사해 주세요'))}>명령 복사</button></>:<button className="btn" disabled={busy} onClick={()=>void run({action:'login',id:loginId})}>로그인 명령 조회</button>}
    <small>{statusLabel[view?.profiles.find(p=>p.id===loginId)?.status??'unknown']}</small>
    <div><button className="btn" disabled={busy} onClick={()=>void run({action:'check',id:loginId})}>로그인 확인</button> <button className="btn" disabled={busy} onClick={()=>{setLogin('');setLoginId('');}}>목록으로</button></div>
   </div>}
   {busy&&<p role="status">계정 정보를 처리하고 있습니다…</p>}{error&&<p className="error" role="alert">{error}</p>}
  </>}
 </section>;
}

export function TaskAccountProfile({slot,onChosen,task,onNotice,onSelected}:{slot?:HTMLDivElement|null;onChosen?:()=>void;task:TaskView;onNotice:(text:string)=>void;onSelected:(id:string|null|undefined)=>void}){
 const [open,setOpen]=useState(false);const [result,setResult]=useState<ProfileReport>();
 const [busy,setBusy]=useState(false);const [error,setError]=useState('');const version=useRef(0);const selecting=useRef<number|undefined>(undefined);const refreshPending=useRef(false);
 useEffect(()=>{version.current++;selecting.current=undefined;refreshPending.current=false;setOpen(false);setResult(undefined);setBusy(false);setError('');return()=>{version.current++;selecting.current=undefined;refreshPending.current=false;};},[task.id,task.reply_session_id,task.runner_id,task.engine]);
 useEffect(()=>{
  setOpen(false);
  if(slot && (result||error) && task.engine==='claude' && selecting.current===undefined)void run('list');
 },[slot]);
 const run=async(action:'list'|'select',id?:string)=>{
  let failed=false;const token=++version.current;if(action==='select'){selecting.current=token;onSelected(undefined);}setBusy(true);setError('');
  try{const next=await api.taskAccountProfiles(task.id,action,id);if(version.current!==token)return;setResult(next);onSelected(next.view?.selectedId??null);if(action==='select'){onChosen?.();onNotice('계정을 변경했습니다. 다음 메시지부터 같은 대화를 선택한 계정으로 이어갑니다.');}}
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
 const selectedProfile=result?.view?.profiles.find(p=>p.id===result.view?.selectedId);
 const selected=selectedProfile?profileName(selectedProfile,result!.view!.profiles):'기존 CLI 로그인';
 if(!slot||task.engine!=='claude')return null;
 const ready=orderedProfiles(result?.view?.profiles??[]).filter(p=>p.status==='ready');
 return createPortal(<div className="account-menu" onMouseEnter={()=>setOpen(true)} onMouseLeave={e=>{if(!e.currentTarget.contains(document.activeElement))setOpen(false);}}>
  <button type="button" className="item" aria-haspopup="true" aria-expanded={open} onClick={()=>setOpen(true)} onKeyDown={e=>{if(e.key==='ArrowRight'){e.preventDefault();setOpen(true);requestAnimationFrame(()=>slot.querySelector<HTMLButtonElement>('[role=menuitemradio]:not(:disabled)')?.focus());}}}>
   계정 전환 <span>{result?selected:'계정 확인 중'} ›</span>
  </button>
  {open&&<div className="account-choices" style={slot.getBoundingClientRect().left<208?{left:'100%',right:'auto'}:undefined} role="menu" aria-label="사용할 계정">
   {result?.view&&[{id:'',name:'기존 CLI 로그인',recovery:result.view.cliRecovery},...ready].map(p=>{
    const current=(result.view?.selectedId??'')===p.id;
    return <button key={p.id} type="button" className="item" role="menuitemradio" aria-checked={current} disabled={busy||current} onClick={()=>void run('select',p.id)}>{p.id?profileName(p as AccountProfile,result.view!.profiles):p.name}{current&&' ✓'}{p.recovery&&<RecoveryNotice recovery={p.recovery}/>}</button>;
   })}
   {busy&&<small role="status">조회·변경 중…</small>}
   {error&&<><p role="alert">{error}</p><button className="item" disabled={busy} onClick={()=>void run('list')}>계정 다시 조회</button></>}
  </div>}
 </div>,slot);
}
