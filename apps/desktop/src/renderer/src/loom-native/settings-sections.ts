// LOOM 设置页的分区表与地址栏/本地存储约定（自有定义）。
//
// 这里只有一件事：把「设置页有哪些分区、它们怎么分组、怎么被链接和记住」写在一处。
// 侧栏、页面正文、搜索和深链接都读这张表，所以新增或调整分区只改这里，不会出现
// 「导航里有、页面里没有」的第二份清单。
//
// 三条长期约束：
// 1. 表的顺序就是导航顺序；分组只有 管理、个人、本机与运行 三组。
// 2. id 同时是本地存储值（`loom.settings.section`）与深链接值（`?section=<id>`），
//    改名等于换地址，只能靠下面的旧 id 映射兜住。
// 3. 分区标题是中文源键，画的时候才过界面语言目录；表里不存译文。
import type { IconName } from './icons'

/** LOOM 设置页的 10 个分区：1 个管理 + 5 个个人 + 4 个本机与运行。
 *  `users` 只在注入了管理端口的 Web 所有者那里出现，桌面端默认看不到（见 `visibleSettingsSections`）。 */
export type SettingsSectionId =
  | 'users'
  | 'account'
  | 'preferences'
  | 'memory'
  | 'diagnostics'
  | 'about'
  | 'workspace'
  | 'runtime'
  | 'connections'
  | 'devices'

/** `admin` 是管理（多用户实例的成员与登录），`personal` 是个人（账号与偏好），
 *  `machine` 是本机与运行（这台机器和它的运行端）。 */
export type SettingsSectionGroup = 'admin' | 'personal' | 'machine'

export interface SettingsSectionDef {
  id: SettingsSectionId
  group: SettingsSectionGroup
  /** 中文源键：侧栏条目、页面 h1 与 `aria-label` 都在渲染点过界面语言目录。 */
  title: string
  icon: IconName
  /** 标题之外的检索词，空格分隔；与 settings-sidebar-search 的跨语言别名一起参与匹配。 */
  keywords: string
}

/** 分组标题同样参与搜索：中文界面按中文组名找，英文界面按英文组名找。 */
export const SETTINGS_GROUP_TITLES: Record<SettingsSectionGroup, string> = { admin: 'Admin', personal: 'Account', machine: 'Machine' }
/** 中文源键，规则与 `title` 相同：画的时候才翻译。 */
export const SETTINGS_GROUP_LABELS: Record<SettingsSectionGroup, string> = { admin: '管理', personal: '个人', machine: '电脑与引擎' }
/** 分组顺序：与页面读完的先后一致，管理在前，其次个人，最后本机与运行。 */
export const SETTINGS_GROUPS: readonly SettingsSectionGroup[] = ['admin', 'personal', 'machine']

export const SETTINGS_SECTIONS: readonly SettingsSectionDef[] = [
  // 管理（1）：多用户实例的成员、邀请与登录。桌面端不注入管理端口，整组不出现。
  { id: 'users', group: 'admin', title: '多用户管理', icon: 'lock', keywords: '多用户 用户与权限 成员 邀请 登录 停用 启用 删除 权限 邮件 审计' },
  // 个人（5）：这台电脑上的账号、偏好（含通知与快捷键）、记忆、诊断与版本。
  { id: 'account', group: 'personal', title: '账户', icon: 'user', keywords: '个人资料 显示名 头像 账号 连接 退出' },
  { id: 'preferences', group: 'personal', title: '偏好设置', icon: 'settings', keywords: '外观 主题 浅色 深色 语言 中文 English 窗口关闭 通知 提醒 快捷键 键盘 按键 组合键 恢复默认' },
  { id: 'memory', group: 'personal', title: '记忆', icon: 'bulb', keywords: '记忆条目 待确认 建议' },
  { id: 'diagnostics', group: 'personal', title: '数据与诊断', icon: 'file', keywords: '诊断 日志 导出 数据目录 数据库 修复' },
  { id: 'about', group: 'personal', title: '关于', icon: 'info', keywords: '版本 更新 检查更新 安装 说明' },
  // 本机与运行（4）：这台机器的运行端、插件与扩展、工作目录与设备。
  { id: 'runtime', group: 'machine', title: 'AI 引擎', icon: 'branch', keywords: 'claude codex dsh pi 引擎 模型 安装 检查' },
  // 保留原入口与旧关键词，让旧链接和搜索都能找到插件与扩展。
  { id: 'connections', group: 'machine', title: '插件与扩展', icon: 'globe', keywords: 'mcp skill 技能 规则 hook 能力 导入 工具连接 外部工具 插件 市场 扩展 plugin marketplace' },
  { id: 'workspace', group: 'machine', title: '工作目录', icon: 'files', keywords: '项目 目录 默认运行根 工作区 收藏' },
  { id: 'devices', group: 'machine', title: '被控端', icon: 'computer', keywords: '被控端 远程电脑 登录会话 设备 节点 配对 执行 电脑 撤销 屏控 手机 登录设备' }
]

/** 打开设置页但没有任何当前分区（或值不可用）时落到哪一页。 */
export const DEFAULT_SETTINGS_SECTION: SettingsSectionId = 'preferences'
/** 当前分区只记在本机：Core 的 `SettingsSection` 枚举还没有多用户管理/账户/工作目录/被控端/连接这些 id。 */
export const SETTINGS_SECTION_STORAGE_KEY = 'loom.settings.section'
/** 设置页唯一的地址栏键：`?section=<id>`。 */
export const SETTINGS_SECTION_QUERY = 'section'

const sectionsById = new Map<string, SettingsSectionDef>(
  SETTINGS_SECTIONS.map(section => [section.id, section] as const)
)
const defaultSectionDef = SETTINGS_SECTIONS.find(section => section.id === DEFAULT_SETTINGS_SECTION) ?? SETTINGS_SECTIONS[1]

/** 旧壳时期的 section id：存储值或别人的书签仍旧落在现在承接这些内容的页面上。
 *  `notifications` / `shortcuts` 已并进偏好设置，旧链接与记住的位置都落到那一页。 */
const LEGACY_SECTION_IDS: Readonly<Record<string, SettingsSectionId>> = {
  notifications: 'preferences',
  shortcuts: 'preferences',
  general: 'workspace',
  nodes: 'devices',
  plugins: 'connections',
  mcp: 'connections',
  skills: 'connections',
  toolbox: 'connections',
  appearance: 'preferences',
  monitoring: 'diagnostics',
  remote: 'preferences',
  remoteHosts: 'preferences',
  channels: 'preferences'
}

/** 一个分区链接的取值：有界标识符。允许空串，好让“键在、值为空”落回默认页而不是变成无链接。 */
const SETTINGS_SECTION_VALUE = /^[A-Za-z0-9-]{0,32}$/

/** 这次部署要显示的分区：`admin` 只在注入了管理端口（Web 的所有者）时为 true，
 *  桌面端与成员看不到管理分组，所以桌面是 9 个分区、所有者是 10 个。 */
export type VisibleSettingsOptions = { admin?: boolean }
export function visibleSettingsSections({ admin = false }: VisibleSettingsOptions = {}): readonly SettingsSectionDef[] {
  return admin ? SETTINGS_SECTIONS : SETTINGS_SECTIONS.filter(section => section.group !== 'admin')
}

/** 一个分区在当前部署里实际打开的页面：没有管理端口的「多用户管理」
 *  （桌面端、成员拿着深链接）落回默认分区，导航与正文都按这个结果画。 */
export function availableSettingsSection(id: SettingsSectionId, options: VisibleSettingsOptions = {}): SettingsSectionId {
  return id === 'users' && !(options.admin ?? false) ? DEFAULT_SETTINGS_SECTION : id
}

/** 一个存储值或链接值落到的页面：现有 id 优先，其次旧 id，最后默认页。 */
export function resolveSettingsSection(value: string | null | undefined): SettingsSectionId {
  if (!value) return DEFAULT_SETTINGS_SECTION
  if (sectionsById.has(value)) return value as SettingsSectionId
  return Object.hasOwn(LEGACY_SECTION_IDS, value) ? LEGACY_SECTION_IDS[value] : DEFAULT_SETTINGS_SECTION
}

/** 这个值是不是设置页认得的名字（现有 id 或旧 id 都算，便于识别历史存储值）。 */
export function isSettingsSection(value: string | null | undefined): value is SettingsSectionId {
  return Boolean(value) && (sectionsById.has(value as string) || Object.hasOwn(LEGACY_SECTION_IDS, value as string))
}

/**
 * 读取地址栏里的设置链接。
 *
 * 只认“恰好一个 `section` 键 + 有界标识符”这一种写法：多一个键、重复一个 `section`、带编码
 * 分隔符或空键都不算设置链接（返回 null，不猜用户想去哪一区）；键在、值为空或名字不认识时
 * 仍是设置页，落回默认分区。
 */
export function readSettingsSectionLink(search: string): SettingsSectionId | null {
  const pairs = (search.startsWith('?') ? search.slice(1) : search).split('&')
  if (pairs.length !== 1) return null
  const separator = pairs[0].indexOf('=')
  if (separator < 0) return null
  if (pairs[0].slice(0, separator) !== SETTINGS_SECTION_QUERY) return null
  const value = pairs[0].slice(separator + 1)
  return SETTINGS_SECTION_VALUE.test(value) ? resolveSettingsSection(value) : null
}

/** `readSettingsSectionLink` 的逆：给定分区写出它自己的查询串，未打开则空串。 */
export function settingsSectionHref(section: SettingsSectionId | null): string {
  return section ? `?${SETTINGS_SECTION_QUERY}=${section}` : ''
}

/** 一个分区的定义；表里没有时退回默认分区，调用方不必自己兜 undefined。 */
export function settingsSectionDef(id: SettingsSectionId): SettingsSectionDef {
  return sectionsById.get(id) ?? defaultSectionDef
}

/** Some browsers deny access to the storage getter itself. */
export function settingsStorage(): Storage | null {
  try { return window.localStorage } catch { return null }
}

/** 记住的分区：读取失败（存储被禁、隐私模式）只是回到默认页，不影响页面可用。 */
export function readStoredSettingsSection(storage: Pick<Storage, 'getItem'> | null | undefined): SettingsSectionId {
  try {
    return resolveSettingsSection(storage?.getItem(SETTINGS_SECTION_STORAGE_KEY) ?? null)
  } catch {
    return DEFAULT_SETTINGS_SECTION
  }
}

/** 记住分区：写入失败同样不打断切换，页面照常换到用户点的那一区。 */
export function writeStoredSettingsSection(storage: Pick<Storage, 'setItem'> | null | undefined, id: SettingsSectionId): void {
  try {
    storage?.setItem(SETTINGS_SECTION_STORAGE_KEY, id)
  } catch {
    /* 写不进去就算了：记住位置是便利，不是页面能不能用的前提。 */
  }
}
