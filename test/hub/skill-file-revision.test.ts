import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillStore } from '../../hub/src/skills.ts';
import { workspaceApi } from '../../hub/src/workspace-api.ts';
import type { Hub } from '../../hub/src/hub.ts';

function fixture(run: (skills: SkillStore, call: (method: string, body?: Record<string,unknown>) => any) => void) {
  const root=mkdtempSync(join(tmpdir(),'skill-revision-'));
  const skills=new SkillStore(root);skills.create('example','test');
  const url=new URL('http://localhost/skills/example/file?path=notes.txt');
  try { run(skills,(method,body={})=>workspaceApi({skills} as Hub,method,url,body)); }
  finally { rmSync(root,{recursive:true,force:true}); }
}

test('file revisions allow current writes and reject stale writes and deletes at the API boundary',()=>fixture((skills,call)=>{
  call('PUT',{content:'initial',expected_revision:null});
  const old=call('GET').body;
  assert.match(old.revision,/^[a-f0-9]{64}$/);
  assert.equal(call('GET').body.revision,old.revision);
  const saved=call('PUT',{content:'new',expected_revision:old.revision}).body;
  assert.equal(saved.file_revision,call('GET').body.revision);
  assert.notEqual(saved.file_revision,old.revision);
  for(const method of ['PUT','DELETE'])assert.throws(()=>call(method,{content:'stale',expected_revision:old.revision}),{status:409});
  assert.equal(skills.readFile('example','notes.txt').content,'new');
  call('DELETE',{expected_revision:saved.file_revision});
  assert.throws(()=>call('GET'),{status:404});
}));

test('exclusive create retries never truncate existing work; invalid version inputs are refused',()=>fixture((skills,call)=>{
  call('PUT',{content:'keep',expected_revision:null});
  assert.throws(()=>call('PUT',{content:'',expected_revision:null}),{status:409});
  for(const value of [0,false,[],{},'bad'])assert.throws(()=>call('PUT',{content:'bad',expected_revision:value}),{status:400});
  assert.equal(skills.readFile('example','notes.txt').content,'keep');
}));

test('rewriting identical content changes the generation, and legacy callers remain supported',()=>fixture((_skills,call)=>{
  call('PUT',{content:'same'});const old=call('GET').body.revision;
  call('PUT',{content:'same'});
  assert.notEqual(call('GET').body.revision,old);
  assert.throws(()=>call('DELETE',{expected_revision:old}),{status:409});
  call('DELETE');
}));

test('editor validates delivery after resolving equivalent skill paths',()=>fixture(skills=>{
  const original=skills.readFile('example','SKILL.md').content;
  const content='---\nname: example\ndescription: test\ndesk-delivery: typo\n---\nbody';
  for(const path of ['SKILL.md','./SKILL.md','/SKILL.md','scripts/../SKILL.md']){
    const url=new URL('http://localhost/skills/example/file');
    url.searchParams.set('path',path);
    assert.throws(()=>workspaceApi({skills} as Hub,'PUT',url,{content}),{status:400},path);
    assert.equal(skills.readFile('example','SKILL.md').content,original);
  }
}));

test('new skills declare automatic delivery in the default template',()=>fixture(skills=>{
  assert.match(skills.readFile('example','SKILL.md').content,/^desk-delivery: auto$/m);
}));
