import { paneToggle } from './keys.ts';
import {splitId} from './federation.ts';
import {PrDiffView} from './PrDiffView.tsx';
import {useFileMenu} from './FileMenu.tsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontal } from 'lucide-react';

interface Accounts { accounts:{login:string;active:boolean;valid:boolean}[]; environmentToken:boolean }
interface Login { pending:boolean; code?:string; failed?:boolean }

export const githubAccountChanged='desk-github-account-changed';

export async function github<T>(path:string, body?:object, signal?:AbortSignal):Promise<T> {
  const response = await fetch('/api/github/'+path,{
    method:body?'POST':'GET',cache:'no-store',signal,
    ...(body && {headers:{'content-type':'application/json'},body:JSON.stringify(body)}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'GitHub 요청에 실패했습니다.');
  return data;
}

export function GithubCodeMenu({pr,repositories,refreshKey,outlet,taskId,onDocument}:{taskId:string;onDocument?:(href:string)=>void;pr:string;repositories?:string[];refreshKey:number;outlet:HTMLElement|null}) {
  const [open,setOpen] = useState(false);
  const [accounts,setAccounts] = useState<Accounts>();
  const [login,setLogin] = useState<Login>();
  const reauthTarget = useRef<string | undefined>(undefined);
  const [reauthNotice,setReauthNotice] = useState('');
  const [diff,setDiff] = useState<{url:string;login:string;text:string;renderId?:string}>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const current = useRef<AbortController | undefined>(undefined);
  const pendingAction = useRef(false);
  const actionRevision = useRef(0);

  const refresh = useCallback(async (url:string) => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setBusy(true); setError('');
    try {
      const state = await github<Accounts>('accounts',undefined,controller.signal);
      if (controller.signal.aborted) return;
      setAccounts(state);
      const user = state.accounts.find(a=>a.active && a.valid);
      if (url && user) {
        setDiff(previous=>previous?.url===url && previous.login===user.login?previous:undefined);
        const result = await github<{diff:string;renderId?:string}>('diff',{url,login:user.login,...(repositories!==undefined?{repositories}:{})},controller.signal);
        if (!controller.signal.aborted) setDiff({url,login:user.login,text:result.diff,renderId:result.renderId});
      } else {
        setDiff(undefined);
        if (url) setError(state.environmentToken
        ? '허브 환경 토큰의 인증을 확인할 수 없습니다. GH_TOKEN 또는 GITHUB_TOKEN을 갱신한 뒤 허브를 다시 시작해 주세요.'
        : state.accounts.some(a=>!a.valid)
          ? 'GitHub 인증이 만료되었거나 유효하지 않습니다. 계정 메뉴에서 다시 인증해 주세요.'
          : '이 PR을 열려면 사용할 GitHub 계정을 연결해 주세요.');
      }
    } catch (e) {
      if (!controller.signal.aborted) { setDiff(undefined); setError((e as Error).message); }
    } finally { if (!controller.signal.aborted) setBusy(false); }
  },[repositories]);
  const following=open || !!pr;
  useEffect(()=>{
    if (!following) return;
    const update = () => { if (!pendingAction.current && !document.hidden) void refresh(pr); };
    if (!document.hidden) void refresh(pr);
    window.addEventListener('focus',update);
    window.addEventListener(githubAccountChanged,update);
    return ()=>{window.removeEventListener('focus',update);window.removeEventListener(githubAccountChanged,update);current.current?.abort();};
  },[following,pr,refreshKey,refresh]);

  const loginPending = !!login?.pending;
  useEffect(()=>{
    if (!open && !pr && !loginPending) return;
    let alive = true;
    let timer:ReturnType<typeof setTimeout>;
    const poll = async () => {
      const revision=actionRevision.current;
      try {
        const status = await github<Login>('login');
        if (!alive || revision!==actionRevision.current || pendingAction.current) return;
        if (status.pending) { setLogin(status); timer=setTimeout(poll,1000); }
        else if (loginPending) {
          if (status.failed) setError('로그인이 끝나지 않았습니다. 다시 시도해 주세요.');
          else {
            const state=await github<Accounts>('accounts');
            if (!alive) return;
            setAccounts(state);
            const target=reauthTarget.current;
            if (target && !state.accounts.some(a=>a.login===target && a.active && a.valid))
              setReauthNotice('@'+target+' 계정의 인증이 복구되지 않았습니다. GitHub에서 @'+target+' 계정을 선택해 다시 인증해 주세요.');
            else { reauthTarget.current=undefined; setReauthNotice(''); }
            window.dispatchEvent(new Event(githubAccountChanged));
          }
          setLogin(status);
        } else setLogin(status);
      } catch (e) {
        if (alive && revision===actionRevision.current) {
          setError((e as Error).message);
          if (loginPending) timer=setTimeout(poll,1000);
        }
      }
    };
    void poll();
    return ()=>{alive=false;clearTimeout(timer);};
  },[open,loginPending,pr]);

  async function change(user?:string,reauthenticate=false) {
    if (pendingAction.current) return;
    pendingAction.current=true;
    actionRevision.current++;
    current.current?.abort(); setBusy(true); setError(''); setDiff(undefined);
    let switched=false;
    try {
      if (user && !reauthenticate) {
        setAccounts(await github<Accounts>('switch',{login:user}));
        switched=true;
      } else {
        reauthTarget.current=reauthenticate?user:undefined; setReauthNotice('');
        setLogin(await github<Login>('login',{}));
      }
    } catch(e) {
      setError((e as Error).message);
      setAccounts(await github<Accounts>('accounts').catch(()=>undefined));
    }
    finally {
      pendingAction.current=false;setBusy(false);
      if(switched)window.dispatchEvent(new Event(githubAccountChanged));
    }
  }

  const fileMenu=useFileMenu();
  return <><details className="code-github" onToggle={e=>{
    if (!e.currentTarget.open && !pr) { current.current?.abort(); setDiff(undefined); setAccounts(undefined); }
    setOpen(e.currentTarget.open);
  }}>
    <summary aria-label="코드 뷰 더 보기" title="GitHub 계정 및 PR"><MoreHorizontal size={16}/></summary>
    {open && <section aria-label="GitHub 계정 및 PR" onKeyDown={e=>{if(e.key!=='Escape'&&!paneToggle(e))e.stopPropagation();}}>
      <strong>GitHub 계정</strong>
      {accounts?.environmentToken && !accounts.accounts.some(a=>a.active) && <small>활성 계정을 확인할 수 없습니다. 허브 토큰 갱신이 필요합니다.</small>}
      {accounts && !accounts.environmentToken && !accounts.accounts.length && <small>로그인이 필요합니다.</small>}
      {accounts?.accounts.map(a=><button className="btn" key={a.login} disabled={busy||login?.pending||accounts.environmentToken||(a.valid&&a.active)} onClick={()=>void change(a.login,!a.valid)}>
        {a.active?'✓ ':''}@{a.login}{!a.valid && (accounts.environmentToken?(a.active?' · 허브 토큰 갱신 필요':' · 인증 확인 필요'):' · 다시 인증…')}
      </button>)}
      {accounts?.accounts.some(a=>!a.valid) && !accounts.environmentToken && <small>인증이 만료되었거나 유효하지 않은 계정은 다시 인증해 주세요. GitHub에서 해당 계정을 선택해 주세요.</small>}
      <small>{accounts?.environmentToken?'허브 환경 변수로 인증 중입니다. 인증이 만료되면 GH_TOKEN 또는 GITHUB_TOKEN을 갱신한 뒤 허브를 다시 시작해 주세요.':'계정을 전환하면 이 허브의 터미널에도 적용됩니다.'}</small>
      <button className="btn" disabled={busy||login?.pending||accounts?.environmentToken} onClick={()=>void change()}>계정 추가…</button>
      {reauthTarget.current && login?.pending && <p role="status">GitHub에서 @{reauthTarget.current} 계정을 선택해 주세요.</p>}
      {login?.pending && <p role="status">GitHub 인증 대기 중 {login.code && <>· <b>{login.code}</b> · <a href="https://github.com/login/device" target="_blank" rel="noreferrer">브라우저에서 인증</a></>}</p>}
      {reauthNotice && <p role="alert">{reauthNotice}</p>}
      {error && <p role="alert">{error}</p>}
      {busy && <small role="status">GitHub 확인 중…</small>}

    </section>}
  </details>{pr && outlet && createPortal(<>
    {busy && <p role="status">PR 변경 내용 확인 중…</p>}{!open && error && <p role="alert">{error}</p>}
    {!open && reauthNotice && <p role="alert">{reauthNotice}</p>}
    {diff?.url===pr && <PrDiffView key={pr} text={diff.text} onFileMenu={(event,path)=>fileMenu.open(event,{taskId,path,unavailable:'PR 화면에서는 작업 폴더의 어느 파일인지 확인할 수 없어 열 수 없습니다.'})} onRender={diff.renderId&&onDocument?async (path,signal)=>{
      const [source,task_id]=splitId(taskId);
      const result=await github<{href:string}>('render',{id:diff.renderId,path,login:diff.login,source,task_id},signal);
      if(!signal.aborted)onDocument(result.href);
    }:undefined}/>}
    {fileMenu.menu}
  </>,outlet)}</>;
}
