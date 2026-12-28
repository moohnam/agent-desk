import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import fs,{chmodSync,existsSync,linkSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {config} from '../../hub/src/config.ts';
import {removeFolder} from '../../hub/src/remove-folder.ts';
import {startPi} from '../../hub/src/runner/pi.ts';
import {REMOVALS,lockedEntries,removeLike} from './locked-folder.ts';

function folder(t:TestContext){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-remove-'))),locked:string[]=[];
  const unlock=()=>{for(const path of locked)if(existsSync(path))chmodSync(path,0o700);};
  t.after(()=>{unlock();rmSync(dir,{recursive:true,force:true});});
  const lock=(path:string,to?:string)=>{mkdirSync(path);writeFileSync(join(path,'file'),'');if(to)symlinkSync(to,join(path,'link'));chmodSync(path,0o500);locked.push(path);};
  return {dir,lock,unlock};
}
/** Everything in a folder, without following links as a recursive `readdirSync` does. */
const list=(path:string):string[]=>readdirSync(path,{withFileTypes:true}).flatMap(e=>[e.name,...(e.isDirectory()?list(join(path,e.name)).map(name=>e.name+'/'+name):[])]).sort();

for(const how of REMOVALS)test(`지우지 못하는 항목이 있어도 나머지를 지우고, 링크가 가리키는 것은 건드리지 않는다 (${how})`,t=>{
  const {dir,lock,unlock}=folder(t),home=join(dir,'home'),mine=join(dir,'mine'),file=join(mine,'.claude.json');
  mkdirSync(join(mine,'deep'),{recursive:true});writeFileSync(file,'개인 파일');writeFileSync(join(mine,'deep','auth.json'),'개인 파일');
  const before=list(mine);
  for(const at of [home,join(home,'backups')]){
    mkdirSync(at,{recursive:true});
    for(const name of ['.claude.json','m.json'])writeFileSync(join(at,name),'member@example.invalid');
    mkdirSync(join(at,'open'));writeFileSync(join(at,'open','auth.json'),'x');
    // To a folder, to a file, through a folder above, and to nothing.
    for(const [name,to] of [['.link',mine],['link',mine],['y-file',file],['up','../'.repeat(at===home?1:2)+'mine'],['gone','nowhere']])symlinkSync(to,join(at,name));
    linkSync(file,join(at,'hard'));
  }
  // A link that cannot be removed itself must not be followed either.
  const locked=['.a','z','backups/.a','backups/z'];
  for(const name of locked)lock(join(home,name),mine);
  removeLike(t,how);
  removeFolder(home);
  assert.deepEqual(list(home),[...lockedEntries,...locked.map(name=>name+'/link')].sort());
  assert.deepEqual([list(mine),readFileSync(file,'utf8'),readFileSync(join(mine,'deep','auth.json'),'utf8')],[before,'개인 파일','개인 파일']);
  // Of a link, only the link goes, also where it leads to something that cannot be removed.
  lock(join(mine,'.a'));
  symlinkSync(mine,join(dir,'to-mine'));removeFolder(join(dir,'to-mine'));
  assert.deepEqual([readdirSync(dir).sort(),list(mine)],[['home','mine'],['.a','.a/file',...before].sort()]);
  unlock();
  removeFolder(home);removeFolder(home);
  assert.equal(existsSync(home),false);
});

test('다른 프로세스가 먼저 지운 항목 때문에 통째로 지우기가 오류 없이 멈춰도 나머지를 지운다',t=>{
  const {dir}=folder(t),home=join(dir,'home');
  mkdirSync(join(home,'deep'),{recursive:true});writeFileSync(join(home,'deep','auth.json'),'x');writeFileSync(join(home,'gone'),'');
  // As on Linux: the first entry is gone and the rest is left, without an error.
  let stopped=0;const real=fs.rmSync;
  const mocked=t.mock.method(fs,'rmSync',(path:fs.PathLike,options?:fs.RmOptions)=>path===home&&!stopped++?real(join(home,'gone')):real(path,options));
  syncBuiltinESMExports();
  t.after(()=>{mocked.mock.restore();syncBuiltinESMExports();});
  removeFolder(home);
  assert.deepEqual([stopped,existsSync(home)],[1,false]);
});

test('끝에 /가 붙은 링크도 링크만 지운다',t=>{
  const {dir}=folder(t),mine=join(dir,'mine'),link=join(dir,'link');
  mkdirSync(mine);writeFileSync(join(mine,'auth.json'),'개인 파일');symlinkSync(mine,link);
  removeFolder(link+'//');
  assert.deepEqual(list(dir),['mine','mine/auth.json']);
});

for(const how of REMOVALS)test(`Pi가 끝난 뒤 임시 폴더를 지우지 못해도 로그인 값을 남기지 않고 러너를 끝내지 않는다 (${how})`,{timeout:20_000},async t=>{
  const {dir}=folder(t),bin=join(dir,'pi'),saved={PI_CODING_AGENT_DIR:process.env.PI_CODING_AGENT_DIR,piBin:config.piBin};
  const server=createServer((_req,res)=>{res.setHeader('content-type','application/json');res.end('{"data":[{"id":"one"}]}');}).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{
    if(saved.PI_CODING_AGENT_DIR===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=saved.PI_CODING_AGENT_DIR;
    config.piBin=saved.piBin;server.closeAllConnections();server.close();
  });
  writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{omlx:{baseUrl:`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,apiKey:'secret',
    models:[{id:'one',contextWindow:32768,maxTokens:4096}]}}}));
  writeFileSync(bin,`#!/bin/sh
for n in a z; do mkdir "$PI_CODING_AGENT_DIR/$n"; touch "$PI_CODING_AGENT_DIR/$n/file"; chmod 500 "$PI_CODING_AGENT_DIR/$n"; done
ls "$PI_CODING_AGENT_DIR" > '${dir}/had'
echo "$PI_CODING_AGENT_DIR" > '${dir}/home.new' && mv '${dir}/home.new' '${dir}/home'
exec sleep 30
`,{mode:0o755});
  Object.assign(process.env,{PI_CODING_AGENT_DIR:dir});config.piBin=bin;
  const wait=async(check:()=>boolean,what:string)=>{for(const end=Date.now()+8000;!check();await new Promise(r=>setTimeout(r,20)))if(Date.now()>end)throw Error('시간 초과: '+what);};
  removeLike(t,how);
  const engine=startPi({sessionId:'s',cwd:dir,prompt:'x',permissionMode:'default',emit(){}});
  t.after(()=>engine.close());
  await wait(()=>existsSync(join(dir,'home')),'Pi 시작');
  const home=readFileSync(join(dir,'home'),'utf8').trim();
  t.after(()=>{for(const name of ['a','z'])if(existsSync(join(home,name)))chmodSync(join(home,name),0o700);rmSync(home,{recursive:true,force:true});});
  assert.deepEqual(readFileSync(join(dir,'had'),'utf8').trim().split('\n'),['a','mcp.json','models.json','settings.json','z']);
  engine.close();
  const left=()=>JSON.stringify(list(home));
  await wait(()=>left()===JSON.stringify(['a','a/file','z','z/file']),'정리: '+left());
});
