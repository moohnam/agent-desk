import type { MessageTarget } from '../../shared/message-links.ts';
const identifier = /^[a-zA-Z0-9_-]{1,128}$/;
export function messageTarget(params: URLSearchParams): MessageTarget | null {
  const keys = ['message', 'source', 'task', 'event'];
  if ([...params.keys()].some(key => !keys.includes(key)) || keys.some(key => params.getAll(key).length !== 1)) return null;
  const sourceId = params.get('source')!, taskId = params.get('task')!, raw = params.get('event')!;
  if (params.get('message') !== '1' || !identifier.test(sourceId) || !identifier.test(taskId) || !/^[1-9]\d*$/.test(raw)) return null;
  const eventId = Number(raw);
  return Number.isSafeInteger(eventId) && eventId < 1_000_000_000_000 ? { sourceId, taskId, eventId } : null;
}

export function messageQuery(target: MessageTarget): string {
  return new URLSearchParams({ message: '1', source: target.sourceId, task: target.taskId, event: String(target.eventId) }).toString();
}

export function parseMessageLink(href: string, base: string): MessageTarget | null {
  try {
    const url = new URL(href, base), home = new URL(base);
    if (url.username || url.password || url.hash) return null;
    if (url.protocol === 'agent-desk:') {
      if (url.hostname !== 'open' || url.port || url.pathname !== '') return null;
    } else if (!['http:', 'https:'].includes(url.protocol) || url.origin !== home.origin || url.pathname !== home.pathname) return null;
    return messageTarget(url.searchParams);
  } catch { return null; }
}

