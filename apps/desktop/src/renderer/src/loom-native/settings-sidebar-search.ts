import { SETTINGS_GROUP_LABELS, SETTINGS_GROUP_TITLES, settingsSectionDef, visibleSettingsSections, type SettingsSectionDef, type SettingsSectionId } from './settings-sections'

// Only navigation controls can be activated by a direct hit. In particular, pairing,
// creating, signing out, checking an engine and changing a preference are NOT tabs.
const adminTab = (n: number) => `.ln-cloud-accounts .ln-admin-tabs > [role="tab"]:nth-child(${n})`
const accountTab = (n: number) => `.ln-account-tabs [role="tablist"] > [role="tab"]:nth-child(${n})`
export const SETTINGS_SEARCH_TABS = {
  members: adminTab(1), invite: adminTab(2), mail: adminTab(3), audit: adminTab(4),
  profile: accountTab(1), security: accountTab(2), logins: accountTab(3), shares: accountTab(4),
  computers: '.ln-device-tabs > button:first-child', sessions: '#settings-sessions',
  market: '[data-slot="plugin-market"]', installed: '[data-slot="plugin-installed"]', mcp: '[data-slot="plugin-mcp"]',
  skill: '[data-slot="plugin-skill"]', rule: '[data-slot="plugin-rule"]', hook: '[data-slot="plugin-hook"]',
  import: '[data-slot="plugin-import"]'
}
export type SettingsSearchItem = {
  id: string
  sectionId: SettingsSectionId
  labelZh: string
  labelEn: string
  hintZh: string
  hintEn: string
  selector: string
  tab?: keyof typeof SETTINGS_SEARCH_TABS
  keywords: readonly string[]
}

const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase()
const termsOf = (text: string) => normalize(text).split(/\s+/).filter(Boolean)
function item(sectionId: SettingsSectionId, id: string, labelZh: string, labelEn: string, hintZh: string, hintEn: string,
  selector: string, aliases: string, tab?: SettingsSearchItem['tab']): SettingsSearchItem {
  return { id, sectionId, labelZh, labelEn, hintZh, hintEn, selector, tab, keywords: termsOf(aliases) }
}
const permissionRow = (n: number) => `[aria-labelledby="settings-owner-permissions"] [data-settings-rows] > .ln-settings-row:nth-child(${n})`
const notification = (key: string, labelZh: string, labelEn: string, aliases: string) =>
  item('preferences', key, labelZh, labelEn, '应用内提醒', 'In-app notifications', `[data-notification-preference="${key}"]`, `通知 提醒 notification ${aliases}`)
const plugin = (tab: 'market' | 'installed' | 'mcp' | 'skill' | 'rule' | 'hook' | 'import', labelZh: string, labelEn: string, hintZh: string, hintEn: string, aliases: string) =>
  item('connections', `plugin-${tab}`, labelZh, labelEn, hintZh, hintEn, SETTINGS_SEARCH_TABS[tab], aliases, tab)

// Curated pinyin and initials keep this index cheap even in the global quick opener.
// No settings values, remote lists, translations or selectors come from the query.
export const SETTINGS_SEARCH_ITEMS: readonly SettingsSearchItem[] = [
  item('preferences', 'language', '界面语言', 'Interface language', '跟随系统、简体中文或英文', 'System, Chinese or English', '#settings-language', 'language english 中文 英文 语言 yuyan yy 通用 general 偏好 preferences'),
  item('preferences', 'theme', '外观主题', 'Color theme', '浅色或深色', 'Light or dark mode', '#settings-appearance', 'theme appearance light day dark night 外观 主题 浅色 深色 暗色 夜间 黑暗模式 深色模式 waiguan zhuti shense qianse ss zt'),
  item('preferences', 'motion', '界面动效', 'Interface motion', '查看减少动态效果的状态', 'Check reduced motion', '#settings-motion', '动效 动画 减少动态效果 过渡 reduce motion animation dongxiao donghua dx'),
  item('preferences', 'send', '回车发送', 'Enter to send', '输入框的换行与发送方式', 'Composer send and line breaks', '[data-slot="composer-send-preference"]', 'enter send 回车 发送 换行 回车发送 huiche fasong hcfs'),
  item('preferences', 'window', '窗口关闭行为', 'Close window', '退出或最小化到托盘', 'Quit or minimize to tray', '#settings-window', 'window 窗口 托盘 最小化 关闭 chuangkou ck'),
  item('preferences', 'permissions', '操作权限', 'Owner permissions', '允许、询问或拒绝', 'Allow, ask or deny', '#settings-owner-permissions', '权限 permission owner quanxian qx'),
  item('preferences', 'computer-use', '电脑操作', 'Computer use', '控制电脑的权限', 'Allow screen control', permissionRow(1), '电脑操作 控制 dian naocaozuo diannaocaozuo dncz'),
  item('preferences', 'dependencies', '依赖安装', 'Install dependencies', '安装软件包的权限', 'Package installation', permissionRow(2), '依赖安装 依赖 dependency package yilaianzhuang ylaz'),
  item('preferences', 'write-outside', '写出工作区', 'Write outside project', '限制目录外写入', 'Limit writes outside the project', permissionRow(3), '写出工作区 越界 写入 xiechugongzuoqu xcgzq'),
  item('preferences', 'network', '联网权限', 'Network access', '允许访问网络', 'Allow internet access', permissionRow(4), '联网 网络 internet lianwang wangluo lw'),
  item('preferences', 'git-push', 'Git 推送', 'Git push', '向远端推送的权限', 'Allow pushing commits', permissionRow(5), 'git push 推送 tuisong ts'),
  item('preferences', 'shortcuts', '键盘快捷键', 'Keyboard shortcuts', '查看按键、组合键与恢复默认', 'Key bindings and reset', '#settings-shortcuts', 'shortcut hotkey keyboard 快捷键 键盘 按键 组合键 恢复默认 kuaijiejian jianpan kjj'),
  item('preferences', 'quick-ask', '快问快捷键', 'Quick Ask shortcut', '全局快问与悬浮入口', 'Global shortcut and floating entry', '#settings-quick-ask', '快问 悬浮 quickask kuaiwen kw'),
  item('preferences', 'shortcut-search', '查找快捷键', 'Find shortcut', '查找当前内容', 'Find in current content', '[data-command="find"], #shortcut-unavailable', '查找 查找快捷键 ctrl+f cmd+f chazhao cz'),
  item('preferences', 'shortcut-send', '发送消息快捷键', 'Send shortcut', 'Enter 或 Ctrl / Cmd + Enter', 'Choose the send key', '#shortcut-send-mode, #shortcut-unavailable', '发送快捷键 ctrl+enter cmd+enter fasongkuaijiejian fskjj'),
  item('preferences', 'notifications', '通知与提醒', 'Notifications', '按场景选择提醒', 'Choose which events notify you', '#settings-notifications', 'notification notify 通知 提醒 消息提醒 tongzhi tixing tz tx'),
  notification('headsUpEnabled', '应用内提醒', 'In-app alerts', '总开关 heads-up alerts yingyongneitixing yyntx'),
  notification('approvalHeadsUpEnabled', '待审批提醒', 'Approval requests', '审批 approval shenpi sp'),
  notification('userMentionHeadsUpEnabled', '提到你', 'Mentions', '提及 @ mention tidaoni tdn'),
  notification('turnCompletedHeadsUpEnabled', '本轮完成提醒', 'Turn completed', '完成 complete wancheng wc'),
  notification('turnIncompleteHeadsUpEnabled', '执行未完成', 'Incomplete turn', '未完成 incomplete weiwancheng wwc'),
  notification('singleChatHeadsUpEnabled', '单聊回复', 'Direct replies', '私聊 单聊 dm danliao dl'),
  notification('missionNeedsYouHeadsUpEnabled', '使命需要你', 'Mission needs you', '使命需要你 needs shim ing shimingxuyaoni smxyn'),
  notification('missionStatusHeadsUpEnabled', '使命状态变更', 'Mission status', '使命 状态 shiming sm'),
  notification('taskStatusHeadsUpEnabled', '任务状态变更', 'Task status', '任务 状态 renwu rw'),
  item('preferences', 'push', '浏览器推送', 'Browser push', '推送订阅与密钥', 'Subscriptions and push keys', '#settings-push', '推送 浏览器 订阅 通知 webpush vapid liulanqituisong llqts'),
  item('preferences', 'bark', 'Bark 推送', 'Bark push', '服务器地址与密钥', 'Server URL and key', '#notification-push-bark-server', 'bark 通知 推送 tuisong ts'),

  item('account', 'profile', '头像与显示名', 'Avatar and display name', '编辑个人资料', 'Edit your profile', '#settings-profile', 'avatar 头像 资料 profile 显示名 昵称 touxiang tx ziliao zl xianshiming xsm', 'profile'),
  item('account', 'connection', '当前连接状态', 'Current connection', '刷新当前连接', 'Refresh connection', '#settings-connection', '连接 connection 刷新 refresh lianjie lj', 'profile'),
  item('account', 'signout', '退出当前连接', 'Sign out', '保留本机文件', 'Keep local files', '#settings-signout', 'logout signout 退出 退出登录 tuichu tc', 'profile'),
  item('account', 'security', '账号与安全', 'Account security', '密码与账号数据', 'Password and account data', '#settings-auth-account', '安全 密码 password security anquan mima aq mm', 'security'),
  item('account', 'logins', '账号登录记录', 'Account logins', '查看或撤销登录', 'Review active sign-ins', '#settings-auth-devices', '登录记录 login signin denglujl denglujilu dljl', 'logins'),
  item('account', 'shares', '我的分享', 'My shares', '查看或停止分享链接', 'Review or stop sharing links', '.ln-my-shares', '分享 share fenxiang fx', 'shares'),
  item('memory', 'memory', '记忆条目', 'Memory library', '查看建议与待确认记忆', 'Review pending suggestions', '.ln-memory-library', 'memory 记忆 建议 待确认 jiyi jy'),
  item('diagnostics', 'backup', '手动备份与重装说明', 'Backup and reinstall', '数据备份与恢复', 'Back up and restore data', '#settings-data-backup', 'backup 备份 重装 还原 beifen chongzhuang bf'),
  item('diagnostics', 'diagnostics', '诊断日志与导出', 'Diagnostics and logs', '检测服务与导出诊断包', 'Check services and export diagnostic data', '#diagnostics-summary', 'diagnostic log export 诊断 日志 导出 zhenduan rizhi zd rz'),
  item('diagnostics', 'checks', '检查结果', 'Check results', '数据库和数据目录', 'Database and data directory', '#diagnostics-results', '检查结果 数据库 数据目录 database jianchajieguo jcjg'),
  item('about', 'automatic', '自动检查更新', 'Automatic updates', '更新检查频率', 'Automatic update checks', '#about-automatic-check', 'automatic auto 自动检查 zidongjiancha zdjc'),
  item('about', 'version', '版本与更新', 'Version and updates', '当前版本与检查更新', 'Installed version and update checks', '[data-installed-version], .about-identity', 'version update 版本 更新 关于 about banben gengxin bb gx'),

  item('runtime', 'model', 'AI 模型', 'AI model', '选择当前助手的模型', 'Choose the current assistant’s model', '#settings-model, #settings-model-help', 'model 模型 大模型 模型选择 moxing mx llm'),
  item('runtime', 'thinking', '思考档位', 'Reasoning effort', '调整模型的思考强度', 'Adjust model thinking level', '[data-testid="settings-thinking"]', '思考 推理 reasoning thinking sikao tuili sk'),
  item('runtime', 'claude', 'Claude Code', 'Claude Code', '查看 Claude 引擎连接', 'Claude engine connection', '[data-runtime="claude-code-cli"]', 'claude anthropic'),
  item('runtime', 'codex', 'Codex 引擎', 'Codex engine', '查看 Codex 连接', 'Codex connection', '[data-runtime="codex-cli"]', 'codex openai'),
  item('runtime', 'deepseek', 'DeepSeek 引擎', 'DeepSeek engine', '查看 DeepSeek Harness 连接', 'DeepSeek Harness connection', '[data-runtime="deepseek-harness"]', 'dsh deepseek 深度求索 shenduqiusuo sdqs'),
  item('runtime', 'pi', '内置 Pi', 'Built-in Pi', '当前 Pi 引擎与连接设置', 'Current Pi engine and connection', '#settings-pi', 'pi 内置 自带 neizhi nz provider api'),
  item('runtime', 'external-pi', '外部 Pi', 'External Pi', '自定义 Pi 路径', 'Custom Pi path', '[data-runtime="pi"]', '外部pi external waibupi wbp'),
  item('runtime', 'engines', 'AI 引擎', 'AI engines', '外部引擎安装、扫描与检查', 'External CLI discovery and checks', '#settings-engines', 'engine runtime cli 引擎 安装 检查 扫描 yinqing yq'),

  plugin('market', '发现市场', 'Plugin marketplace', '浏览插件市场', 'Browse extensions', 'market marketplace 市场 插件市场 发现市场 shichang chajianshichang cjsc'),
  plugin('installed', '已安装与配置', 'Installed plugins', '已安装的插件与扩展', 'Configure installed extensions', 'installed 已安装 已安装与配置 配置 plugin 插件 扩展 工具 yianzhuang yaz chajian cj'),
  plugin('mcp', 'MCP 工具连接', 'MCP connections', '查看已配的外部工具', 'Configured tools and servers', 'mcp connection 连接 工具连接 已配 tool gongjulianjie gjlj'),
  plugin('skill', '技能', 'Skills', '已安装的技能总库', 'Installed skill library', 'skill skills 技能 jineng jn'),
  plugin('rule', '规则', 'Rules', '查看已安装的规则', 'Installed rules', 'rule rules 规则 guize gz'),
  plugin('hook', '钩子', 'Hooks', '查看已安装的钩子', 'Installed hooks', 'hook hooks 钩子 gouzi gz'),
  plugin('import', '从本机导入', 'Import from this computer', '检查本地来源', 'Inspect local sources', 'import 导入 从本机导入 daoru dr'),
  item('connections', 'plugin-create', '新建插件', 'Create plugin', '定位新建入口', 'Locate the create button', '[data-slot="plugin-create"]', 'create 新建 创建 xinjian xj', 'installed'),
  item('devices', 'sessions', '登录会话', 'Login sessions', '查看登录设备或撤销登录', 'Review signed-in devices', '#settings-sessions', 'session 登录会话 登录设备 dengluhuihua dengl ushebei denglushebei dlhh dlsb', 'sessions'),
  item('devices', 'pair', '配对设备', 'Pair a device', '连接新电脑与配对码', 'Connect a computer with a pairing code', '#settings-pair', 'pair pairing 配对 配对码 设备 peidui pd', 'computers'),
  item('devices', 'nodes', '远程电脑与节点', 'Remote computers', '查看被控端的连接状态', 'Check device status', '#settings-computers', 'node device computer remote 节点 设备 电脑 被控端 jiedian shebei diannao jd sb', 'computers'),
  item('workspace', 'default-root', '默认运行目录', 'Default working directory', '新任务的默认工作目录', 'Default folder for new work', '.ln-workspace-choice', 'default root 默认 根 默认目录 默认运行根 moren morenmulu mrml'),
  item('workspace', 'folders', '已添加的目录', 'Workspace folders', '项目目录与收藏', 'Registered projects and favorites', '.ln-workspace-registered', 'project directory folder 项目 目录 工作区 收藏 工作目录 gongzuomulu gzml mulu ml'),

  item('users', 'members', '成员与权限', 'Members and roles', '成员状态与账号权限', 'Member access and status', SETTINGS_SEARCH_TABS.members, 'owner member permission admin role 成员 权限 多用户 chengyuan cy', 'members'),
  item('users', 'invite', '邀请链接', 'Invite links', '生成或撤销邀请', 'Issue or revoke invitations', '.ln-admin-invites', 'invite 邀请 邀请链接 yaoqing yq', 'invite'),
  item('users', 'mail', '发信邮箱', 'Outgoing mail', '发信设置与 SMTP', 'SMTP delivery settings', '.ln-admin-mail', 'mail 邮箱 邮件 发信 smtp youxiang faxin yx fx', 'mail'),
  item('users', 'audit', '审计日志', 'Audit log', '查看操作记录', 'Review recorded actions', '#settings-admin-global-audit', 'audit 审计 shenji sj', 'audit'),
  item('users', 'member-login', '允许成员登录', 'Allow member login', '实例登录策略', 'Sign-in policy', '.ln-cloud-accounts .ln-admin-hero', 'login 登录 denglu dl')
]

const index = SETTINGS_SEARCH_ITEMS.map(item => {
  const section = settingsSectionDef(item.sectionId)
  const labels = [normalize(item.labelZh), normalize(item.labelEn)]
  const description = normalize(`${item.hintZh} ${item.hintEn}`)
  const context = normalize(`${section.title} ${SETTINGS_GROUP_TITLES[section.group]} ${SETTINGS_GROUP_LABELS[section.group]}`)
  return { item, labels, description, context }
})
export const SETTINGS_SECTION_KEYWORDS: Partial<Record<SettingsSectionId, readonly string[]>> = Object.fromEntries(
  visibleSettingsSections({ admin: true }).map(section => [section.id, index.filter(row => row.item.sectionId === section.id)
    .flatMap(({ item, labels, description }) => [...labels, ...item.keywords, description])])
)

/** Rank exact labels and curated synonyms before substrings. Each term must match
 * the same item (or its section); a group name alone still just filters the nav. */
export function settingsSearchHits(query: string, sections: readonly SettingsSectionDef[] = visibleSettingsSections()): SettingsSearchItem[] {
  const terms = termsOf(query)
  if (!terms.length) return []
  const visible = new Set(sections.map(section => section.id))
  const results: { item: SettingsSearchItem; score: number }[] = []
  for (const { item, labels, description, context } of index) {
    if (!visible.has(item.sectionId)) continue
    let score = 0
    for (const term of terms) {
      if (labels.includes(term)) score += 10
      else if (item.keywords.includes(term)) score += 8
      else if (labels.some(label => label.includes(term))) score += 6
      else if (item.keywords.some(word => word.includes(term))) score += 4
      else if (description.includes(term)) score += 2
      else if (!context.includes(term)) { score = -1; break }
    }
    if (score > 0) results.push({ item, score })
  }
  return results.sort((a, b) => b.score - a.score).map(result => result.item)
}

/** A section click only reveals a control, never activates a tab. Keep that
 * distinction even when a concrete direct hit would open a different panel. */
export function settingsSearchAnchor(section: SettingsSectionId, query: string): string | null {
  const text = normalize(query)
  if (!text) return null
  const hit = settingsSearchHits(text, [settingsSectionDef(section)])[0] ?? SETTINGS_SEARCH_ITEMS.find(item =>
    item.sectionId === section && item.keywords.some(word => text.includes(word)))
  if (!hit) return null
  if (hit.tab && section === 'users') return SETTINGS_SEARCH_TABS[hit.tab]
  return hit.selector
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
  const terms = termsOf(query)
  if (!terms.length) return true
  const aliases = section ? SETTINGS_SECTION_KEYWORDS[section] ?? [] : []
  const text = normalize([groupTitle, groupLabel, itemTitle, label, keywords, ...aliases].join(' '))
  const words = text.split(/[^a-z0-9]+/).filter(Boolean)
  return terms.every(term => /^[a-z0-9]+$/.test(term)
    ? words.some(word => word.startsWith(term))
    : text.includes(term))
}

export const SETTINGS_SEARCH_EMPTY = '没有匹配的设置'
