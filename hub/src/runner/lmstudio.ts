/** LM Studio's native v1 API manages memory; Pi keeps using its OpenAI-compatible endpoint. */
export interface LmModel {type:string;key:string;display_name?:string;max_context_length?:number;capabilities?:{vision?:boolean;trained_for_tool_use?:boolean};loaded_instances:{id:string;config?:{context_length?:number}}[]}
export class LmStudio {
  readonly root:string;
  private headers:Record<string,string>;
  private fetcher:typeof fetch;
  constructor(provider:{baseUrl:string;apiKey?:string;headers?:Record<string,string>},fetcher:typeof fetch=fetch) {
    this.fetcher=fetcher;
    const url=new URL(provider.baseUrl);url.pathname=url.pathname.replace(/\/v1\/?$/,'').replace(/\/$/,'');
    url.search='';url.hash='';this.root=url.href.replace(/\/$/,'');
    this.headers=localModelHeaders(provider,'legacy');
  }
  private async request(path:string,body?:unknown,timeoutMs=180_000){
    const r=await this.fetcher(this.root+'/api/v1/'+path,{method:body===undefined?'GET':'POST',headers:this.headers,
      ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(timeoutMs)});
    if(!r.ok)throw new Error(`LM Studio ${path} 실패 (${r.status}): ${(await r.text()).slice(0,1000)}`);
    return r.json();
  }
  async list(timeoutMs=180_000):Promise<LmModel[]>{
    const data=await this.request('models',undefined,timeoutMs);
    if(!Array.isArray(data.models)||data.models.some((m:any)=>typeof m.key!=='string'||!Array.isArray(m.loaded_instances)||m.loaded_instances.some((i:any)=>typeof i.id!=='string')))
      throw new Error('LM Studio 모델 목록 형식이 잘못되었습니다');
    return data.models;
  }
  async unload(id:string){await this.request('models/unload',{instance_id:id});}
  async load(model:string,context:number):Promise<string>{
    const result=await this.request('models/load',{model,context_length:context,echo_load_config:true});
    if(result.status!=='loaded'||typeof result.instance_id!=='string')throw new Error('LM Studio 모델 로드 완료를 확인하지 못했습니다');
    return result.instance_id;
  }
}

/** One runner serializes memory changes per endpoint and leases models until the native turn settles. */
export class LmModels {
  private endpoints=new Map<string,{tail:Promise<unknown>;leases:Map<string,{model:string;context:number}>}>();
  async acquire(api:LmStudio,owner:string,model:string,context:number,cancelled:()=>boolean=()=>false,report:(text:string)=>void=()=>{}) {
    let state=this.endpoints.get(api.root);
    if(!state){state={tail:Promise.resolve(),leases:new Map()};this.endpoints.set(api.root,state);}
    const current=state;
    const run=current.tail.catch(()=>{}).then(async()=>{
      const check=()=>{if(cancelled())throw new Error('모델 전환이 중단되었습니다');};check();
      if([...current.leases].some(([id,l])=>id!==owner&&(l.model!==model||l.context!==context)))throw new Error('다른 Desk 작업이 LM Studio 모델을 사용 중입니다. 완료 후 다시 보내세요');
      let rows=await api.list();check();
      const target=rows.find(m=>m.type==='llm'&&m.key===model);
      if(!target)throw new Error('선택한 모델이 LM Studio에 없습니다');
      const good=target.loaded_instances.find(i=>i.config?.context_length===context);
      // Reusing a matching instance needs no memory changes, even when other LLMs are loaded.
      const remove=good?[]:rows.filter(m=>m.type==='llm').flatMap(m=>m.loaded_instances);
      if(current.leases.size && !good)throw new Error('실행 중인 Desk 작업의 모델 상태가 바뀌었습니다. 완료 후 다시 보내세요');
      for(const instance of remove){
        check();report(`기존 모델 내리는 중: ${instance.id}`);await api.unload(instance.id);
        rows=await api.list();check();
        if(rows.some(m=>m.loaded_instances.some(i=>i.id===instance.id)))throw new Error('기존 모델이 아직 메모리에 있어 새 모델을 올리지 않았습니다');
      }
      let instance=good?.id;
      if(!instance){check();report(`모델 올리는 중: ${model}`);instance=await api.load(model,context);}
      rows=await api.list();check();
      if(!rows.some(m=>m.key===model&&m.loaded_instances.some(i=>i.id===instance&&i.config?.context_length===context)))throw new Error('선택한 모델의 실제 로드 상태와 컨텍스트 크기를 확인하지 못했습니다');
      current.leases.set(owner,{model,context});
      return {instance,release:()=>{current.leases.delete(owner);}};
    });
    current.tail=run.then(()=>{},()=>{});return run;
  }
}
export const lmModels=new LmModels();

export function localModelHeaders(provider:{apiKey?:string;headers?:Record<string,string>},mode:'legacy'|'pi') {
  const value=(v:string)=>{
    if(v.startsWith('!'))throw new Error('로컬 모델 API 인증에는 명령형 값 대신 환경 변수나 문자열을 사용하세요');
    return v.replace(/\$\$|\$!|\$\{([^}]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,(part,braced,bare)=>{
      if(part==='$$')return '$';
      if(part==='$!')return '!';
      const name=braced??bare;
      if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))return part;
      const resolved=process.env[name];
      if(!resolved)throw new Error(`로컬 모델 인증 환경 변수 ${name}가 비어 있습니다`);
      return resolved;
    });
  };
  const headers:Record<string,string>={'Content-Type':'application/json',...Object.fromEntries(Object.entries(provider.headers??{}).map(([k,v])=>[k,value(v)]))};
  if(provider.apiKey){
    const key=mode==='legacy'?process.env[provider.apiKey]:undefined;
    headers.Authorization=`Bearer ${key??value(provider.apiKey)}`;
  }
  return headers;
}
