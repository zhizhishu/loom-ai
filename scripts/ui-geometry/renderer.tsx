import { lazy, Suspense, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ThreadClientProvider } from '@/camp-client'
import { LoomApp } from '@/loom-native/LoomApp'
import { SurfaceDialog } from '@/loom-native/Controls'
import { initializeInterfaceLanguage } from '@/interface-language'
import { client, environment, installLiveHost, showPendingApproval } from './fixture'

const query = new URLSearchParams(location.search)
const theme = query.get('theme') === 'night' ? 'night' : 'day'
sessionStorage.setItem('loom.native.theme', theme)
if (location.pathname === '/g9') localStorage.removeItem('loom.setup.checklist.dismissed.v1')
else localStorage.setItem('loom.setup.checklist.dismissed.v1', '1')
localStorage.setItem('loom.settings.section', 'preferences')
if (query.get('panel') === 'min') localStorage.setItem('loom.panel.inspector', '245')
else localStorage.removeItem('loom.panel.inspector')
initializeInterfaceLanguage({ interfaceLanguage: 'zh-CN', interfaceLanguagePreference: 'zh-CN', systemLanguage: 'zh-CN', languageRevision: 1, readError: null })

// Probe these real components without warming SettingsPage or AssistantStudio.
const Mcp = lazy(() => import('@/loom-native/McpConnections').then(m => ({ default: m.McpConnections })))
function Fixture() {
  const [probe, setProbe] = useState<'mcp' | 'back' | null>(null)
  Object.assign(window, { geometryProbe: setProbe, geometryPending: showPendingApproval })
  return <ThreadClientProvider client={client}>{probe !== 'mcp' && <LoomApp environment={environment}/>}
    {probe === 'back' && <SurfaceDialog open presentation="page" title="检查连接" theme={theme} onClose={() => setProbe(null)}><span>检查记录</span></SurfaceDialog>}
    {probe === 'mcp' && <div className="ln-portal" data-theme={theme} id="geometry-mcp">
      <Suspense><Mcp canProbe client={client} theme={theme} onChanged={() => {}}/></Suspense>
    </div>}
  </ThreadClientProvider>
}
if (location.pathname === '/g8') {
  installLiveHost()
  void import('../../apps/web/src/main')
} else if (location.pathname === '/controls') {
  void import('./controls-fixture').then(({ ControlsFixture }) => createRoot(document.getElementById('root')!).render(<ControlsFixture/>))
} else if (location.pathname === '/gallery') {
  void import('./workbench-gallery.tsx').then(({ GalleryFixture }) => createRoot(document.getElementById('root')!).render(<GalleryFixture/>))
} else createRoot(document.getElementById('root')!).render(<Fixture/>)
