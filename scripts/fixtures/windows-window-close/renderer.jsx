import { createRoot } from 'react-dom/client'
import { WindowCloseDialog, WindowCloseSettings } from '@renderer/WindowCloseSettings'
import { initializeInterfaceLanguage, changeInterfaceLanguage } from '@renderer/interface-language'
import '@renderer/styles.css'

// The production mount for the close surface is SettingsPersonal's `窗口` section
// (`apps/desktop/src/renderer/src/loom-native/SettingsPersonal.tsx`), which needs the whole
// business environment. The fixture keeps that mount's essentials only: the settings
// panel, the section heading it scrolls, and the production WindowCloseSettings/Dialog.
let language = { interfaceLanguagePreference: 'zh-CN', interfaceLanguage: 'zh-CN', systemLanguage: 'zh-CN', languageRevision: 0, readError: null }
const languageApi = {
  getInterfaceLanguage: async () => language,
  setInterfaceLanguagePreference: async preference => (language = {
    ...language,
    interfaceLanguagePreference: preference,
    interfaceLanguage: preference === 'system' ? language.systemLanguage : preference,
    languageRevision: language.languageRevision + 1,
    readError: null
  }),
  onInterfaceLanguageChanged: () => () => {}
}
initializeInterfaceLanguage(language)
document.documentElement.dataset.theme = 'day'
createRoot(document.getElementById('root')).render(<>
  <div className="settings-panel settings-panel-general" style={{ height: '100vh', overflow: 'auto' }}>
    {/* Spacers make the panel scrollable so hiding/restoring can prove the scroll position survives. */}
    <div style={{ height: '30vh' }} aria-hidden="true"/>
    <section className="general-section">
      <h2 className="section-heading" id="general-window-heading">窗口</h2>
      <WindowCloseSettings api={window.closeTestApi}/>
    </section>
    <input id="preserved-draft" aria-label="Fixture draft" defaultValue="Keep this unsaved draft"/>
    <div style={{ height: '80vh' }} aria-hidden="true"/>
  </div>
  <WindowCloseDialog api={window.closeTestApi}/>
</>)
window.closeFixture = { language: interfaceLanguage => changeInterfaceLanguage(languageApi, interfaceLanguage) }
