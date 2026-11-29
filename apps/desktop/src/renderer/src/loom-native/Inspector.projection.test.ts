import { describe, expect, it } from 'vitest'
import type { AgentProfile } from './types'
import { ownerFilterChoices } from './Inspector'

// Core 的 members.list 已过滤 luoke / muwa / mianzhi / qilu：前端拿到的就是这份名单。
const agents = [
  { agentId: 'hanzi', displayName: 'Hanzi', presence: 'present', removedAt: null },
  { agentId: 'linxi', displayName: 'Linxi', presence: 'present', removedAt: null },
  { agentId: 'retired', displayName: 'Retired', presence: 'removed', removedAt: '2026-01-01' }
] as unknown as AgentProfile[]

describe('右栏「筛选负责人」直接使用 Core 过滤后的名册', () => {
  it('只排除已移除成员，Core 给多少就列多少', () => {
    expect(ownerFilterChoices(agents).map(agent => agent.agentId)).toEqual(['hanzi', 'linxi'])
  })

  it('不改入参数组', () => {
    const before = agents.map(agent => agent.agentId)
    ownerFilterChoices(agents)
    expect(agents.map(agent => agent.agentId)).toEqual(before)
  })
})
