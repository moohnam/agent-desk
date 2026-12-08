import { remoteLocation } from '../../shared/remote.ts';
import { isCodeFile } from '../../shared/code-view.ts';
import { api } from './api.ts';
import { previewFormat } from '../../shared/file-preview.ts';

/** Local document links share the thread's reading pane; other files retain the OS opener. */
export const DOCUMENT_OPEN = 'desk-document-open';
/** Keep the originating task when a browser copies a link or opens it in another tab. */
export function documentHref(taskId:string,href:string) {
  return '/?'+new URLSearchParams({documentTask:taskId,documentPath:href});
}
export function documentPath(href:string,base?:string) {
  return !base||/^[a-z][a-z\d+.-]*:/i.test(href)||/^[~\/]/.test(href)
    ? href : base.replace(/[^/]*$/,'')+href;
}
export function isDocumentLink(href:string) {
  try {
    const path=decodeURIComponent(href).replace(/#L\d+(-L?\d+)?$/, '').replace(/:\d+(:\d+)?(-\d+)?$/, '');
    if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^file:/i.test(path)) return false;
    return !!previewFormat(path);
  }catch{return false;}
}

function pathSegments(path:string) {
  const segments:string[]=[];
  for (const part of path.split('/')) {
    if (part==='..') segments.pop();
    else if (part && part!=='.') segments.push(part);
  }
  return segments;
}

/** Select an editor for recognizable project configuration. The runner validates actual file access. */
export function projectConfigLink(href:string, cwd:string|undefined) {
  if (!cwd || !isDocumentLink(href) || !isCodeLink(href)) return false;
  try {
    const root=(remoteLocation(cwd)?.path ?? cwd).replace(/\/+$/,'')+'/';
    const value=decodeURIComponent(/^file:/i.test(href) ? new URL(href).pathname : href)
      .replace(/(?:#L|:)\d+(?::\d+)?(?:-L?\d+)?$/,'');
    const homePath=root.startsWith('~/');
    if ((value.startsWith('~/') && !homePath) || (value.startsWith('/') && homePath)) return false;
    const absolute=value.startsWith('/') || value.startsWith('~/') ? value : root+value;
    const base=pathSegments(root), path=pathSegments(absolute);
    if (!base.every((segment,index)=>segment===path[index])) return false;
    const rel=path.slice(base.length).join('/');
    if (/\.txt$/i.test(rel)) return /(?:^|\/)CMakeLists\.txt$/i.test(rel);
    if (/(?:^|\/)pnpm-workspace\.yaml$/i.test(rel)) return true;
    return /(?:^|\/)(?:package(?:-lock)?|tsconfig(?:\.[^/]+)?|jsconfig|composer|deno|pyproject|cargo|go-task|compose(?:\.[^/]+)?|docker-compose(?:\.[^/]+)?|settings|config|[^/]+[.-]config)\.(?:json|ya?ml|toml)$/i.test(rel)
      || /(?:^|\/)(?:config|configs|\.github|\.vscode)\//i.test(rel);
  } catch { return false; }
}

export const CODE_OPEN = 'desk-code-open';
export function isCodeLink(href:string) {
  if (/^[a-z][a-z\d+.-]*:/i.test(href) && !/^file:/i.test(href)) return false;
  try {
    const url=/^file:/i.test(href)?new URL(href):undefined;
    if(url?.hostname&&url.hostname!=='localhost')return false;
    return isCodeFile(decodeURIComponent(url?url.pathname:href).replace(/#L\d+(?:-L?\d+)?$/, '').replace(/:\d+(?::\d+)?(?:-\d+)?$/, ''));
  } catch { return false; }
}
export function previewCodeLink(taskId:string,href:string):boolean {
  if(!isCodeLink(href))return false;
  window.dispatchEvent(new CustomEvent(CODE_OPEN,{detail:{taskId,href}}));return true;
}

/** Match alternate spellings that do not need the runner's filesystem to resolve. */
export function documentLinkKey(href: string) {
  try {
    const url = /^file:/i.test(href) ? new URL(href) : undefined;
    if (url?.hostname && url.hostname !== 'localhost') return `link:${href}`;
    const path = decodeURIComponent(url ? url.pathname : href)
      .replace(/#L\d+(-L?\d+)?$/, '').replace(/:\d+(:\d+)?(-\d+)?$/, '');
    if (!path || /[\x00-\x1f\\?#]/.test(path) || /^[a-z][a-z\d+.-]*:/i.test(path)) return `link:${href}`;
    return `path:${path.startsWith('/') ? '/' : ''}${path.split('/').filter(part => part && part !== '.').join('/')}`;
  } catch { return `link:${href}`; }
}
export function previewLink(taskId:string,href:string):boolean {
  if(!isDocumentLink(href))return false;
  window.dispatchEvent(new CustomEvent(DOCUMENT_OPEN,{detail:{taskId,href}}));return true;
}

/** Opens a local link from a post through the hub. A hub without the route still hands app URLs to the browser. */
export const openLink = (taskId: string, onError?: (msg: string) => void) => (href: string) =>
  previewLink(taskId,href) || previewCodeLink(taskId,href) ? Promise.resolve() : api.open(href, taskId).catch((e: Error) => {
    if (e.message.startsWith('no route') && /^(akb|lectern):/i.test(href)) window.location.href = href;
    else onError?.(e.message);
  });
