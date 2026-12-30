import { ThreadClientProvider } from '@/camp-client'
import { LoomApp } from '@/loom-native/LoomApp'
import { client, environment, setGalleryMode } from './fixture'

const route = new URLSearchParams(location.search).get('scenario')
const scenario = route === 'single-running' || route === 'report' ? 'single' : 'multi'
// Set before LoomApp's first read so every /gallery load uses one coherent thread identity.
setGalleryMode(scenario, route === 'report')
Object.assign(window, { galleryProbe: scenario })
// The opt-in gallery is strictly local evidence: never let a component fall back to a remote request.
const nativeFetch = window.fetch.bind(window)
window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const raw = input instanceof Request ? input.url : String(input)
  const url = new URL(raw, location.href)
  if (url.origin !== location.origin) return Promise.reject(new Error('Gallery blocks external request: ' + url.origin))
  return nativeFetch(input, init)
}
// Clean run-local storage for the gallery, without touching the default fixture or any real profile.
localStorage.removeItem('loom.settings.section')

// Read-only pairing fixture. No owner port and no pairing, checking or revocation side effects.
const galleryEnvironment = { ...environment, nodes: {
  list: async () => ({ nodes: ['online', 'offline'].map((status, index) => ({
    nodeId: 'gallery-' + index, displayName: index ? '随身电脑' : '工作室', role: 'remote', revocable: true,
    status, os: index ? 'linux' : 'macOS', arch: null, pairedAt: '2026-01-01T09:00:00Z', revokedAt: null,
    lastHeartbeat: null, activeRunCount: 0, activeRuns: [], clis: [], computer: { advertised: true, version: 1 }
  })) }),
  async revoke(): Promise<never> { throw Error('Read-only gallery') },
  async pair(): Promise<never> { throw Error('Read-only gallery') },
  async output(): Promise<never> { throw Error('Read-only gallery') }
} }

/** Local opt-in gallery host: real LOOM components and fixture, no remote host. */
export function GalleryFixture() {
  return <ThreadClientProvider client={client}><LoomApp environment={galleryEnvironment}/></ThreadClientProvider>
}
