import assert from 'node:assert/strict';
import {test} from 'node:test';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {sshAgent} from './ssh-agent.ts';

const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
async function gone(pid:number){
  for(const end=Date.now()+15_000;alive(pid);await delay(20))assert.ok(Date.now()<end,'ssh-agent가 남았습니다');
}

test('시험용 ssh-agent는 정리할 때도, 시험 프로세스가 강제로 끊길 때도 남지 않는다',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'desk-agent-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const agent=await sshAgent(join(dir,'own'));
  // 1: it answers and holds no key.
  assert.throws(()=>execFileSync('/usr/bin/ssh-add',['-l'],{stdio:'ignore',env:{SSH_AUTH_SOCK:join(dir,'own')}}),{status:1});
  agent.stop();
  await gone(agent.pid);
  for(const signal of ['SIGTERM','SIGKILL'] as const){
    const child=spawn(process.execPath,['--input-type=module','-e',`
      const {sshAgent}=await import(${JSON.stringify(import.meta.resolve('./ssh-agent.ts'))});
      console.log((await sshAgent(${JSON.stringify(join(dir,signal))})).pid);
      setInterval(()=>{},1000);`],{stdio:['ignore','pipe','inherit']});
    const pid=Number((await once(child.stdout,'data'))[0]);
    assert.ok(alive(pid));
    child.kill(signal);
    await gone(pid);
  }
});
