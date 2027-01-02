import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AgentProfile, ConversationItem } from './types'
import { Sidebar } from './Sidebar'

// 头像走真实 MemberAvatar 会去读浏览器能力；这里只验证列表内容。
vi.mock('../MemberAvatar', async () => {
  const { createElement: h } = await import('react')
  return { MemberAvatar: (props: { displayName: string }) => h('span', { className: 'member-avatar' }, props.displayName) }
})

// 入口行直接使用调用方给的当前成员名册。
const agents = [
  { agentId: 'a-nova', displayName: 'Nova', presence: 'present', removedAt: null, memberOrder: 0 },
  { agentId: 'a-iris', displayName: 'Iris', presence: 'present', removedAt: null, memberOrder: 1, isBuiltinPiPrimary: true },
  { agentId: 'a-retired', displayName: 'Retired', presence: 'removed', removedAt: '2026-01-01' }
] as unknown as AgentProfile[]

const items: ConversationItem[] = [
  { id: 'thread-a', threadId: 'thread-a', agentId: 'a-nova', missionId: null, title: '网站改版', subtitle: '', unread: false, updatedAt: null },
  { id: 'agent:a-nova', threadId: null, agentId: 'a-nova', missionId: null, title: 'Nova', subtitle: '助手', unread: false, updatedAt: null },
  { id: 'agent:a-iris', threadId: null, agentId: 'a-iris', missionId: null, title: 'Iris', subtitle: '助手', unread: false, updatedAt: null },
  { id: 'thread-orphan', threadId: 'thread-orphan', agentId: null, missionId: null, title: '工作对话', subtitle: '', unread: false, updatedAt: null }
]

const renderSidebar = () => renderToStaticMarkup(createElement(Sidebar, {
  agents, items, selectedId: 'thread-a', loading: false, onSelect: () => {}, onCreate: () => {}, onCollapse: () => {}
}))

describe('会话列表直接使用传入的名册', () => {
  it('renders the conversation rows and live assistant entry rows as given', () => {
    const html = renderSidebar()
    expect(html).toContain('Nova')
    expect(html).toContain('Iris')
    expect(html).toContain('工作对话')
    expect(html).not.toContain('Retired')
  })

  it('shows the brand and section labels, reserving timestamps for chat rows', () => {
    const html = renderToStaticMarkup(createElement(Sidebar, {
      agents, items: items.map(item => ({ ...item, updatedAt: '2026-12-10T10:00:00Z' })), selectedId: null,
      loading: false, onSelect: vi.fn(), onCreate: vi.fn(), onCollapse: vi.fn()
    }))
    expect(html).toContain('class="ln-brand-mark"')
    expect(html).toContain('>助手</div>')
    expect(html).toContain('>对话与群组</div>')
    expect(html.match(/<time>/g)).toHaveLength(1)
  })

  it('lifts the flagged built-in assistant into a hero even when it is not first', () => {
    const html = renderSidebar()
    expect(html).toContain('ln-primary-hero')
    expect(html).toContain('Iris')
    expect(html).toContain('主助手')
    expect(html).toContain('ln-row-status')
    expect(html).not.toContain('Retired')
  })

  it('does not guess a hero from member order when no assistant carries the built-in flag', () => {
    const unflagged = agents.map(agent => ({ ...agent, isBuiltinPiPrimary: false }))
    const html = renderToStaticMarkup(createElement(Sidebar, {
      agents: unflagged, items, selectedId: 'thread-a', loading: false, onSelect: () => {}, onCreate: () => {}, onCollapse: () => {}
    }))
    expect(html).not.toContain('ln-primary-hero')
    expect(html).toContain('Nova')
    expect(html).toContain('Iris')
  })

  it('keeps working, waiting and unread state on the hero and rows', () => {
    const busy = items.map(item => item.id === 'agent:a-iris'
      ? { ...item, unread: true, working: true, waitingCount: 2 }
      : item.id === 'thread-a' ? { ...item, unread: true, working: true, waitingCount: 3 } : item)
    const html = renderToStaticMarkup(createElement(Sidebar, {
      agents, items: busy, selectedId: 'thread-a', loading: false, onSelect: () => {}, onCreate: () => {}, onCollapse: () => {}
    }))
    expect(html).toContain('ln-working-dot')
    expect(html).toContain('ln-unread-dot')
    expect(html).toContain('<em>2</em>')
    expect(html).toContain('<em>3</em>')
    expect(html).toContain('有 2 项等你处理')
    expect(html).toContain('正在工作')
    expect(html).toContain('有未读消息')
  })

  it('does not repeat the primary badge when the role already carries it', () => {
    const withRole = agents.map(agent => agent.agentId === 'a-iris' ? { ...agent, teamRole: '内置主助手' } : agent)
    const html = renderToStaticMarkup(createElement(Sidebar, {
      agents: withRole, items, selectedId: 'thread-a', loading: false, onSelect: () => {}, onCreate: () => {}, onCollapse: () => {}
    }))
    expect(html).toContain('ln-primary-hero')
    expect(html).toContain('内置主助手')
    expect(html).not.toContain('<em>主助手</em>')
  })
})
