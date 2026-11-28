import { describe, expect, it } from 'vitest'
import { agentRunPresentation, agentRunStateTag, agentRunWaitDetail } from './index'

const han = /\p{Script=Han}/u

describe('Run wait presentation', () => {
  it('labels the gateway family and unconfirmed action outcomes instead of a generic wait', () => {
    expect(agentRunPresentation({ status: 'waiting', waitReason: 'runtime_delivery' })).toEqual({ label: '等待网关投递', tone: 'attention' })
    expect(agentRunPresentation({ status: 'waiting', waitReason: 'runtime_delivery_recovery' })).toEqual({ label: '等待网关恢复', tone: 'attention' })
    expect(agentRunPresentation({ status: 'waiting', waitReason: 'action_execution' })).toEqual({ label: '等待动作执行结果', tone: 'attention' })
    expect(agentRunPresentation({ status: 'waiting', waitReason: 'unknown_action_outcome' })).toEqual({ label: '结果待确认', tone: 'danger' })
    expect(agentRunStateTag({ status: 'waiting', waitReason: 'unknown_action_outcome' })).toEqual({ tag: 'REVIEW', tone: 'danger' })
    // Codes without an explicit sentence stay honest rather than guessed.
    expect(agentRunPresentation({ status: 'waiting', waitReason: 'context_compaction' })).toEqual({ label: '等待处理', tone: 'attention' })
    expect(agentRunPresentation({ status: 'waiting', waitReason: 'unknown_reason' })).toEqual({ label: '等待处理', tone: 'attention' })
  })

  it('keeps a detail sentence for every wait code it classifies', () => {
    for (const reason of [
      'delivery_unknown', 'runtime_delivery', 'runtime_delivery_recovery', 'runtime_recovery',
      'network_recovery', 'network_recovery_blocked', 'recovery_blocked', 'unknown_action_outcome',
      'action_execution', 'context_compaction', 'skill_projection_drain', 'approval', 'user_input'
    ]) {
      const detail = agentRunWaitDetail(reason)
      expect(detail).not.toBeNull()
      expect(han.test(detail ?? '')).toBe(true)
    }
    expect(agentRunWaitDetail('runtime_delivery')).toContain('网关')
    expect(agentRunWaitDetail('runtime_delivery_recovery')).toContain('运行端')
    expect(agentRunWaitDetail('unknown_action_outcome')).toContain('不会盲目重发')
    expect(agentRunWaitDetail('recovery_blocked')).toContain('原请求不会自动重发')
    expect(agentRunWaitDetail('unknown_reason')).toBeNull()
    expect(agentRunWaitDetail(null)).toBeNull()
  })
})
