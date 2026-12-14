import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { Store } from '../../hub/src/db.ts';
import { Hub } from '../../hub/src/hub.ts';
import { SkillStore } from '../../hub/src/skills.ts';
import { SharedWorkspace, canonical, digest } from '../../hub/src/shared-workspace.ts';
import { WorkspaceLinks } from '../../hub/src/workspace-links.ts';
import { createHttpServer } from '../../hub/src/http.ts';
import { HttpError } from '../../hub/src/errors.ts';
import { messageReceipt } from '../../hub/src/message-receipt.ts';
import { Access } from '../../hub/src/access.ts';

const listen = (server: Server) => new Promise<string>(resolve => server.listen(0, '127.0.0.1', () =>
  resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`)));
const stop = (server: Server) => new Promise<void>(resolve => {
  server.closeAllConnections();
  server.close(() => resolve());
});

for (const mode of ['direct', 'split-local', 'shared'] as const) {
  test(`message link HTTP status and body survive ${mode} routing`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'desk-message-errors-'));
    const store = new Store(':memory:'), gatewayStore = new Store(':memory:');
    let live = false;
    const makeHub = (db: Store, name: string) => new Hub(db, {
      skills: new SkillStore(join(dir, name)),
      runner: () => ({ connected: true, id: name, engines: new Set(['claude']), has: () => live, handle: () => {} }),
    });
    const hub = makeHub(store, 'authority'), gateway = makeHub(gatewayStore, 'gateway');
    const workspace = new SharedWorkspace(hub, undefined, { localAuthority: mode === 'split-local' });
    const links = new WorkspaceLinks(mode === 'direct' ? store : gatewayStore);
    const authority = workspace.server();
    let server: Server | undefined;
    try {
      const project = hub.createProject('messages', dir);
      const task = hub.createTask(project.id, 'message links', 'initial message', 'default', 'claude');
      const session = store.latestSession(task.id)!;
      const message = store.addEvent(session.id, task.id, 'assistant', { text: 'linked message' });
      const nonmessage = store.addEvent(session.id, task.id, 'status', { status: 'running' });
      const deleted = store.addEvent(session.id, task.id, 'user', { text: 'deleted message' });
      assert.equal(store.deleteUserEvent(task.id, deleted.id), true);
      const authorityUrl = await listen(authority);
      const peer = workspace.grant('gateway');
      let prefix = '/api', localAuthorityId: string | undefined;
      if (mode === 'split-local') localAuthorityId = await links.configureLocal(authorityUrl, peer.token);
      if (mode === 'shared') {
        const link = await links.attach({ name: 'shared', url: authorityUrl, token: peer.token });
        prefix += `/workspaces/${link.id}`;
      }
      server = createHttpServer(mode === 'direct' ? hub : gateway, new Access(join(dir, 'token'), 4317), join(dir, 'uploads'), { workspaces: links, localAuthorityId });
      const origin = await listen(server);
      const cases = [
        { label: 'valid message', around: String(message.id), status: 200 },
        { label: 'malformed identifier', around: 'not-an-id', status: 400 },
        { label: 'zero identifier', around: '0', status: 400 },
        { label: 'deleted message', around: String(deleted.id), status: 404 },
        { label: 'nonmessage event', around: String(nonmessage.id), status: 404 },
      ];
      for (const item of cases) await t.test(item.label, async () => {
        const path = `/tasks/${task.id}/events?around=${item.around}`;
        const response = await fetch(origin + prefix + path);
        const body = await response.json() as { events?: { id: number }[]; error?: string };
        assert.equal(response.status, item.status, JSON.stringify(body));
        if (item.status === 200) assert.ok(body.events?.some(event => event.id === message.id));
        else {
          assert.equal(typeof body.error, 'string');
          assert.equal(body.events, undefined);
        }
      });
      for (const status of [408,425,429]) {
        const original=hub.sendMessage.bind(hub);let limited=true,calls=0;
        hub.sendMessage=((...args: Parameters<typeof hub.sendMessage>)=>{calls++;if(limited)throw new HttpError(status,'temporary');return original(...args);});
        const operation={id:`retry-transient-${status}-0001`,method:'POST' as const,path:`/tasks/${task.id}/messages`,body:{text:'retry '+status}};
        const execute=()=>mode==='direct'
          ? messageReceipt(hub,'peer',operation.id,operation.path,operation.body,()=>{hub.sendMessage(task.id,operation.body.text);return {status:202,body:{task_id:task.id}};})
          : workspace.execute(peer.id,operation);
        assert.throws(execute,(e:unknown)=>e instanceof HttpError&&e.status===status);
        assert.equal(store.database.prepare('SELECT 1 FROM workspace_receipt WHERE id=?').get(operation.id),undefined);
        store.database.prepare('INSERT INTO workspace_receipt VALUES(?,?,?,?,?)').run(operation.id,mode==='direct'?'peer':peer.id,
          digest(canonical(mode==='direct'?{method:operation.method,path:operation.path,body:operation.body}:operation)),JSON.stringify({status,body:{error:'previous temporary failure'}}),new Date().toISOString());
        if(mode!=='direct') {
          const legacy=await fetch(authorityUrl+'/v1/receipts/'+operation.id,{headers:{authorization:'Bearer '+peer.token,'x-workspace-id':workspace.id}});
          assert.equal(legacy.status,404);assert.equal((await legacy.json() as {code:string}).code,'receipt_not_found');
        }
        limited=false;
        assert.equal(execute().status,202);
        assert.equal(execute().status,202);
        assert.equal(calls,2,'temporary failure is retried, confirmed success is replayed');
        hub.sendMessage=original;
      }
      if (mode === 'direct') {
        const {sendCode}=await import('../../web/src/codeSend.ts');
        const originalSend=hub.sendMessage.bind(hub),originalFetch=globalThis.fetch;
        let limited=true;const ids:string[]=[];
        hub.sendMessage=((...args: Parameters<typeof hub.sendMessage>)=>{if(limited)throw new HttpError(429,'temporary quota');return originalSend(...args);});
        globalThis.fetch=(input,init)=>{ids.push(new Headers(init?.headers).get('x-desk-operation-id')!);return originalFetch(origin+String(input),init);};
        try {
          await assert.rejects(sendCode(task.id,'retry code'),/temporary quota/);
          limited=false;
          assert.equal((await sendCode(task.id,'retry code'))?.task_id,task.id);
          assert.equal(ids.length,2);assert.equal(ids[0],ids[1]);
        } finally {globalThis.fetch=originalFetch;hub.sendMessage=originalSend;}
      }
      await t.test('context fork retries return one child and keep the original session', async () => {
        const send = () => fetch(origin + prefix + `/tasks/${task.id}/context-fork`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-desk-operation-id': 'context-fork-retry-0001' },
          body: JSON.stringify({ text: '전달할 정리본 #fork #new' }),
        });
        const before = store.listTasks().length;
        const first = await send(), firstBody = await first.json() as { task_id: string };
        assert.equal(first.status, 202);
        assert.equal(typeof firstBody.task_id, 'string');
        const repeated = await send();
        assert.equal(repeated.status, 202);
        assert.deepEqual(await repeated.json(), firstBody);
        assert.equal(store.listTasks().length, before + 1);
        assert.equal(store.latestSession(task.id)!.id, session.id);
        assert.notEqual(firstBody.task_id, task.id);
      });
      const question = store.addEvent(session.id, task.id, 'assistant', { text: 'question', questions: [{ question: 'question' }] });
      const postAnswer = (event_id: number, text = 'answer') => fetch(origin + prefix + `/tasks/${task.id}/async-answers`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event_id, text }),
      });
      assert.equal((await postAnswer(question.id, '#fork elsewhere')).status, 400);
      assert.equal((await postAnswer(-1)).status, 400);
      assert.equal((await postAnswer(nonmessage.id)).status, 404);
      const accepted = await postAnswer(question.id);
      assert.equal(accepted.status, 202);
      const receipt = await accepted.json() as { answered?: boolean; queued_id?: string };
      assert.ok(receipt.answered === true || typeof receipt.queued_id === 'string', '접수 결과는 즉시 답변 또는 전송 대기를 구분한다');
      assert.equal((await postAnswer(question.id)).status, 409);
      if (mode === 'direct') {
        const retryQuestion = store.addEvent(session.id, task.id, 'assistant', { text: 'retry question', questions: [{ question: 'retry' }] });
        const sendRetry = (text = 'reliable answer') => fetch(origin + prefix + `/tasks/${task.id}/async-answers`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'x-desk-operation-id': 'async-answer-retry-0001' },
          body: JSON.stringify({event_id: retryQuestion.id, text}),
        });
        const first = await sendRetry(); assert.equal(first.status, 202);
        const firstBody = await first.json(); // Treat this response as lost to the caller.
        const retry = await sendRetry(); assert.equal(retry.status, 202);
        assert.deepEqual(await retry.json(), firstBody);
        assert.equal((await sendRetry('changed answer')).status, 409);
        assert.equal(store.queued({taskId: task.id}).filter(q => q.async_question_id === retryQuestion.id).length
          + store.listEvents(task.id).filter(e => e.kind === 'user' && (e.payload as {async_question_id?:number}).async_question_id === retryQuestion.id).length, 1);
      }
      const concurrent = store.addEvent(session.id, task.id, 'assistant', { text: 'concurrent', questions: [{ question: 'concurrent' }] });
      const simultaneous = await Promise.all([postAnswer(concurrent.id, 'first'), postAnswer(concurrent.id, 'second')]);
      assert.deepEqual(simultaneous.map(response => response.status).sort(), [202, 409], '두 화면에서 동시에 답해도 한 번만 접수한다');
      const reserved = store.addEvent(session.id, task.id, 'assistant', {text:'reserved',questions:[{question:'reserved'}]});
      live = true; hub.busy.add(session.id);
      hub.sendMessage(task.id, 'general reservation');
      const queued = store.queued({taskId:task.id}).find(q=>q.text==='general reservation')!;
      assert.ok(queued);
      assert.ok(hub.taskView(store.getTask(task.id)!).queued.find(q=>q.id===queued.id)!.async_question_watermark! >= reserved.id);
      const sendReserved = (operation='async-rejected-retry-0001') => fetch(origin+prefix+`/tasks/${task.id}/async-answers`, {
        method:'POST', headers:{'Content-Type':'application/json','x-desk-operation-id':operation},
        body:JSON.stringify({event_id:reserved.id,text:'reserved answer'}),
      });
      const rejected=await sendReserved();assert.equal(rejected.status,409);const rejection=await rejected.json();
      hub.cancelQueued(task.id,queued.id);
      const repeated=await sendReserved();assert.equal(repeated.status,409);assert.deepEqual(await repeated.json(),rejection);
      assert.equal((await sendReserved('async-rejected-new-0002')).status,202);

    } finally {
      if (server) await stop(server);
      await links.close();
      await stop(authority);
      workspace.connectorBroker?.close();
      hub.dispose(); gateway.dispose();
      store.database.close(); gatewayStore.database.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
