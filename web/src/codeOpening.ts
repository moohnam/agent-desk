import { previewFormat } from '../../shared/file-preview.ts';
import { projectConfigLink } from './documentLinks.ts';
import { api } from './api.ts';
import { firstCodeFile, type CodeViewResult } from '../../shared/code-view.ts';

let openingSequence = 0;

export function browserDocument(root:string,path:string) {
  if(!previewFormat(path))return;
  const absolute=root.replace(/\/$/,'')+'/'+path;
  if(/[\x00-\x1f\x7f]/.test(absolute))return;
  const href=absolute.split('/').map(encodeURIComponent).join('/');
  return projectConfigLink(href,root)?undefined:href;
}

export function checkBrowserListing(data:CodeViewResult, directory:string) {
  if(data.folder?.path!==directory||data.git===false)
    throw new Error('작업 폴더의 파일을 탐색하려면 허브와 러너를 업데이트해 주세요');
  return data;
}

/** Start the first detail read while the panel bundle loads. */
export function startCodeOpening(taskId: string, href?: string, choice?:{handle:string;id:string},retry=false) {
  const controller = new AbortController();
  let first: { path: string; kind: 'untracked' | 'tracked'; result: Promise<CodeViewResult> } | undefined;
  const list = api.codeView(taskId, undefined, controller.signal, undefined, undefined, choice?{openingHandle:choice.handle,openingChoice:choice.id}:href?{firstPreview:true,href}:{openingContext:true,retryOpening:retry,browseFiles:true,directory:''})
    .then(({firstPreview, ...listing}) => {
      if(!href&&(!listing.opening||listing.opening.mode==='folder'))return {...checkBrowserListing(listing,''),opening:listing.opening??{version:1 as const,revision:'legacy',mode:'folder' as const,notice:'최근 작업 자동 열기에는 허브와 러너 업데이트가 필요합니다.'}};
      if(!href&&['pr','unavailable','ambiguous'].includes(listing.opening?.mode??''))return listing;
      if(href&&listing.path===undefined)throw new Error('파일 링크를 코드로 보려면 허브와 러너를 업데이트해 주세요');
      const file = listing.files.find(file=>file.path===listing.path) ?? firstCodeFile(listing.files);
      if (file && !controller.signal.aborted) {
        const kind = file.status === 'untracked' ? 'untracked' : 'tracked';
        let result: Promise<CodeViewResult>;
        if (listing.path === file.path && (listing.source !== undefined || listing.diff !== undefined || listing.binary !== undefined)) {
          result = Promise.resolve(listing);
        } else if (firstPreview?.path === file.path && firstPreview.kind === kind) {
          result = 'error' in firstPreview ? Promise.reject(new Error(firstPreview.error))
            : Promise.resolve({...listing, path:file.path, diff:firstPreview.diff, binary:firstPreview.binary});
        } else {
          result = api.codeView(taskId, file.path, controller.signal, kind,
            listing.commit, { ...(listing.opening?.handle?{openingHandle:listing.opening.handle}:{}),...(file.status==='unchanged'?{sourceView:true}:{}), ...(listing.opening?.handle?{}:{worktree: listing.registeredWorktree ? listing.root : null}) });
        }
        first = { path: file.path, kind, result };
        void result.catch(() => {}); // The panel may still be loading.
      }
      return listing;
    });
  void list.catch(() => {});
  let owner: object | undefined;
  return {
    id: ++openingSequence, taskId, href, controller, ready:list,
    takeList(panel: object) {
      // Effect replay keeps the mounted panel's ref. A real remount needs a fresh HEAD.
      owner ??= panel;
      if (owner === panel) return list;
    },
    takeFirst(path: string, kind: 'untracked' | 'tracked') {
      const pending = first;
      first = undefined;
      if (pending?.path === path && pending.kind === kind) return pending.result;
    },
  };
}
