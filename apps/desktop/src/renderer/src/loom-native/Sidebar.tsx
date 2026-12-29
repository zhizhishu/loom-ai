import { useState } from 'react'
import type { HiddenThreadItem, AgentProfile, ConversationItem } from './types'
import { Avatar, LoomMark } from './Avatar'
import { GroupAvatar } from './GroupAvatar'
import { Icon, IconButton } from './icons'
import { ContextActionMenu, type ContextActionItem } from './ContextActionMenu'
import { sortConversationItems } from './conversation-order'
import { useSortableList } from './useSortableList'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { formatThreadTitle } from '../camp-title'
import { displayAgentName, displayAgentRole } from '../seed-copy'
import { uiAttribute, useInterfaceLanguage } from '../interface-language'


/** PiBot `ConversationRow` 的时间口径：今天时分、昨天、周内星期、其余月/日。 */
function formatConversationTime(timestamp: string | null): string {
  if (!timestamp) return ''
  const ms = Date.parse(timestamp)
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  const now = new Date()
  const dayStart = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
  const days = Math.round((dayStart(now) - dayStart(date)) / 86_400_000)
  if (days <= 0) return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (days === 1) return uiAttribute('昨天')
  if (days < 7) return date.toLocaleDateString([], { weekday: 'short' })
  return date.toLocaleDateString([], { month: 'numeric', day: 'numeric', ...(date.getFullYear() === now.getFullYear() ? {} : { year: '2-digit' as const }) })
}

function assistantStatus(agent: AgentProfile): string {
  if (agent.presence === 'away') return uiAttribute('离开')
  if (agent.runtimeReadiness?.status === 'needs_attention') return uiAttribute('需要检查')
  if (agent.runtimeReadiness?.status === 'ready' || agent.runtimeReadiness?.status === 'light_ready') return uiAttribute('在线')
  return agent.presence === 'present' ? uiAttribute('在线') : ''
}

// Compact navigation adapted from rokbot packages/web-ui/src/components/workspace/Sidebar.tsx.
// Copyright (c) 2026 rokbot contributors (MIT).
export function Sidebar({ compactLayout = false, agents, items, selectedId, onSelect, onCreate, onCollapse, onEditAssistant, loading, groupRosters, hidden = [], onRestoreHidden, firstRunThreadId = null, automationsOpen = false, onOpenAutomations,
  theme, onManageMembers, onRenameConversation, onHideConversation, onDeleteConversation, onReorder
}: {
  agents: AgentProfile[]; items: ConversationItem[]; selectedId: string | null; loading: boolean
  onSelect(item: ConversationItem): void
  compactLayout?: boolean
  /** 列表头的 ＋ 只开新群聊；新助手在工作空间菜单。 */
  onCreate(): void; onCollapse(): void; onEditAssistant?(agentId: string): void
  /** 已经读过的群成员名单（threadId → agentId）。只读缓存，挂一行不会发请求。 */
  groupRosters?: Readonly<Record<string, readonly string[]>>
  /** 隐藏列表（`threads.hiddenList`）：这些群不进主列表，只在底部「已隐藏」里。 */
  hidden?: readonly HiddenThreadItem[]
  /** 恢复：把群放回会话列表，群本身不动。 */
  onRestoreHidden?(threadId: string): void
  /** Durable first-run checkpoint id; title text alone is never enough to localize a user room. */
  firstRunThreadId?: string | null
  /** 定时任务 is a first-class page beside conversations, not a thread. */
  automationsOpen?: boolean
  onOpenAutomations?(): void
  theme?: 'day' | 'night'
  onManageMembers?(item: ConversationItem): void
  onRenameConversation?(item: ConversationItem): void
  onHideConversation?(item: ConversationItem): void
  onDeleteConversation?(item: ConversationItem): void
  onReorder?(orderedIds: string[]): void
}) {
  // 副标题在渲染时才本地化（`uiAttribute` 读实时语言），所以语言切换必须重画这一层。
  const english = useInterfaceLanguage() === 'en'
  const [menu, setMenu] = useState<{ id: string; anchor: { x: number; y: number } } | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  // 隐藏 = 从我的列表拿出去（Mikka 群行的 hidden，bot-list.tsx:54-55）：群还在，
  // 只是主列表不再列它，恢复后重新出现。
  const hiddenIds = new Set(hidden.map(row => row.id))
  const visible = items.filter(item => item.threadId === null || !hiddenIds.has(item.threadId))
  // 接入排序时，数据层已经把新对话和手动顺序合并好了。
  const rows = onReorder ? visible : sortConversationItems(visible)
  // PiBot hero：主助手先从普通列表里拿出来。身份只认 Core 投影的
  // `isBuiltinPiPrimary` 和既有会话行；没有标志就不猜首位、不显示 hero。
  const primaryAgent = agents.find(agent =>
    agent.isBuiltinPiPrimary === true && agent.presence !== 'removed' && agent.removedAt === null
  )
  const primaryItem = primaryAgent ? rows.find(item => item.agentId === primaryAgent.agentId && item.missionId === null && item.threadId === null) : undefined
  const primaryRole = primaryAgent ? displayAgentRole(primaryAgent) || '' : ''
  const primaryBadge = uiAttribute('主助手')
  const showPrimaryBadge = Boolean(primaryAgent) && !primaryRole.toLowerCase().includes(primaryBadge.toLowerCase())
  const listRows = primaryItem ? rows.filter(item => item.id !== primaryItem.id) : rows
  const sortable = useSortableList({
    ids: onReorder ? listRows.map(item => item.id) : [],
    onReorder: ids => onReorder?.(ids),
    onLongPressMenu: (id, anchor) => setMenu({ id, anchor })
  })
  const compact = rows.length > 8
  const groupMembers = (item: ConversationItem): AgentProfile[] | null => {
    const roster = item.threadId === null ? undefined : groupRosters?.[item.threadId]
    if (!roster || roster.length < 2) return null
    const found = roster
      .map(agentId => agents.find(agent => agent.agentId === agentId))
      .filter((agent): agent is AgentProfile => agent !== undefined)
    return found.length >= 2 ? found : null
  }
  const itemTitle = (item: ConversationItem): string => item.threadId
    ? formatThreadTitle({ id: item.threadId, title: item.title }, firstRunThreadId)
    : item.title
  const rowTitle = (item: ConversationItem, agent: AgentProfile | undefined): string =>
    item.threadId === null && agent ? displayAgentName(agent) : itemTitle(item)
  // 只有内置 Pi 的种子字段按当前界面语言显示；`mission` / `none` 是用户数据，
  // 哪怕文字正好等于种子默认值也原样显示。
  const rowSubtitle = (item: ConversationItem, agent: AgentProfile | undefined): string => {
    if (item.subtitleOrigin === 'lead-name' && agent) return displayAgentName(agent)
    if (item.subtitleOrigin === 'lead-role' && agent) return displayAgentRole(agent) || uiAttribute('助手')
    return item.subtitle || uiAttribute('开始对话')
  }

  const menuRow = menu && rows.find(row => row.id === menu.id)
  const actions: ContextActionItem[] = []
  if (menuRow) {
    const { agentId, threadId } = menuRow
    if (agentId && onEditAssistant) actions.push({
      id: 'edit', label: english ? 'Assistant settings' : '打开助手设置', icon: 'settings', onSelect: () => onEditAssistant(agentId)
    })
    if (threadId) {
      if (onManageMembers) actions.push({ id: 'members', label: english ? 'Manage group members' : '管理群成员', icon: 'people', onSelect: () => onManageMembers(menuRow) })
      if (onRenameConversation) actions.push({ id: 'rename', label: uiAttribute('重命名对话'), onSelect: () => onRenameConversation(menuRow) })
      if (onHideConversation) actions.push({ id: 'hide', label: english ? 'Hide thread' : '隐藏对话', icon: 'archive', onSelect: () => onHideConversation(menuRow) })
      if (onDeleteConversation) actions.push({ id: 'delete', label: english ? 'Delete thread' : '删除对话', separatorBefore: true, danger: true, onSelect: () => onDeleteConversation(menuRow) })
    }
  }
  const moreButton = (item: ConversationItem, title: string) => {
    if (!(item.agentId && onEditAssistant) && !(item.threadId && (onManageMembers || onRenameConversation || onHideConversation || onDeleteConversation))) return null
    return <button type="button" className="ln-conversation-more" aria-haspopup="menu"
      aria-expanded={menuRow?.id === item.id} aria-label={`${uiAttribute('更多操作')}：${title}`} title={uiAttribute('更多操作')}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => {
        const rect = event.currentTarget.getBoundingClientRect()
        setMenu({ id: item.id, anchor: { x: rect.left, y: rect.bottom + 4 } })
      }}>
      <Icon name="more" size={16}/>
    </button>
  }

  return <aside className="ln-sidebar" aria-label={uiAttribute('会话列表')}>
    <header className="ln-sidebar-head">
      {compactLayout && <IconButton icon="left" label={english ? 'Back to chat' : '返回对话'} onClick={onCollapse}/>}
      <LoomMark/>
      <div className="ln-sidebar-tools">
        {!compactLayout && <IconButton icon="panel" label={uiAttribute('收起会话列表')} onClick={onCollapse}/>}
        <IconButton icon="plus" label={uiAttribute('新建群聊')} onClick={onCreate}/>
      </div>
    </header>
    <div className="ln-conversations" onDragStart={event => event.preventDefault()}>
      {loading && items.length === 0 && <div className="ln-loading" role="status">{uiAttribute('正在加载对话…')}</div>}
      {primaryAgent && primaryItem && <div {...sortable.bindItem(primaryItem.id)} className={`ln-primary-hero ${selectedId === primaryItem.id ? 'is-selected' : ''}`}>
        <button type="button" className="ln-primary-hero-main" onClick={() => onSelect(primaryItem)} aria-current={selectedId === primaryItem.id ? 'page' : undefined}
          aria-label={`${displayAgentName(primaryAgent)}，${assistantStatus(primaryAgent) || uiAttribute('助手')}${primaryItem.unread ? `，${uiAttribute('有未读消息')}` : ''}${primaryItem.working ? `，${uiAttribute('正在工作')}` : ''}${typeof primaryItem.waitingCount === 'number' && primaryItem.waitingCount > 0 ? `，${uiAttribute('有 {0} 项等你处理', primaryItem.waitingCount)}` : ''}`}>
          <Avatar agent={primaryAgent} size={48}/>
          <span className="ln-primary-copy"><strong>{displayAgentName(primaryAgent)}{showPrimaryBadge && <em>{primaryBadge}</em>}</strong><span>{primaryRole || (primaryItem.subtitleOrigin === 'lead-name' ? displayAgentName(primaryAgent) : primaryItem.subtitle) || assistantStatus(primaryAgent) || uiAttribute('开始对话')}</span></span>
          <span className="ln-row-status" aria-hidden="true">
            {primaryItem.working && <i className="ln-working-dot"/>}
            {typeof primaryItem.waitingCount === 'number' && primaryItem.waitingCount > 0 && <em>{primaryItem.waitingCount}</em>}
            {primaryItem.unread && <i className="ln-unread-dot"/>}
          </span>
        </button>
        {moreButton(primaryItem, displayAgentName(primaryAgent))}
      </div>}
      {listRows.map(item => {
        const members = groupMembers(item)
        const agent = agents.find(agent => agent.agentId === item.agentId)
        const time = formatConversationTime(item.updatedAt)
        const status = item.connectionLabel || (agent ? assistantStatus(agent) : '')
        return <div className={`ln-conversation-row${selectedId === item.id ? ' is-selected' : ''} ${compact ? 'is-compact' : 'is-detailed'}`} key={item.id}
          data-sortable-id={item.id} {...sortable.bindItem(item.id)}
          data-unread={item.unread || undefined} data-pinned={item.pinned || undefined} data-working={item.working || undefined}>
          <button type="button" className="ln-conversation-main" onClick={() => onSelect(item)}
            aria-current={selectedId === item.id ? 'page' : undefined} title={rowTitle(item, agent)}
            aria-label={`${rowTitle(item, agent)}${item.unread ? `，${uiAttribute('有未读消息')}` : ''}${status ? `，${status}` : ''}${item.working ? `，${uiAttribute('正在工作')}` : ''}${typeof item.waitingCount === 'number' && item.waitingCount > 0 ? `，${uiAttribute('有 {0} 项等你处理', item.waitingCount)}` : ''}`}>
            {members ? <GroupAvatar title={rowTitle(item, agent)} members={members} size={compact ? 28 : 34}/> : <Avatar agent={agent} name={rowTitle(item, agent)} size={compact ? 28 : 34}/>}
            <span className="ln-row-copy"><span className="ln-row-head"><strong>{rowTitle(item, agent)}</strong>{time && <time>{time}</time>}</span><span>{rowSubtitle(item, agent)}</span></span>
            <span className="ln-row-status" aria-hidden="true">
              {item.working && <i className="ln-working-dot"/>}
              {typeof item.waitingCount === 'number' && item.waitingCount > 0 && <em>{item.waitingCount}</em>}
              {item.unread && <i className="ln-unread-dot"/>}
            </span>
          </button>
          {moreButton(item, rowTitle(item, agent))}
        </div>
      })}
      {!loading && rows.length === 0 && <Empty className="ln-sidebar-empty"><EmptyHeader><EmptyMedia variant="icon"><Icon name="chat" size={18}/></EmptyMedia><EmptyTitle>{uiAttribute('还没有对话')}</EmptyTitle><EmptyDescription>{uiAttribute('先新建一个助手或群聊')}</EmptyDescription></EmptyHeader><EmptyContent><button type="button" onClick={onCreate}>{uiAttribute('新建群聊')}</button></EmptyContent></Empty>}
    </div>
    {onOpenAutomations && <div className="ln-sidebar-pages">
      <button type="button" className={`ln-sidebar-page${automationsOpen ? ' is-active' : ''}`} aria-current={automationsOpen ? 'page' : undefined} onClick={() => onOpenAutomations?.()}>
        <Icon name="clock" size={14}/><span>{uiAttribute('定时任务')}</span>
      </button>
    </div>}
    {hidden.length > 0 && <div className="ln-hidden">
      <button type="button" className="ln-hidden-toggle" aria-expanded={showHidden} onClick={() => setShowHidden(value => !value)}>
        <Icon name="panel" size={14}/><span>{uiAttribute('已隐藏')}</span><small>{hidden.length}</small>
      </button>
      {showHidden && <div className="ln-hidden-list" role="list" aria-label={uiAttribute('已隐藏的群聊')}>
        {hidden.map(row => <div className="ln-hidden-row" role="listitem" key={row.id}>
          <span title={formatThreadTitle({ id: row.id, title: row.title }, firstRunThreadId)}>{formatThreadTitle({ id: row.id, title: row.title }, firstRunThreadId)}</span>
          <button type="button" className="ln-text-action" disabled={!onRestoreHidden} aria-label={uiAttribute('恢复群聊「{0}」', row.title)} onClick={() => onRestoreHidden?.(row.id)}>{uiAttribute('恢复')}</button>
        </div>)}
      </div>}
    </div>}
    {menu && menuRow && <ContextActionMenu open anchor={menu.anchor} items={actions} theme={theme}
      title={rowTitle(menuRow, agents.find(agent => agent.agentId === menuRow.agentId))}
      onClose={() => setMenu(null)}/>}
  </aside>
}
