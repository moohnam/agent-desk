import {AddServer,LinksState,ServerRole,type OpenProject} from './WorkspaceServer.tsx';
import {openShared,useLinks} from './collaborationLinks.ts';
import {AccountProfiles} from './AccountProfiles.tsx';
import { useEffect, useState } from 'react';
import { api } from './api.ts';
import { SettingsEditor, useSettingsPanel } from './settingsPanel.tsx';
import { sshAddressKey, type RemoteRunnerView } from '../../shared/remote.ts';
import { WorkspaceConnections } from './Workspaces.tsx';

export function RunnersDialog({ onClose, onManagePeers, onOpenProject, accountsOnly=false }: { accountsOnly?: boolean; onOpenProject?: OpenProject; onClose: () => void; onManagePeers: (id:string) => void }) {
  const [runners,setRunners]=useState<RemoteRunnerView[]>([]);
  const [address,setAddress]=useState('');
  const [receipt,setReceipt]=useState<{runner:RemoteRunnerView;token:string}|null>(null);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const panel=useSettingsPanel(!!address.trim()||!!receipt,busy);
  const known=useLinks(panel.active&&!accountsOnly),{links}=known;
  const [addingServer,setAddingServer]=useState(false);
  const taken=!!address.trim()&&[...runners,...links].some(item=>sshAddressKey(item.address)===sshAddressKey(address.trim()));
  useEffect(()=>{
    if(!panel.active)return;
    let active=true;
    const refresh=()=>api.runners().then(r=>{if(active)setRunners(r);}).catch(e=>{if(active)setError(String(e.message));});
    void refresh();const timer=setInterval(refresh,3000);
    return ()=>{active=false;clearInterval(timer);};
  },[panel.active]);
  if (accountsOnly) return <div className="form">
    <h3>이 러너</h3><AccountProfiles runner="local" />
    {runners.map(r=><div className="field-group" key={r.id}>
      <strong>{r.address}</strong><AccountProfiles runner={r.id} />
    </div>)}
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
  return <SettingsEditor title="원격 러너" onClose={onClose} wide>
    <div className="form">
      {!panel.embedded && <><h3>이 러너</h3><AccountProfiles runner="local" /></>}
      <p>프로젝트 경로에 <code>ws20:~/project</code>를 쓰면 등록된 머신에서 실행합니다. 같은 호스트에 러너가 여러 개면 <code>moohnam@ws20:~/project</code>처럼 계정을 지정하세요. 같은 저장소라도 머신과 디렉터리가 다르면 별도 프로젝트로 등록하세요.</p>
      {runners.map(r=><div className="field-group" key={r.id}>
        <strong>{r.address}</strong> · 원격 러너 · {r.connected?'연결됨':'연결 대기'} · 미수신 명령 {r.pending}개
        <button className="btn" disabled={busy||!!receipt} onClick={async()=>{if(busy)return;setBusy(true);try{setReceipt(await api.rotateRunner(r.id));}catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}}}>연결 토큰 재발급</button>
        {!panel.embedded && <AccountProfiles runner={r.id} />}
        <div className="muted small">{r.last_seen?`마지막 연결 ${new Date(r.last_seen).toLocaleString()}`:'러너 머신에서 실행 상태와 로그를 확인하세요. 인증 오류가 있으면 허브 주소와 연결 토큰 설정을 확인하세요.'}</div>
        {links.some(l=>sshAddressKey(l.address)===sshAddressKey(r.address))&&
          <p role="alert">한 주소에 두 역할이 등록되어 있습니다. 중복된 연결을 해제한 뒤 사용하세요.</p>}
      </div>)}
      <LinksState {...known}/>
      {links.map(link=><div key={link.id} className="field-group">
        <strong>{link.address}</strong><ServerRole link={link} onOpenProject={onOpenProject??((link,project)=>{onClose();openShared({server:link.id,project});})}/>
      </div>)}
      <form className="form" onSubmit={async e=>{
        e.preventDefault();if(addingServer||busy||taken||receipt)return;setBusy(true);setError('');
        try{const r=await api.registerRunner(address.trim());setReceipt(r);setAddress('');setRunners(await api.runners());}
        catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}
      }}>
        <label>호스트 또는 SSH 별칭<input className="input" placeholder="ws20 또는 moohnam@ws20" value={address} onChange={e=>setAddress(e.target.value)} required /></label>
        <div><label><input type="radio" name="runner-role" checked={!addingServer} onChange={()=>setAddingServer(false)}/> 원격 러너</label>{' '}
          <label><input type="radio" name="runner-role" checked={addingServer} onChange={()=>setAddingServer(true)}/> 워크스페이스 서버</label></div>
        {taken&&<p role="alert">이미 등록된 주소입니다. 주소마다 한 역할만 등록할 수 있습니다.</p>}
        {!addingServer&&<button className="btn" disabled={busy||!!receipt||!address.trim()||taken}>러너 등록</button>}
      </form>
      {addingServer&&!taken&&<AddServer address={address} clear={()=>{setAddingServer(false);setAddress('');}}/>}
      {receipt&&<section className="field-group">
        <strong>연결 토큰 — 이 창에서 한 번만 표시합니다</strong>
        <input className="input" type="password" readOnly value={receipt.token} aria-label="원격 러너 연결 토큰" />
        <button className="btn" onClick={()=>{void navigator.clipboard.writeText(receipt.token).catch(()=>setError('토큰을 선택해 직접 복사해 주세요'));}}>토큰 복사</button>
        <button className="btn" onClick={()=>setReceipt(null)}>보관했습니다</button>
        <p className="small">대상 머신에 Agent Desk 저장소와 Node.js 26 이상을 설치하고 <code>npm ci</code>를 실행하세요. 위 토큰은 해당 머신의 본인만 읽을 수 있는 파일에 저장합니다.</p>
        <pre className="runner-command">{`AGENT_DESK_HUB_URL=https://허브주소 \\\nAGENT_DESK_RUNNER_ID=${receipt.runner.id} \\\nAGENT_DESK_REMOTE_TOKEN_FILE=토큰파일의_절대경로 \\\nnpm run runner:remote`}</pre>
        <p className="small muted">이 주소 표기는 실행 위치를 식별합니다. SSH 접속이나 프로그램 설치를 자동으로 수행하지 않습니다. HTTPS 또는 localhost SSH 터널을 사용하세요. CLI 로그인과 저장소는 대상 계정에 준비되어 있어야 합니다.</p>
      </section>}
      <p className="muted small">연결이 끊겨도 실행은 대상 머신에서 이어지고, 메시지와 결과는 양쪽 디스크에 보관됩니다. 승인이 필요하면 답을 받을 때까지 기다립니다. 연결 토큰과 전달 DB를 보관하세요.</p>
      {error&&<p className="error" role="alert">{error}</p>}
      <WorkspaceConnections onManagePeers={onManagePeers} />
    </div>
  </SettingsEditor>;
}
