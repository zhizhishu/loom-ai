import { describe, expect, it } from 'vitest'
import type { AgentProfile } from './types'
import { addMemberChoices, roomPickerAgents } from './RoomDialog'
import { composeGroupName } from './group-name'

// 群成员候选直接使用调用方给的当前成员；已移除成员不进入名册。
const agents = [
  { agentId: 'nova', displayName: 'Nova', presence: 'present', removedAt: null },
  { agentId: 'iris', displayName: 'Iris', presence: 'present', removedAt: null },
  { agentId: 'retired', displayName: 'Retired', presence: 'removed', removedAt: '2026-01-01' }
] as unknown as AgentProfile[]

describe('新对话的助手候选直接使用传入的名册', () => {
  it('只排除已移除成员，Core 给多少就列多少', () => {
    expect(roomPickerAgents(agents).map(agent => agent.agentId)).toEqual(['nova', 'iris'])
  })

  it('空名单也能安全返回', () => {
    expect(roomPickerAgents([])).toEqual([])
  })
})

describe('添加协作助手：先取名册，再排除已在群里的成员', () => {
  it('已在群里的人不再出现在候选里', () => {
    expect(addMemberChoices(agents, ['nova']).map(agent => agent.agentId)).toEqual(['iris'])
  })

  it('空 active 名单保留全部在职成员', () => {
    expect(addMemberChoices(agents, []).map(agent => agent.agentId)).toEqual(['nova', 'iris'])
  })

  it('空名单也能安全返回', () => {
    expect(addMemberChoices([], [])).toEqual([])
  })
})

describe('空群名按成员自动拼', () => {
  it('最多三个名字，用、连接', () => {
    expect(composeGroupName(['Nova', 'Iris'])).toBe('Nova、Iris')
    expect(composeGroupName(['Nova', 'Iris', 'Kai'])).toBe('Nova、Iris、Kai')
  })

  it('超过三人只报总数', () => {
    expect(composeGroupName(['Nova', 'Iris', 'Kai', 'Mika', 'Ren'])).toBe('Nova、Iris、Kai等5位')
  })

  it('按 80 字上限截断，空名单返回空串', () => {
    expect(composeGroupName([])).toBe('')
    expect(composeGroupName(['  '])).toBe('')
    expect(Array.from(composeGroupName(['x'.repeat(90)])).length).toBe(80)
  })
})
