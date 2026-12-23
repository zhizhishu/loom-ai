import { describe, expect, it } from 'vitest'
import { liveReconnectDelay, liveRetryDelay, retryAfterMs, retryableLiveStatus } from './live-retry'

describe('live stream retry policy', () => {
  it('retries network failures, timeouts, capacity and server failures only', () => {
    for (const code of [undefined, 408, 429, 500, 503, 599]) expect(retryableLiveStatus(code)).toBe(true)
    for (const code of [301, 400, 401, 403, 404, 409, 422]) expect(retryableLiveStatus(code)).toBe(false)
  })

  it('parses Retry-After dates and seconds without waiting more than five minutes', () => {
    const now = Date.UTC(2026, 11, 23)
    expect(retryAfterMs(' 7 ', now)).toBe(7000)
    expect(retryAfterMs(new Date(now + 31_000).toUTCString(), now)).toBe(31_000)
    expect(retryAfterMs(new Date(now - 1000).toUTCString(), now)).toBe(0)
    expect(retryAfterMs('999999', now)).toBe(300_000)
    expect(retryAfterMs(null, now)).toBeUndefined()
    expect(retryAfterMs('not a date', now)).toBeUndefined()
  })

  it('doubles the failure delay, jitters over the upper half and caps its base at 15s', () => {
    expect([0, 1, 2, 3, 4, 100].map(n => liveRetryDelay(n, undefined, 0))).toEqual([1000, 2000, 4000, 8000, 15000, 15000])
    expect(liveRetryDelay(0, undefined, 1)).toBe(500)
    expect(liveRetryDelay(4, undefined, 1)).toBe(7500)
    expect(liveRetryDelay(1, undefined, 0.5)).toBe(1500)
    expect(liveRetryDelay(1, 90_000, 1)).toBe(90_000)
    expect(liveRetryDelay(1, 0, 1)).toBe(2000)
  })

  it('spreads reopened streams over the full 0–15s window', () => {
    expect([0, 0.5, 1].map(liveReconnectDelay)).toEqual([0, 7500, 15000])
  })
})
