import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,renameSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {AccountProfile,AccountProfileView} from '../../../shared/account-profiles.ts';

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
interface Saved {profiles:AccountProfile[];defaultId:string|null;bindings:Record<string,string|null>}
/** Stores only names and selection. Official CLI owns its credentials; we never read them. */
export class AccountProfiles {
 private data:Saved;
 private committed:string;
 private root:string; private original:string; private probe:typeof status;
 constructor(root:string,original:string,probe:typeof status=status){
  this.root=root;this.original=original;this.probe=probe;
  this.data=existsSync(join(root,'profiles.json'))?JSON.parse(readFileSync(join(root,'profiles.json'),'utf8')):{profiles:[],defaultId:null,bindings:{}};
  this.committed=JSON.stringify(this.data);
 }
 private save(){
  try{mkdirSync(this.root,{recursive:true,mode:0o700});const file=join(this.root,'profiles.json'),next=JSON.stringify(this.data);
   writeFileSync(file+'.tmp',next,{mode:0o600});renameSync(file+'.tmp',file);this.committed=next;
  }catch(error){this.data=JSON.parse(this.committed);throw error;}
 }
 private profile(id:string){const p=this.data.profiles.find(p=>p.id===id);if(!p)throw new Error('등록되지 않은 계정 프로필입니다');return p;}
 directory(id:string){this.profile(id);return join(this.root,id);}
 selected(session:string,existingSession=false){return Object.hasOwn(this.data.bindings,session)?this.data.bindings[session]:existingSession?null:this.data.defaultId;}
 view(session?:string,existingSession=false):AccountProfileView{return {profiles:this.data.profiles.map(p=>({...p})),defaultId:this.data.defaultId,...(session?{selectedId:this.selected(session,existingSession)}:{})};}
 create(name:string){
  name=name.trim();if(!name||name.length>60)throw new Error('계정 이름은 1~60자로 입력하세요');
  if(this.data.profiles.length>=20)throw new Error('계정은 러너마다 최대 20개 등록할 수 있습니다');
  const profile:AccountProfile={id:randomUUID(),name,status:'unknown'};
  const dir=join(this.root,profile.id),projects=join(this.original,'projects');
  mkdirSync(dir,{recursive:true,mode:0o700});mkdirSync(projects,{recursive:true,mode:0o700});symlinkSync(projects,join(dir,'projects'));
  this.data.profiles.push(profile);this.save();return profile;
 }
 bind(session:string,id:string|null){if(id)this.profile(id);this.data.bindings[session]=id;this.save();}
 setDefault(id:string|null){if(id)this.profile(id);this.data.defaultId=id;this.save();}
 remove(id:string,retainedSessions?:ReadonlySet<string>){this.profile(id);if(this.data.defaultId===id||Object.entries(this.data.bindings).some(([session,profile])=>profile===id&&(!retainedSessions||retainedSessions.has(session))))throw new Error('기본 계정 또는 세션에서 사용 중인 프로필입니다. 먼저 선택을 변경하세요');
  for(const [session,profile] of Object.entries(this.data.bindings))if(profile===id)delete this.data.bindings[session];
  this.data.profiles=this.data.profiles.filter(p=>p.id!==id);this.save(); // Keep official CLI data; never silently log out or erase history.
 }
 async check(id:string){const p=this.profile(id);try{const value=await this.probe(profileEnvironment(this.directory(id))) as {loggedIn:boolean;authMethod?:string};p.status=value.loggedIn&&value.authMethod==='claude.ai'?'ready':value.loggedIn?'unknown':'login_required';p.checkedAt=new Date().toISOString();this.save();}catch(e){p.status='unknown';this.save();throw e;}}
 loginCommand(id:string){const quote=(v:string)=>"'"+v.replaceAll("'","'\\''")+"'";return `env ${stripped.map(k=>'-u '+k).join(' ')} CLAUDE_CONFIG_DIR=${quote(this.directory(id))} claude auth login --claudeai`;}
}
