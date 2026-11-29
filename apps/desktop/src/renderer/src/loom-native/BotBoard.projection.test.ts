import { describe, expect, it } from 'vitest'
import type { AgentProfile } from './types'
import { boardRoster } from './BotBoard'

// 看板直接使用调用方给的当前成员；已移除成员不进入名册。
const agents = [
  { agentId: 'nova', displayName: 'Nova', presence: 'present', removedAt: null, runtimeReadiness: { status: 'ready', blockers: [] } },
  { agentId: 'iris', displayName: 'Iris', presence: 'present', removedAt: null },
  { agentId: 'retired', displayName: 'Retired', presence: 'removed', removedAt: '2026-01-01' }
] as unknown as AgentProfile[]

describe('看板「空闲 / 离线」直接使用传入的名册', () => {
  it('只排除已移除成员，Core 给多少就列多少', () => {
    expect(boardRoster(agents).map(agent => agent.agentId)).toEqual(['nova', 'iris'])
  })

  it('不改入参数组与顺序', () => {
    const before = agents.map(agent => agent.agentId)
    boardRoster(agents)
    expect(agents.map(agent => agent.agentId)).toEqual(before)
  })
})
