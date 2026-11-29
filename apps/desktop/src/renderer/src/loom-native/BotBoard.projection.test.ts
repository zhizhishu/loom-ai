import { describe, expect, it } from 'vitest'
import type { AgentProfile } from './types'
import { boardRoster } from './BotBoard'

// Core 的 members.list 已过滤 luoke / muwa / mianzhi / qilu：前端只处理拿到的在职成员。
const agents = [
  { agentId: 'hanzi', displayName: 'Hanzi', presence: 'present', removedAt: null, runtimeReadiness: { status: 'ready', blockers: [] } },
  { agentId: 'linxi', displayName: 'Linxi', presence: 'present', removedAt: null },
  { agentId: 'retired', displayName: 'Retired', presence: 'removed', removedAt: '2026-01-01' }
] as unknown as AgentProfile[]

describe('看板「空闲 / 离线」直接使用 Core 过滤后的名册', () => {
  it('只排除已移除成员，Core 给多少就列多少', () => {
    expect(boardRoster(agents).map(agent => agent.agentId)).toEqual(['hanzi', 'linxi'])
  })

  it('不改入参数组与顺序', () => {
    const before = agents.map(agent => agent.agentId)
    boardRoster(agents)
    expect(agents.map(agent => agent.agentId)).toEqual(before)
  })
})
