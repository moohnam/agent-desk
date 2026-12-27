import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from './api.ts';
import { Modal } from './Modal.tsx';
import type { FileApp, FileAppList } from '../../shared/file-open.ts';
import './file-apps.css';

type PickRequest = {
  /** `editor` also becomes the editor for every text file; without a file it is only saved. */
  purpose: 'open' | 'editor'; current?: boolean; onSaved?: () => void;
  file?: { href: string; taskId: string; literal?: boolean; path: string; ext: string };
};
const PICK = 'desk-pick-file-app';
/** Shown by the app itself, so the choice outlives the menu, the post and the thread it began in. */
export const pickFileApp = (request: PickRequest) => { window.dispatchEvent(new CustomEvent(PICK, {detail:request})); };

export function FileAppPickerHost() {
  const [request, setRequest] = useState<{id:number; value:PickRequest} | null>(null);
  useEffect(() => {
    const show = (event: Event) => setRequest(previous => ({id:(previous?.id ?? 0) + 1, value:(event as CustomEvent<PickRequest>).detail}));
    window.addEventListener(PICK, show);
    return () => window.removeEventListener(PICK, show);
  }, []);
  return request && createPortal(<Picker key={request.id} {...request.value} onClose={() => setRequest(null)} />, document.body);
}

const SYSTEM = 'system';
function Picker({ purpose, file, current, onSaved, onClose }: PickRequest & { onClose: () => void }) {
  const [list, setList] = useState<FileAppList>(), [error, setError] = useState(''), [reload, setReload] = useState(0);
  const [query, setQuery] = useState(''), [choice, setChoice] = useState(''), [always, setAlways] = useState(false);
  const [busy, setBusy] = useState(false), [done, setDone] = useState('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const controller = new AbortController(); setError('');
    void api.fileApps(file, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setList(value);
      setChoice(previous => previous || (purpose === 'editor' ? value.editor?.id : value.linked?.id ?? (value.system ? SYSTEM : value.recommended[0]?.id)) || '');
    }, error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [file, purpose, reload]);
  const term = query.trim().toLowerCase();
  const matching = (apps: FileApp[]) => apps.filter(app => app.name.toLowerCase().includes(term));
  const recommended = matching(list?.recommended ?? []), known = new Set(list?.recommended.map(app => app.id));
  const others = matching((list?.apps ?? []).filter(app => !known.has(app.id)));
  const system = purpose === 'open' && list?.system && `macos 기본 앱 ${list.system.name}`.toLowerCase().includes(term) ? list.system : null;
  const shown = [...(system ? [SYSTEM] : []), ...recommended.map(app => app.id), ...others.map(app => app.id)];
  // Never act on a choice the search has hidden.
  const selected = shown.includes(choice) ? choice : term ? shown[0] ?? '' : '';
  const run = async (action: () => Promise<{saved?: boolean}>) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const result = await action();
      onSaved?.();
      if (!alive.current) return;
      if (result.saved === false) setDone('열기를 요청했지만 선택한 앱을 저장하지 못했습니다.'); else onClose();
    } catch (error) { if (alive.current) setError(error instanceof Error ? error.message : String(error)); }
    finally { if (alive.current) setBusy(false); }
  };
  const submit = (app = selected) => {
    if (!app || done) return;
    void run((): Promise<{saved?: boolean}> => file ? api.openFileWith(file, app, purpose === 'editor' ? 'editor' : always && file.ext ? 'extension' : undefined) : api.setFileEditor(app).then(() => ({})));
  };
  const row = (id: string, name: string, note?: string) => <label key={id} className="file-app" onDoubleClick={() => submit(id)}>
    <input type="radio" name="file-app" checked={selected === id} onChange={() => setChoice(id)} /><span>{name}</span>{note && <small className="muted">{note}</small>}
  </label>;
  const name = file?.path.split('/').at(-1);
  return <Modal title={purpose === 'editor' ? '편집기 선택' : '다른 앱으로 열기'} onClose={onClose}>
    <form className="file-apps" onSubmit={event => { event.preventDefault(); submit(); }}>
      {file && <p className="file-apps-name" title={file.path}>{current && '현재 파일 '}<strong>{name}</strong></p>}
      {purpose === 'editor' && <p className="muted small">텍스트와 코드 파일을 편집기로 열 때 사용합니다. 설정의 코드 뷰에서 바꿀 수 있습니다.</p>}
      <input autoFocus type="search" aria-label="앱 검색" placeholder="앱 검색" value={query} onChange={event => setQuery(event.target.value)} />
      <div className="file-apps-list" role="radiogroup" aria-label="앱">
        {!list && !error && <p className="muted" role="status">설치된 앱을 확인하는 중…</p>}
        {system && row(SYSTEM, `macOS 기본 앱 (${system.name})`)}
        {recommended.length > 0 && <p className="file-apps-group">이 파일을 열 수 있는 앱</p>}
        {recommended.map(app => row(app.id, app.name, list!.linked?.id === app.id ? '연결됨' : undefined))}
        {others.length > 0 && <p className="file-apps-group">모든 앱</p>}
        {others.map(app => row(app.id, app.name, list!.linked?.id === app.id ? '연결됨' : undefined))}
        {list && !shown.length && <p className="muted">맞는 앱이 없습니다. 응용 프로그램 폴더에 설치된 앱만 고를 수 있습니다.</p>}
      </div>
      {purpose === 'open' && file?.ext && <div className="file-apps-link">
        <label><input type="checkbox" checked={always} onChange={event => setAlways(event.target.checked)} />{selected === SYSTEM ? `앞으로 ${file.ext} 파일은 macOS 기본 앱으로 열기` : `앞으로 ${file.ext} 파일은 이 앱으로 열기`}</label>
        {list?.linked && <button type="button" className="link" disabled={busy} onClick={() => void run(async () => { await api.unlinkFileApp(file.ext); return {}; })}>{list.linked.name} 연결 해제</button>}
      </div>}
      {error && <p className="error" role="alert">{error}{!list && <> <button type="button" className="link" onClick={() => setReload(value => value + 1)}>다시 시도</button></>}</p>}
      {done && <p className="error" role="status">{done}</p>}
      <div className="form-actions">
        <button type="button" className="btn" onClick={onClose}>{done ? '닫기' : '취소'}</button>
        <button type="submit" className="btn primary" disabled={!selected || busy || !!done}>{!file ? '선택' : '열기'}</button>
      </div>
    </form>
  </Modal>;
}

/** The settings row for the shared editor; absent where this device cannot choose the hub's apps. */
export function FileEditorSetting({ visible }: { visible: boolean }) {
  const [editor, setEditor] = useState<FileApp | null>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    void api.fileEditor().then(value => { if (alive) setEditor(value.editor ?? null); }, () => {});
    return () => { alive = false; };
  }, [visible, revision]);
  if (editor === undefined) return null;
  return <div className="settings-row"><span><strong>파일 편집기</strong><span className="muted small">파일 우클릭 메뉴의 편집기로 사용할 앱입니다. {editor ? `현재 ${editor.name}` : '아직 선택하지 않았습니다.'}</span></span>
    <button type="button" className="btn" onClick={() => pickFileApp({purpose:'editor', onSaved:() => setRevision(value => value + 1)})}>{editor ? '변경…' : '선택…'}</button></div>;
}
