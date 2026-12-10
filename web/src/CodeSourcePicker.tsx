import {Fragment,useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {Modal} from './Modal.tsx';
import {fuzzy} from './ColumnFinder.tsx';
import {imeKey} from './keys.ts';
import {github,githubAccountChanged} from './GithubCodeMenu.tsx';

export interface SourceChoice {kind:'pr'|'branch'|'commit'|'working'|'files';value:string;label:string}
const groupNames={pr:'PR',branch:'브랜치',commit:'커밋',working:'미커밋',files:'작업 폴더'};
const groups=['files','working','pr','branch','commit'] as const;
type Props={repo?:string;localHint?:string;local:SourceChoice[];onPick:(choice:SourceChoice)=>void;onClose:()=>void};

export function CodeSourceButton({label,onOpen,...props}:Omit<Props,'onClose'>&{label:string;onOpen?:()=>void}) {
  const [open,setOpen]=useState(false);
  return <>
    <button className="code-source-trigger" aria-label="변경 기준" aria-haspopup="dialog" onClick={()=>{onOpen?.();setOpen(true);}}>{label} ▾</button>
    {open&&<CodeSourcePicker {...props} onClose={()=>setOpen(false)}/>}
  </>;
}

export function CodeSourcePicker({repo,localHint,local,onPick,onClose}:Props) {
  const search=useRef<HTMLInputElement>(null);
  const trackPrButton=useCallback((button:HTMLButtonElement|null)=>{
    if(button)return ()=>{
      if(document.activeElement===button)search.current?.focus({preventScroll:true});
    };
  },[]);
  const [query,setQuery]=useState('');
  const [prs,setPrs]=useState<SourceChoice[]>();
  const [hint,setHint]=useState('');
  const [selected,setSelected]=useState<SourceChoice|null>();
  useEffect(()=>{
    if(!repo){setPrs(undefined);setHint('');return;}
    let controller:AbortController;
    const load=()=>{
      controller?.abort();
      const {signal}=controller=new AbortController();
      setPrs(undefined);setHint('열린 PR 확인 중…');
      return github<{items:{number:number;title:string}[]}>('prs',{repo},signal)
        .then(({items})=>{
          if(signal.aborted)return;
          setPrs(items.map(p=>({kind:'pr',value:'https://github.com/'+repo+'/pull/'+p.number,label:'#'+p.number+' · '+p.title})));
          setHint(items.length===100?'최근 갱신된 열린 PR 100개 · 다른 PR은 주소로 열 수 있습니다.':'');
        }).catch(e=>{if(!signal.aborted)setHint(e.message);});
    };
    void load();
    window.addEventListener('focus',load);
    window.addEventListener(githubAccountChanged,load);
    return ()=>{controller.abort();window.removeEventListener('focus',load);window.removeEventListener(githubAccountChanged,load);};
  },[repo]);
  const input=query.trim().normalize('NFC');
  const prefix=/^(pr|branch|commit):\s*/i.exec(input);
  const scope=prefix?.[1].toLowerCase();
  const term=input.slice(prefix?.[0].length??0);
  const results=useMemo(()=>{
    const items=[...(prs??[]),...local];
    if((!scope||scope==='pr') && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/.test(term))
      return [{kind:'pr' as const,value:term,label:term}];
    return groups.filter(group=>!scope||scope===group).flatMap(group=>items.filter(item=>item.kind===group)
      .map(item=>({item,score:fuzzy(term,item.label.normalize('NFC'))?.score??(item.kind==='commit'?fuzzy(term,item.value)?.score:undefined)}))
      .filter(entry=>entry.score!==undefined).sort((a,b)=>b.score!-a.score!).map(entry=>entry.item));
  },[prs,local,term,scope]);
  useLayoutEffect(()=>{
    if(selected===undefined && results.length)setSelected(results[0]);
    if(selected?.kind==='pr' && prs && !results.some(item=>item.kind==='pr' && item.value===selected.value))setSelected(null);
  },[prs,results,selected]);
  const at=selected ? results.findIndex(item=>item.kind===selected.kind && item.value===selected.value) : selected===undefined && results.length ? 0 : -1;
  const choose=(item:SourceChoice)=>{onPick(item);onClose();};
  useEffect(()=>{document.getElementById('code-source-option-'+at)?.scrollIntoView({block:'nearest'});},[at]);
  return createPortal(<Modal title="코드뷰에서 열기" onClose={onClose}><div className="finder">
    <input ref={search} autoFocus className="input" aria-label="비교 대상 검색" placeholder="이름·번호·PR 주소 검색 · pr: / branch: / commit:" value={query}
      onChange={e=>{setQuery(e.target.value);setSelected(undefined);}} onKeyDown={e=>{
        if(imeKey(e.nativeEvent))return;
        if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();const next=Math.max(0,Math.min(results.length-1,at+(e.key==='ArrowDown'?1:-1)));if(results[next])setSelected(results[next]);}
        if(e.key==='Enter'&&!e.repeat&&results[at]){e.preventDefault();choose(results[at]);}
      }}/>
    <div className="finder-list select-options code-source-results">
      {results.map((item,i)=><Fragment key={item.kind+item.value}>
        {results[i-1]?.kind!==item.kind&&<small>{groupNames[item.kind]}</small>}
        <button ref={item.kind==='pr'?trackPrButton:undefined} onFocus={()=>setSelected(item)} id={'code-source-option-'+i} className={i===at?'on':''} data-source={item.kind} data-value={item.value} onClick={()=>choose(item)}>{item.label}</button>
      </Fragment>)}
      {!results.length&&<p>검색 결과가 없습니다.</p>}
    </div>
    {localHint&&<p className="muted small">{localHint}</p>}
    {selected===null && <p className="muted small" role="status">목록이 갱신되었습니다. 비교 대상을 다시 선택해 주세요.</p>}
    {(!scope||scope==='pr')&&<p className="muted small">{repo?hint:'PR은 GitHub 주소를 붙여 넣어 열 수 있습니다.'}</p>}
  </div></Modal>,document.body);
}
