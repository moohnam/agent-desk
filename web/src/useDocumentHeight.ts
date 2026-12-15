import { useLayoutEffect, type RefObject } from 'react';

// Sandboxed HTML has an opaque origin. Only accept sizes on the current frame's private port.
export function useDocumentHeight(card: RefObject<HTMLElement | null>, source?: string) {
  useLayoutEffect(() => {
    const root = card.current;
    if (!root || !source) return;
    let port: MessagePort | undefined;
    const connect = () => {
      const frame = root.querySelector<HTMLIFrameElement>('iframe.document-frame');
      if (!frame?.contentWindow) return;
      port?.close();
      const {port1, port2} = new MessageChannel();
      port = port1;
      port1.onmessage = ({data}) => {
        if (port !== port1 || !frame.isConnected || !Number.isFinite(data) || data <= 0) return;
        // Keep very large documents scrollable without creating an unbounded frame.
        root.style.setProperty('--html-height', Math.min(32000, Math.ceil(data)) + 'px');
      };
      frame.contentWindow.postMessage('desk-measure-html', '*', [port2]);
    };
    root.addEventListener('load', connect, true);
    connect();
    return () => {
      root.removeEventListener('load', connect, true);
      port?.close();
      port = undefined;
      root.style.removeProperty('--html-height');
    };
  }, [card, source]);
}
