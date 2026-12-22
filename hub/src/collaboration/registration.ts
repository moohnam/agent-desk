import {mkdirSync,realpathSync,rmdirSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {HttpError} from '../errors.ts';
import {field,type Collaboration} from './service.ts';
import {projectRoot} from './source.ts';

export interface Registration {
  admin:string;
  ownerName:string;
  home:string;
  data:string;
}

export function registerProject(service:Collaboration,config:Registration|undefined,actor:string,
  input:{name:string;path:string;create:boolean}){
  if(!config||actor!==config.admin)throw new HttpError(403,'서버 관리자만 프로젝트를 등록할 수 있습니다');
  const name=field(input.name),path=field(input.path,1024).replace(/^~\//,'');
  if(input.path.trim()!==input.path||typeof input.create!=='boolean'||path.split('/').some(part=>!part||part.startsWith('.')||/[\\:,]/.test(part)))
    throw new HttpError(400,'홈 아래의 숨김 폴더가 아닌 상대 경로를 입력하세요');
  const home=realpathSync(config.home),dir=join(home,path),data=realpathSync(config.data);
  if(home==='/'||dir===data||dir.startsWith(data+'/')||data.startsWith(dir+'/'))
    throw new HttpError(400,'서버 데이터와 프로젝트 경로를 분리하세요');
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
