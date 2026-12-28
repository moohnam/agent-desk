import {mkdirSync,realpathSync,rmdirSync} from 'node:fs';
import {join,dirname,basename} from 'node:path';
import {HttpError} from '../errors.ts';
import {field,type Actor,type Collaboration} from './service.ts';
import type {TurnInput} from '../../../shared/collaboration.ts';
import {atomic} from './queue.ts';
import {projectRoot} from './source.ts';

export interface Registration {
  admin:string;
  ownerName:string;
  home:string;
  data:string;
}

function projectDirectory(config:Registration,value:string){
  const path=field(value,1024).replace(/^~\//,'');
  if(value.trim()!==value||path.split('/').some(part=>!part||part.startsWith('.')||/[\\:,]/.test(part)))
    throw new HttpError(400,'홈 아래의 숨김 폴더가 아닌 상대 경로를 입력하세요');
  const home=realpathSync(config.home),dir=join(home,path),data=realpathSync(config.data);
  if(home==='/'||dir===data||dir.startsWith(data+'/')||data.startsWith(dir+'/'))
    throw new HttpError(400,'서버 데이터와 프로젝트 경로를 분리하세요');
  return dir;
}

export function registerProject(service:Collaboration,config:Registration|undefined,actor:string,
  input:{name:string;path:string;create:boolean}){
  if(!config||actor!==config.admin)throw new HttpError(403,'서버 관리자만 프로젝트를 등록할 수 있습니다');
  if(typeof input.create!=='boolean')throw new HttpError(400,'폴더 생성 여부를 확인하세요');
  const name=field(input.name),dir=projectDirectory(config,input.path);
  for(const row of service.db.prepare('SELECT root FROM projects').all()){
    const root=String(row.root);
    if(dir===root||dir.startsWith(root+'/')||root.startsWith(dir+'/'))
      throw new HttpError(409,'이미 등록된 프로젝트와 경로가 겹칩니다');
  }
  let created=false;
  try{
    projectRoot(dirname(dir));
    if(input.create){mkdirSync(dir,{mode:0o700});created=true;}
    return service.create(name,dir,actor,config.ownerName);
  }catch(error){
    if(created)try{rmdirSync(dir);}catch{/* Never remove files created by another process. */}
    if(error instanceof HttpError)throw error;
    throw new HttpError(400,'경로와 접근 권한을 확인하세요. 새 폴더의 상위 폴더는 존재해야 합니다');
  }
}

type StartProjectInput=Pick<TurnInput,'key'|'engine'|'text'|'model'|'effort'>&{path:string};

export function startProject(service:Collaboration,config:Registration|undefined,actor:Actor,
  {path,key,engine,text,model,effort}:StartProjectInput){
  if(!config)throw new HttpError(403,'서버의 프로젝트 등록 설정이 필요합니다');
  const dir=projectDirectory(config,path);
  const db=service.db;
  return atomic(db,()=>{
    const existing=db.prepare('SELECT id,name FROM projects WHERE root=?').get(dir);
    // The same answer after the same reads for both, so it does not tell that others have a project there.
    const member=db.prepare('SELECT 1 FROM members WHERE project=? AND user=? AND role IS NOT NULL').get(existing?String(existing.id):'',actor.id);
    if(existing?!member:actor.id!==config.admin)
      throw new HttpError(403,'이 폴더에서는 시작할 수 없습니다. 이미 있는 프로젝트이면 멤버여야 하고, 새 폴더는 서버 관리자만 등록할 수 있습니다');
    const name=existing?String(existing.name):field(basename(dir));
    const id=existing?String(existing.id):registerProject(service,config,actor.id,{name,path,create:false});
    if(existing){
      try{projectRoot(dir);}catch{throw new HttpError(400,'프로젝트 경로와 접근 권한을 확인하세요');}
    }
    const prior=db.prepare('SELECT thread,device FROM turns WHERE project=? AND author=? AND request_key=?')
      .get(id,actor.id,field(key));
    if(prior&&prior.device!==actor.device)throw new HttpError(409,'다른 기기에서 제출한 요청입니다');
    const thread=prior?String(prior.thread):existing?service.fork(actor,id,'새 대화'):
      String(db.prepare('SELECT id FROM threads WHERE project=?').get(id)!.id);
    const sent=service.submit(actor,id,{thread,key,engine,text,model,effort});
    // The sender compares the model and effort: an earlier server ignores them. Sent again, it may be a request
    // that is already here, or that was cancelled since.
    return {id,name,thread,model:sent.model,effort:sent.effort,seq:sent.seq,state:sent.state,...('existing' in sent&&{existing:true})};
  });
}
