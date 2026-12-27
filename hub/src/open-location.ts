import { realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import { isCodeFile } from '../../shared/code-view.ts';
import { isDocumentLink, projectConfigLink } from '../../shared/local-links.ts';
import { remoteLocation } from '../../shared/remote.ts';
import { resolveRegisteredWorktree, storedCodeContext } from './code-context.ts';
import { HttpError } from './errors.ts';
import type { Hub } from './hub.ts';
import { filePath, fileTarget, linkPath, linkTarget, type LinkTarget } from './open.ts';
import { expandHome } from './paths.ts';

/** Bundles and installers have no contents to edit; Finder shows them. */
const FINDER_ONLY = new Set(['.app', '.pkg', '.mpkg', '.dmg']);

export type FileLocation = Extract<LinkTarget, {kind: 'file'}> & {
  /** Marks this resolver's reply; an older local authority answers without it. */
  resolved: true; regular: boolean; finderOnly: boolean;
};
export type OpenLocation = Extract<LinkTarget, {kind: 'url'}> | FileLocation;

/**
 * The file on this machine that a link names, for handing to an app: the same file its preview shows.
 * It does not limit folders or formats, so only the hub's own user may reach it, and its result must
 * never be used to send contents to a page. `literal` takes an absolute pathname as is.
 */
export async function openLocation(hub: Hub, taskId: string | undefined, href: string, literal = false): Promise<OpenLocation> {
  if (!literal && /^(akb|lectern):/i.test(href)) return { kind: 'url', url: href };
  const task = taskId === undefined ? undefined : hub.store.getTask(taskId);
  let cwd = taskId === undefined ? undefined : hub.taskCwdOf(taskId) ?? (task && hub.store.getProject(task.project_id)?.root_path);
  if (cwd && remoteLocation(cwd)) throw new HttpError(409, '원격 머신의 파일입니다. 해당 머신에서 이 경로를 열어 주세요');
  if (cwd) cwd = expandHome(cwd);
  if (literal && !isAbsolute(href)) throw new HttpError(400, '파일의 절대 경로가 필요합니다');
  const relative = !literal && !isAbsolute(linkPath(href));
  // Source and project configuration open in the code view, which reads the registered worktree.
  if (relative && task && cwd && isCodeFile(filePath(href, '/')) && (!isDocumentLink(href) || projectConfigLink(href, cwd))) {
    const registered = storedCodeContext(hub, task.id).worktree;
    if (registered) cwd = await resolveRegisteredWorktree(cwd, registered).catch(() => {
      // Its own status: the page must not fall back to the same name in the task folder.
      throw new HttpError(410, '작업에 등록한 worktree가 사라졌거나 저장소가 변경됐습니다. 코드뷰에서 작업 폴더 등록을 확인해 주세요');
    });
  }
  const named = literal ? fileTarget(href) : linkTarget(href, cwd) as ReturnType<typeof fileTarget>;
  const path = await realpath(named.path), target = fileTarget(path);
  // Either name can mark a runnable file: a harmless-looking link may lead to a script.
  return { ...target, reveal: named.reveal || target.reveal, resolved: true, regular: (await stat(path)).isFile(),
    finderOnly: [named.path, path].some(name => FINDER_ONLY.has(extname(name).toLowerCase())) };
}
