import type { DesktopLoomApi } from './workbench-api'
import type { QuickAskShortcutBridge } from '../main/quick-ask-shortcut'

/** Desktop-only floating QuickAsk entry preference; absent on Web. */
export type QuickAskFloatState = {
  supported: boolean
  enabled: boolean
}

/** Fixed two-method bridge; no window or global-input capability is exposed. */
export type QuickAskFloatBridge = {
  get(): Promise<QuickAskFloatState>
  setEnabled(enabled: boolean): Promise<QuickAskFloatState>
}

declare global {
  interface Window {
    loom: DesktopLoomApi & { quickAskShortcut: QuickAskShortcutBridge; quickAskFloat: QuickAskFloatBridge }
  }
}

export {}
