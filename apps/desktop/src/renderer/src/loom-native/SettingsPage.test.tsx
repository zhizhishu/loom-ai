// @vitest-environment happy-dom
// 更新检查的界面形状：pibot@6741737b8c0f0bfc45b92f1dcb0bb4d074f28666 web/src/ClientUpdateSection.tsx:105,218（手动「检查更新」按钮）与 web/src/ClientUpdateProvider.tsx:134,147-155（手动 check 与自动间隔的结构对照）。label「自动检查更新」: 无参考，按用户定。
import { act, createElement, useState } from 'react'
import { readFileSync } from 'node:fs'
import { Writable } from 'node:stream'
import { URL } from 'node:url'
import { createRoot, type Root } from 'react-dom/client'
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server.node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { changeInterfaceLanguage } from '../interface-language'
import { languageTestApi } from '../interface-language-test-api'
import { SETTINGS_NAV_PANEL_ID, SettingsSidebar, settingsItemUpToSearch, settingsNavEscape, settingsSearchKeyAction } from './SettingsSidebar'
import { SettingRow, SettingsSection } from './SettingsPrimitives'
import { visibleSettingsSections } from './settings-sections'
import { formatDeviceTime, PairedDeviceRow, pairedDevicesPort, type PairedDeviceView } from './PairedDevicesSection'

/** 手机分区导航：开关在页面顶栏；`open: true` 时展开面板（搜索 + 全部分区）。
 *  侧栏只管条目的渲染，所以这里传“所有者能看到的那一份”（带管理区的 10 个）。 */
const sidebar = (query: string, extra: { open?: boolean; onSelect?(id: string): void } = {}) => renderToStaticMarkup(createElement(SettingsSidebar, {
  sections: visibleSettingsSections({ admin: true }), current: 'devices', query, onQuery() {}, onSelect() {}, ...extra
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
  it('keeps one title and the phone toggle together outside the scrolling main', () => {
    const html = page('devices')
    const header = html.slice(html.indexOf('<header class="ln-settings-header"'), html.indexOf('<main'))
    expect(header).toContain('<h1 class="ln-settings-title">被控端</h1>')
    expect(header).toContain('class="ln-settings-toggle"')
    expect(header).toContain('aria-expanded="false"')
    expect(header).toContain(`aria-controls="${SETTINGS_NAV_PANEL_ID}"`)
    expect(header).toContain('aria-label="展开设置分区"')
    expect(html.slice(html.indexOf('<main'))).not.toContain('ln-settings-title')
    expect(sidebar('')).not.toMatch(/<h1|ln-settings-toggle|ln-settings-current/)
    expect(sidebar('')).toContain('data-open="false"')
  })
  it('expands into the search and all ten sections', () => {
    const html = sidebar('', { open: true })
    expect(html).toContain('data-open="true"')
    expect(html.match(/aria-current="page"/g)).toHaveLength(1)
    expect(html).toContain('aria-label="搜索设置"')
    expect(html.match(/class="ln-settings-item/g)).toHaveLength(10)
    expect(html.match(/class="ln-settings-item is-active"[^>]*aria-current="page"/g)).toHaveLength(1)
  })
  it('keeps the panel as one DOM for both layouts and hides it only on phones', () => {
    const html = sidebar('')
    // 收起态下搜索与全部分区仍在同一块面板里（桌面 ≥761px 仍要看得见）；
    // 手机上由 `hidden` + settings-page.css 的 `[data-open="false"]{display:none}` 挡住，因此不可聚焦。
    const panel = html.slice(html.indexOf(`id="${SETTINGS_NAV_PANEL_ID}"`), html.indexOf('</nav>'))
    expect(panel).toContain('aria-label="搜索设置"')
    expect(panel.match(/class="ln-settings-item/g)).toHaveLength(10)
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
    expect(source).toContain('if (!settingsNavEscape(open, event.key)) return')
    const pageSource = readFileSync(new URL('./SettingsPage.tsx', import.meta.url), 'utf8')
    expect(pageSource).toContain('if (wasOpen.current && !navOpen) toggleRef.current?.focus()')
    expect(pageSource).toContain('aria-controls={SETTINGS_NAV_PANEL_ID}')
    expect(pageSource).toContain('inert={phone && navOpen}')
  })
  it('moves focus between multi-result search and the visible sections with arrow keys', () => {
    // 单结果 Enter 仍是直接选中；多结果时上下键才进入列表，普通按键不抢。
    expect(settingsSearchKeyAction('Enter', 1)).toBe('select')
    expect(settingsSearchKeyAction('Enter', 0)).toBeNull()
    expect(settingsSearchKeyAction('Enter', 2)).toBeNull()
    expect(settingsSearchKeyAction('ArrowDown', 2)).toBe('first')
    expect(settingsSearchKeyAction('ArrowUp', 2)).toBe('last')
    expect(settingsSearchKeyAction('ArrowDown', 1)).toBeNull()
    expect(settingsSearchKeyAction('ArrowUp', 0)).toBeNull()
    expect(settingsSearchKeyAction('a', 2)).toBeNull()
    // 只有第一个可见分区 ArrowUp 回到搜索；方向键只移焦点，选择仍走 onSelect。
    expect(settingsItemUpToSearch('ArrowUp', true)).toBe(true)
    expect(settingsItemUpToSearch('ArrowUp', false)).toBe(false)
    expect(settingsItemUpToSearch('ArrowDown', true)).toBe(false)
    const source = readFileSync(new URL('./SettingsSidebar.tsx', import.meta.url), 'utf8')
    expect(source).toContain('if (event.nativeEvent.isComposing || event.keyCode === 229) return')
    expect(source).toContain('const action = settingsSearchKeyAction(event.key, matches.length)')
    expect(source).toContain("if (action === 'select') { event.preventDefault(); onSelect(matches[0].id); return }")
    expect(source).toContain("querySelectorAll<HTMLElement>('.ln-settings-item')")
    expect(source).toContain('target.focus()')
    expect(source).toContain("settingsItemUpToSearch(event.key, first === event.currentTarget)")
    expect(source).toContain("panel?.querySelector<HTMLElement>('input')?.focus()")
    expect(source).toContain('onClick={() => onSelect(section.id)}')
    // 方向键只在已渲染的面板条目里找；没有管理端口时无权分区根本不在 DOM 中。
    const desktop = renderToStaticMarkup(createElement(SettingsSidebar, {
      sections: visibleSettingsSections(), current: 'devices', query: '', onQuery() {}, onSelect() {}
    }))
    expect(desktop).not.toContain('data-settings-section="users"')
  })
  it('narrows the list and shows the empty state', () => {
    expect(sidebar('设备', { open: true }).match(/class="ln-settings-item/g)).toHaveLength(1)
    expect(sidebar('登录设备', { open: true }).match(/class="ln-settings-item/g)).toHaveLength(1)
    expect(sidebar('zzzz', { open: true })).toContain('没有匹配的设置')
    // 收起态也还是同一份过滤结果（面板只是被 CSS 挡住）。
    expect(sidebar('设备').match(/class="ln-settings-item/g)).toHaveLength(1)
  })
  it('still renders the three groups inside the panel', () => {
    const html = sidebar('', { open: true })
    expect(html).toContain('管理')
    expect(html).toContain('个人')
    expect(html).toContain('电脑与引擎')
    expect(html).toContain('class="ln-settings-nav"')
  })
  it('groups settings rows in a single surface without inline styling', () => {
    const html = renderToStaticMarkup(createElement(SettingsSection, { id: 's', title: '外观', children: createElement(SettingRow, { title: '主题', description: '浅色或深色', children: createElement('button', null, '切换') }) }))
    expect(html).toContain('aria-labelledby="s"')
    expect(html).toContain('data-settings-rows')
    expect(html).toContain('主题')
    expect(html).toContain('浅色或深色')
    expect(html).toContain('切换')
    expect(html).not.toMatch(/style="[^"]*(border-radius|background)/)
  })
  it('renders an optional details slot after the row controls without moving them', () => {
    const html = renderToStaticMarkup(createElement(SettingRow, {
      title: '主题', description: '浅色或深色',
      details: createElement('div', { id: 'row-detail', className: 'diagnostics-details', hidden: true }, '详情'),
      children: createElement('button', null, '切换')
    }))
    expect(html).toContain('<div class="ln-settings-row-control"><button>切换</button></div><div id="row-detail" class="diagnostics-details" hidden="">详情</div>')
    const plain = renderToStaticMarkup(createElement(SettingRow, { title: '主题', children: createElement('button', null, '切换') }))
    expect(plain).not.toContain('diagnostics-details')
  })
})

import type { BusinessEnvironment } from '../business-environment'
import { ConnectionsSection, RUNTIMES } from './SettingsMachine'
import { McpBadges } from './CapabilityLibrary'
import { chooseSettingsSection, guardSettingsLeave, highlightSettingsTarget, SectionErrorBoundary, SettingsPage, type SettingsPageProps } from './SettingsPage'
import type { SettingsSectionId } from './settings-sections'

// SSR runs render only (no effects), so the Host is a stub whose every call resolves.
// `absent` 列出的属性名返回 undefined：桌面接线里管理端口就是这样缺省的。
function stub(absent: readonly string[] = []): unknown {
  return new Proxy(function host() {}, {
    get: (_target, key) => key === 'then' || absent.includes(String(key)) ? undefined : key === Symbol.toPrimitive ? () => '' : stub(),
    apply: () => Promise.resolve(undefined)
  })
}
/** 桌面接线：Host stub + 显式缺省的管理端口（stub 的任意属性都会返回函数，不写这一行就会把桌面当成注入了管理端口）。 */
function desktopEnvironment(): BusinessEnvironment {
  return stub(['admin', 'account', 'shares']) as BusinessEnvironment
}
const renderPage = (section: SettingsSectionId, environment: BusinessEnvironment = desktopEnvironment()) => renderToStaticMarkup(createElement(SettingsPage, {
  section, onSection() {}, environment, agents: [], theme: 'day', onTheme() {},
  onManageAssistants() {}, onStartWorkspace() {}, onChanged() {}
} satisfies SettingsPageProps))
const page = (section: SettingsSectionId, environment?: BusinessEnvironment) => renderPage(section, environment)
const h1 = (html: string) => (html.match(/<h1[\s>]/g) ?? []).length
/** 只在 Web 所有者那里注入的管理端口：有它才有第 10 个分区「多用户管理」。 */
const adminEnvironment = (): BusinessEnvironment => ({
  admin: { viewer: { userId: 'owner', role: 'owner' } }
}) as unknown as BusinessEnvironment

describe('personal backup guidance', () => {
  afterEach(async () => { await changeInterfaceLanguage(languageTestApi, 'zh-CN') })

  it('keeps the three backup instructions in a collapsed section', async () => {
    await changeInterfaceLanguage(languageTestApi, 'zh-CN')
    const html = page('diagnostics')
    expect(html).toMatch(/<details[^>]*id="settings-data-backup"[^>]*>/)
    expect(html).not.toMatch(/<details(?=[^>]*id="settings-data-backup")[^>]*\sopen\b/)
    for (const copy of [
      '手动备份与重装说明', '业务导出只包含所选内容，诊断包不能用来恢复数据。',
      '退出应用并停止服务后，复制整个数据目录，另存目录外的项目和附件。',
      '重装兼容版本后，先停止服务，再按原路径和权限恢复备份。'
    ]) expect(html).toContain(copy)
  })

  it('shows the same backup instructions in English', async () => {
    await changeInterfaceLanguage(languageTestApi, 'en')
    const html = page('diagnostics')
    for (const copy of [
      'Manual backup and reinstall', 'A diagnostics package cannot restore your data.',
      'Quit the app and stop the service before copying the full data directory.',
      'After reinstalling a compatible version, stop the service and restore the backup with its original paths and permissions.'
    ]) expect(html).toContain(copy)
    expect(html).not.toContain('手动备份与重装说明')
  })
})

// SSR does not run effects and `renderToStaticMarkup` stops at Suspense, so the
// lazy section screens need the streaming renderer: it waits for the real imports
// and lets a test fail when a section is replaced by an empty stand-in.
function renderPageStreamed(section: SettingsSectionId, environment: BusinessEnvironment = desktopEnvironment()): Promise<string> {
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

describe('settings search navigation', () => {
  afterEach(() => { vi.useRealTimers() })

  it('renders searchable targets without opening a tab, generating a pairing code or checking an engine', () => {
    expect(page('account')).toContain('id="settings-profile"')
    expect(page('connections')).toContain('data-slot="plugin-mcp"')
    expect(page('devices')).toContain('id="settings-pair"')
    expect(page('runtime')).toContain('id="settings-model-help"')
    expect(page('users', adminEnvironment())).toContain('ln-cloud-accounts')
    expect(page('users')).not.toContain('ln-cloud-accounts')
    expect(sidebar('邮箱 invite')).toContain('data-settings-section="users"')
    const member = renderToStaticMarkup(createElement(SettingsSidebar, {
      sections: visibleSettingsSections(), current: 'account', query: '邮箱 invite', onQuery() {}, onSelect() {}
    }))
    expect(member).toContain('没有匹配的设置')
    expect(member).not.toContain('data-settings-section="users"')
  })

  it.each([true, false])('centers the hit for 1600ms and clears it on early navigation (reduce: %s)', reduced => {
    vi.useFakeTimers()
    const target = {
      tabIndex: reduced ? 0 : -1, hasAttribute: () => false, removeAttribute: vi.fn(),
      classList: { add: vi.fn(), remove: vi.fn() }, scrollIntoView: vi.fn(), focus: vi.fn(), click: vi.fn()
    }
    const highlight = () => highlightSettingsTarget(target as unknown as HTMLElement, reduced)
    highlight()
    expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: reduced ? 'auto' : 'smooth' })
    expect(target.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(target.click).not.toHaveBeenCalled()
    expect(target.classList.add).toHaveBeenCalledWith('is-search-highlight')
    vi.advanceTimersByTime(1599)
    expect(target.classList.remove).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(target.classList.remove).toHaveBeenCalledWith('is-search-highlight')
    expect(target.removeAttribute).toHaveBeenCalledTimes(reduced ? 0 : 1)
    const leave = highlight()
    leave()
    expect(vi.getTimerCount()).toBe(0)
    expect(target.classList.remove).toHaveBeenCalledTimes(2)
  })
})

describe('settings page', () => {
  it('keeps local profiles on one page and only offers web tabs for available ports', () => {
    const local = page('account')
    expect(local).toContain('id="settings-profile"')
    expect(local).not.toContain('ln-account-tabs')
    const web = page('account', stub(['admin', 'shares']) as BusinessEnvironment)
    expect(web.match(/role="tab"/g)).toHaveLength(3)
    expect(web).toMatch(/<button(?=[^>]*role="tab")(?=[^>]*aria-selected="true")[^>]*>个人资料<\/button>/)
    expect(web).toContain('>账号与安全</button>')
    expect(web).toContain('>登录设备</button>')
    expect(web).toContain('id="settings-connection"')
    expect(web).toContain('<section id="settings-profile"')
    expect(web).not.toMatch(/<h2[^>]*>个人资料<\/h2>/)
    expect(web).not.toContain('settings-auth-account')
    const shared = page('account', stub(['admin']) as BusinessEnvironment)
    expect(shared.match(/role="tab"/g)).toHaveLength(4)
    expect(shared).toContain('>我的分享</button>')
    expect(h1(shared)).toBe(1)
  })

  it('draws one page title for devices and keeps the sidebar', () => {
    const html = page('devices')
    expect(h1(html)).toBe(1)
    expect(html).toContain('<h1 class="ln-settings-title">被控端</h1>')
    expect(html).toContain('aria-label="设置：被控端"')
    expect(html).toContain('aria-label="远程电脑"')
    // 桌面没有管理端口：导航里只有个人与本机与运行的 9 个分区。
    expect(html.match(/class="ln-settings-item/g)).toHaveLength(9)
  })
  it('draws one page title for every rebuilt section', () => {
    // 记忆/诊断/关于/插件与扩展等分区不再自带页头，页面统一画唯一 h1。
    for (const section of ['account', 'preferences', 'memory', 'diagnostics', 'about', 'workspace', 'runtime', 'connections', 'devices'] as const) {
      expect(h1(page(section))).toBe(1)
    }
    expect(page('preferences')).toContain('<h1 class="ln-settings-title">偏好设置</h1>')
    expect(page('preferences')).toContain('正在打开通知设置')
  })
  it('finds the merged notification and shortcut blocks under preferences', () => {
    // 侧栏搜索用旧词也能定位到偏好设置（中英文都是）。
    for (const query of ['通知', '快捷键', 'notification', 'shortcut']) {
      const nav = sidebar(query)
      expect(nav.match(/class="ln-settings-item/g)).toHaveLength(1)
      expect(nav).toContain('<span>偏好设置</span>')
    }
    const html = page('preferences')
    expect(html).toContain('class="ln-settings-list"')
    expect(html).toContain('class="ln-settings-body"')
    // 页面给正文的读屏名是「设置：{0}」，不是旧壳的「{0}设置」。
    expect(html).toContain('aria-label="设置：偏好设置"')
    // 两块都是偏好设置的子分区：自带 h2 标题与加载骨架，不再各自占一个导航条目。
    expect(html).toContain('id="settings-notifications"')
    expect(html).toContain('id="settings-shortcuts"')
    expect(html).toContain('正在打开通知设置')
    expect(html).toContain('正在打开快捷键设置')
    expect(html).not.toMatch(/class="(?:app-shell|business-shell|mobile-settings-workspace|settings-workbench)/)
    const source = readFileSync(new URL('./SettingsPage.tsx', import.meta.url), 'utf8')
    // 分区正文走同一张 sectionBody 分派表（case 装配），不再是页面里的内联 JSX。
    expect(source).toContain('const body = sectionBody(active, {')
    expect(source).not.toContain("case 'notifications'")
    expect(source).not.toContain("case 'shortcuts'")
    // 旧壳的设置路由已经退役；现行页面不再把整页交给它。
    expect(source).not.toMatch(/\b(?:BusinessApp|GeneralSettings|MobileSettingsLayout)\b/)
  })
  it('mounts the real notification and shortcut screens, not only the sidebar or source text', async () => {
    const preferences = await renderPageStreamed('preferences')
    // These strings exist inside the lazy production screens, not in their Suspense fallbacks.
    expect(preferences).toContain('正在读取提醒设置…')
    expect(preferences).toContain('此环境暂无快捷键')
  })
  it('keeps current Pi apart from minimalist optional external CLIs', () => {
    const runtime = page('runtime')
    const builtin = runtime.slice(runtime.indexOf('data-testid="runtime-builtin"'), runtime.indexOf('data-testid="runtime-external"'))
    expect(builtin).toContain('LOOM 自带 Pi · 开箱即用')
    expect(builtin).not.toMatch(/不内置该引擎|原生客户端|runtime-install-hint/)
    for (const entry of RUNTIMES) expect(runtime).toContain(`data-runtime="${entry.value}"`)
    expect(runtime).toContain('外部 Pi')
    expect(runtime).not.toContain('runtime-install-hint')
    expect(runtime.match(/data-testid="runtime-check-pi"/g)).toHaveLength(1)
  })
  it('opens installed skills by default and local imports only for an explicit engine', () => {
    const plugins = page('connections')
    for (const name of ['发现市场', '已安装与配置', '工具连接', '新建', '从本机导入', '技能 Skill', '规则 Rules', '钩子 Hooks', '已配 MCP']) expect(plugins).toContain(name)
    expect(plugins).toMatch(/data-slot="plugin-installed"[^>]*aria-pressed="true"/)
    expect(plugins).not.toContain('marketplace-search')
    expect(plugins).not.toContain('新建技能')
    expect(plugins).toContain('aria-label="技能总库"')
    expect(plugins).not.toContain('aria-label="MCP 连接管理"')
    const local = renderToStaticMarkup(createElement(ConnectionsSection, {
      environment: desktopEnvironment(), theme: 'day', initialRuntime: 'codex-cli', onChanged() {}, onDirtyChange() {}
    }))
    expect(local).toContain('aria-label="从本机导入"')
    expect(local).not.toContain('aria-label="技能总库"')
  })
  it('shows managed MCP location separately from its enabled state', () => {
    for (const executionLocation of ['host', 'node'] as const) {
      const html = renderToStaticMarkup(createElement(McpBadges, { connection: { serverId: 'demo', name: 'Demo', executionLocation, enabled: false } }))
      expect(html).toContain(executionLocation === 'host' ? '云端主机' : '本机与设备')
      expect(html).toContain('LOOM 托管')
      expect(html).toContain('已停用')
    }
    expect(renderToStaticMarkup(createElement(McpBadges, {}))).toBe('')
  })
  it('moves the workspace manager in', () => {
    const workspace = page('workspace')
    expect(workspace).toContain('默认运行目录')
    expect(workspace).toContain('已添加的目录')
    expect(workspace).toContain('新任务默认在这里开始，访问其他目录仍需授权。')
    expect(workspace).toContain('移除只取消收藏，不删除本机文件。')
    expect(workspace).not.toMatch(/AgentRun|原生 CLI|多根工作区|已登记项目/)
  })
  it('is never a dialog', () => {
    for (const section of ['account', 'preferences', 'workspace', 'runtime', 'connections', 'devices'] as const) expect(page(section)).not.toContain('ln-dialog')
  })
  it('shows nine sections on desktop and falls back from a users deep link', () => {
    const desktop = page('preferences')
    expect(desktop.match(/class="ln-settings-item/g)).toHaveLength(9)
    expect(desktop).not.toContain('多用户管理')
    const html = page('users')
    expect(h1(html)).toBe(1)
    expect(html).toContain('<h1 class="ln-settings-title">偏好设置</h1>')
    expect(html).toContain('aria-label="设置：偏好设置"')
    expect(html).not.toContain('多用户管理')
    expect(html.match(/class="ln-settings-item/g)).toHaveLength(9)
    // 落回是在 effect 里报告给宿主的（SSR 不跑 effect，这里断言接线存在）。
    const source = readFileSync(new URL('./SettingsPage.tsx', import.meta.url), 'utf8')
    expect(source).toContain('const active = availableSettingsSection(section, { admin: adminPort !== undefined })')
    expect(source).toContain('onSection(DEFAULT_SETTINGS_SECTION)')
  })
  it('does not expose admin navigation or a users deep link for a member or an unidentified owner', () => {
    for (const viewer of [{ role: 'member', userId: 'member' }, { role: 'owner', userId: ' ' }] as const) {
      const admin = { viewer }
      const html = page('users', new Proxy(desktopEnvironment(), {
        get: (target, key) => key === 'admin' ? admin : Reflect.get(target, key)
      }))
      expect(html).toContain('aria-label="设置：偏好设置"')
      expect(html).not.toContain('多用户管理')
      expect(html).not.toContain('发信邮箱')
      expect(html.match(/class="ln-settings-item/g)).toHaveLength(9)
    }
  })
  it('renders the admin console on its own page for an owner with an admin port', () => {
    const html = page('users', adminEnvironment())
    expect(h1(html)).toBe(1)
    expect(html).toContain('<h1 class="ln-settings-title">多用户管理</h1>')
    expect(html).toContain('aria-label="设置：多用户管理"')
    expect(html.match(/class="ln-settings-item/g)).toHaveLength(10)
    // 管理台自己的分区标题从 h2 起：页面只有一个 h1。
    for (const label of ['允许成员登录', '成员', '邀请链接', '发信邮箱', '审计日志']) expect(html).toContain(label)
    expect(html).not.toContain('实例管理台')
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

describe('direct settings navigation', () => {
  let host: HTMLElement
  let root: Root
  const hit = (id: string) => host.querySelector<HTMLButtonElement>(`[data-slot="settings-search-hits"] [data-settings-hit="${id}"]`)
  const input = () => host.querySelector<HTMLInputElement>('.ln-settings-search input')!
  async function mount(environment: BusinessEnvironment) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    function Page() {
      const [section, setSection] = useState<SettingsSectionId>('devices')
      return <SettingsPage section={section} onSection={setSection} environment={environment} agents={[]} theme="day"
        onTheme={() => {}} onManageAssistants={() => {}} onStartWorkspace={() => {}} onChanged={() => {}}/>
    }
    await act(async () => root.render(<Page/>))
  }
  const typeQuery = (value: string) => act(async () => {
    const field = input()
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const press = (key: string) => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps filtered sections, navigates hits by keyboard and switches device tabs without generating a code', async () => {
    const environment = devicesEnvironment()
    await mount(environment)
    await typeQuery('审计')
    expect(host.querySelector('[data-slot="settings-search-hits"]')).toBeNull()
    await typeQuery('设备')
    const list = host.querySelector('[data-slot="settings-search-hits"]')!
    expect(list.previousElementSibling?.className).toBe('ln-settings-search')
    expect(host.querySelector('[data-settings-section="devices"]')).not.toBeNull()
    const buttons = list.querySelectorAll('button')
    expect(buttons.length).toBeGreaterThan(1)
    await press('ArrowUp')
    expect(document.activeElement).toBe(buttons[buttons.length - 1])
    await press('ArrowDown')
    expect(document.activeElement).toBe(input())
    await typeQuery('登录会话')
    expect(hit('sessions')?.querySelector('small')?.textContent).toBe('被控端')
    await press('ArrowDown')
    expect(document.activeElement).toBe(hit('sessions'))
    await press('Enter')
    expect(host.querySelector('.ln-paired-devices')).not.toBeNull()
    await vi.waitFor(() => expect(host.querySelector('#settings-sessions.is-search-highlight')).not.toBeNull())
    await typeQuery('peidui')
    await act(async () => hit('pair')!.click())
    await vi.waitFor(() => expect(host.querySelector('#settings-pair.is-search-highlight')).not.toBeNull())
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(input().value).toBe('')
  })

  it('enters an owner subtab from the phone drawer only on an explicit hit', async () => {
    vi.spyOn(window, 'matchMedia').mockImplementation(media => ({
      media, matches: media === '(max-width:760px)', onchange: null, addListener() {}, removeListener() {},
      addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true
    }))
    const invites = vi.fn(async () => [])
    const environment = { ...devicesEnvironment(), admin: { viewer: { role: 'owner', userId: 'owner' }, invites } } as BusinessEnvironment
    await mount(environment)
    const panel = host.querySelector<HTMLElement>('[data-settings-panel]')!
    await act(async () => host.querySelector<HTMLButtonElement>('.ln-settings-toggle')!.click())
    await typeQuery('invite')
    expect(panel.hidden).toBe(false)
    expect(hit('invite')?.textContent).toContain('邀请链接')
    expect(invites).not.toHaveBeenCalled()
    await act(async () => hit('invite')!.click())
    expect(panel.hidden).toBe(true)
    expect(host.querySelector('h1')?.textContent).toBe('多用户管理')
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('邀请链接')
    expect(invites).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector('.ln-admin-invites.is-search-highlight')))
  })
})

describe('paired login devices', () => {
  it('opens remote computers first and defers the login list to its own tab', () => {
    const html = renderPage('devices', devicesEnvironment())
    expect(html).toContain('aria-label="远程电脑"')
    expect(html).toContain('aria-pressed="true">远程电脑</button>')
    expect(html).toContain('aria-pressed="false">登录会话</button>')
    expect(html).not.toContain('aria-label="登录设备"')
    expect(html).not.toContain('正在读取登录设备')
    expect(html).not.toContain('配对码')
    expect(h1(html)).toBe(1)
  })
  it('omits the session switch when the host has no login device API', () => {
    const html = page('devices')
    expect(html).not.toContain('aria-label="登录设备"')
    expect(html).not.toContain('>登录会话</button>')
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
  it('remounts the scrolling body per section without resetting the sidebar or same-section retries', () => {
    const source = readFileSync(new URL('./SettingsPage.tsx', import.meta.url), 'utf8')
    expect(source).toContain('<main key={active} className="ln-settings-body"')
    expect(source.indexOf('<SettingsSidebar')).toBeLessThan(source.indexOf('<main key={active} className="ln-settings-body"'))
    // 同分区重试只重挂错误边界，正文滚动容器保持原样。
    expect(source).toContain('<SectionErrorBoundary key={`${active}:${retryEpoch}`}')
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
