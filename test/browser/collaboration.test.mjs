import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,realpathSync,rmSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import puppeteer from 'puppeteer-core';
import {WorkspaceAuth} from '../../hub/src/collaboration/auth.ts';
import {Collaboration} from '../../hub/src/collaboration/service.ts';
import {workspaceServer} from '../../hub/src/collaboration/server.ts';

async function listen(server){
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return String(server.address().port);
}

test('SSH agent → personal runner → browser → approved workspace edit', {timeout:60000},async t=>{
  const root=realpathSync(mkdtempSync('/tmp/desk-ws-'));
  const key=join(root,'id'),dir=join(root,'project');
  mkdirSync(dir);
  const db=new DatabaseSync(':memory:');
  const env={HOME:root,PATH:root+':/usr/bin:/bin',SSH_AUTH_SOCK:join(root,'agent')};
  execFileSync('ssh-keygen',['-q','-t','ed25519','-N','','-f',key],{env});
  const agent=execFileSync('ssh-agent',['-a',env.SSH_AUTH_SOCK,'-s'],{env,encoding:'utf8'});
  let child,browser,server;
  t.after(async()=>{
    child?.kill();
    await browser?.close();
    server?.close();server?.closeAllConnections();
    process.kill(Number(agent.match(/SSH_AGENT_PID=(\d+)/)[1]));
    db.close();rmSync(root,{recursive:true,force:true});
  });
  execFileSync('ssh-add',['-q',key],{env});
  const auth=new WorkspaceAuth(db),s=new Collaboration(db);
  const owner=await auth.enroll('민지',readFileSync(key+'.pub','utf8'),()=>{});
  const project=s.create('테스트',dir,owner,'민지');
  const port=await listen(server=workspaceServer(s,auth));
  const free=createServer(),ui=await listen(free);
  await new Promise(resolve=>free.close(resolve));
  writeFileSync(join(root,'codex'),`#!${process.execPath}
    const input=require('node:fs').readFileSync(0,'utf8');
    const text=input.includes('currentRequest')?JSON.stringify({action:'edit',path:'demo',revision:'new',text:'approved'}):'수정 완료';
    console.log(JSON.stringify({type:'thread.started',thread_id:'test-session'}));
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));
  `,{mode:0o700});
  child=spawn(process.execPath,[join(import.meta.dirname,'../../hub/src/collaboration/cli.ts'),'runner',
    join(root,'local'),auth.ssh.workspaceId,key+'.pub',port,ui],{env,stdio:['ignore','pipe','inherit']});
  const url=await Promise.race([once(child.stdout,'data').then(([b])=>String(b).trim().split(' ').at(-1)),
    once(child,'exit').then(()=>{throw Error('러너가 종료됐습니다');})]);
  browser=await puppeteer.launch({headless:true,pipe:true,executablePath:process.env.CHROME_BIN??
    (process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome')});
  const page=await browser.newPage();
  await page.goto(url);
  await page.waitForSelector('footer textarea',{visible:true});
  await page.type('footer textarea','#write 새 파일');
  await page.click('footer .primary');
  await page.waitForFunction(()=>document.body.innerText.includes('실행 확인'));
  assert.equal(s.file({id:owner,device:'test'},project,'demo').revision,'new');
  await page.evaluate(()=>Array.from(document.querySelectorAll('footer button')).find(b=>b.textContent==='허용').click());
  await page.waitForFunction(()=>document.body.innerText.includes('수정 완료'));
  assert.equal(readFileSync(join(dir,'demo'),'utf8'),'approved');
  await page.reload();
  await page.waitForFunction(()=>document.body.innerText.includes('수정 완료'));
  assert.equal(s.state({id:owner,device:'test'},project).turns.length,1);
});
