import { Select } from './Select.tsx';
import { createContext, useContext, useMemo, useState, type ComponentProps, type ReactNode } from 'react';

const ChartColumns = createContext<{
  numeric: number[]; x: number; ys: number[]; toggle: (column: number) => void;
} | null>(null);

export function ChartHeader({column, children, className, onClick, ...props}: ComponentProps<'th'> & {column?: number}) {
  const chart = useContext(ChartColumns);
  if (!chart || column === undefined) return <th {...props} className={className} onClick={onClick}>{children}</th>;
  const selected = chart.ys.includes(column);
  const reason = column === chart.x ? 'X축 열은 Y축으로 선택할 수 없습니다.'
    : !chart.numeric.includes(column) ? '숫자 값이 두 행 이상인 열만 선택할 수 있습니다.' : undefined;
  return <th {...props} className={[className, 'chart-header', !reason && 'chart-header-selectable', selected && 'chart-header-selected'].filter(Boolean).join(' ')}
    onClick={event => {
      event.stopPropagation();
      onClick?.(event);
      if (event.defaultPrevented || reason) return;
      const target = event.target;
      if (target instanceof Element && target.closest('a, button, input, select, textarea, label, summary, [role="button"], [role="link"], [contenteditable]:not([contenteditable="false"])')) return;
      chart.toggle(column);
    }}>
    {children}
    <button type="button" className="chart-header-toggle" disabled={!!reason} aria-pressed={selected}
      onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); }}
      aria-label={`${column + 1}열 Y축 ${selected ? '제외' : '추가'}${reason ? `: ${reason}` : ''}`}
      title={reason ?? `Y축 ${selected ? '제외' : '추가'}`} onClick={event => {
        event.stopPropagation();
        chart.toggle(column);
      }}>{column === chart.x ? 'X' : reason ? '−' : selected ? '✓' : '+'}</button>
  </th>;
}

const SERIES_COLORS = [
  '#457bc0', '#c26934', '#398064', '#ae5281', '#6c65ae',
  '#008895', '#b28a16', '#b34848', '#788e37', '#997052',
  '#39739a', '#9479bb', '#657980',
];

function number(value:string|undefined) {
  const s = value?.trim();
  if (!s || !/^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(s)) return undefined;
  const n = Number(s.replaceAll(',', ''));
  return Number.isFinite(n) ? n : undefined;
}

function horizontalAxis(rows: string[][], x: number, type: string) {
  const step = 580 / Math.max(rows.length, 1);
  const labelEvery = Math.max(1, Math.ceil(rows.length / 6));
  if (type === 'line' && rows.length) {
    const entries = rows.filter(row => row[x]?.trim()).map(row => ({row, value: number(row[x])}));
    if (!entries.length) return [];
    if (entries.every((entry): entry is {row: string[]; value: number} => entry.value !== undefined)) {
      entries.sort((a, b) => a.value - b.value);
      const min = entries[0].value, max = entries[entries.length - 1].value;
      // Halving first keeps the distance finite for opposite ends of the Number range.
      const divisor = Number.isFinite(max - min) ? 1 : 2;
      const span = max / divisor - min / divisor;
      let lastLabel = -Infinity;
      return entries.map(({row, value}, i) => {
        const cx = span ? 40 + 580 * ((value / divisor - min / divisor) / span) : 330;
        const tick = i === 0 || (value !== entries[i - 1].value && (value === max || (cx - lastLabel >= 90 && cx <= 530)));
        if (tick) lastLabel = cx;
        return {row, cx, label: tick ? String(value) : undefined};
      });
    }
  }
  return rows.map((row, i) => ({
    row, cx: 40 + (i + 0.5) * step, label: i % labelEvery === 0 ? row[x]?.slice(0, 12) : undefined,
  }));
}
export function TableChart({heads,rows,children}:{heads:string[];rows:string[][];children:ReactNode}) {
  const numeric = useMemo(()=>{
    const counts = new Uint8Array(heads.length);
    for (const row of rows) row.forEach((cell,i)=>{
      if (i<counts.length && counts[i]<2 && number(cell)!==undefined) counts[i]++;
    });
    return heads.map((_,i)=>i).filter(i=>counts[i]===2);
  },[heads,rows]);
  const [show,setShow] = useState(false), [selectedX,setX] = useState<number>();
  const [chosen,setChosen] = useState<number[]>(), [type,setType] = useState('bar');
  if (heads.length<2 || !numeric.length) return <>{children}</>;
  const soleNumeric = numeric.length===1 ? numeric[0] : undefined;
  const defaultX = soleNumeric===0 ? 1 : 0;
  const x = selectedX!==undefined && selectedX<heads.length && selectedX!==soleNumeric ? selectedX : defaultX;
  const ys = (chosen ?? [numeric.find(i=>i!==x) ?? numeric[0]]).filter(i=>numeric.includes(i) && i!==x);
  const toggle = (column:number) => {
    if (column===x || !numeric.includes(column)) return;
    setChosen(ys.includes(column) ? ys.filter(i=>i!==column) : [...ys,column]);
    setShow(true);
  };
  const seriesColor = (col:number)=>SERIES_COLORS[numeric.indexOf(col)%SERIES_COLORS.length];
  const name = (i:number)=>heads[i] || (i+1)+'열';
  const data = show ? rows.slice(0,500) : [];
  const points = horizontalAxis(data, x, type);
  const missingX = data.length - points.length;
  let low = 0, high = 0;
  for (const {row} of points) for (const i of ys) {
    const v = number(row[i]); if (v!==undefined) { low=Math.min(low,v); high=Math.max(high,v); }
  }
  const scale = Math.max(Math.abs(low),Math.abs(high),1);
  const py = (v:number)=>152-140*((v/scale-low/scale)/((high/scale-low/scale)||1));
  const step = 580/Math.max(data.length,1);
  return <ChartColumns.Provider value={{numeric,x,ys,toggle}}><div><button type="button" aria-pressed={show} onKeyDown={event=>{if(event.key==='Enter'||event.key===' ')event.stopPropagation();}} onClick={event=>{event.stopPropagation();setShow(!show);}}>{show?'그래프 숨기기':'그래프 보기'}</button>
    <div className="chart-source" data-chart-visible={show}>{children}</div>
    {show && <div>
      <label>X축 <Select value={x} onChange={e=>setX(Number(e.target.value))}>{heads.map((_,i)=><option key={i} value={i} disabled={i===soleNumeric}>{name(i)}</option>)}</Select></label>
      <fieldset><legend>Y축</legend>{numeric.filter(i=>i!==x).map(i=><label key={i}><input type="checkbox" checked={ys.includes(i)} onChange={()=>toggle(i)}/>{name(i)}</label>)}</fieldset>
      <label>그래프 종류 <Select value={type} onChange={e=>setType(e.target.value)}><option value="bar">막대</option><option value="line">꺾은선</option></Select></label>
      {ys.length===0 ? <p>Y축에 표시할 숫자 열을 선택하세요.</p> : <svg viewBox="0 0 640 185" role="img" aria-label={ys.map(name).join(', ')+' 그래프'} style={{width:'100%'}}>
        <path d={'M40 '+py(0)+'H620'} stroke="currentColor"/>
        {ys.map((col,k)=>{
          const color=seriesColor(col), w=step/(ys.length+1);
          let line='', move=true;
          const marks=points.map(({row,cx:p},j)=>{
            const v=number(row[col]); if(v===undefined){ move=true;return null; }
            const y=py(v);
            if (type === 'line') {
              line+=(move?'M':'L')+p+' '+y+' ';
              move=false;
            }
            const title=<title>{row[x]} · {name(col)} · {row[col]}</title>;
            return type==='line'?<circle key={j} cx={p} cy={y} r={2} fill={color}>{title}</circle>:<rect key={j} x={p-ys.length*w/2+w*k} y={Math.min(y,py(0))} width={w} height={Math.abs(py(0)-y)} fill={color}>{title}</rect>;
          });
          return <g key={col}>{type==='line'&&<path d={line} fill="none" stroke={color}/>}{marks}</g>;
        })}
        {points.map(({cx,label},i)=>label!==undefined&&<text key={i} x={cx} y={175} textAnchor="middle" fill="currentColor" fontSize={10}>{label}</text>)}
      </svg>}
      {ys.length>0&&points.length>0&&<p>{ys.map(col=><span key={col} style={{marginInlineEnd:8}}><span style={{color:seriesColor(col)}}>●</span> {name(col)}</span>)} · 범위 {low} ~ {high}</p>}
      {ys.length>0&&missingX>0&&<p>숫자 X축 값이 비어 있는 {missingX}개 행을 제외했습니다.</p>}
      {rows.length>500&&<small>처음 500행을 표시합니다.</small>}
    </div>}
  </div></ChartColumns.Provider>;
}
