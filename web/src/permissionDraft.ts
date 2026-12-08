import type {PermissionRule} from '../../shared/permissions.ts';
/** Rebase only the user's edits. Never overwrite unrelated changes from another screen. */
export function mergePermissionDraft(base:PermissionRule[],local:PermissionRule[],remote:PermissionRule[],prefer:'local'|'remote'='remote') {
 const b=new Map(base.map(r=>[r.id,r])),l=new Map(local.map(r=>[r.id,r])),r=new Map(remote.map(r=>[r.id,r]));
 const conflicts:string[]=[];const items:PermissionRule[]=[];
 const same=(a:PermissionRule|undefined,b:PermissionRule|undefined)=>JSON.stringify(a)===JSON.stringify(b);
 for(const id of new Set([...b.keys(),...l.keys(),...r.keys()])){
  const before=b.get(id),mine=l.get(id),latest=r.get(id);let next=latest;
  if(!same(mine,before)){
   if(!same(latest,before)&&!same(mine,latest)){conflicts.push(id);next=prefer==='local'?mine:latest;}
   else next=mine;
  }
  if(next)items.push(next);
 }
 return {items,conflicts};
}
