import { parseComposeTarget, parseNoteCompose } from '../../shared/compose.ts';
import { splitId, type Source } from './federation.ts';
import type { Project, TaskView } from './types.ts';

export interface SharedTarget { project: Project; task?: TaskView; body: string }

/**
 * Where new work goes when it names a shared project, or why that is not certain. Undefined: the desk's own work.
 * `target`: the workspace chosen, undefined to go by the name. A name alone reaches a shared project only
 * when every workspace has listed its projects and no other has that name.
 */
export function sharedTarget(text: string, { projects, tasks, target, sources, available }: {
  projects: Project[]; tasks: TaskView[]; target?: string; sources: Source[]; available: ReadonlySet<string>;
}): SharedTarget | { problem: string } | undefined {
  const { mention, text: body } = parseComposeTarget(text);
  const chosen = target === undefined ? undefined : sources.find(s => s.id === target && s.shared);
  if (target !== undefined && !chosen) return;
  if (!mention || mention.path) return chosen && { problem: `${chosen.name}에 있는 @프로젝트를 입력하세요` };
  const named = projects.filter(p => p.name.toLowerCase() === mention.name.toLowerCase() && (!chosen || splitId(p.id)[0] === chosen.id));
  const shared = named.filter(p => p.shared);
  if (!shared.length) return chosen && { problem: `${chosen.name}에서 볼 수 있는 @${mention.name} 프로젝트가 없습니다` };
  if (!chosen) {
    if (new Set(named.map(p => splitId(p.id)[0])).size > 1) return { problem: '같은 이름의 프로젝트가 여러 곳에 있습니다. 새 지시의 실행 대상을 선택하세요' };
    if (['', ...sources.filter(s => s.shared?.state !== 'denied').map(s => s.id)].some(id => !available.has(id)))
      return { problem: '아직 프로젝트 목록을 받지 못한 작업공간이 있습니다. 새 지시의 실행 대상을 선택하세요' };
  }
  if (shared.length > 1) return { problem: '이 서버에 같은 이름의 프로젝트가 여러 개 있습니다. 공유 스레드의 입력란에서 보내세요' };
  if (parseNoteCompose(text)) return { problem: '공유 프로젝트에는 메모를 만들 수 없습니다' };
  const [project] = shared;
  if (mention.no === undefined) return { project, body };
  const task = tasks.find(t => t.project_id === project.id && t.seq === mention.no);
  return task ? { project, task, body } : { problem: `@${project.name}#${mention.no} 스레드가 없습니다` };
}

/** The text without its target, while it still goes to the same one. */
export function sharedBody(text: string, { project, task }: Omit<SharedTarget, 'body'>): string | undefined {
  const { mention, text: body } = parseComposeTarget(text);
  return mention && !mention.path && mention.no === task?.seq && mention.name.toLowerCase() === project.name.toLowerCase() && !parseNoteCompose(text) ? body : undefined;
}
