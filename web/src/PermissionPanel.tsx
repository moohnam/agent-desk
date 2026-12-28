import {McpConsentScope,permissionAllowLabel,PermissionProofView} from './PermissionApproval.tsx';
import {MCP_SOURCE_LABEL,connectionEngine,connectionSummary,ruleConnectionLabel,type McpConnection} from './mcpConnections.ts';
import {ENGINE_LABEL} from '../../shared/compose.ts';
import { subscribePermissionRules } from './permissionRefresh.ts';
import { Select } from './Select.tsx';
import {useEffect,useMemo,useRef,useState} from 'react';
import {X,Plus,ShieldCheck,ShieldPlus} from 'lucide-react';
import {Modal} from './Modal.tsx';
import {mergePermissionDraft,savedAlready} from './permissionDraft.ts';
import {splitId} from './federation.ts';
import {api,ApiError,workspaceOperationId} from './api.ts';
import {SharedPending} from './workspace.ts';
import type {Approval,TaskView} from './types.ts';
import {type PermissionRule,type PermissionView,validateRule,permissionRulesContainInput} from '../../shared/permissions.ts';
import './permissions.css';
const labels={thread:'이 스레드',project:'이 프로젝트',hub:'허브 전체'};
const kindLabels={command:'명령 실행',file:'파일 접근',tool:'도구 호출',turn:'턴 전체 권한'};
const toolMatchLabels:Record<string,string>={exact:'같은 입력만',inputs:'모든 입력',connection:'이 연결의 모든 도구'};
const cache=new Map<string,PermissionView>();
/** `cancel`: the user stays, or it cannot be left now. */
export type PermissionLeave=(action:()=>void,cancel?:()=>void)=>void;
export function openPermissionPanel(taskId:string,approvalId?:string){window.dispatchEvent(new CustomEvent('desk-whitelist',{detail:{taskId,approvalId}}));}
export function PermissionPanel({task,approval,approvalId,onClose,onAllowOnly,register,unsaved}:{task:TaskView;approval?:Approval;approvalId?:string;onClose:()=>void;onAllowOnly:()=>Promise<void>;register:(leave:PermissionLeave)=>void;unsaved:{current:boolean}}){
 const [mcpReview,setMcpReview]=useState<import('../../shared/mcp-consent.ts').McpConnectionReview>(),[mcpConfirmed,setMcpConfirmed]=useState(false);
 const needsMcpConsent=!!approval?.permission?.mcp&&mcpReview?.state!=='approved';
 useEffect(()=>{const c=new AbortController();setMcpConfirmed(false);setMcpReview(undefined);if(approval?.permission?.mcp)void api.mcpConnectionReview(approval.id,c.signal).then(v=>{if(!c.signal.aborted)setMcpReview(v)},()=>{});return()=>c.abort()},[approval?.id]);
 const [saved,setSaved]=useState<PermissionView>(()=>cache.get(task.id)!);
 const [scope,setScope]=useState<PermissionRule['scope']>('thread');
 const [draft,setDraft]=useState<PermissionRule>();
 const [items,setItems]=useState<PermissionRule[]>(()=>cache.get(task.id)?.items??[]);
 const [error,setError]=useState(''),[busy,setBusy]=useState(false),[reload,setReload]=useState(0);
 const [leaving,setLeaving]=useState<{action:()=>void;cancel?:()=>void}>();
 // The panel can go before the answer, with its thread: then what waited for it is called off.
 const waiting=useRef<typeof leaving>(undefined);
 const settle=()=>{const was=waiting.current;waiting.current=undefined;setLeaving(undefined);return was};
 useEffect(()=>()=>waiting.current?.cancel?.(),[]);
 const [pending,setPending]=useState<string>();
 const submission=useRef<{rules:import('../../shared/permissions.ts').PermissionRules;approvalId?:string;mcpReview?:import('../../shared/mcp-consent.ts').McpConsentConfirmation}|undefined>(undefined);
 // This hub keeps no receipt of a save, so one that was not answered may have been made.
 const unanswered=useRef(false);
 const [volatilePending,setVolatilePending]=useState(false);
 const [conflict,setConflict]=useState<{latest:PermissionView;local:PermissionRule[];unsure?:boolean}>();
 const [inputText,setInputText]=useState('{}'),[inputError,setInputError]=useState('');
 useEffect(()=>{setInputText(draft?.inputDigest?'':JSON.stringify(draft?.input??{},null,2));setInputError('')},[draft?.id]);
 const [connections,setConnections]=useState<{read?:string;items:McpConnection[]}>({items:[]}),[connectionsError,setConnectionsError]=useState('');
 // A rule can arrive with a connection this panel has not seen yet, so each new rules revision rereads the names.
 const [connectionsReload,setConnectionsReload]=useState(0),connectionsFor=JSON.stringify([saved?.revision,saved?.runnerId,task.engine]);
 useEffect(()=>{const c=new AbortController();void api.mcpConnections(task.id,undefined,c.signal).then(items=>{if(c.signal.aborted)return;setConnections({read:connectionsFor,items});setConnectionsError('')},e=>{if(!c.signal.aborted)setConnectionsError(e.message)});return()=>c.abort()},[task.id,connectionsFor,reload,connectionsReload]);
 const connectionList={runnerId:saved?.runnerId??null,engine:task.engine,items:connections.items,complete:!!saved&&connections.read===connectionsFor&&!connectionsError};
 const stored=draft&&saved?.items.find(r=>r.id===draft.id);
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
 const leave:PermissionLeave=(action,cancel)=>{if(lock.current){cancel?.();return}if(dirty||pending)setLeaving(waiting.current={action,cancel});else{onClose();action()}};
 // What is being saved goes on to `action`, as the disabled buttons say.
 const stay=()=>{if(lock.current)return;settle()?.cancel?.()};
 register(leave);unsaved.current=dirty;
 useEffect(()=>{const before=(e:BeforeUnloadEvent)=>{if(current.current.dirty){e.preventDefault();e.returnValue=''}};window.addEventListener('beforeunload',before);return()=>window.removeEventListener('beforeunload',before)},[]);
 const close=()=>leave(()=>{});
 useEffect(()=>{const key=(e:KeyboardEvent)=>{if(e.key==='Escape'&&!e.defaultPrevented&&!document.querySelector('[aria-modal="true"]')){e.preventDefault();e.stopPropagation();close()}};document.addEventListener('keydown',key);return()=>document.removeEventListener('keydown',key)});
 const update=(patch:Partial<PermissionRule>)=>setDraft(d=>d?{...d,...patch}:d);
 const save=async(after?:()=>void)=>{
  if(!saved||lock.current||conflict)return;
  if(!pending&&needsMcpConsent&&(!mcpConfirmed||!mcpReview)){setError('연결과 적용될 기존 규칙을 먼저 확인해 주세요');return;}
if(approvalId&&!approval&&!pending){setError('승인 요청이 이미 처리되었거나 만료됐습니다. 규칙은 저장하지 않았습니다');return}let next=items;
  try{if(inputError&&draft?.kind==='tool'&&draft.match==='exact')throw Error(inputError);if(draft){const rule=validateRule(draft);next=[...items.filter(r=>r.id!==rule.id),rule]}}catch(e){setError((e as Error).message);return}
  ++generation.current;lock.current=true;setBusy(true);setError('');const op=pending??workspaceOperationId();
  if(!pending||!submission.current)submission.current=structuredClone({rules:{revision:saved.revision,items:next},approvalId,mcpReview:needsMcpConsent&&mcpReview?{registration:mcpReview.registration,rulesRevision:mcpReview.rulesRevision}:undefined});
  const submitted=submission.current;
  const direct=permissionRulesContainInput(submitted.rules);
  const done=(result:PermissionView)=>{unanswered.current=false;submission.current=undefined;accept(result);setError('');setDraft(undefined);setPending(undefined);setVolatilePending(false);setConflict(undefined);if(approvalId&&!after)onClose();if(after){settle();onClose();after()}};
  try{const result=await api.permissionRules(task.id,submitted.rules,submitted.approvalId,undefined,op,submitted.mcpReview);if(alive.current)done(result)}
  catch(e){if(!alive.current)return;if(e instanceof SharedPending)setPending(e.operationId??op);setError(e instanceof Error?e.message:String(e));const status=(e as {status?:number}).status;const rejected=!!status&&status>=400&&status<500&&![408,425,429].includes(status);const unsure=!splitId(task.id)[0]&&(unanswered.current||e instanceof ApiError&&e.retried);unanswered.current=!rejected&&!(e instanceof SharedPending);if(rejected){submission.current=undefined;setPending(undefined);setVolatilePending(false)}else {setPending(op);setVolatilePending(direct)}if(status===409){if(approval?.permission?.mcp){setMcpConfirmed(false);void api.mcpConnectionReview(approval.id).then(v=>{if(alive.current)setMcpReview(v)},()=>{if(alive.current)setMcpReview(undefined)});}try{const latest=await api.permissionRules(task.id);if(!alive.current)return;if(unsure&&savedAlready(saved.items,submitted.rules.items,latest.items,!!submitted.approvalId)){done(latest);return}if(unsure)setError('앞서 저장한 결과를 확인하지 못했습니다. 이미 저장됐을 수도 있으니 최신 규칙을 확인해 주세요.');setConflict({latest,local:next,unsure})}catch{/* Keep the existing draft and original error. */}}}
  finally{lock.current=false;if(alive.current)setBusy(false)}
 };
 const ruleRows=useMemo(()=>{
  const shown=items.filter(r=>scope==='thread'||scope==='project'&&r.scope!=='thread'||scope==='hub'&&r.scope==='hub');
  return shown.map(r=><article className="permission-rule" key={r.id}><strong>{r.kind==='tool'&&r.match==='connection'?toolMatchLabels.connection:r.target}</strong>
   {r.kind==='tool'?<><small>{ruleConnectionLabel(r,connectionList)}</small><small>{r.match!=='connection'&&toolMatchLabels[r.match]+' · '}{labels[r.scope]}{r.engines!=='*'&&!!connectionEngine(r.connection)&&!r.engines.includes(connectionEngine(r.connection)!)&&' · 적용 엔진이 연결과 달라 쓰이지 않음'}</small></>
   :<><small>{kindLabels[r.kind]} · {labels[r.scope]} · {r.engines==='*'?'모든 엔진':r.engines.join(', ')}</small><small>{r.kind==='turn'?'현재 턴 동안 · ':''}{r.action??''} {r.cwd??''}</small></>}<button className="btn" onClick={()=>{if(r.scope!==scope){setScope(r.scope);return}setDraft({...r})}}>{r.scope===scope?'수정':'출처로 이동'}</button></article>);
 },[items,scope,connections,connectionsError,connectionsFor]);
 return <aside className="permission-panel" aria-label="Whitelist" onMouseDown={e=>e.stopPropagation()}>
  <header className="permission-heading"><h2><ShieldCheck size={16}/> Whitelist</h2><button className="icon-btn" aria-label="Whitelist 닫기" onClick={close}><X/></button></header>
  <div className="permission-body"><p className="small muted">{task.project_name} #{task.seq} · {task.title}</p>
  {task.permission_mode!=='default'&&<p className="small muted">규칙은 #ask에서만 쓰입니다.{task.permission_mode==='auto'&&' 이 스레드는 지금 #auto입니다.'}</p>}
  {approval?.permission?.mcp&&needsMcpConsent&&<section className="permission-required"><h3>이 연결 승인</h3>
  {mcpReview?<><p><strong>{mcpReview.registration.name}</strong> · {MCP_SOURCE_LABEL[mcpReview.registration.source]}</p><p>{mcpReview.registration.target??'접속 대상은 엔진이 알려 주지 않았습니다'}</p>
  <McpConsentScope withRule registration={mcpReview.registration} engine={approval.permission.engine} mode={task.permission_mode}/>
  <PermissionProofView kind="preview" proof={{rules:mcpReview.rules,revision:mcpReview.rulesRevision,at:'이번 확인 대상'}}/>
  <label><input type="checkbox" checked={mcpConfirmed} disabled={busy||!!pending||mcpReview.state==='stale'||mcpReview.state==='conflict'} onChange={e=>setMcpConfirmed(e.target.checked)}/>위 내용을 확인했고 이 연결을 승인합니다</label></>:<p>연결 확인 정보를 불러오는 중입니다. 실패하면 패널을 다시 열어 주세요.</p>}</section>}
  {approval?.permission?.engine==='agy'&&<p className="small muted">AGY는 #ask에서만 저장한 규칙을 자동 적용합니다. #auto에서는 규칙을 저장하고 이번 요청만 허가합니다.</p>}
  <McpConnections taskId={task.id} items={connections.items} error={connectionsError} onChange={items=>{setConnections(v=>({...v,items}));setConnectionsReload(n=>n+1)}}/>
  <nav className="permission-scopes">{Object.entries(labels).map(([key,label])=><button key={key} className="btn" aria-pressed={scope===key} onClick={()=>{if(draft){setError('편집 중인 규칙을 저장하거나 취소해 주세요');return}setScope(key as PermissionRule['scope'])}}>{label}</button>)}</nav>
  {approval?.permission?.targets&&<div className="permission-required"><strong>이번 요청 전체 범위</strong>{approval.permission.targets.map((t,i)=><p key={i}>{t.path}{t.tree?' 및 하위 경로':''} · {t.action==='read'?'읽기':t.action==='write'?'생성·수정':'삭제'}</p>)}<small>모든 행을 허용하는 규칙이 있어야 저장과 승인을 완료합니다.</small></div>}
  <p className="small muted">허용 규칙의 합집합을 적용합니다. 대상과 실행 위치는 계속 확인합니다.</p>
  {error&&<p className="error" role="alert">{error}</p>}
  {volatilePending&&<p className="permission-transient-note">입력 원문은 전송 대기열에 저장하지 않았습니다. 이 화면의 초안을 유지한 채 연결 복구 후 접수 결과를 확인해 주세요. 자동 재전송하지 않습니다.</p>}
  {approvalId&&!approval&&<p role="alert">{pending?'요청이 종료되었습니다. 이전 저장의 접수 결과를 확인해 주세요.':'요청이 종료되었습니다. 규칙 저장과 허가를 중단했습니다.'}</p>}
  {conflict&&<div className="permission-conflict"><p>최신 규칙을 가져왔습니다. 내 초안은 유지했습니다.</p>{mergePermissionDraft(saved.items,conflict.local,conflict.latest.items).conflicts.length>0&&<p>같은 규칙을 양쪽에서 수정했습니다. 충돌하는 규칙에 적용할 내용을 선택하세요.</p>}{(['remote','local'] as const).map(prefer=><button className="btn" disabled={busy} key={prefer} onClick={()=>{const latest=conflict.unsure&&prefer==='remote',items=latest?conflict.latest.items:mergePermissionDraft(saved.items,conflict.local,conflict.latest.items,prefer).items;setSaved(conflict.latest);setItems(items);setDraft(undefined);setConflict(undefined);setError(latest?'':'최신 목록에 합쳤습니다. 내용을 확인하고 저장해 주세요')}}>{prefer==='local'?'충돌은 내 변경 유지':conflict.unsure?'최신 목록만 쓰기':'충돌은 최신 값 유지'}</button>)}</div>}

  {!saved&&<p>규칙을 불러오는 중…</p>}
  <fieldset className="permission-list" disabled={busy||!!conflict||!!draft||!!pending}>{ruleRows}</fieldset>
  <button className="btn" disabled={!saved?.runnerId||busy||!!conflict||!!draft||!!pending} onClick={()=>{setScope('thread');setDraft(makeRule(saved))}}><Plus size={14}/> 규칙 추가</button>
  {!approval&&<p className="small muted">MCP 도구 규칙은 승인 카드의 ‘Whitelist에 추가’(<ShieldPlus aria-hidden="true"/>) 버튼으로 만듭니다.</p>}
  {draft&&<div className="permission-editor"><h3>허용 규칙 편집</h3>
   <label>요청 종류<Select disabled={busy||!!conflict||!!pending||!!approval||draft.kind==='tool'} value={draft.kind} onChange={e=>update({kind:e.target.value as PermissionRule['kind'],match:e.target.value==='turn'?'tree':'exact'})}>{Object.entries(kindLabels).filter(([k])=>k!=='tool'||draft.kind==='tool').map(([k,v])=><option key={k} value={k}>{v}</option>)}</Select></label>
   <label>{draft.kind==='tool'?'도구':'대상'}<input disabled={busy||!!conflict||!!pending||draft.kind==='tool'&&!!approval&&!stored} value={draft.target} onChange={e=>update({target:e.target.value})}/></label>
   <label>일치 방식<Select value={draft.match} disabled={busy||!!conflict||!!pending} onChange={e=>update({match:e.target.value as PermissionRule['match']})}>
    <option value="exact">{draft.kind==='tool'?'이 도구·같은 입력만':'정확한 대상만'}</option>
    {draft.kind==='command'?<><option value="arguments">추가 인자 허용</option><option value="prefix">더 넓은 명령 선택</option></>:draft.kind==='tool'?<><option value="inputs">이 도구의 모든 입력</option>{(stored?.match==='connection'||draft.match==='connection')&&<option value="connection">이 연결의 모든 도구</option>}</>:<option value="tree">폴더와 하위 경로</option>}
   </Select></label>
   {draft.kind==='tool'&&draft.match!=='exact'&&<p className="small">{draft.match==='inputs'?'이 도구를 어떤 값으로 호출해도 묻지 않습니다. 서버가 도구의 동작을 바꿔도 계속 적용됩니다.':'이 서버에 나중에 추가되는 도구까지 모두 묻지 않습니다.'}</p>}
   {draft.kind==='command'&&<label>실제 작업 폴더<input disabled={busy||!!conflict||!!pending} value={draft.cwd??''} onChange={e=>update({cwd:e.target.value})}/></label>}
   {(draft.kind==='file'||draft.kind==='turn')&&<label>행위<Select disabled={busy||!!conflict||!!pending} value={draft.action} onChange={e=>update({action:e.target.value as PermissionRule['action']})}><option value="read">읽기</option><option value="write">생성·내용 수정</option><option value="delete">삭제</option></Select></label>}
   {draft.kind==='tool'&&<><p>연결: {ruleConnectionLabel(draft,connectionList)}</p>
    {draft.match==='exact'&&(draft.inputDigest?<div className="permission-input-preserved"><p>기존 입력과 동일 (원문 미보관)</p><p className="small muted">비교값만 저장하므로 이전 입력을 다시 표시할 수 없습니다. 다른 조건을 수정해도 기존 입력 조건은 유지됩니다.</p><button className="btn" disabled={busy||!!conflict||!!pending} onClick={()=>{update({inputDigest:undefined,input:undefined});setInputText('');setInputError('새 입력을 JSON으로 지정해 주세요')}}>입력 조건 변경</button></div>:<label>동일 입력 (JSON)<textarea disabled={busy||!!conflict||!!pending} value={inputText} placeholder="새 입력을 JSON으로 지정하세요" onChange={e=>{setInputText(e.target.value);try{update({input:JSON.parse(e.target.value),inputDigest:undefined});setInputError('');setError('')}catch{setInputError('올바른 JSON이 필요합니다');setError('올바른 JSON이 필요합니다')}}}/></label>)}
    <p className="small muted">같은 입력 조건은 비교값만 저장합니다. 원문은 다시 표시하지 않으며 조건을 바꾸려면 새 입력을 지정합니다.</p><p className="small muted">로그인 계정만 바뀌면 규칙을 유지하고, 접속 대상이 바뀌면 연결을 다시 확인합니다.</p></>}
   <label>규칙 범위<Select disabled={busy||!!conflict||!!pending} value={draft.scope} onChange={e=>{const scope=e.target.value as PermissionRule['scope'];update({scope,scopeId:scope==='hub'?'hub':scope==='project'?saved.projectId:saved.taskId})}}>{Object.entries(labels).map(([k,v])=><option value={k} key={k}>{v}</option>)}</Select></label>
   {draft.kind==='tool'&&draft.scope==='hub'&&<p className="small">이 러너에서 같은 연결을 쓰는 모든 #ask 스레드에 적용됩니다.</p>}
   {draft.kind!=='tool'&&<fieldset disabled={busy||!!conflict||!!pending}><legend>적용 엔진</legend><label><input type="checkbox" checked={draft.engines==='*'} onChange={e=>update({engines:e.target.checked?'*':['claude']})}/>모든 엔진</label>{draft.engines!=='*'&&['claude','codex','agy'].map(engine=><label key={engine}><input type="checkbox" checked={draft.engines.includes(engine)} onChange={e=>update({engines:e.target.checked?[...draft.engines as string[],engine]:(draft.engines as string[]).filter(x=>x!==engine)})}/>{engine}</label>)}</fieldset>}
   <p className="small muted">실행 위치: {draft.runnerId}. 다른 서버의 같은 경로에는 적용하지 않습니다.</p>
   <p className="small muted">{draft.kind==='turn'?'현재 턴의 후속 작업에도 권한이 유지될 수 있으며 규칙 삭제로 회수되지 않습니다.':'복합 명령·불명확한 대상·미지원 요청은 사용자에게 묻습니다.'}</p>
   <div className="form-actions"><button className="btn" disabled={busy||!!conflict||!!pending} onClick={()=>{try{if(inputError&&draft?.kind==='tool'&&draft.match==='exact')throw Error(inputError);const r=validateRule(draft);setItems([...items.filter(x=>x.id!==r.id),r]);setDraft(undefined);setError('')}catch(e){setError((e as Error).message)}}}>목록에 반영</button><button className="btn" disabled={busy||!!conflict||!!pending} onClick={()=>setDraft(undefined)}>편집 취소</button>{items.some(r=>r.id===draft.id)&&<button className="btn danger" disabled={busy||!!conflict||!!pending} onClick={()=>{setItems(items.filter(r=>r.id!==draft.id));setDraft(undefined)}}>목록에서 삭제</button>}</div>
  </div>}
  <div className="form-actions"><button className="btn primary" disabled={busy||!dirty||!!conflict||!!approvalId&&!approval&&!pending} onClick={()=>void save()}>{busy?'저장 중…':pending?'접수 결과 확인':approval?(needsMcpConsent?'연결 승인·규칙 저장하고 ':'규칙 저장하고 ')+permissionAllowLabel(approval,'이번 요청 허가'):'변경 저장'}</button><button className="btn" disabled={busy||dirty||!!pending} onClick={()=>setReload(n=>n+1)}>최신 목록</button></div>
  {error&&approval&&<button className="btn" disabled={busy||!!pending} onClick={()=>{if(lock.current)return;lock.current=true;setBusy(true);void onAllowOnly().then(onClose,e=>setError(e instanceof Error?e.message:String(e))).finally(()=>{lock.current=false;if(alive.current)setBusy(false)})}}>{'저장 없이 '+permissionAllowLabel(approval,'이번 요청 허가')}</button>}
  <p className="small muted">규칙은 저장한 뒤 들어온 요청부터 적용합니다. 이미 허가된 실행은 바꾸지 않습니다. 연결이 끊기면 새 승인은 대기합니다.</p>
  </div>
  {leaving&&<Modal title="저장하지 않은 변경이 있습니다" onClose={stay}><div className="form"><p>편집 대상은 저장하거나 버릴 때까지 현재 스레드로 유지됩니다.</p>{pending&&<p>{volatilePending?'저장 결과를 확인하지 못했습니다. 버리면 이 화면의 초안이 사라지며, 이미 처리된 저장은 취소되지 않습니다.':'공유 작업의 저장 승인을 기다립니다. 버리더라도 이미 접수한 작업이 취소되지는 않습니다.'}</p>}<div className="form-actions"><button className="btn" disabled={busy} onClick={stay}>계속 편집</button><button className="btn" disabled={busy} onClick={()=>{settle();onClose();leaving.action()}}>버리고 이동</button><button className="btn primary" disabled={busy||!!conflict} onClick={()=>void save(leaving.action)}>{busy?'저장 중…':'저장하고 이동'}</button></div></div></Modal>}
 </aside>;
}

function McpConnections({taskId,items,error,onChange}:{taskId:string;items:McpConnection[];error:string;onChange:(items:McpConnection[])=>void}){
 const [failed,setFailed]=useState(''),[busy,setBusy]=useState(false);
 return <section aria-label="MCP 연결"><h3>MCP 연결</h3><p className="small muted">이 스레드의 러너와 엔진이 쓰는 연결입니다. 승인을 해제해도 Whitelist 규칙과 엔진 자체의 허용 설정은 남습니다.</p>
 {(failed||error)&&<p className="error" role="alert">{failed||error}</p>}
 {items.map(item=><div className="permission-rule" key={item.registration.key}><strong>{item.registration.name}</strong><small>{connectionSummary(item.registration,items)}</small><small>{item.state==='approved'?'승인함':'다음 요청에서 확인'}</small>
 <button className="btn" disabled={busy||item.state!=='approved'} onClick={async()=>{setBusy(true);setFailed('');try{onChange(await api.mcpConnections(taskId,{key:item.registration.key,generation:item.registration.generation}))}catch(e){setFailed((e as Error).message)}finally{setBusy(false)}}}>연결 승인 해제</button></div>)}
 </section>;
}
