import { describe, expect, it, vi } from 'vitest'
import {
  QUICK_ASK_FLOAT_ACTION_URL,
  QUICK_ASK_FLOAT_HTML,
  QUICK_ASK_FLOAT_LABEL,
  QUICK_ASK_FLOAT_OPEN_CHANNEL,
  QuickAskFloatController,
  quickAskFloatDataUrl,
  type QuickAskFloatDeps,
  type QuickAskFloatWindowHandle
} from './quick-ask-float'
import { QUICK_ASK_SHORTCUT_CHANNEL } from './quick-ask-shortcut'

type FakeFloatWindow = QuickAskFloatWindowHandle & {
  destroyed: boolean
  emitOpen(): void
  emitClosed(): void
}

function createHarness(overrides: Partial<QuickAskFloatDeps> = {}) {
  const listeners = new Map<string, Set<() => void>>()
  const powerMonitor = {
    on: vi.fn((event: 'lock-screen' | 'unlock-screen', listener: () => void) => {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
    }),
    removeListener: vi.fn((event: 'lock-screen' | 'unlock-screen', listener: () => void) => {
      listeners.get(event)?.delete(listener)
    }),
    emit(event: 'lock-screen' | 'unlock-screen') {
      for (const listener of [...(listeners.get(event) ?? [])]) listener()
    }
  }
  const windows: FakeFloatWindow[] = []
  const events: string[] = []
  const createWindow = vi.fn((onOpen: () => void): FakeFloatWindow => {
    const closed = new Set<() => void>()
    const handle: FakeFloatWindow = {
      destroyed: false,
      isDestroyed() { return handle.destroyed },
      destroy() {
        if (handle.destroyed) return
        handle.destroyed = true
        handle.emitClosed()
      },
      emitClosed() { for (const listener of [...closed]) listener() },
      onClosed(listener) { closed.add(listener) },
      emitOpen() { onOpen() }
    }
    windows.push(handle)
    events.push('create')
    return handle
  })
  const deps: QuickAskFloatDeps = {
    platform: 'win32',
    powerMonitor,
    canWake: vi.fn(() => true),
    createWindow,
    restoreMainWindow: vi.fn(() => { events.push('restore') }),
    publishRequest: vi.fn(() => { events.push('publish'); return true }),
    ...overrides
  }
  return {
    listeners,
    powerMonitor,
    windows,
    events,
    createWindow,
    deps,
    controller: new QuickAskFloatController(deps)
  }
}

describe('QuickAskFloatController', () => {
  it('stays off by default, creates one window only after opt-in, and clicking restores before the parameterless request', () => {
    const h = createHarness()
    expect(h.controller.state()).toEqual({ supported: true, enabled: false })
    expect(h.createWindow).not.toHaveBeenCalled()

    expect(h.controller.setEnabled(true)).toEqual({ supported: true, enabled: true })
    expect(h.createWindow).toHaveBeenCalledTimes(1)
    expect(h.windows).toHaveLength(1)

    expect(h.controller.setEnabled(true).enabled).toBe(true)
    expect(h.createWindow).toHaveBeenCalledTimes(1)

    h.windows[0].emitOpen()
    expect(h.events).toEqual(['create', 'restore', 'publish'])
    expect(h.deps.restoreMainWindow).toHaveBeenCalledOnce()
    expect(h.deps.publishRequest).toHaveBeenCalledExactlyOnceWith()

    expect(h.controller.setEnabled(false)).toEqual({ supported: true, enabled: false })
    expect(h.windows[0].destroyed).toBe(true)
    expect(h.windows).toHaveLength(1)

    h.windows[0].emitOpen()
    expect(h.events).toEqual(['create', 'restore', 'publish'])
  })

  it('closes the float on lock without losing opt-in, blocks wake while locked, and recreates only after unlock', () => {
    const h = createHarness()
    h.controller.attach()
    expect(h.powerMonitor.on).toHaveBeenCalledWith('lock-screen', expect.any(Function))
    expect(h.powerMonitor.on).toHaveBeenCalledWith('unlock-screen', expect.any(Function))
    h.controller.setEnabled(true)
    const first = h.windows[0]

    h.powerMonitor.emit('lock-screen')
    expect(first.destroyed).toBe(true)
    expect(h.controller.state().enabled).toBe(true)
    first.emitOpen()
    expect(h.events).toEqual(['create'])

    h.powerMonitor.emit('unlock-screen')
    expect(h.windows).toHaveLength(2)
    h.windows[1].emitOpen()
    expect(h.events).toEqual(['create', 'create', 'restore', 'publish'])

    h.controller.dispose()
    expect(h.windows[1].destroyed).toBe(true)
    expect(h.listeners.get('lock-screen')?.size ?? 0).toBe(0)
    expect(h.listeners.get('unlock-screen')?.size ?? 0).toBe(0)
    expect(h.controller.state().enabled).toBe(false)
    expect(h.controller.setEnabled(true)).toMatchObject({ enabled: false })
  })

  it('uses the same wake gates: locked OS, untrusted/offline frame or recording/closed never restores or publishes', () => {
    let awake = false
    let unlocked = true
    let registerable = true
    const h = createHarness({
      canWake: () => awake,
      isSystemUnlocked: () => unlocked,
      canRegister: () => registerable
    })
    expect(h.controller.setEnabled(true).enabled).toBe(false)
    expect(h.createWindow).not.toHaveBeenCalled()

    awake = true
    expect(h.controller.setEnabled(true).enabled).toBe(true)
    const trigger = h.windows[0].emitOpen

    registerable = false
    trigger()
    unlocked = false
    trigger()
    unlocked = true
    awake = false
    trigger()
    expect(h.events).toEqual(['create'])

    h.controller.release()
    registerable = true
    awake = true
    trigger()
    expect(h.events).toEqual(['create'])
  })

  it('checks the lock again if restoring the main window takes focus away', () => {
    let unlocked = true
    const h = createHarness({ isSystemUnlocked: () => unlocked, restoreMainWindow: () => { unlocked = false } })
    h.controller.setEnabled(true)
    h.windows[0].emitOpen()
    expect(h.deps.publishRequest).not.toHaveBeenCalled()
  })

  it('cleans up after the float window is closed or crashes and requires a fresh opt-in', () => {
    const h = createHarness()
    h.controller.setEnabled(true)
    const crashed = h.windows[0]
    crashed.destroy()
    expect(h.controller.state().enabled).toBe(false)
    crashed.emitOpen()
    expect(h.events).toEqual(['create'])

    expect(h.controller.setEnabled(true).enabled).toBe(true)
    expect(h.windows).toHaveLength(2)
  })

  it('reports unsupported platforms without creating windows and refuses failed window creation', () => {
    const linux = createHarness({ platform: 'linux' })
    linux.controller.attach()
    expect(linux.controller.state()).toEqual({ supported: false, enabled: false })
    expect(linux.controller.setEnabled(true)).toEqual({ supported: false, enabled: false })
    expect(linux.createWindow).not.toHaveBeenCalled()
    expect(linux.powerMonitor.on).not.toHaveBeenCalled()

    const throwing = createHarness({ createWindow: () => { throw new Error('window refused') } })
    expect(throwing.controller.setEnabled(true)).toEqual({ supported: true, enabled: false })

    const dead = createHarness({
      createWindow: () => ({ isDestroyed: () => true, destroy: vi.fn() })
    })
    expect(dead.controller.setEnabled(true)).toEqual({ supported: true, enabled: false })
  })

  it('quit drain closes only its own window and never removes a later foreign window', () => {
    const h = createHarness()
    h.controller.setEnabled(true)
    h.controller.dispose()
    expect(h.windows[0].destroyed).toBe(true)
    const foreignDestroy = vi.fn()
    const foreign = { isDestroyed: () => false, destroy: foreignDestroy }
    h.createWindow.mockReturnValueOnce(foreign as unknown as FakeFloatWindow)
    h.controller.dispose()
    expect(foreignDestroy).not.toHaveBeenCalled()
    expect(h.windows).toHaveLength(1)
  })

  it('drops an old float click when restoring releases and re-enables before the request is published', () => {
    const h = createHarness()
    let reenabled = false
    h.deps.restoreMainWindow = vi.fn(() => {
      h.events.push('restore')
      if (reenabled) return
      reenabled = true
      h.controller.setEnabled(false)
      h.controller.setEnabled(true)
    })
    h.controller.setEnabled(true)
    const old = h.windows[0]
    old.emitOpen()
    expect(h.windows).toHaveLength(2)
    expect(old.destroyed).toBe(true)
    expect(h.deps.publishRequest).not.toHaveBeenCalled()
    expect(h.events).toEqual(['create', 'restore', 'create'])

    h.windows[1].emitOpen()
    expect(h.deps.publishRequest).toHaveBeenCalledExactlyOnceWith()
    expect(h.events).toEqual(['create', 'restore', 'create', 'restore', 'publish'])
  })

  it('ignores a late close/crash notification from an old float after a rapid re-enable', () => {
    const h = createHarness()
    h.controller.setEnabled(true)
    const old = h.windows[0]
    h.controller.setEnabled(false)
    expect(old.destroyed).toBe(true)
    h.controller.setEnabled(true)
    const current = h.windows[1]
    old.emitClosed()
    old.emitOpen()
    expect(h.controller.state()).toEqual({ supported: true, enabled: true })
    expect(current.destroyed).toBe(false)
    expect(h.events).toEqual(['create', 'create'])
    current.emitOpen()
    expect(h.events).toEqual(['create', 'create', 'restore', 'publish'])
  })
})

describe('QuickAsk float static document contract', () => {
  it('is a fixed script-free accessible document that only navigates to the intercepted action URL', () => {
    expect(QUICK_ASK_FLOAT_OPEN_CHANNEL).toBe(QUICK_ASK_SHORTCUT_CHANNEL)
    expect(QUICK_ASK_FLOAT_HTML).toContain(`<title>${QUICK_ASK_FLOAT_LABEL}</title>`)
    expect(QUICK_ASK_FLOAT_HTML).toContain(`aria-label="打开快问"`)
    expect(QUICK_ASK_FLOAT_HTML).toContain(`href="${QUICK_ASK_FLOAT_ACTION_URL}"`)
    expect(QUICK_ASK_FLOAT_HTML).toContain(`lang="zh-CN"`)
    expect(QUICK_ASK_FLOAT_HTML).toContain("default-src 'none'")
    expect(QUICK_ASK_FLOAT_HTML).not.toMatch(/<script|onclick|onload|javascript:|<img|<iframe|<link/i)
    expect(QUICK_ASK_FLOAT_HTML).not.toContain('http://')
    expect(QUICK_ASK_FLOAT_HTML).not.toContain('https://')
    expect(QUICK_ASK_FLOAT_HTML).not.toContain('ws://')
    const url = quickAskFloatDataUrl()
    expect(url.startsWith('data:text/html;charset=utf-8,')).toBe(true)
    expect(decodeURIComponent(url.slice('data:text/html;charset=utf-8,'.length))).toBe(QUICK_ASK_FLOAT_HTML)
  })
})
