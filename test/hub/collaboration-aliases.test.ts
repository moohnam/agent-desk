import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {aliasClient} from '../../hub/src/collaboration/aliases.ts';

test('허브별 별칭은 서버 이름을 바꾸지 않고 새 클라이언트와 모든 프로젝트 응답에 유지된다',async t=>{
  const one=new DatabaseSync(':memory:'),two=new DatabaseSync(':memory:');
  t.after(()=>{one.close();two.close();});
  const canonical={id:'project',name:'workspace-test'};
  const requests:Record<string,unknown>[]=[];
  const send=async(input:Record<string,unknown>)=>{
    requests.push(input);
    if(input.action==='catalog')return {admin:true,projects:[canonical]};
    if(input.action==='projects')return [canonical];
    return {...canonical,thread:'thread',threads:[{id:'thread',number:1}]};
  };
  const first=aliasClient(one,send),second=aliasClient(two,send);
  assert.equal((await first({action:'startProject',alias:'보고서'})).name,'보고서');
  assert.equal((await second({action:'startProject',alias:'개발'})).name,'개발');
  const restarted=aliasClient(one,send);
  for(const call of [first,restarted]){
    assert.equal((await call({action:'catalog'})).projects[0].name,'보고서');
    assert.equal((await call({action:'projects'}))[0].name,'보고서');
    assert.equal((await call({action:'state'})).name,'보고서');
    assert.equal((await call({action:'startProject'})).name,'보고서');
  }
  assert.equal((await second({action:'state'})).name,'개발');
  assert.equal(canonical.name,'workspace-test');
  assert.ok(requests.every(r=>!('alias' in r)));
});

test('잘못된 별칭은 전송 전에 거절하고 서버 실패는 기존 별칭을 보존한다',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  let calls=0,fail=false;
  const call=aliasClient(db,async()=>{calls++;if(fail)throw Error('offline');return {id:'p',name:'server'};});
  for(const alias of ['',null,3,'x\n','x'.repeat(161)])await assert.rejects(call({action:'startProject',alias}));
  assert.equal(calls,0);
  await call({action:'startProject',alias:'기존'});
  fail=true;await assert.rejects(call({action:'startProject',alias:'변경'}));
  fail=false;assert.equal((await call({action:'state'})).name,'기존');
});
