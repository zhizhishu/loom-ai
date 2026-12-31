/** Older WebKit has AbortController but not reason, timeout or any. */
function abort(controller: AbortController, reason: unknown): void {
  if (!('reason' in controller.signal)) Object.defineProperty(controller.signal, 'reason', { value: reason })
  controller.abort(reason)
}

function reason(signal: AbortSignal): unknown {
  return signal.reason === undefined ? new DOMException('Aborted', 'AbortError') : signal.reason
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw reason(signal)
}

// As in Rakazo packages/core/src/primitives/async.ts: first reason wins; detach all inputs.
export function anySignal(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals)
  if (signals.length === 1) return signals[0]
  const controller = new AbortController()
  const first = signals.find(signal => signal.aborted)
  if (first) abort(controller, reason(first))
  else {
    const cancel = (event: Event): void => {
      for (const signal of signals) signal.removeEventListener('abort', cancel)
      abort(controller, reason(event.target as AbortSignal))
    }
    for (const signal of signals) signal.addEventListener('abort', cancel)
  }
  return controller.signal
}

export function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms)
  const controller = new AbortController()
  setTimeout(() => abort(controller, new DOMException('请求超时，请重试。', 'TimeoutError')), ms)
  return controller.signal
}

/** Also fence work that can't be cancelled (import) or ignores abort during a body read. */
export function withAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = (): void => reject(reason(signal))
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}
