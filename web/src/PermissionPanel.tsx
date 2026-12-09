import {permissionAllowLabel} from './PermissionApproval.tsx';
import { subscribePermissionRules } from './permissionRefresh.ts';
import { Select } from './Select.tsx';
import {useEffect,useMemo,useRef,useState} from 'react';
import {X,Plus,ShieldCheck} from 'lucide-react';
import {Modal} from './Modal.tsx';
import {mergePermissionDraft} from './permissionDraft.ts';
import {api,workspaceOperationId} from './api.ts';
import {SharedPending} from './workspace.ts';
import type {Approval,TaskView} from './types.ts';
import {type PermissionRule,type PermissionView,validateRule,permissionRulesContainInput} from '../../shared/permissions.ts';
import './permissions.css';
const labels={thread:'이 스레드',project:'이 프로젝트',hub:'허브 전체'};
const kindLabels={command:'명령 실행',file:'파일 접근',tool:'도구 호출',turn:'턴 전체 권한'};
const cache=new Map<string,PermissionView>();
export type PermissionLeave=(action:()=>void)=>void;
export function openPermissionPanel(taskId:string,approvalId?:string){window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId,approvalId}}));}
export function PermissionPanel({task,approval,approvalId,onClose,onAllowOnly,register}:{task:TaskView;approval?:Approval;approvalId?:string;onClose:()=>void;onAllowOnly:()=>Promise<void>;register:(leave:PermissionLeave)=>void}){
 const [saved,setSaved]=useState<PermissionView>(()=>cache.get(task.id)!);
 const [scope,setScope]=useState<PermissionRule['scope']>('thread');
 const [draft,setDraft]=useState<PermissionRule>();
 const [items,setItems]=useState<PermissionRule[]>(()=>cache.get(task.id)?.items??[]);
 const [error,setError]=useState(''),[busy,setBusy]=useState(false),[reload,setReload]=useState(0);
 const [leaving,setLeaving]=useState<{action:()=>void}>();
 const [pending,setPending]=useState<string>();
 const [volatilePending,setVolatilePending]=useState(false);
 const [conflict,setConflict]=useState<{latest:PermissionView;local:PermissionRule[]}>();
 const [inputText,setInputText]=useState('{}'),[inputError,setInputError]=useState('');
 useEffect(()=>{setInputText(draft?.inputDigest?'':JSON.stringify(draft?.input??{},null,2));setInputError('')},[draft?.id]);
 const lock=useRef(false),alive=useRef(true),seeded=useRef(false),generation=useRef(0);
 const dirty=!!draft||!!saved&&items!==saved.items&&JSON.stringify(items)!==JSON.stringify(saved.items);
 const refreshRules=useRef(()=>{}),wasBlocked=useRef(false);
 const current=useRef({dirty,busy,revision:saved?.revision});current.current={dirty,busy,revision:saved?.revision};
 const makeRule=(view:PermissionView):PermissionRule=>{
   const q=approval?.permission,target=q?.kind==='command'?q.command?.join(' '):q?.kind==='file'||q?.kind==='turn'?q.targets?.[0]?.path:q?.tool;
   return {id:workspaceOperationId(),scope:'thread',scopeId:view.taskId,engines:'*',kind:q?.kind??'command',runnerId:view.runnerId??'',target:target??'',match:q?.targets?.[0]?.tree?'tree':'exact',cwd:q?.cwd??view.cwd??undefined,action:q?.targets?.[0]?.action??'read',connection:q?.connection,...(q?.inputDigest?{inputDigest:q.inputDigest}:{input:q?.input??{}})};
 };
 useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[]);
 const accept=(value:PermissionView)=>{cache.delete(task.id);cache.set(task.id,value);while(cache.size>40)cache.delete(cache.keys().next().value!);setSaved(value);setItems(value.items)};
 useEffect(()=>{
  const controller=new AbortController();
  const load=()=>{if(current.current.dirty||current.current.busy||document.hidden)return;const read=++generation.current;void api.permissionRules(task.id,undefined,undefined,controller.signal).then(value=>{
    if(controller.signal.aborted||read!==generation.current||current.current.dirty||current.current.busy)return;accept(value);setError('');
    if(approval&&!seeded.current){seeded.current=true;if(approval.permission?.supported)setDraft(makeRule(value));else setError(approval.permission?.reason??'이 요청은 규칙 등록을 지원하지 않습니다');}
  },e=>{if(!controller.signal.aborted&&read===generation.current)setError(e.message)})};
  refreshRules.current=load;
  const unsubscribe=subscribePermissionRules(task.id,()=>current.current.revision,load);
  load();window.addEventListener('focus',load);document.addEventListener('visibilitychange',load);
  return()=>{controller.abort();unsubscribe();window.removeEventListener('focus',load);document.removeEventListener('visibilitychange',load)};
 },[task.id,reload,approval?.id]);
 useEffect(()=>{const blocked=dirty||busy;if(wasBlocked.current&&!blocked)refreshRules.current();wasBlocked.current=blocked},[dirty,busy]);
 const leave:PermissionLeave=action=>{if(lock.current)return;if(dirty||pending)setLeaving({action});else{onClose();action()}};
 register(leave);
 useEffect(()=>{const before=(e:BeforeUnloadEvent)=>{if(current.current.dirty){e.preventDefault();e.returnValue=''}};window.addEventListener('beforeunload',before);return()=>window.removeEventListener('beforeunload',before)},[]);
 const close=()=>leave(()=>{});
 useEffect(()=>{const key=(e:KeyboardEvent)=>{if(e.key==='Escape'&&!e.defaultPrevented&&!document.querySelector('[aria-modal="true"]')){e.preventDefault();e.stopPropagation();close()}};document.addEventListener('keydown',key);return()=>document.removeEventListener('keydown',key)});
 const update=(patch:Partial<PermissionRule>)=>setDraft(d=>d?{...d,...patch}:d);
 const save=async(after?:()=>void)=>{
  if(!saved||lock.current||conflict)return;if(approvalId&&!approval&&!pending){setError('승인 요청이 이미 처리되었거나 만료됐습니다. 규칙은 저장하지 않았습니다');return}let next=items;
  try{if(inputError&&draft?.kind==='tool'&&draft.match==='exact')throw Error(inputError);if(draft){const rule=validateRule(draft);next=[...items.filter(r=>r.id!==rule.id),rule]}}catch(e){setError((e as Error).message);return}
  ++generation.current;lock.current=true;setBusy(true);setError('');const op=pending??workspaceOperationId();
  const direct=permissionRulesContainInput({items:next});
  try{const result=await api.permissionRules(task.id,{revision:saved.revision,items:next},approvalId,undefined,op);if(!alive.current)return;accept(result);setDraft(undefined);setPending(undefined);setVolatilePending(false);setConflict(undefined);if(approvalId&&!after)onClose();if(after){setLeaving(undefined);onClose();after()}}
  catch(e){if(!alive.current)return;if(e instanceof SharedPending)setPending(e.operationId??op);setError(e instanceof Error?e.message:String(e));const status=(e as {status?:number}).status;const rejected=!!status&&status>=400&&status<500&&![408,425,429].includes(status);if(rejected){setPending(undefined);setVolatilePending(false)}else {setPending(op);setVolatilePending(direct)}if(status===409){try{const latest=await api.permissionRules(task.id);if(alive.current)setConflict({latest,local:next})}catch{/* Keep the existing draft and original error. */}}}
  finally{lock.current=false;if(alive.current)setBusy(false)}
 };
 const ruleRows=useMemo(()=>{
  const shown=items.filter(r=>scope==='thread'||scope==='project'&&r.scope!=='thread'||scope==='hub'&&r.scope==='hub');
  return shown.map(r=><article className="permission-rule" key={r.id}><strong>{r.target}</strong><small>{kindLabels[r.kind]} · {labels[r.scope]} · {r.engines==='*'?'모든 엔진':r.engines.join(', ')}</small><small>{r.kind==='turn'?'현재 턴 동안 · ':''}{r.action??''} {r.cwd??r.connection??''}</small><button className="btn" onClick={()=>{if(r.scope!==scope){setScope(r.scope);return}setDraft({...r})}}>{r.scope===scope?'수정':'출처로 이동'}</button></article>);
 },[items,scope]);
 return <aside className="permission-panel" aria-label="Whitelist" onMouseDown={e=>e.stopPropagation()}>
  <header className="permission-heading"><h2><ShieldCheck size={16}/> Whitelist</h2><button className="icon-btn" aria-label="Whitelist 닫기" onClick={close}><X/></button></header>
  <div className="permission-body"><p className="small muted">{task.project_name} #{task.seq} · {task.title}</p>
  <nav className="permission-scopes">{Object.entries(labels).map(([key,label])=><button key={key} className="btn" aria-pressed={scope===key} onClick={()=>{if(draft){setError('편집 중인 규칙을 저장하거나 취소해 주세요');return}setScope(key as PermissionRule['scope'])}}>{label}</button>)}</nav>
  {approval?.permission?.targets&&<div className="permission-required"><strong>이번 요청 전체 범위</strong>{approval.permission.targets.map((t,i)=><p key={i}>{t.path}{t.tree?' 및 하위 경로':''} · {t.action==='read'?'읽기':t.action==='write'?'생성·수정':'삭제'}</p>)}<small>모든 행을 허용하는 규칙이 있어야 저장과 승인을 완료합니다.</small></div>}
  <p className="small muted">허용 규칙의 합집합을 적용합니다. 대상과 실행 위치는 계속 확인합니다.</p>
  {error&&<p className="error" role="alert">{error}</p>}
  {volatilePending&&<p className="permission-transient-note">입력 원문은 전송 대기열에 저장하지 않았습니다. 이 화면의 초안을 유지한 채 연결 복구 후 접수 결과를 확인해 주세요. 자동 재전송하지 않습니다.</p>}
  {approvalId&&!approval&&<p role="alert">{pending?'요청이 종료되었습니다. 이전 저장의 접수 결과를 확인해 주세요.':'요청이 종료되었습니다. 규칙 저장과 허가를 중단했습니다.'}</p>}
  {conflict&&<div className="permission-conflict"><p>최신 규칙을 가져왔습니다. 내 초안은 유지했습니다.</p>{mergePermissionDraft(saved.items,conflict.local,conflict.latest.items).conflicts.length>0&&<p>같은 규칙을 양쪽에서 수정했습니다. 충돌하는 규칙에 적용할 내용을 선택하세요.</p>}{(['remote','local'] as const).map(prefer=><button className="btn" disabled={busy} key={prefer} onClick={()=>{const merged=mergePermissionDraft(saved.items,conflict.local,conflict.latest.items,prefer);setSaved(conflict.latest);setItems(merged.items);setDraft(undefined);setConflict(undefined);setError('최신 목록에 합쳤습니다. 내용을 확인하고 저장해 주세요')}}>{prefer==='remote'?'충돌은 최신 값 유지':'충돌은 내 변경 유지'}</button>)}</div>}

  {!saved&&<p>규칙을 불러오는 중…</p>}
  <fieldset className="permission-list" disabled={busy||!!conflict||!!draft||!!pending}>{ruleRows}</fieldset>
  <button className="btn" disabled={!saved?.runnerId||busy||!!conflict||!!draft||!!pending} onClick={()=>{setScope('thread');setDraft(makeRule(saved))}}><Plus size={14}/> 규칙 추가</button>
  {draft&&<div className="permission-editor"><h3>허용 규칙 편집</h3>
   <label>요청 종류<Select disabled={busy||!!conflict||!!pending||!!approval} value={draft.kind} onChange={e=>update({kind:e.target.value as PermissionRule['kind'],match:e.target.value==='turn'?'tree':'exact'})}>{Object.entries(kindLabels).map(([k,v])=><option key={k} value={k}>{v}</option>)}</Select></label>
   <label>대상<input disabled={busy||!!conflict||!!pending} value={draft.target} onChange={e=>update({target:e.target.value})}/></label>
   <label>일치 방식<Select value={draft.match} disabled={busy||!!conflict||!!pending} onChange={e=>update({match:e.target.value as PermissionRule['match']})}>
    <option value="exact">{draft.kind==='tool'?'이 도구·같은 입력만':'정확한 대상만'}</option>
    {draft.kind==='command'?<><option value="arguments">추가 인자 허용</option><option value="prefix">더 넓은 명령 선택</option></>:draft.kind==='tool'?<><option value="inputs">이 도구의 모든 입력</option><option value="connection">이 연결의 모든 도구</option></>:<option value="tree">폴더와 하위 경로</option>}
   </Select></label>
   {draft.kind==='command'&&<label>실제 작업 폴더<input disabled={busy||!!conflict||!!pending} value={draft.cwd??''} onChange={e=>update({cwd:e.target.value})}/></label>}
   {(draft.kind==='file'||draft.kind==='turn')&&<label>행위<Select disabled={busy||!!conflict||!!pending} value={draft.action} onChange={e=>update({action:e.target.value as PermissionRule['action']})}><option value="read">읽기</option><option value="write">생성·내용 수정</option><option value="delete">삭제</option></Select></label>}
   {draft.kind==='tool'&&<><label>연결 식별자<input disabled={busy||!!conflict||!!pending} value={draft.connection??''} onChange={e=>update({connection:e.target.value})}/></label>
    {draft.match==='exact'&&(draft.inputDigest?<div className="permission-input-preserved"><p>기존 입력과 동일 (원문 미보관)</p><p className="small muted">비교값만 저장하므로 이전 입력을 다시 표시할 수 없습니다. 다른 조건을 수정해도 기존 입력 조건은 유지됩니다.</p><button className="btn" disabled={busy||!!conflict||!!pending} onClick={()=>{update({inputDigest:undefined,input:undefined});setInputText('');setInputError('새 입력을 JSON으로 지정해 주세요')}}>입력 조건 변경</button></div>:<label>동일 입력 (JSON)<textarea disabled={busy||!!conflict||!!pending} value={inputText} placeholder="새 입력을 JSON으로 지정하세요" onChange={e=>{setInputText(e.target.value);try{update({input:JSON.parse(e.target.value),inputDigest:undefined});setInputError('');setError('')}catch{setInputError('올바른 JSON이 필요합니다');setError('올바른 JSON이 필요합니다')}}}/></label>)}
    <p className="small muted">같은 입력 조건은 비교값만 저장합니다. 원문은 다시 표시하지 않으며 조건을 바꾸려면 새 입력을 지정합니다.</p><p className="small muted">현재 Claude에서 실행 중인 연결과 도구를 확인할 수 있는 HTTP/SSE MCP를 지원합니다. 같은 연결의 외부 계정이나 로그인 정보만 바뀌면 기존 규칙을 유지합니다. Codex 일반 MCP는 실행 승인과 확인 질문을 구분할 정보가 부족하고, AGY 일반 도구는 연결 식별 정보가 없어 직접 승인이 필요합니다. 모든 엔진을 선택해도 검증된 같은 연결의 요청에만 적용합니다. 연결 식별자는 승인 카드에서 가져오는 것을 권장하며 임의로 입력한 미검증 연결에는 적용하지 않습니다.</p></>}
   <label>규칙 범위<Select disabled={busy||!!conflict||!!pending} value={draft.scope} onChange={e=>{const scope=e.target.value as PermissionRule['scope'];update({scope,scopeId:scope==='hub'?'hub':scope==='project'?saved.projectId:saved.taskId})}}>{Object.entries(labels).map(([k,v])=><option value={k} key={k}>{v}</option>)}</Select></label>
   <fieldset disabled={busy||!!conflict||!!pending}><legend>적용 엔진</legend><label><input type="checkbox" checked={draft.engines==='*'} onChange={e=>update({engines:e.target.checked?'*':['claude']})}/>모든 엔진</label>{draft.engines!=='*'&&['claude','codex','agy'].map(engine=><label key={engine}><input type="checkbox" checked={draft.engines.includes(engine)} onChange={e=>update({engines:e.target.checked?[...draft.engines as string[],engine]:(draft.engines as string[]).filter(x=>x!==engine)})}/>{engine}</label>)}</fieldset>
   <p className="small muted">실행 위치: {draft.runnerId}. 다른 서버의 같은 경로에는 적용하지 않습니다.</p>
   <p className="small muted">{draft.kind==='turn'?'현재 턴의 후속 작업에도 권한이 유지될 수 있으며 규칙 삭제로 회수되지 않습니다.':'복합 명령·불명확한 대상·미지원 요청은 사용자에게 묻습니다.'}</p>
   <div className="form-actions"><button className="btn" disabled={busy||!!conflict||!!pending} onClick={()=>{try{if(inputError&&draft?.kind==='tool'&&draft.match==='exact')throw Error(inputError);const r=validateRule(draft);setItems([...items.filter(x=>x.id!==r.id),r]);setDraft(undefined);setError('')}catch(e){setError((e as Error).message)}}}>목록에 반영</button><button className="btn" disabled={busy||!!conflict||!!pending} onClick={()=>setDraft(undefined)}>편집 취소</button>{items.some(r=>r.id===draft.id)&&<button className="btn danger" disabled={busy||!!conflict||!!pending} onClick={()=>{setItems(items.filter(r=>r.id!==draft.id));setDraft(undefined)}}>목록에서 삭제</button>}</div>
  </div>}
  <div className="form-actions"><button className="btn primary" disabled={busy||!dirty||!!conflict||!!approvalId&&!approval&&!pending} onClick={()=>void save()}>{busy?'저장 중…':pending?'접수 결과 확인':approval?'규칙 저장하고 '+permissionAllowLabel(approval,'이번 요청 허가'):'변경 저장'}</button><button className="btn" disabled={busy||dirty||!!pending} onClick={()=>setReload(n=>n+1)}>최신 목록</button></div>
  {error&&approval&&<button className="btn" disabled={busy||!!pending} onClick={()=>{if(lock.current)return;lock.current=true;setBusy(true);void onAllowOnly().then(onClose,e=>setError(e instanceof Error?e.message:String(e))).finally(()=>{lock.current=false;if(alive.current)setBusy(false)})}}>{'저장 없이 '+permissionAllowLabel(approval,'이번 요청 허가')}</button>}
  <p className="small muted">저장 이후 새 요청부터 적용합니다. 이미 허가된 실행과 다른 대기 요청은 바꾸지 않습니다. 연결이 끊기면 새 승인은 대기합니다.</p>
  </div>
  {leaving&&<Modal title="저장하지 않은 변경이 있습니다" onClose={()=>setLeaving(undefined)}><div className="form"><p>편집 대상은 저장하거나 버릴 때까지 현재 스레드로 유지됩니다.</p>{pending&&<p>{volatilePending?'저장 결과를 확인하지 못했습니다. 버리면 이 화면의 초안이 사라지며, 이미 처리된 저장은 취소되지 않습니다.':'공유 작업의 저장 승인을 기다립니다. 버리더라도 이미 접수한 작업이 취소되지는 않습니다.'}</p>}<div className="form-actions"><button className="btn" disabled={busy} onClick={()=>setLeaving(undefined)}>계속 편집</button><button className="btn" disabled={busy} onClick={()=>{const action=leaving.action;setLeaving(undefined);onClose();action()}}>버리고 이동</button><button className="btn primary" disabled={busy||!!conflict} onClick={()=>void save(leaving.action)}>저장하고 이동</button></div></div></Modal>}
 </aside>;
}
