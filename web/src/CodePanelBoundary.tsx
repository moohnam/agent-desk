import { paneToggle } from './keys.ts';
import { Component, useEffect, useState, type ComponentProps, type ComponentType, type ReactNode } from 'react';
import './code-panel.css';

export class CodePanelBoundary extends Component<{children: ReactNode; onClose: () => void}> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <aside className="code-panel" aria-label="코드뷰" onKeyDown={event => { if (event.key !== 'Escape' && !paneToggle(event)) event.stopPropagation(); }}>
      <header><strong>코드뷰</strong><button className="icon-btn" onClick={this.props.onClose} aria-label="코드 보기 닫기">닫기</button></header>
      <p role="alert">코드 변경을 표시하지 못했습니다. 화면을 새로고침한 뒤 다시 열어 주세요.</p>
      <button type="button" className="btn" onClick={() => window.location.reload()}>화면 새로고침</button>
    </aside>;
  }
}

// Show the diff as soon as its bundle arrives, including on the first opening.
function deferred<P extends object>(load: () => Promise<ComponentType<P>>) {
  let loadedPanel: ComponentType<P> | undefined;
  return function Deferred(props: P) {
    const [panel, setPanel] = useState(() => loadedPanel);
    const [error, setError] = useState<Error>();
    useEffect(() => {
      if (panel) return;
      let active = true;
      void load().then(view => {
        loadedPanel = view;
        if (active) setPanel(() => view);
      }, cause => { if (active) setError(cause); });
      return () => { active = false; };
    }, [panel]);
    if (error) throw error;
    const PanelView = panel;
    return PanelView ? <PanelView {...props}/> : <aside className="code-panel" role="status">코드 뷰 준비 중…</aside>;
  };
}
export const DeferredCodePanel = deferred<ComponentProps<typeof import('./CodePanel.tsx').CodePanel>>(() => import('./CodePanel.tsx').then(module => module.CodePanel));
export const DeferredSharedCodePanel = deferred<ComponentProps<typeof import('./SharedCodePanel.tsx').SharedCodePanel>>(() => import('./SharedCodePanel.tsx').then(module => module.SharedCodePanel));
