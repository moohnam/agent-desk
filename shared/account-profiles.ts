export interface QuotaRecovery { until:number; estimated?:boolean }
/** Who the official CLI is signed in as, from `claude auth status`. */
export interface AccountIdentity { email:string|null; org:string|null; plan:string|null }
export interface AccountProfile { priority?:number; number?:number; recovery?:QuotaRecovery; id:string; name:string; status:'unknown'|'ready'|'login_required'; checkedAt?:string; account?:AccountIdentity; previousEmail?:string }
export interface AccountProfileView { rankedDefault?:true; autoSwitch?:boolean; cliRecovery?:QuotaRecovery; cliAccount?:AccountIdentity; profiles:AccountProfile[]; defaultId:string|null; selectedId?:string|null }
export type ProfileAction =
 | {action:'list'; session?:string; identify?:boolean}
 | {action:'create'; name:string}
 | {action:'priority'; id:string; priority:number}
 | {action:'autoSwitch'; enabled:boolean}
 | {action:'check'|'login'|'remove'|'default'; id:string}
 | {action:'select'; id:string; session:string};
export interface ProfileReport { requestId:string; view?:AccountProfileView; createdProfileId?:string; loginCommand?:string; error?:string }
export function validProfileAction(v:unknown):v is ProfileAction {
 if(!v||typeof v!=='object')return false;
 const a=v as Record<string,unknown>;
 const id=typeof a.id==='string'&&(a.id===''||/^[a-f0-9-]{36}$/.test(a.id));
 const session=typeof a.session==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(a.session);
 if(a.action==='priority')return id&&a.id!==''&&Number.isInteger(a.priority)&&Number(a.priority)>=1&&Number(a.priority)<=20;
 return a.action==='autoSwitch'?typeof a.enabled==='boolean':a.action==='list'?(a.session===undefined||session)&&(a.identify===undefined||typeof a.identify==='boolean'):a.action==='create'?typeof a.name==='string'&&!!a.name.trim()&&a.name.length<=60:
 a.action==='select'?id&&session:['check','login','remove','default'].includes(String(a.action))&&id;
}
/** The view without who each login belongs to, for anyone but the runner's own user. */
export function withoutIdentity(view:AccountProfileView):AccountProfileView{
 const {cliAccount:_,...rest}=view;
 return {...rest,profiles:view.profiles.map(({account:_a,previousEmail:_p,...p})=>p)};
}

/** Identity keys for usage caches; an empty profile id denotes the CLI login. */
export function usageIdentities(view:AccountProfileView):Map<string,string>{
 return new Map([['',JSON.stringify(view.cliAccount??null)],...view.profiles.map(p=>[p.id,JSON.stringify(p.account??null)] as [string,string])]);
}
