import {randomUUID} from 'node:crypto';
import type {Store} from './db.ts';
import {HttpError} from './errors.ts';
import {canonicalInput,validateRule,type PermissionRules,type PermissionView} from '../../shared/permissions.ts';
const KEY='permission_rules_v1';
export function readPermissionRules(store:Store):PermissionRules {const raw=store.setting(KEY);return raw?JSON.parse(raw):{revision:'initial',items:[]};}
export function permissionView(store:Store,taskId:string):PermissionView {
 const task=store.getTask(taskId);if(!task)throw new HttpError(404,'스레드가 없습니다');
 const session=store.latestSession(taskId),all=readPermissionRules(store);
 return {...all,items:all.items.filter(r=>r.scope==='hub'||r.scope==='project'&&r.scopeId===task.project_id||r.scope==='thread'&&r.scopeId===taskId),taskId,projectId:task.project_id,runnerId:session?.runner_id??null,cwd:session?.cwd??null};
}
export function savePermissionRules(store:Store,taskId:string,input:unknown):PermissionView {
 const current=permissionView(store,taskId),body=input as PermissionRules;
 if(!body||body.revision!==current.revision)throw new HttpError(409,'다른 화면에서 규칙이 바뀌었습니다. 초안을 유지한 채 최신 목록을 확인하세요');
 if(!Array.isArray(body.items)||body.items.length>300)throw new HttpError(400,'규칙은 최대 300개입니다');
 const ids=new Set<string>(),signatures=new Set<string>();
 const items=body.items.map(value=>{let r;try{r=validateRule(value)}catch(e){throw new HttpError(400,(e as Error).message)}
  if(ids.has(r.id)||!(r.scope==='hub'&&r.scopeId==='hub'||r.scope==='thread'&&r.scopeId===taskId||r.scope==='project'&&r.scopeId===current.projectId))throw new HttpError(400,'규칙 범위가 현재 스레드와 맞지 않습니다');
  const previous=current.items.find(x=>x.id===r.id);
  if(!previous&&r.runnerId!==current.runnerId||previous&&r.runnerId!==previous.runnerId)throw new HttpError(400,'스레드의 실제 러너를 선택하세요');
  ids.add(r.id);const {id,...rest}=r;const signature=canonicalInput(rest);if(signatures.has(signature))throw new HttpError(400,'동일한 규칙이 중복됐습니다');signatures.add(signature);return r;
 });
 const all=readPermissionRules(store),visible=new Set(current.items.map(r=>r.id));
 if(all.items.some(r=>!visible.has(r.id)&&ids.has(r.id)))throw new HttpError(400,'다른 범위의 규칙 ID입니다');
 const merged=[...all.items.filter(r=>!visible.has(r.id)),...items];if(merged.length>1000)throw new HttpError(400,'허브 규칙은 최대 1000개입니다');
 store.setSetting(KEY,JSON.stringify({revision:randomUUID(),items:merged}));return permissionView(store,taskId);
}
