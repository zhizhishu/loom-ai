import { describe, expect, it } from 'vitest'
import {
  availableSettingsSection,
  DEFAULT_SETTINGS_SECTION,
  SETTINGS_GROUPS,
  SETTINGS_GROUP_LABELS,
  SETTINGS_GROUP_TITLES,
  SETTINGS_SECTIONS,
  readSettingsSectionLink,
  resolveSettingsSection,
  settingsSectionHref,
  visibleSettingsSections,
  type SettingsSectionGroup
} from './settings-sections'
import { preferenceAnchor, settingsItemVisible } from './settings-sidebar-search'
import { ICON_NAMES } from './icons'

const visible = (query: string) => SETTINGS_SECTIONS.filter(section => settingsItemVisible({
  query, groupTitle: SETTINGS_GROUP_TITLES[section.group], groupLabel: SETTINGS_GROUP_LABELS[section.group],
  itemTitle: section.title, label: section.title, keywords: section.keywords, section: section.id
})).map(section => section.id)

const idsIn = (group: SettingsSectionGroup) => SETTINGS_SECTIONS.filter(row => row.group === group).map(row => row.id)

describe('settings sections table', () => {
  it('has 1 admin, 5 personal and 4 machine sections in sidebar order', () => {
    expect(SETTINGS_SECTIONS).toHaveLength(10)
    expect(SETTINGS_GROUPS).toEqual(['admin', 'personal', 'machine'])
    expect(idsIn('admin')).toEqual(['users'])
    expect(idsIn('personal')).toEqual(['account', 'preferences', 'memory', 'diagnostics', 'about'])
    expect(idsIn('machine')).toEqual(['runtime', 'connections', 'workspace', 'devices'])
  })
  it('hides the admin group unless an admin port is available', () => {
    const desktop = ['account', 'preferences', 'memory', 'diagnostics', 'about', 'runtime', 'connections', 'workspace', 'devices']
    expect(visibleSettingsSections().map(row => row.id)).toEqual(desktop)
    expect(visibleSettingsSections({ admin: false }).map(row => row.id)).toEqual(desktop)
    expect(visibleSettingsSections({ admin: true }).map(row => row.id)).toEqual(['users', ...desktop])
    expect(visibleSettingsSections({ admin: true })).toHaveLength(10)
  })
  it('lands a users section on the default page when no admin port is available', () => {
    expect(availableSettingsSection('users')).toBe(DEFAULT_SETTINGS_SECTION)
    expect(availableSettingsSection('users', { admin: false })).toBe('preferences')
    expect(availableSettingsSection('users', { admin: true })).toBe('users')
    // 其它分区不受部署影响。
    expect(availableSettingsSection('preferences', { admin: true })).toBe('preferences')
    expect(availableSettingsSection('devices', { admin: false })).toBe('devices')
  })
  it('names the admin, device and plugin sections without changing their ids', () => {
    expect(SETTINGS_SECTIONS.find(row => row.id === 'users')?.title).toBe('多用户管理')
    expect(SETTINGS_SECTIONS.find(row => row.id === 'devices')?.title).toBe('被控端')
    expect(SETTINGS_SECTIONS.find(row => row.id === 'connections')?.title).toBe('插件与扩展')
    for (const row of SETTINGS_SECTIONS) { expect(row.title).not.toBe(''); expect(ICON_NAMES).toContain(row.icon) }
    // 每个分区一个不同的图标：管理区不能和别的行共用一个记号。
    expect(new Set(SETTINGS_SECTIONS.map(row => row.icon)).size).toBe(SETTINGS_SECTIONS.length)
    // 2026-11-25: 五个重建的分区不再自带页头，页面统一为每个分区画一个 h1。
    expect(SETTINGS_SECTIONS.filter(row => 'selfTitled' in row)).toEqual([])
  })
  it('resolves stored and legacy ids, with notifications and shortcuts merged into preferences', () => {
    expect(resolveSettingsSection(null)).toBe('preferences')
    expect(resolveSettingsSection('nope')).toBe('preferences')
    expect(resolveSettingsSection('devices')).toBe('devices')
    expect(resolveSettingsSection('notifications')).toBe('preferences')
    expect(resolveSettingsSection('shortcuts')).toBe('preferences')
    const legacy = { general: 'workspace', nodes: 'devices', mcp: 'connections', skills: 'connections', toolbox: 'connections', appearance: 'preferences', monitoring: 'diagnostics' } as const
    for (const [from, to] of Object.entries(legacy)) expect(resolveSettingsSection(from)).toBe(to)
  })
  it('filters the sidebar by title, group label and keywords', () => {
    for (const term of ['设备', '登录会话', '远程电脑', '被控端']) expect(visible(term)).toEqual(['devices'])
    expect(visible('电脑与引擎')).toEqual(['runtime', 'connections', 'workspace', 'devices'])
    for (const keyword of ['外部工具', '插件与扩展', '插件', '市场', '扩展', 'plugin', 'marketplace']) {
      expect(visible(keyword)).toContain('connections')
    }
    expect(visible('mcp')).toContain('connections')
    for (const term of ['用户与权限', '多用户', '多用户管理']) expect(visible(term)).toEqual(['users'])
    expect(visible('管理')).toEqual(['users'])
    expect(visible('Admin')).toEqual(['users'])
    // 通知与快捷键并进偏好设置后，旧词仍然定位到同一页（中英文都要能找到）。
    for (const query of ['通知', '快捷键', 'notification', 'shortcut']) expect(visible(query)).toEqual(['preferences'])
    for (const [query, target] of [['通知', '#settings-notifications'], ['keyboard', '#settings-shortcuts'],
      ['主题', '#settings-appearance'], ['语言', '#settings-language'], ['回车发送', '[data-slot="composer-send-preference"]']]) {
      expect(visible(query)).toContain('preferences')
      expect(preferenceAnchor(query)).toBe(target)
    }
    expect(preferenceAnchor('mcp')).toBeNull()
    expect(visible('zzzz')).toEqual([])
  })
})

describe('settings address-bar links', () => {
  it('opens each of the ten current sections from a link', () => {
    for (const section of SETTINGS_SECTIONS) expect(readSettingsSectionLink(`?section=${section.id}`)).toBe(section.id)
  })
  it('reads back the link it writes, so a refresh keeps the section', () => {
    for (const section of SETTINGS_SECTIONS) expect(readSettingsSectionLink(settingsSectionHref(section.id))).toBe(section.id)
    expect(settingsSectionHref('users')).toBe('?section=users')
    expect(readSettingsSectionLink('?section=plugins')).toBe('connections')
    expect(settingsSectionHref('connections')).toBe('?section=connections')
    expect(readSettingsSectionLink(settingsSectionHref(null))).toBeNull()
  })
  it('sends the retired notifications and shortcuts links to preferences', () => {
    expect(readSettingsSectionLink('?section=notifications')).toBe('preferences')
    expect(readSettingsSectionLink('?section=shortcuts')).toBe('preferences')
  })
  it('falls back to preferences for an unknown name and defaults an empty selection', () => {
    expect(readSettingsSectionLink('?section=not-a-section')).toBe('preferences')
    expect(readSettingsSectionLink('?section=')).toBe('preferences')
  })
  it('refuses duplicates, extra keys and encoded delimiters instead of picking one', () => {
    expect(readSettingsSectionLink('')).toBeNull()
    expect(readSettingsSectionLink('?section')).toBeNull()
    expect(readSettingsSectionLink('?thread=1')).toBeNull()
    expect(readSettingsSectionLink('?section=account&section=devices')).toBeNull()
    expect(readSettingsSectionLink('?section=account&token=secret')).toBeNull()
    expect(readSettingsSectionLink('?token=secret&section=account')).toBeNull()
    expect(readSettingsSectionLink('?section=%2F')).toBeNull()
    expect(readSettingsSectionLink('?section=a%26b')).toBeNull()
    expect(readSettingsSectionLink('?section=account+1')).toBeNull()
  })
  it('writes and clears the section query', () => {
    expect(settingsSectionHref('account')).toBe('?section=account')
    expect(settingsSectionHref(null)).toBe('')
  })
})
