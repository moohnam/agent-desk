import { useSyncExternalStore } from 'react';
import type { SharedProjectInfo, SharedTaskInfo } from '../../shared/collaboration.ts';
import type { Source } from './federation.ts';
import type { Project } from './types.ts';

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

/** Members are named by the project as it is now; someone missing there has left. */
export function memberName(project: SharedProjectInfo | undefined, id: string) {
  if (id === project?.me) return '나';
  return project?.members.find(member => member.id === id)?.name ?? '이전 멤버';
}

/** Unsupported in shared threads: said where a key or a button would otherwise do nothing. */
export const sharedUnavailable = (what: string) => `공유 스레드에서는 ${what} 사용할 수 없습니다.`;
export const SHARED_READONLY = '공유 스레드입니다. 이 화면에서는 읽기만 할 수 있습니다.';
/** Files belong to the shared server, so a path in a post is text here, never a file of this computer. */
export const SHARED_LINKS = { kind: 'external' } as const;
export const ROLE_LABEL = { Owner: '소유자', Editor: '편집자', Viewer: '뷰어' } as const;

/** Who can open a shared thread. */
export function visibilityLabel(access: SharedTaskInfo['access']) {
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
