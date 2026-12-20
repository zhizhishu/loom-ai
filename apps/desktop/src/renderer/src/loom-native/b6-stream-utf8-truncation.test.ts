import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ThreadSnapshot } from '@contracts'
import { mergeLiveThinking, snapshotLiveThinking } from './ConversationView'
import { ThinkingBubbles } from './ThinkingBubble'
import { applyMaskedThoughtDelta, mergeUtf8OffsetText, preserveLiveTruncation } from './useLoomData'

const encoder = new TextEncoder()
const alphabet = Array.from('abxy09 éç中文测试🚀🐦𐐷\u0301\u200d')
const identity = { agentRunId: 'run', executionEpoch: 3, itemId: 'item' }
const running = new Set(['run'])

function random(seed: number): (bound: number) => number {
  let state = seed
  return bound => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) % bound
  }
}

function snapshot(rows: Record<string, unknown>[] = [], threadId = 'thread'): ThreadSnapshot {
  // These projections only consume the thread identity, active epoch and live rows.
  return {
    thread: { id: threadId }, agentRuns: [{ id: 'run', executionEpoch: 3, status: 'running' }], liveThinking: rows
  } as unknown as ThreadSnapshot
}

function delta(text: string, offset: number, truncated = false): Record<string, unknown> {
  return { ...identity, masked: true, masking: 'credential-redactor+tail-window/v1', text, offset, truncated }
}

describe('B6-03: UTF-8 byte-offset preview merging', () => {
  it('does not duplicate a covered suffix after a non-ASCII prefix', () => {
    expect(mergeUtf8OffsetText('éx', 'x', 2)).toBe('éx')
    expect(mergeUtf8OffsetText('🚀中文', '文🐦', 7)).toBe('🚀中文🐦')
    expect(mergeUtf8OffsetText('🚀中文', '中', 4)).toBe('🚀中文')
    expect(mergeUtf8OffsetText('a中', '🚀', 4)).toBe('a中🚀')
  })

  it('refuses gaps, conflicting overlap and offsets inside Unicode scalars', () => {
    for (const offset of [-1, NaN, Infinity, 1.5, 1, 2, 3, 5, 6, 8]) {
      expect(mergeUtf8OffsetText('🚀中', '尾', offset)).toBe('🚀中')
    }
    expect(mergeUtf8OffsetText('a中b', '中c', 1)).toBe('a中b')
    const before = snapshot([{ ...identity, text: '🚀中' }])
    expect(applyMaskedThoughtDelta(before, delta('尾', 9))).toBe(before)
    expect(applyMaskedThoughtDelta(before, delta('尾', 1))).toBe(before)
    const empty = snapshot()
    expect(applyMaskedThoughtDelta(empty, delta('尾', 14))).toBe(empty)
    expect(applyMaskedThoughtDelta(before, { ...delta('尾', 7), masked: false })).toBe(before)
    expect(applyMaskedThoughtDelta(before, { ...delta('尾', 7), executionEpoch: 2 })).toBe(before)
  })

  it('reconstructs exact prefixes for 256 seeded streams, overlap and late replays', () => {
    for (let seed = 1; seed <= 256; seed++) {
      const pick = random(seed)
      const chars = Array.from({ length: 8 + pick(50) }, () => alphabet[pick(alphabet.length)])
      const prefix = (end: number): string => chars.slice(0, end).join('')
      const bytes = [0]
      for (const char of chars) bytes.push(bytes[bytes.length - 1] + encoder.encode(char).length)
      let merged = ''
      let covered = 0
      const deliver = (from: number, to: number): void => {
        merged = mergeUtf8OffsetText(merged, chars.slice(from, to).join(''), bytes[from])
      }
      while (covered < chars.length) {
        const end = Math.min(chars.length, covered + 1 + pick(6))
        const start = pick(2) ? covered : pick(covered + 1)
        deliver(start, end)
        expect(merged, `seed ${seed}: advance ${start}..${end}`).toBe(prefix(end))
        // Same fragment then an arbitrary older subrange (possibly strictly internal).
        deliver(start, end)
        const older = pick(end)
        deliver(older, older + 1 + pick(end - older))
        expect(merged, `seed ${seed}: replay before ${end}`).toBe(prefix(end))
        covered = end
      }
      expect(merged).toBe(chars.join(''))
    }
  })
})

describe('B6-04: truncation follows the exact live identity through to its bubble', () => {
  it('renders a terminal bit from a covered replay without duplicating text, and keeps it sticky', () => {
    const before = snapshot([{ ...identity, text: 'éx' }])
    const clipped = applyMaskedThoughtDelta(before, delta('x', 2, true))
    const replay = applyMaskedThoughtDelta(clipped, delta('é', 0))
    expect(replay).toBe(clipped)
    const entries = mergeLiveThinking(new Map(), snapshotLiveThinking(replay), running).get('run')
    expect(entries).toHaveLength(1)
    expect(entries?.[0]).toMatchObject({ text: 'éx', truncated: true })
    const html = renderToStaticMarkup(createElement(ThinkingBubbles, { entries, live: true }))
    expect(html).toContain('ln-thinking-truncated')
  })

  it('carries truncation across a scoped gap repair without borrowing text or another epoch’s flag', () => {
    const clipped = applyMaskedThoughtDelta(snapshot(), delta('尾', 4, true))
    expect(snapshotLiveThinking(clipped)).toEqual([])
    const fromHost = snapshot([
      { ...identity, text: '🚀尾' }, { ...identity, itemId: 'other', text: '同轮' },
      { ...identity, executionEpoch: 4, text: '新轮' }
    ])
    const repaired = preserveLiveTruncation(clipped, fromHost)
    expect(snapshotLiveThinking(repaired).map(row => [row.text, row.truncated === true]))
      .toEqual([['🚀尾', true], ['同轮', false], ['新轮', false]])
    const otherThread = snapshot([{ ...identity, text: '另一个会话' }], 'another-thread')
    expect(preserveLiveTruncation(clipped, otherThread)).toBe(otherThread)
    expect(snapshotLiveThinking(preserveLiveTruncation(clipped, snapshot()))).toEqual([])
  })

  it('merges a partly overlapping live event and a sealed prefix into one flagged bubble', () => {
    const before = snapshot([{ ...identity, text: 'é🐦中' }])
    const after = applyMaskedThoughtDelta(before, delta('🐦中🚀', 2, true))
    const sealed = mergeLiveThinking(new Map(), [{ ...identity, text: 'é🐦', updatedAt: 't' }], running)
    const entries = mergeLiveThinking(sealed, snapshotLiveThinking(after), running).get('run')
    expect(entries).toHaveLength(1)
    expect(entries?.[0]).toMatchObject({ text: 'é🐦中🚀', truncated: true })
    expect(mergeLiveThinking(sealed, snapshotLiveThinking(after), new Set()).get('run')?.[0])
      .toMatchObject({ text: 'é🐦', truncated: false })
  })
})
