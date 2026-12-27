import { paneToggle } from './keys.ts';
import { Component, useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import './code-panel.css';

export class CodePanelBoundary extends Component<{children: ReactNode; onClose: () => void}> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <aside className="code-panel" aria-label="코드뷰" onKeyDown={event => { if (event.key !== 'Escape' && !paneToggle(event)) event.stopPropagation(); }}>
      <header><strong>코드뷰</strong><button onClick={this.props.onClose} aria-label="코드 보기 닫기">닫기</button></header>
      <p role="alert">코드 변경을 표시하지 못했습니다. 화면을 새로고침한 뒤 다시 열어 주세요.</p>
      <button type="button" onClick={() => window.location.reload()}>화면 새로고침</button>
    </aside>;
  }
}

type Panel = typeof import('./CodePanel.tsx').CodePanel;
let loadedPanel: Panel | undefined;

// Show the diff as soon as its bundle arrives, including on the first opening.
export function DeferredCodePanel(props: ComponentProps<Panel>) {
  const [panel, setPanel] = useState(() => loadedPanel);
  const [error, setError] = useState<Error>();
  useEffect(() => {
    if (panel) return;
    let active = true;
    void import('./CodePanel.tsx').then(module => {
      loadedPanel = module.CodePanel;
      if (active) setPanel(() => module.CodePanel);
    }, cause => { if (active) setError(cause); });
    return () => { active = false; };
  }, [panel]);
  if (error) throw error;
  const PanelView = panel;
  return PanelView ? <PanelView {...props}/> : <aside className="code-panel" role="status">코드 뷰 준비 중…</aside>;
}
