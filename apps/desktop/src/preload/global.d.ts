import type { LoomApi } from '@contracts'

declare global {
  interface Window {
    rovai: LoomApi
  }
}

export {}
