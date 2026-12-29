import { useEffect, useRef, useSyncExternalStore } from 'react';
import { EARLIER_ACCEPTED } from '../../shared/collaboration.ts';
import { ApiError, workspaceOperationId, type SharedReceipt } from './api.ts';
import { getDraft, setDraft, useDraftSync } from './drafts.ts';
import { RequestTimeout, requestWithTimeout } from './requestTimeout.ts';
import { isSending, useSending } from './sending.ts';

/** Longer than the hub ever works on one request: it asks the server up to six times in turn, 15 seconds each. */
const WAIT_MS = 100_000;
const UNCONFIRMED = '전송 결과를 확인하지 못했습니다. 그대로 다시 보내면 한 번만 실행합니다';
const CANCELLED = '이 요청은 실행되기 전에 취소됐습니다. 실행하려면 다시 보내세요';
const SAME_ACCEPTED = '앞서 보낸 같은 글이 이미 접수돼 있습니다. 한 번 더 실행하려면 새 요청으로 보내세요.';

/**
 * `unsure`: a request with this ID may have been accepted. `refused`: how often one was refused.
 * `edited`: the box changed since, so the same text in it may be meant as another request.
 */
interface Operation { text: string; id: string; unsure: boolean; refused: number; edited?: boolean }
/**
 * The ID to send with, kept until the server is known to have the request, also after a reload.
 * While an earlier request may have been accepted, whatever is sent next has its ID: the server then
 * takes it at most once, or refuses it as another. After a sure refusal the same `text` keeps the ID too,
 * as a new thread may have been made for it; refused twice, the ID itself may be what is refused.
 */
export function beginOperation(key: string, text: string, taskId?: string) {
  const kept = getDraft<Operation>(key);
  const same = kept && (kept.unsure || kept.refused < 2 && kept.text === text) ? kept : undefined;
  const id = same?.id ?? workspaceOperationId(), edited = !!same?.unsure && !!same.edited;
  // Until it is answered it may have arrived.
  setDraft(key, { text, id, unsure: true, refused: same?.refused ?? 0, ...(edited && { edited }) }, { taskId, empty: false });
  return { id, unsure: !!same?.unsure, edited };
}
export function editOperation(key: string, taskId?: string) {
  const kept = getDraft<Operation>(key);
  if (kept?.unsure && !kept.edited) setDraft(key, { ...kept, edited: true }, { taskId, empty: false });
}
/** `unsure`: an earlier try with this ID may still have been accepted. */
export function refuseOperation(key: string, unsure: boolean, taskId?: string) {
  const kept = getDraft<Operation>(key);
  if (kept) setDraft(key, { ...kept, unsure, refused: kept.refused + 1 }, { taskId, empty: false });
}
export const forgetOperation = (key: string) => setDraft(key, null, { empty: true });

/** Why the last request of each key was not taken, for whichever box shows it by then. `again`: what may be sent as a new one. */
interface Refusal { text: string; again?: 'maybe' | 'accepted' }
const NONE: Refusal = { text: '' };
const refusals = new Map<string, Refusal>(), listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
function refuse(key: string, refusal?: Refusal) {
  if (refusal) refusals.set(key, refusal); else if (!refusals.delete(key)) return;
  listeners.forEach(fn => fn());
}

export const sharedRefusal = (key: string) => refusals.get(key)?.text;

/** Sends one shared request at a time. A refusal is shown and never sent again by itself. */
export function useSharedSend(key: string, refresh: () => void, taskId?: string) {
  const { busy, send: once } = useSending(key), refusal = useSyncExternalStore(subscribe, () => refusals.get(key) ?? NONE);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // Another window sent it: what is said here about it is no longer true.
  useDraftSync<Operation>(key, kept => { if (!kept && !isSending(key)) refuse(key); });
  const edited = () => { editOperation(key, taskId); if (!isSending(key)) refuse(key); };
  /** The user looked and wants another one: the next request is new. */
  const renew = () => { if (isSending(key)) return; forgetOperation(key); refuse(key); };
  /** `text`: what a new thread is made from. */
  const send = (text: unknown, request: (id: string, signal: AbortSignal) => Promise<SharedReceipt>) => once(async () => {
    refuse(key);
    const operation = beginOperation(key, JSON.stringify(text), taskId);
    try {
      const receipt = await requestWithTimeout(signal => request(operation.id, signal), undefined, 'POST', WAIT_MS);
      if (typeof receipt.task_id !== 'string') throw new Error(UNCONFIRMED);
      if (receipt.state === 'cancelled') { forgetOperation(key); refuse(key, { text: CANCELLED }); return; }
      if (receipt.existing && operation.unsure) {
        // Written again after an answer was lost: it may be meant to run once more, which it did not.
        if (operation.edited) { refuse(key, { text: SAME_ACCEPTED, again: 'accepted' }); return; }
        receipt.notice = ['앞서 보낸 요청이 접수돼 있어 다시 보내지 않았습니다.', receipt.notice].filter(Boolean).join(' ');
      }
      forgetOperation(key);
      return receipt;
    } catch (error) {
      const message = error instanceof TypeError || error instanceof RequestTimeout ? UNCONFIRMED : error instanceof Error ? error.message : String(error);
      if (!(error instanceof ApiError && error.status >= 400 && error.status < 500)) { refuse(key, { text: message }); return; }
      const accepted = message === EARLIER_ACCEPTED, unsure = accepted || operation.unsure || error.retried;
      refuseOperation(key, unsure, taskId);
      refuse(key, { text: message, ...(unsure && { again: accepted ? 'accepted' : 'maybe' }) });
      // What the page showed is no longer true: read it again, and let the user look before sending.
      if (error.status === 409 && !accepted) refresh();
    }
  });
  /** The last request may have been accepted, also when the box changed or was opened again since. */
  const unsure = !busy && !!getDraft<Operation>(key)?.unsure;
  return { busy, unsure, refused: refusal.text, again: refusal.again, send, edited, renew, mounted };
}
