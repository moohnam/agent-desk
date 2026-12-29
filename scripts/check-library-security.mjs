#!/usr/bin/env node
// Compares the locked npm and Rust versions with the public vulnerability database (OSV):
//   node scripts/check-library-security.mjs [git ref, origin/main by default]
// Only package names and versions are sent. Exit code: 0 nothing known, 1 something to look at, 2 the check failed.
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

const API='https://api.osv.dev/v1/',LIMIT_MS=50_000,BATCH=400,PARALLEL=8;
const CRATES_IO=['registry+https://github.com/rust-lang/crates.io-index','sparse+https://index.crates.io/'];

export function npmPackages(lock){
  return Object.entries(JSON.parse(lock).packages).filter(([path,p])=>path.includes('node_modules/')&&p.version&&!p.link)
    .map(([path,p])=>({ecosystem:'npm',name:p.name??path.split('node_modules/').pop(),version:p.version,dev:!!p.dev}));
}
export function rustPackages(lock){
  return lock.split('[[package]]').slice(1).flatMap(entry=>{
    const field=key=>entry.match(new RegExp(`^${key} = "([^"]+)"$`,'m'))?.[1],name=field('name'),version=field('version'),source=field('source');
    // Our own crate has no source. The database only knows crates.io, so anything from elsewhere would go unchecked.
    if(!/^source\b/m.test(entry))return [];
    if(!name||!version||!CRATES_IO.includes(source))throw Error(`crates.io에서 받지 않아 확인할 수 없는 Rust 패키지가 있습니다: ${name??'이름 없음'}`);
    return [{ecosystem:'crates.io',name,version,dev:false}];
  });
}

/** Known problems of `packages`, one per problem and version. Throws unless the database answered for every package. */
export async function check(packages,request=fetch,limitMs=LIMIT_MS){
  const signal=AbortSignal.timeout(limitMs);
  const get=async(path,body)=>{
    const response=await request(API+path,{signal,...(body&&{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})});
    if(!response.ok)throw Error(`취약점 자료가 ${response.status}로 답했습니다: ${path}`);
    return response.json();
  };
  const unique=new Map();
  for(const p of packages){
    const key=[p.ecosystem,p.name,p.version].join(' '),known=unique.get(key);
    if(!known)unique.set(key,{...p});else known.dev&&=p.dev;
  }
  const all=[...unique.values()],batches=[];
  for(let i=0;i<all.length;i+=BATCH)batches.push(all.slice(i,i+BATCH));
  const found=[];
  await Promise.all(batches.map(async batch=>{
    const {results,next_page_token}=await get('querybatch',{queries:batch.map(p=>({package:{ecosystem:p.ecosystem,name:p.name},version:p.version}))});
    if(!Array.isArray(results)||results.length!==batch.length)throw Error(`${batch.length}개를 물었는데 답이 ${results?.length??0}개입니다`);
    if(next_page_token)throw Error('답이 여러 쪽으로 나뉘어 일부만 왔습니다');
    results.forEach((result,i)=>{
      // An empty object is "nothing known"; anything else unexpected must not read as that.
      if(result?.next_page_token)throw Error(`${batch[i].name}의 답이 여러 쪽으로 나뉘어 일부만 왔습니다`);
      const empty=result&&typeof result==='object'&&!Array.isArray(result)&&!Object.keys(result).length;
      if(!empty&&!Array.isArray(result?.vulns))throw Error(`${batch[i].name}의 답을 읽을 수 없습니다`);
      for(const {id} of result.vulns??[])found.push({p:batch[i],id});
    });
  }));
  const ids=[...new Set(found.map(f=>f.id))],details=new Map();
  await Promise.all(Array.from({length:PARALLEL},async()=>{
    for(let id;(id=ids.pop())!==undefined;){
      const detail=await get('vulns/'+encodeURIComponent(id));
      if(detail?.id!==id)throw Error(`${id}의 내용을 읽을 수 없습니다`);
      details.set(id,detail);
    }
  }));
  // The same problem is listed under several names (GHSA, CVE, RUSTSEC), each naming the others as aliases.
  const groups=[];
  for(const {p,id} of found){
    const detail=details.get(id);
    if(detail.withdrawn)continue;
    const names=new Set([id,...detail.aliases??[]]);
    const same=groups.filter(g=>g.p===p&&[...names].some(name=>g.names.has(name)));
    const group={p,names,details:[detail]};
    for(const g of same){for(const name of g.names)names.add(name);group.details.unshift(...g.details);groups.splice(groups.indexOf(g),1);}
    groups.push(group);
  }
  return {checked:all.length,problems:groups.map(({p,details})=>{
    const affected=details.flatMap(d=>(d.affected??[]).filter(a=>a.package?.name===p.name&&a.package?.ecosystem===p.ecosystem));
    const kinds=affected.map(a=>a.database_specific?.informational);
    return {...p,ids:details.map(d=>d.id),
      // "Unsound" is a fault in the code; these two only say that nobody looks after it, or something about it.
      notice:kinds.length>0&&kinds.every(kind=>kind==='unmaintained'||kind==='notice'),
      severity:details.map(d=>d.database_specific?.severity).find(Boolean)??kinds.find(Boolean)??'',
      fixed:[...new Set(affected.flatMap(a=>a.ranges??[]).flatMap(r=>r.events??[]).map(e=>e.fixed).filter(Boolean))],
      summary:details.map(d=>d.summary).find(Boolean)??''};
  }).sort((a,b)=>a.ecosystem.localeCompare(b.ecosystem)||a.name.localeCompare(b.name))};
}

export function report({checked,problems}){
  const line=p=>`- ${p.ecosystem} ${p.name} ${p.version}${p.dev?' (개발용)':''} → ${p.fixed.length?`고친 버전 ${p.fixed.join(', ')}`:'고친 버전 없음'}${p.severity?` [${p.severity}]`:''} ${p.ids.join(' = ')}\n  ${p.summary}`;
  const vulnerable=problems.filter(p=>!p.notice),notices=problems.filter(p=>p.notice);
  return [`라이브러리 ${checked}개를 확인했습니다.`,
    '',`취약점 ${vulnerable.length}건`,...vulnerable.map(line),
    '',`관리 중단 등 알림 ${notices.length}건`,...notices.map(line)].join('\n');
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const ref=process.argv[2]??'origin/main';
    if(ref.startsWith('-'))throw Error('git ref는 -로 시작할 수 없습니다');
    const show=file=>execFileSync('git',['show','--end-of-options',`${ref}:${file}`],{encoding:'utf8',maxBuffer:64e6});
    const npm=npmPackages(show('package-lock.json')),rust=rustPackages(show('desktop/src-tauri/Cargo.lock'));
    if(!npm.length||!rust.length)throw Error('잠금 파일에서 라이브러리를 찾지 못했습니다');
    console.log(`${ref} ${execFileSync('git',['rev-parse','--verify','--short','--end-of-options',ref],{encoding:'utf8'}).trim()}`);
    const result=await check([...npm,...rust]);
    console.log(report(result));
    process.exitCode=result.problems.length?1:0;
  }catch(error){console.error(`확인하지 못했습니다. 문제가 없다는 뜻이 아닙니다: ${error.message}`);process.exitCode=2;}
}
