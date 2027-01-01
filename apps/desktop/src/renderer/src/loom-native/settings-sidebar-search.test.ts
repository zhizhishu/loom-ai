import { describe, expect, it } from 'vitest'
import { SETTINGS_GROUP_LABELS, SETTINGS_GROUP_TITLES, visibleSettingsSections, type SettingsSectionId } from './settings-sections'
import { settingsItemVisible, settingsSearchAnchor } from './settings-sidebar-search'

const matches = (query: string, admin = false) => visibleSettingsSections({ admin }).filter(row => settingsItemVisible({
  query, section: row.id, groupTitle: SETTINGS_GROUP_TITLES[row.group], groupLabel: SETTINGS_GROUP_LABELS[row.group],
  itemTitle: row.title, label: row.title, keywords: row.keywords
})).map(row => row.id)

describe('settings search', () => {
  it('matches every term across fields, independent of whitespace, width, case and order', () => {
    expect(matches('  ＡＶＡＴＡＲ\t资料 ')).toEqual(['account'])
    expect(matches('模型 Machine CLAUDE')).toEqual(['runtime'])
    expect(matches('技能 插件 Skill')).toEqual(['connections'])
    expect(matches('配对 NODE 电脑')).toEqual(['devices'])
    expect(matches('备份 log')).toEqual(['diagnostics'])
    expect(matches('模型 头像')).toEqual([])
    expect(matches('  ')).toEqual(visibleSettingsSections().map(row => row.id))
  })

  it.each([
    ['mcp', 'mcp'], ['工具连接', 'mcp'], ['skill', 'skill'], ['Rules', 'rule'], ['Hook', 'hook'],
    ['插件市场', 'market'], ['发现市场', 'market'], ['已安装与配置', 'installed'], ['导入', 'import'], ['新建', 'create']
  ])('makes the plugin control for %s both discoverable and addressable', (query, slot) => {
    expect(matches(query)).toContain('connections')
    expect(settingsSearchAnchor('connections', query)).toBe(`[data-slot="plugin-${slot}"]`)
  })

  it('restricts member, invite, mail and audit targets to the owner section', () => {
    for (const [index, query] of ['member 成员', '邀请 invite', 'mail 邮箱', '审计 audit'].entries()) {
      expect(matches(query)).toEqual([])
      expect(matches(query, true)).toEqual(['users'])
      expect(settingsSearchAnchor('users', query)).toContain(`:nth-child(${index + 1})`)
    }
  })

  const targets: [SettingsSectionId, string, string][] = [
    ['preferences', '键盘 shortcut', '#settings-shortcuts'], ['preferences', '通知', '#settings-notifications'],
    ['preferences', '发送 enter', '[data-slot="composer-send-preference"]'], ['account', '头像 avatar', '#settings-profile'],
    ['diagnostics', 'backup 诊断', '#settings-data-backup'], ['diagnostics', '日志', '#diagnostics-summary'],
    ['runtime', 'model 模型', '#settings-model, #settings-model-help'], ['runtime', 'Pi', '#settings-pi'],
    ['runtime', '引擎 Codex', '[data-runtime="codex-cli"]'], ['runtime', 'Claude', '[data-runtime="claude-code-cli"]'],
    ['connections', '插件 ＭＣＰ', '[data-slot="plugin-mcp"]'], ['connections', '技能', '[data-slot="plugin-skill"]'],
    ['devices', '设备 pair', '#settings-pair'], ['devices', '登录设备', '#settings-sessions'],
    ['devices', 'node', '#settings-computers'], ['workspace', '默认目录', '.ln-workspace-choice']
  ]
  it.each(targets)('locates %s / %s without invoking the control', (section, query, target) => {
    expect(settingsSearchAnchor(section, query)).toBe(target)
  })
  it('never uses arbitrary input as a selector or targets another section', () => {
    expect(settingsSearchAnchor('runtime', '  ')).toBeNull()
    expect(settingsSearchAnchor('account', 'mcp')).toBeNull()
    expect(settingsSearchAnchor('preferences', '[role="tab"]')).toBeNull()
  })
})
