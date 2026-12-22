import {DatabaseSync} from 'node:sqlite';
import {randomBytes,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdirSync,readFileSync,existsSync,realpathSync} from 'node:fs';
import {Commands} from './commands.ts';
import {Collaboration} from './service.ts';
import {WorkspaceAuth,login} from './auth.ts';
import {workspaceServer,rpc} from './server.ts';
import {PersonalRunner,personalModel} from './runner.ts';
import {HttpError} from '../errors.ts';
import {publicKey} from '../ssh-signature.ts';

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
    if(!pub)throw Error('프로젝트명, 별도 프로젝트 디렉터리, 오너 이름, SSH 공개키 파일을 지정하세요');
    const projectRoot=realpathSync(path);
    if((root+'/').startsWith(projectRoot+'/')||(projectRoot+'/').startsWith(root+'/'))
      throw Error('서버 데이터와 프로젝트 디렉터리를 분리하세요');
    const id=await auth.enroll(owner,readFileSync(pub,'utf8'),()=>{});
    console.log({workspace:auth.ssh.workspaceId,project:s.create(name,path,id,owner)});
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
    workspaceServer(s,auth).listen(listen,'127.0.0.1',()=>console.log({workspace:auth.ssh.workspaceId,port:listen}));
  }
}else{
  const [workspace,pub,remotePort,localPort]=args;
  if(!workspace||!pub)throw Error('작업공간 ID와 SSH 공개키 파일을 지정하세요');
  const key=readFileSync(pub,'utf8');
  const endpoint='http://127.0.0.1:'+port(remotePort,4450)+'/rpc';
  const listen=port(localPort,4451);
  const db=new DatabaseSync(join(root,'runner.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS identity(workspace TEXT,fingerprint TEXT,device TEXT)');
  if(!db.prepare('SELECT 1 FROM identity').get())
    db.prepare('INSERT INTO identity VALUES(?,?,?)').run(workspace,publicKey(key).fingerprint,randomUUID());
  const identity=db.prepare('SELECT * FROM identity WHERE workspace=? AND fingerprint=?').get(workspace,publicKey(key).fingerprint);
  if(!identity)throw Error('개인 키와 작업공간별로 별도 디렉터리를 지정하세요');
  const device=identity.device;
  let session:{token:string;expires:number}|undefined,signing:Promise<any>|undefined;
  const post=async(body:Record<string,unknown>,token?:string)=>{
    const r=await fetch(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(90000),
      headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},
      body:JSON.stringify({...body,device})});
    const value=await r.json() as any;
    if(!r.ok){if(r.status===401)session=undefined;throw new HttpError(r.status,value.error);}
    return value;
  };
  const call=async(body:Record<string,unknown>)=>{
    if(!session||Date.now()+30000>=session.expires){
      signing??=login(post,key,workspace).finally(()=>{signing=undefined;});
      session=await signing;
    }
    return post(body,session!.token);
  };
  const dist=fileURLToPath(new URL('../../../web/dist/',import.meta.url));
  if(!existsSync(join(dist,'collaboration.html')))throw Error('먼저 npm run build를 실행하세요');
  const cwd=join(root,'model');
  mkdirSync(cwd,{recursive:true});
  const runner=new PersonalRunner(db,call,personalModel(cwd));
  const secret=randomBytes(32).toString('hex');
  const allowed=new Set(['projects','state','invite','role','fork','source','files','submit','cancel','confirm']);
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
      if(body.action==='approve')return runner.decide(body.id,body.allow===true);
      if(!allowed.has(body.action))throw new HttpError(403,'개인 러너 전용 요청입니다');
      const data=await call(body);
      if(body.action==='state')data.approvals=runner.approvals().filter(x=>x.project===body.project);
      return data;
    },deskOrigin);
  });
  await call({action:'projects'});
  ui.listen(listen,'127.0.0.1',()=>{
    console.log('개인 창을 여세요 http://127.0.0.1:'+listen+'/#'+secret);
    setInterval(()=>void runner.poll().catch(()=>{}),1000);
  });
}
