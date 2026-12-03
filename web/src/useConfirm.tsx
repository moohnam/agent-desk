import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Modal } from './Modal.tsx';

/** WebView does not consistently implement window.confirm. Keep decisions inside the app. */
export function useConfirm() {
  const [message, setMessage] = useState<string>();
  const pending = useRef<((accepted: boolean) => void) | undefined>(undefined);
  useEffect(() => () => { pending.current?.(false); pending.current = undefined; }, []);
  const finish = useCallback((accepted: boolean) => {
    const resolve = pending.current;
    pending.current = undefined;
    setMessage(undefined);
    resolve?.(accepted);
  }, []);
  const confirm = useCallback((text: string): Promise<boolean> => {
    // Repeated clicks must not replace a decision already being presented.
    if (pending.current) return Promise.resolve(false);
    return new Promise(resolve => { pending.current = resolve; setMessage(text); });
  }, []);
  const confirmation = message === undefined ? null : createPortal(
    <Modal title="확인" onClose={() => finish(false)}>
      <div className="form">
        <p>{message}</p>
        <div className="form-actions">
          <button type="button" className="btn" onClick={() => finish(false)}>취소</button>
          <button type="button" className="btn danger" onClick={() => finish(true)}>확인</button>
        </div>
      </div>
    </Modal>, document.body,
  );
  return { confirm, confirmation };
}
