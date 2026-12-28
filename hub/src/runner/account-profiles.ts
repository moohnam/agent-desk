import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,renameSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {AccountIdentity,AccountProfile,AccountProfileView} from '../../../shared/account-profiles.ts';

const stripped=['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','CLAUDE_CODE_OAUTH_TOKEN','CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR','ANTHROPIC_BASE_URL','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY'];
export function profileEnvironment(directory:string,base:NodeJS.ProcessEnv=process.env):NodeJS.ProcessEnv {
 const env={...base};for(const key of stripped)env[key]=undefined;env.CLAUDE_CONFIG_DIR=directory;return env;
}
const status=(env:NodeJS.ProcessEnv)=>new Promise<unknown>((resolve,reject)=>{
 execFile('claude',['auth','status','--json'],{env,timeout:10000,maxBuffer:64*1024},(error,stdout)=>{
  // CLI can return nonzero for a logged-out profile, with valid JSON.
  try{const value=JSON.parse(stdout);if(typeof value.loggedIn==='boolean')return resolve(value);}catch{}
  reject(new Error(error?'로그인 상태를 확인하지 못했습니다. Claude CLI 설치와 실행 상태를 확인하세요.':'로그인 상태 응답이 올바르지 않습니다.'));
 });
});
interface Saved {quotaByIdentity?:Record<string,{until:number;estimated?:boolean}>;quotaOwners?:Record<string,string>;cliAccount?:AccountIdentity;rankedDefault?:true;order?:string[]; automatic?:Record<string,true>; estimated?:Record<string,boolean>;autoSwitch?:boolean; exhausted?:Record<string,number>;profiles:AccountProfile[];defaultId:string|null;bindings:Record<string,string|null>}
type Status={loggedIn:boolean;authMethod?:string;email?:unknown;orgName?:unknown;subscriptionType?:unknown};
const text=(value:unknown,max:number)=>typeof value==='string'&&value.trim()?value.trim().slice(0,max):null;
/** Only the display fields of the status report; tokens never pass through it. */
function identity(value:Status):AccountIdentity|undefined{
 if(!value.loggedIn)return;
 return {email:text(value.email,200),org:text(value.orgName,200),plan:text(value.subscriptionType,40)};
}
function quotaIdentity(account?:AccountIdentity) {
 return account?.email && account.org ? createHash('sha256').update(JSON.stringify([account.email.toLowerCase(),account.org])).digest('hex') : undefined;
}
/** Stores only names and selection. Official CLI owns its credentials; we never read them. */
export class AccountProfiles {
 private data:Saved;
 private committed:string;
 private root:string; private original:string; private probe:typeof status;
 constructor(root:string,original:string,probe:typeof status=status){
  this.root=root;this.original=original;this.probe=probe;
  const file=join(root,'profiles.json'),saved=existsSync(file)?readFileSync(file,'utf8'):undefined;
  this.data=saved?JSON.parse(saved):{rankedDefault:true,profiles:[],defaultId:null,bindings:{}};
  this.committed=JSON.stringify(this.data);
  const ids=this.data.profiles.map(p=>p.id),order=[...new Set([...(this.data.order??[]),...ids])].filter(id=>ids.includes(id));
  if(!this.data.rankedDefault&&this.data.defaultId&&ids.includes(this.data.defaultId)){
   order.splice(order.indexOf(this.data.defaultId),1);order.unshift(this.data.defaultId);
  }
  this.data.order=order;this.data.defaultId=order[0]??null;this.data.rankedDefault=true;
  const next=new Map<string,number>();
  for(const p of this.data.profiles){
   p.number??=next.get(p.name)??0;
   next.set(p.name,Math.max(next.get(p.name)??0,p.number+1));
  }
  this.shareQuota();
  if(saved&&JSON.stringify(this.data)!==this.committed)this.save();
  else this.committed=JSON.stringify(this.data);
 }
 // Keep the existing per-profile storage format, including the original CLI login.
 private shareQuota(){
  const blocked=this.data.exhausted;
  if(!blocked)return;
  const owners=this.data.quotaOwners??={};
  const estimated=this.data.estimated??={};
  const known=new Map<string,string>();
  const latest=this.data.quotaByIdentity??={};
  const now=Date.now();
  for(const [key,limit] of Object.entries(latest))if(limit.until<=now)delete latest[key];
  const register=(id:string,account?:AccountIdentity)=>{
   const key=quotaIdentity(account);
   if(!key)return; // Partial login information cannot prove an account change.
   known.set(id,key);
   if(owners[id] && owners[id]!==key){
    delete blocked[id];delete estimated[id];delete owners[id];
   }
   if(!(blocked[id]>now))return;
   owners[id]=key;
   const prev=latest[key];
   if(!prev || blocked[id]>prev.until || (blocked[id]===prev.until&&estimated[id]===false))
    latest[key]={until:blocked[id],estimated:estimated[id]};
  };
  register('cli',this.data.cliAccount);
  for(const p of this.data.profiles)register(p.id,p.account);
  for(const [id,key] of known){
   const source=latest[key];
   if(!source)continue;
   owners[id]=key;
   blocked[id]=source.until;
   if(source.estimated===undefined)delete estimated[id];
   else estimated[id]=source.estimated;
  }
 }
 private save(){
  this.shareQuota();
  try{this.data.defaultId=this.orderedIds()[0]??null;mkdirSync(this.root,{recursive:true,mode:0o700});const file=join(this.root,'profiles.json'),next=JSON.stringify(this.data);
   writeFileSync(file+'.tmp',next,{mode:0o600});renameSync(file+'.tmp',file);this.committed=next;
  }catch(error){this.data=JSON.parse(this.committed);throw error;}
 }
 private profile(id:string){const p=this.data.profiles.find(p=>p.id===id);if(!p)throw new Error('등록되지 않은 계정 프로필입니다');return p;}
 has(id:string){return this.data.profiles.some(p=>p.id===id);}
 directory(id:string){this.profile(id);return join(this.root,id);}
 selected(session:string,existingSession=false){return Object.hasOwn(this.data.bindings,session)?this.data.bindings[session]:existingSession?null:this.nextProfile(null)??null;}
 forStart(session:string,existingSession=false){
  const id=this.selected(session,existingSession);
  if(!Object.hasOwn(this.data.bindings,session)&&!existingSession&&id===null&&this.recovery('cli'))throw new Error('사용 가능한 로그인 계정이 없고 기존 CLI 계정도 사용 한도 회복을 기다리고 있습니다. 계정을 로그인하거나 회복 후 다시 시작하세요.');
  return id;
 }
 private orderedIds(){return this.data.order??this.data.profiles.map(p=>p.id);}
 setPriority(id:string,rank:number){
  this.profile(id);
  const ids=this.orderedIds().filter(value=>value!==id);
  if(!Number.isInteger(rank)||rank<1||rank>ids.length+1)throw new Error('계정 순위를 다시 확인하세요');
  ids.splice(rank-1,0,id);this.data.order=ids;this.save();
 }
 private checkingQuota=new Set<{key:string;owner?:string;until:number;estimated:boolean}>();
 private recovery(id:string){
  for(const check of this.checkingQuota){
   if(check.until>Date.now() && (check.key===id || check.owner && check.owner===quotaIdentity(id==='cli'?this.data.cliAccount:this.profile(id).account)))
    return {until:check.until,estimated:check.estimated};
  }
  const until=this.data.exhausted?.[id];
  if(until&&until>Date.now())return {until,estimated:this.data.estimated?.[id]};
 }
 view(session?:string,existingSession=false):AccountProfileView{
  const order=this.orderedIds(),cliRecovery=this.recovery('cli');
  return {rankedDefault:true,autoSwitch:this.autoSwitch,profiles:this.data.profiles.map(p=>({...p,priority:order.indexOf(p.id)+1,recovery:this.recovery(p.id)})),
   ...(cliRecovery&&{cliRecovery}),...(this.data.cliAccount&&{cliAccount:this.data.cliAccount}),defaultId:this.data.defaultId,...(session?{selectedId:this.selected(session,existingSession)}:{})};
 }
 setAutoSwitch(enabled:boolean){this.data.autoSwitch=enabled;if(!enabled)delete this.data.automatic;this.save();}
 get autoSwitch(){return this.data.autoSwitch===true;}
 markExhausted(id:string|null,until:number,estimated=false){
  const blocked=this.data.exhausted??={};
  const key=id??'cli';
  if(until<(blocked[key]??0))return;
  blocked[key]=until;(this.data.estimated??={})[key]=estimated;
  this.save();
 }
 available(id:string){return this.profile(id).status==='ready' && !this.recovery(id);}
 nextProfile(current:string|null,attempted?:ReadonlySet<string>){
  return this.orderedIds().find(id=>id!==current&&!attempted?.has(id)&&this.available(id));
 }
 preferred(session:string,attempted?:ReadonlySet<string>){
  if(!this.autoSwitch||!this.data.automatic?.[session])return;
  const current=this.selected(session),ids=this.orderedIds(),index=current?ids.indexOf(current):-1;
  return ids.slice(0,Math.max(0,index)).find(id=>!attempted?.has(id)&&this.available(id));
 }
 create(name:string){
  name=name.trim();if(!name||name.length>60)throw new Error('계정 이름은 1~60자로 입력하세요');
  if(this.data.profiles.length>=20)throw new Error('계정은 러너마다 최대 20개 등록할 수 있습니다');
  const profile:AccountProfile={id:randomUUID(),name,number:1+Math.max(-1,...this.data.profiles.filter(p=>p.name===name).map(p=>p.number??0)),status:'unknown'};
  const dir=join(this.root,profile.id),projects=join(this.original,'projects');
  mkdirSync(dir,{recursive:true,mode:0o700});mkdirSync(projects,{recursive:true,mode:0o700});symlinkSync(projects,join(dir,'projects'));
  this.data.order?.push(profile.id);this.data.profiles.push(profile);this.save();return profile;
 }
 bind(session:string,id:string|null,source?:'manual'|'auto'){if(id)this.profile(id);this.data.bindings[session]=id;
  if(source==='auto')(this.data.automatic??={})[session]=true;
  if(source==='manual'&&this.data.automatic)delete this.data.automatic[session];
  this.save();}
 remove(id:string,retainedSessions?:ReadonlySet<string>){this.profile(id);if(Object.entries(this.data.bindings).some(([session,profile])=>profile===id&&(!retainedSessions||retainedSessions.has(session))))throw new Error('세션에서 사용 중인 프로필입니다. 먼저 선택을 변경하세요');
  for(const [session,profile] of Object.entries(this.data.bindings))if(profile===id){delete this.data.bindings[session];if(this.data.automatic)delete this.data.automatic[session];}
  if(this.data.order)this.data.order=this.data.order.filter(value=>value!==id);
  if(this.data.quotaOwners)delete this.data.quotaOwners[id];
  if(this.data.estimated)delete this.data.estimated[id];
  if(this.data.exhausted)delete this.data.exhausted[id];
  this.data.profiles=this.data.profiles.filter(p=>p.id!==id);this.save(); // Keep official CLI data; never silently log out or erase history.
 }
 private probeSequence=0;
 private lastLogin=new Map<string,number>();
 private acceptLogin(key:string,sequence:number){
  if(sequence<(this.lastLogin.get(key)??0))return false;
  this.lastLogin.set(key,sequence);
  return true;
 }
 /** `acknowledge`: the user checked this login on purpose, so a changed account is no longer news. */
 async check(id:string,acknowledge=false){const p=this.profile(id),sequence=++this.probeSequence;
  try{
  const value=await this.probe(profileEnvironment(this.directory(id))) as Status;
  if(!this.data.profiles.includes(p)||!this.acceptLogin(id,sequence))return;
  p.status=value.loggedIn&&value.authMethod==='claude.ai'?'ready':value.loggedIn?'unknown':'login_required';p.checkedAt=new Date().toISOString();
  const account=identity(value),before=p.account?.email;
  if(account){if(before&&account.email&&before!==account.email&&!acknowledge)p.previousEmail??=before;p.account=account;}else delete p.account;
  if(acknowledge||p.previousEmail===account?.email)delete p.previousEmail;
  this.save();}catch(e){if(this.acceptLogin(id,sequence)){p.status='unknown';this.save();}throw e;}}
 private async checkCli(){
  const sequence=++this.probeSequence;
  let account:AccountIdentity|undefined;
  try{account=identity(await this.probe({...process.env}) as Status);}
  catch(error){this.acceptLogin('cli',sequence);throw error;}
  if(!this.acceptLogin('cli',sequence))return;
  if(JSON.stringify(account)===JSON.stringify(this.data.cliAccount))return;
  if(account)this.data.cliAccount=account;else delete this.data.cliAccount;
  this.save();
 }
 async recordUsageLimit(id:string|null,until:number,estimated=false){
  // The login can change outside Desk. Do not propagate a rejection using a stale identity.
  const account=id===null?this.data.cliAccount:this.profile(id).account;
  const check={key:id??'cli',owner:quotaIdentity(account),until,estimated};
  this.checkingQuota.add(check);
  try {
   if(id===null)await this.checkCli();else await this.check(id);
  } catch { /* A failed status check leaves the last known identity in place. */ }
  finally {this.checkingQuota.delete(check);}
  if(id===null||this.data.profiles.some(p=>p.id===id))this.markExhausted(id,until,estimated);
 }
 /** Refreshes who each profile and the existing CLI login are signed in as. Failures keep the last answer. */
 async identify(){
  await Promise.allSettled([...this.data.profiles.map(p=>this.check(p.id)),this.checkCli()]);
 }
 loginCommand(id:string){const quote=(v:string)=>"'"+v.replaceAll("'","'\\''")+"'";return `env ${stripped.map(k=>'-u '+k).join(' ')} CLAUDE_CONFIG_DIR=${quote(this.directory(id))} claude auth login --claudeai`;}
}
