import {createHash} from 'node:crypto';
import {lstatSync,mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {catalogModelName,type Effort} from '../../../shared/compose.ts';
import type {ModelChoice} from '../../../shared/collaboration.ts';
import {removeFolder} from '../remove-folder.ts';
import {LmStudio} from '../runner/lmstudio.ts';
import {availablePiProvider,piProviderForModel,piProviderName,piRegistry,piThinking,selectPiModel} from '../runner/pi-models.ts';

const ISOLATION=['--offline','--no-tools','--no-extensions','--no-mcp','--no-skills','--no-prompt-templates','--no-themes',
  '--no-context-files','--no-approve','--system-prompt','직접 실행할 수 있는 도구는 없습니다. 입력의 안내를 따르세요.'];

/**
 * Pi tells the model its folder, and the desk's data folder can hold the user's name. Pi also resumes a
 * session only in the folder it started in, so the path stays the same for each connection.
 */
function neutralFolder(cwd:string){
  const dir='/tmp/desk-shared-'+createHash('sha256').update(cwd).digest('hex').slice(0,16);
  mkdirSync(dir,{recursive:true,mode:0o700});
  const at=lstatSync(dir);
  // Others on this computer can write to /tmp.
  if(!at.isDirectory()||at.uid!==process.getuid!()||at.mode&0o022)throw Error(`다른 사용자가 바꿀 수 있는 폴더입니다: ${dir}`);
  return dir;
}

async function provider(model?:string){
  const choice=model===undefined?undefined:catalogModelName('pi',model),name=piProviderForModel(choice);
  let found=await availablePiProvider(false,name);
  // A newly selected model may not have been present in the last snapshot.
  if(choice&&!found.models.some((m:any)=>`${piProviderName(found)}/${m.id}`===model))found=await availablePiProvider(true,name);
  const {id}=selectPiModel(found,choice),row={...found.models.find((m:any)=>m.id===id)};
  if(piProviderName(found)==='lmstudio'){
    // Loading a model can push out the one a desk task is using, and that runs in another process.
    // Requests name the model by `id`, and LM Studio may load another copy for a name that is not loaded.
    const loaded=(await new LmStudio(found).list(10_000)).find(m=>m.key===id)?.loaded_instances??[],used=loaded.find(i=>i.id===id);
    if(!used)throw Error(loaded.length?`LM Studio에 ${id} 모델이 다른 이름(${loaded.map(i=>i.id).join(', ')})으로 올라와 있습니다. ${id} 이름으로 다시 올려 주세요`
      :`LM Studio에서 ${id} 모델을 먼저 올려 주세요. 공유 요청은 모델을 직접 올리거나 내리지 않습니다`);
    row.contextWindow=Math.min(row.contextWindow,used.config?.context_length??row.contextWindow);
    row.maxTokens=Math.min(row.maxTokens,Math.floor(row.contextWindow/4));
  }
  return {...found,models:[row]};
}

/** A Pi run with its own settings: only the chosen model and what its server needs to sign in. */
export async function piRun(cwd:string,native:string|undefined,{model,effort}:ModelChoice,env:NodeJS.ProcessEnv){
  const found=await provider(model),[row]=found.models,folder=neutralFolder(cwd);
  const sessions=join(dirname(cwd),'pi');
  mkdirSync(sessions,{recursive:true,mode:0o700});
  const home=mkdtempSync(join(tmpdir(),'desk-pi-'));
  writeFileSync(join(home,'models.json'),piRegistry(found),{mode:0o600});
  writeFileSync(join(home,'settings.json'),JSON.stringify({httpIdleTimeoutMs:15*60_000,retry:{enabled:false}}),{mode:0o600});
  const isolated:NodeJS.ProcessEnv={...env,HOME:home,PI_CODING_AGENT_DIR:home};
  // Login values may name environment variables.
  for(const value of [found.apiKey,...Object.values(found.headers??{})]){
    if(typeof value!=='string')continue;
    for(const name of [value,...[...value.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map(m=>m[1])])
      if(process.env[name])isolated[name]=process.env[name];
  }
  return {env:isolated,cwd:folder,cleanup:()=>removeFolder(home),
    args:['-p','--mode','json',...ISOLATION,'--agent-dir',home,'--session-dir',sessions,'--provider',piProviderName(found),'--model',row.id,
      '--thinking',piThinking(row.reasoning,effort as Effort|undefined),...(native?['--session',native]:[])]};
}
