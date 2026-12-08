import { Copy } from 'lucide-react';
import { writeClipboardText } from './clipboard.ts';

export function CopyButton({ text, label, onNotice, className = '', disabled, onFailure }: {
  text: string | (() => string); label: string; onNotice?: (message: string) => void; className?: string; disabled?: boolean; onFailure?: (text: string) => void;
}) {
  return <button type="button" disabled={disabled} className={`icon-btn ${className}`} title={label} aria-label={label}
    onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); }}
    onClick={event => {
      event.stopPropagation();
      const button = event.currentTarget;
      const value = typeof text === 'string' ? text : text();
      void writeClipboardText(value, button).then(copied => {
        if (!copied) onFailure?.(value);
        if (button.isConnected) onNotice?.(copied ? '클립보드에 복사했습니다.' : '클립보드에 복사하지 못했습니다.');
      });
    }}><Copy aria-hidden="true" /></button>;
}
