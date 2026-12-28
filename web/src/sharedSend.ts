import { useEffect, useRef, useState } from 'react';
import { ApiError, workspaceOperationId, type SharedReceipt } from './api.ts';
import { getDraft, setDraft } from './drafts.ts';

const UNCONFIRMED = '전송 결과를 확인하지 못했습니다. 그대로 다시 보내면 한 번만 실행합니다';
const CANCELLED = '이 요청은 실행되기 전에 취소됐습니다. 실행하려면 다시 보내세요';

/** `unsure`: a request with this ID may have been accepted. `refused`: how often one was refused. */
interface Operation { text: string; id: string; unsure: boolean; refused: number }
/**
 * The ID to send with, kept until the server is known to have the request, also after a reload.
 * While an earlier request may have been accepted, whatever is sent next has its ID: the server then
 * takes it at most once, or refuses it as another. After a sure refusal the same `text` keeps the ID too,
 * as a new thread may have been made for it; refused twice, the ID itself may be what is refused.
 */
export function beginOperation(key: string, text: string, taskId?: string) {
  const kept = getDraft<Operation>(key);
  const same = kept && (kept.unsure || kept.refused < 2 && kept.text === text) ? kept : undefined;
  const id = same?.id ?? workspaceOperationId();
  // Until it is answered it may have arrived.
  setDraft(key, { text, id, unsure: true, refused: same?.refused ?? 0 }, { taskId, empty: false });
  return { id, unsure: !!same?.unsure };
}
/** `unsure`: an earlier try with this ID may still have been accepted. */
export function refuseOperation(key: string, unsure: boolean, taskId?: string) {
  const kept = getDraft<Operation>(key);
  if (kept) setDraft(key, { ...kept, unsure, refused: kept.refused + 1 }, { taskId, empty: false });
}
export const forgetOperation = (key: string) => setDraft(key, null, { empty: true });

/** Sends one shared request at a time. A refusal is shown and never sent again by itself. */
export function useSharedSend(key: string, refresh: () => void, taskId?: string) {
  const [busy, setBusy] = useState(false), [refused, setRefused] = useState(''), [unsure, setUnsure] = useState(false);
  const sending = useRef(false), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const clear = () => { setRefused(''); setUnsure(false); };
  const edited = () => { if (!sending.current) clear(); };
  /** The user looked and says that the earlier request did not arrive: the next one is new. */
  const renew = () => { if (sending.current) return; forgetOperation(key); clear(); };
  /** `text`: what a new thread is made from. */
  const send = async (text: unknown, request: (id: string) => Promise<SharedReceipt>) => {
    if (sending.current) return;
    sending.current = true; setBusy(true); clear();
    const operation = beginOperation(key, JSON.stringify(text), taskId);
    try {
      const receipt = await request(operation.id);
      if (typeof receipt.task_id !== 'string') throw new Error(UNCONFIRMED);
      forgetOperation(key);
      if (receipt.state === 'cancelled') { if (mounted.current) setRefused(CANCELLED); return; }
      return receipt;
    } catch (error) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        const open = operation.unsure || error.retried;
        refuseOperation(key, open, taskId);
        if (mounted.current) setUnsure(open);
        // What the page showed is no longer true: read it again, and let the user look before sending.
        if (error.status === 409) refresh();
      }
      if (mounted.current) setRefused(error instanceof TypeError ? UNCONFIRMED : error instanceof Error ? error.message : String(error));
    } finally { sending.current = false; if (mounted.current) setBusy(false); }
  };
  return { busy, refused, unsure, send, edited, renew, mounted };
}
