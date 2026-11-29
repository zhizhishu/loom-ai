import { describe, expect, it } from 'vitest'
import type { AgentProfile } from './types'
import { ownerFilterChoices } from './Inspector'

const agents = [
  { agentId: 'hanzi', displayName: 'Hanzi', presence: 'present', removedAt: null },
  { agentId: 'luoke', displayName: 'Luoke', presence: 'present', removedAt: null, isUnusedLegacyPreset: true },
  { agentId: 'mianzhi', displayName: 'Mianzhi', presence: 'present', removedAt: null, isUnusedLegacyPreset: true },
  { agentId: 'retired', displayName: 'Retired', presence: 'removed', removedAt: '2026-01-01' }
] as unknown as AgentProfile[]

describe('右栏「筛选负责人」跟着名册投影走', () => {
  it('默认不列未使用的旧预置，已移除的也不列', () => {
    expect(ownerFilterChoices(agents, false).map(agent => agent.agentId)).toEqual(['hanzi'])
  })

  it('开关打开后旧预置回到筛选候选', () => {
    expect(ownerFilterChoices(agents, true).map(agent => agent.agentId)).toEqual(['hanzi', 'luoke', 'mianzhi'])
  })

  it('标记缺失的成员照常出现（fail-open）', () => {
    const plain = [{ agentId: 'yezi', displayName: 'Yezi', presence: 'present', removedAt: null }] as unknown as AgentProfile[]
    expect(ownerFilterChoices(plain, false).map(agent => agent.agentId)).toEqual(['yezi'])
  })

  it('不改入参数组', () => {
    const before = agents.map(agent => agent.agentId)
    ownerFilterChoices(agents, false)
    expect(agents.map(agent => agent.agentId)).toEqual(before)
  })
})
