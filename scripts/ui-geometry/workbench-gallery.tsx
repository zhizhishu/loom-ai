import { ThreadClientProvider } from '@/camp-client'
import { LoomApp } from '@/loom-native/LoomApp'
import { client, environment, setGalleryMode } from './fixture'

const scenario = new URLSearchParams(location.search).get('scenario') === 'single-running' ? 'single' : 'multi'
// Set before LoomApp's first read so every /gallery load uses one coherent thread identity.
setGalleryMode(scenario)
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

/** Local opt-in gallery host: real LOOM components and fixture, no remote host. */
export function GalleryFixture() {
  return <ThreadClientProvider client={client}><LoomApp environment={environment}/></ThreadClientProvider>
}
