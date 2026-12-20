import type { ThreadClient } from '../../desktop/src/renderer/src/camp-client'

export function browserPlatform(): ThreadClient['platform'] {
  const platform = navigator.platform.toLowerCase()
  return platform.includes('mac') ? 'darwin' : platform.includes('win') ? 'win32' : 'linux'
}
