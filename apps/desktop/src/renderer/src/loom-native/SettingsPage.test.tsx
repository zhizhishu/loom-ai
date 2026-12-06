// 更新检查的界面形状：pibot@6741737b8c0f0bfc45b92f1dcb0bb4d074f28666 web/src/ClientUpdateSection.tsx:105,218（手动「检查更新」按钮）与 web/src/ClientUpdateProvider.tsx:134,147-155（手动 check 与自动间隔的结构对照）。label「自动检查更新」: 无参考，按用户定。
import { createElement } from 'react'
import { readFileSync } from 'node:fs'
import { Writable } from 'node:stream'
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { changeInterfaceLanguage } from '../interface-language'
import { languageTestApi } from '../interface-language-test-api'
import { SETTINGS_NAV_PANEL_ID, SettingsSidebar, settingsNavEscape } from './SettingsSidebar'
import { SettingRow, SettingsSection } from './SettingsPrimitives'
import { SETTINGS_SECTIONS } from './settings-sections'
import { formatDeviceTime, PairedDeviceRow, pairedDevicesPort, type PairedDeviceView } from './PairedDevicesSection'

/** 手机分区导航：默认收起（当前分区 + 切换按钮），`open: true` 时展开面板（搜索 + 11 分区）。 */
const sidebar = (query: string, extra: { open?: boolean; onSelect?(id: string): void } = {}) => renderToStaticMarkup(createElement(SettingsSidebar, {
  sections: SETTINGS_SECTIONS, current: 'devices', query, onQuery() {}, onSelect() {}, ...extra
}))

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
  it('collapses the phone navigation to the current section plus a toggle', () => {
    const html = sidebar('')
    // 默认收起：一行是当前分区（图标 + 标题，aria-current 也只在这时给）和一个真 button。
    expect(html).toContain('class="ln-settings-current"')
    expect(html).toContain('<span class="ln-settings-current-item" aria-current="page"><svg')
    expect(html).toContain('设备')
    expect(html).toContain('class="ln-settings-toggle"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain(`aria-controls="${SETTINGS_NAV_PANEL_ID}"`)
    expect(html).toContain('aria-label="展开设置分区"')
    expect(html).toContain('data-open="false"')
  })
  it('expands into the search and all eleven sections', () => {
    const html = sidebar('', { open: true })
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('aria-label="收起设置分区"')
    expect(html).toContain('data-open="true"')
    // 展开态当前分区由面板里的条目声明，收起栏不再抢 aria-current。
    expect(html).toContain('<span class="ln-settings-current-item">')
    expect(html).toContain('aria-label="搜索设置"')
    expect(html.match(/class="ln-settings-item/g)).toHaveLength(11)
    expect(html.match(/class="ln-settings-item is-active"[^>]*aria-current="page"/g)).toHaveLength(1)
  })
  it('keeps the panel as one DOM for both layouts and hides it only on phones', () => {
    const html = sidebar('')
    // 收起态下搜索与 11 个分区仍在同一块面板里（桌面 ≥761px 仍要看得见）；
    // 手机上由 `hidden` + settings-page.css 的 `[data-open="false"]{display:none}` 挡住，因此不可聚焦。
    const panel = html.slice(html.indexOf(`id="${SETTINGS_NAV_PANEL_ID}"`), html.indexOf('</nav>'))
    expect(panel).toContain('aria-label="搜索设置"')
    expect(panel.match(/class="ln-settings-item/g)).toHaveLength(11)
    expect(sidebar('', { open: true })).toContain(`id="${SETTINGS_NAV_PANEL_ID}"`)
    // SSR/首帧的宽度快照按桌面算（phone=false），所以这里不能先写 hidden；
    // 手机上的 hidden 来自挂载后的媒体查询，因此断言接线存在。
    expect(html).not.toContain('hidden=""')
    const source = readFileSync(new URL('./SettingsSidebar.tsx', import.meta.url), 'utf8')
    expect(source).toContain('hidden={phone && !open}')
    expect(source).toContain("const PHONE_QUERY = '(max-width:760px)'")
  })
  it('only closes the panel on Esc, and hands focus back to the toggle', () => {
    expect(settingsNavEscape(true, 'Escape')).toBe(true)
    expect(settingsNavEscape(false, 'Escape')).toBe(false)
    expect(settingsNavEscape(true, 'Enter')).toBe(false)
    // 焦点归还是组件里的 effect（SSR 不跑 effect，所以这里断言接线存在）。
    const source = readFileSync(new URL('./SettingsSidebar.tsx', import.meta.url), 'utf8')
    expect(source).toContain('if (wasOpen.current && !open) toggleRef.current?.focus()')
    expect(source).toContain('if (!settingsNavEscape(open, event.key)) return')
    expect(source).toContain('aria-controls={SETTINGS_NAV_PANEL_ID}')
  })
  it('narrows the list and shows the empty state', () => {
    expect(sidebar('设备', { open: true }).match(/class="ln-settings-item/g)).toHaveLength(1)
    expect(sidebar('登录设备', { open: true }).match(/class="ln-settings-item/g)).toHaveLength(1)
    expect(sidebar('zzzz', { open: true })).toContain('没有匹配的设置')
    // 收起态也还是同一份过滤结果（面板只是被 CSS 挡住）。
    expect(sidebar('设备').match(/class="ln-settings-item/g)).toHaveLength(1)
  })
  it('still renders the two groups inside the panel', () => {
    const html = sidebar('', { open: true })
    expect(html).toContain('个人')
    expect(html).toContain('电脑与引擎')
    expect(html).toContain('class="ln-settings-nav"')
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
import { chooseSettingsSection, guardSettingsLeave, SectionErrorBoundary, SettingsPage, type SettingsPageProps } from './SettingsPage'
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

describe('personal backup guidance', () => {
  afterEach(async () => { await changeInterfaceLanguage(languageTestApi, 'zh-CN') })

  it('separates business export, diagnostics and offline full backups', async () => {
    await changeInterfaceLanguage(languageTestApi, 'zh-CN')
    const html = page('diagnostics')
    for (const copy of ['业务数据导出（非全量备份）', '导出诊断', '不能用于恢复数据', '完整数据目录备份', '备份与全新重装指引', '%LOCALAPPDATA%\\LOOM', 'Core 与 Electron', '停止对应服务', '目录身份', '不是原地升级或跨版本迁移']) expect(html).toContain(copy)
  })

  it('also shows the actual directory and restore boundary in English', async () => {
    await changeInterfaceLanguage(languageTestApi, 'en')
    const html = page('diagnostics')
    for (const copy of ['Business data export (not a full backup)', 'cannot restore your data', 'Full data directory backup', 'Backup &amp; fresh reinstall guide', '%LOCALAPPDATA%\\LOOM', 'including Core and Electron', 'all writers stopped', 'same data contract', 'not in-place upgrade or cross-version migration']) expect(html).toContain(copy)
    expect(html).not.toContain('业务数据导出')
  })
})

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
    expect(html).toContain('aria-label="设置：设备"')
    expect(html).toContain('aria-label="执行设备"')
    expect(html.match(/class="ln-settings-item/g)).toHaveLength(11)
  })
  it('draws one page title for the five rebuilt sections too', () => {
    // 通知/快捷键/记忆/诊断/关于 已不再自带页头，页面统一画唯一 h1。
    for (const section of ['account', 'preferences', 'notifications', 'shortcuts', 'memory', 'diagnostics', 'about', 'workspace', 'connections', 'devices'] as const) {
      expect(h1(page(section))).toBe(1)
    }
    expect(page('notifications')).toContain('<h1 class="ln-settings-title">通知</h1>')
    expect(page('notifications')).toContain('正在打开通知设置')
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
      // 页面给正文的读屏名是「设置：{0}」，不是旧壳的「{0}设置」。
      expect(html).toContain(`aria-label="设置：${title}"`)
      expect(html).toContain(loading)
      expect(html).not.toMatch(/class="(?:app-shell|business-shell|mobile-settings-workspace|settings-workbench)/)
    }
    const source = readFileSync(new URL('./SettingsPage.tsx', import.meta.url), 'utf8')
    // 分区正文走同一张 sectionBody 分派表（case 装配），不再是页面里的内联 JSX。
    expect(source).toContain('const body = sectionBody(section, {')
    expect(source).toContain("case 'notifications': return <NotificationsSection {...slot.personal}/>")
    expect(source).toContain("case 'shortcuts': return <ShortcutsSection {...slot.personal}/>")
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
    expect(html).toContain('aria-label="执行设备"')
    expect(html).toContain('aria-label="登录设备"')
    expect(html.indexOf('aria-label="登录设备"')).toBeLessThan(html.indexOf('aria-label="执行设备"'))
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

  it('closes the phone panel and switches sections in one step when nothing is unsaved', () => {
    const steps: string[] = []
    chooseSettingsSection({
      dirty: false, current: 'devices', next: 'runtime',
      close: () => steps.push('close'), switchTo: () => steps.push('switch'), ask: () => steps.push('ask')
    })
    // 收起与切换同一步：没有“先收起、再被 guard 拦住”的中间态。
    expect(steps).toEqual(['close', 'switch'])
  })

  it('asks before collapsing, and only collapses and switches after the leave is confirmed', () => {
    const steps: string[] = []
    const asked: Array<() => void> = []
    chooseSettingsSection({
      dirty: true, current: 'devices', next: 'runtime',
      close: () => steps.push('close'), switchTo: () => steps.push('switch'), ask: leave => asked.push(leave)
    })
    // 取消 = 不执行 leave：面板保持展开、分区不变。
    expect(steps).toEqual([])
    expect(asked).toHaveLength(1)
    asked[0]()
    expect(steps).toEqual(['close', 'switch'])
  })

  it('only collapses when the current section is chosen again', () => {
    const steps: string[] = []
    chooseSettingsSection({
      dirty: true, current: 'devices', next: 'devices',
      close: () => steps.push('close'), switchTo: () => steps.push('switch'), ask: () => steps.push('ask')
    })
    // 同一分区没有导航，也就不会丢未保存的改动，因此不问、不切。
    expect(steps).toEqual(['close'])
  })
})
