import { describe, expect, it } from 'vitest'
import { formatRunProgressSummary, type RunProgressCounts } from './run-progress-summary'

const counts = (over: Partial<RunProgressCounts> = {}): RunProgressCounts => ({
  stopping: 0, approval: 0, question: 0, queued: 0, running: 0, waiting: 0, ...over
})

describe('run progress summary formatting', () => {
  it('only says parallel when two distinct assistants are actually running', () => {
    const two = formatRunProgressSummary(counts({ running: 2, queued: 1, approval: 1 }), 2)
    expect(two).toBe('2 位助手正在并行 · 1 项排队中 · 1 项等待审批')
    expect(two).not.toContain('%')

    const same = formatRunProgressSummary(counts({ running: 2 }), 1)
    expect(same).toBe('2 项执行中')
    expect(same).not.toContain('并行')
  })

  it('formats only the states present in the existing counts', () => {
    expect(formatRunProgressSummary(counts({ running: 1, approval: 1, stopping: 1 }), 1))
      .toBe('1 项执行中 · 1 项等待审批 · 1 项正在停止')
    expect(formatRunProgressSummary(counts({ queued: 2 }), 0)).toBe('2 项排队中')
    expect(formatRunProgressSummary(counts({ waiting: 1 }), 0)).toBe('1 项等待处理')
    expect(formatRunProgressSummary(counts({ question: 1 }), 0)).toBe('1 项等你回答')
    expect(formatRunProgressSummary(counts(), 0)).toBe('')
  })
})
