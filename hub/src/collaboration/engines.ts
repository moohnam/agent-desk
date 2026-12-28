import {accessSync,constants,statSync} from 'node:fs';
import {join} from 'node:path';
import {ENGINE_EFFORTS,ENGINE_INFO} from '../../../shared/compose.ts';
import {validModelId,type CatalogModel,type ModelCatalogs} from '../../../shared/model-catalog.ts';
import {CHOICE_NAME,type CollaborationEngine,type ModelChoice,type SharedEngine} from '../../../shared/collaboration.ts';

/** The engines that can run with no tools and no personal context. Antigravity cannot turn off personal MCP servers. */
export const ENGINES:CollaborationEngine[]=['codex','claude','pi'];
export const isSharedEngine=(engine:string):engine is CollaborationEngine=>(ENGINES as string[]).includes(engine);
export const engineName=(engine:CollaborationEngine)=>ENGINE_INFO[engine].tagLabel;
export const engineBin=(engine:CollaborationEngine)=>engine==='pi'?process.env.PI_BIN||'pi':engine;
/** The model for requests that name none. Undefined: the engine's own default. */
export const defaultModel=(engine:CollaborationEngine)=>
  (engine==='codex'?process.env.DESK_CODEX_MODEL:engine==='claude'?process.env.DESK_CLAUDE_MODEL:undefined)||undefined;

export function installed(engine:CollaborationEngine){
  const bin=engineBin(engine);
  return (bin.includes('/')?[bin]:(process.env.PATH??'').split(':').filter(Boolean).map(dir=>join(dir,bin))).some(file=>{
    try{accessSync(file,constants.X_OK);return statSync(file).isFile();}catch{return false;}
  });
}
const effortsOf=(engine:CollaborationEngine,model?:CatalogModel):string[]=>model?.efforts??ENGINE_EFFORTS[engine];
const find=(models:CatalogModel[],id?:string)=>id===undefined?models.find(m=>m.isDefault):models.find(m=>m.id===id||m.aliases?.includes(id));

/** The model's own ID for a short name; anything unknown stays for `choiceProblem` to refuse. */
export const modelId=(engine:string,model:string,catalogs:ModelCatalogs)=>
  isSharedEngine(engine)?find(catalogs[engine]?.models??[],model)?.id??model:model;

/** What this computer can run a shared request with, from the desk's model lists. */
export function sharedEngines(catalogs:ModelCatalogs,engineChoice:boolean):SharedEngine[]{
  return ENGINES.map(engine=>{
    const {models=[],updatedAt,error}=catalogs[engine]??{},local=engine==='pi',name=engineName(engine);
    const picked=find(models,defaultModel(engine));
    const reason=!installed(engine)?`이 컴퓨터에 ${name}가 설치되어 있지 않습니다`
      :local&&!engineChoice?'공유 서버를 업데이트하면 쓸 수 있습니다'
      :local&&!models.length?error??(updatedAt?'등록한 로컬 모델이 없습니다':'모델 목록을 확인하고 있습니다'):undefined;
    return {engine,label:ENGINE_INFO[engine].label,available:!reason,...(reason&&{reason}),modelShared:!local,
      models:!engineChoice||reason?[]:models.map(m=>({id:m.id,label:m.label,efforts:effortsOf(engine,m),
        ...(m.defaultEffort&&{defaultEffort:m.defaultEffort}),...(m===picked&&{isDefault:true})}))};
  });
}

/**
 * Why this engine cannot run with the choice, or undefined. `verified`: also refuse a choice no
 * model list confirms yet. A waiting request is not failed for that after a restart.
 */
export function choiceProblem(engine:string,{model,effort}:ModelChoice,catalogs:ModelCatalogs,verified:boolean):string|undefined{
  if(!isSharedEngine(engine))return '이 앱에서 지원하지 않는 엔진입니다. 앱을 업데이트하거나 다른 엔진을 고르세요';
  if(model===undefined&&effort===undefined)return;
  if(model!==undefined&&!validModelId(model)||effort!==undefined&&(typeof effort!=='string'||!CHOICE_NAME.test(effort)))
    return '모델과 노력 값을 확인하세요';
  const catalog=catalogs[engine],name=engineName(engine);
  const refused=(label:string,efforts:string[])=>effort===undefined||efforts.includes(effort)?undefined
    :`${label}에서 ${effort} 노력을 쓸 수 없습니다 (${efforts.join(', ')||'노력 선택 없음'})`;
  if(!catalog?.updatedAt)return refused(name,effortsOf(engine))
    ??(verified?`${name} 모델 목록을 아직 확인하지 못했습니다. 잠시 후 다시 시도하세요`:undefined);
  const row=find(catalog.models,model??defaultModel(engine));
  if(model!==undefined&&!row)return `${name} 모델 목록에 ${model} 모델이 없습니다. 다른 모델을 고르세요`;
  return refused(row?.label??name,effortsOf(engine,row));
}
