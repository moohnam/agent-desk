import assert from 'node:assert/strict';
import { test } from 'node:test';
import { messageQuery, parseMessageLink } from '../../web/src/messageLinkProtocol.ts';
import { isMessageEvent } from '../../shared/message-links.ts';

test('message URLs keep stable workspace and raw event IDs and reject cross-hub or injected fields', () => {
  const base = 'http://localhost:4317/';
  const target = { sourceId: 'workspace-uuid', taskId: 'task-uuid', eventId: 42 };
  const query = messageQuery(target);
  for (const url of [`${base}?${query}`, `agent-desk://open?${query}`]) assert.deepEqual(parseMessageLink(url, base), target);
  for (const url of [`http://evil/?${query}`, `http://localhost:4317/api/state?${query}`,
    `agent-desk://open/path?${query}`, `agent-desk://user:secret@open?${query}`, `agent-desk://open?${query}&event=43`,
    `agent-desk://open?${query}&token=secret`, `agent-desk://open?${query}#fragment`,
    `agent-desk://open?${query.replace('event=42', 'event=1e3')}`, `agent-desk://open?${query.replace('event=42', 'event=0')}`,
    `agent-desk://open?${query.replace('source=workspace-uuid', 'source=')}`]) assert.equal(parseMessageLink(url, base), null, url);
  assert.deepEqual(parseMessageLink(`agent-desk://open?${query}`, 'http://localhost:9999/'), target);
  assert.equal(parseMessageLink(`agent-desk://open?${query}&hub=http://evil`, base), null);
  assert.deepEqual(['user', 'assistant', 'update', 'tool', 'approval', 'question', 'status'].filter(kind => isMessageEvent({ kind })), ['user', 'assistant', 'update']);
});

test('remote message targets resolve workspace UUIDs to current connection indices without collisions', async () => {
  const { discoverSources, eventId } = await import('../../web/src/federation.ts');
  const { resolveMessageTarget } = await import('../../web/src/messageLinks.ts');
  const { api } = await import('../../web/src/api.ts');
  const fetch = globalThis.fetch, calls: string[] = [];
  globalThis.fetch = async input => {
    const path = String(input);
    if (path.startsWith('/api/workspaces?')) return Response.json([
      { id: 'current-a', workspace_id: 'stable-a', view_index: 7, name: 'a', url: '', pending: 0 },
      { id: 'current-b', workspace_id: 'stable-b', view_index: 9, name: 'b', url: '', pending: 0 },
    ]);
    if (path === '/api/message-sources') return Response.json([
      { sourceId: '', workspaceId: 'local' }, { sourceId: 'current-a', workspaceId: 'stable-a' }, { sourceId: 'current-b', workspaceId: 'stable-b' },
    ]);
    calls.push(path);
    return Response.json({ events: [{ id: 42, task_id: 'same-task', session_id: 'same-session', kind: 'assistant', ts: '', payload: { text: 'remote' } }], more: false, newer: true, incremental: true });
  };
  try {
    await discoverSources(true);
    const a = await resolveMessageTarget({ sourceId: 'stable-a', taskId: 'same-task', eventId: 42 });
    const b = await resolveMessageTarget({ sourceId: 'stable-b', taskId: 'same-task', eventId: 42 });
    assert.deepEqual(a, { taskId: 'w:current-a:same-task', eventId: eventId(7, 42) });
    assert.deepEqual(b, { taskId: 'w:current-b:same-task', eventId: eventId(9, 42) });
    const page = await api.events(a.taskId, { around: a.eventId });
    assert.equal(page.events[0].id, a.eventId);
    await api.events(b.taskId, { after: b.eventId, bounded: true });
    assert.deepEqual(calls, ['/api/workspaces/current-a/tasks/same-task/events?around=42', '/api/workspaces/current-b/tasks/same-task/events?after=42']);
    await assert.rejects(resolveMessageTarget({ sourceId: 'unknown', taskId: 'same-task', eventId: 42 }));
  } finally { globalThis.fetch = fetch; }
});
