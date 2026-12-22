import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {spawn,execFile} from 'node:child_process';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {HttpError} from '../errors.ts';
import type {Actor,Collaboration} from './service.ts';

// Never mount the authority directory. A command can only change its disposable copy.
// A missing runtime/image is an error; there is no shell fallback on the host.
export class Commands {
  private running=new Map<number,AbortController>();
  private db:DatabaseSync;
  constructor(db:DatabaseSync){
    this.db=db;
    db.exec('CREATE TABLE IF NOT EXISTS containers(seq INTEGER PRIMARY KEY,name TEXT NOT NULL)');
  }
  busy(seq:number){return this.running.has(seq)||!!this.db.prepare('SELECT 1 FROM containers WHERE seq=?').get(seq);}
  cancelStopped(service:Collaboration){
    for(const [seq,controller] of this.running){
      if(!service.db.prepare("SELECT 1 FROM turns WHERE seq=? AND state='running'").get(seq))controller.abort();
    }
  }
  async run(service:Collaboration,a:Actor,seq:number,lease:string,command:string){
    const row=service.active(a,seq,lease,true);
    const image=process.env.DESK_WORKSPACE_IMAGE;
    if(process.platform!=='linux'||!process.getuid?.()||!image)throw new HttpError(503,'일반 Linux 사용자와 격리 이미지가 필요합니다');
    if(typeof command!=='string'||!command.trim()||command.length>8192||command.includes('\0'))throw new HttpError(400,'명령을 확인하세요');
    if(this.busy(seq))throw new HttpError(409,'명령 실행 중입니다');
    const dir=mkdtempSync(join(tmpdir(),'desk-check-'));
    const controller=new AbortController();
    this.running.set(seq,controller);
    const name='desk-'+randomUUID();
    let dispatched=false;
    let result:{code:number|null;output:string};
    try{
      let size=0;
      for(const path of service.list(a,row.project)){
        const src=service.file(a,row.project,path);
        if((size+=Buffer.byteLength(src.text))>32*1024*1024)throw new HttpError(413,'검증용 사본이 32 MiB를 넘습니다');
        const target=join(dir,path);
        mkdirSync(dirname(target),{recursive:true});
        writeFileSync(target,src.text,{mode:src.mode,flag:'wx'});
      }
      const args=['run','--name',name,'--rm','--log-driver=none','--pull=never','--network=none','--read-only','--userns=keep-id',
        '--security-opt=no-new-privileges','--cap-drop=all','--pids-limit=128','--memory=512m','--cpus=1','--timeout=60',
        '--tmpfs=/tmp:rw,size=128m','--volume',dir+':/src:ro,Z','--workdir=/tmp','--entrypoint=/bin/sh',
        '--',image,'-ec','cp -R /src/. . && exec /bin/sh -c "$1"','check',command];
      service.active(a,seq,lease,true);
      this.db.prepare('INSERT INTO containers VALUES(?,?)').run(seq,name);
      dispatched=true;
      result=await new Promise<{code:number|null;output:string}>((resolve,reject)=>{
        const child=spawn('podman',args,{stdio:['ignore','pipe','pipe']});
        let output='';
        const capture=(b:Buffer)=>{if(output.length<32000)output+=b.toString().slice(0,32000-output.length);};
        child.stdout.on('data',capture);child.stderr.on('data',capture);
        const kill=()=>{child.kill('SIGTERM');};
        controller.signal.addEventListener('abort',kill,{once:true});
        child.once('error',error=>{if(!child.pid)dispatched=false;reject(error);});
        child.once('close',code=>resolve({code,output}));
      });

    }finally{
      // Killing the client does not guarantee the container stopped. Keep
      // a durable lock across restarts until cleanup succeeds or admin recovery.
      if(dispatched||this.db.prepare('SELECT 1 FROM containers WHERE seq=? AND name=?').get(seq,name)){
        const removed=!dispatched||await new Promise<boolean>(resolve=>execFile('podman',
          ['rm','--force','--ignore','--time','0',name],{timeout:15000},e=>resolve(!e)));
        if(removed)this.db.prepare('DELETE FROM containers WHERE seq=? AND name=?').run(seq,name);
      }
      this.running.delete(seq);
      rmSync(dir,{recursive:true,force:true});
    }
    service.active(a,seq,lease,true);
    if(this.busy(seq))throw new HttpError(409,'컨테이너 종료 확인이 필요합니다');
    return result;
  }
}
