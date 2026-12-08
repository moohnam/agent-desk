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
const recentDiffs = new Map<string,{etag:string;diff:string}>();

export async function githubPrDiff(url: unknown, user: unknown) {
  const pr = typeof url === 'string' && /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)\/?$/.exec(url);
  if (!pr || [pr[1],pr[2]].some(x=>x==='.' || x==='..')) throw new HttpError(400,'github.com의 PR 주소를 입력해 주세요.');
  const {accounts} = await githubAccounts();
  if (typeof user !== 'string' || !accounts.some(a=>a.login===user && a.active && a.valid))
    throw new HttpError(409,'현재 GitHub 계정이 바뀌었거나 인증을 확인할 수 없습니다. 계정을 다시 확인해 주세요.');
  // Pin this read to the verified identity even if another terminal switches accounts mid-request.
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || (await run(['auth','token',...hostArgs,'--user',user],'계정 인증을 확인해 주세요.')).trim();
  if (!token) throw new HttpError(409,'GitHub 인증을 확인해 주세요.');
  const key = JSON.stringify([host,user,pr[1],pr[2],pr[3]]);
  const cached = recentDiffs.get(key);
  const args = ['api',...hostArgs,'--include','-H','Accept: application/vnd.github.diff'];
  if (cached) args.push('-H','If-None-Match: '+cached.etag);
  args.push(`repos/${pr[1]}/${pr[2]}/pulls/${pr[3]}`);
  const raw = await run(args,'PR을 읽지 못했습니다. 주소와 현재 계정의 저장소 접근 권한을 확인해 주세요.',{...environment(),GH_TOKEN:token});
  const headers = /^HTTP\/[^ ]+ (\d{3})[^\n]*\n([\s\S]*?)\r?\n\r?\n/.exec(raw);
  if (headers?.[1]==='304' && cached) return {login:user,diff:cached.diff};
  if (headers?.[1]!=='200') throw new HttpError(502,'GitHub의 PR 응답을 확인할 수 없습니다.');
  const diff = raw.slice(headers[0].length);
  const etag = /^etag:\s*(.+)$/im.exec(headers[2])?.[1].trim();
  recentDiffs.delete(key);
  if (etag) {
    recentDiffs.set(key,{etag,diff});
    if (recentDiffs.size>3) recentDiffs.delete(recentDiffs.keys().next().value!);
  }
  return {login:user,diff};
}
