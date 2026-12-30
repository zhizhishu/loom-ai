/** Opt-in system shortcut for the existing in-app QuickAsk dialog.
 * Electron-free so registration, lock-screen gating, refusal and quit drain
 * stay testable. Only one fixed, non-IME accelerator can ever be registered. */

export const QUICK_ASK_SHORTCUT_CHANNEL = 'loom:quick-ask-open'
export const QUICK_ASK_SHORTCUT_ACCELERATOR = 'CommandOrControl+Alt+Shift+J'
export const QUICK_ASK_SHORTCUT_PREFERENCE = 'Mod+Alt+Shift+J'

const SUPPORTED_PLATFORMS: readonly string[] = ['win32', 'darwin']

export type QuickAskShortcutRefusal = 'conflict' | 'rejected' | 'unsupported'

export type QuickAskShortcutState = {
  supported: boolean
  enabled: boolean
  accelerator: string | null
  reason?: QuickAskShortcutRefusal
}

export type QuickAskShortcutBridge = {
  get(): Promise<QuickAskShortcutState>
  setEnabled(enabled: boolean): Promise<QuickAskShortcutState>
  /** Precise, disposable subscription for the parameterless main-process request. */
  onRequested(listener: () => void): () => void
}

export type QuickAskPowerMonitor = {
  on(event: 'lock-screen' | 'unlock-screen', listener: () => void): unknown
  removeListener(event: 'lock-screen' | 'unlock-screen', listener: () => void): unknown
}

export type QuickAskShortcutDeps = {
  platform: string
  globalShortcut: {
    isRegistered(accelerator: string): boolean
    register(accelerator: string, callback: () => void): boolean | void
    unregister(accelerator: string): void
  }
  powerMonitor: QuickAskPowerMonitor
  /** True only when the trusted local main frame exists, is loaded and is not loading. */
  canWake(): boolean
  /** Existing main-window restore (restoreMainWindow); never creates a window/process. */
  restoreMainWindow(): void
  /** Send the parameterless request to the local trusted main frame. */
  publishRequest(): boolean
  canRegister?(): boolean
  /** True when the app's own shortcut preference already reserves this binding. */
  isReserved?(): boolean
  /** False while the OS reports the session locked or unknown. */
  isSystemUnlocked?(): boolean
}

export class QuickAskShortcutController {
  #enabled = false
  #owned = false
  #locked = false
  #stopped = false
  #attached = false
  #generation = 0
  readonly #supported: boolean

  private readonly deps: QuickAskShortcutDeps
  constructor(deps: QuickAskShortcutDeps) {
    this.deps = deps
    this.#supported = SUPPORTED_PLATFORMS.includes(deps.platform)
  }

  state(): QuickAskShortcutState {
    if (!this.#supported) {
      return { supported: false, enabled: false, accelerator: null }
    }
    return { supported: true, enabled: this.#enabled, accelerator: QUICK_ASK_SHORTCUT_ACCELERATOR }
  }

  /** Attach real powerMonitor lock/unlock events (macOS/Windows only). */
  attach(): void {
    if (this.#attached || this.#stopped || !this.#supported) return
    this.#attached = true
    this.deps.powerMonitor.on('lock-screen', this.#onLock)
    this.deps.powerMonitor.on('unlock-screen', this.#onUnlock)
  }

  setEnabled(enabled: boolean): QuickAskShortcutState {
    if (!enabled) {
      this.release()
      return this.state()
    }
    if (!this.#supported) return { ...this.state(), reason: 'unsupported' }
    if (this.#stopped) return { ...this.state(), reason: 'rejected' }
    if (this.#owned && this.#enabled) return this.state()
    if (this.deps.canRegister && !this.deps.canRegister()) return this.#refuse('rejected')
    if (this.deps.isReserved?.()) return this.#refuse('conflict')

    const keys = this.deps.globalShortcut
    try {
      // Never replace another owner's registration to take the key.
      if (keys.isRegistered(QUICK_ASK_SHORTCUT_ACCELERATOR)) return this.#refuse('conflict')
    } catch {
      return this.#refuse('rejected')
    }

    const ticket = ++this.#generation
    try {
      const registered = keys.register(QUICK_ASK_SHORTCUT_ACCELERATOR, () => {
        if (ticket !== this.#generation || !this.#owned || !this.#enabled) return
        this.#requestQuickAsk()
      })
      if (registered === false) return this.#refuse('rejected')
    } catch {
      return this.#refuse('rejected')
    }

    let live = false
    try {
      live = keys.isRegistered(QUICK_ASK_SHORTCUT_ACCELERATOR)
    } catch {
      live = false
    }
    if (!live) {
      ++this.#generation
      return this.#refuse('rejected')
    }

    this.#owned = true
    this.#enabled = true
    return this.state()
  }

  /** Disable, refresh or connection switch: release only our own binding. */
  release(): void {
    const owned = this.#owned
    this.#owned = false
    this.#enabled = false
    this.#generation++
    if (!owned) return
    try {
      this.deps.globalShortcut.unregister(QUICK_ASK_SHORTCUT_ACCELERATOR)
    } catch {
      // Already released by the OS or during shutdown.
    }
  }

  /** Quit drain: stop permanently, release own key and detach powerMonitor events. */
  dispose(): void {
    this.#stopped = true
    this.release()
    if (!this.#attached) return
    this.#attached = false
    try {
      this.deps.powerMonitor.removeListener('lock-screen', this.#onLock)
      this.deps.powerMonitor.removeListener('unlock-screen', this.#onUnlock)
    } catch {
      // Listener teardown must not block quit.
    }
  }

  #onLock = (): void => {
    this.#locked = true
  }

  #onUnlock = (): void => {
    this.#locked = false
  }

  #refuse(reason: QuickAskShortcutRefusal): QuickAskShortcutState {
    this.#owned = false
    this.#enabled = false
    return { ...this.state(), reason }
  }

  #requestQuickAsk(): void {
    if (this.#stopped || this.#locked || !this.#owned || !this.#enabled) return
    if (this.deps.isSystemUnlocked && !this.deps.isSystemUnlocked()) return
    if (!this.deps.canWake() || (this.deps.canRegister && !this.deps.canRegister())) return
    if (this.deps.isReserved?.()) {
      this.release()
      return
    }
    try {
      this.deps.restoreMainWindow()
    } catch {
      return
    }
    if (!this.deps.canWake()) return
    this.deps.publishRequest()
  }
}
