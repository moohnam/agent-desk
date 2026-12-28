import type { ReactNode } from 'react';
import { ENGINE_LABEL } from '../../shared/compose.ts';
import type { CollaborationEngine, SharedEngines, SharedProjectInfo } from '../../shared/collaboration.ts';
import { Select } from './Select.tsx';
import { AGY_REASON, choosesWrite, type SharedChoice, type SharedPlan } from './sharedPlan.ts';

const pick = <T extends string>(value: string) => value ? value as T : undefined;

/** What one shared request may do and runs with, chosen where it is written. */
export function SharedOptions({ choice, project, plan, engines, disabled, onChange, children }: {
  choice: SharedChoice; project: SharedProjectInfo; plan: SharedPlan; engines?: SharedEngines; disabled?: boolean;
  onChange: (change: Partial<SharedChoice>) => void; children?: ReactNode;
}) {
  const viewer = project.role === 'Viewer', engine = plan.body.engine;
  const option = engines?.engines.find(e => e.engine === engine);
  const models = option?.models ?? [], normal = models.find(m => m.isDefault);
  const model = choice.model === undefined ? normal : models.find(m => m.id === choice.model);
  const efforts = model?.efforts ?? [], choosable = !!engines?.engineChoice && !!models.length;
  // Their places are kept until the lists come, so nothing moves from under the pointer.
  const awaited = !engines || engines.engineChoice && option?.available && !models.length;
  return <div className="shared-options" role="group" aria-label="공유 요청 설정">
    <Select aria-label="쓰기 권한" className="input" disabled={disabled} value={choosesWrite(choice, project) ? 'write' : 'read'}
      onChange={e => onChange({ write_epoch: e.target.value === 'write' ? project.write_epoch : undefined })}>
      <option value="read" data-description="프로젝트 파일을 읽고 답합니다">읽기 전용</option>
      <option value="write" disabled={viewer} data-description={viewer ? '뷰어는 쓰기를 요청할 수 없습니다' : '파일 편집과 명령을 하나씩 승인합니다'}>쓰기</option>
    </Select>
    <Select aria-label="엔진" className="input" disabled={disabled || !engines} value={engine}
      onChange={e => onChange({ engine: e.target.value as CollaborationEngine, model: undefined, effort: undefined })}>
      {!engines && <option value={engine}>{ENGINE_LABEL[engine]}</option>}
      {engines?.engines.map(e => <option key={e.engine} value={e.engine} disabled={!e.available} data-description={e.reason}>{e.label}</option>)}
      <option value="agy" disabled data-description={AGY_REASON}>{ENGINE_LABEL.agy}</option>
    </Select>
    {choosable && <Select aria-label="모델" className="input" disabled={disabled} value={choice.model ?? ''}
      onChange={e => {
        const next = pick<string>(e.target.value), row = models.find(m => next === undefined ? m.isDefault : m.id === next);
        onChange({ model: next, ...(choice.effort && row && !row.efforts.includes(choice.effort) && { effort: undefined }) });
      }}>
      <option value="">{engine === 'pi' && !normal ? '모델을 고르세요' : `기본 모델${normal ? ` · ${normal.label}` : ''}`}</option>
      {models.map(m => <option key={m.id} value={m.id} data-description={m.id === m.label ? undefined : m.id}>{m.label}</option>)}
      {choice.model !== undefined && !model && <option value={choice.model} disabled>{choice.model} · 현재 목록에 없음</option>}
    </Select>}
    {awaited && <><Select aria-label="모델" className="input" disabled value={choice.model ?? ''}><option value={choice.model ?? ''}>{choice.model ?? (engines ? '모델 목록 없음' : '모델 확인 중')}</option></Select>
      <Select aria-label="추론 강도" className="input" disabled value={choice.effort ?? ''}><option value={choice.effort ?? ''}>{choice.effort ?? '추론 강도 기본'}</option></Select></>}
    {choosable && <Select aria-label="추론 강도" className="input" disabled={disabled || !efforts.length && choice.effort === undefined} value={choice.effort ?? ''}
      onChange={e => onChange({ effort: pick(e.target.value) })}>
      <option value="">{efforts.length || choice.effort !== undefined ? '추론 강도 기본' : '추론 강도 없음'}{model?.defaultEffort ? ` · ${model.defaultEffort}` : ''}</option>
      {efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
      {choice.effort !== undefined && !efforts.includes(choice.effort) && <option value={choice.effort} disabled>{choice.effort} · 이 모델에서 쓸 수 없음</option>}
    </Select>}
    {children}
  </div>;
}

/** What the request will really be allowed, beside the button that sends it. */
export function SharedRight({ plan }: { plan: SharedPlan }) {
  return <span className={`shared-right${plan.write ? ' write' : ''}`} role="status" aria-label={`이 요청의 권한: ${plan.write ? '쓰기' : '읽기 전용'}`}
    title={plan.write ? '파일 편집과 명령을 하나씩 승인한 뒤 실행합니다' : '프로젝트 파일을 읽고 답하기만 합니다'}>
    {plan.write ? plan.typedWrite ? '쓰기 · #write' : '쓰기' : '읽기 전용'}</span>;
}

/** Why a request was not taken. When an earlier one may have been, only the user can say that the next is new. */
export function SharedRefusal({ sender, disabled, onRenew }: {
  sender: { refused: string; again?: 'maybe' | 'accepted'; busy: boolean; renew: () => void }; disabled: boolean; onRenew: () => void;
}) {
  if (!sender.refused) return null;
  return <div className="reply-note warn" role="alert">{sender.refused}{sender.again && <>
    {sender.again === 'maybe' ? <><br />앞서 보낸 요청이 이미 접수됐을 수 있습니다. 스레드에서 확인하고, 없을 때만 새 요청으로 보내세요.</> : ''}{' '}
    <button type="button" className="link" disabled={disabled || sender.busy} onClick={() => { sender.renew(); onRenew(); }}>새 요청으로 보내기</button>
  </>}</div>;
}

/** What is easy to miss about how this request will run. */
export function SharedPlanNotes({ plan }: { plan: SharedPlan }) {
  return <>
    {plan.tagged && <div className="reply-note" role="status">이 요청에만 적용: {ENGINE_LABEL[plan.engine]} · {plan.modelName}{plan.effort ? ` · ${plan.effort}` : ''}</div>}
    {plan.engine === 'pi' && <div className="reply-note">고른 Pi 모델과 추론 강도는 이 기기에만 저장하고 멤버에게 보이지 않습니다.</div>}
    {plan.changed && <div className="reply-note">모델이 바뀌어, 이전 모델이 읽은 파일 내용은 이어지지 않습니다.</div>}
  </>;
}
