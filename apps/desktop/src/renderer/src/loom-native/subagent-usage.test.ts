import { describe, expect, it } from 'vitest'
import { knownSubagentUsage, subagentUsageText } from './subagent-usage'

describe('optional subagent usage display', () => {
  it('shows only known token fields including cache reads and context without inventing a ratio', () => {
    const text = subagentUsageText({
      inputTokens: 12, outputTokens: 34, cacheReadTokens: 1234, cacheWriteTokens: 56,
      contextTokens: 5678, turns: 2, costUsd: 0.01
    })
    expect(text).toBe('输入 12 · 输出 34 · 缓存读取 1,234 · 缓存写入 56 · 上下文 5,678 · 2 轮')
    expect(text).not.toMatch(/[%％]/)
  })

  it('shows cache read and write counts with their real labels and never derives a hit ratio', () => {
    const text = subagentUsageText({ inputTokens: 40, cacheReadTokens: 40, cacheWriteTokens: 0, contextTokens: 100 })
    expect(text).toBe('输入 40 · 缓存读取 40 · 缓存写入 0 · 上下文 100')
    expect(text).not.toMatch(/[%％]/)
    expect(text).not.toContain('命中率')
  })

  it('keeps missing or malformed fields unknown instead of defaulting to zero', () => {
    expect(subagentUsageText({ cacheReadTokens: 0, contextTokens: 0, cacheWriteTokens: 0 })).toBe('缓存读取 0 · 缓存写入 0 · 上下文 0')
    expect(subagentUsageText({ cacheReadTokens: 7 })).toBe('缓存读取 7')
    expect(subagentUsageText({ contextTokens: 9 })).toBe('上下文 9')
    expect(subagentUsageText({ cacheReadTokens: null, contextTokens: -1, inputTokens: Number.NaN })).toBeNull()
    expect(subagentUsageText({ cacheReadTokens: 0.5, cacheWriteTokens: 1.5, inputTokens: 2.5 })).toBeNull()
    expect(subagentUsageText({ cacheReadTokens: Number.MAX_SAFE_INTEGER + 1 })).toBeNull()
    expect(subagentUsageText({ cacheReadTokens: '12' })).toBeNull()
    expect(subagentUsageText(null)).toBeNull()
    expect(subagentUsageText([])).toBeNull()
  })

  it('sanitizes raw projections to the known finite non-negative facts', () => {
    expect(knownSubagentUsage({
      inputTokens: 1, outputTokens: -2, cacheReadTokens: 3, contextTokens: Infinity, turns: 4, extra: 5
    })).toEqual({ inputTokens: 1, cacheReadTokens: 3, turns: 4 })
    expect(knownSubagentUsage({ costUsd: 0.5 })).toEqual({ costUsd: 0.5 })
    expect(knownSubagentUsage({ inputTokens: 0.5, cacheReadTokens: Number.MAX_SAFE_INTEGER + 1, costUsd: 0.5 })).toEqual({ costUsd: 0.5 })
    expect(subagentUsageText({ costUsd: 0.5 })).toBeNull()
    expect(knownSubagentUsage('not usage')).toBeNull()
  })
})
