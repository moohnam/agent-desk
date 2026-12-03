import { useEffect, useRef, useState } from 'react';
import { imeKey } from './keys.ts';
import { Modal } from './Modal.tsx';
import { api } from './api.ts';
import { SharedPending } from './workspace.ts';
import type { Project } from './types.ts';

export function ProjectRenameDialog({ project, onClose, onRenamed, onNotice }: {
  project: Project; onClose: () => void; onRenamed: (project: Project, expected?: Project) => void; onNotice: (message: string) => void;
}) {
  const [name, setName] = useState(project.name);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  return <Modal title="프로젝트 이름 바꾸기" onClose={onClose}>
    <form className="form" onSubmit={async event => {
      event.preventDefault();
      if (pending.current) return;
      const next = name.trim();
      if (!next) { setError('프로젝트 이름을 입력하세요'); return; }
      if (next === project.name) { onClose(); return; }
      pending.current = true; setSaving(true); setError('');
      try {
        const updated = await api.renameProject(project.id, next);
        if (active.current) { onRenamed(updated, project); onClose(); }
      }
      catch (cause) {
        if (!active.current) return;
        if (cause instanceof SharedPending) { onNotice(cause.message); onClose(); }
        else setError(cause instanceof Error ? cause.message : String(cause));
      } finally { pending.current = false; if (active.current) setSaving(false); }
    }}>
      <label className="field"><span className="lbl">프로젝트 이름</span>
        <input className="input" aria-label="프로젝트 이름" autoFocus value={name} disabled={saving}
          onKeyDown={event => { if (event.key === 'Enter' && imeKey(event.nativeEvent)) event.preventDefault(); }}
          onFocus={event => event.currentTarget.select()} onChange={event => { setName(event.target.value); setError(''); }} />
      </label>
      <p className="muted small">새 이름으로 @프로젝트를 지정할 수 있습니다. 공백, @, #, :은 쓸 수 없습니다.</p>
      {error && <p role="alert">{error}</p>}
      <div className="form-actions"><span className="spacer" />
        <button className="btn" type="button" onClick={onClose}>취소</button>
        <button className="btn primary" disabled={saving}>{saving ? '저장 중…' : '저장'}</button>
      </div>
    </form>
  </Modal>;
}
