import assert from 'node:assert/strict';
import { signRequest, toolFields } from '../../hub/src/request-proof.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { request as httpRequest, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { Store } from '../../hub/src/db.ts';
import { Hub } from '../../hub/src/hub.ts';
import { SkillStore } from '../../hub/src/skills.ts';
import { handleWorkspaceBroker, handleBrokerMcp, closeRequestBroker } from '../../hub/src/request-broker.ts';
import { HttpError } from '../../hub/src/errors.ts';
import type { WorkspaceLinks } from '../../hub/src/workspace-links.ts';
import { WorkspaceLinks as WorkspaceLinksRuntime } from '../../hub/src/workspace-links.ts';
import { SharedWorkspace } from '../../hub/src/shared-workspace.ts';
import { workspaceApi } from '../../hub/src/workspace-api.ts';
import { Access } from '../../hub/src/access.ts';
import { createHttpServer } from '../../hub/src/http.ts';

function owner(name: string) {
  const dir = mkdtempSync(join(tmpdir(), `desk-broker-${name}-`));
  const store = new Store(join(dir, 'owner.db'));
  store.database.exec('CREATE TABLE workspace_identity (id TEXT PRIMARY KEY)');
  store.database.prepare('INSERT INTO workspace_identity VALUES (?)').run(dir);
  const sent: unknown[] = [];
  const hub = new Hub(store, { skills: new SkillStore(join(dir, 'skills')),
    runner: () => ({ connected: true, id: name, engines: new Set(['claude']), agyMcpSupported: true, has: () => false,
      handle: command => { sent.push(command); } }) });
  const project = hub.createProject(name, dir);
  const task = hub.createTask(project.id, `${name} task`, '일하세요', 'default', 'claude');
  const session = store.latestSession(task.id)!;
  hub.busy.delete(session.id);
  return { dir, store, hub, task, session, sent, close() { hub.dispose(); store.database.close(); rmSync(dir, { recursive: true, force: true }); } };
}
function peer(o: ReturnType<typeof owner>) {
  return { workspace_id:o.dir, project_id:o.task.project_id, task_id: o.task.id, session_id: o.session.id, project_name: o.task.project_name,
    seq: o.task.seq, title: o.task.title, cwd: o.session.cwd };
}
function rpc(links: WorkspaceLinks, body: unknown, credential?:string) {
  const req = { method: 'POST', headers:credential?{'x-desk-session':credential}:{} } as IncomingMessage;
  const res = new EventEmitter() as ServerResponse & { output?: string };
  res.writeHead = (() => res) as ServerResponse['writeHead'];
  res.end = ((chunk?: string) => { res.output = chunk; res.emit('close'); return res; }) as ServerResponse['end'];
  return handleBrokerMcp(links, 'origin', body, req, res).then(handled => {
    assert.equal(handled, true);
    return JSON.parse(res.output!).result as { content: { text: string }[]; isError?: boolean };
  });
}

test('cross-source request keeps approval at origin, delivery and final turn at target, and replays once', async () => {
  const from = owner('from'), to = owner('to'), gateway = new Store(':memory:');
  to.store.updateSession(to.session.id, { engine_session_id: 'target-engine-session' });
  let replySource = '';
  const links = { database: gateway.database, list: () => [{ id: 'origin' }, { id: 'target' }],
    trustedCall: async (id: string, path: string, body: Record<string, unknown>) => {
      try { return (id === 'origin' ? from.hub : to.hub).atomic(() =>
        handleWorkspaceBroker(id === 'origin' ? from.hub : to.hub, path.split('/').at(-1)!, body)); }
      catch (e) { return { status: e instanceof HttpError ? e.status : 500, body: { error: e instanceof Error ? e.message : String(e) } }; }
    },
    proxyMcp: async (source: string, _req: unknown, res: ServerResponse, body: any) => {
      assert.equal(body.params.name, 'desk_reply');
      replySource = source;
      const a = body.params.arguments;
      to.hub.requests.replyRequest(a.question_id, a.answer, a.session_id);
      res.writeHead(200).end(JSON.stringify({ jsonrpc: '2.0', id: body.id,
        result: { content: [{ type: 'text', text: '전달했습니다' }] } }));
    },
  } as unknown as WorkspaceLinks;
  try {
    from.hub.addEvent(from.session.id, from.task.id, 'user', { text: '대상에게 물어봐 주세요' });
    const args = { to: `@${to.task.project_name}#${to.task.seq}`, question: '결과를 알려 주세요', task_id: from.task.id, timeout_sec: 1 };
    const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desk_request', arguments: args } };
    const first = await rpc(links, request);
    const match = /question_id: "([^"]+)"/.exec(first.content[0].text)!;
    assert.ok(match);
    const id = match[1];
    assert.equal(from.store.getRequest(id)?.status, 'approval');
    assert.equal(to.store.getRequest(id), undefined);
    assert.equal(from.store.pendingApprovals().length, 1);
    from.hub.addEvent(from.session.id, from.task.id, 'user', { text: '다른 에이전트의 질문',
      request: { id: 'inbound', task_id: to.task.id, from: 'to', title: 'to' } });
    const again = await rpc(links, request);
    assert.match(again.content[0].text, new RegExp(id));
    assert.equal(from.store.pendingApprovals().length, 1);
    from.hub.resolveApproval(from.store.pendingApprovals()[0].id, true);
    const waiting = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'desk_wait_answer', arguments: { question_id: id, timeout_sec: 1 } } };
    const pending = rpc(links, waiting);
    const targetRequest = await new Promise<ReturnType<typeof to.store.getRequest>>((resolve, reject) => {
      const until = Date.now() + 1000;
      const check = () => { const r = to.store.getRequest(id); if (r) resolve(r);
        else if (Date.now() > until) reject(Error('target did not receive')); else setTimeout(check, 10); };
      check();
    });
    assert.equal(targetRequest?.status, 'running');
    assert.equal(handleWorkspaceBroker(to.hub, 'lookup', { kind: 'request', id }).status, 404,
      'the target copy must not look like the owner of desk_wait_answer');
    const event = to.store.listEvents(to.task.id).find(e => e.kind === 'user' && (e.payload as any).request?.id === id);
    assert.ok(event);
    assert.match((to.sent.at(-1) as { prompt: string }).prompt, new RegExp(id));
    to.hub.addEvent(to.session.id, to.task.id, 'assistant', { text: '최종 답변' });
    await rpc(links, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'desk_reply',
      arguments: { question_id: id, answer: '명시적 답변', session_id: 'target-engine-session' } } });
    assert.equal(replySource, 'target');
    to.hub.requests.answerRequests(to.session.id);
    const answered = await pending;
    assert.match(answered.content[0].text, /명시적 답변/);
    assert.equal(from.store.getRequest(id)?.status, 'answered');
    assert.equal(to.store.getRequest(id)?.status, 'answered');
    assert.equal(to.store.listEvents(to.task.id).filter(e => e.kind === 'user' && (e.payload as any).request?.id === id).length, 1);
    const completedRetry = await rpc(links, request);
    assert.match(completedRetry.content[0].text, /명시적 답변/);
    assert.equal(from.store.pendingApprovals().length, 0);
  } finally { await closeRequestBroker(links); gateway.database.close(); from.close(); to.close(); }
});

test('desk_wait_answer for a user question routes to its owning workspace', async () => {
  const from = owner('question-origin'), other = owner('question-other'), gateway = new Store(':memory:');
  const questionId = randomUUID();
  from.store.createQuestion({ id: questionId, task_id: from.task.id, session_id: from.session.id,
    text: '사용자 질문', status: 'answered', answer: '사용자 답', created_at: new Date().toISOString(), answered_at: new Date().toISOString() });
  let proxied = '';
  const links = { database: gateway.database, list: () => [{ id: 'origin' }, { id: 'other' }],
    trustedCall: async (id: string, path: string, body: Record<string, unknown>) => {
      try { const hub = id === 'origin' ? from.hub : other.hub;
        return hub.atomic(() => handleWorkspaceBroker(hub, path.split('/').at(-1)!, body)); }
      catch (e) { return { status: e instanceof HttpError ? e.status : 500, body: { error: e instanceof Error ? e.message : String(e) } }; }
    },
    proxyMcp: async (source: string, _req: unknown, res: ServerResponse) => {
      proxied = source;
      res.writeHead(200).end(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: '사용자 답변:\n사용자 답' }] } }));
    } } as unknown as WorkspaceLinks;
  try {
    const answer = await rpc(links, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'desk_wait_answer',
      arguments: { question_id: questionId, timeout_sec: 1 } } });
    assert.equal(proxied, 'origin');
    assert.match(answer.content[0].text, /사용자 답/);
  } finally { await closeRequestBroker(links); gateway.database.close(); from.close(); other.close(); }
});

test('cross-source approval denial never reaches target; only a verified user mention skips approval', () => {
  const from = owner('asking'), to = owner('answering');
  try {
    const id = randomUUID();
    const r = from.hub.requests.requestCross(id, { text: '질문', fromTaskId: from.task.id, target: peer(to), explicitMention: true });
    assert.equal(r.status, 'approval');
    from.hub.resolveApproval(r.approval_id!, false, '지금은 안 됩니다');
    assert.equal(from.store.getRequest(id)?.status, 'denied');
    assert.equal(to.store.getRequest(id), undefined);
    from.hub.addEvent(from.session.id, from.task.id, 'user', { text: `@answering#${to.task.seq}에게 질문하세요`, request_mentions:[{name:'answering',workspace_id:to.dir,project_id:to.task.project_id}] });
    const next = from.hub.requests.requestCross(randomUUID(), { text: '질문 2', fromTaskId: from.task.id, target: peer(to), explicitMention: true });
    assert.equal(next.status, 'queued');
    assert.equal(next.approval_id, null);
  } finally { from.close(); to.close(); }
});

test('cross-source stale or unbound mentions require approval after target-side name reuse', () => {
  const from=owner('binding-origin'), to=owner('binding-target');
  try {
    const original=peer(to);
    from.hub.addEvent(from.session.id,from.task.id,'user',{text:`@binding-target#1에 물어보세요`,
      request_mentions:[{name:'binding-target',workspace_id:to.dir,project_id:to.task.project_id}]});
    to.hub.renameProject(to.task.project_id,'renamed-target');
    const replacementProject=to.hub.createProject('binding-target',to.dir);
    const replacement=to.hub.createTask(replacementProject.id,'replacement','실행','default','claude');
    const current={...peer(to),task_id:replacement.id,project_id:replacementProject.id,project_name:'binding-target',seq:replacement.seq};
    const stale=from.hub.requests.requestCross(randomUUID(),{text:'대상이 달라진 이전 멘션',fromTaskId:from.task.id,target:current,explicitMention:true});
    assert.equal(stale.status,'approval'); assert.ok(stale.approval_id);
    from.hub.addEvent(from.session.id,from.task.id,'user',{text:'@binding-target#1에 물어보세요'});
    const unbound=from.hub.requests.requestCross(randomUUID(),{text:'대상 근거 없는 과거 형식',fromTaskId:from.task.id,target:current,explicitMention:true});
    assert.equal(unbound.status,'approval');
    from.hub.addEvent(from.session.id,from.task.id,'user',{text:'@binding-target#1에 다시 물어보세요',
      request_mentions:[{name:'binding-target',workspace_id:to.dir,project_id:replacementProject.id}]});
    const verified=from.hub.requests.requestCross(randomUUID(),{text:'현재 대상이 확인된 새 멘션',fromTaskId:from.task.id,target:current,explicitMention:true});
    assert.equal(verified.status,'queued'); assert.equal(verified.approval_id,null);
    from.hub.addEvent(from.session.id,from.task.id,'user',{text:'@binding-target#1에 물어보세요',
      request_mentions:[{name:'binding-target',workspace_id:'different-workspace',project_id:replacementProject.id}]});
    const wrongWorkspace=from.hub.requests.requestCross(randomUUID(),{text:'다른 작업공간의 같은 식별자',fromTaskId:from.task.id,target:current,explicitMention:true});
    assert.equal(wrongWorkspace.status,'approval');
    assert.notEqual(original.project_id,current.project_id);
  } finally {from.close();to.close();}
});

test('cross-source receive accepts an Antigravity target and queues without steering', () => {
  const from = owner('agy-asker'), to = owner('agy-target');
  try {
    to.store.database.prepare('UPDATE session SET engine=? WHERE id=?').run('agy', to.session.id);
    const id = randomUUID();
    const r = to.hub.requests.receiveCross(id, { text: '질문', from: peer(from), toTaskId: to.task.id });
    assert.equal(r.to_task_id, to.task.id);
    assert.equal(to.store.getRequest(id)?.id, id);
  } finally { from.close(); to.close(); }
});

test('cross-source receive replays a matching old request and accepts new requests after target changes to Antigravity', () => {
  const from = owner('agy-replay-asker'), to = owner('agy-replay-target');
  try {
    const id = randomUUID();
    const input = { text: '기존 질문', from: peer(from), toTaskId: to.task.id };
    const original = to.hub.requests.receiveCross(id, input);
    to.store.database.prepare('UPDATE session SET engine=? WHERE id=?').run('agy', to.session.id);
    assert.deepEqual(to.hub.requests.receiveCross(id, input), original);
    assert.throws(() => to.hub.requests.receiveCross(id, { ...input, text: '바뀐 질문' }), /같은 요청 ID의 내용이 바뀌었습니다/);
    const nextId = randomUUID();
    assert.equal(to.hub.requests.receiveCross(nextId, input).id, nextId);
  } finally { from.close(); to.close(); }
});

test('a later user mention does not approve an earlier cross-source request', async () => {
  const from = owner('mention-race-origin'), to = owner('mention-race-target'), gateway = new Store(':memory:');
  let addedLaterMention = false;
  const links = { database: gateway.database, list: () => [{ id: 'origin' }, { id: 'target' }],
    trustedCall: async (id: string, path: string, body: Record<string, unknown>) => {
      try {
        const hub = id === 'origin' ? from.hub : to.hub;
        const response = hub.atomic(() => handleWorkspaceBroker(hub, path.split('/').at(-1)!, body));
        if (id === 'target' && path.endsWith('/lookup') && body.kind === 'target' && !addedLaterMention) {
          addedLaterMention = true;
          from.hub.addEvent(from.session.id, from.task.id, 'user', { text: `@${to.task.project_name}#${to.task.seq}에게 물어보세요`, request_mentions:[{name:to.task.project_name,workspace_id:to.dir,project_id:to.task.project_id}] });
        }
        return response;
      } catch (e) { return { status: e instanceof HttpError ? e.status : 500, body: { error: e instanceof Error ? e.message : String(e) } }; }
    }, proxyMcp: async () => { throw Error('unexpected proxy'); } } as unknown as WorkspaceLinks;
  try {
    from.hub.addEvent(from.session.id, from.task.id, 'user', { text: '먼저 알아봐 주세요' });
    const response = await rpc(links, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desk_request',
      arguments: { to: `@${to.task.project_name}#${to.task.seq}`, question: '원래 질문', task_id: from.task.id, timeout_sec: 1 } } });
    assert.equal(addedLaterMention, true);
    const id = /question_id: "([^"]+)"/.exec(response.content[0].text)![1];
    assert.equal(from.store.getRequest(id)?.status, 'approval');
    assert.equal(from.store.pendingApprovals().length, 1);
    assert.equal(to.store.getRequest(id), undefined);
  } finally { await closeRequestBroker(links); gateway.database.close(); from.close(); to.close(); }
});

test('cross-source cycle detection includes local requests between remote edges', async () => {
  const from = owner('cycle-origin'), to = owner('cycle-target'), gateway = new Store(':memory:');
  const middle = to.hub.createTask(to.task.project_id, 'middle task', '일하세요', 'default', 'claude');
  const middleSession = to.store.latestSession(middle.id)!;
  to.hub.busy.delete(middleSession.id);
  const links = { database: gateway.database, list: () => [{ id: 'origin' }, { id: 'target' }],
    trustedCall: async (id: string, path: string, body: Record<string, unknown>) => {
      try { const hub = id === 'origin' ? from.hub : to.hub;
        return hub.atomic(() => handleWorkspaceBroker(hub, path.split('/').at(-1)!, body)); }
      catch (e) { return { status: e instanceof HttpError ? e.status : 500, body: { error: e instanceof Error ? e.message : String(e) } }; }
    }, proxyMcp: async () => { throw Error('unexpected proxy'); } } as unknown as WorkspaceLinks;
  try {
    from.hub.addEvent(from.session.id, from.task.id, 'user', { text: `@${to.task.project_name}#${to.task.seq}에게 물어보세요`, request_mentions:[{name:to.task.project_name,workspace_id:to.dir,project_id:to.task.project_id}] });
    const first = await rpc(links, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desk_request',
      arguments: { to: to.task.id, question: 'A에서 B로', task_id: from.task.id, timeout_sec: 1 } } });
    const firstId = /question_id: "([^"]+)"/.exec(first.content[0].text)![1];
    assert.equal(to.store.getRequest(firstId)?.status, 'running');
    const local = to.hub.requests.request({ to: middle.id, text: 'B에서 C로', fromTaskId: to.task.id });
    assert.equal(local.status, 'approval');
    to.hub.resolveApproval(local.approval_id!, true);
    assert.equal(to.store.getRequest(local.id)?.status, 'running');
    const last = await rpc(links, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'desk_request',
      arguments: { to: from.task.id, question: 'C에서 A로', task_id: middle.id, timeout_sec: 1 } } });
    assert.match(last.content[0].text, /서로 답을 기다리는 질문/);
    assert.equal(to.store.pendingApprovals().length, 0);
  } finally { await closeRequestBroker(links); gateway.database.close(); from.close(); to.close(); }
});

test('approval-time cross requests are checked again before first delivery', async () => {
  const from = owner('late-cycle-origin'), to = owner('late-cycle-target'), gateway = new Store(':memory:');
  const middle = to.hub.createTask(to.task.project_id, 'middle task', '일하세요', 'default', 'claude');
  to.hub.busy.delete(to.store.latestSession(middle.id)!.id);
  const links = { database: gateway.database, list: () => [{ id: 'origin' }, { id: 'target' }],
    trustedCall: async (id: string, path: string, body: Record<string, unknown>) => {
      try { const hub = id === 'origin' ? from.hub : to.hub;
        return hub.atomic(() => handleWorkspaceBroker(hub, path.split('/').at(-1)!, body)); }
      catch (e) { return { status: e instanceof HttpError ? e.status : 500, body: { error: e instanceof Error ? e.message : String(e) } }; }
    }, proxyMcp: async () => { throw Error('unexpected proxy'); } } as unknown as WorkspaceLinks;
  const ask = (taskId: string, targetId: string, text: string, id: number) => rpc(links,
    { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'desk_request',
      arguments: { to: targetId, question: text, task_id: taskId, timeout_sec: 1 } } });
  try {
    const ab = /question_id: "([^"]+)"/.exec((await ask(from.task.id, to.task.id, 'A에서 B로', 1)).content[0].text)![1];
    const ca = /question_id: "([^"]+)"/.exec((await ask(middle.id, from.task.id, 'C에서 A로', 2)).content[0].text)![1];
    const bc = to.hub.requests.request({ to: middle.id, text: 'B에서 C로', fromTaskId: to.task.id });
    assert.equal(from.store.getRequest(ab)?.status, 'approval');
    assert.equal(to.store.getRequest(ca)?.status, 'approval');
    assert.equal(bc.status, 'approval');
    from.hub.resolveApproval(from.store.getRequest(ab)!.approval_id!, true);
    to.hub.resolveApproval(to.store.getRequest(ca)!.approval_id!, true);
    to.hub.resolveApproval(bc.approval_id!, true);
    const answer = await rpc(links, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'desk_wait_answer',
      arguments: { question_id: ab, timeout_sec: 1 } } });
    assert.match(answer.content[0].text, /서로 답을 기다리는 질문/);
    assert.equal(from.store.getRequest(ab)?.status, 'failed');
    assert.equal(to.store.getRequest(ab), undefined, 'an uncreated target copy must not be delivered');
  } finally { await closeRequestBroker(links); gateway.database.close(); from.close(); to.close(); }
});

test('a lost receive reply reuses the delivered target request', async () => {
  const from = owner('lost-reply-origin'), to = owner('lost-reply-target'), gateway = new Store(':memory:');
  to.store.updateSession(to.session.id, { engine_session_id: 'lost-reply-engine' });
  let loseReply = true;
  const links = { database: gateway.database, list: () => [{ id: 'origin' }, { id: 'target' }],
    trustedCall: async (id: string, path: string, body: Record<string, unknown>) => {
      try {
        const hub = id === 'origin' ? from.hub : to.hub;
        const action = path.split('/').at(-1)!;
        const result = hub.atomic(() => handleWorkspaceBroker(hub, action, body));
        if (id === 'target' && action === 'receive' && loseReply) {
          loseReply = false;
          return { status: 503, body: { error: 'reply lost after receive' } };
        }
        return result;
      } catch (e) { return { status: e instanceof HttpError ? e.status : 500, body: { error: e instanceof Error ? e.message : String(e) } }; }
    }, proxyMcp: async () => { throw Error('unexpected proxy'); } } as unknown as WorkspaceLinks;
  try {
    from.hub.addEvent(from.session.id, from.task.id, 'user', { text: `@${to.task.project_name}#${to.task.seq}에게 물어보세요`, request_mentions:[{name:to.task.project_name,workspace_id:to.dir,project_id:to.task.project_id}] });
    const first = await rpc(links, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desk_request',
      arguments: { to: to.task.id, question: '한 번만 전달', task_id: from.task.id, timeout_sec: 1 } } });
    const id = /question_id: "([^"]+)"/.exec(first.content[0].text)![1];
    assert.equal(to.store.getRequest(id)?.status, 'running');
    assert.equal(to.store.listEvents(to.task.id).filter(e => e.kind === 'user' && (e.payload as any).request?.id === id).length, 1);
    const waiting = rpc(links, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'desk_wait_answer',
      arguments: { question_id: id, timeout_sec: 2 } } });
    to.hub.requests.replyRequest(id, '한 번 보낸 답', 'lost-reply-engine');
    to.hub.requests.answerRequests(to.session.id);
    assert.match((await waiting).content[0].text, /한 번 보낸 답/);
    assert.equal(from.store.getRequest(id)?.status, 'answered');
    assert.equal(to.store.listEvents(to.task.id).filter(e => e.kind === 'user' && (e.payload as any).request?.id === id).length, 1);
  } finally { await closeRequestBroker(links); gateway.database.close(); from.close(); to.close(); }
});

test('ambiguous @project target is rejected before any approval card is created', async () => {
  const from = owner('origin'), first = owner('duplicate'), second = owner('duplicate'), gateway = new Store(':memory:');
  const hubs: Record<string, Hub> = { origin: from.hub, first: first.hub, second: second.hub };
  const links = { database: gateway.database, list: () => Object.keys(hubs).map(id => ({ id })),
    trustedCall: async (id: string, path: string, body: Record<string, unknown>) => {
      try { return hubs[id].atomic(() => handleWorkspaceBroker(hubs[id], path.split('/').at(-1)!, body)); }
      catch (e) { return { status: e instanceof HttpError ? e.status : 500, body: { error: e instanceof Error ? e.message : String(e) } }; }
    }, proxyMcp: async () => { throw Error('unexpected proxy'); } } as unknown as WorkspaceLinks;
  try {
    const answer = await rpc(links, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desk_request',
      arguments: { to: '@duplicate#1', question: '질문', task_id: from.task.id, timeout_sec: 1 } } });
    assert.equal(answer.isError, true);
    assert.match(answer.content[0].text, /여러 작업공간/);
    assert.equal(from.store.pendingApprovals().length, 0);
  } finally { await closeRequestBroker(links); gateway.database.close(); from.close(); first.close(); second.close(); }
});

test('target outage leaves a durable pending request and wait delivers it after reconnect', async () => {
  const from = owner('outage-origin'), to = owner('outage-target'), gateway = new Store(':memory:');
  to.store.updateSession(to.session.id, { engine_session_id: 'outage-engine' });
  let targetOnline = false;
  const links = { database: gateway.database, list: () => [{ id: 'origin' }, { id: 'target' }],
    trustedCall: async (id: string, path: string, body: Record<string, unknown>) => {
      const action = path.split('/').at(-1)!;
      if (id === 'target' && action === 'receive' && !targetOnline) return { status: 503, body: { error: 'target offline' } };
      try { const hub = id === 'origin' ? from.hub : to.hub;
        return hub.atomic(() => handleWorkspaceBroker(hub, action, body)); }
      catch (e) { return { status: e instanceof HttpError ? e.status : 500, body: { error: e instanceof Error ? e.message : String(e) } }; }
    }, proxyMcp: async () => { throw Error('unexpected proxy'); } } as unknown as WorkspaceLinks;
  try {
    from.hub.addEvent(from.session.id, from.task.id, 'user', { text: `@outage-target#1에게 확인하세요`, request_mentions:[{name:'outage-target',workspace_id:to.dir,project_id:to.task.project_id}] });
    const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desk_request',
      arguments: { to: '@outage-target#1', question: '상태?', task_id: from.task.id, timeout_sec: 1 } } };
    const pending = await rpc(links, request);
    const id = /question_id: "([^"]+)"/.exec(pending.content[0].text)![1];
    assert.equal(from.store.getRequest(id)?.status, 'queued');
    assert.equal(to.store.getRequest(id), undefined);
    targetOnline = true;
    const waiting = rpc(links, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'desk_wait_answer',
      arguments: { question_id: id, timeout_sec: 1 } } });
    await new Promise<void>((resolve, reject) => {
      const until = Date.now() + 1000;
      const check = () => { if (to.store.getRequest(id)) resolve();
        else if (Date.now() > until) reject(Error('delivery did not recover')); else setTimeout(check, 10); };
      check();
    });
    to.hub.requests.replyRequest(id, '복구 후 답변', 'outage-engine');
    to.hub.requests.answerRequests(to.session.id);
    assert.match((await waiting).content[0].text, /복구 후 답변/);
    assert.equal(from.store.getRequest(id)?.status, 'answered');
  } finally { await closeRequestBroker(links); gateway.database.close(); from.close(); to.close(); }
});

test('same-source request keeps the owner MCP path', async () => {
  const ownerHub = owner('same'), gateway = new Store(':memory:');
  let proxied = '';
  const links = { database: gateway.database, list: () => [{ id: 'same' }],
    trustedCall: async (_id: string, path: string, body: Record<string, unknown>) => {
      try { return ownerHub.hub.atomic(() => handleWorkspaceBroker(ownerHub.hub, path.split('/').at(-1)!, body)); }
      catch (e) { return { status: e instanceof HttpError ? e.status : 500, body: { error: e instanceof Error ? e.message : String(e) } }; }
    },
    proxyMcp: async (source: string, _req: unknown, res: ServerResponse) => {
      proxied = source;
      res.writeHead(200).end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '기존 경로' }] } }));
    } } as unknown as WorkspaceLinks;
  try {
    const answer = await rpc(links, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desk_request',
      arguments: { to: ownerHub.task.id, question: '질문', task_id: ownerHub.task.id, timeout_sec: 1 } } });
    assert.equal(proxied, 'same');
    assert.equal(answer.content[0].text, '기존 경로');
  } finally { await closeRequestBroker(links); gateway.database.close(); ownerHub.close(); }
});

test('closing the broker releases an active long MCP wait before its database closes', async () => {
  const from = owner('closing-origin'), to = owner('closing-target'), gateway = new Store(':memory:');
  const links = { database: gateway.database, list: () => [{ id: 'origin' }, { id: 'target' }],
    trustedCall: async (id: string, path: string, body: Record<string, unknown>) => {
      try { const hub = id === 'origin' ? from.hub : to.hub;
        return hub.atomic(() => handleWorkspaceBroker(hub, path.split('/').at(-1)!, body)); }
      catch (e) { return { status: e instanceof HttpError ? e.status : 500, body: { error: e instanceof Error ? e.message : String(e) } }; }
    }, proxyMcp: async () => { throw Error('unexpected proxy'); } } as unknown as WorkspaceLinks;
  try {
    const waiting = rpc(links, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desk_request',
      arguments: { to: '@closing-target#1', question: '질문', task_id: from.task.id, timeout_sec: 600 } } });
    await new Promise<void>((resolve, reject) => {
      const until = Date.now() + 1000;
      const check = () => { if (from.store.pendingApprovals().length) resolve();
        else if (Date.now() > until) reject(Error('approval was not created')); else setTimeout(check, 10); };
      check();
    });
    await closeRequestBroker(links);
    assert.match((await waiting).content[0].text, /아직 답이 없습니다/);
  } finally { await closeRequestBroker(links); gateway.database.close(); from.close(); to.close(); }
});

test('HTTP gateway sends a cross-source MCP request through authenticated workspaces and returns its explicit reply', async t => {
  const from = owner('http-origin'), to = owner('http-target'), offline = owner('http-offline');
  to.store.updateSession(to.session.id, { engine_session_id: 'http-target-engine' });
  const gatewayDir = mkdtempSync(join(tmpdir(), 'desk-broker-gateway-'));
  const gatewayStore = new Store(join(gatewayDir, 'gateway.db'));
  const gatewayHub = new Hub(gatewayStore, { skills: new SkillStore(join(gatewayDir, 'skills')),
    runner: () => ({ connected: true, id: 'gateway-only', engines: new Set<string>(), has: () => false,
      handle: () => { throw Error('gateway executed a task'); } }) });
  const links = new WorkspaceLinksRuntime(gatewayStore);
  const originWorkspace = new SharedWorkspace(from.hub, undefined, { localAuthority: true });
  const targetWorkspace = new SharedWorkspace(to.hub);
  const offlineWorkspace = new SharedWorkspace(offline.hub);
  const originServer = originWorkspace.server(), targetServer = targetWorkspace.server(), offlineServer = offlineWorkspace.server();
  let gatewayServer: Server | undefined;
  let offlineListening = false;
  const listen = (server: Server) => new Promise<string>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject);
      resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`); });
  });
  const stop = (server: Server) => new Promise<void>(resolve => {
    server.closeAllConnections(); server.close(() => resolve());
  });
  try {
    const originUrl = await listen(originServer), targetUrl = await listen(targetServer);
    const originToken = originWorkspace.grant('gateway').token;
    const targetToken = targetWorkspace.grant('gateway').token;
    const localId = await links.configureLocal(originUrl, originToken);
    await links.attach({ name: 'target', url: targetUrl, token: targetToken });
    gatewayServer = createHttpServer(gatewayHub, new Access(join(gatewayDir, 'access-token'), 4317),
      join(gatewayDir, 'uploads'), { workspaces: links, localAuthorityId: localId });
    const gatewayUrl = await listen(gatewayServer);
    const endpoint = (url: string, headers: Record<string, string> = {}) =>
      (id: number, name: string, args: Record<string, unknown>, credential?: string) => fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers, ...(credential && {'x-desk-session':credential}) },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      }).then(async response => ({ status: response.status, body: await response.json() as any }));
    const tool = endpoint(`${gatewayUrl}/mcp`);
    await t.test('conversation search and read stay in the workspace serving each MCP endpoint', async () => {
      const runtime = targetWorkspace.grant('agent-desk-runtime', true);
      const sharedTool = endpoint(`${targetUrl}/v1/mcp`, {
        authorization: `Bearer ${runtime.token}`, 'x-workspace-id': targetWorkspace.id,
      });
      const query = '작업공간별 원문 확인';
      const cases = [
        {owner: from, call: tool, text: `로컬 대화 · ${query}`},
        {owner: to, call: sharedTool, text: `공유 대화 · ${query}`},
      ];
      const events = cases.map(({owner, text}) => owner.store.addEvent(owner.session.id, owner.task.id, 'assistant', {text}));
      for (const [index, {owner, call, text}] of cases.entries()) {
        const search = await call(1, 'desk_search_messages', {query});
        assert.equal(search.status, 200);
        const page = JSON.parse(search.body.result.content[0].text);
        assert.equal(page.results.length, 1);
        assert.equal(page.next_before, null);
        const {task_id, event_id} = page.results[0];
        assert.equal(task_id, owner.task.id);
        assert.equal(event_id, events[index].id);
        const read = await call(2, 'desk_read_message', {task_id, event_id});
        assert.equal(read.status, 200);
        assert.equal(JSON.parse(read.body.result.content[0].text).text, text);
      }
    });
    const asked = await tool(1, 'desk_request', { to: '@http-target#1', question: 'HTTP로 물어봅니다', task_id: from.task.id, timeout_sec: 1 });
    assert.equal(asked.status, 200);
    const id = /question_id: "([^"]+)"/.exec(asked.body.result.content[0].text)![1];
    assert.equal(from.store.getRequest(id)?.status, 'approval');
    assert.equal(to.store.getRequest(id), undefined);
    const approvalId = from.store.pendingApprovals()[0].id;
    const approval = await fetch(`${gatewayUrl}/api/approvals/${approvalId}`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ allow: true }) });
    assert.equal(approval.status, 200, await approval.text());
    const waiting = tool(2, 'desk_wait_answer', { question_id: id, timeout_sec: 3 });
    await new Promise<void>((resolve, reject) => {
      const until = Date.now() + 2000;
      const check = () => { if (to.store.getRequest(id)?.status === 'running') resolve();
        else if (Date.now() > until) reject(Error('HTTP broker did not deliver')); else setTimeout(check, 20); };
      check();
    });
    to.hub.requests.replyRequest(id, 'HTTP 경유 명시 답변', 'http-target-engine');
    to.hub.requests.answerRequests(to.session.id);
    const answered = await waiting;
    assert.equal(answered.status, 200);
    assert.match(answered.body.result.content[0].text, /HTTP 경유 명시 답변/);
    assert.equal(from.store.getRequest(id)?.status, 'answered');
    assert.equal(gatewayStore.listTasks().length, 0, 'gateway never owns a canonical task');
    from.store.updateSession(from.session.id,{engine_session_id:'http-origin-engine'});
    const userInput = await fetch(`${gatewayUrl}/api/tasks/${from.task.id}/messages`, {method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify({text:'@http-target#1 문의'})});
    assert.equal(userInput.status,202,await userInput.text());
    from.hub.busy.delete(from.session.id); // This fixture has no running engine to report the turn idle.
    assert.deepEqual((from.store.lastEventOf(from.task.id,'user')!.payload as {request_mentions:unknown}).request_mentions,
      [{name:'http-target',workspace_id:targetWorkspace.id,project_id:to.task.project_id}]);
    const credential = (from.sent.filter(command=>(command as {type:string}).type==='start').at(-1) as {requestCredential:string}).requestCredential;
    from.hub.requests.bindEngine(from.session,signRequest(credential,['bound',from.session.id]));
    for (const target of ['@http-origin#1','@http-target#1']) {
      for (const identity of [{task_id:from.task.id},{session_id:' http-origin-engine '},{session_id:'http-origin-engine'}]) {
        const unsigned = await tool(40,'desk_request',{to:target,question:'비동기 문의',...identity});
        assert.equal(unsigned.body.result.isError,true);
        assert.match(unsigned.body.result.content[0].text,/agent-desk-runtime/);
      }
    }
    assert.equal(from.store.openRequests().length,0);
    const ticket = await tool(4,'desk_request',{to:'@http-target#1',question:'비동기 문의',session_id:'http-origin-engine'},credential);
    assert.match(ticket.body.result.content[0].text,/턴을 끝내도/);
    const ticketId = /question_id: "([^"]+)"/.exec(ticket.body.result.content[0].text)![1];
    const retried = await tool(41,'desk_request',{to:'@http-target#1',question:'비동기 문의',session_id:'http-origin-engine'},credential);
    assert.ok(retried.body.result.content[0].text.includes(ticketId));
    for (let i=0;i<100 && to.store.getRequest(ticketId)?.status!=='running';i++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(to.store.getRequest(ticketId)?.status,'running');
    const reply = {question_id:ticketId,session_id:'http-target-engine',answer:'비동기 회신'};
    assert.equal((await tool(5,'desk_reply',reply,credential)).body.result.isError,true);
    const recipient = (to.sent.at(-1) as {requestCredential:string}).requestCredential;
    const response = await tool(6,'desk_reply',reply,recipient);
    assert.equal(response.body.result.isError,undefined,response.body.result.content[0].text);
    await tool(7,'desk_wait_answer',{question_id:ticketId,timeout_sec:3});
    await new Promise(resolve=>setImmediate(resolve));
    const sent = from.sent.filter(c=>(c as {requestInputId?:string}).requestInputId===ticketId);
    assert.equal(sent.length,1);
    assert.equal(from.store.listEvents(from.task.id).filter(e=>(e.payload as any).request_result===ticketId).length,1);
    const command = sent[0] as {text?:string;prompt?:string};
    const continuation = command.text ?? command.prompt!;
    assert.ok(!continuation.includes('비동기 문의'));
    const result = JSON.parse(continuation.split('\n').at(-1)!);
    assert.equal(result.question_id,ticketId);
    assert.equal(result.answer,reply.answer);
    const original = await tool(8,'desk_read_message',result.desk_read_message,credential);
    assert.equal(JSON.parse(original.body.result.content[0].text).text,'에이전트 문의 결과 · 비동기 문의\n\n비동기 회신');
    const offlineUrl = await listen(offlineServer); offlineListening = true;
    await links.attach({ name: 'offline', url: offlineUrl, token: offlineWorkspace.grant('gateway').token });
    await stop(offlineServer); offlineListening = false;
    const unsafe = await tool(3, 'desk_request', { to: '@http-target#1', question: '다시 질문', task_id: from.task.id, timeout_sec: 1 });
    assert.equal(unsafe.body.result.isError, true);
    assert.match(unsafe.body.result.content[0].text, /연결이 끊긴 작업공간.*task_id/);
    assert.equal(from.store.pendingApprovals().length, 0, 'ambiguous offline target must not create another approval');
  } finally {
    if (gatewayServer) await stop(gatewayServer);
    await links.close();
    gatewayHub.dispose(); gatewayStore.database.close();
    await stop(originServer); await stop(targetServer); if (offlineListening) await stop(offlineServer);
    from.close(); to.close(); offline.close(); rmSync(gatewayDir, { recursive: true, force: true });
  }
});

test('a session grant only permits authenticated outgoing inquiries to the exact selected task',()=>{
  const from=owner('session-grant');
  try {
    const {hub,store,session,task}=from;
    const to=hub.createTask(task.project_id,'수신','준비','default','claude');
    store.updateSession(session.id,{engine_session_id:'outgoing'});
    const url=new URL('/tasks/'+task.id+'/request-grants','http://workspace');
    const expires=Date.now()+3600000;
    const add=(target:string,end=expires)=>workspaceApi(hub,'POST',url,{task_id:target,expires:end,approved_by:'ignored'},undefined,'device');
    assert.throws(()=>add(task.id),/다른 작업/);
    assert.throws(()=>add('@session-grant'),/다른 작업/);
    assert.throws(()=>add(to.id,1),/미래/);
    const pending=hub.atomic(()=>hub.requests.request({sessionId:'outgoing',to:to.id,text:'대기',timeoutSec:1,
      callerProof:signRequest(hub.requests.sessionCredential(session.id),toolFields('desk_request',{session_id:'outgoing',to:to.id,question:'대기',timeout_sec:1}))}));
    add(to.id);
    workspaceApi(hub,'POST',new URL('/approvals/'+pending.approval_id,'http://workspace'),{allow:true,requestGrantMinutes:10});
    assert.equal(Date.parse(hub.requests.listGrants(task.id)[0].expires_at),expires);
    assert.throws(()=>add(to.id),/이미 허용/);
    assert.deepEqual(hub.requests.listGrants(to.id),[]);
    const [grant]=hub.requests.listGrants(task.id);
    assert.equal(grant.approved_by,'device');
    assert.equal(grant.to.task_id,to.id);
    const args={session_id:'outgoing',to:to.id,question:'확인',timeout_sec:1};
    const signed=signRequest(hub.requests.sessionCredential(session.id),toolFields('desk_request',args));
    const r=hub.atomic(()=>hub.requests.request({sessionId:args.session_id,to:to.id,text:args.question,timeoutSec:1,callerProof:signed}));
    assert.equal(r.approval_id,null);
    assert.ok(hub.requests.request({sessionId:args.session_id,to:to.id,text:'서명 없음',timeoutSec:1}).approval_id);
  }finally{from.close();}
});

test('a timed local request grant applies only to a verified caller and the approved direction', async()=>{
  const from=owner('grant-local');
  try{
    const {hub,store,session,task}=from;
    const to=hub.createTask(task.project_id,'대상','준비','default','claude');
    store.updateSession(session.id,{engine_session_id:'grant-local-engine'});
    const toSession=store.latestSession(to.id)!;
    store.updateSession(toSession.id,{engine_session_id:'receiver'});
    const token=hub.requests.sessionCredential(session.id);
    const ask=(question:string, signed=true, target=to.id)=>{
      const args={session_id:'grant-local-engine',to:target,question,timeout_sec:1};
      return hub.atomic(()=>hub.requests.request({sessionId:args.session_id,to:target,text:question,timeoutSec:1,
        callerProof:signed?signRequest(token,toolFields('desk_request',args)):undefined}));
    };
    const first=ask('첫 질문');
    const api=(method:string,path:string,body={})=>workspaceApi(hub,method,new URL(path,'http://workspace'),body);
    const approve=(id:string,minutes:number,expires?:number)=>api('POST','/approvals/'+id,{allow:true,requestGrantMinutes:minutes,requestGrantExpiresAt:expires});
    assert.throws(()=>approve(first.approval_id!,0),/기간/);
    assert.throws(()=>approve(first.approval_id!,60,Date.now()-1),/기한/);
    const deadline=Date.now()+60*60_000;
    // The picked expiry is kept to the millisecond even when the minutes sent along reach further.
    approve(first.approval_id!,60+1440,deadline);
    const [grant]=hub.requests.listGrants(task.id);
    assert.deepEqual(api('GET','/tasks/'+task.id+'/request-grants').body,{grants:[grant]});
    assert.equal(grant.to.task_id,to.id);
    assert.equal(grant.from.workspace_id,from.dir);
    assert.equal(Date.parse(grant.expires_at),deadline);
    const path='/tasks/'+task.id+'/request-grants/'+grant.id;
    const expires=deadline+3600000;
    const extend=()=>api('PATCH',path,{expected:deadline,expires});
    assert.throws(()=>api('PATCH',path,{expected:deadline,expires:deadline}),/늦은/);
    assert.throws(()=>api('PATCH',path.replace(task.id,to.id),{expected:deadline,expires}),/만료/);
    extend();
    assert.equal(Date.parse(hub.requests.listGrants(task.id)[0].expires_at),expires);
    assert.throws(extend,/변경/);
    assert.equal(hub.requests.replyRequest(first.id,'첫 답변','receiver').status,'answered');
    const reverseArgs={session_id:'receiver',to:task.id,question:'반대 방향'};
    const reverse=hub.requests.request({sessionId:'receiver',to:task.id,text:reverseArgs.question,
      callerProof:signRequest(hub.requests.sessionCredential(toSession.id),toolFields('desk_request',reverseArgs))});
    assert.ok(reverse.approval_id);
    hub.resolveApproval(reverse.approval_id!,false);
    const second=ask('두 번째');
    assert.equal(second.approval_id,null);
    const unsigned=ask('서명 없음',false);
    assert.ok(unsigned.approval_id);
    assert.throws(()=>approve(unsigned.approval_id!,240),/발신 세션/);
    const other=hub.createTask(task.project_id,to.title,'준비','default','claude');
    assert.ok(ask('다른 작업',true,other.id).approval_id);
    store.database.prepare('UPDATE request_grant SET expires=1 WHERE id=?').run(grant.id);
    assert.throws(()=>api('PATCH',path,{expected:1,expires}),/만료/);
    api('DELETE',path);
    assert.throws(extend,/만료/);
    assert.deepEqual(hub.requests.listGrants(task.id),[]);
    assert.ok(ask('철회 뒤').approval_id);
    assert.equal(hub.requests.replyRequest(second.id,'답변','receiver').status,'answered');
  }finally{from.close();}
});

test('remote grant is checked after reconnect and a received question survives revocation',async()=>{
  const from=owner('grant-origin'), to=owner('grant-target'), gateway=new Store(':memory:');
  from.store.updateSession(from.session.id,{engine_session_id:'grant-origin-engine'});
  to.store.updateSession(to.session.id,{engine_session_id:'grant-target-engine'});
  const token=from.hub.requests.sessionCredential(from.session.id);
  let unavailable=false, loseReceipt=false, receiveCount=0;
  const links={database:gateway.database,list:()=>[{id:'origin',workspace_id:from.dir},{id:'target',workspace_id:to.dir}],
    trustedCall:async(source:string,path:string,body:Record<string,unknown>)=>{
      const hub=source==='origin'?from.hub:to.hub, action=path.split('/').at(-1)!;
      if(source==='target'&&action==='status'&&unavailable)return {status:503,body:{error:'offline'}};
      try{
        const result=hub.atomic(()=>handleWorkspaceBroker(hub,action,body,'test-gateway'));
        if(action==='receive'){
          receiveCount++;
          if(loseReceipt){loseReceipt=false;return {status:503,body:{error:'receipt lost'}};}
        }
        return result;
      }catch(e){return {status:e instanceof HttpError?e.status:500,body:{error:String(e)}};}
    }} as unknown as WorkspaceLinks;
  const request=async(question:string)=>{
    const answer=await rpc(links,{id:1,method:'tools/call',params:{name:'desk_request',arguments:{
      to:to.task.id,session_id:'grant-origin-engine',question,timeout_sec:1}}},token);
    return /question_id: "([^"]+)"/.exec(answer.content[0].text)![1];
  };
  const drive=(id:string)=>rpc(links,{id:2,method:'tools/call',params:{name:'desk_wait_answer',arguments:{question_id:id,timeout_sec:1}}});
  try{
    const first=await request('첫 질문');
    from.hub.resolveApproval(from.store.getRequest(first)!.approval_id!,true,undefined,undefined,false,{minutes:60});
    await drive(first);
    assert.equal(receiveCount,1);
    unavailable=true;
    const delayed=await request('수신 단절 중 질문');
    assert.equal(from.store.getRequest(delayed)?.status,'queued');
    // A gateway restart may replay submit after its ephemeral proof was removed.
    const replay=handleWorkspaceBroker(from.hub,'submit',{id:delayed,task_id:from.task.id,origin_session:from.session.id,
      target:peer(to),text:'수신 단절 중 질문',user_event_id:null},'test-gateway');
    assert.equal(replay.body.grant_check,true);
    const [grant]=from.hub.requests.listGrants(from.task.id);
    from.store.database.prepare('UPDATE request_grant SET expires=? WHERE id=?').run(Date.now()-1,grant.id);
    unavailable=false;
    await drive(delayed);
    const card=from.store.getRequest(delayed)!;
    assert.equal(card.status,'approval');
    assert.equal(to.store.getRequest(delayed),undefined);
    from.hub.resolveApproval(card.approval_id!,true,undefined,undefined,false,{minutes:240});
    await drive(delayed);
    loseReceipt=true;
    const accepted=await request('접수 후 철회');
    assert.equal(to.store.getRequest(accepted)?.status,'running');
    const count=receiveCount;
    from.hub.requests.revokeGrant(from.task.id,from.hub.requests.listGrants(from.task.id)[0].id);
    to.hub.requests.replyRequest(accepted,'기존 문의 답신','grant-target-engine');
    await drive(accepted);
    assert.equal(from.store.getRequest(accepted)?.status,'answered');
    assert.equal(receiveCount,count);
  }finally{await closeRequestBroker(links);gateway.database.close();from.close();to.close();}
});

test('direct timed approvals retain the authenticated device, shared token or local owner', async()=>{
  const source=owner('direct-approval-actor');
  const {hub,store,task,session}=source;
  const access=new Access(join(source.dir,'token'),0,join(source.dir,'devices.json'),['desk.test']);
  const cookie=access.addDevice('테스트 모바일','127.0.0.1')[0].split(';')[0];
  const deviceId=access.view().devices[0].id;
  const server=createHttpServer(hub,access,join(source.dir,'uploads'));
  try{
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const {port}=server.address() as {port:number};
    const target=hub.createTask(task.project_id,'대상','준비','default','claude');
    store.updateSession(session.id,{engine_session_id:'actor-engine'});
    const token=hub.requests.sessionCredential(session.id);
    const clients:{actor:string;headers:Record<string,string>}[]=[
      {actor:'device/'+deviceId,headers:{host:'desk.test',cookie}},
      {actor:'shared',headers:{host:'desk.test',authorization:'Bearer '+access.token}},
      {actor:'local',headers:{host:'localhost'}},
    ];
    for(const [index,client] of clients.entries()){
      const args={session_id:'actor-engine',to:target.id,question:'문의 '+index};
      const inquiry=hub.requests.request({sessionId:args.session_id,to:args.to,text:args.question,
        callerProof:signRequest(token,toolFields('desk_request',args))});
      const status=await new Promise<number|undefined>((resolve,reject)=>{
        const req=httpRequest({hostname:'127.0.0.1',port,path:'/api/approvals/'+inquiry.approval_id,method:'POST',
          headers:{...client.headers,'content-type':'application/json'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
        req.on('error',reject);
        req.end(JSON.stringify({allow:true,requestGrantMinutes:60,approved_by:'client-supplied',actor:'client-supplied'}));
      });
      assert.equal(status,200);
      const [grant]=hub.requests.listGrants(task.id);
      assert.equal(grant.approved_by,client.actor);
      hub.requests.revokeGrant(task.id,grant.id);
    }
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));source.close();}
});
