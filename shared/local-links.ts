import { isCodeFile } from './code-view.ts';
import { previewFormat } from './file-preview.ts';
import { remoteLocation } from './remote.ts';

// Both runtimes provide it, but shared code compiles without DOM or Node types.
declare class URL { constructor(value: string); hostname: string; pathname: string }

/** Link rules shared by the page, which routes a click, and the hub, which opens the same file. */
export function isDocumentLink(href:string) {
  try {
    const path=decodeURIComponent(href).replace(/#L\d+(-L?\d+)?$/, '').replace(/:\d+(:\d+)?(-\d+)?$/, '');
    if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^file:/i.test(path)) return false;
    return !!previewFormat(path);
  }catch{return false;}
}

export function isCodeLink(href:string) {
  if (/^[a-z][a-z\d+.-]*:/i.test(href) && !/^file:/i.test(href)) return false;
  try {
    const url=/^file:/i.test(href)?new URL(href):undefined;
    if(url?.hostname&&url.hostname!=='localhost')return false;
    return isCodeFile(decodeURIComponent(url?url.pathname:href).replace(/#L\d+(?:-L?\d+)?$/, '').replace(/:\d+(?::\d+)?(?:-\d+)?$/, ''));
  } catch { return false; }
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
