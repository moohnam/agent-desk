import { ArrowDown, ArrowUp } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { ContextMenu } from './ContextMenu.tsx';

function keepButtonKeys(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
}

export function ReferenceMoveButtons({ first, last, onMove }: { first: boolean; last: boolean; onMove: (direction: -1 | 1) => void }) {
  return <>
    <button type="button" className="icon-btn" title="위로 이동" aria-label="위로 이동" disabled={first} onKeyDown={keepButtonKeys} onClick={() => onMove(-1)}><ArrowUp /></button>
    <button type="button" className="icon-btn" title="아래로 이동" aria-label="아래로 이동" disabled={last} onKeyDown={keepButtonKeys} onClick={() => onMove(1)}><ArrowDown /></button>
  </>;
}

type PinActions = {
  first: boolean; last: boolean; onMove: (direction: -1 | 1) => void;
  onRemove: () => void;
} & ({ onReveal: () => void } | { refresh: () => void; loading: boolean; archive?: () => void });

export function pinMenu(actions: PinActions, close: (focus?: boolean) => void) {
  const item = (label: string, run: () => void, disabled = false) =>
    <button type="button" role="menuitem" className="item" disabled={disabled}
      onClick={event => {
        const keyboard = event.detail === 0;
        close(keyboard);
        if (keyboard && run === actions.onRemove) {
          const card = document.activeElement?.closest('.reference-card');
          const adjacent = [card?.nextElementSibling, card?.previousElementSibling].find(el => el?.matches('.reference-card'));
          if (adjacent instanceof HTMLElement) {
            adjacent.tabIndex = -1;
            adjacent.focus({preventScroll:true});
          }
        }
        run();
      }}>{label}</button>;
  return <>
    {item('위로 이동', () => actions.onMove(-1), actions.first)}
    {item('아래로 이동', () => actions.onMove(1), actions.last)}
    {'onReveal' in actions ? item('스레드에서 원문 보기', actions.onReveal)
      : item('문서 새로고침', actions.refresh, actions.loading)}
    {'archive' in actions && actions.archive && item('보관', actions.archive, actions.loading)}
    {item('고정 해제', actions.onRemove)}
  </>;
}

export function ReferenceSection({ actions, visible, children, ...props }: ComponentProps<'section'> & {
  actions: PinActions; visible: boolean;
}) {
  const [menu, setMenu] = useState<{x:number; y:number; card:HTMLElement} | null>(null);
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!visible) setMenu(null);
    else if (menu) root.current?.focus({preventScroll:true});
  }, [visible, menu]);
  const close = (focus = false) => {
    setMenu(null);
    if (focus && menu) {
      menu.card.tabIndex = -1;
      menu.card.focus({preventScroll:true});
    }
  };
  return <>
    <section {...props} onContextMenu={event => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return;
      if (event.target.closest('a, input, textarea, [contenteditable=true], img, [role=menu]')) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.containsNode(event.target, true)) return;
      event.preventDefault();
      event.stopPropagation();
      setMenu({x:event.clientX, y:event.clientY, card:event.currentTarget});
    }}>{children}</section>
    {menu && visible && createPortal(<ContextMenu x={menu.x} y={menu.y} label="고정 항목" width={230} height={212}
      rootRef={root} onClose={close}>
      {pinMenu(actions, close)}
    </ContextMenu>,document.body)}
  </>;
}
