import type { ReactNode } from 'react';
import type { CollaborationLink, SharedProjectInfo, ThreadVisibility } from '../../shared/collaboration.ts';
import { ENGINE_LABEL } from '../../shared/compose.ts';
import { api } from './api.ts';
import type { Audience, SharedStart } from './drafts.ts';
import { scopeId, splitId, type Source } from './federation.ts';
import { Select } from './Select.tsx';
import { getSharedChoice, setSharedChoice } from './sharedChoice.ts';
import { useSharedEngines } from './sharedEngines.ts';
import { SharedOptions, SharedPlanNotes, SharedRight } from './SharedOptions.tsx';
import { sharedPlan, type SharedChoice } from './sharedPlan.ts';
import { sharedProblem, visibilityLabel } from './sharedProjects.ts';
import { useSharedSend } from './sharedSend.ts';
import { addSharedProject } from './collaborationLinks.ts';
import type { SharedTarget } from './sharedTarget.ts';

interface Row { label: string; value: ReactNode; action?: ReactNode; tone?: 'ok' | 'bad' | 'warn' }
/** A folder of a shared server, whose project this page may not know. */
export interface SharedFolder { link: CollaborationLink; path: string; alias?: string; body: string }
/** The server judges the role; a project found there may have another. */
const NEW_PROJECT: SharedProjectInfo = { role: 'Owner', write_epoch: 0, me: '', members: [] };
const EVERYONE: Audience = { visibility: 'project', users: [] };

const withoutWrite = ({ for: id, choice: { write_epoch: _, ...choice } }: NonNullable<SharedStart['chosen']>) => ({ for: id, choice });
/** Writing is chosen anew each time the drawer opens, so it is not stored. */
export const storedStart = (kept?: SharedStart): SharedStart | undefined => kept?.chosen ? { ...kept, chosen: withoutWrite(kept.chosen) } : kept;
/** What another window stored, with the right to write chosen here if the rest of that choice is still the same. */
export const mergeStart = (was: SharedStart | undefined, next: SharedStart): SharedStart =>
  JSON.stringify(storedStart(was)?.chosen) === JSON.stringify(next.chosen) ? { ...next, chosen: was?.chosen } : next;

/**
 * The part of the new work drawer that sends to a shared project. What is chosen here is the drawer's:
 * it stays with the unsent text and goes with it. Who may read it holds for whatever project the text names by then.
 */
export function useSharedStart(target: SharedTarget | undefined, sources: Source[], folder: SharedFolder | undefined, kept: SharedStart | undefined, keep: (next: SharedStart) => void) {
  const { chosen, audience: audienceOf = EVERYONE } = kept ?? {};
  const source = folder?.link.id ?? (target && splitId(target.project.id)[0]), server = sources.find(s => s.id === source);
  const known = useSharedEngines(source);
  const targetId = folder ? `${folder.link.id}:${folder.path}` : target?.task?.id ?? target?.project.id;
  // One per target: a request that may have arrived at one says nothing about another.
  // Named as the server's, it goes when the server is disconnected.
  const sender = useSharedSend(targetId ? `shared-send:drawer:${targetId}` : 'shared-send:drawer', known.refresh, folder ? scopeId(folder.link.id, folder.path) : targetId);
  if (!targetId || !folder && !target?.project.shared) return { busy: sender.busy, edited: sender.edited };

  const { project, task } = target ?? {}, body = folder?.body ?? target!.body, info = folder ? NEW_PROJECT : project!.shared!, id = targetId;
  const start = (): NonNullable<SharedStart['chosen']> => {
    // Another thread's engine is worth keeping; its right to write is not.
    const { write_epoch: _, ...choice } = task ? getSharedChoice(task.id) : {} as SharedChoice;
    return { for: id, choice };
  };
  const { choice } = chosen?.for === id ? chosen : start(), { visibility, users: picked } = audienceOf;
  const change = (part: Partial<SharedChoice>) => keep({ ...kept, chosen: { for: id, choice: { ...choice, ...part } } });
  const limit = (part: Partial<Audience>) => keep({ ...kept, audience: { ...audienceOf, ...part } });
  const others = info.members.filter(m => m.id !== info.me);
  const users = visibility === 'selected' ? others.filter(m => picked.includes(m.id)).map(m => m.id) : [];
  const plan = sharedPlan(body, choice, info, known), offline = server && sharedProblem(server);
  // Every member of the folder's project sees its threads. A narrower choice made before is not widened silently.
  const tooNarrow = !!folder && visibility !== 'project';
  const audience = tooNarrow ? undefined : task ? visibilityLabel(task.shared?.access) : visibility === 'selected'
    ? others.filter(m => users.includes(m.id)).map(m => m.name).join(', ') : visibilityLabel({ visibility, users });
  // Until the server has answered, whether I am its admin is not known.
  const narrower = folder && { hint: folder.link.admin || !folder.link.connected ? '더 좁게 공개하려면 프로젝트를 추가한 뒤 @프로젝트로 시작하세요' : '더 좁게 공개하려면 @프로젝트로 시작하세요. 새 프로젝트는 서버 관리자만 추가할 수 있습니다',
    action: folder.link.admin && <button type="button" className="link" disabled={sender.busy} onClick={() => addSharedProject(folder.link.id)}>프로젝트 추가</button> };
  const rows: Row[] = [
    folder ? { label: '대상', value: `${folder.alias ? folder.alias + ' · ' : ''}${folder.link.address}:${folder.path} · 새 공유 스레드` }
      : { label: '대상', value: task ? `@${project!.name}#${task.seq} › “${task.title}” 이어가기` : `@${project!.name} · 새 공유 스레드` },
    ...(folder?.alias ? [{ label: '이름', value: '이 허브에서만 사용하는 프로젝트 별칭' }] : []),
    ...(folder && !folder.path.startsWith('~/') ? [{ label: '폴더', value: '워크스페이스 서버는 ~/로 시작하는 경로를 입력하세요', tone: 'bad' as const }] : []),
    offline ? { label: '서버', value: `${server!.name} · ${offline}`, tone: 'bad' } : folder && !server ? { label: '서버', value: folder.link.error || '워크스페이스 서버 연결 대기 중', tone: 'bad' }
      : { label: '서버', value: `${server?.name ?? ''} · 보낸 글과 결과가 이 서버에 저장됩니다` },
    narrower ? { label: '공개', value: `${tooNarrow ? '서버 폴더로 시작하면 프로젝트 전체에 공개됩니다. 공개 범위를 프로젝트 전체로 바꾸세요' : audience}. ${narrower.hint}`, action: narrower.action, ...(tooNarrow && { tone: 'bad' as const }) }
      : audience ? { label: '공개', value: audience } : { label: '공개', value: '볼 멤버를 고르세요', tone: 'bad' },
    { label: '실행', value: `${ENGINE_LABEL[plan.engine]} · ${plan.modelName}${plan.effort ? ` · ${plan.effort}` : ''} · 이 컴퓨터에서 실행` },
    { label: '권한', value: plan.write ? '쓰기 · 편집과 명령은 하나씩 승인' : '읽기 전용', tone: plan.write ? 'warn' : undefined },
    plan.problem ? { label: '할 일', value: plan.problem, tone: 'bad' } : { label: '할 일', value: body.trim() },
  ];
  const controls = <div className="shared-start">
    <SharedOptions choice={choice} project={info} plan={plan} engines={known.engines} disabled={sender.busy}
      onChange={change}>
      {!task && <Select aria-label="공개 범위" className="input" disabled={sender.busy} value={visibility} onChange={e => limit({ visibility: e.target.value as ThreadVisibility })}>
        <option value="project">프로젝트 전체에 공개</option>
        <option value="selected" disabled={!!folder || !others.length}>지정한 멤버에게 공개</option>
        <option value="private" disabled={!!folder}>나만 보기</option>
      </Select>}
    </SharedOptions>
    {!task && !folder && visibility === 'selected' && <div className="shared-members" role="group" aria-label="볼 수 있는 멤버">
      {others.map(m => <label key={m.id}><input type="checkbox" disabled={sender.busy} checked={users.includes(m.id)}
        onChange={e => limit({ users: e.target.checked ? [...users, m.id] : users.filter(u => u !== m.id) })} />{m.name}</label>)}
    </div>}
    {!plan.problem && <SharedPlanNotes plan={plan} />}
  </div>;
  const send = async () => {
    const receipt = await sender.send([id, visibility, users, body], (operation, signal) => folder
      ? api.startSharedFolder(folder.link.id, { ...plan.body, path: folder.path, alias: folder.alias }, operation, signal) : task
      ? api.sendShared(task.id, plan.body, operation, signal)
      : api.startShared({ ...plan.body, project_id: project!.id, visibility, users }, operation, signal));
    if (!receipt) return;
    const last = { engine: plan.engine, ...(plan.model !== undefined && { model: plan.model }) };
    // A thread that exists keeps what was chosen in it.
    setSharedChoice(receipt.task_id, task ? { last } : { ...choice, last });
    return receipt;
  };
  return { ok: rows.every(r => r.tone !== 'bad'), rows, controls, right: <SharedRight plan={plan} />, sender, busy: sender.busy, send, edited: sender.edited };
}
