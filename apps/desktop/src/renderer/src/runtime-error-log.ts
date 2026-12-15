// Page-local only. Never persist errors or send them to a server.
export type RuntimeErrorEntry = {
  time: string
  kind: 'error' | 'unhandledrejection'
  message: string
  stack: string
}

let recent: readonly RuntimeErrorEntry[] = []
const listeners = new Set<() => void>()

export const readRuntimeErrors = (): readonly RuntimeErrorEntry[] => recent
export function subscribeRuntimeErrors(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function safeErrorText(value: string): string {
  return value.slice(0, 8192)
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(/(?:\b[\w-]*(?:token|password|secret|api[-_]?key|authorization|cookie|credential)["']?\s*[:=]\s*|\b(?:bearer|basic)\s+|\bsk-|gh[pousr]_|github_pat_|eyJ[\w-]+\.)[^\n\r]*/gi, '[REDACTED]')
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S+/gi, '$1')
}

function capture(kind: RuntimeErrorEntry['kind'], value: unknown, fallback: string, source = ''): void {
  let message = fallback
  let stack = source
  // Rejection values may be arbitrary objects. Do not stringify request bodies.
  try {
    if (typeof value === 'string') message = value
    if (value instanceof Error) {
      if (typeof value.message === 'string') message = value.message || fallback
      if (typeof value.stack === 'string') stack = value.stack || source
    }
  } catch { /* Ignore throwing properties. */ }
  recent = [{
    time: new Date().toISOString(),
    kind,
    message: safeErrorText(message).slice(0, 512),
    stack: safeErrorText(stack).slice(0, 2048)
  }, ...recent.slice(0, 9)]
  listeners.forEach(notify => notify())
}

if (typeof window !== 'undefined') {
  window.addEventListener('error', event => {
    const source = event.filename ? `${event.filename.split(/[?#]/)[0]}:${event.lineno}:${event.colno}` : ''
    capture('error', event.error, event.message || 'Error', source)
  })
  window.addEventListener('unhandledrejection', event => {
    capture('unhandledrejection', event.reason, 'Unhandled promise rejection')
  })
}
