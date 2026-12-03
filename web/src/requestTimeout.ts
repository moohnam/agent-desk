/** A timeout stops waiting; it does not prove that a write was cancelled on the server. */
export class RequestTimeout extends Error {
  readonly uncertain: boolean;
  constructor(uncertain: boolean) {
    super(uncertain
      ? '서버의 응답을 기다리는 시간이 초과되었습니다. 요청이 처리됐을 수 있으니 상태를 확인한 뒤 다시 시도하세요.'
      : '서버의 응답을 기다리는 시간이 초과되었습니다. 연결을 확인한 뒤 다시 조회하세요.');
    this.name = 'RequestTimeout';
    this.uncertain = uncertain;
  }
}

/** Bound both response headers and body reads, including transports ignoring cancellation. */
export async function requestWithTimeout<T>(work: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal, method = 'GET', milliseconds = 15000): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  try {
    const stopped = new Promise<never>((_, reject) => {
      stop = () => { const reason = signal?.reason ?? new DOMException('Aborted', 'AbortError'); controller.abort(reason); reject(reason); };
      if (signal?.aborted) { stop(); return; }
      signal?.addEventListener('abort', stop, {once: true});
      timer = setTimeout(() => { const error = new RequestTimeout(method !== 'GET' && method !== 'HEAD'); controller.abort(error); reject(error); }, milliseconds);
    });
    // Avoid sending a request that was already cancelled before it started.
    const request = controller.signal.aborted ? Promise.reject(controller.signal.reason) : work(controller.signal);
    return await Promise.race([request, stopped]);
  } finally {
    clearTimeout(timer);
    if (stop) signal?.removeEventListener('abort', stop);
  }
}
