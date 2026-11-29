import { describe, expect, it } from 'vitest'
import type { AgentProfile } from './types'
import type { CollabCard } from './collaboration-board'
import { boardCardsFor, boardRoster } from './BotBoard'

const agents = [
  { agentId: 'hanzi', displayName: 'Hanzi', presence: 'present', removedAt: null, runtimeReadiness: { status: 'ready', blockers: [] } },
  { agentId: 'luoke', displayName: 'Luoke', presence: 'present', removedAt: null, isUnusedLegacyPreset: true, runtimeReadiness: { status: 'needs_attention', blockers: [] } },
  { agentId: 'muwa', displayName: 'Muwa', presence: 'present', removedAt: null, isUnusedLegacyPreset: true },
  { agentId: 'retired', displayName: 'Retired', presence: 'removed', removedAt: '2026-01-01' }
] as unknown as AgentProfile[]

const card = (patch: Partial<CollabCard> & Pick<CollabCard, 'key' | 'bucket'>): CollabCard => ({
  reason: undefined, missionTitle: null, taskTitle: null, ownerAgentId: null, ownerName: null,
  threadId: null, taskId: null, candidateId: null, progress: null, latestArtifactTitle: null,
  statusLabel: '进行中', ...patch
})

const cards: CollabCard[] = [
  card({ key: 'task:t1', bucket: 'working', ownerAgentId: 'luoke', ownerName: 'Luoke', taskTitle: '改登录页' }),
  card({ key: 'runtime:luoke', bucket: 'needsYou', reason: '出错', ownerAgentId: 'luoke', ownerName: 'Luoke', statusLabel: '运行需处理' }),
  card({ key: 'runtime:hanzi', bucket: 'needsYou', reason: '出错', ownerAgentId: 'hanzi', ownerName: 'Hanzi', statusLabel: '运行需处理' }),
  card({ key: 'mission:m1', bucket: 'needsYou', reason: '待批准', ownerAgentId: 'muwa', ownerName: 'Muwa' })
]

describe('看板「空闲 / 离线」列的是名册', () => {
  it('默认只列可见成员，已移除的不列', () => {
    expect(boardRoster(agents, false).map(agent => agent.agentId)).toEqual(['hanzi'])
  })

  it('开关打开后旧预置回到名册，顺序不变', () => {
    expect(boardRoster(agents, true).map(agent => agent.agentId)).toEqual(['hanzi', 'luoke', 'muwa'])
  })
})

describe('隐藏成员的「运行需处理」卡一并压制，工作卡保留', () => {
  it('默认丢掉 hidden 成员的 runtime: 卡，任务与 Mission 卡一张不少', () => {
    const kept = boardCardsFor(cards, agents, false).map(row => row.key)
    expect(kept).toEqual(['task:t1', 'runtime:hanzi', 'mission:m1'])
    expect(kept).not.toContain('runtime:luoke')
  })

  it('开关打开后 runtime: 卡回来，顺序不变', () => {
    expect(boardCardsFor(cards, agents, true).map(row => row.key))
      .toEqual(['task:t1', 'runtime:luoke', 'runtime:hanzi', 'mission:m1'])
  })

  it('没有标记的成员时卡片原样返回', () => {
    const plain = agents.filter(agent => agent.agentId !== 'luoke' && agent.agentId !== 'muwa')
    expect(boardCardsFor(cards, plain, false).map(row => row.key)).toEqual(cards.map(row => row.key))
  })

  it('没有负责人（ownerAgentId 为 null）的卡不会被误伤', () => {
    const orphan = [card({ key: 'mission:m2', bucket: 'needsYou', reason: '待批准' })]
    expect(boardCardsFor(orphan, agents, false).map(row => row.key)).toEqual(['mission:m2'])
  })
})
