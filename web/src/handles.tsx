import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MAX_WIDTH, MIN_WIDTH, WIDTH_PRESETS } from './columns.ts';

/** Pointer completion and unmount share cleanup, including a column disappearing during a drag. */
function useResizeDrag(onEnd: () => void) {
  const cleanup = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => cleanup.current?.(), []);
  return (el: HTMLElement, pointerId: number, move: (event: PointerEvent) => void) => {
    cleanup.current?.();
    const finish = () => { clear(); onEnd(); };
    const clear = () => {
      cleanup.current = undefined;
      el.removeEventListener('pointermove', move);
      for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) el.removeEventListener(type, finish);
      if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
      document.body.classList.remove('resizing');
    };
    cleanup.current = clear;
    el.setPointerCapture(pointerId);
    document.body.classList.add('resizing');
    el.addEventListener('pointermove', move);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(type, finish);
  };
}

/** The split thread's share of the workspace, in percent: its limits and default. */
export const PANE_MIN = 30, PANE_MAX = 70, PANE_DEFAULT = 50;

/** Drag the split thread's left edge to share the workspace; double-click restores half and half. */
export function SplitHandle({ split, onResize }: { split: number; onResize: (pct: number | null) => void }) {
  const [drag, setDrag] = useState<number | null>(null);
  const startDrag = useResizeDrag(() => setDrag(null));
  return (
    <>
      {drag != null && <span className="wbadge">{drag}%</span>}
      <div className={`split-resize${drag != null ? ' dragging' : ''}`} title="끌어서 폭 조절 · 더블클릭은 절반"
        onDoubleClick={() => onResize(null)}
        onPointerDown={(e) => {
          e.preventDefault();
          const el = e.currentTarget, startX = e.clientX;
          const total = el.closest('.workspace')?.getBoundingClientRect().width ?? window.innerWidth;
          const move = (ev: PointerEvent) => {
            const pct = Math.min(PANE_MAX, Math.max(PANE_MIN, Math.round(split + (startX - ev.clientX) / total * 100)));
            setDrag(pct);
            onResize(pct);
          };
          startDrag(el, e.pointerId, move);
        }} />
    </>
  );
}

/** Snap to a preset when the drag ends this close to it. */
export const SNAP = 12;

/** Drag the column's right edge to set a fixed width; double-click restores the default. */
export function ResizeHandle({ width, onResize }: { width: number; onResize: (px: number | null) => void }) {
  const [dragging, setDragging] = useState(false);
  const [actualWidth, setActualWidth] = useState(width);
  const handle = useRef<HTMLDivElement>(null);
  const startDrag = useResizeDrag(() => setDragging(false));
  useLayoutEffect(() => {
    if (!dragging) return;
    const column = handle.current?.closest('.column');
    if (!column) return;
    // Show the result after the parent rounds/saves the width and CSS constrains it.
    const measure = () => setActualWidth(column.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(column);
    return () => observer.disconnect();
  }, [dragging, width]);
  return (
    <>
      {dragging && <span className="wbadge">{actualWidth}px</span>}
      <div ref={handle} className={`col-resize${dragging ? ' dragging' : ''}`} title="끌어서 폭 조절 · 더블클릭은 기본값"
        onDoubleClick={() => onResize(null)}
        onPointerDown={(e) => {
          e.preventDefault();
          const el = e.currentTarget, startX = e.clientX;
          const column = el.closest('.column');
          // Responsive CSS may cap a saved width; drag from the edge the user sees.
          const startWidth = column?.getBoundingClientRect().width ?? width;
          const at = (ev: PointerEvent) => {
            const raw = Math.round((startWidth + ev.clientX - startX) / 10) * 10;
            const snapped = WIDTH_PRESETS.find((p) => Math.abs(p.px - raw) <= SNAP)?.px ?? raw;
            const cssMax = column ? Number.parseFloat(getComputedStyle(column).maxWidth) : NaN;
            const max = Number.isFinite(cssMax) ? Math.min(MAX_WIDTH, cssMax) : MAX_WIDTH;
            return Math.max(Math.min(MIN_WIDTH, max), Math.min(max, snapped));
          };
          const move = (ev: PointerEvent) => { setDragging(true); onResize(at(ev)); };
          startDrag(el, e.pointerId, move);
        }} />
    </>
  );
}
