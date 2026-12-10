import {createHash,randomBytes} from 'node:crypto';
import {parsePrDiff} from '../../shared/pr-diff.ts';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { HttpError } from './errors.ts';

const exec = promisify(execFile);
const host = 'github.com';
const userName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;
const hostArgs = ['--hostname', host];
const envAuth = () => !!(process.env.GH_TOKEN || process.env.GITHUB_TOKEN);
function environment() {
  return { ...process.env, GH_PROMPT_DISABLED: '1', GH_DEBUG: '', NO_COLOR: '1', GH_HOST: host };
}

async function run(args: string[], failure: string, env: NodeJS.ProcessEnv = environment()) {
  try {
    return (await exec('gh', args, {env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024})).stdout;
  } catch (error) {
    const cause = error as {code?: string | number; stdout?: string; stderr?: string};
    // gh api exits with 1 for a successful conditional GET returning HTTP 304.
    if (args[0] === 'api' && cause.code === 1 && /^HTTP\/\S+ 304\b/.test(cause.stdout ?? '')) return cause.stdout!;
    if (cause.code === 'ENOENT') throw new HttpError(503, '허브에 GitHub CLI를 설치해 주세요.');
    if (cause.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new HttpError(413, '이 PR의 diff가 표시 한도를 넘었습니다.');
    if (args[0] === 'auth' && args[1] === 'status' && /not logged into any|not logged in/i.test(cause.stderr ?? '')) return '{"hosts":{}}';
    throw new HttpError(502, failure);
  }
}

export async function githubAccounts() {
  const raw = await run(['auth','status',...hostArgs,'--json','hosts'], 'GitHub 계정 상태를 확인하지 못했습니다.');
  const rows: {login:string; active:boolean; state:string}[] = JSON.parse(raw).hosts[host] ?? [];
  return { accounts: rows.filter(row => userName.test(row.login)).map(row => ({
    login: row.login, active: row.active === true, valid: row.state === 'success',
  })), environmentToken: envAuth() };
}

let switching = false;
let login: {pending:boolean; code?:string; failed?:boolean} = {pending:false};
function assertWritable() {
  if (envAuth()) throw new HttpError(409, '허브 환경 변수로 인증 중입니다. 계정을 전환하려면 환경 토큰 설정을 확인해 주세요.');
  if (switching || login.pending) throw new HttpError(409, 'GitHub 계정 변경을 진행 중입니다.');
}

export async function switchGithubAccount(user: unknown) {
  assertWritable();
  if (typeof user !== 'string' || !userName.test(user)) throw new HttpError(400, 'GitHub 사용자 이름을 확인해 주세요.');
  switching = true;
  try {
    const before=await githubAccounts();
    if(!before.accounts.some(a=>a.login===user && a.valid))
      throw new HttpError(409,'계정 인증을 확인할 수 없습니다. 계정 추가로 다시 로그인해 주세요.');
    await run(['auth','switch',...hostArgs,'--user',user], '계정을 전환하지 못했습니다. 로그인 상태를 확인해 주세요.');
    const state = await githubAccounts();
    if (!state.accounts.some(a=>a.active && a.valid && a.login===user)) throw new HttpError(409,'전환한 계정의 인증을 확인하지 못했습니다.');
    return state;
  } finally { switching = false; }
}

export const githubLoginState = () => login;
export function startGithubLogin() {
  if (login.pending) return login;
  assertWritable();
  const state = login = {pending:true} as typeof login;
  const proc = spawn('gh',['auth','login',...hostArgs,'--web','--skip-ssh-key'],{
    env:environment(),stdio:['pipe','pipe','pipe'],timeout: 15 * 60_000,
  });
  let tail = '';
  const read = (chunk: Buffer) => {
    tail = (tail + chunk.toString()).slice(-2048);
    const match = tail.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/);
    if (match) state.code = match[0];
  };
  proc.stdout.on('data',read);
  proc.stderr.on('data',read);
  proc.stdin.on('error',()=>{});
  proc.stdin.end('\n');
  const finish = (failed:boolean) => { if (login===state) login = {pending:false, failed}; };
  proc.once('error',()=>finish(true));
  proc.once('close',code=>finish(code!==0));
  return state;
}

// Reuse content only after GitHub confirms access and the same representation.
const recentReads = new Map<string,{etag:string;body:string}>();

async function githubReadIdentity(expected?:unknown) {
  const {accounts} = await githubAccounts();
  const user=accounts.find(a=>a.active && a.valid)?.login;
  if (!user || (expected!==undefined && expected!==user))
    throw new HttpError(409,'현재 GitHub 계정이 바뀌었거나 인증을 확인할 수 없습니다. 계정을 다시 확인해 주세요.');
  // Pin this read to the verified identity even if another terminal switches accounts mid-request.
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || (await run(['auth','token',...hostArgs,'--user',user],'계정 인증을 확인해 주세요.')).trim();
  if (!token) throw new HttpError(409,'GitHub 인증을 확인해 주세요.');
  return {user,env:{...environment(),GH_TOKEN:token}};
}

export async function listGithubPrs(repo:unknown) {
  if(typeof repo!=='string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split('/').some(x=>x==='.'||x==='..')) throw new HttpError(400,'GitHub 저장소를 확인해 주세요.');
  const identity=await githubReadIdentity();
  const [owner,name]=repo.split('/');
  const query='query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(first:100,states:OPEN,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title}}}}';
  const raw=await run(['api','graphql',...hostArgs,'-f','query='+query,'-f','owner='+owner,'-f','name='+name],'열린 PR 목록을 읽지 못했습니다.',identity.env);
  const result=JSON.parse(raw) as {data:{repository:{pullRequests:{nodes:{number:number;title:string}[]}}|null}};
  if (!result.data?.repository) throw new HttpError(502,'GitHub의 PR 응답을 확인할 수 없습니다.');
  const items=result.data.repository.pullRequests.nodes.map(({number,title})=>({number,title}));
  return {login:identity.user,items};
}

const renderVersions=new Map<string,{user:string;repo:string;headRepo:string;head:string;base:string;diff:string;at:number}>();

export async function githubPrDiff(url: unknown, user: unknown, repositories?: unknown) {
  const pr = typeof url === 'string' && /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)\/?$/.exec(url);
  if (!pr || [pr[1],pr[2]].some(x=>x==='.' || x==='..')) throw new HttpError(400,'github.com의 PR 주소를 입력해 주세요.');
  if(typeof user!=='string')throw new HttpError(400,'GitHub 계정을 확인해 주세요.');
  if (repositories!==undefined && (!Array.isArray(repositories) || !repositories.length || repositories.some(repo=>typeof repo!=='string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split('/').some((part:string)=>part==='.'||part==='..'))))
    throw new HttpError(400,'PR 작업 저장소를 확인해 주세요.');
  const identity=await githubReadIdentity(user);
  const endpoint=`repos/${pr[1]}/${pr[2]}/pulls/${pr[3]}`;
  const raw=await conditionalRead(identity,endpoint,'application/vnd.github+json','PR의 작업 저장소를 확인하지 못했습니다.');
  let metadata:{base?:{sha?:string;repo?:{full_name?:string}};head?:{sha?:string;repo?:{full_name?:string}}};
  try { metadata=JSON.parse(raw); } catch { throw new HttpError(502,'GitHub의 PR 응답을 확인할 수 없습니다.'); }
  if(repositories!==undefined){
    const allowed=new Set((repositories as string[]).map(repo=>repo.toLowerCase()));
    const matches=[metadata?.base?.repo?.full_name,metadata?.head?.repo?.full_name].some(repo=>typeof repo==='string'&&allowed.has(repo.toLowerCase()));
    if (!matches) throw new HttpError(409,'이 PR은 해당 작업 저장소와 연결되지 않았습니다. PR을 직접 선택해 주세요.');
  }
  const diff=await conditionalRead(identity,endpoint,'application/vnd.github.diff','PR을 읽지 못했습니다. 주소와 현재 계정의 저장소 접근 권한을 확인해 주세요.');
  let renderId:string|undefined;
  const head=metadata.head?.sha,base=metadata.base?.sha;
  if(head&&base&&/^[a-f0-9]{40}$/.test(head)&&/^[a-f0-9]{40}$/.test(base)){
    const latest=JSON.parse(await conditionalRead(identity,endpoint,'application/vnd.github+json','PR 버전을 확인하지 못했습니다.'));
    if(latest.head?.sha!==head||latest.base?.sha!==base)throw new HttpError(409,'PR이 갱신됐습니다. 다시 읽어 주세요.');
    renderId=randomBytes(24).toString('base64url');
    const headRepo=metadata.head?.repo?.full_name??pr[1]+'/'+pr[2];
    if(!/^[\w.-]+\/[\w.-]+$/.test(headRepo))throw new HttpError(502,'PR의 저장소를 확인할 수 없습니다');
    renderVersions.set(renderId,{user,repo:pr[1]+'/'+pr[2],headRepo,head,base,diff,at:Date.now()});
    while(renderVersions.size>32)renderVersions.delete(renderVersions.keys().next().value!);
  }
  return {login:user,diff,renderId};
}

async function conditionalRead({user,env}:Awaited<ReturnType<typeof githubReadIdentity>>,endpoint:string,accept:string,failure:string) {
  const key=JSON.stringify([host,user,endpoint,accept]);
  const cached = recentReads.get(key);
  const args = ['api',...hostArgs,'--include','-H','Accept: '+accept];
  if (cached) args.push('-H','If-None-Match: '+cached.etag);
  args.push(endpoint);
  const raw = await run(args,failure,env);
  const headers = /^HTTP\/[^ ]+ (\d{3})[^\n]*\n([\s\S]*?)\r?\n\r?\n/.exec(raw);
  if (headers?.[1]==='304' && cached) return cached.body;
  if (headers?.[1]!=='200') throw new HttpError(502,'GitHub의 PR 응답을 확인할 수 없습니다.');
  const body = raw.slice(headers[0].length);
  const etag = /^etag:\s*(.+)$/im.exec(headers[2])?.[1].trim();
  recentReads.delete(key);
  if (etag) {
    recentReads.set(key,{etag,body});
    if (recentReads.size>3) recentReads.delete(recentReads.keys().next().value!);
  }
  return body;
}

export async function githubPrRender(id:unknown,path:unknown,user:unknown,asset?:string) {
  const version=typeof id==='string'?renderVersions.get(id):undefined;
  if(!version||version.user!==user||Date.now()-version.at>30*60_000)throw new HttpError(409,'PR 변경 내용을 다시 읽어 주세요.');
  if(typeof path!=='string'||!parsePrDiff(version.diff).some(file=>file.path===path))throw new HttpError(400,'PR의 파일을 선택해 주세요.');
  const identity=await githubReadIdentity(user);
  const file=parsePrDiff(version.diff).find(file=>file.path===path)!;
  let ref=version.head;
  if(file.deleted){
    const comparison=JSON.parse(await conditionalRead(identity,`repos/${version.repo}/compare/${version.base}...${version.head}`,'application/vnd.github+json','PR의 삭제 전 버전을 확인하지 못했습니다.'));
    ref=comparison.merge_base_commit?.sha;
    if(typeof ref!=='string'||!/^[a-f0-9]{40}$/.test(ref))throw new HttpError(502,'PR 비교 기준을 확인할 수 없습니다.');
  }
  if(asset!==undefined&&(!asset||asset.includes('\\')||asset.split('/').some(part=>!part||part.startsWith('.'))))throw new HttpError(400,'문서 안의 부속 파일을 선택해 주세요.');
  const selected=asset===undefined?path:path.slice(0,path.lastIndexOf('/')+1)+asset;
  const endpoint=`repos/${file.deleted?version.repo:version.headRepo}/contents/${selected.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`;
  const result=JSON.parse(await conditionalRead(identity,endpoint,'application/vnd.github.object+json','PR 파일을 읽지 못했습니다.')) as {type?:unknown;sha?:unknown;size?:unknown;encoding?:unknown;content?:unknown};
  const expected=file.deleted?file.oldBlob:file.newBlob;
  if(result.type!=='file'||typeof result.sha!=='string'||!/^[a-f0-9]{40}$/.test(result.sha)||(asset===undefined&&expected&&!result.sha.startsWith(expected)))throw new HttpError(409,'표시 중인 diff와 파일 버전이 다릅니다. PR을 다시 읽어 주세요.');
  const limit=5*1024*1024;
  if(typeof result.size!=='number'||!Number.isSafeInteger(result.size)||result.size<0)throw new HttpError(502,'PR 파일의 크기를 확인할 수 없습니다.');
  if(result.size>limit)throw new HttpError(413,'파일이 너무 큽니다 (렌더링 최대 5 MB)');
  let bytes:Buffer;
  if(result.encoding==='base64'&&typeof result.content==='string')bytes=Buffer.from(result.content,'base64');
  else if(result.encoding==='none'){
    try{
      bytes=(await exec('gh',['api',...hostArgs,'-H','Accept: application/vnd.github.raw+json',endpoint],{env:identity.env,encoding:'buffer',timeout:30_000,maxBuffer:limit})).stdout;
    }catch(error){
      const code=(error as NodeJS.ErrnoException).code;
      if(code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')throw new HttpError(413,'파일이 너무 큽니다 (렌더링 최대 5 MB)');
      if(code==='ENOENT')throw new HttpError(503,'허브에 GitHub CLI를 설치해 주세요.');
      throw new HttpError(502,'PR 파일의 원본을 읽지 못했습니다.');
    }
    const sha=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
    if(sha!==result.sha)throw new HttpError(502,'PR 파일의 원본이 확인한 버전과 일치하지 않습니다.');
  }else throw new HttpError(502,'PR 파일의 인코딩을 확인할 수 없습니다.');
  if(bytes.length!==result.size)throw new HttpError(502,'PR 파일의 크기가 확인한 정보와 일치하지 않습니다.');
  return {name:selected.split('/').at(-1)!,bytes};
}
