import { useFindSource, mountedMatch } from './referenceFind.ts';
import { useRef, useMemo, useState } from 'react';
import { ChartHeader, TableChart } from './TableChart.tsx';
import { delimitedRows } from './delimited.ts';

export function TablePreview({text, separator}: {text:string; separator:','|'\t'}) {
  const parsed = useMemo(() => {
    try { return {rows:delimitedRows(text, separator)}; }
    catch (error) { return {error:error instanceof Error ? error.message : String(error)}; }
  }, [text,separator]);
  const [header,setHeader] = useState(true);
  const [page,setPage] = useState(0);
  const table = useMemo(() => {
    const rows = parsed.rows;
    if (!rows?.length) return;
    const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
    const heads = Array.from({length:width}, (_,i) => header ? rows[0][i] ?? '' : String(i+1));
    return {heads, body: header ? rows.slice(1) : rows};
  }, [parsed, header]);
  const ref=useRef<HTMLElement>(null);
  const size=Math.max(1,Math.min(100,Math.floor(2000/(table?.heads.length||1))));
  useFindSource(ref,({pattern,add})=>{
    if(!table)return;
    for(let i=header?-1:0;i<table.body.length;i++){
      const row=i<0?table.heads:table.body[i];
      for(const [col,cell] of row.entries()){
        let n=0;
        for(const _ of cell.matchAll(pattern)){
          const occurrence=n++;
          if(!add(async signal=>{
            if(i>=0)setPage(Math.floor(i/size));
            const selector=i<0?'thead th':'tbody tr:nth-child('+(i%size+1)+') td';
            return mountedMatch(()=>ref.current?.querySelectorAll(selector)[col],pattern,occurrence,signal);
          }))return;
        }
      }
    }
  },[table,header,size]);
  if (!parsed.rows) return <p role="status">{parsed.error} 원본 파일에서 내용을 확인할 수 있습니다.</p>;
  if (!table) return <p className="muted">빈 파일입니다.</p>;
  const {heads, body} = table;
  const count = body.length;

  const last = Math.max(0,Math.ceil(count/size)-1), current = Math.min(page,last);
  return <section ref={ref} aria-label="표 미리보기">
    <label><input type="checkbox" checked={header} onChange={e=>{setHeader(e.target.checked);setPage(0);}}/> 첫 행을 제목으로 사용</label>
    <TableChart heads={heads} rows={body}><div className="body md" style={{overflow:'auto'}}><table>
      <thead><tr>{heads.map((h,i)=><ChartHeader key={i} column={i} scope="col" style={{whiteSpace:'pre-wrap'}}>{h}</ChartHeader>)}</tr></thead>
      <tbody>{body.slice(current*size,(current+1)*size).map((row,j)=><tr key={j}>{heads.map((_,i)=><td key={i} style={{whiteSpace:'pre-wrap'}}>{row[i]}</td>)}</tr>)}</tbody>
    </table></div>
    {last>0 && <nav aria-label="표 페이지"><button className="btn" disabled={!current} onClick={()=>setPage(current-1)}>이전</button> {current+1} / {last+1} <button className="btn" disabled={current===last} onClick={()=>setPage(current+1)}>다음</button></nav>}
    </TableChart>
  </section>;
}
