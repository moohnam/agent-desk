import {useEffect,useState} from 'react';
import type {CollaborationLink} from '../../shared/collaboration.ts';

export async function linkRequest<T>(id='',input?:Record<string,unknown>):Promise<T>{
  const response=await fetch('/api/collaboration'+(id?'/'+encodeURIComponent(id):''),{
    method:input?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(35000),
    ...(input&&{headers:{'content-type':'application/json'},body:JSON.stringify(input)})
  });
  const data=await response.json();
  if(!response.ok)throw Error(data.error??'서버 연결 실패');
  return data;
}
export const linksChanged=()=>window.dispatchEvent(new Event('desk-collaboration-links'));
export function useLinks(active:boolean){
  const [links,setLinks]=useState<CollaborationLink[]>([]);
  useEffect(()=>{
    if(!active)return;
    let generation=0;
    const load=()=>{
      const current=++generation;
      void linkRequest<CollaborationLink[]>().then(items=>{
        if(current===generation&&Array.isArray(items))
          setLinks(old=>JSON.stringify(old)===JSON.stringify(items)?old:items);
      }).catch(()=>{if(current===generation)setLinks([]);});
    };
    load();
    const timer=setInterval(load,5000);
    window.addEventListener('desk-collaboration-links',load);
    return ()=>{generation++;clearInterval(timer);window.removeEventListener('desk-collaboration-links',load);};
  },[active]);
  return active?links:[];
}
export type SharedTarget={link:CollaborationLink;project?:string;create?:boolean};
export function openShared(target:SharedTarget){
  window.dispatchEvent(new CustomEvent('desk-open-collaboration',{detail:target}));
}
