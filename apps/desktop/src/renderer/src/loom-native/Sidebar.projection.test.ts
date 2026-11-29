import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentProfile, ConversationItem } from './types'
import { Sidebar } from './Sidebar'

// 头像走真实 MemberAvatar 会去读浏览器能力；这里只验证列表内容。
vi.mock('../MemberAvatar', async () => {
  const { createElement: h } = await import('react')
  return { MemberAvatar: (props: { displayName: string }) => h('span', { className: 'member-avatar' }, props.displayName) }
})

// Core 的 members.list 已过滤 luoke / muwa / mianzhi / qilu：入口行只由这份在职名册合成。
const agents = [
  { agentId: 'hanzi', displayName: 'Hanzi', presence: 'present', removedAt: null },
  { agentId: 'linxi', displayName: 'Linxi', presence: 'present', removedAt: null },
  { agentId: 'retired', displayName: 'Retired', presence: 'removed', removedAt: '2026-01-01' }
] as unknown as AgentProfile[]

const items: ConversationItem[] = [
  { id: 'thread-a', threadId: 'thread-a', agentId: 'hanzi', missionId: null, title: '网站改版', subtitle: '', unread: false, updatedAt: null },
  { id: 'agent:hanzi', threadId: null, agentId: 'hanzi', missionId: null, title: 'Hanzi', subtitle: '助手', unread: false, updatedAt: null },
  { id: 'agent:linxi', threadId: null, agentId: 'linxi', missionId: null, title: 'Linxi', subtitle: '助手', unread: false, updatedAt: null },
  { id: 'thread-orphan', threadId: 'thread-orphan', agentId: null, missionId: null, title: '工作对话', subtitle: '', unread: false, updatedAt: null }
]

const renderSidebar = () => renderToStaticMarkup(createElement(Sidebar, {
  agents, items, selectedId: 'thread-a', loading: false, onSelect: () => {}, onCreate: () => {}, onCollapse: () => {}
}))

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('会话列表直接使用 Core 过滤后的名册', () => {
  it('不摆四位旧预置，也不提供「显示已隐藏的预置成员」开关', () => {
    // 旧版本的持久化开关即使还留在本机，也不能让预置或开关回来。
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === 'loom.assistant.showHiddenPresets.v1' ? 'true' : null,
      setItem: () => undefined,
      removeItem: () => undefined
    })
    const html = renderSidebar()
    expect(html).toContain('Hanzi')
    expect(html).toContain('Linxi')
    expect(html).toContain('工作对话')
    expect(html).not.toContain('Luoke')
    expect(html).not.toContain('Muwa')
    expect(html).not.toContain('Mianzhi')
    expect(html).not.toContain('Qilu')
    expect(html).not.toContain('role="switch"')
    expect(html).not.toContain('显示已隐藏的预置成员')
    expect(html).not.toContain('位从未使用')
  })
})
