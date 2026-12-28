import {useMemo} from 'react';
import type {SharedApprovalInput} from '../../shared/collaboration.ts';
import {PrDiffRows} from './PrDiffView.tsx';
import './code-panel.css';
import {sharedRows,visibleParts} from './sharedChangeText.ts';
import {setDiffWrap,useDiffWrap} from './diffWrap.ts';

const Visible=({text}:{text:string})=><>{visibleParts(text).map((part,i)=>part.hidden
  ?<span key={i} className="hidden-char" title="눈에 보이지 않는 문자입니다">{part.text}</span>:part.text)}</>;

/** All of what my approval would change on a shared server: the approval appears nowhere else. */
export function SharedChange({input}:{input:SharedApprovalInput}){
  const rows=useMemo(()=>input.command===undefined?sharedRows(input):[],[input]),wrap=useDiffWrap();
  const note=input.created?rows.length?'새 파일이 생깁니다.':'새 빈 파일이 생깁니다.'
    :input.command!==undefined?undefined
    :input.diff===undefined?rows.length?'지금 파일과 비교하지 못해 새 내용 전체를 표시합니다.':'지금 파일과 비교하지 못했습니다. 빈 파일로 저장합니다.'
    :rows.length?undefined:'파일 내용은 바뀌지 않습니다.';
  return <div className="shared-change">
    <div className="shared-change-head"><b className="mono">{input.command===undefined?<Visible text={input.file_path??''}/>:'명령 실행'}</b><span className="muted small">{input.shared.server}{note&&' · '+note}</span>
      {rows.length>0&&<button type="button" className="link" aria-pressed={wrap} onClick={()=>setDiffWrap(!wrap)}>{wrap?'긴 줄 펼치기':'긴 줄 접기'}</button>}</div>
    {input.command!==undefined?<pre className="mono" tabIndex={0} aria-label="실행할 명령"><Visible text={input.command}/></pre>
      :rows.length>0&&<PrDiffRows rows={rows} wrap={wrap} label="파일 변경 내용" show={text=><Visible text={text}/>}/>}
  </div>;
}
