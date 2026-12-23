import { Maximize2, Minimize2 } from 'lucide-react';

export function PaneSizeButton({ name, expanded, onExpand }: {
  name: string; expanded?: boolean; onExpand?: () => void;
}) {
  if (!onExpand) return null;
  const label = name + (expanded ? ' 원래 크기로' : ' 전체 화면으로 확대');
  return <button className="icon-btn" onClick={onExpand} aria-keyshortcuts="Shift+F"
    title={label + (expanded ? ' (Shift+F 또는 Esc)' : ' (Shift+F)')} aria-label={label}>
    {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
  </button>;
}
