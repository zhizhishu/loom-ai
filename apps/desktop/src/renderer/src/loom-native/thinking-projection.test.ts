// 来源 pibot@6741737 web/src/Host.tsx:4535,6161-6163
import { describe, expect, it } from 'vitest'
import type { AgentRunExecutionEvidenceView } from '@contracts'
import {
  chatThinkingAnchors,
  chatThinkingByRun,
  chatThinkingEntries,
  chatThinkingGroups,
  thinkingEntryKey
} from './thinking-projection'
import type { ThinkingAnchorMessage, ThinkingAnchorRun } from './thinking-projection'

/** 一行 `threads.open` 的执行证据；只有 payload 一项是各用例真正要改的。 */
const row = (over: Partial<AgentRunExecutionEvidenceView> = {}): AgentRunExecutionEvidenceView => ({
  id: `ev-${String(over.eventType ?? 'agent.thought.block')}-${String(over.sequence ?? 1)}`,
  agentRunId: 'run-1',
  executionEpoch: 1,
  sequence: 1,
  eventType: 'agent.thought.block',
  kind: 'reasoning_summary',
  phase: 'completed',
  payload: { itemId: 'item-1', text: '想一想' },
  contentBlobId: null,
  contentByteCount: 0,
  isTruncated: false,
  occurredAt: '2026-11-27T10:00:00.000Z',
  ...over
} as unknown as AgentRunExecutionEvidenceView)

describe('chatThinkingEntries: 只认 Core 遮蔽后的思考块事件', () => {
  it('agent.thought.block / agent.reasoning.summary.block 之外的证据一行都不进聊天', () => {
    const entries = chatThinkingEntries([
      row({ sequence: 2, eventType: 'agent.thought.block' }),
      row({ sequence: 3, eventType: 'agent.reasoning.summary.block', payload: { itemId: 'item-2', text: '摘要正文' } }),
      row({ sequence: 4, eventType: 'agent.thought.delta' }),
      row({ sequence: 5, eventType: 'agent.reasoning.summary.delta' }),
      row({ sequence: 6, eventType: 'agent.text.delta' }),
      row({ sequence: 7, eventType: 'tool_call' })
    ])
    expect(entries.map(entry => entry.text)).toEqual(['想一想', '摘要正文'])
    expect(entries.map(entry => entry.itemId)).toEqual(['item-1', 'item-2'])
  })

  it('payload 不是 { itemId, text } 形状就跳过：不猜 blockId、不猜正文', () => {
    const entries = chatThinkingEntries([
      // PiBot 原生块形状（blockId）不是 Core 的公开行形状，照契约跳过。
      row({ sequence: 1, payload: { blockId: 'reasoning', text: 'HIDDEN_REASONING' } }),
      row({ sequence: 2, payload: { text: '没有 itemId' } }),
      row({ sequence: 3, payload: { itemId: 'item-2' } }),
      row({ sequence: 4, payload: { itemId: '', text: '空 itemId' } }),
      row({ sequence: 5, payload: { itemId: 'item-3', text: '' } }),
      row({ sequence: 6, payload: { itemId: 'item-4', text: '   \n  ' } }),
      row({ sequence: 7, payload: null }),
      row({ sequence: 8, payload: ['item-5', '数组不是形状'] }),
      row({ sequence: 9, payload: '<b>不是对象</b>' }),
      row({ sequence: 10, payload: { itemId: 'item-6', text: '<b>标记照原样留着</b>' } })
    ])
    expect(entries.map(entry => entry.itemId)).toEqual(['item-6'])
    // 正文原样保存：不 trim、不解 HTML、不转义成别的形态（渲染层的转义由 React 负责）。
    expect(entries[0].text).toBe('<b>标记照原样留着</b>')
  })

  it('同一稳定 id 多行时只留 sequence 更大的一条（重复行的防御性去重，不是来源优先级），行顺序不影响结果', () => {
    const older = row({ sequence: 4, payload: { itemId: 'item-1', text: '先到的一版' } })
    const newer = row({ sequence: 9, payload: { itemId: 'item-1', text: '更完整的一版' } })
    for (const evidence of [[older, newer], [newer, older], [older, newer, older]]) {
      const entries = chatThinkingEntries(evidence)
      expect(entries).toHaveLength(1)
      expect(entries[0].sequence).toBe(9)
      expect(entries[0].text).toBe('更完整的一版')
      expect(entries[0].key).toBe(thinkingEntryKey('run-1', 1, 'item-1'))
    }
  })

  it('同一份快照重复下发（同一行出现两次）也只有一个条目', () => {
    const one = row({ sequence: 7 })
    expect(chatThinkingEntries([one, one])).toHaveLength(1)
  })

  it('isTruncated 如实带进条目（截断只报事实，不提供「查看完整内容」出口）', () => {
    const entries = chatThinkingEntries([
      row({ sequence: 1, isTruncated: true }),
      row({ sequence: 2, payload: { itemId: 'item-2', text: '完整的一行' } })
    ])
    expect(entries.map(entry => entry.truncated)).toEqual([true, false])
  })

  it('executionEpoch 参与稳定 id：同名 itemId 跨轮次是两个条目，互不覆盖', () => {
    const entries = chatThinkingEntries([
      row({ sequence: 1, executionEpoch: 1, payload: { itemId: 'item-1', text: '第一轮' } }),
      row({ sequence: 2, executionEpoch: 2, payload: { itemId: 'item-1', text: '第二轮' } })
    ])
    expect(entries.map(entry => entry.executionEpoch)).toEqual([1, 2])
    expect(entries.map(entry => entry.text)).toEqual(['第一轮', '第二轮'])
    expect(entries[0].key).not.toBe(entries[1].key)
  })

  it('输出按 sequence 升序，与快照里行的先后无关', () => {
    const entries = chatThinkingEntries([
      row({ sequence: 30, payload: { itemId: 'c', text: '三' } }),
      row({ sequence: 10, payload: { itemId: 'a', text: '一' } }),
      row({ sequence: 20, payload: { itemId: 'b', text: '二' } })
    ])
    expect(entries.map(entry => entry.sequence)).toEqual([10, 20, 30])
    expect(entries.map(entry => entry.text)).toEqual(['一', '二', '三'])
  })

  it('空输入（没有证据 / 没打开会话）不产生任何条目', () => {
    expect(chatThinkingEntries([])).toEqual([])
    expect(chatThinkingEntries(null)).toEqual([])
    expect(chatThinkingEntries(undefined)).toEqual([])
    expect(chatThinkingGroups(null)).toEqual([])
    expect(chatThinkingByRun(undefined).size).toBe(0)
  })
})

describe('chatThinkingGroups / chatThinkingByRun: 按 run 分组给聊天流取用', () => {
  const evidence = [
    row({ sequence: 5, agentRunId: 'run-2', payload: { itemId: 'x', text: '第二个 run 的思考' } }),
    row({ sequence: 2, agentRunId: 'run-1', payload: { itemId: 'y', text: '第一个 run 先想' } }),
    row({ sequence: 3, agentRunId: 'run-1', payload: { itemId: 'z', text: '第一个 run 再想' } })
  ]

  it('按 agentRunId 分组，组内仍按 sequence 升序', () => {
    const groups = chatThinkingGroups(evidence)
    expect(groups.map(group => group.agentRunId)).toEqual(['run-1', 'run-2'])
    expect(groups[0].entries.map(entry => entry.text)).toEqual(['第一个 run 先想', '第一个 run 再想'])
    expect(groups[1].entries.map(entry => entry.text)).toEqual(['第二个 run 的思考'])
  })

  it('按 run 取气泡：没有思考块的 run 查不到，不会拿到别人家的正文', () => {
    const byRun = chatThinkingByRun(evidence)
    expect(byRun.get('run-1')?.map(entry => entry.itemId)).toEqual(['y', 'z'])
    expect(byRun.get('run-2')?.map(entry => entry.itemId)).toEqual(['x'])
    expect(byRun.get('run-3')).toBeUndefined()
  })
})

const anchorRun = (over: Partial<ThinkingAnchorRun> = {}): ThinkingAnchorRun => ({ id: 'run-1', anchorMessageId: null, ...over })
const anchorMessage = (over: Partial<ThinkingAnchorMessage> = {}): ThinkingAnchorMessage =>
  ({ id: 'm-1', sequence: 1, authorType: 'agent', sourceAgentRunId: 'run-1', ...over })

// 思考挂在**助手消息**上：主口径是 message.sourceAgentRunId === run.id（Core 的 anchorMessageId 是用户输入
// 消息，也可能是助手触发消息；缺少归属同样不能借用，找不到本 run 的回复一律改用壳）。
// 这段纯函数就是「挂哪条」的唯一判定口，所以口径要钉死。
describe('chatThinkingAnchors: 思考挂在哪条助手消息', () => {
  it('该 run 自己产出的助手回复优先', () => {
    const anchors = chatThinkingAnchors(
      [anchorRun({ anchorMessageId: 'm-user-1' })],
      [anchorMessage({ id: 'm-user-1', authorType: 'user', sourceAgentRunId: null }), anchorMessage({ id: 'm-agent-1', sequence: 2 })]
    )
    expect(anchors.get('run-1')).toBe('m-agent-1')
  })

  it('同一 run 有多条助手回复时挂最早那条（sequence 最小）', () => {
    const anchors = chatThinkingAnchors(
      [anchorRun()],
      [anchorMessage({ id: 'm-later', sequence: 7 }), anchorMessage({ id: 'm-first', sequence: 3 })]
    )
    expect(anchors.get('run-1')).toBe('m-first')
  })

  it('输入锚点不能证明回复归属：缺少归属的助手消息与用户输入都不锚', () => {
    const toUnownedAgent = chatThinkingAnchors(
      [anchorRun({ anchorMessageId: 'm-agent-9' })],
      [anchorMessage({ id: 'm-agent-9', sourceAgentRunId: null })]
    )
    expect(toUnownedAgent.has('run-1')).toBe(false)
    const toUser = chatThinkingAnchors(
      [anchorRun({ anchorMessageId: 'm-user-1' })],
      [anchorMessage({ id: 'm-user-1', authorType: 'user', sourceAgentRunId: null })]
    )
    expect(toUser.has('run-1')).toBe(false)
  })

  it('anchor 指向**别的 run 产出的回复**时不锚：不能把本 run 的思考并进别人的气泡', () => {
    const anchors = chatThinkingAnchors(
      [anchorRun({ anchorMessageId: 'm-agent-of-run-9' })],
      [anchorMessage({ id: 'm-agent-of-run-9', sourceAgentRunId: 'run-9' })]
    )
    expect(anchors.has('run-1')).toBe(false)
  })

  it('anchor 指向不在当前窗口的消息、或根本没有 anchor：不锚（调用方出壳）', () => {
    const anchors = chatThinkingAnchors(
      [anchorRun({ anchorMessageId: 'm-missing' }), anchorRun({ id: 'run-2' })],
      [anchorMessage({ id: 'm-agent-1', sourceAgentRunId: 'run-9' })]
    )
    expect(anchors.size).toBe(0)
  })

  it('用户消息自带的 sourceAgentRunId 不算助手回复', () => {
    const anchors = chatThinkingAnchors(
      [anchorRun()],
      [anchorMessage({ id: 'm-user-1', authorType: 'user' })]
    )
    expect(anchors.has('run-1')).toBe(false)
  })

  it('空输入不锚任何 run', () => {
    expect(chatThinkingAnchors([], []).size).toBe(0)
    expect(chatThinkingAnchors([anchorRun()], []).size).toBe(0)
  })
})
