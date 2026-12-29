import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Quote, RefreshCw, WrapText, X } from 'lucide-react';
import hljs from 'highlight.js/lib/common';
import type { DirectoryPage } from '../../shared/collaboration.ts';
import { CodeFileDivider } from './CodeFileDivider.tsx';
import { language } from './codeLanguage.ts';
import { linkRequest } from './collaborationLinks.ts';
import { setDiffWrap, useDiffWrap } from './diffWrap.ts';
import { splitId } from './federation.ts';
import { imeKey, latinKey, paneToggle } from './keys.ts';
import { PaneSizeButton } from './PaneSizeButton.tsx';
import type { SharedCodeRequest } from './sharedCode.ts';
import { changeSharedDraft, dropSharedLine, getSharedDraft, getSharedLine, setSharedLine, useSharedDraft, type SharedDraft } from './sharedDraft.ts';
import type { TaskView } from './types.ts';

interface Source { path: string; text: string; revision: string }
const PAGE = 200;
const parent = (path: string) => path.split('/').slice(0, -1).join('/');
const problem = (error: unknown) => error instanceof TypeError || (error as Error)?.name === 'TimeoutError' ? '서버와 연결하지 못했습니다.' : error instanceof Error ? error.message : String(error);
/** The server no longer lets this member read it. */
const refused = (error: unknown) => [401, 403, 404].includes((error as { status?: number })?.status ?? 0);

/**
 * The code view of a shared thread: the project's files on its server, and one line to ask about.
 * It has no Git, no file menu and no preview, as those all belong to files of this computer.
 */
export function SharedCodePanel({ task, request, changed, expanded, onExpand, onClose, onReply }: {
  task: TaskView; request: SharedCodeRequest; expanded?: boolean; onExpand?: () => void; onClose: () => void;
  /** Moves on to the reply box, which the picked line is attached to. */
  onReply: () => void;
  /** Differs once the project's files changed. */
  changed?: number;
}) {
  const [server] = splitId(task.id), project = splitId(task.project_id)[1];
  const [folder, setFolder] = useState(() => parent(request.path ?? '')), [path, setPath] = useState(request.path);
  const [items, setItems] = useState<DirectoryPage['items']>(), [next, setNext] = useState<string | null>(null);
  const [file, setFile] = useState<Source>(), [limit, setLimit] = useState(PAGE);
  const [listError, setListError] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [reading, setReading] = useState(false), [reload, setReload] = useState(0);
  const { line } = useSharedDraft(task.id), wrap = useDiffWrap();
  const root = useRef<HTMLElement>(null), scroll = useRef<HTMLDivElement>(null), listing = useRef(0), shown = useRef(0);
  useLayoutEffect(() => {
    const pane = root.current;
    if (expanded && pane && !pane.contains(document.activeElement) && !document.querySelector('[aria-modal=true]')) pane.focus({ preventScroll: true });
  }, [expanded]);

  // An answer that comes after another folder, file or thread was opened is dropped.
  const list = async (after: string, before: DirectoryPage['items'], enough: number) => {
    const asked = ++listing.current;
    setListError('');
    try {
      let page: DirectoryPage;
      do {
        page = await linkRequest<DirectoryPage>(server, { action: 'browse', project, folder, after });
        if (asked !== listing.current) return;
        before = [...before, ...page.items]; after = page.next ?? '';
      } while (page.next && before.length < enough);
      shown.current = before.length;
      setItems(before); setNext(page.next);
    } catch (error) {
      if (asked !== listing.current) return;
      if (refused(error)) { setItems(undefined); setNext(null); }
      setListError(problem(error));
    }
  };
  // Read again, the list stays as long as it was.
  useEffect(() => { void list('', [], shown.current); return () => { listing.current++; }; }, [server, project, folder, changed, reload]);
  useEffect(() => {
    if (!path) return;
    let live = true;
    setReading(true); setError('');
    void linkRequest<{ text: string; revision: string }>(server, { action: 'source', project, path }).then(({ text, revision }) => {
      if (!live) return;
      setFile({ path, text, revision });
      const picked = getSharedLine(task.id);
      if (picked?.path !== path || picked.revision === revision) return;
      dropSharedLine(task.id, picked);
      setNotice('파일이 바뀌어 고른 줄을 해제했습니다. 줄을 다시 골라 주세요.');
    }, error => {
      if (!live) return;
      setError(problem(error));
      if (!refused(error)) return;
      setFile(undefined);
      // With a text the line stays: without it the text would ask something else. The server judges the line when it is sent.
      const { line, text } = getSharedDraft(task.id);
      if (line?.path === path && !text.trim()) setSharedLine(task.id, undefined);
    }).finally(() => { if (live) setReading(false); });
    return () => { live = false; };
  }, [server, project, path, changed, reload, task.id]);

  const open = (next: string) => {
    if (next === path) return;
    setPath(next); setFile(undefined); setError(''); setNotice(''); setLimit(PAGE);
    scroll.current?.scrollTo(0, 0);
  };
  const browse = (next: string) => { shown.current = 0; setItems(undefined); setNext(null); setListError(''); setFolder(next); };
  const at = (name: string) => folder ? folder + '/' + name : name;
  const files = (items ?? []).filter(item => !item.directory).map(item => at(item.name)), position = path ? files.indexOf(path) : -1;
  const missing = file?.revision === 'new';
  // As the server counts them, so that every line shown can be asked about.
  const rows = useMemo(() => file && file.revision !== 'new' ? file.text.split('\n') : [], [file]);
  const lang = path && language(path), highlighted = useMemo(() => new Map<number, string | undefined>(), [rows, lang]);
  const highlight = (index: number) => {
    if (!highlighted.has(index)) highlighted.set(index, lang && hljs.getLanguage(lang) && rows[index].length < 8000
      ? hljs.highlight(rows[index], { language: lang, ignoreIllegals: true }).value : undefined);
    return highlighted.get(index);
  };
  const linked = path === request.path && request.line ? Math.min(request.line, rows.length) - 1 : -1;
  const revealed = useRef(false);
  useLayoutEffect(() => {
    if (linked < 0 || revealed.current) return;
    if (linked >= limit) { setLimit(Math.ceil((linked + 1) / PAGE) * PAGE); return; }
    scroll.current?.querySelector(`[data-diff-row="${linked}"]`)?.scrollIntoView({ block: 'center' });
    revealed.current = true;
  }, [linked, limit, rows]);
  const picked = file && line?.path === file.path && line.revision === file.revision ? line.line - 1 : -1;
  const pick = (index: number) => {
    if (!file || missing) return;
    setNotice(''); setSharedLine(task.id, { path: file.path, line: index + 1, revision: file.revision });
  };
  /** The click under way only closes the menu of a selection. */
  const closing = useRef(false);
  /** What the first click of a double click changed. */
  const before = useRef<Pick<SharedDraft, 'line' | 'dropped'> & { picked: SharedDraft['line'] }>(undefined);
  const clicked = (index: number, detail: number) => {
    // From the keyboard no press came before.
    if (detail && closing.current) { before.current = undefined; return; }
    if (window.getSelection()?.isCollapsed === false) {
      const was = before.current;
      // It chose a word, not the line.
      if (detail === 2 && was && was.picked === getSharedLine(task.id)) changeSharedDraft(task.id, { line: was.line, dropped: was.dropped });
      before.current = undefined;
      return;
    }
    const { line, dropped } = getSharedDraft(task.id);
    pick(index);
    before.current = { line, dropped, picked: getSharedLine(task.id) };
  };
  const [cursor, setCursor] = useState(0);
  const stop = cursor < Math.min(limit, rows.length) ? cursor : 0;
  const move = (index: number) => {
    if (index < 0 || index >= rows.length) return;
    const focus = () => scroll.current?.querySelector<HTMLElement>(`[data-diff-row="${index}"] button.code-sign`)?.focus();
    if (index >= limit) { setLimit(limit + PAGE); requestAnimationFrame(focus); } else focus();
  };

  return <aside ref={root} className="code-panel" aria-label="코드뷰" tabIndex={-1} onKeyDown={event => {
    const typing = (event.target as Element).closest('input, textarea, select, [data-desk-input]');
    if (imeKey(event.nativeEvent)) { event.stopPropagation(); return; }
    const key = latinKey(event.nativeEvent), plain = !event.metaKey && !event.ctrlKey && !event.altKey;
    if (!typing && plain && (key === '[' || key === ']')) {
      event.preventDefault(); event.stopPropagation();
      const next = position < 0 ? undefined : files[position + (key === ']' ? 1 : -1)];
      if (next && !event.repeat) { scroll.current?.focus({ preventScroll: true }); open(next); }
      return;
    }
    if (!typing && event.shiftKey && event.code === 'KeyF') return;
    if (event.key !== 'Escape') {
      const help = event.key === '?' && plain;
      if (!paneToggle(event) && (event.target !== event.currentTarget || !help)) event.stopPropagation();
      return;
    }
    // The menu of a selection closes first, and the line stays.
    if (document.querySelector('.selection-actions')) return;
    // A picked line is let go before the panel closes, as in the code view of other threads.
    if (!event.defaultPrevented && !event.repeat && picked >= 0) {
      event.preventDefault(); event.stopPropagation(); setSharedLine(task.id, undefined);
      if (!document.activeElement?.closest('button.code-sign')) scroll.current?.focus({ preventScroll: true });
    }
  }}>
    <header><strong>코드뷰</strong><span className="code-task" title={task.title}>{task.title}</span>
      <button className="icon-btn" aria-label="코드 새로고침" title="파일과 목록 다시 읽기" onClick={() => setReload(n => n + 1)}><RefreshCw size={16} /></button>
      <PaneSizeButton name="코드뷰" expanded={expanded} onExpand={onExpand} />
      <button className="icon-btn" aria-label="코드 창 닫기" onClick={onClose}><X size={16} /></button></header>
    <div className="code-scope-bar"><div className="code-scope"><span className="code-root" title={task.project_name}>{task.project_name}{folder && ' / ' + folder}</span><small>공유 서버의 파일 · 읽기 전용</small></div></div>
    {listError && <p role="alert">목록을 읽지 못했습니다: {listError}{items && ' · 마지막으로 읽은 목록입니다.'}</p>}
    <div className="code-main">
      <nav className="code-files" aria-label="공유 프로젝트 파일">
        {folder && <button className="code-file" onClick={() => browse(parent(folder))}>↑ 상위 폴더</button>}
        {!items && !listError && <p role="status">목록을 불러오는 중…</p>}
        {items && !items.length && <p>빈 폴더입니다.</p>}
        {items?.map(({ name, directory }) => directory
          ? <button className="code-file" key={name + '/'} title={at(name)} onClick={() => browse(at(name))}>▸ {name}/</button>
          : <button className="code-file" key={name} title={at(name)} aria-pressed={at(name) === path} onClick={() => open(at(name))}><span className="code-file-name">{name}</span></button>)}
        {next && <button className="code-more" onClick={() => void list(next, items ?? [], 0)}>더 보기</button>}
      </nav>
      <CodeFileDivider />
      <section className="code-view">
        {path && <div className="code-file-head">
          <button aria-label="이전 파일" title="이전 파일 ([)" disabled={position <= 0} onClick={() => open(files[position - 1])}><ChevronUp size={15} /></button>
          <button aria-label="다음 파일" title="다음 파일 (])" disabled={position < 0 || position >= files.length - 1} onClick={() => open(files[position + 1])}><ChevronDown size={15} /></button>
          <span className="code-path" title={path}>{path.includes('/') && <span>{parent(path)}/</span>}<b>{path.split('/').at(-1)}</b></span>
          {position >= 0 && <small>{position + 1} / {files.length}</small>}
          <button aria-label="긴 줄 줄바꿈" aria-pressed={wrap} title="긴 줄 줄바꿈" onClick={() => setDiffWrap(!wrap)}><WrapText size={15} /></button>
        </div>}
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert">파일을 읽지 못했습니다: {error}{file && ' · 마지막으로 읽은 내용입니다.'}</p>}
        {reading && !file && <p role="status">파일을 불러오는 중…</p>}
        {missing && <p role="status">파일이 없습니다. 지워졌거나 이름이 바뀌었을 수 있습니다.</p>}
        {!missing && linked >= 0 && request.revision && file?.revision !== request.revision && <p role="status">글에서 가리킨 뒤 파일이 바뀌었습니다. 줄 위치가 다를 수 있습니다.</p>}
        <div className="code-diff-area"><div className={wrap ? 'code-diff wrap' : 'code-diff'} ref={scroll} tabIndex={0} aria-label="파일 원문"
          onPointerDownCapture={() => { closing.current = !!document.querySelector('.selection-actions'); }}
          data-selection-task={rows.length ? task.id : undefined} data-selection-source={`공유 파일 ${JSON.stringify(path)}`}>
          {!path && <p>목록에서 읽을 파일을 선택해 주세요.</p>}
          {rows.slice(0, limit).map((text, index) => {
            const html = highlight(index);
            return <div key={index} data-diff-row={index} className={`code-line context${index === linked ? ' linked-line' : ''}${index === picked ? ' quoted' : ''}`}
              onClick={event => clicked(index, event.detail)}>
              <span className="code-number">{index + 1}</span>
              <button type="button" className="code-sign" aria-label={`원문 ${index + 1}번째 줄 선택`} aria-pressed={index === picked} tabIndex={index === stop ? 0 : -1} onFocus={() => setCursor(index)}
                onKeyDown={event => { if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !event.altKey && !event.metaKey && !event.ctrlKey) { event.preventDefault(); move(index + (event.key === 'ArrowDown' ? 1 : -1)); } }} />
              {html === undefined ? <code>{text || ' '}</code> : <code dangerouslySetInnerHTML={{ __html: html || ' ' }} />}</div>;
          })}
          {rows.length > limit && <button className="code-more" onClick={() => setLimit(n => n + PAGE)}>다음 {PAGE}줄 표시 ({rows.length - limit}줄 남음)</button>}
        </div></div>
        {rows.length > 0 && <p className="code-hint"><Quote size={13} />{picked >= 0
          ? <>{picked + 1}행을 답장에 붙였습니다. <button type="button" className="link" onClick={onReply}>답장 쓰기</button></>
          : '줄을 누르면 답장에 그 줄을 붙이고, 글자를 끌어 고르면 인용하거나 바로 전송할 수 있습니다'}</p>}
      </section>
    </div>
  </aside>;
}
