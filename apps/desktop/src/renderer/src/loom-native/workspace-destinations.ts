import type { IconName } from './icons'
import { SETTINGS_GROUP_LABELS, SETTINGS_GROUP_TITLES, visibleSettingsSections, type SettingsSectionId, type VisibleSettingsOptions } from './settings-sections'
import { settingsItemVisible } from './settings-sidebar-search'
import { workspaceSearchTerms } from './workspace-search'

// Only places to visit. In particular, the Threads destination is the list, not "new thread".
const pages = [
  { id: 'threads', title: '对话列表', icon: 'home', keywords: 'threads chats conversations' },
  { id: 'automations', title: '定时任务', icon: 'clock', keywords: 'automations scheduled tasks 自动化' },
  { id: 'work', title: '工作空间', icon: 'board', keywords: 'workspace work tasks missions' },
  { id: 'board', title: '协作面板', icon: 'dashboard', keywords: 'collaboration board 看板' },
  { id: 'runs', title: '运行与成果', icon: 'branch', keywords: 'runs artifacts' },
  { id: 'canvas', title: '无限画布', icon: 'canvas', keywords: 'canvas infinite canvas grid image 画布 无限画布 生图 图片' },
  { id: 'assistants', title: '管理助手', icon: 'people', keywords: 'manage assistants agents' }
] as const satisfies readonly { id: string; title: string; icon: IconName; keywords: string }[]

export type WorkspaceDestination = { title: string; icon: IconName } & (
  | { kind: 'page'; id: typeof pages[number]['id'] }
  | { kind: 'settings'; id: SettingsSectionId }
)

export function searchWorkspaceDestinations(query: string, t: (source: string) => string, visibility: VisibleSettingsOptions = {}): WorkspaceDestination[] {
  const terms = workspaceSearchTerms(query)
  if (!terms.length) return [] // Quick open uses the existing workspace projections.

  const pageHits = pages.filter(page => {
    const text = [page.title, t(page.title), page.keywords, '页面 pages'].join(' ').toLowerCase()
    return terms.every(term => text.includes(term))
  })
  const settingsHits = visibleSettingsSections(visibility).filter(section => settingsItemVisible({
    query,
    section: section.id,
    groupTitle: SETTINGS_GROUP_TITLES[section.group],
    groupLabel: SETTINGS_GROUP_LABELS[section.group],
    itemTitle: section.title,
    label: t(section.title),
    keywords: `${section.id} ${section.keywords} ${t(SETTINGS_GROUP_LABELS[section.group])} 设置 settings`
  }))
  return [
    ...pageHits.map(({ id, title, icon }) => ({ kind: 'page' as const, id, title, icon })),
    ...settingsHits.map(({ id, title, icon }) => ({ kind: 'settings' as const, id, title, icon }))
  ]
}
