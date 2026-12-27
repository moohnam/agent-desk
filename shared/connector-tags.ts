import { codeMask, controlMask, normalizeTagInput, splitComposeTarget, tagPattern } from './tag-syntax.ts';
import { checkInputSize } from './input-limits.ts';
export const CONNECTOR_SCOPES = ['slack', 'jira', 'confluence'] as const;
export type ConnectorScope = typeof CONNECTOR_SCOPES[number];
const labels: Record<ConnectorScope, string> = { slack: 'Slack', jira: 'Jira', confluence: 'Confluence' };

export const maskCodeBlocks = codeMask;
export const maskControlTags = controlMask;

export function connectorTags(text: string, mask?: string): {scopes: ConnectorScope[]; body: string} {
  checkInputSize(text);
  text=normalizeTagInput(text);
  mask ??= controlMask(text);
  if (!/#(?:slack|jira|confluence)\b/i.test(text)) return {scopes:[],body:text};
  const scopes:ConnectorScope[]=[],parts:string[]=[]; let offset=0;
  for(const m of text.matchAll(new RegExp(tagPattern.source,'gi'))) {
    const tag=m[2].toLowerCase() as ConnectorScope,at=m.index+m[1].length;
    if(!CONNECTOR_SCOPES.includes(tag)||mask[at]!=='#')continue;
    if(!scopes.includes(tag))scopes.push(tag);
    parts.push(text.slice(offset,at),labels[tag]);offset=at+m[2].length+1;
  }
  parts.push(text.slice(offset)); return {scopes,body:parts.join('')};
}

/** Validate original bytes before normalization, including plain scheduled inputs. */
export function validatePromptInput(method:string,path:string,body:Record<string,unknown>):void {
  if(method!=='POST'|| !/^(?:\/(?:compose(?:\/new)?|tasks)|\/(?:tasks|channels)\/[^/]+\/messages|\/tasks\/[^/]+\/(?:async-answers|scheduled-replies))$/.test(path.split('?')[0]))return;
  const text=typeof body.text==='string'?body.text:typeof body.prompt==='string'?body.prompt:'';
  checkInputSize(text);
  codeMask(normalizeTagInput(text));
}

/** Only the user's own input field, never quoted posts, answers, files or generated summaries. */
export function connectorInputScopes(method: string, path: string, body: Record<string, unknown>): ConnectorScope[] {
  if (method !== 'POST' || !/^(?:\/(?:compose(?:\/new)?|tasks)|\/(?:tasks|channels)\/[^/]+\/messages|\/tasks\/[^/]+\/async-answers)$/.test(path.split('?')[0])) return [];
  const raw = typeof body.text === 'string' ? body.text : typeof body.prompt === 'string' ? body.prompt : '';
  checkInputSize(raw);
  const text = normalizeTagInput(raw);
  if(!['/compose','/compose/new'].includes(path.split('?')[0]))return connectorTags(text).scopes;
  const target=splitComposeTarget(text);
  return connectorTags(target.text,splitComposeTarget(text,codeMask(text)).text).scopes;
}
