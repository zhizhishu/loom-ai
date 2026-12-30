// LOOM 设置导航的检索规则（自有实现）。
//
// 搜索只决定“哪些分区还留在列表里”：不改分区顺序、不改分组、不触发任何读取，也不缓存结果。
// 命中范围固定为一组分区的全部文字——分组英文名、分组中文名、分区名、分区的可访问名、
// 分区关键词、跨语言别名——在这一个函数里算，侧栏与将来任何搜索结果都不会各算一套。
import type { SettingsSectionId } from './settings-sections'

/** 分区名之外的跨语言别名：英文界面下也能用 mcp / model 这类词找到中文标题的分区，
 *  旧的分区名（notification / shortcut）并进偏好设置后仍然能找到原来那一页。 */
export const SETTINGS_SECTION_KEYWORDS: Partial<Record<SettingsSectionId, readonly string[]>> = {
  users: ['member', 'invite', 'permission', 'admin', 'role', 'audit', 'mail', 'login'],
  preferences: ['notification', 'notify', 'shortcut', 'keyboard', 'language', 'theme', 'enter', 'send', '回车发送'],
  connections: ['mcp', 'skill', 'tool', 'hook', 'rule', 'import'],
  runtime: ['claude', 'codex', 'dsh', 'pi', 'model'],
  devices: ['node', 'pair', 'device'],
  workspace: ['project', 'directory', 'root', 'folder']
}

/** Navigate to an existing control without opening its menu or committing a change. */
export function preferenceAnchor(query: string): string | null {
  const term = query.trim().toLowerCase()
  if (!term) return null
  if (/通知|提醒|notif/.test(term)) return '#settings-notifications'
  if (/快捷键|键盘|组合键|shortcut|keyboard/.test(term)) return '#settings-shortcuts'
  if (/语言|中文|english|language/.test(term)) return '#settings-language'
  if (/外观|主题|浅色|深色|theme/.test(term)) return '#settings-appearance'
  if (/回车|发送|enter|send/.test(term)) return '[data-slot="composer-send-preference"]'
  return null
}

/** 一次判定需要的字段：全部由调用方从分区表里取，这里不自己读表。 */
type SettingsItemSearchFields = {
  /** 用户输入的原始查询，前后空白会被忽略。 */
  query: string
  /** 分组英文名，例如 "Machine"。 */
  groupTitle: string
  /** 分组中文名（已过界面语言目录）。 */
  groupLabel: string
  /** 分区中文名。 */
  itemTitle: string
  /** 分区在界面上的可访问名。 */
  label: string
  /** 分区自己的检索词，空格分隔。 */
  keywords?: string
  /** 用来补跨语言别名；缺省表示这个分区没有别名表。 */
  section?: SettingsSectionId
}

/** 被匹配的那份文字：固定顺序，空字段直接略过，不会拼出一串连续空格。 */
function searchableText({ groupTitle, groupLabel, itemTitle, label, keywords = '', section }: Omit<SettingsItemSearchFields, 'query'>): string {
  const aliases = section ? SETTINGS_SECTION_KEYWORDS[section] ?? [] : []
  return [groupTitle, groupLabel, itemTitle, label, keywords, ...aliases]
    .filter(part => part.length > 0)
    .join(' ')
    .toLowerCase()
}

/** 查询为空时所有分区都留下；否则对这个分区的那份文字做一次不区分大小写的包含匹配。 */
export function settingsItemVisible(fields: SettingsItemSearchFields): boolean {
  const query = fields.query.trim().toLowerCase()
  if (!query) return true
  return searchableText(fields).includes(query)
}

/** 没有任何分区命中时那一行字；同一个键既给侧栏空态，也留给将来的搜索结果用。 */
export const SETTINGS_SEARCH_EMPTY = '没有匹配的设置'
