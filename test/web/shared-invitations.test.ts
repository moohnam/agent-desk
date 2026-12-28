import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectInvitation,parseInvitation,sharedInvitationUrl} from '../../web/src/collaborationLinks.ts';

const workspace='00000000-0000-4000-8000-000000000001';
const project='00000000-0000-4000-8000-000000000002';
const token='_-a'+'b'.repeat(40),port=4450;
const invitation={workspace,project,token,port};
const hash='#shared/'+workspace+'/'+project+'/'+port+'/'+token;
const origin='http://127.0.0.1:17641';

test('초대 링크는 로컬 Desk의 해시에만 신청 정보를 담고 파싱 중 접속하지 않는다',t=>{
  const fetch=t.mock.method(globalThis,'fetch',()=>assert.fail());
  assert.equal(sharedInvitationUrl(invitation,origin+'/path?key=secret#token'),origin+'/'+hash);
  assert.throws(()=>sharedInvitationUrl(invitation,'https://example.org'));
  assert.throws(()=>sharedInvitationUrl({...invitation,project:'../escape'},origin));
  assert.deepEqual(parseInvitation(hash),invitation);
  for(const bad of [hash+'/extra',hash+'?key=abc',hash.replace(String(port),'22'),hash.slice(0,-1),hash.replace('#shared/','#other/')])
    assert.throws(()=>parseInvitation(bad),/링크/);
  assert.equal(fetch.mock.callCount(),0);
});

test('직접 연결할 때는 확인한 SSH 정보만 사용하며 승인된 프로젝트만 연다',async t=>{
  const address='kim@srv19',fingerprint='selected';
  const saved={id:'local',workspace,port,address,fingerprint,connected:true,projects:[{id:project,name:'테스트'}]};
  let links:typeof saved[]=[],fresh=saved;
  t.mock.method(globalThis,'fetch',async(url:string,options:RequestInit)=>{
    if(options.method==='GET')return Response.json(links);
    if(!links.length)assert.deepEqual(JSON.parse(String(options.body)),{address,workspace,port,fingerprint});
    else{
      assert.equal(url,'/api/collaboration/local');
      assert.deepEqual(JSON.parse(String(options.body)),{action:'refresh'});
    }
    return Response.json(fresh);
  });
  const connect=()=>connectInvitation(invitation,address,fingerprint);
  assert.deepEqual(await connect(),{server:saved.id,project});
  links=[saved];
  await assert.rejects(connectInvitation(invitation,'other',fingerprint),/주소/);
  fresh={...saved,projects:[]};
  await assert.rejects(connect(),/승인/);
  fresh=saved;
  assert.deepEqual(await connect(),{server:saved.id,project});
});
