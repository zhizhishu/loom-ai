// Match the production native entry before the shared and Web style layers.
import '@renderer/loom-native/native.css'
import '@renderer/loom-native/product.css'
import { languageTestApi } from '../../../apps/desktop/src/renderer/src/interface-language-test-api'
import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { AboutUpdatesSettingsView } from '@renderer/AboutUpdatesSettings'
import { changeInterfaceLanguage, useInterfaceLanguage } from '@renderer/interface-language'
import { ThreadClientProvider } from '@renderer/camp-client'
import '@renderer/loom-native/settings-page.css'
import '@renderer/styles.css'
import '../../../apps/web/src/mobile.css'

const notes = (version, label) => `# LOOM v${version}

<!-- lang:en -->

## What's new

${label} English notes

[Guide][docs]

<!-- lang:zh-CN -->

## 更新内容

${label} 中文说明

[指南][docs]

[docs]: https://example.com/guide
`
const base = {
  currentVersion: '0.0.2', status: 'available',
  currentRelease: { version: '0.0.2', releaseName: 'LOOM v0.0.2', releaseDate: null, releaseNotes: notes('0.0.2', 'Installed') },
  availableRelease: { version: '0.0.3', releaseName: 'LOOM v0.0.3', releaseDate: null, releaseNotes: notes('0.0.3', 'Candidate') },
  lastCheckSource: null, checkedAt: null, lastSuccessfulCheckAt: null,
  downloadPercent: null, transferredBytes: null, totalBytes: null, bytesPerSecond: null,
  failureReason: null, pendingPrompt: null
}
const requests = []
const api = languageTestApi
let updateSnapshot
const client = {}
function Fixture() {
  const [snapshot, setSnapshot] = useState(base)
  updateSnapshot = setSnapshot
  useInterfaceLanguage()
  return <ThreadClientProvider client={client}>
    <div style={{ display: 'flex', height: '100vh', minWidth: 0 }}>
      <div className="ln-app" data-test-settings-world="" data-theme="day" style={{ flex: 1, minWidth: 0, overflow: 'auto' }}>
        <main className="ln-settings"><div className="ln-settings-body"><div className="ln-settings-content"><AboutUpdatesSettingsView
    snapshot={snapshot} canUpdate loading={false} loadError={false} actionError={null}
    onCheck={() => requests.push('check')} onDownload={() => requests.push('download')}
    onInstall={() => requests.push('install')} /></div></div></main></div>
    </div>
  </ThreadClientProvider>
}
window.releaseNotesTest = {
  requests,
  snapshot: patch => updateSnapshot({ ...base, ...patch }),
  language: language => changeInterfaceLanguage(api, language),
  source: () => base,
  notes: source => updateSnapshot({ ...base, availableRelease: { ...base.availableRelease, releaseNotes: source } }),
  settle: async () => { await new Promise(resolve => setTimeout(resolve, 50)); await new Promise(requestAnimationFrame) }
}
createRoot(document.getElementById('root')).render(<Fixture />)
