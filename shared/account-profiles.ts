export interface AccountProfile { id:string; name:string; status:'unknown'|'ready'|'login_required'; checkedAt?:string }
export interface AccountProfileView { profiles:AccountProfile[]; defaultId:string|null; selectedId?:string|null }
export type ProfileAction =
 | {action:'list'; session?:string}
 | {action:'create'; name:string}
 | {action:'check'|'login'|'remove'|'default'; id:string}
 | {action:'select'; id:string; session:string};
export interface ProfileReport { requestId:string; view?:AccountProfileView; loginCommand?:string; error?:string }
export function validProfileAction(v:unknown):v is ProfileAction {
 if(!v||typeof v!=='object')return false;
 const a=v as Record<string,unknown>;
 const id=typeof a.id==='string'&&(a.id===''||/^[a-f0-9-]{36}$/.test(a.id));
 const session=typeof a.session==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(a.session);
 return a.action==='list'?(a.session===undefined||session):a.action==='create'?typeof a.name==='string'&&!!a.name.trim()&&a.name.length<=60:
 a.action==='select'?id&&session:['check','login','remove','default'].includes(String(a.action))&&id;
}
