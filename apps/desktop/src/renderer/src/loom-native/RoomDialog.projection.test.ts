import { describe, expect, it } from 'vitest'
import type { AgentProfile } from './types'
import { addMemberChoices, roomPickerAgents } from './RoomDialog'

const agents = [
  { agentId: 'hanzi', displayName: 'Hanzi', presence: 'present', removedAt: null },
  { agentId: 'luoke', displayName: 'Luoke', presence: 'present', removedAt: null, isUnusedLegacyPreset: true },
  { agentId: 'mianzhi', displayName: 'Mianzhi', presence: 'present', removedAt: null, isUnusedLegacyPreset: true },
  { agentId: 'retired', displayName: 'Retired', presence: 'removed', removedAt: '2026-01-01' }
] as unknown as AgentProfile[]

describe('新对话的助手候选跟着名册投影走', () => {
  it('默认不摆未使用的旧预置，已移除的也不列', () => {
    expect(roomPickerAgents(agents, false).map(agent => agent.agentId)).toEqual(['hanzi'])
  })

  it('开关打开后四位预置回到候选，已移除的仍然不列', () => {
    expect(roomPickerAgents(agents, true).map(agent => agent.agentId)).toEqual(['hanzi', 'luoke', 'mianzhi'])
  })

  it('标记缺失的成员一律照常显示', () => {
    const plain = [{ agentId: 'yezi', displayName: 'Yezi', presence: 'present', removedAt: null }] as unknown as AgentProfile[]
    expect(roomPickerAgents(plain, false).map(agent => agent.agentId)).toEqual(['yezi'])
  })
})

describe('添加协作助手：先投影名册，再排除已在群里的成员', () => {
  it('已在群里的人不再出现在候选里（成员关系优先于名册投影）', () => {
    expect(addMemberChoices(agents, ['hanzi'], false).map(agent => agent.agentId)).toEqual([])
    expect(addMemberChoices(agents, ['hanzi'], true).map(agent => agent.agentId)).toEqual(['luoke', 'mianzhi'])
  })

  it('已在群里的被隐藏预置不会被自己的投影藏掉（它是这个群的成员事实）', () => {
    const available = addMemberChoices(agents, ['luoke'], false)
    expect(available.map(agent => agent.agentId)).toEqual(['hanzi'])
  })

  it('空名单也能安全返回', () => {
    expect(addMemberChoices([], [], false)).toEqual([])
  })
})

// 已选中但尚未提交的成员不能被名册投影藏掉：切回隐藏开关后，用户勾中的人必须还在名单里
// （否则提交的是一个「看不见的选择」）。两个流共用同一规则：
// 建群/选助手 picker 传 draft.memberAgentIds，「添加协作助手」传当前勾选的 selected。
describe('已选中但未提交的成员在投影后仍然可见', () => {
  it('picker：默认隐藏时保留已选中的旧预置行', () => {
    expect(roomPickerAgents(agents, false, ['luoke']).map(agent => agent.agentId)).toEqual(['hanzi', 'luoke'])
    // 没传 keepAgentIds 时它仍然保持默认隐藏，保持原顺序。
    expect(roomPickerAgents(agents, false).map(agent => agent.agentId)).toEqual(['hanzi'])
  })

  it('picker：开关打开后全显，保留项不会重复出现', () => {
    expect(roomPickerAgents(agents, true, ['luoke']).map(agent => agent.agentId)).toEqual(['hanzi', 'luoke', 'mianzhi'])
  })

  it('添加协作助手：已勾选但未提交的成员留在候选里，且仍排除已在群里的成员', () => {
    expect(addMemberChoices(agents, ['hanzi'], false, ['luoke']).map(agent => agent.agentId)).toEqual(['luoke'])
    // 已在群里的被隐藏成员依旧是「成员事实」，不再作为新候选出现。
    expect(addMemberChoices(agents, ['luoke'], false, ['luoke']).map(agent => agent.agentId)).toEqual(['hanzi'])
    expect(addMemberChoices(agents, ['hanzi'], true, ['luoke']).map(agent => agent.agentId)).toEqual(['luoke', 'mianzhi'])
  })

  it('没有标记时保留参数不改变名单', () => {
    const plain = [
      { agentId: 'hanzi', displayName: 'Hanzi', presence: 'present', removedAt: null },
      { agentId: 'yezi', displayName: 'Yezi', presence: 'present', removedAt: null }
    ] as unknown as AgentProfile[]
    expect(roomPickerAgents(plain, false, ['yezi']).map(agent => agent.agentId)).toEqual(['hanzi', 'yezi'])
    expect(addMemberChoices(plain, [], false, ['yezi']).map(agent => agent.agentId)).toEqual(['hanzi', 'yezi'])
  })

  it('保留不存在的 id 不影响任何结果', () => {
    expect(roomPickerAgents(agents, false, ['ghost']).map(agent => agent.agentId)).toEqual(['hanzi'])
  })
})
