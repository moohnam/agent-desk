import { Select } from './Select.tsx';
import { createContext, useContext, useMemo, useState, type ComponentProps, type ReactNode } from 'react';

type AxisSelection = {x: number[]; y: number[]};
const ChartColumns = createContext<{
  numeric: number[]; mixed: boolean[]; x: number[]; ys: number[]; toggle: (axis: 'x' | 'y', column: number) => void;
} | null>(null);

function interactiveTarget(target: EventTarget | null, header: HTMLTableCellElement) {
  const interactive = target instanceof Element ? target.closest('a, button, input, select, textarea, label, summary, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [role="combobox"], [role="textbox"], [role="menuitem"], [tabindex], audio[controls], video[controls], [contenteditable]:not([contenteditable="false"])') : null;
  return interactive && interactive !== header && header.contains(interactive) ? interactive : null;
}

export function ChartHeader({column, children, className, onClick, onContextMenu, ...props}: ComponentProps<'th'> & {column?: number}) {
  const chart = useContext(ChartColumns);
  if (!chart || column === undefined) return <th {...props} className={className} onClick={onClick} onContextMenu={onContextMenu}>{children}</th>;
  const selected = chart.ys.includes(column), xOrder = chart.x.indexOf(column);
  const reason = chart.mixed[column] ? '이 열은 단위가 섞여 있어 Y축으로 선택할 수 없습니다.' : !chart.numeric.includes(column) ? '숫자 값이 두 행 이상인 열만 Y축으로 선택할 수 있습니다.' : undefined;
  const yAction = selected ? '제외' : '추가';
  const xAction = xOrder >= 0 ? '제외' : '추가';
  const hint = `좌클릭: Y축 ${yAction}, 우클릭: X축 ${xAction}`;
  return <th {...props} title={props.title ?? (reason ? `${reason} 우클릭: X축 ${xAction}` : hint)} className={[className, 'chart-header', 'chart-header-selectable', selected && 'chart-header-selected', xOrder >= 0 && 'chart-header-x-selected'].filter(Boolean).join(' ')}
    onClick={event => {
      if (interactiveTarget(event.target, event.currentTarget)) return;
      event.stopPropagation();
      onClick?.(event);
      if (!event.defaultPrevented && !reason) chart.toggle('y', column);
    }} onContextMenu={event => {
      const control = interactiveTarget(event.target, event.currentTarget);
      if (control && !control.classList.contains('chart-header-toggle')) return;
      event.stopPropagation();
      onContextMenu?.(event);
      if (event.defaultPrevented) return;
      event.preventDefault();
      chart.toggle('x', column);
    }}>
    {children}
    {xOrder >= 0 && <span className="chart-header-x-badge">X{xOrder + 1}</span>}
    <button type="button" className="chart-header-toggle" disabled={!!reason} aria-pressed={selected}
      onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); }}
      aria-label={`${column + 1}열 Y축 ${yAction}${reason ? `: ${reason}` : ''}`}
      title={reason ?? `Y축 ${yAction}`} onClick={event => {
        event.stopPropagation();
        chart.toggle('y', column);
      }}>{reason ? '−' : selected ? '✓' : '+'}</button>
  </th>;
}

const SERIES_COLORS = [
  '#457bc0', '#c26934', '#398064', '#ae5281', '#6c65ae',
  '#008895', '#b28a16', '#b34848', '#788e37', '#997052',
  '#39739a', '#9479bb', '#657980',
];

// Require a whole measurement, so dates, identifiers with trailing digits and prose remain labels.
function measurement(value: string | undefined) {
  const match = /^([+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*([%‰°℃℉\p{L}][%‰°℃℉\p{L}²³]*(?:\/[\p{L}]+)?)?$/u.exec(value?.trim() ?? '');
  if (!match) return;
  const n = Number(match[1].replaceAll(',', ''));
  if (!Number.isFinite(n)) return;
  const suffix = (match[2] ?? '').normalize('NFC');
  const unit = /^(?:µ|μ|u)s$/.test(suffix) ? 'µs' : suffix.replace(/^k(?=[bB](?:\/s)?$)/,'K');
  return {value:n, unit};
}

// A suffix shared by category labels (for example 1분기, 2분기) does not make them a numeric series.
const measurementUnit = /^(?:%|‰|(?:[KMGTPE]i?)?[bB](?:\/s)?|ns|µs|ms|s|min|h|mg|g|kg|mm|cm|m|km|m²|m³|mL|L|Hz|kHz|MHz|GHz|°C|°F|℃|℉|원|건|개|회)$/;

export function isShortMeasurement(text: string) {
  if (text.length > 24) return false;
  const value = measurement(text);
  return !!value && (!value.unit || measurementUnit.test(value.unit));
}

function horizontalAxis(rows: string[][], xs: number[], type: string, labelOf: (row: string[]) => string) {
  const x = xs[0];
  if (x === undefined) return [];
  const step = 580 / Math.max(rows.length, 1);
  const labelEvery = Math.max(1, Math.ceil(rows.length / 6));
  if (type === 'line' && xs.length === 1 && rows.length) {
    const entries = rows.filter(row => row[x]?.trim()).map(row => {
      const cell = measurement(row[x]);
      return {row, value: cell?.unit === '' ? cell.value : undefined};
    });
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
    row, cx: 40 + (i + 0.5) * step, label: i % labelEvery === 0 ? labelOf(row) : undefined,
  }));
}
export function TableChart({heads,rows,children}:{heads:string[];rows:string[][];children:ReactNode}) {
  const {numeric, units, mixed} = useMemo(()=>{
    const counts = new Uint8Array(heads.length);
    const units: string[] = heads.map(()=>'');
    const mixed = heads.map(()=>false);
    for (const row of rows) row.forEach((cell,i)=>{
      if (i>=heads.length || mixed[i]) return;
      const measure = measurement(cell);
      if (!measure) return;
      if (counts[i]<2 && (!measure.unit || measurementUnit.test(measure.unit))) counts[i]++;
      if (!measure.unit) return;
      if (units[i] && units[i]!==measure.unit) mixed[i]=true;
      else units[i]=measure.unit;
    });
    return {numeric:heads.map((_,i)=>i).filter(i=>counts[i]===2 && !mixed[i]), units, mixed};
  },[heads,rows]);
  const [show,setShow] = useState(false), [selection,setSelection] = useState<AxisSelection>({x:[],y:[]});
  const [settingsOpen,setSettingsOpen] = useState(false);
  const [type,setType] = useState('bar');
  if (heads.length<2 || !numeric.length) return <>{children}</>;
  const normalize = (value: AxisSelection): AxisSelection => {
    const x = [...new Set(value.x)].filter(i=>Number.isInteger(i) && i>=0 && i<heads.length);
    const y = [...new Set(value.y)].filter(i=>numeric.includes(i) && !x.includes(i));
    return {x,y};
  };
  const {x, y: ys} = normalize(selection);
  const update = (change: (current: AxisSelection) => AxisSelection) => {
    setSelection(current=>normalize(change(normalize(current))));
    setShow(true);
  };
  const toggle = (axis: 'x' | 'y', column:number) => {
    if (column<0 || column>=heads.length || (axis==='y' && !numeric.includes(column))) return;
    update(current=>axis==='x'
      ? {x:current.x.includes(column) ? current.x.filter(i=>i!==column) : [...current.x,column],y:current.y.filter(i=>i!==column)}
      : {x:current.x.filter(i=>i!==column),y:current.y.includes(column) ? current.y.filter(i=>i!==column) : [...current.y,column]});
  };
  const firstX = (column:number) => {
    update(current=>({x:[column,...current.x.slice(1).filter(i=>i!==column)],y:current.y.filter(i=>i!==column)}));
  };
  const moveX = (column:number, direction:number) => update(current=>{
    const next = [...current.x], index = next.indexOf(column), target = index + direction;
    if (index>=0 && target>=0 && target<next.length) [next[index],next[target]] = [next[target],next[index]];
    return {...current,x:next};
  });
  const seriesColor = (col:number)=>SERIES_COLORS[numeric.indexOf(col)%SERIES_COLORS.length];
  const name = (i:number)=>heads[i] || (i+1)+'열';
  const componentOf = (row:string[], i:number) => row[i]?.trim() ? row[i] : '(빈 값)';
  const labelOf = (row:string[]) => x.length===1 ? (row[x[0]] ?? '') : x.map(i=>componentOf(row,i)).join(' · ');
  const titleOf = (row:string[]) => x.length===1 ? labelOf(row) : x.map(i=>`${name(i)}: ${componentOf(row,i)}`).join(' · ');
  const data = show ? rows.slice(0,500) : [];
  const points = horizontalAxis(data, x, type, labelOf);
  const missingX = x.length===1 ? data.length - points.length : 0;
  const labelLines = (label:string) => {
    // Inspect only enough code points for three lines, even for very large cells.
    const chars: string[] = [];
    for (const char of label) { chars.push(char); if (chars.length>24) break; }
    const truncated = chars.length>24;
    const visible = truncated ? [...chars.slice(0,23),'…'] : chars;
    const lines: string[] = [];
    for (let i=0;i<visible.length;i+=8) lines.push(visible.slice(i,i+8).join(''));
    return {lines,truncated};
  };
  const axisHeight = Math.max(1,...points.map(point=>labelLines(point.label ?? '').lines.length))*12;
  const groups = new Map<string,number[]>();
  for (const i of ys) {
    const group=groups.get(units[i]);
    if(group)group.push(i);else groups.set(units[i],[i]);
  }
  const step = 580/Math.max(data.length,1);
  const series = Array.from(groups);
  const legend = (columns:number[]) => <div className="chart-legend">{columns.map(col=>
    <span key={col}><span style={{color:seriesColor(col)}}>●</span> {name(col)}</span>)}</div>;
  const plot=(unit:string, columns:number[], index:number)=>{
    let low = 0, high = 0;
    for (const {row} of points) for (const i of columns) {
      const v = measurement(row[i])?.value; if (v!==undefined) { low=Math.min(low,v); high=Math.max(high,v); }
    }
    const scale = Math.max(Math.abs(low),Math.abs(high),1);
    const py = (v:number)=>152-140*((v/scale-low/scale)/((high/scale-low/scale)||1));
    return <div key={unit}>
        {index>0 && legend(columns)}
        <svg viewBox={`0 ${unit?-18:0} 640 ${Math.max(185,175+axisHeight)+(unit?18:0)}`} role="img" aria-label={columns.map(name).join(', ')+' 그래프'+(unit?' · Y축 '+unit:'')} style={{width:'100%',overflow:'visible'}}>
          {unit && <g fill="currentColor" fontSize={10}>
            <text x={40} y={-3}>Y축 ({unit})</text>
            <path d="M40 12V152" stroke="currentColor"/>
          </g>}
          <path d={'M40 '+py(0)+'H620'} stroke="currentColor"/>
          {columns.map((col,k)=>{
            const color=seriesColor(col), w=step/(columns.length+1);
            let line='', move=true;
            const marks=points.map(({row,cx:p},j)=>{
              const v=measurement(row[col])?.value; if(v===undefined){ move=true;return null; }
              const y=py(v);
              if (type === 'line') {
                line+=(move?'M':'L')+p+' '+y+' ';
                move=false;
              }
              const title=<title>{titleOf(row)} · {name(col)} · {row[col]}</title>;
              return type==='line'?<circle key={j} cx={p} cy={y} r={2} fill={color}>{title}</circle>:<rect key={j} x={p-columns.length*w/2+w*k} y={Math.min(y,py(0))} width={w} height={Math.abs(py(0)-y)} fill={color}>{title}</rect>;
            });
            return <g key={col}>{type==='line'&&<path d={line} fill="none" stroke={color}/>}{marks}</g>;
          })}
          {points.map(({cx,label},i)=>{
            if (label===undefined) return null;
            const {lines,truncated}=labelLines(label);
            return <text key={i} x={cx} y={175} textAnchor="middle" fill="currentColor" fontSize={10} aria-label={label} xmlSpace="preserve">{truncated&&<title>{label}</title>}{lines.map((part,line)=><tspan key={line} x={cx} dy={line===0?0:12}>{part}</tspan>)}</text>;
          })}
        </svg>
        {points.length>0&&<div className="muted small">범위 {low} ~ {high} {unit}</div>}
    </div>;
  };
  return <ChartColumns.Provider value={{numeric,mixed,x,ys,toggle}}><div><button type="button" className="btn" aria-pressed={show} onKeyDown={event=>{if(event.key==='Enter'||event.key===' ')event.stopPropagation();}} onClick={event=>{event.stopPropagation();setShow(!show);}}>{show?'그래프 숨기기':'그래프 보기'}</button>
    <div className="chart-source" data-chart-visible={show}>{children}</div>
    {show && <div className="table-chart-controls">
      <div className="chart-toolbar">
        {!x.length || !ys.length
          ? <span className="muted small">{!x.length && !ys.length ? '열 제목에서 우클릭으로 X축, 좌클릭으로 Y축을 선택하세요.' : !x.length ? 'X축에 표시할 열을 선택하세요.' : 'Y축에 표시할 숫자 열을 선택하세요.'}</span>
          : legend(series[0][1])}
        <button type="button" className="btn chart-settings-toggle" aria-expanded={settingsOpen}
          onKeyDown={event=>{if(event.key==='Enter'||event.key===' ')event.stopPropagation();}}
          onClick={event=>{event.stopPropagation();setSettingsOpen(open=>!open);}}>
          축 설정 <span aria-hidden="true">{settingsOpen?'▴':'▾'}</span>
        </button>
      </div>
      {settingsOpen && <div className="chart-settings">
        <div className="chart-axis-selects">
          <label>X축 <Select value={x[0] ?? ''} onChange={e=>{if(e.target.value!=='')firstX(Number(e.target.value));}}><option value="" disabled>X축 열 선택</option>{heads.map((_,i)=><option key={i} value={i}>{name(i)}</option>)}</Select></label>
          <label>X축 추가 <Select value="" disabled={x.length===heads.length} onChange={e=>{if(e.target.value!=='')toggle('x',Number(e.target.value));}}><option value="" disabled>추가할 열 선택</option>{heads.map((_,i)=>!x.includes(i)&&<option key={i} value={i}>{name(i)}</option>)}</Select></label>
        </div>
        {x.length>0&&<ol className="chart-x-order" aria-label="X축 순서">{x.map((column,index)=><li key={column}>
          <span>X{index+1} · {name(column)}</span>
          <button type="button" className="btn" disabled={index===0} aria-label={`${column+1}열 X축 앞으로`} onKeyDown={event=>{if(event.key==='Enter'||event.key===' ')event.stopPropagation();}} onClick={event=>{event.stopPropagation();moveX(column,-1);}}>앞으로</button>
          <button type="button" className="btn" disabled={index===x.length-1} aria-label={`${column+1}열 X축 뒤로`} onKeyDown={event=>{if(event.key==='Enter'||event.key===' ')event.stopPropagation();}} onClick={event=>{event.stopPropagation();moveX(column,1);}}>뒤로</button>
          <button type="button" className="btn" aria-label={`${column+1}열 X축 제외`} onKeyDown={event=>{if(event.key==='Enter'||event.key===' ')event.stopPropagation();}} onClick={event=>{event.stopPropagation();toggle('x',column);}}>제외</button>
        </li>)}</ol>}
        <fieldset><legend>Y축</legend>{numeric.map(i=><label key={i}><input type="checkbox" checked={ys.includes(i)} onChange={()=>toggle('y',i)}/>{name(i)}</label>)}</fieldset>
        <label>그래프 종류 <Select value={type} onChange={e=>setType(e.target.value)}><option value="bar">막대</option><option value="line">꺾은선</option></Select></label>
      </div>}
      {x.length>0 && series.map(([unit,columns],index)=>plot(unit,columns,index))}
      {ys.length>0&&missingX>0&&<p>숫자 X축 값이 비어 있는 {missingX}개 행을 제외했습니다.</p>}
      {x.length>0&&ys.length>0&&rows.length>500&&<small>처음 500행을 표시합니다.</small>}
    </div>}
  </div></ChartColumns.Provider>;
}
