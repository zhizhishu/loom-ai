// 设置搜索只读分区表和固定别名。不从用户输入构造选择器，也不加载任何分区数据。
import type { SettingsSectionId } from './settings-sections'

// AdminConsole 的四个标签始终挂载；只定位标签，不代替用户切换（切换会读取数据）。
const adminTab = (index: number) => `.ln-cloud-accounts [role="tablist"] > [role="tab"]:nth-child(${index})`

// 别名与落点放在一起。具体控件排在泛称前，例如「插件 MCP」应指向 MCP 而不是技能。
const anchors: Record<SettingsSectionId, readonly [string, string][]> = {
  users: [
    ['invite 邀请', adminTab(2)], ['mail 邮箱 邮件 发信', adminTab(3)], ['audit 审计', adminTab(4)],
    ['login 登录', '.ln-cloud-accounts .ln-admin-hero'], ['owner member permission admin role 成员 权限 多用户', adminTab(1)]
  ],
  account: [
    ['avatar 头像 资料 profile display name 显示名', '#settings-profile'],
    ['connection 连接', '#settings-connection'], ['logout signout 退出', '#settings-signout']
  ],
  preferences: [
    ['notification notify 通知 提醒', '#settings-notifications'],
    ['shortcut keyboard 快捷键 键盘 按键 组合键', '#settings-shortcuts'],
    ['language english 语言 中文', '#settings-language'], ['theme appearance 外观 主题 浅色 深色', '#settings-appearance'],
    ['enter send 回车 发送 回车发送', '[data-slot="composer-send-preference"]'],
    ['window 窗口', '#settings-window'], ['权限', '#settings-owner-permissions']
  ],
  memory: [['memory 记忆 建议 待确认', '.ln-memory-library']],
  diagnostics: [
    ['backup 备份 重装', '#settings-data-backup'], ['diagnostic log export 诊断 日志 导出', '#diagnostics-summary']
  ],
  about: [['automatic 自动检查', '#about-automatic-check'], ['version update 版本 更新', '.about-identity']],
  runtime: [
    ['claude', '[data-runtime="claude-code-cli"]'], ['codex', '[data-runtime="codex-cli"]'],
    ['dsh deepseek', '[data-runtime="deepseek-harness"]'], ['pi', '#settings-pi'],
    ['model 模型', '#settings-model, #settings-model-help'], ['engine 引擎 安装 检查', '#settings-engines']
  ],
  connections: [
    ['import 导入 从本机导入', '[data-slot="plugin-import"]'],
    ['market marketplace 市场 插件市场 发现市场', '[data-slot="plugin-market"]'],
    ['mcp connection 连接 工具连接 已配', '[data-slot="plugin-mcp"]'],
    ['rule rules 规则', '[data-slot="plugin-rule"]'], ['hook hooks 钩子', '[data-slot="plugin-hook"]'],
    ['skill skills 技能', '[data-slot="plugin-skill"]'], ['create 新建', '[data-slot="plugin-create"]'],
    ['installed 已安装与配置 配置 plugin tool 插件 扩展 工具', '[data-slot="plugin-installed"]']
  ],
  workspace: [
    ['default root 默认 根', '.ln-workspace-choice'], ['project directory folder 项目 目录 工作区 收藏', '.ln-workspace-registered']
  ],
  devices: [
    ['session 登录会话 登录设备', '#settings-sessions'], ['pair 配对', '#settings-pair'],
    ['node device computer remote 节点 设备 电脑 被控端', '#settings-computers']
  ]
}

export const SETTINGS_SECTION_KEYWORDS: Partial<Record<SettingsSectionId, readonly string[]>> = Object.fromEntries(
  Object.entries(anchors).map(([id, rows]) => [id, rows.flatMap(([words]) => words.split(' '))])
)

const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase()

/** Used only after the leave guard accepts a navigation, never while typing. */
export function settingsSearchAnchor(section: SettingsSectionId, query: string): string | null {
  const text = normalize(query)
  return anchors[section].find(([words]) => words.split(' ').some(word => text.includes(word)))?.[1] ?? null
}

export function preferenceAnchor(query: string): string | null {
  return settingsSearchAnchor('preferences', query)
}

type SettingsItemSearchFields = {
  query: string
  groupTitle: string
  groupLabel: string
  itemTitle: string
  label: string
  keywords?: string
  section?: SettingsSectionId
}

/** 侧栏和全局搜索共享同一套多词匹配；调用方先按角色限定可见分区。 */
export function settingsItemVisible({ query, groupTitle, groupLabel, itemTitle, label, keywords, section }: SettingsItemSearchFields): boolean {
  const terms = normalize(query).split(/\s+/).filter(Boolean)
  if (!terms.length) return true
  const aliases = section ? SETTINGS_SECTION_KEYWORDS[section] ?? [] : []
  const text = normalize([groupTitle, groupLabel, itemTitle, label, keywords, ...aliases].join(' '))
  return terms.every(term => text.includes(term))
}

export const SETTINGS_SEARCH_EMPTY = '没有匹配的设置'
