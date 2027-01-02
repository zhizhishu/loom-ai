import { Fragment, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import type { HiddenThreadItem, AgentProfile, ConversationItem } from './types'
import { Avatar, LoomMark } from './Avatar'
import { SetupChecklist } from './SetupChecklist'
import { ProfileMenu } from './ProfileMenu'
import { GroupAvatar } from './GroupAvatar'
import { Icon, IconButton, type IconName } from './icons'
import { ContextActionMenu, type ContextActionItem } from './ContextActionMenu'
import { sortConversationItems } from './conversation-order'
import { useSortableList } from './useSortableList'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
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

export type SidebarAction = {
  icon: IconName
  label: string
  run(opener: HTMLButtonElement | null): void
  active?: boolean
  badge?: number
  disabled?: boolean
  shortcut?: string
  testId?: string
}

type SidebarNavigation = {
  attentionCount: number
  onWork(): void
  onSearch(): void
  onLibrary?(): void
  onSettings(): void
  onCreateAssistant(): void
  onQuickAsk(opener: HTMLButtonElement | null): void
  quickAskUnavailable: boolean
  searchRef: RefObject<HTMLButtonElement | null>
  settingsRef: RefObject<HTMLButtonElement | null>
  appsRef: RefObject<HTMLButtonElement | null>
  apps: SidebarAction[]
  profile: Omit<ComponentProps<typeof ProfileMenu>, 'theme'>
  updateBadge: ReactNode
  checklist?: Omit<ComponentProps<typeof SetupChecklist>, 'agents'>
}

/** Hand off only after Radix releases its focus scope. A dialog must capture the
 * persistent button rather than a menu item that is about to be unmounted. */
function SidebarMenu({ label, theme, items, appsRef }: {
  label: string; theme: 'day' | 'night'; items: SidebarAction[]; appsRef?: SidebarNavigation['appsRef']
}) {
  const createRef = useRef<HTMLButtonElement>(null)
  const trigger = appsRef ?? createRef
  const selection = useRef<SidebarAction | null>(null)
  return <DropdownMenu.Root>
    <DropdownMenu.Trigger asChild>
      <button type="button" ref={trigger} className="ln-icon-button" title={label} aria-label={label}
        data-testid={appsRef ? 'workspace-apps-toggle' : 'sidebar-create-trigger'}>
        {appsRef ? <svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.65" fill="none" aria-hidden="true">
          <rect x="3" y="3" width="18" height="18" rx="4"/><path d="M3 12h18M12 3v18"/>
        </svg> : <Icon name="plus" size={19}/>}
      </button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal><div className="ln-portal" data-theme={theme}>
      <DropdownMenu.Content className="ln-rail ln-profile-menu" aria-label={label} side={appsRef ? 'top' : 'bottom'}
        align="end" sideOffset={6} collisionPadding={8} onCloseAutoFocus={event => {
          const action = selection.current
          if (!action) return
          selection.current = null
          event.preventDefault()
          trigger.current?.focus({ preventScroll: true })
          action.run(trigger.current)
        }}>
        {items.map(item => <DropdownMenu.Item asChild key={item.icon} disabled={item.disabled} onSelect={() => { selection.current = item }}>
          <button type="button" className={`ln-profile-menu-item${item.active ? ' is-active' : ''}`} disabled={item.disabled}
            data-testid={item.testId} data-icon={item.icon} aria-current={item.active ? 'page' : undefined}
            aria-label={item.badge ? uiAttribute('待发送 {0} 条', item.badge) : item.label}
            aria-keyshortcuts={item.shortcut ? 'Control+Shift+K Meta+Shift+K' : undefined}>
            <Icon name={item.icon} size={16}/><span>{item.label}</span>
            {item.shortcut && <kbd>{item.shortcut}</kbd>}
            {!!item.badge && <small>{item.badge}</small>}
          </button>
        </DropdownMenu.Item>)}
      </DropdownMenu.Content>
    </div></DropdownMenu.Portal>
  </DropdownMenu.Root>
}

// Compact navigation adapted from rokbot packages/web-ui/src/components/workspace/Sidebar.tsx.
// Copyright (c) 2026 rokbot contributors (MIT).
export function Sidebar({ compactLayout = false, agents, items, selectedId, onSelect, onCreate, onCollapse, onEditAssistant, loading, groupRosters, hidden = [], onRestoreHidden, firstRunThreadId = null, navigation,
  theme = 'day', onManageMembers, onRenameConversation, onHideConversation, onDeleteConversation, onReorder
}: {
  agents: AgentProfile[]; items: ConversationItem[]; selectedId: string | null; loading: boolean
  onSelect(item: ConversationItem): void
  compactLayout?: boolean
  navigation?: SidebarNavigation
  onCreate(): void; onCollapse(): void; onEditAssistant?(agentId: string): void
  /** 已经读过的群成员名单（threadId → agentId）。只读缓存，挂一行不会发请求。 */
  groupRosters?: Readonly<Record<string, readonly string[]>>
  /** 隐藏列表（`threads.hiddenList`）：这些群不进主列表，只在底部「已隐藏」里。 */
  hidden?: readonly HiddenThreadItem[]
  /** 恢复：把群放回会话列表，群本身不动。 */
  onRestoreHidden?(threadId: string): void
  /** Durable first-run checkpoint id; title text alone is never enough to localize a user room. */
  firstRunThreadId?: string | null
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
  // Only the flagged built-in entry is pinned; manual ordering owns the other rows.
  const primaryAgent = agents.find(agent =>
    agent.isBuiltinPiPrimary === true && agent.presence !== 'removed' && agent.removedAt === null
  )
  const primaryItem = primaryAgent ? rows.find(item => item.agentId === primaryAgent.agentId && item.missionId === null && item.threadId === null) : undefined
  const primaryRole = primaryAgent ? displayAgentRole(primaryAgent) || '' : ''
  const primaryBadge = uiAttribute('主助手')
  const showPrimaryBadge = Boolean(primaryAgent) && !primaryRole.toLowerCase().includes(primaryBadge.toLowerCase())
  const listRows = primaryItem ? rows.filter(item => item.id !== primaryItem.id) : rows
  const orderedRows = primaryItem ? [primaryItem, ...listRows] : listRows
  const firstBot = orderedRows.find(item => item.threadId === null)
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
      <div className="ln-sidebar-brand">
        <LoomMark/>
        <IconButton icon={compactLayout ? 'left' : 'panel'} label={compactLayout ? (english ? 'Back to chat' : '返回对话') : uiAttribute('收起会话列表')} onClick={onCollapse}/>
      </div>
      <div className="ln-sidebar-tools">
        {navigation ? <>
          <button type="button" className="ln-icon-button ln-sidebar-work" data-icon="bell" title={uiAttribute('等待你处理的工作')}
            aria-label={uiAttribute('等待你处理的工作')} aria-description={navigation.attentionCount > 0 ? uiAttribute('有 {0} 项等你处理', navigation.attentionCount) : undefined} onClick={navigation.onWork}>
            <Icon name="bell"/>{navigation.attentionCount > 0 && <span>{navigation.attentionCount}</span>}
          </button>
          <button type="button" className="ln-icon-button" data-testid="sidebar-search-trigger" ref={navigation.searchRef}
            title={`${uiAttribute('搜索工作空间')} (${navigation.profile.shortcutKey}+K)`} aria-label={uiAttribute('搜索工作空间')}
            aria-haspopup="dialog" aria-keyshortcuts="Control+K Meta+K" onClick={navigation.onSearch}><Icon name="search"/></button>
          <SidebarMenu theme={theme} label={english ? 'New' : '新建'} items={[
            { icon: 'chat', label: english ? 'New conversation or group' : '新建对话/群聊', run: onCreate },
            { icon: 'people', label: uiAttribute('新建助手'), run: navigation.onCreateAssistant },
            { icon: 'sparkle', label: uiAttribute('快问'), testId: 'quick-ask-trigger', shortcut: `${navigation.profile.shortcutKey}+Shift+K`,
              disabled: navigation.quickAskUnavailable, run: navigation.onQuickAsk }
          ]}/>
        </> : !rows.length && <IconButton icon="plus" label={uiAttribute('新建群聊')} onClick={onCreate}/>}
      </div>
    </header>
    {(navigation || rows.length > 0) && <div className="ln-sidebar-quick-actions">
      <button type="button" className="ln-new-chat-pill" data-testid="sidebar-new-chat-pill" onClick={onCreate}>
        <span><Icon name="plus" size={16}/></span>{english ? 'New chat' : '新建对话'}
      </button>
      <button type="button" className="ln-library-pill" data-testid="sidebar-library-pill" disabled={!navigation?.onLibrary} onClick={navigation?.onLibrary}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="5" height="16" rx="1"/><path d="M12 4v16M16 5l4 14"/>
        </svg>{english ? 'Library' : '资料库'}
      </button>
    </div>}
    <div className="ln-conversations" onDragStart={event => event.preventDefault()}>
      {loading && items.length === 0 && <div className="ln-loading" role="status">{uiAttribute('正在加载对话…')}</div>}
      {orderedRows.map((item, index) => {
        const primary = item === primaryItem
        const bot = item.threadId === null
        // Label consecutive runs without regrouping the user's drag order.
        const startsSection = index === 0 || bot !== (orderedRows[index - 1].threadId === null)
        const members = groupMembers(item)
        const agent = agents.find(agent => agent.agentId === item.agentId)
        const title = rowTitle(item, agent)
        const waitingCount = typeof item.waitingCount === 'number' ? item.waitingCount : 0
        const time = bot || (agent && !members && !item.missionId) ? '' : formatConversationTime(item.updatedAt)
        const status = item.connectionLabel || (agent ? assistantStatus(agent) : '')
        return <Fragment key={item.id}>
          {startsSection && <div className="ln-sidebar-section-head" role="presentation">
            {bot ? (english ? 'Bots' : '助手') : (english ? 'Chats' : '对话与群组')}
            {item === firstBot && navigation && <IconButton icon="plus" label={uiAttribute('新建助手')} onClick={navigation.onCreateAssistant}/>}
          </div>}
          <div className={`ln-conversation-row${primary ? ' ln-primary-hero' : ''}${selectedId === item.id ? ' is-selected' : ''} ${compact ? 'is-compact' : 'is-detailed'}`}
            data-sortable-id={primary ? undefined : item.id} {...sortable.bindItem(item.id)}
            data-unread={item.unread || undefined} data-pinned={item.pinned || undefined} data-working={item.working || undefined}>
            <button type="button" className="ln-conversation-main" onClick={() => onSelect(item)}
              aria-current={selectedId === item.id ? 'page' : undefined} title={title}
              aria-label={`${title}${primary ? `，${primaryBadge}` : ''}${item.unread ? `，${uiAttribute('有未读消息')}` : ''}${status ? `，${status}` : ''}${item.working ? `，${uiAttribute('正在工作')}` : ''}${waitingCount > 0 ? `，${uiAttribute('有 {0} 项等你处理', waitingCount)}` : ''}`}>
              {members ? <GroupAvatar title={title} members={members} size={compact ? 28 : 34} variant="composite"/>
                : <Avatar agent={agent} name={title} size={compact ? 28 : 34}
                    livingState={item.working ? 'working' : waitingCount > 0 ? 'blocked' : 'idle'}
                    idleAnimated={selectedId === item.id} showRunningDot={Boolean(item.working)}
                    showPendingDot={!item.working && waitingCount > 0}/>}
              <span className="ln-row-copy">
                <span className="ln-row-head"><strong>{title}</strong>
                  {primary && showPrimaryBadge && <em>{primaryBadge}</em>}{time && <time>{time}</time>}
                </span>
                <span>{primary ? [status, primaryRole || rowSubtitle(item, agent)].filter(Boolean).join(' · ') : rowSubtitle(item, agent)}</span>
              </span>
              <span className="ln-row-status" aria-hidden="true">
                {item.working && <i className="ln-working-dot"/>}
                {waitingCount > 0 && <em>{waitingCount}</em>}
                {item.unread && <i className="ln-unread-dot"/>}
              </span>
            </button>
            {moreButton(item, title)}
          </div>
        </Fragment>
      })}
      {!loading && rows.length === 0 && <Empty className="ln-sidebar-empty"><EmptyHeader><EmptyMedia variant="icon"><Icon name="chat" size={18}/></EmptyMedia><EmptyTitle>{uiAttribute('还没有对话')}</EmptyTitle><EmptyDescription>{uiAttribute('先新建一个助手或群聊')}</EmptyDescription></EmptyHeader></Empty>}
    </div>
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
    {navigation?.checklist && <SetupChecklist agents={agents} {...navigation.checklist}/>}
    {navigation && <footer className="ln-sidebar-account">
      <ProfileMenu theme={theme} {...navigation.profile}/>
      {navigation.updateBadge}
      <button type="button" ref={navigation.settingsRef} className="ln-icon-button" data-testid="sidebar-settings-trigger"
        aria-label={uiAttribute('设置')} title={`${uiAttribute('设置')} (${navigation.profile.shortcutKey}+,)`}
        aria-keyshortcuts="Control+, Meta+," aria-haspopup="dialog" onClick={navigation.onSettings}><Icon name="settings"/></button>
      <SidebarMenu theme={theme} label={english ? 'Apps and capabilities' : '应用与能力'} items={navigation.apps} appsRef={navigation.appsRef}/>
    </footer>}
    {menu && menuRow && <ContextActionMenu open anchor={menu.anchor} items={actions} theme={theme}
      title={rowTitle(menuRow, agents.find(agent => agent.agentId === menuRow.agentId))}
      onClose={() => setMenu(null)}/>}
  </aside>
}
