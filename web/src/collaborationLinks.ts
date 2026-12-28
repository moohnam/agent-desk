import {useEffect,useState} from 'react';
import type {CollaborationLink} from '../../shared/collaboration.ts';

export async function linkRequest<T>(id='',input?:Record<string,unknown>):Promise<T>{
  const response=await fetch('/api/collaboration'+(id?'/'+encodeURIComponent(id):''),{
    method:input?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(35000),
    ...(input&&{headers:{'content-type':'application/json'},body:JSON.stringify(input)})
  });
  const data=await response.json();
  if(!response.ok)throw Object.assign(Error(data.error??'서버 연결 실패'),{status:response.status});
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
export type SharedTarget={link:CollaborationLink;project?:string;thread?:string};
export function openShared(target:SharedTarget){
  window.dispatchEvent(new CustomEvent('desk-open-collaboration',{detail:target}));
}

const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
export const invitationPrefix='#shared/';
export type Invitation={workspace:string;project:string;port:number;token:string};

export function parseInvitation(hash:string):Invitation {
  const [workspace,project,port,token,...extra]=hash.slice(invitationPrefix.length).split('/');
  if(!hash.startsWith(invitationPrefix)||extra.length||!uuid.test(workspace)||!uuid.test(project)||
    !/^\d{4,5}$/.test(port)||Number(port)<1024||Number(port)>65535||!/^[-\w]{43}$/.test(token))
    throw Error('공유 프로젝트 초대 링크를 확인하세요.');
  return {workspace,project,port:Number(port),token};
}

export function sharedInvitationUrl({workspace,project,port,token}:Invitation,origin=location.origin){
  const url=new URL('/',origin);
  if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||!['http:','https:'].includes(url.protocol))
    throw Error('로컬 Agent Desk에서 초대 링크를 복사하세요.');
  const hash=invitationPrefix+[workspace,project,port,token].join('/');
  parseInvitation(hash);
  return url.origin+'/'+hash;
}

export async function connectInvitation({workspace,project,port}:Invitation,address:string,fingerprint:string):Promise<SharedTarget>{
  const links=await linkRequest<CollaborationLink[]>();
  const saved=links.find(l=>l.workspace===workspace);
  if(saved&&(saved.address!==address||saved.fingerprint!==fingerprint||saved.port!==port))
    throw Error('등록된 서버의 주소, 포트, SSH 키를 확인하세요.');
  const link=saved?await linkRequest<CollaborationLink>(saved.id,{action:'refresh'})
    :await linkRequest<CollaborationLink>('',{workspace,address,port,fingerprint});
  if(!link.connected||link.workspace!==workspace||!link.projects.some(p=>p.id===project))
    throw Error('프로젝트에 참여할 수 없습니다. 오너의 승인 여부를 확인하세요.');
  return {link,project};
}
