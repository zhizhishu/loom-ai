import { describe, expect, it } from 'vitest'
import type { AgentProfile } from './types'
import { addMemberChoices, roomPickerAgents } from './RoomDialog'

// Core 的 members.list 已过滤 luoke / muwa / mianzhi / qilu：前端只处理拿到的在职成员。
const agents = [
  { agentId: 'hanzi', displayName: 'Hanzi', presence: 'present', removedAt: null },
  { agentId: 'linxi', displayName: 'Linxi', presence: 'present', removedAt: null },
  { agentId: 'retired', displayName: 'Retired', presence: 'removed', removedAt: '2026-01-01' }
] as unknown as AgentProfile[]

describe('新对话的助手候选直接使用 Core 过滤后的名册', () => {
  it('只排除已移除成员，Core 给多少就列多少', () => {
    expect(roomPickerAgents(agents).map(agent => agent.agentId)).toEqual(['hanzi', 'linxi'])
  })

  it('空名单也能安全返回', () => {
    expect(roomPickerAgents([])).toEqual([])
  })
})

describe('添加协作助手：先取名册，再排除已在群里的成员', () => {
  it('已在群里的人不再出现在候选里', () => {
    expect(addMemberChoices(agents, ['hanzi']).map(agent => agent.agentId)).toEqual(['linxi'])
  })

  it('空 active 名单保留全部在职成员', () => {
    expect(addMemberChoices(agents, []).map(agent => agent.agentId)).toEqual(['hanzi', 'linxi'])
  })

  it('空名单也能安全返回', () => {
    expect(addMemberChoices([], [])).toEqual([])
  })
})
