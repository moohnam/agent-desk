import { useEffect, useRef, useState } from 'react';
import { ApiError, workspaceOperationId, type SharedReceipt } from './api.ts';
import { getDraft, setDraft } from './drafts.ts';

const UNCONFIRMED = '전송 결과를 확인하지 못했습니다. 그대로 다시 보내면 한 번만 실행합니다';
const CANCELLED = '이 요청은 실행되기 전에 취소됐습니다. 실행하려면 다시 보내세요';

interface Operation { text: string; payload: string; id: string; refused?: number }
/**
 * The ID of a request that may have arrived: sending the same one again keeps it, also after a reload.
 * After a refusal the same `text` keeps it too, with another right or model: a new thread may have been
 * made for it already. Refused twice, the ID itself may be what is refused.
 */
export function operationFor(key: string, text: string, payload: string, taskId?: string) {
  const kept = getDraft<Operation>(key);
  const same = kept && (kept.refused ? kept.refused < 2 && kept.text === text : kept.payload === payload) ? kept : undefined;
  const id = same?.id ?? workspaceOperationId();
  setDraft(key, { text, payload, id, refused: same?.refused }, { taskId, empty: false });
  return id;
}
export function refuseOperation(key: string, taskId?: string) {
  const kept = getDraft<Operation>(key);
  if (kept) setDraft(key, { ...kept, refused: (kept.refused ?? 0) + 1 }, { taskId, empty: false });
}
export const forgetOperation = (key: string) => setDraft(key, null, { empty: true });

/** Sends one shared request at a time. A refusal is shown and never sent again by itself. */
export function useSharedSend(key: string, refresh: () => void, taskId?: string) {
  const [busy, setBusy] = useState(false), [refused, setRefused] = useState('');
  const sending = useRef(false), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  /** The text changed, so it is another request. */
  const edited = () => { if (sending.current) return; forgetOperation(key); setRefused(''); };
  /** `text`: what a new thread is made from; `options`: the rest of the request. */
  const send = async (text: unknown, options: unknown, request: (id: string) => Promise<SharedReceipt>) => {
    if (sending.current) return;
    sending.current = true; setBusy(true); setRefused('');
    try {
      const receipt = await request(operationFor(key, JSON.stringify(text), JSON.stringify([text, options]), taskId));
      if (typeof receipt.task_id !== 'string') throw new Error(UNCONFIRMED);
      forgetOperation(key);
      if (receipt.state === 'cancelled') { if (mounted.current) setRefused(CANCELLED); return; }
      return receipt;
    } catch (error) {
      // What the page showed is no longer true: read it again, and let the user look before sending.
      if (error instanceof ApiError && error.status === 409) { refuseOperation(key, taskId); refresh(); }
      if (mounted.current) setRefused(error instanceof TypeError ? UNCONFIRMED : error instanceof Error ? error.message : String(error));
    } finally { sending.current = false; if (mounted.current) setBusy(false); }
  };
  return { busy, refused, send, edited, mounted };
}
