// rakazo@51ff52e infra/updater/src/updater-logic.ts:106-119 (default-off interval), structural comparison; PiBot@6741737 web/src/ClientUpdateSection.tsx:105,218 / ClientUpdateProvider.tsx:134,147-155, structural comparison; label 「自动检查更新」: 无参考，按用户定.
import { createElement } from 'react'
import { readFileSync } from 'node:fs'
import { Writable } from 'node:stream'
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { SettingsSidebar } from './SettingsSidebar'
import { SettingRow, SettingsSection } from './SettingsPrimitives'
import { SETTINGS_SECTIONS } from './settings-sections'
import { formatDeviceTime, PairedDeviceRow, pairedDevicesPort, type PairedDeviceView } from './PairedDevicesSection'

const sidebar = (query: string) => renderToStaticMarkup(createElement(SettingsSidebar, { sections: SETTINGS_SECTIONS, current: 'devices', query, onQuery() {}, onSelect() {} }))

describe('settings page parts', () => {
  it('places Mikka owner permission rows in the native preferences surface',()=>{
    const source=readFileSync(new URL('./SettingsPersonal.tsx',import.meta.url),'utf8')
    for(const text of ['管理员','电脑操作','依赖安装','写出工作区','联网','Git 推送','settings-owner-permissions']) expect(source).toContain(text)
    for(const key of ['computer_use','install_dependency','write_outside_repo','network','git_push']) expect(source).toContain(key)
    expect(source).not.toContain('commandExecution')
    expect(source).not.toContain('networkAccess')
  })
  it('routes native About to the Desktop provider or the existing remote Server surface',()=>{
    const source=readFileSync(new URL('./SettingsPersonal.tsx',import.meta.url),'utf8')
    expect(source).toContain('environment.desktop?.appUpdates')
    expect(source).toContain('<RemoteAboutSettings updatesApi={environment.serverUpdates}')
  })
  it('renders two groups, search and one current item', () => {
    const html = sidebar('')
    expect(html.match(/class="ln-settings-item/g)).toHaveLength(11)
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html).toContain('个人')
    expect(html).toContain('本机与运行')
    expect(html).toContain('aria-label="搜索设置"')
  })
  it('narrows the list and shows the empty state', () => {
    expect(sidebar('设备').match(/class="ln-settings-item/g)).toHaveLength(1)
    expect(sidebar('登录设备').match(/class="ln-settings-item/g)).toHaveLength(1)
    expect(sidebar('zzzz')).toContain('没有匹配的设置')
  })
  it('renders rows inside a borderless section', () => {
    const html = renderToStaticMarkup(createElement(SettingsSection, { id: 's', title: '外观', children: createElement(SettingRow, { title: '主题', description: '浅色或深色', children: createElement('button', null, '切换') }) }))
    expect(html).toContain('aria-labelledby="s"')
    expect(html).toContain('data-settings-rows')
    expect(html).toContain('主题')
    expect(html).toContain('浅色或深色')
    expect(html).toContain('切换')
    expect(html).not.toMatch(/style="[^"]*(border-radius|background)/)
  })
})

import type { BusinessEnvironment } from '../business-environment'
import { guardSettingsLeave, SectionErrorBoundary, SettingsPage, type SettingsPageProps } from './SettingsPage'
import type { SettingsSectionId } from './settings-sections'

// SSR runs render only (no effects), so the Host is a stub whose every call resolves.
function stub(): unknown {
  return new Proxy(function host() {}, {
    get: (_target, key) => key === 'then' ? undefined : key === Symbol.toPrimitive ? () => '' : stub(),
    apply: () => Promise.resolve(undefined)
  })
}
const renderPage = (section: SettingsSectionId, environment: BusinessEnvironment = stub() as BusinessEnvironment) => renderToStaticMarkup(createElement(SettingsPage, {
  section, onSection() {}, environment, agents: [], theme: 'day', onTheme() {},
  onManageAssistants() {}, onStartWorkspace() {}, onChanged() {}
} satisfies SettingsPageProps))
const page = (section: SettingsSectionId) => renderPage(section)
const h1 = (html: string) => (html.match(/<h1[\s>]/g) ?? []).length

// SSR does not run effects and `renderToStaticMarkup` stops at Suspense, so the
// lazy section screens need the streaming renderer: it waits for the real imports
// and lets a test fail when a section is replaced by an empty stand-in.
function renderPageStreamed(section: SettingsSectionId, environment: BusinessEnvironment = stub() as BusinessEnvironment): Promise<string> {
  return new Promise((resolve, reject) => {
    let html = '', settled = false
    const fail = (error: unknown) => { if (!settled) { settled = true; reject(error) } }
    const sink = new Writable({
      write(chunk, _encoding, done) { html += String(chunk); done() }
    })
    sink.on('error', fail)
    sink.on('finish', () => { if (!settled) { settled = true; resolve(html) } })
    const stream = renderToPipeableStream(createElement(SettingsPage, {
      section, onSection() {}, environment, agents: [], theme: 'day', onTheme() {},
      onManageAssistants() {}, onStartWorkspace() {}, onChanged() {}
    } satisfies SettingsPageProps), {
      onAllReady() { queueMicrotask(() => stream.pipe(sink)) },
      onError: fail
    })
  })
}

describe('settings page', () => {
  it('draws one page title for devices and keeps the sidebar', () => {
    const html = page('devices')
    expect(h1(html)).toBe(1)
    expect(html).toContain('<h1 class="ln-settings-title">设备</h1>')
    expect(html).toContain('aria-label="执行节点"')
    expect(html.match(/class="ln-settings-item/g)).toHaveLength(11)
  })
  it('leaves the title to self-titled sections', () => {
    const html = page('notifications')
    expect(h1(html)).toBe(0)
    expect(html).toContain('正在打开通知设置')
  })
  it('reaches notifications and shortcuts through the native page instead of the retired shell', () => {
    for (const [section, title, loading] of [
      ['notifications', '通知', '正在打开通知设置'],
      ['shortcuts', '快捷键', '正在打开快捷键设置']
    ] as const) {
      // 侧栏搜索能定位到同一个现行分区，页面主体用当前设置的骨架，不是旧壳整页。
      const nav = sidebar(title)
      expect(nav.match(/class="ln-settings-item/g)).toHaveLength(1)
      expect(nav).toContain(`<span>${title}</span>`)
      const html = page(section)
      expect(html).toContain('class="ln-settings-list"')
      expect(html).toContain('class="ln-settings-body"')
      expect(html).toContain(`aria-label="${title}设置"`)
      expect(html).toContain(loading)
      expect(html).not.toMatch(/class="(?:app-shell|business-shell|mobile-settings-workspace|settings-workbench)/)
    }
    const source = readFileSync(new URL('./SettingsPage.tsx', import.meta.url), 'utf8')
    expect(source).toContain("{section === 'notifications' && <NotificationsSection {...personal}/>}")
    expect(source).toContain("{section === 'shortcuts' && <ShortcutsSection {...personal}/>}")
    // 旧壳的设置路由已经退役；现行页面不再把整页交给它。
    expect(source).not.toMatch(/\b(?:BusinessApp|GeneralSettings|MobileSettingsLayout)\b/)
  })
  it('mounts the real notification and shortcut screens, not only the sidebar or source text', async () => {
    const notifications = await renderPageStreamed('notifications')
    // These strings exist inside the lazy production screens, not in their Suspense fallbacks.
    expect(notifications).toContain('正在读取提醒设置…')
    const shortcuts = await renderPageStreamed('shortcuts')
    expect(shortcuts).toContain('此环境暂无快捷键')
  })
  it('moves runtimes, MCP and the workspace manager in', () => {
    const runtime = page('runtime')
    for (const name of ['Claude Code', 'Codex', 'DSH', 'Pi']) expect(runtime).toContain(name)
    expect(page('connections')).toContain('aria-label="MCP 连接管理"')
    const workspace = page('workspace')
    expect(workspace).toContain('默认运行目录')
    expect(workspace).toContain('已登记项目')
  })
  it('is never a dialog', () => {
    for (const section of ['account', 'preferences', 'notifications', 'workspace', 'runtime', 'connections', 'devices'] as const) expect(page(section)).not.toContain('ln-dialog')
  })
})

const phoneDevice: PairedDeviceView = {
  deviceId: 'a'.repeat(64), label: 'iPhone 浏览器', cloudUserId: 'owner', pairedAt: 1_780_000_000_000,
  lastUsedAt: 1_780_000_600_000, revokedAt: null, online: true
}
const devicesEnvironment = (devices: PairedDeviceView[] = [phoneDevice]) => ({
  nodes: { list: async () => ({ nodes: [] }) },
  devices: { list: async () => ({ devices }), revoke: async (deviceId: string) => ({ deviceId, revokedAt: 1_780_001_000_000 }) },
  client: {}
}) as unknown as BusinessEnvironment

describe('paired login devices', () => {
  it('mounts the login-device block before the execution-node block', () => {
    const html = renderPage('devices', devicesEnvironment())
    expect(html).toContain('aria-label="执行节点"')
    expect(html).toContain('aria-label="登录设备"')
    expect(html.indexOf('aria-label="登录设备"')).toBeLessThan(html.indexOf('aria-label="执行节点"'))
    expect(html).toContain('正在读取登录设备')
    expect(h1(html)).toBe(1)
  })
  it('hides the login-device block when the environment injects no provider', () => {
    expect(page('devices')).not.toContain('aria-label="登录设备"')
  })
  it('renders a device row with its label, last use and revoke action', () => {
    const html = renderToStaticMarkup(createElement(PairedDeviceRow, { device: phoneDevice, busy: false, onRevoke() {} }))
    expect(html).toContain('iPhone 浏览器')
    expect(html).toContain('在线')
    expect(html).toContain(`data-device-id="${phoneDevice.deviceId}"`)
    expect(html).toContain('撤销登录')
    expect(html).toContain(formatDeviceTime(phoneDevice.lastUsedAt))
  })
  it('renders revoked rows as disabled and never claims they are online', () => {
    const html = renderToStaticMarkup(createElement(PairedDeviceRow, { device: { ...phoneDevice, revokedAt: 1_780_001_000_000 }, busy: false, onRevoke() {} }))
    expect(html).toContain('已撤销')
    expect(html).not.toContain('在线')
    expect(html).toContain('data-device-state="revoked"')
    expect(html).toContain('disabled=""')
  })
  it('accepts only the optional BusinessEnvironment provider', () => {
    const port = { list: async () => ({ devices: [phoneDevice] }), revoke: async (deviceId: string) => ({ deviceId, revokedAt: 1 }) }
    expect(pairedDevicesPort({ devices: port } as unknown as BusinessEnvironment)).toBe(port)
    expect(pairedDevicesPort({ devices: { list: async () => ({ devices: [] }) } } as unknown as BusinessEnvironment)).toBeNull()
    expect(pairedDevicesPort({ client: {} } as unknown as BusinessEnvironment)).toBeNull()
  })
})

describe('settings section error boundary', () => {
  // Server rendering cannot catch, so the failed state is rendered directly.
  class Failed extends SectionErrorBoundary { state = { failed: true } }
  it('turns a throw into a retry inside the section', () => {
    expect(SectionErrorBoundary.getDerivedStateFromError()).toEqual({ failed: true })
    const html = renderToStaticMarkup(createElement(Failed, { title: '设备', onRetry() {}, children: createElement('p', null, 'body') }))
    expect(html).toContain('role="alert"')
    expect(html).toContain('设备暂时打不开')
    expect(html).toContain('重试')
    expect(html).not.toContain('body')
  })
  it('wraps only the section body, so the sidebar stays when a section fails', () => {
    const source = readFileSync(new URL('./SettingsPage.tsx', import.meta.url), 'utf8')
    const sidebar = source.indexOf('<SettingsSidebar')
    const body = source.indexOf('className="ln-settings-body"')
    const boundary = source.indexOf('<SectionErrorBoundary')
    expect(sidebar).toBeGreaterThan(0)
    expect(sidebar).toBeLessThan(body)
    expect(body).toBeLessThan(boundary)
  })
})

describe('leaving settings with unsaved changes', () => {
  it('leaves at once when clean and asks first when an MCP connection is half-written', () => {
    const left: string[] = [], asked: Array<() => void> = []
    guardSettingsLeave(false, () => left.push('clean'), leave => asked.push(leave))
    expect(left).toEqual(['clean'])
    guardSettingsLeave(true, () => left.push('dirty'), leave => asked.push(leave))
    expect(left).toEqual(['clean'])
    asked[0]()
    expect(left).toEqual(['clean', 'dirty'])
  })
})
