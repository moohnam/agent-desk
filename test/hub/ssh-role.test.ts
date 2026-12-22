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
import { CollaborationLinks } from '../../hub/src/collaboration/links.ts';
import type { CollaborationLink } from '../../shared/collaboration.ts';
import { Access } from '../../hub/src/access.ts';

const listen = (server: Server) => new Promise<string>(resolve => server.listen(0, '127.0.0.1', () =>
  resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`)));
const stop = (server: Server) => new Promise<void>(resolve => {
  server.closeAllConnections();
  server.close(() => resolve());
});

for (const managed of [false, true]) {
  test(`SSH address has only one role per hub (managed=${managed})`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'desk-roles-'));
    const store = new Store(':memory:'), gatewayStore = new Store(':memory:');
    const makeHub = (db: Store, name: string) => new Hub(db, {
      skills: new SkillStore(join(dir, name)),
      runner: () => ({ connected: true, id: name, engines: new Set(['claude']), has: () => false, handle: () => {} }),
    });
    const hub = makeHub(store, 'authority'), gateway = makeHub(gatewayStore, 'gateway');
    const links = new WorkspaceLinks(managed ? gatewayStore : store);
    const workspace = new SharedWorkspace(hub, undefined, { localAuthority: true });
    const authority = workspace.server();
    let server: Server | undefined;
    const servers: CollaborationLink[] = [];
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    t.mock.method(CollaborationLinks.prototype, 'list', () => servers);
    t.mock.method(CollaborationLinks.prototype, 'add', async ({ address }: { address: string }) => {
      started.resolve();
      await resume.promise;
      const item = { address, id: 'link', workspace: 'workspace', fingerprint: '', port: 1234, connected: true, admin: true, projects: [] };
      servers.push(item);
      return item;
    });
    try {
      const url = await listen(authority);
      const localAuthorityId = managed ? await links.configureLocal(url, workspace.grant('gateway').token) : undefined;
      server = createHttpServer(managed ? gateway : hub, new Access(join(dir, 'token'), 4317), join(dir, 'uploads'), { workspaces: links, localAuthorityId });
      const origin = await listen(server);
      const post = async (path: string, address: string) => (await fetch(origin + '/api/' + path, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address }),
      })).status;
      const apply = async (address: string, requestOrigin = origin) => (await fetch(origin + '/api/collaboration', {
        method: 'POST', headers: { 'content-type': 'application/json', origin: requestOrigin },
        body: JSON.stringify({ action: 'joinRequest', address }),
      })).status;
      assert.equal(await apply('test', 'https://example.org'), 403);
      assert.equal(await apply('test'), 400);
      const adding = post('collaboration', 'Alice@Node');
      await Promise.race([started.promise, adding.then(status => assert.fail(String(status)))]);
      assert.equal(await post('runners', 'Alice@NODE'), 409);
      assert.equal(await post('collaboration', 'Alice@node'), 409);
      resume.resolve();
      assert.equal(await adding, 200);
      assert.equal(await post('runners', 'Alice@node'), 409);
      assert.equal(await post('runners', 'alice@node'), 201);
      assert.equal(await post('runners', 'alice@NODE'), 409);
      assert.equal(await post('collaboration', 'alice@NODE'), 409);
      assert.equal(await apply('alice@NODE'), 409);
      if (localAuthorityId) {
        links.enqueue(localAuthorityId, {id:'pending-runner-registration',method:'POST',path:'/runners?test',body:{address:'queued'}});
        assert.equal(await post('collaboration', 'QUEUED'), 409);
      }
      assert.equal(servers.length, 1);
    } finally {
      resume.resolve();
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
