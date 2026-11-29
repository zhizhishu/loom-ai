import { describe, expect, it } from 'vitest'
import type { AgentProfile, ConversationItem } from './types'
import { sidebarVisibleItems } from './Sidebar'

// service.ts:167-176 给每个在职成员合成一行 `agent:<id>`（threadId === null）；真会话带 threadId。
const agents = [
  { agentId: 'hanzi', displayName: 'Hanzi', presence: 'present', removedAt: null },
  { agentId: 'luoke', displayName: 'Luoke', presence: 'present', removedAt: null, isUnusedLegacyPreset: true },
  { agentId: 'muwa', displayName: 'Muwa', presence: 'present', removedAt: null }
] as unknown as AgentProfile[]

const items: ConversationItem[] = [
  { id: 'thread-a', threadId: 'thread-a', agentId: 'hanzi', missionId: null, title: '网站改版', subtitle: '', unread: false, updatedAt: null },
  { id: 'agent:luoke', threadId: null, agentId: 'luoke', missionId: null, title: 'Luoke', subtitle: '助手', unread: false, updatedAt: null },
  { id: 'agent:hanzi', threadId: null, agentId: 'hanzi', missionId: null, title: 'Hanzi', subtitle: '助手', unread: false, updatedAt: null },
  { id: 'thread-luoke', threadId: 'thread-luoke', agentId: 'luoke', missionId: null, title: '和 Luoke 的历史', subtitle: '', unread: false, updatedAt: null }
]

describe('会话列表跟着名册投影走', () => {
  it('默认不列未使用旧预置的直接对话入口', () => {
    const rows = sidebarVisibleItems(items, agents, false)
    expect(rows.map(row => row.id)).toEqual(['thread-a', 'agent:hanzi', 'thread-luoke'])
    expect(rows).not.toBe(items)
    expect(items).toHaveLength(4)
  })

  it('真会话永不因本特性隐藏：隐藏助手不等于删历史', () => {
    const rows = sidebarVisibleItems(items, agents, false)
    expect(rows.some(row => row.id === 'thread-luoke')).toBe(true)
  })

  it('开关打开后入口行回来了，顺序不变', () => {
    expect(sidebarVisibleItems(items, agents, true).map(row => row.id))
      .toEqual(['thread-a', 'agent:luoke', 'agent:hanzi', 'thread-luoke'])
  })

  it('没有标记的成员时列表原样返回', () => {
    const plain = agents.filter(agent => agent.agentId !== 'luoke')
    expect(sidebarVisibleItems(items, plain, false).map(row => row.id)).toEqual(items.map(row => row.id))
  })

  it('没有归属助手的行（agentId 为 null）不受影响', () => {
    const orphan: ConversationItem = { id: 'thread-orphan', threadId: 'thread-orphan', agentId: null, missionId: null, title: '工作对话', subtitle: '', unread: false, updatedAt: null }
    expect(sidebarVisibleItems([orphan], agents, false).map(row => row.id)).toEqual(['thread-orphan'])
  })
})
