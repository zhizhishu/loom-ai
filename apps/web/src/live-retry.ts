// Adapted from rakazo packages/core/src/primitives/retry-policy.ts (MIT, 954e7cf1).
export function retryableLiveStatus(status?: number): boolean {
  return status === undefined || status === 408 || status === 429 || (status >= 500 && status < 600)
}

export function retryAfterMs(value: string | null, now: number): number | undefined {
  const token = value?.trim()
  if (!token) return undefined
  const ms = /^\d+$/.test(token) ? Number(token) * 1000 : Date.parse(token) - now
  return Number.isNaN(ms) ? undefined : Math.min(300_000, Math.max(0, ms))
}

export function liveRetryDelay(failures: number, requested: number | undefined, sample: number): number {
  const base = Math.min(15_000, 1000 * 2 ** failures)
  return requested === undefined ? Math.round(base - sample * base / 2) : Math.max(base, requested)
}

export function liveReconnectDelay(sample: number): number {
  return Math.round(sample * 15_000)
}
