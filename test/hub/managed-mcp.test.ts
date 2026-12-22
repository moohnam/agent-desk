import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../../hub/src/db.ts';
import { Hub } from '../../hub/src/hub.ts';
import { SkillStore } from '../../hub/src/skills.ts';
import { SharedWorkspace } from '../../hub/src/shared-workspace.ts';
import { agyMcpServers, claudeMcpOptions, codexMcpProcess, sharedRunnerMcp } from '../../hub/src/runner/managed-mcp.ts';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'desk-managed-mcp-'));
  const store = new Store(join(dir, 'workspace.db'));
  const workspace = new SharedWorkspace(undefined, store);
  const path = join(dir, 'engine-mcp-credential.json');
  return { dir, store, workspace, path, close() { store.database.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('shared runner credential is private, reused, and rejected after revocation', () => {
  const f = fixture();
  try {
    const first = sharedRunnerMcp(f.workspace, f.dir, 7432);
    assert.equal(first.url, 'http://127.0.0.1:7432/v1/mcp');
    assert.equal(first.workspaceId, f.workspace.id);
    assert.equal(statSync(f.path).mode & 0o077, 0);
    assert.equal(sharedRunnerMcp(f.workspace, f.dir, 7432).token, first.token);
    const saved = JSON.parse(readFileSync(f.path, 'utf8'));
    f.workspace.revoke(saved.peerId);
    assert.throws(() => sharedRunnerMcp(f.workspace, f.dir, 7432), /취소/);
  } finally { f.close(); }
});

test('damaged, foreign and public credential files fail without disclosing their contents', () => {
  const f = fixture();
  try {
    const mcp = sharedRunnerMcp(f.workspace, f.dir, 7432);
    const saved = JSON.parse(readFileSync(f.path, 'utf8'));
    writeFileSync(f.path, '{"token":"sensitive-marker",', { mode: 0o600 });
    assert.throws(() => sharedRunnerMcp(f.workspace, f.dir, 7432), error => {
      assert.equal(String(error).includes('sensitive-marker'), false);
      return true;
    });
    writeFileSync(f.path, JSON.stringify({ ...saved, workspaceId: 'foreign-workspace' }));
    assert.throws(() => sharedRunnerMcp(f.workspace, f.dir, 7432), /일치하지 않거나 취소/);
    writeFileSync(f.path, JSON.stringify(saved));
    chmodSync(f.path, 0o644);
    assert.throws(() => sharedRunnerMcp(f.workspace, f.dir, 7432), /권한/);
    assert.ok(mcp.token);
  } finally { f.close(); }
});

test('engine MCP options keep the bearer out of argv and config text', () => {
  const f = fixture();
  try {
    const mcp = sharedRunnerMcp(f.workspace, f.dir, 7432);
    const codex = codexMcpProcess(mcp);
    assert.equal(codex.args[0], 'app-server');
    assert.equal(codex.args.join(' ').includes(mcp.token!), false);
    assert.equal(codex.args.join(' ').includes('env_http_headers'), true);
    const flags = codex.args.filter(arg => arg.startsWith('mcp_servers.agent-desk-runtime.'));
    assert.ok(flags.includes('mcp_servers.agent-desk-runtime.enabled=true'));
    assert.ok(flags.includes('mcp_servers.agent-desk-runtime.disabled_tools=[]'));
    const enabled = flags.find(arg => arg.startsWith('mcp_servers.agent-desk-runtime.enabled_tools='))!;
    assert.ok(JSON.parse(enabled.split('=').slice(1).join('=')).includes('desk_reply'));
    assert.ok(JSON.parse(enabled.split('=').slice(1).join('=')).includes('desk_request'));
    const prior = new Map([
      ['mcp_servers.agent-desk-runtime.enabled', 'false'],
      ['mcp_servers.agent-desk-runtime.enabled_tools', '["desk_post"]'],
      ['mcp_servers.agent-desk-runtime.disabled_tools', '["desk_reply"]'],
      ['mcp_servers.akb.enabled', 'false'],
    ]);
    for (const flag of flags) { const at = flag.indexOf('='); prior.set(flag.slice(0, at), flag.slice(at + 1)); }
    assert.equal(prior.get('mcp_servers.agent-desk-runtime.enabled'), 'true');
    assert.equal(prior.get('mcp_servers.agent-desk-runtime.disabled_tools'), '[]');
    assert.ok(JSON.parse(prior.get('mcp_servers.agent-desk-runtime.enabled_tools')!).includes('desk_reply'));
    assert.equal(prior.get('mcp_servers.akb.enabled'), 'false');
    assert.equal(codex.env.AGENT_DESK_RUNNER_MCP_AUTH === `Bearer ${mcp.token}`, true);
    const claude = claudeMcpOptions(mcp);
    assert.equal(JSON.stringify(claude.mcpServers).includes(mcp.token!), false);
    assert.equal(claude.env?.AGENT_DESK_RUNNER_MCP_AUTH === `Bearer ${mcp.token}`, true);
    assert.equal((claude.mcpServers['agent-desk-runtime'] as any).headers.Authorization,
      '${AGENT_DESK_RUNNER_MCP_AUTH}');
    const agy = agyMcpServers({ ...mcp, sessionCredential: 'sess-cred' }, { url: 'http://127.0.0.1:7432/v1/connector-mcp', token: 'conn-tok' });
    assert.deepEqual(agy, [
      {
        type: 'http', name: 'agent-desk-runtime', url: mcp.url,
        headers: [
          { name: 'Authorization', value: `Bearer ${mcp.token}` },
          { name: 'x-workspace-id', value: mcp.workspaceId! },
          { name: 'x-desk-session', value: 'sess-cred' },
        ],
      },
      {
        type: 'http', name: 'agent-desk-connections', url: 'http://127.0.0.1:7432/v1/connector-mcp',
        headers: [{ name: 'Authorization', value: 'Bearer conn-tok' }],
      },
    ]);
    assert.throws(() => agyMcpServers({ url: mcp.url, token: mcp.token }), /작업공간 ID/);
  } finally { f.close(); }
});

test('managed credential reaches only its authenticated workspace MCP route', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-managed-route-'));
  const store = new Store(join(dir, 'workspace.db'));
  // A skill store of its own: the default would write the plugin skeleton into this checkout's data.
  const hub = new Hub(store, { skills: new SkillStore(join(dir, 'skills-home')), runner: () => ({ connected: true, id: 'fixture', engines: new Set(),
    has: () => false, handle: () => {} }) });
  const workspace = new SharedWorkspace(hub);
  const server = workspace.server();
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const mcp = sharedRunnerMcp(workspace, dir, port);
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const post = (headers: Record<string, string>, request = body) => fetch(mcp.url, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: request,
    });
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ authorization: `Bearer ${mcp.token}` })).status, 409);
    const reply = await post({ authorization: `Bearer ${mcp.token}`, 'x-workspace-id': mcp.workspaceId! });
    assert.equal(reply.status, 200);
    const result = await reply.json() as { result: { tools: { name: string }[] } };
    assert.equal(result.result.tools.some(tool => tool.name === 'desk_reply'), true);
    for (const name of ['desk_search_messages','desk_read_message'])
      assert.ok(result.result.tools.some(tool => tool.name === name));
    const headers = { authorization: `Bearer ${mcp.token}`, 'x-workspace-id': mcp.workspaceId! };
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await post(headers, JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:args}}));
      assert.equal(response.status,200);
      return (await response.json() as any).result;
    };
    const task = hub.external.attachExternal({title:'검색 대상',summary:'시작',cwd:dir});
    const session = store.latestSession(task.id)!;
    const contents = '가'.repeat(7999) + '🔍검색 대상';
    const first = store.addEvent(session.id,task.id,'assistant',{text:contents});
    const second = store.addEvent(session.id,task.id,'user',{text:'검색 대상 후속'});
    const toolEvent = store.addEvent(session.id,task.id,'tool_result',{text:'검색 대상 비공개 도구 결과'});
    const search = async (extra: Record<string,unknown>) => JSON.parse((await call('desk_search_messages',{query:'검색 대상',limit:1,...extra})).content[0].text);
    const latest = await search({});
    assert.equal(latest.results[0].event_id,second.id);
    const older = await search({before:latest.next_before,task_id:task.id});
    assert.equal(older.results[0].event_id,first.id);
    assert.match(older.results[0].excerpt,/검색 대상/);
    assert.equal(older.next_before,null);
    assert.deepEqual((await search({project_id:'elsewhere'})).results,[]);
    const read = (extra: Record<string,unknown>) => call('desk_read_message',{task_id:task.id,event_id:first.id,...extra});
    const part = JSON.parse((await read({})).content[0].text);
    assert.equal((await read({offset:part.next_offset})).isError,true);
    const rest = JSON.parse((await read({offset:part.next_offset,message_version:part.message_version})).content[0].text);
    assert.equal(part.text.length,7999);
    assert.equal(part.text+rest.text,contents);
    assert.equal(rest.message_version,part.message_version);
    assert.equal(rest.next_offset,null);
    store.updateAssistantEvent(first.id,{text:'수정된 원문'});
    const changed = await read({offset:part.next_offset,message_version:part.message_version});
    assert.equal(changed.isError,true);
    assert.match(changed.content[0].text,/원문이 변경.*처음부터 다시 읽으세요/);
    const restarted = JSON.parse((await read({offset:0})).content[0].text);
    assert.equal(restarted.text,'수정된 원문');
    assert.notEqual(restarted.message_version,part.message_version);
    store.importEvents(session.id,task.id,[{kind:'user',ts:first.ts,payload:{text:'인계된 과거 기록'}}]);
    assert.equal((await search({query:'인계된 과거'})).results[0].task_id,task.id);
    assert.equal(store.listFeed(10,undefined,{q:'인계된 과거'}).length,0);
    const stamp = '2026-12-01T00:00:00.000Z';
    const eventA = store.addEvent(session.id,task.id,'user',{text:'시간순 A'},stamp);
    const eventB = store.addEvent(session.id,task.id,'user',{text:'시간순 B'},stamp);
    store.importEvents(session.id,task.id,[{kind:'user',ts:'2020-01-01T00:00:00.000Z',payload:{text:'시간순 과거'}}]);
    const firstPage = await search({query:'시간순'});
    assert.equal(firstPage.results[0].event_id,eventB.id);
    store.deleteUserEvent(task.id,eventB.id);
    const nextPage = await search({query:'시간순',before:firstPage.next_before});
    assert.equal(nextPage.results[0].event_id,eventA.id);
    const finalPage = await search({query:'시간순',before:nextPage.next_before});
    assert.equal(finalPage.results[0].excerpt,'시간순 과거');
    assert.equal(finalPage.next_before,null);
    assert.equal((await read({task_id:'other-task'})).isError,true);
    assert.equal((await read({event_id:toolEvent.id})).isError,true);
    assert.equal((await call('desk_search_messages',{query:' '})).isError,true);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    hub.dispose(); store.database.close(); rmSync(dir, { recursive: true, force: true });
  }
});
