import { frontmatter, skillDelivery, setSkillDelivery, type SkillDelivery } from '../../shared/skill-markdown.ts';
import { RequestTimeout } from './requestTimeout.ts';
import { readSkillRecovery, writeSkillRecovery, clearSkillRecovery } from './skillRecovery.ts';
import { useConfirm } from './useConfirm.tsx';
import { imeKey } from './keys.ts';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api.ts';
import { Select } from './Select.tsx';
import { Modal } from './Modal.tsx';
import { refreshSkills, useSkills } from './skills.ts';

type Recovery = { creating: boolean; name: string; path: string; content: string; saved: string; revision?: string };

const SCRIPT_TEMPLATE = '#!/usr/bin/env bash\nset -euo pipefail\n\n';

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Two clicks to delete: the first arms the button, the second acts. */
function DeleteButton({ label, onDelete }: { label: string; onDelete: () => void }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => { if (!armed) return; const t = setTimeout(() => setArmed(false), 3000); return () => clearTimeout(t); }, [armed]);
  return (
    <button className="btn danger" onClick={() => (armed ? onDelete() : setArmed(true))}>
      {armed ? '한 번 더 누르면 삭제' : label}
    </button>
  );
}

const NEW_SKILL_TEMPLATE = `---
name: ""
description: ""
desk-delivery: auto
---

# 스킬 제목

## 절차

1. 이 스킬을 사용할 때 따를 지침을 작성하세요.
`;

/**
 * Lists the desk skills and edits their files. Skills live in one directory that Claude (as the
 * `desk` plugin) and Codex (as an extra skills root) both read; `#<name>` in a message uses one.
 */
export function SkillsDialog({ onClose }: { onClose: () => void }) {
  const { confirm, confirmation } = useConfirm();
  const skills = useSkills();
  const [initialRecovery] = useState(() => readSkillRecovery<Recovery>());
  const recoveryKey = useRef(initialRecovery?.key);
  const [recovery, setRecovery] = useState(initialRecovery?.value);
  const [revision, setRevision] = useState<string | undefined>(recovery?.revision);
  const [creating, setCreating] = useState(recovery?.creating ?? false);
  const [loading, setLoading] = useState(!recovery);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [sel, setSel] = useState<string | null>(recovery && !recovery.creating ? recovery.name : null);
  const [path, setPath] = useState(recovery?.path ?? 'SKILL.md');
  const [content, setContent] = useState(recovery?.content ?? '');
  const [saved, setSaved] = useState(recovery?.saved ?? '');
  const [newPath, setNewPath] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [serverContent, setServerContent] = useState<string>();
  const [note, setNote] = useState<string | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const skill = creating ? {name: '새 스킬', files: []} : skills.find((s) => s.name === sel) ?? (recovery ? {name: recovery.name, files: []} : null);
  const delivery = path === 'SKILL.md' ? skillDelivery(content) : undefined;
  const dirty = creating || content !== saved;

  useEffect(() => { if (!creating && !sel && skills.length) setSel(skills[0].name); }, [skills, sel, creating]);

  useEffect(() => {
    if (!sel || creating || recovery) return;
    let live = true;
    setLoading(true); setError(null); setServerContent(undefined);
    api.readSkillFile(sel, path)
      .then((f) => { if (live) { setContent(f.content); setSaved(f.content); setRevision(f.revision); } })
      .catch((e) => { if (live) { setContent(''); setSaved(''); setError(message(e)); } })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [sel, path, creating, recovery]);

  const leave = async () => !recovery && !savingRef.current && (!dirty || await confirm('저장하지 않은 변경이 있습니다. 버릴까요?')) && !savingRef.current;
  const open = async (name: string, file = 'SKILL.md') => { if (await leave()) { setNote(null); setCreating(false); setSel(name); setPath(file); } };

  const newSkill = async () => {
    if (!await leave()) return;
    setLoading(false); setCreating(true); setSel(null); setPath('SKILL.md');
    setContent(NEW_SKILL_TEMPLATE); setSaved(''); setError(null); setNote(null);
    requestAnimationFrame(() => editor.current?.focus());
  };
  const remember = (value: Recovery | undefined) => {
    if (value) recoveryKey.current = writeSkillRecovery(value, recoveryKey.current);
    else { clearSkillRecovery(recoveryKey.current); recoveryKey.current = undefined; }
    setRecovery(value);
  };
  const checkSaved = async () => {
    if (!recovery || savingRef.current) return;
    savingRef.current = true; setSaving(true); setError(null);
    try {
      const file = await api.readSkillFile(recovery.name, recovery.path);
      if (file.content !== recovery.content) {
        setCreating(false); setSel(recovery.name);
        setServerContent(file.content); setRevision(file.revision);
        remember({...recovery, creating: false, revision: file.revision});
        setError('서버 내용이 초안과 다릅니다. 아래 서버 내용을 확인하세요. 다시 저장하면 보관한 초안으로 덮어씁니다.');
        return;
      }
      setCreating(false); setSel(recovery.name); setSaved(recovery.content); setRevision(file.revision); remember(undefined); setNote('서버에 저장된 내용을 확인했습니다.');
      void refreshSkills();
    } catch (e) { setError(message(e)); }
    finally { savingRef.current = false; setSaving(false); }
  };
  const save = async () => {
    if ((!sel && !creating) || loading || savingRef.current) return;
    savingRef.current = true; setSaving(true); setError(null);
    const attempt = {creating, name: creating ? frontmatter(content).name ?? '' : sel!, path, content, saved, revision};
    try {
      if (creating) {
        const created = await api.createSkillFromContent(content);
        setCreating(false); setSel(created.name); setRevision(created.file_revision);
      } else { const result = await api.writeSkillFile(sel!, path, content, revision); setRevision(result.file_revision); }
      setSaved(content); remember(undefined); setNote('저장했습니다');
      void refreshSkills();
    } catch (e) {
      if (e instanceof RequestTimeout || e instanceof ApiError && e.status === 409) {
        remember(attempt); setServerContent(undefined);
      }
      setError(message(e));
    }
    finally { savingRef.current = false; setSaving(false); }
  };

  const addFile = async () => {
    const p = newPath.trim().replace(/^\/+/, '');
    if (!sel || !p || loading || !await leave()) return;
    savingRef.current = true; setSaving(true); setError(null);
    try {
      await api.writeSkillFile(sel, p, p.startsWith('scripts/') || /\.(sh|bash)$/.test(p) ? SCRIPT_TEMPLATE : '', null);
      setNewPath('');
      await refreshSkills();
      setPath(p);
      requestAnimationFrame(() => editor.current?.focus());
    } catch (e) { setError(message(e)); }
    finally { savingRef.current = false; setSaving(false); }
  };

  const removeFile = async () => {
    if (!sel || loading || savingRef.current) return;
    savingRef.current = true; setSaving(true);
    try { await api.deleteSkillFile(sel, path, revision); await refreshSkills(); setPath('SKILL.md'); }
    catch (e) { setError(message(e)); }
    finally { savingRef.current = false; setSaving(false); }
  };

  const removeSkill = async () => {
    if (!sel || loading || savingRef.current) return;
    savingRef.current = true; setSaving(true);
    try { await api.deleteSkill(sel); setSel(null); setPath('SKILL.md'); await refreshSkills(); }
    catch (e) { setError(message(e)); }
    finally { savingRef.current = false; setSaving(false); }
  };

  return (
    <>{confirmation}<Modal title="스킬" wide onClose={async () => { if (!savingRef.current && (recovery || await leave())) onClose(); }}>
      <div className="skills">
        <aside className="sk-list">
          <button className="btn" onClick={newSkill} disabled={saving || !!recovery}>새 스킬</button>
          {skills.length === 0 && <p className="muted">새 스킬을 눌러 템플릿에서 작성하세요.</p>}
          {skills.map((s) => (
            <button key={s.name} disabled={!!recovery} className={`sk-item${!creating && s.name === sel ? ' on' : ''}`} onClick={() => s.name !== sel && open(s.name)}>
              <span className="k">#{s.name}</span>
              <span className="d">{s.error ?? (s.description || '설명 없음')}</span>
            </button>
          ))}
        </aside>
        {skill ? (
          <section className="sk-main">
            <div className="sk-head">
              <code>{creating ? '새 스킬 · 저장 전' : `#${skill.name}`}</code>
              <span className="muted">새 작업이나 스레드 입력창에 쓰면 그 메시지에만 이 스킬을 적용합니다 (Claude·Codex·Antigravity 공통)</span>
              <span className="spacer" />
              {!creating && !saving && !recovery && <DeleteButton label="스킬 삭제" onDelete={removeSkill} />}
            </div>
            {!creating && <div className="sk-files">
              {skill.files.map((f) => (
                <button key={f.path} disabled={!!recovery} className={`sk-file${f.path === path ? ' on' : ''}`}
                  title={`${f.size} bytes${f.executable ? ' · 실행 가능' : ''}`}
                  onClick={async () => { if (f.path !== path && await leave()) setPath(f.path); }}>
                  {f.path}{f.executable ? ' *' : ''}
                </button>
              ))}
              <input className="input sk-path" placeholder="새 파일 (예: scripts/run.sh)" value={newPath}
                onChange={(e) => setNewPath(e.target.value)}
                onKeyDown={(e) => { if (!imeKey(e.nativeEvent) && !e.defaultPrevented && !e.repeat && e.key === 'Enter') void addFile(); }} />
              <button className="btn" disabled={!newPath.trim() || saving || loading || !!recovery} onClick={addFile}>추가</button>
            </div>}
            {serverContent !== undefined && <details><summary>서버의 현재 내용</summary><pre>{serverContent}</pre></details>}
            {path === 'SKILL.md' && <label className="sk-head">전달 방식
              <Select className="input" aria-label="스킬 전달 방식" disabled={saving || loading || !!recovery || !delivery}
                value={delivery ?? ''} onChange={e => { setContent(setSkillDelivery(content, e.target.value as SkillDelivery)); setNote(null); }}>
                {!delivery && <option value="">메타데이터 확인</option>}
                <option value="auto">자동</option><option value="inline">본문 포함</option><option value="file">파일 참조</option>
              </Select>
              <span className="muted">{!delivery ? '메타데이터 구분선과 desk-delivery 값을 확인하세요.' : delivery === 'inline' ? '입력당 본문 합계 32 KiB를 넘기는 스킬은 파일로 참조합니다.' :
                delivery === 'file' ? '에이전트가 요청 시점의 파일을 읽습니다.' : '2 KiB 이하의 독립 스킬만 본문을 포함합니다.'}</span>
            </label>}
            <textarea ref={editor} className="input sk-editor" spellCheck={false} readOnly={!!recovery} disabled={saving || loading} aria-label="스킬 본문" value={content}
              onChange={(e) => { setContent(e.target.value); setNote(null); }}
              onKeyDown={(e) => {
                if (!imeKey(e.nativeEvent) && !e.defaultPrevented && !e.repeat && (e.metaKey || e.ctrlKey) && (e.code === 'KeyS' || e.key === 'Enter')) { e.preventDefault(); if (!recovery) void save(); }
              }} />
            <div className="form-actions">
              {error ? <p className="error">{error}</p>
                : <span className="muted">{note ?? (path === 'SKILL.md'
                  ? '맨 앞 --- 블록의 name·description은 필수입니다. 에이전트는 description을 보고 스킬을 고릅니다.'
                  : path.startsWith('scripts/') ? 'scripts/ 아래 파일은 실행 권한을 붙여 저장합니다.' : '')}</span>}
              <span className="spacer" />
              {!saving && !loading && !recovery && path !== 'SKILL.md' && <DeleteButton label="파일 삭제" onDelete={removeFile} />}
              <span className="muted"><kbd>⌘</kbd><kbd>S</kbd></span>
              {recovery && <><span className="muted">초안을 보관했습니다. 창을 닫고 다시 열어도 복구됩니다.</span><button className="btn" disabled={saving} onClick={checkSaved}>저장 결과 확인</button><button className="btn" disabled={saving} onClick={async () => { if (await confirm('보관한 초안을 버릴까요? 서버에서 이미 처리된 저장은 취소되지 않습니다.')) { remember(undefined); setCreating(false); setSel(null); setContent(''); setSaved(''); setPath('SKILL.md'); } }}>보관한 초안 버리기</button></>}
              <button className="btn primary" disabled={!dirty || saving || loading} onClick={save}>{saving ? '저장 중…' : recovery ? '같은 내용으로 다시 저장' : '저장'}</button>
            </div>
          </section>
        ) : (
          <section className="sk-main sk-empty muted">왼쪽에서 스킬을 고르거나 새로 만드세요.</section>
        )}
      </div>
    </Modal></>
  );
}
