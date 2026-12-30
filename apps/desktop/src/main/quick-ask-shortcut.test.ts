import { describe, expect, it, vi } from 'vitest'
import {
  QUICK_ASK_SHORTCUT_ACCELERATOR,
  QuickAskShortcutController,
  type QuickAskShortcutDeps
} from './quick-ask-shortcut'

function createHarness(overrides: Partial<QuickAskShortcutDeps> = {}) {
  const bindings = new Map<string, () => void>()
  const listeners = new Map<string, Set<() => void>>()
  const globalShortcut = {
    isRegistered: vi.fn((accelerator: string) => bindings.has(accelerator)),
    register: vi.fn((accelerator: string, callback: () => void) => {
      if (bindings.has(accelerator)) return false
      bindings.set(accelerator, callback)
      return true
    }),
    unregister: vi.fn((accelerator: string) => {
      bindings.delete(accelerator)
    })
  }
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
  const events: string[] = []
  const deps: QuickAskShortcutDeps = {
    platform: 'win32',
    globalShortcut,
    powerMonitor,
    canWake: vi.fn(() => true),
    restoreMainWindow: vi.fn(() => { events.push('restore') }),
    publishRequest: vi.fn(() => { events.push('publish'); return true }),
    ...overrides
  }
  return {
    bindings,
    listeners,
    globalShortcut,
    powerMonitor,
    events,
    deps,
    controller: new QuickAskShortcutController(deps)
  }
}

describe('QuickAskShortcutController', () => {
  it('stays unregistered by default, registers only after opt-in, and refocuses before the parameterless request', () => {
    const h = createHarness()
    expect(h.controller.state()).toEqual({
      supported: true,
      enabled: false,
      accelerator: QUICK_ASK_SHORTCUT_ACCELERATOR
    })
    expect(h.globalShortcut.register).not.toHaveBeenCalled()

    expect(h.controller.setEnabled(true)).toEqual({
      supported: true,
      enabled: true,
      accelerator: QUICK_ASK_SHORTCUT_ACCELERATOR
    })
    expect(h.globalShortcut.register).toHaveBeenCalledExactlyOnceWith(
      QUICK_ASK_SHORTCUT_ACCELERATOR,
      expect.any(Function)
    )
    expect(h.bindings.has(QUICK_ASK_SHORTCUT_ACCELERATOR)).toBe(true)

    expect(h.controller.setEnabled(true).enabled).toBe(true)
    expect(h.globalShortcut.register).toHaveBeenCalledTimes(1)

    h.bindings.get(QUICK_ASK_SHORTCUT_ACCELERATOR)!()
    expect(h.events).toEqual(['restore', 'publish'])
    expect(h.deps.restoreMainWindow).toHaveBeenCalledOnce()
    expect(h.deps.publishRequest).toHaveBeenCalledExactlyOnceWith()

    expect(h.controller.setEnabled(false)).toEqual({
      supported: true,
      enabled: false,
      accelerator: QUICK_ASK_SHORTCUT_ACCELERATOR
    })
    expect(h.globalShortcut.unregister).toHaveBeenCalledExactlyOnceWith(QUICK_ASK_SHORTCUT_ACCELERATOR)
    expect(h.bindings.size).toBe(0)

    h.bindings.get(QUICK_ASK_SHORTCUT_ACCELERATOR)?.()
    expect(h.deps.restoreMainWindow).toHaveBeenCalledTimes(1)
    expect(h.deps.publishRequest).toHaveBeenCalledTimes(1)
  })

  it('blocks wake while locked, resumes only after unlock, and detaches real powerMonitor listeners on drain', () => {
    const h = createHarness()
    h.controller.attach()
    h.controller.setEnabled(true)
    expect(h.powerMonitor.on).toHaveBeenCalledWith('lock-screen', expect.any(Function))
    expect(h.powerMonitor.on).toHaveBeenCalledWith('unlock-screen', expect.any(Function))

    h.bindings.get(QUICK_ASK_SHORTCUT_ACCELERATOR)!()
    expect(h.events).toEqual(['restore', 'publish'])

    h.powerMonitor.emit('lock-screen')
    h.bindings.get(QUICK_ASK_SHORTCUT_ACCELERATOR)!()
    expect(h.events).toEqual(['restore', 'publish'])

    h.powerMonitor.emit('unlock-screen')
    h.bindings.get(QUICK_ASK_SHORTCUT_ACCELERATOR)!()
    expect(h.events).toEqual(['restore', 'publish', 'restore', 'publish'])

    h.controller.dispose()
    expect(h.globalShortcut.unregister).toHaveBeenCalledExactlyOnceWith(QUICK_ASK_SHORTCUT_ACCELERATOR)
    expect(h.listeners.get('lock-screen')?.size ?? 0).toBe(0)
    expect(h.listeners.get('unlock-screen')?.size ?? 0).toBe(0)
    expect(h.controller.state().enabled).toBe(false)
    expect(h.controller.setEnabled(true)).toMatchObject({ enabled: false, reason: 'rejected' })
  })

  it('refuses a conflict with another owner or reserved app binding without replacing or later releasing it', () => {
    const other = vi.fn()
    const h = createHarness()
    h.bindings.set(QUICK_ASK_SHORTCUT_ACCELERATOR, other)

    expect(h.controller.setEnabled(true)).toEqual({
      supported: true,
      enabled: false,
      accelerator: QUICK_ASK_SHORTCUT_ACCELERATOR,
      reason: 'conflict'
    })
    expect(h.globalShortcut.register).not.toHaveBeenCalled()
    expect(h.bindings.get(QUICK_ASK_SHORTCUT_ACCELERATOR)).toBe(other)

    h.controller.release()
    h.controller.dispose()
    expect(h.globalShortcut.unregister).not.toHaveBeenCalled()
    expect(h.bindings.get(QUICK_ASK_SHORTCUT_ACCELERATOR)).toBe(other)

    const reserved = createHarness({ isReserved: () => true })
    expect(reserved.controller.setEnabled(true)).toMatchObject({ enabled: false, reason: 'conflict' })
    expect(reserved.globalShortcut.register).not.toHaveBeenCalled()
  })

  it('reports rejected system registration without releasing anything', () => {
    const throwing = createHarness()
    throwing.globalShortcut.register.mockImplementation(() => { throw new Error('system refused') })
    expect(throwing.controller.setEnabled(true)).toEqual({
      supported: true,
      enabled: false,
      accelerator: QUICK_ASK_SHORTCUT_ACCELERATOR,
      reason: 'rejected'
    })
    throwing.controller.release()
    expect(throwing.globalShortcut.unregister).not.toHaveBeenCalled()

    const refused = createHarness()
    refused.globalShortcut.register.mockImplementation(() => false)
    expect(refused.controller.setEnabled(true)).toMatchObject({ enabled: false, reason: 'rejected' })
    expect(refused.globalShortcut.unregister).not.toHaveBeenCalled()

    const silent = createHarness()
    silent.globalShortcut.register.mockImplementation(() => true)
    silent.globalShortcut.isRegistered.mockReturnValue(false)
    expect(silent.controller.setEnabled(true)).toMatchObject({ enabled: false, reason: 'rejected' })
    silent.controller.release()
    expect(silent.globalShortcut.unregister).not.toHaveBeenCalled()
  })

  it('does not force registration on unsupported platforms or attach lock listeners', () => {
    const h = createHarness({ platform: 'linux' })
    h.controller.attach()
    expect(h.controller.state()).toEqual({ supported: false, enabled: false, accelerator: null })
    expect(h.controller.setEnabled(true)).toEqual({
      supported: false,
      enabled: false,
      accelerator: null,
      reason: 'unsupported'
    })
    expect(h.globalShortcut.register).not.toHaveBeenCalled()
    expect(h.powerMonitor.on).not.toHaveBeenCalled()
  })

  it('does not warn, restore or publish while the trusted main frame is loading or locked by the OS', () => {
    let awake = false
    const h = createHarness({ canWake: () => awake, isSystemUnlocked: () => awake })
    h.controller.setEnabled(true)
    h.bindings.get(QUICK_ASK_SHORTCUT_ACCELERATOR)!()
    expect(h.events).toEqual([])

    awake = true
    h.bindings.get(QUICK_ASK_SHORTCUT_ACCELERATOR)!()
    expect(h.events).toEqual(['restore', 'publish'])
  })

  it('releases on refresh/disable, ignores stale callbacks, and can opt in again only through the fixed key', () => {
    const h = createHarness()
    h.controller.setEnabled(true)
    const stale = h.bindings.get(QUICK_ASK_SHORTCUT_ACCELERATOR)!
    h.controller.release()
    expect(h.controller.state().enabled).toBe(false)
    stale()
    expect(h.events).toEqual([])

    h.controller.setEnabled(true)
    expect(h.globalShortcut.register).toHaveBeenCalledTimes(2)
    h.globalShortcut.register.mockClear()
    h.controller.setEnabled(true)
    expect(h.globalShortcut.register).not.toHaveBeenCalled()
  })

  it('does not focus a window when recording starts or the shortcut is reassigned', () => {
    let recording = false, reserved = false
    const h = createHarness({ canRegister: () => !recording, isReserved: () => reserved })
    expect(h.controller.setEnabled(true).enabled).toBe(true)
    const trigger = h.bindings.get(QUICK_ASK_SHORTCUT_ACCELERATOR)!
    recording = true
    trigger()
    recording = false
    reserved = true
    trigger()
    expect(h.events).toEqual([])
    expect(h.bindings.size).toBe(0)
    expect(h.controller.state().enabled).toBe(false)
  })

  it('quit drain releases only this controller binding and never removes a later foreign owner', () => {
    const h = createHarness()
    h.controller.setEnabled(true)
    h.controller.dispose()
    expect(h.globalShortcut.unregister).toHaveBeenCalledExactlyOnceWith(QUICK_ASK_SHORTCUT_ACCELERATOR)

    const foreign = vi.fn()
    h.bindings.set(QUICK_ASK_SHORTCUT_ACCELERATOR, foreign)
    h.controller.dispose()
    expect(h.globalShortcut.unregister).toHaveBeenCalledTimes(1)
    expect(h.bindings.get(QUICK_ASK_SHORTCUT_ACCELERATOR)).toBe(foreign)
  })
})
