import { uiAttribute } from '../interface-language'

/**
 * Optional subagent usage display shared with the subagent activity line.
 *
 * `SubagentUsage` in `crates/loom-core/src/pi/subagent.rs` reports token counts that
 * may be absent or unknown (null). Only finite, non-negative numbers that were
 * actually reported are shown. `cacheReadTokens` and `contextTokens` have no
 * reliable common denominator here (the struct has no prompt-total field), so
 * this helper never synthesizes a cache ratio or percentage.
 */
export type SubagentUsage = {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  contextTokens?: number
  turns?: number
  costUsd?: number
}

const USAGE_COUNT_FIELDS = [
  'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'contextTokens', 'turns'
] as const

function knownCount(value: unknown): number | undefined {
  // Token/turn counters are whole non-negative integers; fractions cannot be real counts.
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** Keep only known usage facts from a raw projection object; null when none are known. */
export function knownSubagentUsage(raw: unknown): SubagentUsage | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const row = raw as Record<string, unknown>
  const usage: SubagentUsage = {}
  for (const field of USAGE_COUNT_FIELDS) {
    const value = knownCount(row[field])
    if (value !== undefined) usage[field] = value
  }
  const cost = row.costUsd
  if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) usage.costUsd = cost
  return Object.keys(usage).length > 0 ? usage : null
}

const numberFormat = new Intl.NumberFormat('zh-CN')
const formatCount = (value: number): string => numberFormat.format(value)

/** Compact known-only usage text. Unknown fields stay absent; no ratio is inferred. */
export function subagentUsageText(raw: unknown): string | null {
  const usage = knownSubagentUsage(raw)
  if (!usage) return null
  const parts: string[] = []
  if (usage.inputTokens !== undefined) parts.push(uiAttribute('输入 {0}', formatCount(usage.inputTokens)))
  if (usage.outputTokens !== undefined) parts.push(uiAttribute('输出 {0}', formatCount(usage.outputTokens)))
  if (usage.cacheReadTokens !== undefined) parts.push(uiAttribute('缓存读取 {0}', formatCount(usage.cacheReadTokens)))
  if (usage.cacheWriteTokens !== undefined) parts.push(uiAttribute('缓存写入 {0}', formatCount(usage.cacheWriteTokens)))
  if (usage.contextTokens !== undefined) parts.push(uiAttribute('上下文 {0}', formatCount(usage.contextTokens)))
  if (usage.turns !== undefined) parts.push(uiAttribute('{0} 轮', formatCount(usage.turns)))
  return parts.length > 0 ? parts.join(' · ') : null
}
