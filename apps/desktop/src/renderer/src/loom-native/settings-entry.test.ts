import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (name: string) => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8')

describe('settings entry points', () => {
  const app = read('LoomApp.tsx')
  it('keeps only the avatar menu as the settings entry', () => {
    for (const gone of ['icon="settings"', 'setSetupOpen', 'NativeSetup', '连接与设备', '连接与设置']) expect(app).not.toContain(gone)
    expect(app).toContain('<ProfileMenu')
    expect(app).toContain('onLogout={onLogout && (() => leaveSettings(() => leaveAutomations(() => safeInspectorAction(onLogout))))}')
    expect(app).toContain("event.key === ','")
    expect(app).toMatch(/<section[^>]*className="ln-frame"[\s\S]*<SettingsPage/)
    expect(app).toContain("menuItem('files', railLabel('工作目录','Workspace folders'), () => leaveSettings(() => openSettings('workspace')), { active: settingsSection === 'workspace' })")
    expect(app).toMatch(/const openSettings = [^\n]*safeInspectorAction\(/)
    expect(app).toContain('onCreated={openCreatedConversation}')
    expect(app).toContain('onCreatedConversation={openCreatedConversation}')
    expect(app).toMatch(/const openCreatedConversation[^\n]*guardedSettingsTask\(leaveSettings, \(\) => \{\s*setSettingsSection\(null\)/)
    expect(existsSync(new URL('./NativeSetup.tsx', import.meta.url))).toBe(false)
  })
  it('guards unsaved settings before the workspace menu navigates to 对话', () => {
    expect(app).toContain("menuItem('home', railLabel('对话','Threads'), () => openThreads(true)")
    expect(app).toMatch(/const openThreads = [^\n]*=> leaveSettings\(\(\) => leaveAutomations\(\(\) => safeInspectorAction\(\(\) => \{\s*setSettingsSection\(null\)/)
  })
  it('asks before selecting a conversation leaves settings with unsaved changes', () => {
    expect(app).toMatch(/const select = [^\n]*=> leaveSettings\(\(\) => \{\s*closeInspector\(\)\s*void selectNow\(/)
    expect(app).toMatch(/const selectNow = async [^\n]*\n\s*setSettingsSection\(null\)/)
  })
  it('asks before opening the work panel leaves settings with unsaved changes', () => {
    expect(app).toMatch(/const openWork = [^\n]*=> leaveSettings\(\(\) => safeInspectorAction\(\(\) => \{ setSettingsSection\(null\)/)
    expect(app).toMatch(/const leaveSettings(?:: SettingsLeaveGuard)? = [^\n]*settingsLeaveGuard\.current/)
    expect(app).toContain('onLeaveGuard={registerSettingsLeave}')
  })
  it('keeps address-bar state in the Web entry, not in the app frame', () => {
    // Desktop passes no link and no hook, so only the Web entry writes `?section=`.
    expect(app).not.toContain('history.replaceState')
    expect(app).toContain('onSettingsSectionChange?.(settingsSection)')
    const web = readFileSync(new URL('../../../../../web/src/main.tsx', import.meta.url), 'utf8')
    expect(web).toContain('initialSettingsSection={readLinkedSettingsSection()}')
    expect(web).toContain('onSettingsSectionChange={syncSettingsSectionUrl}')
  })
  it('reads and writes the settings link only on the entry pathname', () => {
    const web = readFileSync(new URL('../../../../../web/src/main.tsx', import.meta.url), 'utf8')
    // The server serves this entry at `/` only, so the browser gate mirrors it.
    expect(web).toContain("return window.location.pathname === '/'")
    expect(web).toMatch(/function readLinkedSettingsSection\(\): SettingsSectionId \| null \{\n\s*return onSettingsEntryPath\(\) \? readSettingsSectionLink\(window\.location\.search\) : null\n\}/)
    expect(web).toMatch(/function syncSettingsSectionUrl\(section: SettingsSectionId \| null\): void \{\n\s*if \(!onSettingsEntryPath\(\)\) return/)
    // Mount-time read, never a module-load snapshot a later shell remount would restore.
    expect(web).not.toMatch(/^const \w*[Ss]ettingsSection\w* = readSettingsSectionLink/m)
  })
  it('moves the setup dialog content into settings', () => {
    const machine = read('SettingsMachine.tsx')
    for (const part of ['RuntimeConnectionSettings', 'McpConnections', 'environment.nodes', 'export function RuntimeSection', 'export function DeviceSection']) expect(machine).toContain(part)
    const personal = read('SettingsPersonal.tsx')
    for (const part of ['CurrentUserProfileEditor', 'LanguagePreferenceOptions', 'WindowCloseSettings', 'NotificationSettings', 'ShortcutSettings', 'MemoryLibrary', 'DiagnosticsCenter', 'AboutUpdatesSettings']) expect(personal).toContain(part)
    const css = read('settings-page.css')
    expect(css).toContain('.ln-settings-list{')
    expect(css).toContain('.ln-settings-body{')
  })
})
