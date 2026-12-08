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

export function GithubCodeMenu({pr,refreshKey,outlet}:{pr:string;refreshKey:number;outlet:HTMLElement|null}) {
  const [open,setOpen] = useState(false);
  const [accounts,setAccounts] = useState<Accounts>();
  const [login,setLogin] = useState<Login>();
  const [diff,setDiff] = useState<string>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const current = useRef<AbortController | undefined>(undefined);
  const pendingAction = useRef(false);

  const refresh = useCallback(async (url:string) => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setBusy(true); setDiff(undefined); setError('');
    try {
      const state = await github<Accounts>('accounts',undefined,controller.signal);
      if (controller.signal.aborted) return;
      setAccounts(state);
      const user = state.accounts.find(a=>a.active && a.valid);
      if (url && user) {
        const result = await github<{diff:string}>('diff',{url,login:user.login},controller.signal);
        if (!controller.signal.aborted) setDiff(result.diff);
      } else if (url) setError('이 PR을 열려면 사용할 GitHub 계정을 연결해 주세요.');
    } catch (e) {
      if (!controller.signal.aborted) setError((e as Error).message);
    } finally { if (!controller.signal.aborted) setBusy(false); }
  },[]);
  const following=open || !!pr;
  useEffect(()=>{
    if (!following) return;
    const update = () => { if (!pendingAction.current && !document.hidden) void refresh(pr); };
    update();
    window.addEventListener('focus',update);
    window.addEventListener(githubAccountChanged,update);
    return ()=>{window.removeEventListener('focus',update);window.removeEventListener(githubAccountChanged,update);current.current?.abort();};
  },[following,pr,refreshKey,refresh]);

  useEffect(()=>{
    if (!open) return;
    let alive = true;
    let timer:ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const status = await github<Login>('login');
        if (!alive) return;
        setLogin(status);
        if (status.pending) timer=setTimeout(poll,1000);
        else if (login?.pending) {
          if (status.failed) setError('로그인이 끝나지 않았습니다. 다시 시도해 주세요.');
          else void refresh(pr);
        }
      } catch (e) { if (alive) setError((e as Error).message); }
    };
    void poll();
    return ()=>{alive=false;clearTimeout(timer);};
  },[open,login?.pending,pr,refresh]);

  async function change(user?:string) {
    if (pendingAction.current) return;
    pendingAction.current=true;
    current.current?.abort(); setBusy(true); setError(''); setDiff(undefined);
    let switched=false;
    try {
      if (user) {
        setAccounts(await github<Accounts>('switch',{login:user}));
        switched=true;
      } else setLogin(await github<Login>('login',{}));
    } catch(e) {
      setError((e as Error).message);
      setAccounts(await github<Accounts>('accounts').catch(()=>undefined));
    }
    finally {
      pendingAction.current=false;setBusy(false);
      if(switched)window.dispatchEvent(new Event(githubAccountChanged));
    }
  }

  return <><details className="code-github" onToggle={e=>{
    if (!e.currentTarget.open && !pr) { current.current?.abort(); setDiff(undefined); setAccounts(undefined); }
    setOpen(e.currentTarget.open);
  }}>
    <summary aria-label="코드 뷰 더 보기" title="GitHub 계정 및 PR"><MoreHorizontal size={16}/></summary>
    {open && <section aria-label="GitHub 계정 및 PR" onKeyDown={e=>{if(e.key!=='Escape')e.stopPropagation();}}>
      <strong>GitHub 계정</strong>
      {accounts && !accounts.accounts.length && <small>로그인이 필요합니다.</small>}
      {accounts?.accounts.map(a=><button key={a.login} disabled={busy||login?.pending||accounts.environmentToken||!a.valid||a.active} onClick={()=>void change(a.login)}>
        {a.active?'✓ ':''}@{a.login}{!a.valid?' · 인증 확인 필요':''}
      </button>)}
      <small>{accounts?.environmentToken?'허브 환경 변수로 인증 중입니다.':'계정을 전환하면 이 허브의 터미널에도 적용됩니다.'}</small>
      <button disabled={busy||login?.pending||accounts?.environmentToken} onClick={()=>void change()}>계정 추가…</button>
      {login?.pending && <p role="status">GitHub 인증 대기 중 {login.code && <>· <b>{login.code}</b> · <a href="https://github.com/login/device" target="_blank" rel="noreferrer">브라우저에서 인증</a></>}</p>}
      {error && <p role="alert">{error}</p>}
      {busy && <small role="status">GitHub 확인 중…</small>}

    </section>}
  </details>{pr && outlet && createPortal(<>
    {busy && <p role="status">PR 변경 내용 확인 중…</p>}{error && <p role="alert">{error}</p>}
    {diff!==undefined && <pre aria-label="PR 변경 내용" className="code-pr-diff">{diff||'표시할 변경이 없습니다.'}</pre>}
  </>,outlet)}</>;
}
