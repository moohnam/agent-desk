import {spawn} from 'node:child_process';
import {once} from 'node:events';

/**
 * Starts an ssh-agent on `socket` and returns how to stop it. `ssh-agent -s` detaches itself, so a test that is killed
 * leaves it behind. This one lives as long as the shell it runs, which waits for our end of a pipe to close: the system
 * does that however this process ends. If the shell is killed too, the agent notices within ten seconds.
 */
export async function sshAgent(socket:string){
  // The socket is ready before the shell starts.
  const child=spawn('/usr/bin/ssh-agent',['-a',socket,'/bin/sh','-c','echo "$SSH_AGENT_PID"; cat; kill "$SSH_AGENT_PID"'],
    {stdio:['pipe','pipe','inherit']});
  const [out]=await Promise.race([once(child.stdout,'data'),
    once(child,'exit').then(([code])=>{throw Error(`ssh-agent를 시작하지 못했습니다 (${code})`);})]);
  child.stdout.destroy();child.unref();
  return {pid:Number(out),stop:()=>{child.stdin.destroy();}};
}
