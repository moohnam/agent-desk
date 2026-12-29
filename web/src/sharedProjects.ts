import { useSyncExternalStore } from 'react';
import type { SharedEventInfo, SharedProjectInfo, ThreadAccess } from '../../shared/collaboration.ts';
import { ENGINE_LABEL } from '../../shared/compose.ts';
import type { Source } from './federation.ts';
import { api } from './api.ts';
import { isWaiting, myRunning } from './sharedPlan.ts';
import type { Project, TaskView } from './types.ts';

let projects: ReadonlyMap<string, SharedProjectInfo> = new Map();
const listeners = new Set<() => void>();

/** Who belongs to each shared project, for the names on its posts and threads. */
export function publishSharedProjects(list: Project[]) {
  const next = new Map(list.flatMap(p => p.shared ? [[p.id, p.shared] as const] : []));
  if (next.size === projects.size && [...next].every(([id, info]) => projects.get(id) === info)) return;
  projects = next;
  for (const listener of listeners) listener();
}
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const useSharedProject = (id: string | undefined) => useSyncExternalStore(subscribe, () => id === undefined ? undefined : projects.get(id));

export const getSharedProject = (id: string) => projects.get(id);

/** Stops the request of mine that is running, and no one else's; says what happened. */
export async function stopMine(task: TaskView) {
  const { shared } = task, me = getSharedProject(task.project_id)?.me, mine = shared && myRunning(shared, me);
  if (!mine) return shared?.requests.some(r => r.author === me && isWaiting(r))
    ? '아직 실행 전인 요청입니다. 입력란 위의 목록에서 취소하세요.' : '실행 중인 내 요청이 없습니다.';
  return (await api.interruptShared(task.id, mine.seq)).stopped ? '중단을 요청했습니다.' : '이미 끝난 요청입니다.';
}

/** Members are named by the project as it is now; someone missing there has left. */
export function memberName(project: SharedProjectInfo | undefined, id: string) {
  if (id === project?.me) return '나';
  return project?.members.find(member => member.id === id)?.name ?? '이전 멤버';
}

/** Where a quoted post is from, in what every reader of its thread sees: no address, path or name of this computer. */
export function sharedPostSource(kind: string, { seq, author, engine }: SharedEventInfo, project: SharedProjectInfo | undefined) {
  // Others read it, so I am named as they know me.
  const name = project?.members.find(member => member.id === author)?.name ?? '이전 멤버';
  return kind === 'user' ? `공유 요청 #${seq} · ${name}` : `공유 요청 #${seq}의 답변${engine ? ' · ' + ENGINE_LABEL[engine] : ''}`;
}

/** Unsupported in shared threads: said where a key or a button would otherwise do nothing. */
export const sharedUnavailable = (what: string) => `공유 스레드에서는 ${what} 사용할 수 없습니다.`;
/** Files belong to the shared server, so a path in a post is text here, never a file of this computer. */
export const SHARED_LINKS = { kind: 'external' } as const;
export const ROLE_LABEL = { Owner: '소유자', Editor: '편집자', Viewer: '뷰어' } as const;

/** Who can open a shared thread. */
export function visibilityLabel(access: Pick<ThreadAccess, 'visibility' | 'users'> | undefined) {
  if (!access) return '공개 범위 확인 중';
  return access.visibility === 'project' ? '프로젝트 전체' : access.visibility === 'private' ? '나만 보기' : `지정 멤버 ${access.users.length}명`;
}

/** The state of a shared server, when it is anything but in step. */
export function sharedProblem(source: Pick<Source, 'shared'>): string | undefined {
  const { shared } = source;
  if (!shared) return;
  if (shared.state === 'denied') return '접근이 거절됐습니다';
  if (shared.state === 'outdated') return '공유 서버를 업데이트해야 합니다';
  if (shared.state === 'loading') return shared.connected ? '공유 서버 준비 중' : '공유 서버 연결을 기다리고 있습니다';
  if (!shared.connected) return `연결 끊김${shared.checked_at ? ` · 마지막 확인 ${new Date(shared.checked_at).toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' })}` : ''}`;
}
