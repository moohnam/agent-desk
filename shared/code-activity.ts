/** Minimal mutation evidence; no command bodies, patches or credentials cross this contract. */
export interface CodeFact {
  kind:'edit'|'commit'|'pr'|'unknown'|'read'|'running';
  cwd:string;
  observed?:{root:string;repo?:string;checkout:string};
  locations?:{root:string;repo?:string;checkout:string}[];
  paths?:string[];
  commit?:string;
  pr?:string;
}
export interface CodeReceipt {version:1;epoch:string;seq:number;operation:string;fact:CodeFact}
export interface CodeResultEvidence {commits?:string[];prs?:string[]}
export interface CodeOpeningPlan {
  version:1;revision:string;mode:'folder'|'working'|'commit'|'pr'|'unavailable'|'ambiguous';
  handle?:string;worktree?:string;commit?:string;pr?:string;paths?:string[];
  prRepositories?:string[];
  /** The notice says what could not be confirmed; shown, not only on hover. */ estimated?:boolean;partial?:boolean;
  notice?:string;reason?:string;evidence?:'native'|'reported';
  choices?:{id:string;label:string}[];
}
export function validCodeFact(v:unknown):v is CodeFact {
 if(!v||typeof v!=='object')return false;
 const f=v as CodeFact;
 return ['edit','commit','pr','unknown','read','running'].includes(f.kind)&&typeof f.cwd==='string'&&f.cwd.length<=4096&&f.cwd.startsWith('/')&&!f.cwd.includes('\0')
  &&(f.observed===undefined||!!f.observed&&typeof f.observed==='object'&&typeof f.observed.root==='string'&&f.observed.root.length<=4096&&typeof f.observed.checkout==='string'&&f.observed.checkout.length<=8192&&(f.observed.repo===undefined||typeof f.observed.repo==='string'&&f.observed.repo.length<=8192))
  &&(f.locations===undefined||Array.isArray(f.locations)&&f.locations.length<=32&&f.locations.every(location=>validCodeFact({kind:'read',cwd:f.cwd,observed:location})))
  &&(f.paths===undefined||Array.isArray(f.paths)&&f.paths.length<=1000&&f.paths.every(p=>typeof p==='string'&&p.length>0&&p.length<=4096&&!p.includes('\0'))&&JSON.stringify(f.paths).length<=262144)
  &&(f.commit===undefined||typeof f.commit==='string'&&/^[0-9a-f]{7,64}$/.test(f.commit))
  &&(f.pr===undefined||typeof f.pr==='string'&&f.pr.length<=4096&&/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(f.pr));
}
export function validCodeReceipt(v:unknown):v is CodeReceipt {
 if(!v||typeof v!=='object')return false;const r=v as CodeReceipt;
 return r.version===1&&typeof r.epoch==='string'&&/^[\w-]{1,100}$/.test(r.epoch)&&Number.isSafeInteger(r.seq)&&r.seq>0
 &&typeof r.operation==='string'&&r.operation.length>0&&r.operation.length<=1024&&validCodeFact(r.fact);
}
