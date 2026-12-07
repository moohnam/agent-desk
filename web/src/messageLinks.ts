import type { MessageTarget } from '../../shared/message-links.ts';
import { messageQuery, parseMessageLink } from './messageLinkProtocol.ts';
import { eventId, nativeEventId, scopeId, sourceIndex, splitId, subscribeSources } from './federation.ts';
export { parseMessageLink };
export const MESSAGE_OPEN = 'desk-message-open';
let sources: Promise<{ sourceId: string; workspaceId: string }[]> | undefined;
subscribeSources(() => { sources = undefined; });
async function messageSources() {
  sources ??= fetch('/api/message-sources').then(async response => {
    if (!response.ok) throw new Error('메시지 링크의 작업공간을 확인하지 못했습니다');
    return await response.json() as { sourceId: string; workspaceId: string }[];
  }).catch(error => { sources = undefined; throw error; });
  return sources;
}
export async function messageLink(taskId: string, id: number, app = false): Promise<string> {
  const [sourceId, rawTask] = splitId(taskId);
  const workspace = (await messageSources()).find(source => source.sourceId === sourceId);
  if (!workspace) throw new Error('메시지 작업공간을 찾지 못했습니다');
  const query = messageQuery({ sourceId: workspace.workspaceId, taskId: rawTask, eventId: nativeEventId(id) });
  if (app) return `agent-desk://open?${query}`;
  const url = new URL(location.href);
  url.search = query; url.hash = '';
  return url.href;
}
export async function resolveMessageTarget(target: MessageTarget) {
  const source = (await messageSources()).find(source => source.workspaceId === target.sourceId);
  if (!source) { sources = undefined; throw new Error('이 허브에 연결되지 않은 메시지 작업공간입니다'); }
  return { taskId: scopeId(source.sourceId, target.taskId), eventId: eventId(sourceIndex(source.sourceId), target.eventId) };
}
export function openMessageLink(href: string) {
  window.dispatchEvent(new CustomEvent(MESSAGE_OPEN, { detail: href }));
}
