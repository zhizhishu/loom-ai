import type { DesktopLoomApi } from './workbench-api'
import type { QuickAskShortcutBridge } from '../main/quick-ask-shortcut'

declare global {
  interface Window {
    loom: DesktopLoomApi & { quickAskShortcut: QuickAskShortcutBridge }
  }
}

export {}
