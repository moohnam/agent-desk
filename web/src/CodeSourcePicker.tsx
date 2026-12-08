import {useEffect,useMemo,useState} from 'react';
import {createPortal} from 'react-dom';
import {Modal} from './Modal.tsx';
import {fuzzy} from './ColumnFinder.tsx';
import {imeKey} from './keys.ts';
import {github} from './GithubCodeMenu.tsx';

export interface SourceChoice {kind:'pr'|'branch'|'commit'|'working';value:string;label:string}
const groupNames={pr:'PR',branch:'브랜치',commit:'커밋',working:'작업 폴더'};
const groups=['pr','branch','commit','working'] as const;
type Props={repo?:string;local:SourceChoice[];onPick:(choice:SourceChoice)=>void;onClose:()=>void};

export function CodeSourcePicker({repo,local,onPick,onClose}:Props) {
  const [query,setQuery]=useState('');
  const [prs,setPrs]=useState<SourceChoice[]>([]);
  const [hint,setHint]=useState('');
  const [index,setIndex]=useState(0);
  useEffect(()=>{
    if(!repo)return;
    let controller:AbortController;
    const load=()=>{
      controller?.abort();
      const {signal}=controller=new AbortController();
      setPrs([]);setHint('열린 PR 확인 중…');
      return github<{items:{number:number;title:string}[]}>('prs',{repo},signal)
        .then(({items})=>{
          if(signal.aborted)return;
          setPrs(items.map(p=>({kind:'pr',value:'https://github.com/'+repo+'/pull/'+p.number,label:'#'+p.number+' · '+p.title})));
          setHint(items.length===100?'최근 갱신된 열린 PR 100개 · 다른 PR은 주소로 열 수 있습니다.':'');
        }).catch(e=>{if(!signal.aborted)setHint(e.message);});
    };
    void load();
    window.addEventListener('focus',load);
    return ()=>{controller.abort();window.removeEventListener('focus',load);};
  },[repo]);
  const input=query.trim().normalize('NFC');
  const prefix=/^(pr|branch|commit):\s*/i.exec(input);
  const scope=prefix?.[1].toLowerCase();
  const term=input.slice(prefix?.[0].length??0);
  const results=useMemo(()=>{
    const items=[...prs,...local];
    if((!scope||scope==='pr') && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/.test(term))
      return [{kind:'pr' as const,value:term,label:term}];
    return groups.filter(group=>!scope||scope===group).flatMap(group=>items.filter(item=>item.kind===group)
      .map(item=>({item,score:fuzzy(term,item.label.normalize('NFC'))?.score??(item.kind==='commit'?fuzzy(term,item.value)?.score:undefined)}))
      .filter(entry=>entry.score!==undefined).sort((a,b)=>b.score!-a.score!).map(entry=>entry.item));
  },[prs,local,term,scope]);
  const at=Math.min(index,results.length-1);
  const choose=(item:SourceChoice)=>{onPick(item);onClose();};
  useEffect(()=>{document.getElementById('code-source-option-'+at)?.scrollIntoView({block:'nearest'});},[at]);
  return createPortal(<Modal title="비교 대상 선택" onClose={onClose}><div className="finder">
    <input autoFocus className="input" aria-label="비교 대상 검색" placeholder="이름·번호·PR 주소 검색 · pr: / branch: / commit:" value={query}
      onChange={e=>{setQuery(e.target.value);setIndex(0);}} onKeyDown={e=>{
        if(imeKey(e.nativeEvent))return;
        if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();setIndex(Math.max(0,Math.min(results.length-1,at+(e.key==='ArrowDown'?1:-1))));}
        if(e.key==='Enter'&&!e.repeat&&results[at]){e.preventDefault();choose(results[at]);}
      }}/>
    <div className="finder-list code-source-results">
      {results.map((item,i)=><div key={item.kind+item.value}>
        {results[i-1]?.kind!==item.kind&&<small>{groupNames[item.kind]}</small>}
        <button id={'code-source-option-'+i} className={i===at?'on':''} data-source={item.kind} data-value={item.value} onClick={()=>choose(item)}>{item.label}</button>
      </div>)}
      {!results.length&&<p>검색 결과가 없습니다.</p>}
    </div>
    {(!scope||scope==='pr')&&<p className="muted small">{repo?hint:'PR은 GitHub 주소를 붙여 넣어 열 수 있습니다.'}</p>}
  </div></Modal>,document.body);
}
