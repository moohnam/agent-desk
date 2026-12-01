import { LmStudio } from './lmstudio.ts';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { validModelId, type CatalogModel } from '../../../shared/model-catalog.ts';
import { modelReference, type ModelName } from '../../../shared/compose.ts';

export const piHome = () => process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
/** Keep credentials and provider-specific compatibility settings on the runner only. */
export function piProvider() {
  const doc=JSON.parse(readFileSync(join(piHome(),'models.json'),'utf8'));
  const provider=doc?.providers?.lmstudio;
  if(!provider || typeof provider.baseUrl!=='string' || !Array.isArray(provider.models))
    throw new Error('pi models.json에 lmstudio provider와 모델을 등록하세요');
  const url=new URL(provider.baseUrl);
  if(!['http:','https:'].includes(url.protocol))throw new Error('LM Studio 주소는 HTTP 또는 HTTPS여야 합니다');
  return provider;
}
export function piCatalog(provider:any):CatalogModel[] {
  const seen=new Set<string>();
  return provider.models.flatMap((m:any)=>{
    const id=`lmstudio/${m.id}`;
    if(!validModelId(id) || seen.has(id))return [];
    seen.add(id);
    return [{id,label:String(m.name??m.id),efforts:m.reasoning===true?['low','medium','high']:[],...(seen.size===1?{isDefault:true}:{})}];
  });
}
// One configuration snapshot, shared by active sessions and explicit catalog refreshes.
let cached:{key:string;value?:any;flight?:Promise<any>}|undefined;
export async function availablePiProvider(refresh=false) {
  const provider=piProvider(),key=JSON.stringify(provider);
  if(cached?.key===key){
    if(cached.flight)return cached.flight;
    if(!refresh&&cached.value)return cached.value;
  }
  const entry:{key:string;value?:any;flight?:Promise<any>}={key};cached=entry;
  entry.flight=hydratePiProvider(provider).then(value=>entry.value=value).finally(()=>{entry.flight=undefined;});
  return entry.flight;
}
async function hydratePiProvider(provider:any) {
  const rows=await new LmStudio(provider).list();
  const models=rows.filter(m=>m.type==='llm').map(m=>{
    const prior=provider.models.find((p:any)=>p.id===m.key)??{};
    const context=Math.min(prior.contextWindow??32768,m.max_context_length??32768);
    return {...prior,id:m.key,name:m.display_name??m.key,contextWindow:context,maxTokens:Math.min(prior.maxTokens??4096,Math.floor(context/4)),
      reasoning:prior.reasoning===true,input:m.capabilities?.vision?['text','image']:['text'],
      cost:prior.cost??{input:0,output:0,cacheRead:0,cacheWrite:0}};
  });
  return {...provider,api:provider.api??'openai-completions',models};
}
export const readPiCatalog=async()=>piCatalog(await availablePiProvider(true));
export function selectPiModel(provider:any,choice?:ModelName):{id:string;reasoning:boolean} {
  const rows=piCatalog(provider),ref=choice && modelReference(choice);
  const selected=choice?rows.find(m=>ref && ref.engine==='pi' && m.id===ref.id):rows[0];
  if(!selected)throw new Error('선택한 LM Studio 모델이 pi 설정에 없습니다. 모델 목록을 새로고침하세요');
  const id=selected.id.slice('lmstudio/'.length);
  return {id,reasoning:provider.models.find((m:any)=>m.id===id)?.reasoning===true};
}
