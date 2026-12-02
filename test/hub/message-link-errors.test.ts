import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { Store } from '../../hub/src/db.ts';
import { Hub } from '../../hub/src/hub.ts';
import { SkillStore } from '../../hub/src/skills.ts';
import { SharedWorkspace } from '../../hub/src/shared-workspace.ts';
import { WorkspaceLinks } from '../../hub/src/workspace-links.ts';
import { createHttpServer } from '../../hub/src/http.ts';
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
    const makeHub = (db: Store, name: string) => new Hub(db, {
      skills: new SkillStore(join(dir, name)),
      runner: () => ({ connected: true, id: name, engines: new Set(['claude']), has: () => false, handle: () => {} }),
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
