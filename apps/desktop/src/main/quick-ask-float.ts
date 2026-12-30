/** Explicit opt-in desktop floating entry for the existing in-app QuickAsk.
 * Electron-free controller so enable/disable, wake gating, lock-screen cleanup,
 * crash/close cleanup and quit drain stay testable. The floating window is a
 * fixed, script-free static document owned by the main process; it never hosts
 * a chat, never carries a preload and never forwards user data. */
import { QUICK_ASK_SHORTCUT_CHANNEL, type QuickAskPowerMonitor } from './quick-ask-shortcut'

export const QUICK_ASK_FLOAT_GET_CHANNEL = 'loom:quick-ask-float-get'
export const QUICK_ASK_FLOAT_SET_CHANNEL = 'loom:quick-ask-float-set'
/** Clicking the float sends the original parameterless QuickAsk request. */
export const QUICK_ASK_FLOAT_OPEN_CHANNEL = QUICK_ASK_SHORTCUT_CHANNEL
export const QUICK_ASK_FLOAT_LABEL = '快问'
/** Fixed non-network navigation target intercepted by the main process; never fetched. */
export const QUICK_ASK_FLOAT_ACTION_URL = 'about:blank?quick-ask'

const SUPPORTED_PLATFORMS: readonly string[] = ['win32', 'darwin']

/** Fixed static markup: no scripts, no user data, no external resources. */
export const QUICK_ASK_FLOAT_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${QUICK_ASK_FLOAT_LABEL}</title>
<style>
html,body{margin:0;height:100%;background:transparent}
body{display:grid;place-items:center;padding:6px;box-sizing:border-box}
a{display:grid;place-items:center;width:100%;height:100%;border-radius:14px;background:#24292f;color:#fff;font:600 14px/1 system-ui,sans-serif;text-decoration:none;box-shadow:0 4px 14px rgba(0,0,0,.28)}
a:focus-visible{outline:2px solid #fff;outline-offset:-4px}
</style>
</head>
<body>
<a role="button" aria-label="打开快问" title="打开快问" href="${QUICK_ASK_FLOAT_ACTION_URL}">快问</a>
</body>
</html>`

export function quickAskFloatDataUrl(): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(QUICK_ASK_FLOAT_HTML)}`
}

export type QuickAskFloatState = {
  supported: boolean
  enabled: boolean
}

export type QuickAskFloatWindowHandle = {
  isDestroyed(): boolean
  destroy(): void
  onClosed?(listener: () => void): void
}

export type QuickAskFloatDeps = {
  platform: string
  powerMonitor: QuickAskPowerMonitor
  /** Same trusted-local-main-frame and offline readiness gate as the shortcut. */
  canWake(): boolean
  /** Creates one small always-on-top window with fixed static content. */
  createWindow(onOpen: () => void): QuickAskFloatWindowHandle | null
  /** Existing main-window restore; never activates an untrusted/hidden business window. */
  restoreMainWindow(): void
  /** Send the parameterless request to the local trusted main frame. */
  publishRequest(): boolean
  canRegister?(): boolean
  /** False while the OS reports the session locked or unknown. */
  isSystemUnlocked?(): boolean
}

export class QuickAskFloatController {
  #enabled = false
  #stopped = false
  #attached = false
  #locked = false
  #generation = 0
  #window: QuickAskFloatWindowHandle | null = null
  readonly #supported: boolean

  private readonly deps: QuickAskFloatDeps
  constructor(deps: QuickAskFloatDeps) {
    this.deps = deps
    this.#supported = SUPPORTED_PLATFORMS.includes(deps.platform)
  }

  state(): QuickAskFloatState {
    if (!this.#supported) return { supported: false, enabled: false }
    return { supported: true, enabled: this.#enabled }
  }

  /** Attach real powerMonitor lock/unlock events (Windows/macOS only). */
  attach(): void {
    if (this.#attached || this.#stopped || !this.#supported) return
    this.#attached = true
    this.deps.powerMonitor.on('lock-screen', this.#onLock)
    this.deps.powerMonitor.on('unlock-screen', this.#onUnlock)
  }

  setEnabled(enabled: boolean): QuickAskFloatState {
    if (!enabled) {
      this.release()
      return this.state()
    }
    if (!this.#supported || this.#stopped) return this.state()
    if (!this.deps.canWake() || (this.deps.canRegister && !this.deps.canRegister())) {
      this.release()
      return this.state()
    }
    if (this.#locked || (this.deps.isSystemUnlocked && !this.deps.isSystemUnlocked())) {
      // Never show a float over the lock screen; remember the opt-in for unlock.
      this.#closeWindow()
      this.#enabled = true
      return this.state()
    }
    if (this.#enabled && this.#hasWindow()) return this.state()
    this.#enabled = true
    if (!this.#showWindow()) this.#enabled = false
    return this.state()
  }

  /** Disable, refresh or main-window close/crash: close only our own float window. */
  release(): void {
    this.#enabled = false
    this.#closeWindow()
  }

  /** Quit drain: stop permanently, close own window and detach powerMonitor events. */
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
    // Lock-screen cleanup: destroy the visible float, keep the opt-in for unlock.
    this.#closeWindow()
  }

  #onUnlock = (): void => {
    this.#locked = false
    if (this.#stopped || !this.#supported || !this.#enabled) return
    if (this.deps.isSystemUnlocked && !this.deps.isSystemUnlocked()) return
    if (!this.deps.canWake() || (this.deps.canRegister && !this.deps.canRegister())) return
    if (this.#hasWindow()) return
    if (!this.#showWindow()) this.release()
  }

  #showWindow(): boolean {
    if (!this.#supported || this.#stopped || this.#locked) return false
    if (this.deps.isSystemUnlocked && !this.deps.isSystemUnlocked()) return false
    if (!this.deps.canWake() || (this.deps.canRegister && !this.deps.canRegister())) return false
    const ticket = ++this.#generation
    let handle: QuickAskFloatWindowHandle | null = null
    try {
      handle = this.deps.createWindow(() => {
        const current = handle
        if (current === null) return
        if (ticket !== this.#generation || !this.#enabled) return
        if (this.#window !== current) return
        this.#requestQuickAsk(ticket, current)
      })
    } catch {
      handle = null
    }
    if (!handle || handle.isDestroyed()) {
      ++this.#generation
      return false
    }
    this.#window = handle
    try {
      handle.onClosed?.(() => {
        if (ticket !== this.#generation || this.#window !== handle) return
        this.release()
      })
    } catch {
      // A handle without close notification still stays guarded by isDestroyed().
    }
    return true
  }

  #hasWindow(): boolean {
    return this.#window !== null && !this.#window.isDestroyed()
  }

  #closeWindow(): void {
    const handle = this.#window
    this.#window = null
    this.#generation++
    if (!handle) return
    try {
      if (!handle.isDestroyed()) handle.destroy()
    } catch {
      // Already closed by the OS or during shutdown.
    }
  }

  #requestQuickAsk(ticket: number, handle: QuickAskFloatWindowHandle): void {
    if (ticket !== this.#generation || this.#window !== handle) return
    if (this.#stopped || this.#locked || !this.#enabled || !this.#hasWindow()) return
    if (this.deps.isSystemUnlocked && !this.deps.isSystemUnlocked()) return
    if (!this.deps.canWake() || (this.deps.canRegister && !this.deps.canRegister())) return
    try {
      this.deps.restoreMainWindow()
    } catch {
      return
    }
    // A release + re-enable during restore must not deliver the old click to
    // the newly created float window.
    if (ticket !== this.#generation || this.#window !== handle) return
    if (this.#stopped || this.#locked || !this.#enabled || !this.#hasWindow()) return
    if (this.deps.isSystemUnlocked && !this.deps.isSystemUnlocked()) return
    if (!this.deps.canWake() || (this.deps.canRegister && !this.deps.canRegister())) return
    this.deps.publishRequest()
  }
}
