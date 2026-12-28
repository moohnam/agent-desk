import {homedir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {registerProject} from './registration.ts';
import {join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdirSync,readFileSync,existsSync,realpathSync} from 'node:fs';
import {Commands} from './commands.ts';
import {Collaboration} from './service.ts';
import {WorkspaceAuth} from './auth.ts';
import {workspaceServer,rpc} from './server.ts';
import {personalModel} from './runner.ts';
import {HttpError} from '../errors.ts';
import {personalClient} from './client.ts';

const [mode,dir,...args]=process.argv.slice(2);
if(!dir||!['init','serve','runner','recover'].includes(mode))throw Error('init | serve | runner | recover 및 데이터 디렉터리가 필요합니다');
process.umask(0o077);
mkdirSync(dir,{recursive:true,mode:0o700});
const root=realpathSync(dir);
const port=(value:string,fallback:number)=>{
  const n=Number(value??fallback);
  if(!Number.isInteger(n)||n<1024||n>65535)throw Error('포트 번호를 확인하세요');
  return n;
};
if(mode!=='runner'){
  const db=new DatabaseSync(join(root,'workspace.sqlite'));
  db.exec('PRAGMA busy_timeout=3000;PRAGMA journal_mode=WAL');
  const s=new Collaboration(db),auth=new WorkspaceAuth(db);
  if(mode==='init'){
    const [name,path,owner,pub]=args;
    if(!pub)throw Error('프로젝트명, 별도 프로젝트 디렉터리, 소유자 이름, SSH 공개키 파일을 지정하세요');
    const home=realpathSync(homedir());
    const folder=relative(home,path);
    if(!folder||folder.startsWith('.'))throw Error('서버 홈 아래의 프로젝트 폴더를 지정하세요');
    db.exec('BEGIN IMMEDIATE');
    try{
      const id=await auth.enroll(owner,readFileSync(pub,'utf8'),()=>{});
      const project=registerProject(s,{admin:id,ownerName:owner,home,data:root},id,{name,path:'~/'+folder,create:false});
      db.exec('COMMIT');
      console.log({workspace:auth.ssh.workspaceId,project});
    }catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}
  }else if(mode==='recover'){
    if(args[1]!=='--confirmed-stopped')throw Error('관련 러너와 컨테이너의 종료를 확인한 뒤에만 실행 번호와 --confirmed-stopped를 지정하세요');
    const seq=Number(args[0]);
    const r=db.prepare("SELECT * FROM turns WHERE seq=? AND state='stopping'").get(seq);
    if(!r)throw Error('중단 확인 대기 중인 요청이 아닙니다');
    new Commands(db);
    db.prepare('DELETE FROM containers WHERE seq=?').run(seq);
    s.stopped({id:String(r.author),device:String(r.device)},seq,String(r.lease));
  }else{
    if(process.platform!=="linux")throw Error('Linux 서버에서 실행하세요');
    const listen=port(args[0],4450);
    const adminKey=process.env.DESK_WORKSPACE_ADMIN_KEY;
    const admin=adminKey?await auth.enroll('관리자',readFileSync(adminKey,'utf8'),()=>{}):undefined;
    const registration=admin?{admin,ownerName:auth.ssh.identity(admin).ownerName,home:realpathSync(homedir()),data:root}:undefined;
    workspaceServer(s,auth,registration).listen(listen,'127.0.0.1',()=>console.log({workspace:auth.ssh.workspaceId,port:listen}));
  }
}else{
  const [workspace,pub,remotePort,localPort]=args;
  if(!workspace||!pub)throw Error('작업공간 ID와 SSH 공개키 파일을 지정하세요');
  const key=readFileSync(pub,'utf8');

  const listen=port(localPort,4451);
  const db=new DatabaseSync(join(root,'runner.sqlite'));
  const dist=fileURLToPath(new URL('../../../web/dist/',import.meta.url));
  if(!existsSync(join(dist,'collaboration.html')))throw Error('먼저 npm run build를 실행하세요');
  const cwd=join(root,'model');
  mkdirSync(cwd,{recursive:true});
  const {runnerModelCatalogs}=await import('../runner/model-catalog.ts');
  // Read only when a choice or the engine list asks for them.
  const catalogs=()=>{
    for(const engine of ['codex','claude','pi'] as const)void runnerModelCatalogs.read(engine);
    return runnerModelCatalogs.snapshot();
  };
  const {runner,call,ui:dispatch}=personalClient(db,key,workspace,{port:port(remotePort,4450)},personalModel(cwd,catalogs),catalogs);
  const secret=randomBytes(32).toString('hex');
  const deskOrigin='http://127.0.0.1:'+port(args[4],17641);
  const ui=createServer((req,res)=>{
    if(req.headers.host!=='127.0.0.1:'+listen)return res.writeHead(403).end();
    if(req.method==='GET'){
      const file=req.url==='/'?'collaboration.html':req.url?.match(/^\/assets\/[\w.-]+\.(?:js|css)$/)?.[0];
      if(!file||!existsSync(join(dist,file)))return res.writeHead(404).end();
      res.writeHead(200,{'content-type':file.endsWith('js')?'text/javascript':file.endsWith('css')?'text/css':'text/html; charset=utf-8',
        'referrer-policy':'no-referrer','content-security-policy':"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; style-src 'self' 'unsafe-inline'"});
      res.end(readFileSync(join(dist,file)));return;
    }
    const desk=req.url==='/rpc'&&req.headers.origin===deskOrigin;
    if(desk){
      res.setHeader('Access-Control-Allow-Origin',deskOrigin);
      res.setHeader('Vary','Origin');
      if(req.method==='OPTIONS'){
        res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
        res.setHeader('Access-Control-Allow-Methods','POST');
        return res.writeHead(204).end();
      }
    }
    rpc(req,res,async(body,token)=>{
      if(token!==secret)throw new HttpError(401,'개인 러너가 표시한 주소로 다시 접속하세요');
      return dispatch(body);
    },deskOrigin);
  });
  await call({action:'projects'});
  ui.listen(listen,'127.0.0.1',()=>{
    console.log('개인 창을 여세요 http://127.0.0.1:'+listen+'/#'+secret);
    setInterval(()=>void runner.poll().catch(()=>{}),1000);
  });
}
