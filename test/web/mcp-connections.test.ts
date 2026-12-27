import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectionEngine,connectionSummary,ruleConnectionLabel} from '../../web/src/mcpConnections.ts';
import type {PermissionRule} from '../../shared/permissions.ts';
import type {McpRegistration} from '../../shared/mcp-consent.ts';

const registration=(key:string,patch:Partial<McpRegistration>={}):McpRegistration=>({key:key.repeat(64),generation:1,fingerprint:'f'.repeat(64),name:'docs',source:'project',...patch});
const rule=(connection:string,runnerId='here')=>({id:'r',scope:'hub',scopeId:'hub',engines:'*',kind:'tool',runnerId,target:'read',match:'inputs',connection}) as PermissionRule;
const list=(...registrations:McpRegistration[])=>({runnerId:'here',engine:'codex',complete:true,items:registrations.map(registration=>({registration,state:'approved'}))});
const codex=(key:string)=>'codex:mcp:'+key.repeat(64);

test('a rule that belongs elsewhere is never called unregistered',()=>{
  const items=list(registration('a'));
  assert.equal(ruleConnectionLabel(rule(codex('a')),items),'docs · Codex');
  assert.equal(ruleConnectionLabel(rule(codex('b'),'there'),items),'다른 러너의 연결 · Codex');
  assert.equal(ruleConnectionLabel(rule('claude:mcp:'+'b'.repeat(64)),items),'Claude의 연결');
  assert.equal(ruleConnectionLabel(rule(codex('b')),items),'등록 기록이 없는 연결 · Codex');
  assert.equal(ruleConnectionLabel(rule('typed by hand'),items),'엔진을 알 수 없는 연결');
  assert.equal(connectionEngine('agy:mcp:x'),undefined);
});
test('a missing or outdated connection list makes no claim about registration',()=>{
  for(const patch of [{complete:false},{runnerId:null},{engine:undefined}])
    assert.equal(ruleConnectionLabel(rule(codex('b')),{...list(),...patch}),'Codex 연결');
});
test('connections sharing a name are told apart by origin, target and identifier',()=>{
  const one=registration('a',{target:'HTTP https://one.test'}),two=registration('b');
  assert.equal(ruleConnectionLabel(rule(codex('a')),list(one,two)),'docs · 프로젝트 설정 · HTTP https://one.test · 식별자 …aaaaaa · Codex');
  assert.equal(connectionSummary(one,list(one).items),'프로젝트 설정 · HTTP https://one.test');
});
test('a rule under the earlier Claude identifier is named without picking one of its folders',()=>{
  const legacyConnection='claude:mcp:sha256:'+'c'.repeat(64);
  assert.equal(ruleConnectionLabel(rule(legacyConnection),{...list(registration('a',{legacyConnection}),registration('b',{legacyConnection})),engine:'claude'}),'docs · Claude · 연결을 승인하면 적용');
});
