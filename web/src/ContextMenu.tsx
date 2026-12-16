import { useEffect, useRef, type ReactNode, type RefObject } from 'react';

export function focusMenuItem(root: HTMLElement | null, target: EventTarget | null, key: string) {
  const items = Array.from(root?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
  const index = items.indexOf(target as HTMLButtonElement);
  const next = key === 'Home' ? 0 : key === 'End' || (index < 0 && key === 'ArrowUp') ? items.length - 1
    : (index + (key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
  items[next]?.focus();
}

/**
 * A pointer-positioned menu shared by right-click menus. It closes on an outside press, scroll or
 * resize, on Escape and on Tab, and moves between its enabled buttons with the arrow keys.
 */
export function ContextMenu({ x, y, label, width, height, rootRef, navigation = true, role = 'menu', anchorRef, onClose, children }: {
  x: number; y: number; label: string; width: number; height: number; rootRef?: RefObject<HTMLDivElement | null>;
  anchorRef?: RefObject<HTMLElement | null>; navigation?: boolean; role?: 'menu'|'presentation'; onClose: (focus?: boolean) => void; children: ReactNode;
}) {
  const own = useRef<HTMLDivElement>(null), root = rootRef ?? own;
  const close = useRef(onClose); close.current = onClose;
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node) && !anchorRef?.current?.contains(event.target as Node)) close.current(); };
    const anchor = anchorRef?.current?.getBoundingClientRect();
    const scroll = (event: Event) => {
      if (root.current?.contains(event.target as Node)) return;
      const now = anchorRef?.current?.getBoundingClientRect();
      if (anchor && now && anchor.x === now.x && anchor.y === now.y) return;
      close.current();
    };
    const resize = () => close.current();
    document.addEventListener('pointerdown', outside, true); document.addEventListener('scroll', scroll, true); window.addEventListener('resize', resize);
    return () => { document.removeEventListener('pointerdown', outside, true); document.removeEventListener('scroll', scroll, true); window.removeEventListener('resize', resize); };
  }, [root, anchorRef]);
  return <div ref={root} className="menu" role={role} aria-label={role==='menu'?label:undefined} tabIndex={-1}
    style={{ left: Math.max(8, Math.min(x, window.innerWidth - width - 16)), top: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
      maxWidth: 'calc(100vw - 16px)', width, maxHeight: Math.min(height, window.innerHeight - 16), overflow: 'auto' }}
    onContextMenu={event => event.preventDefault()} onClick={event => event.stopPropagation()}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(true); }
      else if (event.key === 'Tab') {
        if (anchorRef) {
          // Exclude the closing popup before the modal computes its Tab boundary.
          if (root.current) root.current.inert = true;
        } else event.stopPropagation();
        onClose(true);
      }
      else if ((event.key === 'Enter' || event.key === ' ') && event.target instanceof HTMLButtonElement) event.stopPropagation();
      else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && navigation) {
        event.preventDefault(); event.stopPropagation();
        focusMenuItem(root.current, event.target, event.key);
      }
      // While the menu is open, other plain keys must not reach the deck shortcuts (y would approve).
      // Inputs inside the menu keep their own keys; the deck already ignores them.
      else if (!event.ctrlKey && !event.metaKey && !event.altKey
        && !(event.target instanceof Element && event.target.closest('input, textarea'))) {
        event.preventDefault(); event.stopPropagation();
      }
    }}>
    {children}
  </div>;
}
