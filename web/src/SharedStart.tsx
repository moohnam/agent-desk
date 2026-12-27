import { useState, type ReactNode } from 'react';
import type { ThreadVisibility } from '../../shared/collaboration.ts';
import { ENGINE_LABEL } from '../../shared/compose.ts';
import { api } from './api.ts';
import { splitId, type Source } from './federation.ts';
import { Select } from './Select.tsx';
import { getSharedChoice, setSharedChoice } from './sharedChoice.ts';
import { useSharedEngines } from './sharedEngines.ts';
import { SharedOptions, SharedPlanNotes, SharedRight } from './SharedOptions.tsx';
import { sharedPlan, type SharedChoice } from './sharedPlan.ts';
import { sharedProblem, visibilityLabel } from './sharedProjects.ts';
import { useSharedSend } from './sharedSend.ts';
import type { SharedTarget } from './sharedTarget.ts';

interface Row { label: string; value: ReactNode; tone?: 'ok' | 'bad' | 'warn' }
interface Chosen { for: string; choice: SharedChoice; visibility: ThreadVisibility; users: string[] }

/** The part of the new work drawer that sends to a shared project. Writing is chosen anew each time it opens. */
export function useSharedStart(target: SharedTarget | undefined, sources: Source[]) {
  const [chosen, setChosen] = useState<Chosen>();
  const source = target && splitId(target.project.id)[0], server = sources.find(s => s.id === source);
  const known = useSharedEngines(source);
  const sender = useSharedSend('shared-send:drawer', known.refresh);
  if (!target?.project.shared) return { busy: sender.busy, edited: sender.edited };

  const { project, task, body } = target, info = project.shared!, id = task?.id ?? project.id;
  const start = (): Chosen => {
    // Another thread's engine is worth keeping; its right to write is not.
    const { write_epoch: _, ...choice } = task ? getSharedChoice(task.id) : {} as SharedChoice;
    return { for: id, choice, visibility: 'project', users: [] };
  };
  const { choice, visibility, users: picked } = chosen?.for === id ? chosen : start();
  const change = (part: Partial<Chosen>) => setChosen(old => ({ ...old?.for === id ? old : start(), ...part }));
  const others = info.members.filter(m => m.id !== info.me);
  const users = visibility === 'selected' ? others.filter(m => picked.includes(m.id)).map(m => m.id) : [];
  const plan = sharedPlan(body, choice, info, known), offline = server && sharedProblem(server);
  const audience = task ? visibilityLabel(task.shared?.access) : visibility === 'selected'
    ? others.filter(m => users.includes(m.id)).map(m => m.name).join(', ') : visibilityLabel({ visibility, users, creator: info.me });
  const rows: Row[] = [
    { label: '대상', value: task ? `@${project.name}#${task.seq} › “${task.title}” 이어가기` : `@${project.name} · 새 공유 스레드` },
    offline ? { label: '서버', value: `${server.name} · ${offline}`, tone: 'bad' } : { label: '서버', value: `${server?.name ?? ''} · 보낸 글과 결과가 이 서버에 저장됩니다` },
    audience ? { label: '공개', value: audience } : { label: '공개', value: '볼 멤버를 고르세요', tone: 'bad' },
    { label: '실행', value: `${ENGINE_LABEL[plan.engine]} · ${plan.modelName}${plan.effort ? ` · ${plan.effort}` : ''} · 이 컴퓨터에서 실행` },
    { label: '권한', value: plan.write ? '쓰기 · 편집과 명령은 하나씩 승인' : '읽기 전용', tone: plan.write ? 'warn' : undefined },
    plan.problem ? { label: '할 일', value: plan.problem, tone: 'bad' } : { label: '할 일', value: body.trim() },
  ];
  const controls = <div className="shared-start">
    <SharedOptions choice={choice} project={info} plan={plan} engines={known.engines} disabled={sender.busy}
      onChange={part => change({ choice: { ...choice, ...part } })}>
      {!task && <Select aria-label="공개 범위" className="input" disabled={sender.busy} value={visibility} onChange={e => change({ visibility: e.target.value as ThreadVisibility })}>
        <option value="project">프로젝트 전체에 공개</option>
        <option value="selected" disabled={!others.length}>지정한 멤버에게 공개</option>
        <option value="private">나만 보기</option>
      </Select>}
    </SharedOptions>
    {!task && visibility === 'selected' && <div className="shared-members" role="group" aria-label="볼 수 있는 멤버">
      {others.map(m => <label key={m.id}><input type="checkbox" disabled={sender.busy} checked={users.includes(m.id)}
        onChange={e => change({ users: e.target.checked ? [...users, m.id] : users.filter(u => u !== m.id) })} />{m.name}</label>)}
    </div>}
    {!plan.problem && <SharedPlanNotes plan={plan} />}
  </div>;
  const send = async () => {
    const { engine, model, effort, write } = plan.body;
    const receipt = await sender.send([id, visibility, users, body], [engine, model, effort, write], operation => task
      ? api.sendShared(task.id, plan.body, operation)
      : api.startShared({ ...plan.body, project_id: project.id, visibility, users }, operation));
    if (!receipt) return;
    const last = { engine: plan.engine, ...(plan.model !== undefined && { model: plan.model }) };
    // A thread that exists keeps what was chosen in it.
    setSharedChoice(receipt.task_id, task ? { last } : { ...choice, last });
    setChosen(undefined);
    return receipt;
  };
  return { ok: rows.every(r => r.tone !== 'bad'), rows, controls, right: <SharedRight plan={plan} />, refused: sender.refused, busy: sender.busy, send, edited: sender.edited };
}
