import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {profileMcpServers} from '../../hub/src/runner/profile-mcp.ts';

function fixture(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'profile-mcp-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const home=join(root,'home'),profile=join(root,'profile'),cwd=join(root,'project');
  for(const dir of [home,profile,cwd])mkdirSync(dir);
  const save=(path:string,value:unknown)=>{mkdirSync(join(path,'..'),{recursive:true});writeFileSync(path,JSON.stringify(value));};
  const load=()=>profileMcpServers(profile,cwd,{},home);
  return {root,home,profile,cwd,save,load};
}

test('profiles inherit current user MCP registrations without copying login or writing settings',t=>{
  const f=fixture(t),file=join(f.home,'.claude.json'),own=join(f.profile,'.claude.json');
  f.save(file,{oauthAccount:{private:'login'},mcpServers:{akb:{command:'npx',args:['fake-akb','--pat','test-only']}}});
  f.save(own,{oauthAccount:{private:'different-login'}});
  const before=readFileSync(own,'utf8');
  assert.deepEqual(f.load(),{akb:{command:'npx',args:['fake-akb','--pat','test-only']}});
  assert.equal(readFileSync(own,'utf8'),before);
  f.save(file,{mcpServers:{akb:{command:'new-command'}}});
  assert.deepEqual(f.load(),{akb:{command:'new-command'}});
  f.save(file,{mcpServers:{}});assert.deepEqual(f.load(),{});
});

test('profile, local and project definitions and disabled servers are not promoted or overridden',t=>{
  const f=fixture(t),names=['own','local','project','disabled','settings','agent-desk-runtime','available'];
  f.save(join(f.home,'.claude.json'),{mcpServers:Object.fromEntries(names.map(n=>[n,{command:n}])),projects:{[f.cwd]:{mcpServers:{local:{command:'local'}},disabledMcpServers:['disabled']}}});
  f.save(join(f.profile,'.claude.json'),{mcpServers:{own:{command:'own'}}});
  f.save(join(f.cwd,'.mcp.json'),{mcpServers:{project:{command:'untrusted'}}});
  f.save(join(f.cwd,'.claude/settings.local.json'),{disabledMcpServers:['settings']});
  assert.deepEqual(f.load(),{available:{command:'available'}});
});

test('custom source config directories work and malformed settings never expose content',t=>{
  const f=fixture(t),source=join(f.root,'source');
  f.save(join(source,'.claude.json'),{mcpServers:{akb:{type:'http',url:'https://example.invalid/mcp'}}});
  assert.deepEqual(profileMcpServers(f.profile,f.cwd,{CLAUDE_CONFIG_DIR:source},f.home),{akb:{type:'http',url:'https://example.invalid/mcp'}});
  assert.deepEqual(profileMcpServers(source,f.cwd,{CLAUDE_CONFIG_DIR:source},f.home),{});
  writeFileSync(join(source,'.claude.json'),'{SECRET');
  assert.throws(()=>profileMcpServers(f.profile,f.cwd,{CLAUDE_CONFIG_DIR:source},f.home),e=>e instanceof Error&&!e.message.includes('SECRET')&&e.message.includes('MCP'));
  assert.deepEqual(f.load(),{});
});

test('Claude JSONC settings keep disabled servers excluded without stopping startup',t=>{
  const f=fixture(t);
  f.save(join(f.home,'.claude.json'),{mcpServers:{akb:{command:'fake-akb'},disabled:{command:'disabled'}}});
  mkdirSync(join(f.cwd,'.claude'));
  writeFileSync(join(f.cwd,'.claude/settings.json'),'\uFEFF{\n// Claude settings\n"disabledMcpServers": ["disabled",],\n}');
  assert.deepEqual(f.load(),{akb:{command:'fake-akb'}});
  writeFileSync(join(f.cwd,'.claude/settings.json'),'{"disabledMcpServers": ["disabled"');
  assert.throws(f.load,/MCP/,'malformed content must not silently drop a disable rule');
});

test('unrelated ancestor settings and local project preferences do not hide inherited tools',t=>{
  const f=fixture(t);
  f.save(join(f.home,'.claude.json'),{mcpServers:{akb:{command:'fake-akb'}},projects:{[f.root]:{disabledMcpServers:['akb']}}});
  mkdirSync(join(f.root,'.claude'));
  writeFileSync(join(f.root,'.claude/settings.json'),'{invalid');
  assert.deepEqual(f.load(),{akb:{command:'fake-akb'}});
});

test('Claude adapter passes shared MCP to SDK while keeping account and Desk connection isolation',t=>{
  const f=fixture(t),source=join(f.root,'source');
  f.save(join(source,'.claude.json'),{oauthAccount:{private:'not-forwarded'},mcpServers:{akb:{command:'fake-akb'},'agent-desk-runtime':{command:'wrong'}}});
  const driver=`
import assert from 'node:assert/strict';
import {mock} from 'node:test';
import {writeFileSync} from 'node:fs';
let options;
mock.module('@anthropic-ai/claude-agent-sdk',{namedExports:{query(input){
  options=input.options;
  return {supportedModels:async()=>[],close(){},async *[Symbol.asyncIterator](){}};
}}});
const {startClaude}=await import(${JSON.stringify(new URL('../../hub/src/runner/claude.ts',import.meta.url).href)});
const engine=startClaude({sessionId:'test',cwd:${JSON.stringify(f.cwd)},claudeConfigDir:${JSON.stringify(f.profile)},prompt:'test',permissionMode:'default',mcp:{url:'http://127.0.0.1:1/mcp'},emit(){}});
assert.deepEqual(options.mcpServers.akb,{command:'fake-akb'});
assert.equal(options.mcpServers['agent-desk-runtime'].type,'http');
assert.equal(options.env.CLAUDE_CONFIG_DIR,${JSON.stringify(f.profile)});
assert.equal(options.env.ANTHROPIC_API_KEY,undefined);
assert.equal(JSON.stringify(options.mcpServers).includes('not-forwarded'),false);
engine.close();
writeFileSync(${JSON.stringify(join(source,'.claude.json'))},'{SECRET');
const messages=[];
const fallback=startClaude({sessionId:'fallback',cwd:${JSON.stringify(f.cwd)},claudeConfigDir:${JSON.stringify(f.profile)},prompt:'test',permissionMode:'default',mcp:{url:'http://127.0.0.1:1/mcp'},emit:m=>messages.push(m)});
assert.equal(options.mcpServers.akb,undefined);
assert.equal(options.mcpServers['agent-desk-runtime'].type,'http');
assert(messages.some(m=>m.event?.detail?.reason==='profile_mcp_unavailable'));
assert.equal(JSON.stringify(messages).includes('SECRET'),false);
fallback.close();
`;
  const result=spawnSync(process.execPath,['--experimental-test-module-mocks','--input-type=module','-e',driver],{
    env:{...process.env,CLAUDE_CONFIG_DIR:source,ANTHROPIC_API_KEY:'test-key'},encoding:'utf8',timeout:10000,
  });
  assert.equal(result.status,0,result.stderr||String(result.error));
});
