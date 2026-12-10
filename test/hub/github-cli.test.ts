import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listGithubPrs, githubAccounts, githubPrDiff, switchGithubAccount, startGithubLogin, githubLoginState } from '../../hub/src/github-cli.ts';

test('GitHub reads are account-bound, revalidate cached diffs, and use one login flow',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'desk-test-gh-'));
  const original={...process.env};
  try {
    process.env.PATH=dir+':'+original.PATH;
    delete process.env.GH_TOKEN; delete process.env.GITHUB_TOKEN;
    await writeFile(join(dir,'active'),'one');
    await writeFile(join(dir,'gh'),`#!/usr/bin/env node
const fs=require('node:fs'), path=require('node:path'), file=path.join(__dirname,'active');
const args=process.argv.slice(2), user=fs.readFileSync(file,'utf8');
if(args[1]==='status')console.log(JSON.stringify({hosts:{'github.com':['one','two','expired'].map(login=>({login,state:login==='expired'?'error':'success',active:login===user}))}}));
else if(args[1]==='switch')fs.writeFileSync(file,args.at(-1));
else if(args[1]==='login'){process.stderr.write('one-time code: ABCD-1234');setTimeout(()=>{},200);}
else if(args[1]==='token'){
  process.stdout.write(args.at(-1));
  const switchFile=path.join(__dirname,'switch-on-token');
  if(fs.existsSync(switchFile)){fs.writeFileSync(file,'two');fs.unlinkSync(switchFile);}
}
else if(args[0]==='api'){
  fs.appendFileSync(path.join(__dirname,'requests'),JSON.stringify({args,token:process.env.GH_TOKEN})+'\\n');
  if(!['one','two'].includes(process.env.GH_TOKEN))process.exit(1);
  if(args[1]==='graphql'){
    process.stdout.write(JSON.stringify({data:{repository:{pullRequests:{nodes:[{number:7,title:process.env.GH_TOKEN}]}}}}));
  }
  else if(args.includes('If-None-Match: \"json-v1\"')){process.exitCode=1;process.stdout.write('HTTP/2.0 304 Not Modified\\r\\nETag: \"json-v1\"\\r\\n\\r\\n');}
  else if(args.includes('Accept: application/vnd.github+json'))process.stdout.write('HTTP/2.0 200 OK\\r\\nETag: "json-v1"\\r\\n\\r\\n'+JSON.stringify({base:{repo:{full_name:'example/repo'}},head:{repo:{full_name:'fork/repo'}}}));
  else if(args.includes('If-None-Match: "v1"')){process.exitCode=1;process.stdout.write('HTTP/2.0 304 Not Modified\\r\\nETag: "v1"\\r\\n\\r\\n');}
  else process.stdout.write('HTTP/2.0 200 OK\\r\\nETag: "v1"\\r\\n\\r\\n+'+user);
}else process.exit(1);
`,{mode:0o700});
    const url='https://github.com/example/repo/pull/2';
    assert.equal((await githubAccounts()).accounts[0].active,true);
    assert.equal((await githubPrDiff(url,'one')).diff,'+one');
    assert.equal((await githubPrDiff(url,'one')).diff,'+one');
    await assert.rejects(githubPrDiff(url,'one',['unrelated/repo']),/저장소/);
    assert.equal((await githubPrDiff(url,'one',['FORK/REPO'])).diff,'+one');
    assert.equal((await githubPrDiff(url,'one',['example/repo'])).diff,'+one');
    await assert.rejects(githubPrDiff(url,'one',[]),/저장소/);
    await assert.rejects(githubPrDiff(url,'one',['../repo']),/저장소/);
    for(let i=0;i<2;i++)assert.deepEqual(await listGithubPrs('example/repo'),{login:'one',items:[{number:7,title:'one'}]});
    const requests=(await readFile(join(dir,'requests'),'utf8')).trim().split('\n').map(line=>JSON.parse(line) as {args:string[];token:string});
    const metadataReads=requests.filter(request=>request.args.includes('Accept: application/vnd.github+json'));
    assert.equal(metadataReads.length,3);
    assert.ok(metadataReads.slice(1).every(request=>request.args.includes('If-None-Match: \"json-v1\"')));
    assert.ok(metadataReads.every(request=>request.token==='one'));
    assert.equal(requests.filter(request=>request.args.includes('Accept: application/vnd.github.diff')).length,4,'unrelated repositories must not read a diff');
    const lists=requests.filter(request=>request.args[1]==='graphql');
    assert.equal(lists.length,2);
    for(const request of lists){
      assert.deepEqual(request.args,['api','graphql','--hostname','github.com','-f','query=query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(first:100,states:OPEN,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title}}}}','-f','owner=example','-f','name=repo']);
      assert.equal(request.token,'one');
    }
    await assert.rejects(listGithubPrs('../repo'),/저장소/);
    await assert.rejects(switchGithubAccount('expired'),/인증/);
    assert.equal((await githubAccounts()).accounts.find(a=>a.active)?.login,'one');
    await switchGithubAccount('two');
    assert.deepEqual(await listGithubPrs('example/repo'),{login:'two',items:[{number:7,title:'two'}]});
    await assert.rejects(githubPrDiff(url,'one'),/계정/);
    assert.equal((await githubPrDiff(url,'two')).diff,'+two');
    await assert.rejects(githubPrDiff('https://example.com/x/y/pull/2','two'),/주소/);
    const attempt=startGithubLogin();
    assert.equal(startGithubLogin(),attempt);
    await assert.rejects(switchGithubAccount('one'),/진행 중/);
    for(let i=0;i<100 && githubLoginState().pending;i++)await new Promise(r=>setTimeout(r,20));
    assert.equal(attempt.code,'ABCD-1234');
    assert.deepEqual(githubLoginState(),{pending:false,failed:false});
    process.env.GH_TOKEN='test-only';
    assert.throws(()=>startGithubLogin(),/환경/);
    await assert.rejects(switchGithubAccount('one'),/환경/);
    delete process.env.GH_TOKEN;
    await switchGithubAccount('one');
    await writeFile(join(dir,'switch-on-token'),'');
    assert.deepEqual(await listGithubPrs('example/repo'),{login:'one',items:[{number:7,title:'one'}]});
    assert.equal((await githubAccounts()).accounts.find(a=>a.active)?.login,'two');
  } finally {
    for (const key of ['PATH','GH_TOKEN','GITHUB_TOKEN']) {
      if(original[key]===undefined)delete process.env[key];else process.env[key]=original[key];
    }
    await rm(dir,{recursive:true,force:true});
  }
});
