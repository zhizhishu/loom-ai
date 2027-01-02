import { describe, expect, it } from 'vitest'
import { SETTINGS_GROUP_LABELS, SETTINGS_GROUP_TITLES, visibleSettingsSections, type SettingsSectionId } from './settings-sections'
import { SETTINGS_SEARCH_ITEMS, SETTINGS_SEARCH_TABS, settingsItemVisible, settingsSearchAnchor, settingsSearchHits } from './settings-sidebar-search'

const matches = (query: string, admin = false) => visibleSettingsSections({ admin }).filter(row => settingsItemVisible({
  query, section: row.id, groupTitle: SETTINGS_GROUP_TITLES[row.group], groupLabel: SETTINGS_GROUP_LABELS[row.group],
  itemTitle: row.title, label: row.title, keywords: row.keywords
})).map(row => row.id)

describe('direct settings hits', () => {
  it('indexes every section, using stable unique ids, bilingual copy and fixed destinations', () => {
    const sections = visibleSettingsSections({ admin: true })
    expect(new Set(SETTINGS_SEARCH_ITEMS.map(hit => hit.sectionId))).toEqual(new Set(sections.map(section => section.id)))
    expect(new Set(SETTINGS_SEARCH_ITEMS.map(hit => hit.id)).size).toBe(SETTINGS_SEARCH_ITEMS.length)
    for (const hit of SETTINGS_SEARCH_ITEMS) {
      expect([hit.labelZh, hit.labelEn, hit.hintZh, hit.hintEn, hit.selector, ...hit.keywords].every(Boolean)).toBe(true)
      if (hit.tab) expect(SETTINGS_SEARCH_TABS[hit.tab]).toBeTruthy()
    }
  })

  it.each([
    ['moxing', 'model'], ['ＭＸ', 'model'], ['AI model', 'model'], ['shense', 'theme'], ['Dark mode', 'theme'],
    ['动效', 'motion'], ['kuaijiejian', 'shortcuts'], ['kjj', 'shortcuts'], ['Profile avatar', 'profile'],
    ['plugin marketplace', 'plugin-market'], ['插件 MCP', 'plugin-mcp'], ['installed plugins', 'plugin-installed'],
    ['登录会话', 'sessions'], ['配对码', 'pair'], ['node', 'nodes'], ['default folder', 'default-root'],
    ['通知 审批', 'approvalHeadsUpEnabled'], ['network access', 'network'], ['git push', 'git-push']
  ])('ranks %s by the individual destination, not just the section', (query, id) => {
    const [hit] = settingsSearchHits(query)
    expect(hit?.id).toBe(id)
    expect(matches(query)).toContain(hit.sectionId)
  })

  it('keeps item matches coherent and owner-only tabs out of member results', () => {
    for (const query of [' ', '模型 头像', '主题 快捷键', '[data-slot="plugin-market"]', 'invite', '审计', 'SMTP']) {
      expect(settingsSearchHits(query)).toEqual([])
    }
    const sections = visibleSettingsSections({ admin: true })
    for (const [query, tab] of [['成员', 'members'], ['邀请', 'invite'], ['SMTP', 'mail'], ['audit log', 'audit']]) {
      expect(settingsSearchHits(query, sections)[0]).toMatchObject({ sectionId: 'users', tab })
    }
    expect(settingsSearchHits('规则')[0]).toMatchObject({ selector: '[data-slot="plugin-rule"]', tab: 'rule' })
    expect(settingsSearchHits('peidui')[0]).toMatchObject({ selector: '#settings-pair', tab: 'computers' })
  })
})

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
