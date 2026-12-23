import {useEffect,useState} from 'react';
import {ChevronDown,ChevronRight,RefreshCw} from 'lucide-react';
import type {StorageReport,UsageThread} from '../../shared/library-storage.ts';

const labels={records:'대화와 작업 기록',uploads:'첨부와 붙여넣은 이미지',documents:'보관 문서',cache:'캐시와 임시 파일'};
type Group=keyof typeof labels;
function size(bytes:number){
  const index=Math.min(4,Math.floor(Math.log10(Math.max(1,bytes))/3));
  return (bytes/1000**index).toLocaleString('ko-KR',{maximumFractionDigits:2})+' '+['B','KB','MB','GB','TB'][index];
}
async function storage<T>(suffix:string,body?:object,signal?:AbortSignal):Promise<T>{
  const response=await fetch('/api/library-storage'+suffix,{method:body?'POST':'GET',cache:'no-store',signal,
    headers:{'x-desk-workspace':'local',...(body&&{'content-type':'application/json'})},body:JSON.stringify(body)});
  if(!response.ok)throw Error((await response.json().catch(()=>null))?.error||'저장 공간을 확인할 수 없습니다.');
  return response.json();
}
interface Props {onOpenThread?:(id:string)=>void; onLibrary?:()=>void}
export function StorageSettings({onOpenThread,onLibrary}:Props){
  const [report,setReport]=useState<StorageReport>();
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState(true);
  const [selected,select]=useState<Group>();
  const [limit,setLimit]=useState(30);
  async function measure(signal?:AbortSignal){
    setBusy(true);setError('');
    try{
      if(signal){
        const previous=await storage<StorageReport>('',undefined,signal);
        if(signal.aborted)return;
        setReport(previous);
        if(Date.now()-Date.parse(previous.measured)<30000)return;
      }
      const fresh=await storage<StorageReport>('?refresh=1',undefined,signal);
      if(!signal?.aborted)setReport(fresh);
    }catch(e){if(!signal?.aborted)setError((e as Error).message);}
    finally{if(!signal?.aborted)setBusy(false);}
  }
  useEffect(()=>{
    const controller=new AbortController();
    void measure(controller.signal);
    return ()=>controller.abort();
  },[]);
  async function clear(){
    if(!report||busy)return;
    setBusy(true);setError('');setNotice('');
    try{
      const r=await storage<{removed:number;failed:number;skipped:number}>('/clear',{generation:report.generation});
      setNotice('삭제 '+size(r.removed)+' · 건너뜀 '+size(r.skipped)+' · 실패 '+size(r.failed));
      await measure();
    }catch(e){setError((e as Error).message);setBusy(false);}
  }
  const tasks=new Map(report?.records.items.map(row=>[row.id,row]));
  const thread=(task:UsageThread)=>{
    const text=task.project+' #'+task.seq+' · '+task.title;
    return onOpenThread?<button key={task.id} type="button" className="btn" style={{whiteSpace:'normal',textAlign:'left',overflowWrap:'anywhere'}} onClick={()=>onOpenThread(task.id)}>{text}</button>:<span key={task.id}>{text}</span>;
  };
  const groups=Object.keys(labels) as Group[];
  const projects=new Map<string,{name:string;bytes:number}>();
  for(const item of tasks.values())projects.set(item.projectId,{name:item.project,bytes:(projects.get(item.projectId)?.bytes??0)+item.bytes});
  const partial=report&&(report.records.partial||report.uploads.partial||report.documents.partial);
  return <>
    <div className="settings-row">
      <span><strong>{report?'약 '+size(groups.reduce((n,g)=>n+report[g].bytes,0)):'개인 허브의 저장 공간'}</strong>
        <span className="muted small" role="status">{busy?'집계 중…':report&&new Date(report.measured).toLocaleString('ko-KR')}{partial&&' · 일부 확인 불가'}</span>
      </span>
      <button className="btn" type="button" disabled={busy} onClick={()=>void measure()}><RefreshCw size={14}/> 새로고침</button>
    </div>
    {error&&<p className="error" role="alert">{error}</p>}
    {notice&&<p role="status">{notice}</p>}
    {report&&groups.map(key=>{
      const part=report[key],open=key===selected;
      return <div className="settings-disclosure" key={key}>
        <button className="settings-row" type="button" aria-expanded={open} onClick={()=>{select(open?undefined:key);setLimit(30);}}>
          <span><strong>{labels[key]}</strong><span className="muted small">{key==='records'?'약 ':''}{size(part.bytes)}{'partial' in part&&part.partial&&' · 일부 확인 불가'}</span></span>
          {open?<ChevronDown size={16}/>:<ChevronRight size={16}/>}
        </button>
        {open&&<div className="settings-panel-body" style={{overflowWrap:'anywhere'}}>
          {key==='cache'?<>
            <p className="muted small">사용이 끝난 미리보기 사본만 정리합니다. 열람·전송 중인 파일, 코드뷰 사본과 공유 파일은 유지합니다.</p>
            <button type="button" className="btn" disabled={busy||!report.cache.clearable} onClick={()=>void clear()}>{size(report.cache.clearable)} 비우기</button>
          </>:<>
            {key==='records'&&<>
              <p className="muted small">대화·도구·서브 에이전트 기록의 내용 크기입니다. 데이터베이스의 공용 공간은 제외합니다.</p>
              {[...projects].sort((a,b)=>b[1].bytes-a[1].bytes).slice(0,limit).map(([id,p])=><div key={id} className="row"><strong>{p.name}</strong> 약 {size(p.bytes)}</div>)}
              {report.records.items.slice(0,limit).map(t=><div className="row" key={t.id}>{thread(t)} <span className="muted small">{size(t.bytes)}</span></div>)}
            </>}
            {key==='uploads'&&report.uploads.items.slice(0,limit).map((item,i)=><div className="row" key={i}>
              <strong>{item.name}</strong> {size(item.bytes)}
              {item.threads.map(id=>tasks.has(id)&&thread(tasks.get(id)!))}
            </div>)}
            {key==='documents'&&<>
              {onLibrary&&<button type="button" className="btn" onClick={onLibrary}>개인 보관함 열기</button>}
              {report.documents.items.slice(0,limit).map((item,i)=><div className="row" key={i}>
                <strong>{item.name}</strong> {size(item.size)} <span className="muted small">{item.project} #{item.seq} · {item.title}</span>
              </div>)}
            </>}
            {!report[key].items.length&&!report[key].partial&&<p className="muted small">저장된 항목이 없습니다.</p>}
            {report[key].items.length>limit&&<button className="btn" type="button" onClick={()=>setLimit(limit+30)}>더 보기</button>}
          </>}
        </div>}
      </div>;
    })}
    <p className="small muted">개인 허브에 저장된 자료만 집계합니다. 프로젝트 원본, 실행 로그, 설치 파일과 백업은 제외합니다.</p>
  </>;
}
