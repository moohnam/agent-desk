import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,realpathSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('Codex approval transport preserves local versus external environment classification',()=>{
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'desk-codex-environment-')));
 try{
  const cli=join(dir,'fake-codex'),capture=join(dir,'capture.jsonl');
  writeFileSync(cli,`#!/usr/bin/env node
import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
const write=m=>console.log(JSON.stringify(m));
for await(const line of createInterface({input:process.stdin})){
 const r=JSON.parse(line);appendFileSync(process.env.ENV_CAPTURE,line+'\\n');if(r.id==null||!r.method)continue;
 write({id:r.id,result:r.method==='thread/start'?{thread:{id:'fixture'}}:r.method==='turn/start'?{turn:{id:'turn'}}:r.method.endsWith('/list')?{data:[],nextCursor:null}:{}});
 if(r.method==='turn/start')for(const [i,environmentId] of [null,'local','remote','worker-1','local'].entries())for(const [j,method] of ['item/commandExecution/requestApproval','item/permissions/requestApproval'].entries()){
  if(i===4&&j===1)continue;
  const id='approval-'+i+'-'+j;
  write({id,method,params:{threadId:'fixture',turnId:'turn',itemId:id,environmentId,...(i===4?{additionalPermissions:{fileSystem:{read:[process.cwd()]}}}:{}),command:'git status',cwd:process.cwd(),permissions:{fileSystem:{read:[process.cwd()]}}}});
 }
}
`,{mode:0o755});
  const driver=`
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {startCodex} from ${JSON.stringify(new URL('../../hub/src/runner/codex.ts',import.meta.url).href)};
const events=[],sleep=ms=>new Promise(r=>setTimeout(r,ms));
const rows=()=>{try{return readFileSync(process.env.ENV_CAPTURE,'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse);}catch{return [];}};
const wait=async predicate=>{const end=Date.now()+4000;while(!predicate()){if(Date.now()>end)throw Error('approval timeout');await sleep(10);}};
const engine=startCodex({sessionId:'desk',cwd:${JSON.stringify(dir)},prompt:'fixture',permissionMode:'default',emit:e=>events.push(e)});
try{
 await wait(()=>events.filter(e=>e.type==='approval_request').length===9);
 const approvals=events.filter(e=>e.type==='approval_request');
 for(const [i,a] of approvals.entries()){
  const local=i<4;
  assert.equal(a.permission.supported,local,a.permission.toolUseId);
  assert.equal(a.permission.kind,i%2?'turn':'command');
  if(local){if(i%2)assert.equal(a.permission.targets[0].path,${JSON.stringify(dir)});else assert.equal(a.permission.cwd,${JSON.stringify(dir)});}
  else assert.equal(a.permission.reasonCode,i===8?'additional_permissions':'execution_environment');
 }
 assert.equal(rows().filter(r=>typeof r.id==='string'&&r.id.startsWith('approval-')&&r.result).length,0,'ask approval is not automatically answered by the adapter');
 for(const a of approvals)engine.resolveApproval(a.approvalId,true);
 await wait(()=>rows().filter(r=>typeof r.id==='string'&&r.id.startsWith('approval-')&&r.result).length===9);
 assert.equal(rows().find(r=>r.id==='approval-1-0'&&r.result).result.decision,'accept');
 assert.equal(rows().find(r=>r.id==='approval-2-1'&&r.result).result.scope,'turn','manual remote approval remains possible');
}finally{engine.close();}
`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',driver],{cwd:dir,env:{...process.env,CODEX_BIN:cli,ENV_CAPTURE:capture},encoding:'utf8',timeout:7000});
  assert.equal(result.status,0,result.stderr||String(result.error));
 }finally{rmSync(dir,{recursive:true,force:true});}
});
