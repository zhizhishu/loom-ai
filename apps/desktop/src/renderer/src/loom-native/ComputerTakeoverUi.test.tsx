import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ComputerAgentApprovalCards, ComputerAgentModeControls } from './ComputerAgentAccess'
import type { ComputerFrame } from './host-services'
import { COMPUTER_MIN_FRAME_INTERVAL_MS, ComputerPanel, computerFrameAgeText, computerFrameIntervalMs, createComputerFramePump } from './ComputerPanel'

function frame(seq: number, capturedAt = Date.now()): ComputerFrame {
  return { blob: new Blob([]), bounds: { x: 0, y: 0, width: 1280, height: 720 }, width: 1280, height: 720, seq, capturedAt }
}

function deferredFrame(): { promise: Promise<ComputerFrame>; resolve(value: ComputerFrame): void; reject(error: unknown): void } {
  let resolve!: (value: ComputerFrame) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<ComputerFrame>((nextResolve, nextReject) => { resolve = nextResolve; reject = nextReject })
  return { promise, resolve, reject }
}

/** Fake timers advance the clock, not the promise queue: settle the pump's continuations
 * before asserting what it scheduled. */
async function settlePromises(): Promise<void> {
  for (let step = 0; step < 8; step += 1) await Promise.resolve()
}

afterEach(() => {
  vi.useRealTimers()
})

describe('computer takeover UI', () => {
  it('shows the two assistant operation modes', () => {
    const html = renderToStaticMarkup(createElement(ComputerAgentModeControls, { mode: 'ask', modeReady: true, busy: false, onChoose: () => {} }))
    expect(html).toContain('助手操作模式')
    expect(html).toContain('每步先问我')
    expect(html).toContain('全权限')
  })

  it('shows one approval card per pending assistant computer step', () => {
    const html = renderToStaticMarkup(createElement(ComputerAgentApprovalCards, {
      busy: false,
      onDecide: () => {},
      approvals: [{ approvalId: 'a1', assistantId: 'agent', grantId: 'grant', digest: 'd'.repeat(64), tool: 'computer.input', summary: '点击屏幕中央', createdAt: 1, expiresAt: 2, status: 'pending' }]
    }))
    expect(html).toContain('助手请求操作电脑')
    expect(html).toContain('点击屏幕中央')
    expect(html).toContain('不批准不会落到屏幕')
    expect(html).toContain('允许这一步')
    expect(html).toContain('本任务内都允许')
    expect(html).toContain('拒绝')
  })

  it('explains that one screen click starts takeover', () => {
    const html = renderToStaticMarkup(createElement(ComputerPanel, {}))
    expect(html).toContain('点一下画面立即接管鼠标和键盘')
    expect(html).toContain('所选电脑屏幕；点击接管')
  })

  // No DOM harness in this suite, so the stale-ACK guard is pinned where it lives.
  it('reads a fresh frame for a confirmed input only while that session is still live', () => {
    const source = readFileSync(new URL('./ComputerPanel.tsx', import.meta.url), 'utf8')
    const send = source.slice(source.indexOf('const send = useCallback('), source.indexOf('}, [port, dropControl])'))
    expect(send).toContain("if (ticket === epoch.current && controlRef.current?.controlId === id && document.visibilityState === 'visible') wakeFrame.current?.()")
    expect(send.split('wakeFrame.current?.').length - 1).toBe(1)
  })
})

describe('computer frame cadence', () => {
  it('polls fast while a person holds control and slowly while only viewing', () => {
    const control = computerFrameIntervalMs(true)
    const view = computerFrameIntervalMs(false)
    expect(control).toBeGreaterThanOrEqual(250)
    expect(control).toBeLessThanOrEqual(300)
    expect(view).toBeGreaterThanOrEqual(900)
    expect(view).toBeLessThanOrEqual(1000)
    expect(view).toBeGreaterThan(control)
    expect(COMPUTER_MIN_FRAME_INTERVAL_MS).toBe(200)
  })

  it('writes the frame age in whichever language the interface already shows', () => {
    expect(computerFrameAgeText(false, 0)).toBe('刚刚')
    expect(computerFrameAgeText(false, 4)).toBe('4 秒前')
    expect(computerFrameAgeText(true, 0)).toBe('Just now')
    expect(computerFrameAgeText(true, 4)).toBe('4s ago')
  })
})

describe('single-flight frame pump', () => {
  it('coalesces every confirmed input in flight into one follow-up frame', async () => {
    vi.useFakeTimers()
    const first = deferredFrame()
    const capture = vi.fn<() => Promise<ComputerFrame>>(() => Promise.resolve(frame(2)))
    capture.mockImplementationOnce(() => first.promise)
    const frames: number[] = []
    const errors: unknown[] = []
    const pump = createComputerFramePump({
      capture,
      onFrame: value => { frames.push(value.seq) },
      onError: cause => { errors.push(cause) },
      interval: () => computerFrameIntervalMs(true),
      minIntervalMs: COMPUTER_MIN_FRAME_INTERVAL_MS
    })

    pump.start()
    expect(capture).toHaveBeenCalledTimes(1)
    pump.wake()
    pump.wake()
    expect(capture).toHaveBeenCalledTimes(1)

    first.resolve(frame(1))
    await settlePromises()
    expect(frames).toEqual([1])
    expect(capture).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(COMPUTER_MIN_FRAME_INTERVAL_MS - 1)
    expect(capture).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await settlePromises()
    expect(capture).toHaveBeenCalledTimes(2)
    expect(frames).toEqual([1, 2])
    expect(errors).toEqual([])
  })

  it('keeps an immediate refresh after a confirmed input behind the Host minimum', async () => {
    vi.useFakeTimers()
    const capture = vi.fn<() => Promise<ComputerFrame>>(() => Promise.resolve(frame(1)))
    const pump = createComputerFramePump({
      capture,
      onFrame: () => {},
      onError: () => {},
      interval: () => computerFrameIntervalMs(true),
      minIntervalMs: COMPUTER_MIN_FRAME_INTERVAL_MS
    })

    pump.start()
    await settlePromises()
    expect(capture).toHaveBeenCalledTimes(1)
    pump.wake()
    expect(capture).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(COMPUTER_MIN_FRAME_INTERVAL_MS)
    expect(capture).toHaveBeenCalledTimes(2)
  })

  it('re-rates the next frame from the control interval to the view interval', async () => {
    vi.useFakeTimers()
    let controlling = true
    const capture = vi.fn<() => Promise<ComputerFrame>>(() => Promise.resolve(frame(1)))
    const pump = createComputerFramePump({
      capture,
      onFrame: () => {},
      onError: () => {},
      interval: () => computerFrameIntervalMs(controlling),
      minIntervalMs: COMPUTER_MIN_FRAME_INTERVAL_MS
    })

    pump.start()
    await settlePromises()
    expect(capture).toHaveBeenCalledTimes(1)
    controlling = false
    await vi.advanceTimersByTimeAsync(computerFrameIntervalMs(true))
    await settlePromises()
    expect(capture).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(computerFrameIntervalMs(false) - 1)
    expect(capture).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await settlePromises()
    expect(capture).toHaveBeenCalledTimes(3)
  })

  it('stops reading after one failed frame instead of retrying it', async () => {
    vi.useFakeTimers()
    const failure = new Error('computer_throttled')
    const capture = vi.fn<() => Promise<ComputerFrame>>(() => Promise.reject(failure))
    const errors: unknown[] = []
    const pump = createComputerFramePump({
      capture,
      onFrame: () => {},
      onError: cause => { errors.push(cause) },
      interval: () => computerFrameIntervalMs(true),
      minIntervalMs: COMPUTER_MIN_FRAME_INTERVAL_MS
    })

    pump.start()
    await settlePromises()
    expect(capture).toHaveBeenCalledTimes(1)
    expect(errors).toEqual([failure])
    await vi.advanceTimersByTimeAsync(computerFrameIntervalMs(false) * 3)
    pump.wake()
    await settlePromises()
    expect(capture).toHaveBeenCalledTimes(1)
  })

  it('stops reading frames once consent is withdrawn and stays parked while hidden', async () => {
    vi.useFakeTimers()
    let visible = false
    const capture = vi.fn<() => Promise<ComputerFrame>>(() => Promise.resolve(frame(1)))
    const pump = createComputerFramePump({
      capture,
      onFrame: () => {},
      onError: () => {},
      interval: () => computerFrameIntervalMs(true),
      minIntervalMs: COMPUTER_MIN_FRAME_INTERVAL_MS,
      active: () => visible
    })

    pump.start()
    pump.wake()
    expect(capture).toHaveBeenCalledTimes(0)
    visible = true
    pump.wake()
    expect(capture).toHaveBeenCalledTimes(1)
    pump.stop()
    await vi.advanceTimersByTimeAsync(computerFrameIntervalMs(false))
    expect(capture).toHaveBeenCalledTimes(1)
  })
})
