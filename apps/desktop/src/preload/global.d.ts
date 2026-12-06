import type { LoomApi } from '@contracts'

declare global {
  interface Window {
    loom: LoomApi
  }
}

export {}
