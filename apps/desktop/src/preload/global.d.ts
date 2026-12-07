import type { DesktopLoomApi } from './workbench-api'

declare global {
  interface Window {
    loom: DesktopLoomApi
  }
}

export {}
