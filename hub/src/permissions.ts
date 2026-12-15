import {randomUUID,randomBytes,createHmac} from 'node:crypto';
import type {Store} from './db.ts';
import {HttpError} from './errors.ts';
import {commandDirectory,canonicalInput,validateRule,permissionRequest,type PermissionRequest,type PermissionRule,type PermissionRules,type PermissionView} from '../../shared/permissions.ts';
const KEY='permission_rules_v1';
const SECRET='permission_input_hmac_v1',MIGRATED='permission_input_privacy_v1';
/** The secret stays in the owner hub DB and is never part of permission views or events. */
export function permissionInputDigest(store:Store,input:unknown):string {
 let key=store.setting(SECRET);
 if(!key){key=randomBytes(32).toString('hex');store.setSetting(SECRET,key);}
 if(!/^[a-f0-9]{64}$/.test(key))throw new HttpError(500,'입력 비교 키를 확인할 수 없습니다');
 return 'hmac-sha256:'+createHmac('sha256',Buffer.from(key,'hex')).update(canonicalInput(input)).digest('hex');
}
function privateRule(store:Store,rule:PermissionRule):PermissionRule {
 const {input,inputDigest,...rest}=rule;
 return {...rest,...(rule.kind==='tool'&&rule.match==='exact'?{inputDigest:Object.hasOwn(rule,'input')?permissionInputDigest(store,input):inputDigest}:{})};
}
/** Runner-supplied digests are never trusted: only original input can establish a new request. */
export function privatePermissionRequest(store:Store,value:unknown):PermissionRequest|undefined {
 const request=permissionRequest(value);if(!request)return;
 const {input,inputDigest,...rest}=request;
 if(request.kind!=='tool'||!request.supported)return rest;
 if(Object.hasOwn(request,'input'))return {...rest,inputDigest:permissionInputDigest(store,input)};
 return {...rest,supported:false,reason:'도구의 원본 입력을 확인할 수 없습니다'};
}
/** One-time logical migration; original approval input/events remain existing execution records. */
export function migratePermissionInputs(store:Store) {
 if(store.setting(MIGRATED))return;
 const db=store.database;db.exec('SAVEPOINT permission_privacy');
 try{
  const raw=store.setting(KEY);
  if(raw){const rules=JSON.parse(raw) as PermissionRules;store.setSetting(KEY,JSON.stringify({...rules,items:rules.items.map(r=>privateRule(store,r))}));}
  const rows=db.prepare("SELECT id,payload_json FROM event WHERE json_valid(payload_json) AND json_type(payload_json,'$.whitelist.rules')='array'").all() as {id:number;payload_json:string}[];
  for(const row of rows){const payload=JSON.parse(row.payload_json);payload.whitelist.rules=payload.whitelist.rules.map((r:PermissionRule)=>privateRule(store,r));db.prepare('UPDATE event SET payload_json=? WHERE id=?').run(JSON.stringify(payload),row.id);}
  const requests=db.prepare("SELECT approval_id,request_json FROM approval_permission WHERE json_valid(request_json) AND json_type(request_json,'$.input') IS NOT NULL").all() as {approval_id:string;request_json:string}[];
  for(const row of requests){const request=privatePermissionRequest(store,JSON.parse(row.request_json));db.prepare('UPDATE approval_permission SET request_json=? WHERE approval_id=?').run(JSON.stringify(request??{version:1,engine:'unknown',method:'unknown',kind:'tool',lifetime:'once',supported:false}),row.approval_id);}
  store.setSetting(MIGRATED,'1');db.exec('RELEASE permission_privacy');
 }catch(error){db.exec('ROLLBACK TO permission_privacy; RELEASE permission_privacy');throw error;}
}
export function readPermissionRules(store:Store):PermissionRules {migratePermissionInputs(store);const raw=store.setting(KEY);return raw?JSON.parse(raw):{revision:'initial',items:[]};}
export function permissionView(store:Store,taskId:string):PermissionView {
 const task=store.getTask(taskId);if(!task)throw new HttpError(404,'스레드가 없습니다');
 const session=store.latestSession(taskId),all=readPermissionRules(store);
 return {...all,items:all.items.filter(r=>r.scope==='hub'||r.scope==='project'&&r.scopeId===task.project_id||r.scope==='thread'&&r.scopeId===taskId),taskId,projectId:task.project_id,runnerId:session?.runner_id??null,cwd:session?.cwd??null};
}
export function savePermissionRules(store:Store,taskId:string,input:unknown,approval?:PermissionRequest):PermissionView {
 const current=permissionView(store,taskId),body=input as PermissionRules;
 if(!body||body.revision!==current.revision)throw new HttpError(409,'다른 화면에서 규칙이 바뀌었습니다. 초안을 유지한 채 최신 목록을 확인하세요');
 if(!Array.isArray(body.items)||body.items.length>300)throw new HttpError(400,'규칙은 최대 300개입니다');
 const ids=new Set<string>(),unchangedBySignature=new Map<string,boolean>();
 const items=body.items.map(value=>{let r:PermissionRule;try{r=validateRule(value)}catch(e){throw new HttpError(400,(e as Error).message)}
  if(ids.has(r.id)||!(r.scope==='hub'&&r.scopeId==='hub'||r.scope==='thread'&&r.scopeId===taskId||r.scope==='project'&&r.scopeId===current.projectId))throw new HttpError(400,'규칙 범위가 현재 스레드와 맞지 않습니다');
  const previous=current.items.find(x=>x.id===r.id);
  if(!previous&&r.runnerId!==current.runnerId||previous&&r.runnerId!==previous.runnerId)throw new HttpError(400,'스레드의 실제 러너를 선택하세요');
  if(r.kind==='tool'&&r.match==='exact'){
   if(!Object.hasOwn(r,'input')&&!(previous?.kind==='tool'&&previous.match==='exact'&&previous.inputDigest===r.inputDigest)&&!(approval?.kind==='tool'&&approval.inputDigest===r.inputDigest&&approval.connection===r.connection&&approval.tool===r.target&&r.runnerId===current.runnerId))throw new HttpError(400,'새 입력을 지정하세요');
  }
  r=privateRule(store,r);
  ids.add(r.id);
  const {id,...rest}=r;
  const signature=canonicalInput(rest);
  const unchanged=previous?.kind==='command' && r.kind==='command' &&
    canonicalInput({...previous,cwd:commandDirectory(previous.cwd)})===canonicalInput(r);
  const prior=unchangedBySignature.get(signature);
  if(prior!==undefined && !(prior && unchanged))throw new HttpError(400,'동일한 규칙이 중복됐습니다');
  unchangedBySignature.set(signature,unchanged);
  return r;
 });
 const all=readPermissionRules(store),visible=new Set(current.items.map(r=>r.id));
 if(all.items.some(r=>!visible.has(r.id)&&ids.has(r.id)))throw new HttpError(400,'다른 범위의 규칙 ID입니다');
 const merged=[...all.items.filter(r=>!visible.has(r.id)),...items];if(merged.length>1000)throw new HttpError(400,'허브 규칙은 최대 1000개입니다');
 store.setSetting(KEY,JSON.stringify({revision:randomUUID(),items:merged}));return permissionView(store,taskId);
}

/** Explicitly reviewed migration from the old endpoint key; no rule scope or input changes. */
export function rebindMcpRules(store:Store,from:string|undefined,to:string,runnerId:string,engine:string){
 if(!from||from===to)return;
 const all=readPermissionRules(store);let changed=false;
 const items=all.items.map(r=>{if(r.kind!=='tool'||r.runnerId!==runnerId||r.connection!==from||r.engines!=='*'&&!r.engines.includes(engine))return r;changed=true;return {...r,connection:to}});
 if(changed){const revision=randomUUID();store.setSetting(KEY,JSON.stringify({revision,items}));return revision;}
}
