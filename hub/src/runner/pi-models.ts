import { LmStudio, localModelHeaders } from './lmstudio.ts';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { validModelId, type CatalogModel } from '../../../shared/model-catalog.ts';
import { modelReference, type Effort, type ModelName } from '../../../shared/compose.ts';

export const piHome = () => process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
/** Keep credentials and provider-specific compatibility settings on the runner only. */
export type PiProviderName='omlx'|'lmstudio';
export const piProviderName=(provider:any):PiProviderName=>provider.deskProvider??'lmstudio';
export function piProviderForModel(choice?:ModelName):PiProviderName|undefined {
  if(!choice)return;
  const ref=modelReference(choice),name=ref?.id.split('/')[0];
  if(ref?.engine!=='pi'||(name!=='omlx'&&name!=='lmstudio'))throw new Error('지원하지 않는 Pi 모델 공급자입니다');
  return name;
}
/** Pi's thinking level for a desk effort. */
export const piThinking=(reasoning:boolean,e?:Effort)=>!reasoning?'off':e==='low'?'low':e==='medium'||!e?'medium':'high';
export function piRegistry(provider:any) {
  const {deskProvider,...config}=provider;
  return JSON.stringify({providers:{[piProviderName(provider)]:config}});
}
export function piProvider(name?:PiProviderName) {
  const doc=JSON.parse(readFileSync(join(piHome(),'models.json'),'utf8'));
  name??=doc?.providers?.omlx?'omlx':'lmstudio';
  const provider=doc?.providers?.[name];
  if(!provider || typeof provider.baseUrl!=='string' || !Array.isArray(provider.models))
    throw new Error(`pi models.json에 ${name} provider와 모델을 등록하세요`);
  const url=new URL(provider.baseUrl);
  if(!['http:','https:'].includes(url.protocol))throw new Error('로컬 모델 주소는 HTTP 또는 HTTPS여야 합니다');
  return {...provider,deskProvider:name};
}
export function piCatalog(provider:any):CatalogModel[] {
  const seen=new Set<string>();
  return provider.models.flatMap((m:any)=>{
    const id=`${piProviderName(provider)}/${m.id}`;
    if(!validModelId(id) || seen.has(id))return [];
    seen.add(id);
    return [{id,label:String(m.name??m.id),efforts:m.reasoning===true?['low','medium','high']:[],...(seen.size===1?{isDefault:true}:{})}];
  });
}
// One configuration snapshot, shared by active sessions and explicit catalog refreshes.
const caches=new Map<PiProviderName,{key:string;value?:any;flight?:Promise<any>}>();
export async function availablePiProvider(refresh=false,name?:PiProviderName) {
  const provider=piProvider(name),key=JSON.stringify(provider),cached=caches.get(piProviderName(provider));
  if(cached?.key===key){
    if(cached.flight)return cached.flight;
    if(!refresh&&cached.value)return cached.value;
  }
  const entry:{key:string;value?:any;flight?:Promise<any>}={key};caches.set(piProviderName(provider),entry);
  entry.flight=hydratePiProvider(provider).then(value=>entry.value=value).finally(()=>{entry.flight=undefined;});
  return entry.flight;
}
async function hydratePiProvider(provider:any) {
  if(piProviderName(provider)==='omlx')return hydrateOmlx(provider);
  const rows=await new LmStudio(provider).list(10_000);
  const models=rows.filter(m=>m.type==='llm').map(m=>{
    const prior=provider.models.find((p:any)=>p.id===m.key)??{};
    const context=Math.min(prior.contextWindow??32768,m.max_context_length??32768);
    return {...prior,id:m.key,name:m.display_name??m.key,contextWindow:context,maxTokens:Math.min(prior.maxTokens??4096,Math.floor(context/4)),
      reasoning:prior.reasoning===true,input:m.capabilities?.vision?['text','image']:['text'],
      cost:prior.cost??{input:0,output:0,cacheRead:0,cacheWrite:0}};
  });
  return {...provider,api:provider.api??'openai-completions',models};
}
export async function readPiCatalog() {
  const doc=JSON.parse(readFileSync(join(piHome(),'models.json'),'utf8'));
  const names=(['omlx','lmstudio'] as const).filter(name=>doc?.providers?.[name]);
  if(!names.length)throw new Error('pi models.json에 omlx 또는 lmstudio provider를 등록하세요');
  const results=await Promise.allSettled(names.map(name=>availablePiProvider(true,name)));
  const catalogs=results.flatMap(r=>r.status==='fulfilled'?piCatalog(r.value):[]);
  if(!catalogs.length){const error=results.find(r=>r.status==='rejected');if(error?.status==='rejected')throw error.reason;}
  return catalogs.map(({isDefault,...row},i)=>({...row,...(i===0?{isDefault:true}:{})}));
}
export function selectPiModel(provider:any,choice?:ModelName):{id:string;reasoning:boolean} {
  const rows=piCatalog(provider),ref=choice && modelReference(choice);
  const selected=choice?rows.find(m=>ref && ref.engine==='pi' && m.id===ref.id):rows[0];
  if(!selected)throw new Error('선택한 로컬 모델이 pi 설정 또는 서버 목록에 없습니다. 모델 목록을 새로고침하세요');
  const id=selected.id.slice(piProviderName(provider).length+1);
  return {id,reasoning:provider.models.find((m:any)=>m.id===id)?.reasoning===true};
}

/** oMLX owns loading/eviction; discovery cannot infer a model's chat capabilities. */
async function hydrateOmlx(provider:any) {
  const url=new URL(provider.baseUrl);url.pathname=url.pathname.replace(/\/$/,'')+'/models';url.search='';url.hash='';
  const response=await fetch(url.href,{headers:localModelHeaders(provider,'pi'),signal:AbortSignal.timeout(10_000)});
  if(!response.ok)throw new Error(`oMLX 모델 목록 조회 실패 (${response.status})`);
  const data=await response.json();
  if(!Array.isArray(data.data)||data.data.some((m:any)=>!m||typeof m.id!=='string'))throw new Error('oMLX 모델 목록 형식이 잘못되었습니다');
  const ids=new Set(data.data.map((m:any)=>m.id));
  const models=provider.models.filter((m:any)=>m&&typeof m.id==='string'&&ids.has(m.id)).map((m:any)=>{
    if(!Number.isSafeInteger(m.contextWindow)||m.contextWindow<=0||!Number.isSafeInteger(m.maxTokens)||m.maxTokens<=0||m.maxTokens>m.contextWindow)
      throw new Error(`oMLX 모델 ${m.id}의 contextWindow와 maxTokens를 확인하세요`);
    return {...m,reasoning:m.reasoning===true,input:m.input??['text'],cost:m.cost??{input:0,output:0,cacheRead:0,cacheWrite:0}};
  });
  return {...provider,api:provider.api??'openai-completions',models};
}
