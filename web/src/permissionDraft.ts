import {canonicalInput,type PermissionRule} from '../../shared/permissions.ts';
/**
 * Whether the latest rules show for certain that a save whose answer never came was made. `approving`: it was also to
 * allow a request, which only a rule added by it can tell. The hub keeps a digest in place of an input, so an input
 * entered into a rule that was there before may be anybody's.
 */
export function savedAlready(base:PermissionRule[],local:PermissionRule[],latest:PermissionRule[],approving=false) {
 const text=(rule?:PermissionRule)=>rule&&canonicalInput(JSON.parse(JSON.stringify(rule)));
 const find=(rules:PermissionRule[],id:string)=>rules.find(r=>r.id===id);
 const changed=[...new Set([...base,...local].map(r=>r.id))].filter(id=>text(find(base,id))!==text(find(local,id)));
 return changed.some(id=>!approving||!find(base,id))&&changed.every(id=>{
  const before=find(base,id),mine=find(local,id),now=find(latest,id);
  if(!mine||!now)return !mine&&!now;
  if(!Object.hasOwn(mine,'input'))return text(mine)===text(now);
  const {input,...rest}=mine,{inputDigest,...kept}=now;
  return !before&&text(rest)===text(kept);
 });
}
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
