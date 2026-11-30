import { useState } from 'react'
import type { HiddenThreadItem, AgentProfile, ConversationItem } from './types'
import { Avatar, LoomMark } from './Avatar'
import { GroupAvatar } from './GroupAvatar'
import { Icon, IconButton } from './icons'
import { sortConversationItems } from './conversation-order'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'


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
  if (days === 1) return '昨天'
  if (days < 7) return date.toLocaleDateString([], { weekday: 'short' })
  return date.toLocaleDateString([], { month: 'numeric', day: 'numeric', ...(date.getFullYear() === now.getFullYear() ? {} : { year: '2-digit' as const }) })
}

function assistantStatus(agent: AgentProfile): string {
  if (agent.presence === 'away') return '离开'
  if (agent.runtimeReadiness?.status === 'needs_attention') return '需处理'
  if (agent.runtimeReadiness?.status === 'ready' || agent.runtimeReadiness?.status === 'light_ready') return '在线'
  return agent.presence === 'present' ? '在线' : ''
}

export function Sidebar({ agents, items, selectedId, onSelect, onCreate, onCollapse, onEditAssistant, loading, groupRosters, hidden = [], onRestoreHidden }: {
  agents: AgentProfile[]; items: ConversationItem[]; selectedId: string | null; loading: boolean
  onSelect(item: ConversationItem): void
  /** 列表头的 ＋ 只开新群聊；新单聊是左侧 rail 那一个 ＋。 */
  onCreate(): void; onCollapse(): void; onEditAssistant?(agentId: string): void
  /** 已经读过的群成员名单（threadId → agentId）。只读缓存，挂一行不会发请求。 */
  groupRosters?: Readonly<Record<string, readonly string[]>>
  /** 隐藏列表（`threads.hiddenList`）：这些群不进主列表，只在底部「已隐藏」里。 */
  hidden?: readonly HiddenThreadItem[]
  /** 恢复：把群放回会话列表，群本身不动。 */
  onRestoreHidden?(threadId: string): void
}) {
  const [showHidden, setShowHidden] = useState(false)
  // 隐藏 = 从我的列表拿出去（Mikka 群行的 hidden，bot-list.tsx:54-55）：群还在，
  // 只是主列表不再列它，恢复后重新出现。
  const hiddenIds = new Set(hidden.map(row => row.id))
  const visible = items.filter(item => item.threadId === null || !hiddenIds.has(item.threadId))
  // 置顶 → 时间 → 名字；没有置顶事实时就是「最新在上，同一时间按名字」。
  const rows = sortConversationItems(visible)
  // PiBot hero：主助手先从普通列表里拿出来。这里只用现有 memberOrder 的首位
  // 和既有会话行；没有这条行就不造入口、不显示 hero。
  const primaryAgent = agents
    .filter(agent => agent.presence !== 'removed' && agent.removedAt === null)
    .sort((left, right) => left.memberOrder - right.memberOrder || left.agentId.localeCompare(right.agentId))[0]
  const primaryItem = primaryAgent ? rows.find(item => item.agentId === primaryAgent.agentId && item.missionId === null && item.threadId === null) : undefined
  const listRows = primaryItem ? rows.filter(item => item.id !== primaryItem.id) : rows
  const compact = rows.length > 8
  const groupMembers = (item: ConversationItem): AgentProfile[] | null => {
    const roster = item.threadId === null ? undefined : groupRosters?.[item.threadId]
    if (!roster || roster.length < 2) return null
    const found = roster
      .map(agentId => agents.find(agent => agent.agentId === agentId))
      .filter((agent): agent is AgentProfile => agent !== undefined)
    return found.length >= 2 ? found : null
  }
  return <aside className="ln-sidebar" aria-label="会话列表">
    <header className="ln-sidebar-head"><LoomMark/><div className="ln-sidebar-tools"><IconButton icon="panel" label="收起会话列表" onClick={onCollapse}/><IconButton icon="plus" label="新建群聊" onClick={onCreate}/></div></header>
    <div className="ln-conversations">
      {loading && items.length === 0 && <div className="ln-loading" role="status">正在读取会话…</div>}
      {primaryAgent && primaryItem && <div className={`ln-primary-hero ${selectedId === primaryItem.id ? 'is-selected' : ''}`}>
        <button type="button" className="ln-primary-hero-main" onClick={() => onSelect(primaryItem)} aria-current={selectedId === primaryItem.id ? 'page' : undefined}
          aria-label={`${primaryAgent.displayName}，${assistantStatus(primaryAgent) || '助手'}${primaryItem.unread ? '，有未读消息' : ''}`}>
          <Avatar agent={primaryAgent} size={48}/>
          <span className="ln-primary-copy"><strong>{primaryAgent.displayName}<em>主助手</em></strong><span>{primaryItem.subtitle || assistantStatus(primaryAgent) || '点击进入对话'}</span></span>
          {primaryItem.unread && <i className="ln-unread-dot" aria-label="有未读消息"/>}
        </button>
        {onEditAssistant && <button type="button" className="ln-conversation-edit ln-primary-edit" aria-label={`编辑助手：${primaryAgent.displayName}`}
          title="编辑这个助手的资料、能力和运行配置" onClick={() => onEditAssistant(primaryAgent.agentId)}>
          <Icon name="settings" size={14}/></button>}
      </div>}
      {listRows.map(item => {
        const members = groupMembers(item)
        const agent = agents.find(agent => agent.agentId === item.agentId)
        const time = formatConversationTime(item.updatedAt)
        const status = item.connectionLabel || (agent ? assistantStatus(agent) : '')
        return <div className={`ln-conversation-row${selectedId === item.id ? ' is-selected' : ''} ${compact ? 'is-compact' : 'is-detailed'}`} key={item.id}
          data-unread={item.unread || undefined} data-pinned={item.pinned || undefined} data-working={item.working || undefined}>
          <button type="button" className="ln-conversation-main" onClick={() => onSelect(item)}
            aria-current={selectedId === item.id ? 'page' : undefined} title={item.title}
            aria-label={`${item.title}${item.unread ? '，有未读消息' : ''}${status ? `，${status}` : ''}${item.working ? '，正在工作' : ''}${typeof item.waitingCount === 'number' && item.waitingCount > 0 ? `，${item.waitingCount} 项等待处理` : ''}`}>
            {members ? <GroupAvatar title={item.title} members={members} size={compact ? 28 : 34}/> : <Avatar agent={agent} name={item.title} size={compact ? 28 : 34}/>}
            <span className="ln-row-copy"><span className="ln-row-head"><strong>{item.title}</strong>{time && <time>{time}</time>}</span><span>{item.subtitle || '开始对话'}</span></span>
            <span className="ln-row-status" aria-hidden="true">
              {item.working && <i className="ln-working-dot"/>}
              {typeof item.waitingCount === 'number' && item.waitingCount > 0 && <em>{item.waitingCount}</em>}
              {item.unread && <i className="ln-unread-dot"/>}
            </span>
          </button>
          {onEditAssistant && item.agentId && agent && <button type="button"
            className="ln-conversation-edit" aria-label={`编辑助手：${agent.displayName || item.title}`}
            title="编辑这个助手的资料、能力和运行配置" onClick={() => onEditAssistant(item.agentId!)}>
            <Icon name="settings" size={14}/></button>}
        </div>
      })}
      {!loading && rows.length === 0 && <Empty className="ln-sidebar-empty"><EmptyHeader><EmptyMedia variant="icon"><Icon name="chat" size={18}/></EmptyMedia><EmptyTitle>还没有对话</EmptyTitle><EmptyDescription>先建一个群聊，或从左侧 ＋ 开始单聊。</EmptyDescription></EmptyHeader><EmptyContent><button type="button" onClick={onCreate}>新建群聊</button></EmptyContent></Empty>}
    </div>
    {hidden.length > 0 && <div className="ln-hidden">
      <button type="button" className="ln-hidden-toggle" aria-expanded={showHidden} onClick={() => setShowHidden(value => !value)}>
        <Icon name="panel" size={14}/><span>已隐藏</span><small>{hidden.length}</small>
      </button>
      {showHidden && <div className="ln-hidden-list" role="list" aria-label="已隐藏的群">
        {hidden.map(row => <div className="ln-hidden-row" role="listitem" key={row.id}>
          <span title={row.title}>{row.title}</span>
          <button type="button" className="ln-text-action" disabled={!onRestoreHidden} aria-label={`恢复：${row.title}`} onClick={() => onRestoreHidden?.(row.id)}>恢复</button>
        </div>)}
      </div>}
    </div>}
  </aside>
}
