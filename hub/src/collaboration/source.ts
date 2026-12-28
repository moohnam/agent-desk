import {randomUUID,createHash} from 'node:crypto';
import {readdirSync,realpathSync,statSync,lstatSync,openSync,readFileSync,constants,closeSync,fstatSync,writeFileSync,renameSync,unlinkSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {HttpError} from '../errors.ts';

const limit=256*1024;
const LINK='링크는 열 수 없습니다';
/** What stands in the way of a path, said without where a link leads. */
function reason(error:unknown):never{
  const code=(error as NodeJS.ErrnoException)?.code;
  if(code==='ENOENT'||code==='ENOTDIR')throw new HttpError(404,'폴더가 없습니다. 지워졌거나 이름이 바뀌었을 수 있습니다');
  if(code==='ELOOP')throw new HttpError(403,LINK);
  if(code==='EACCES'||code==='EPERM')throw new HttpError(403,'서버에 이 파일이나 폴더를 읽을 권한이 없습니다');
  throw error;
}
/** The folder itself, reached without a link. */
function plain(dir:string){
  let real:string;
  try{real=realpathSync(dir);}catch(e){return reason(e);}
  if(real!==dir)throw new HttpError(403,LINK);
}
export function projectRoot(path:string) {
  const root=realpathSync(path);
  if(root==='/'||!statSync(root).isDirectory()||root!==resolve(path)||/[:,\n]/.test(root))
    throw new HttpError(400,'전용 프로젝트 디렉터리를 지정하세요');
  return root;
}
const valid=(s:string)=>!!s&&!s.startsWith('.')&&!/[\x00-\x1f\\]/.test(s);
// Only enumerate the current folder. Command snapshots still use the bounded recursive list.
export function directoryPage(root:string,folder='',after=''){
  if(typeof folder!=='string'||folder.length>1024||(folder&& !folder.split('/').every(valid))||
    typeof after!=='string'||after.length>1024)throw new HttpError(400,'폴더 경로와 페이지를 확인하세요');
  const dir=join(projectRoot(root),folder);
  plain(dir);
  let found;
  try{found=readdirSync(dir,{withFileTypes:true});}catch(e){return reason(e);}
  const items=found
    .filter(item=>item.name>after&&valid(item.name)&&(item.isDirectory()||item.isFile()))
    .map(item=>({name:item.name,directory:item.isDirectory()}))
    .sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  return {items:items.slice(0,100),next:items.length>100?items[99].name:null};
}

export function files(root:string){
  const result:string[]=[];
  function walk(prefix:string){
    for(const item of readdirSync(join(root,prefix),{withFileTypes:true})){
      if(!valid(item.name))continue;
      const path=join(prefix,item.name);
      if(item.isDirectory())walk(path);
      if(item.isFile())result.push(path);
      if(result.length>10000)throw new HttpError(413,'파일이 너무 많습니다');
    }
  }
  projectRoot(root);
  walk('');return result.sort();
}
// Only this service can mutate the host tree. Commands get a disposable copy.
function target(root:string,path:string) {
  if(typeof path!=='string'||!path.split('/').every(valid)||path.length>1024)throw new HttpError(400,'올바른 상대 경로가 필요합니다');
  const dest=join(root,path);
  plain(dirname(dest));
  return dest;
}
export function readSource(root:string,path:string) {
  const dest=target(root,path);
  let fd:number;
  try{
    if(!lstatSync(dest,{throwIfNoEntry:false}))return {text:'',revision:'new',mode:0o600};
    fd=openSync(dest,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  }catch(e){return reason(e);}
  try {
    const st=fstatSync(fd);
    if(!st.isFile()||st.nlink!==1||st.size>limit)throw new HttpError(400,'256 KiB 이하의 일반 텍스트 파일만 지원합니다');
    const data=readFileSync(fd),text=data.toString('utf8');
    if(text.includes('\0')||!data.equals(Buffer.from(text)))throw new HttpError(400,'UTF-8 텍스트가 아닙니다');
    return {text,revision:createHash('sha256').update(data).digest('hex'),mode:st.mode&0o777};
  }finally{closeSync(fd);}
}
/** The one changed block between two versions, as shown before an edit and recorded after it. */
export function changedLines(path:string,before:string,after:string){
  const old=before.split('\n'),next=after.split('\n');
  let first=0,end=0;
  while(first<Math.min(old.length,next.length)&&old[first]===next[first])first++;
  while(end<Math.min(old.length,next.length)-first&&old[old.length-end-1]===next[next.length-end-1])end++;
  return {line:Math.min(first+1,next.length),
    diff:[`@@ ${path}:${first+1} @@`,...old.slice(first,old.length-end).map(s=>'-'+s),...next.slice(first,next.length-end).map(s=>'+'+s)].join('\n')};
}
export function saveSource(root:string,path:string,revision:string,text:string){
  if(typeof text!=='string'||Buffer.byteLength(text)>limit||text.includes('\0')||Buffer.from(text).toString()!==text)
    throw new HttpError(400,'256 KiB 이하의 UTF-8 텍스트가 필요합니다');
  const source=readSource(root,path);
  if(revision!==source.revision)throw new HttpError(409,'파일이 변경되었습니다. 다시 읽어 주세요');
  const dest=target(root,path),temp=join(dirname(dest),'.edit-'+randomUUID());
  const {diff,line}=changedLines(path,source.text,text);
  writeFileSync(temp,text,{flag:'wx',mode:source.mode});
  try{renameSync(temp,dest);}catch(e){unlinkSync(temp);throw e;}
  return {diff,reference:{path,line,revision:createHash('sha256').update(text).digest('hex')}};
}
