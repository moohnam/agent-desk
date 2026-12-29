import { useEffect, useState } from 'react';

interface Status {
  unlocked:boolean; folder?:string; ids:string[]; selected?:string; threads?:number;
  documents?:number; owned:boolean; auto:boolean; failure:string; busy:boolean;
}

async function request(body?:object):Promise<Status> {
  const response=await fetch('/api/library/backup',{
    method:body?'POST':'GET', cache:'no-store',
    headers:{'content-type':'application/json','x-desk-workspace':'local'},
    ...(body && {body:JSON.stringify(body)}),
  });
  const result=await response.json();
  if(!response.ok) throw new Error(result.error || '백업 요청을 처리하지 못했습니다.');
  return result;
}
const stamp=(id:string)=>new Date(Number(id.slice(0,13))).toLocaleString('ko-KR');

function notifyChange(){
  window.dispatchEvent(new Event('desk-backup-change'));
  try {localStorage.setItem('desk-backup-change',String(Date.now()));} catch { /* other windows refresh on focus */ }
}

export function BackupSettings() {
  const [state,setState]=useState<Status>();
  const [folder,setFolder]=useState('');
  const [password,setPassword]=useState('');
  const [message,setMessage]=useState('');
  const [busy,setBusy]=useState(false);
  const [target,setTarget]=useState('');
  useEffect(()=>{
    let live=true;
    request().then(s=>{ if(live) {setState(s);setFolder(s.folder??'');} })
      .catch(error=>{if(live) setMessage(error.message);});
    return ()=>{live=false;};
  },[]);
  async function act(action:string) {
    if(busy) return;
    setBusy(true); setMessage(''); setPassword('');
    try {
      const next=await request({action,...((action==='unlock'||action==='create')&&{folder,password}),
        ...(action==='unlock'&&target&&{id:target}),...(action==='auto'&&{enabled:!state?.auto})});
      setState(next); setTarget('');
      if(action==='create') setMessage('첫 백업을 만들었습니다. 암호를 다시 입력해 열린 자료를 확인하세요.');
      if(action==='save') setMessage('백업을 만들었습니다. 새 사본을 보려면 목록에서 선택하세요.');
      notifyChange();
    } catch(error) {
      setMessage(error instanceof Error?error.message:'백업 요청을 처리하지 못했습니다.');
      await request().then(setState).catch(()=>{});
    } finally {setBusy(false);}
  }
  return <div style={{display:'grid',gap:12,minWidth:0}}>
    <p className="muted small">개인 허브의 대화와 보관함 문서를 암호화해 저장합니다. 일반 첨부 파일과 프로젝트 원본은 포함하지 않습니다.</p>
    {!state?.unlocked ? <>
      <label>백업 폴더
        <input style={{width:'100%'}} placeholder="허브 기기에 있는 별도 폴더의 절대 경로" value={folder}
          disabled={busy} onChange={e=>{setFolder(e.target.value);setTarget('');}}/>
      </label>
      <label>백업 암호
        <input type="password" autoComplete="off" style={{width:'100%'}} value={password} maxLength={1024}
          disabled={busy} onChange={e=>setPassword(e.target.value)}/>
      </label>
      {!!state?.ids.length && <label>열 사본 <select value={target} disabled={busy} onChange={e=>setTarget(e.target.value)}>
        <option value="">가장 최근 사본</option>{state.ids.map(id=><option key={id} value={id}>{stamp(id)}</option>)}
      </select></label>}
      <p className="muted small">새 암호는 12자 이상으로 정하고 따로 보관하세요. 잊어버리면 복구할 수 없습니다. 한 사본은 최대 128 MiB입니다.</p>
      <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
        <button type="button" className="btn" disabled={busy||!folder||!password} onClick={()=>void act('unlock')}>기존 백업 열기</button>
        <button type="button" className="btn" disabled={busy||!folder||password.length<12} onClick={()=>void act('create')}>첫 백업 만들기</button>
      </div>
    </> : <>
      <span className="muted small" style={{overflowWrap:'anywhere'}}>{state.folder}</span>
      <label>조회할 사본 <select value={state.selected} disabled={busy}
        onChange={async e=>{
          const id=e.target.value;
          setBusy(true); setMessage('');
          try { setState(await request({action:'open',id})); notifyChange(); }
          catch(error) { setMessage(error instanceof Error?error.message:'사본을 열지 못했습니다.'); }
          finally {setBusy(false);}
        }}>{state.ids.map(id=><option key={id} value={id}>{stamp(id)}</option>)}</select></label>
      <span>읽기 전용 · 스레드 {state.threads}개 · 문서 {state.documents}개</span>
      {state.owned ? <label className="settings-row"><span>하루 한 번 자동 백업
        <span className="muted small">최근 7개와 열람 중인 사본을 보존합니다. 잠그거나 허브를 다시 시작하면 중지됩니다.</span></span>
        <input type="checkbox" checked={state.auto} disabled={busy} onChange={()=>void act('auto')}/>
      </label> : <span className="muted small">다른 허브의 백업은 열람만 가능합니다.</span>}
      <div style={{display:'flex',gap:8}}>
        {state.owned && <button type="button" className="btn" disabled={busy} onClick={()=>void act('save')}>지금 백업</button>}
        <button type="button" className="btn" disabled={busy} onClick={()=>void act('lock')}>잠그기</button>
      </div>
    </>}
    <div role="status">{busy?'처리 중…':message || state?.failure}</div>
  </div>;
}
