import { codeMask, controlMask, normalizeTagInput, splitComposeTarget, tagPattern } from './tag-syntax.ts';
export const CONNECTOR_SCOPES = ['slack', 'jira', 'confluence'] as const;
export type ConnectorScope = typeof CONNECTOR_SCOPES[number];
const labels: Record<ConnectorScope, string> = { slack: 'Slack', jira: 'Jira', confluence: 'Confluence' };

export const maskCodeBlocks = codeMask;
export const maskControlTags = controlMask;

export function connectorTags(text: string, mask?: string): {scopes: ConnectorScope[]; body: string} {
  text=normalizeTagInput(text);
  if (!/#(?:slack|jira|confluence)\b/i.test(text)) return {scopes:[],body:text};
  mask ??= controlMask(text);
  const scopes:ConnectorScope[]=[],parts:string[]=[]; let offset=0;
  for(const m of text.matchAll(new RegExp(tagPattern.source,'gi'))) {
    const tag=m[2].toLowerCase() as ConnectorScope,at=m.index+m[1].length;
    if(!CONNECTOR_SCOPES.includes(tag)||mask[at]!=='#')continue;
    if(!scopes.includes(tag))scopes.push(tag);
    parts.push(text.slice(offset,at),labels[tag]);offset=at+m[2].length+1;
  }
  parts.push(text.slice(offset)); return {scopes,body:parts.join('')};
}

/** Only the user's own input field, never quoted posts, answers, files or generated summaries. */
export function connectorInputScopes(method: string, path: string, body: Record<string, unknown>): ConnectorScope[] {
  if (method !== 'POST' || !/^(?:\/(?:compose|tasks)|\/(?:tasks|channels)\/[^/]+\/messages|\/tasks\/[^/]+\/async-answers)$/.test(path.split('?')[0])) return [];
  const text = typeof body.text === 'string' ? body.text : typeof body.prompt === 'string' ? body.prompt : '';
  return connectorTags(path.split('?')[0]==='/compose' ? splitComposeTarget(text).text : text).scopes;
}
