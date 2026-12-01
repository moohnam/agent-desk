import { api } from './api.ts';
import { firstCodeFile, type CodeViewResult } from '../../shared/code-view.ts';

/** Older runners return just the list. Start their first detail read while the bundle loads. */
export function startCodeOpening(taskId: string) {
  const controller = new AbortController();
  let first: { path: string; kind: 'untracked' | 'tracked'; result: Promise<CodeViewResult> } | undefined;
  const list = api.codeView(taskId, undefined, controller.signal, undefined, undefined, {firstPreview:true})
    .then(({firstPreview, ...listing}) => {
      const file = firstCodeFile(listing.files);
      if (file && !controller.signal.aborted) {
        const kind = file.status === 'untracked' ? 'untracked' : 'tracked';
        let result: Promise<CodeViewResult>;
        if (firstPreview?.path === file.path && firstPreview.kind === kind) {
          result = 'error' in firstPreview ? Promise.reject(new Error(firstPreview.error))
            : Promise.resolve({...listing, path:file.path, diff:firstPreview.diff, binary:firstPreview.binary});
        } else {
          result = api.codeView(taskId, file.path, controller.signal, kind,
            undefined, { worktree: listing.registeredWorktree ? listing.root : null });
        }
        first = { path: file.path, kind, result };
        void result.catch(() => {}); // The panel may still be loading.
      }
      return listing;
    });
  void list.catch(() => {});
  let owner: object | undefined;
  return {
    taskId, controller,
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
