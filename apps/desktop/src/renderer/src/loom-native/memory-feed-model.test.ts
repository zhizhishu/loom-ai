import { describe, expect, it } from 'vitest'
import type { AgentProfile, MemoryRecord } from '@contracts'
import {
  buildMemoryOwnerPills, countRetiredMemories, filterMemoryFeed, formatMemoryRelativeTime,
  resolveSubmissionRetrievalKeys, suggestedRetrievalKeys
} from './memory-feed-model'

const at = '2026-12-01T10:00:00Z'
function agent(agentId: string, displayName: string, isBuiltinPiPrimary = false): AgentProfile {
  return { agentId, displayName, isBuiltinPiPrimary, avatarRef: null, accent: null, teamRole: '',
    professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '',
    defaultCapabilities: [], presence: 'present', runtimeConfiguration: null,
    runtimeReadiness: { status: 'runtime_not_configured', blockers: [] },
    memberOrder: 0, version: 1, createdAt: at, updatedAt: at, removedAt: null }
}
function row(id: string, patch: Partial<MemoryRecord> = {}): MemoryRecord {
  return { id, scope: 'companion', kind: 'agreement', creationOrigin: 'user', companionAgentId: 'a',
    relationshipAgentIds: [], direction: null, directedActorAgentId: null, lifecycle: 'active',
    currentRevisionId: 'r', currentBody: 'Weekly summary', currentBodyUtf8Bytes: 14, currentRetrievalKeys: [],
    reviewAfter: null, reviewDue: false, outgoingSuccessorIds: [], incomingPredecessorIds: [], version: 1,
    createdAt: at, updatedAt: at, retiredAt: null, forgottenAt: null, revisions: [], ...patch }
}
const agents = [agent('pi', 'Pi', true), agent('a', 'Nova'), agent('b', 'Nova')]
const labels = { all: 'All', unassigned: 'Unassigned', unknown: 'Unknown', fallbackAgent: (id: string) => `Former: ${id}` }
const legacy = row('legacy', { scope: 'hearth', companionAgentId: null, lifecycle: 'retired' })
const removed = row('removed', { companionAgentId: 'old', lifecycle: 'retired' })
const unknown = row('unknown', { scope: 'relationship', directedActorAgentId: 'b', direction: 'directed',
  relationshipAgentIds: ['a', 'old'], lifecycle: 'retired' })
const directed = row('directed', { scope: 'relationship', directedActorAgentId: 'b', direction: 'directed',
  relationshipAgentIds: ['a', 'b'] })
const forgotten = row('gone', { lifecycle: 'forgotten', scope: 'hearth' })
const all = { owner: 'all', lifecycle: 'all', search: '' } as const

describe('memory feed ownership', () => {
  it('keeps supplied assistant order and disambiguates names by ID; hides empty special groups', () => {
    const pills = buildMemoryOwnerPills([directed, forgotten], agents, labels)
    expect(pills.map(p => [p.key, p.count, p.label])).toEqual([
      ['all', 1, 'All'], ['agent:pi', 0, 'Pi'], ['agent:a', 0, 'Nova (a)'], ['agent:b', 1, 'Nova (b)']
    ])
    expect(pills[1]).toMatchObject({ agentId: 'pi', isBuiltinPiPrimary: true, agent: agents[0] })
    expect(pills[2].isBuiltinPiPrimary).toBe(false)
  })
  it('separates unassigned, unknown and removed owners and counts only retired rows in each', () => {
    const rows = [legacy, forgotten, unknown, directed, removed]
    const pills = buildMemoryOwnerPills(rows, agents, labels)
    expect(pills.map(p => p.key)).toEqual(['all', 'agent:pi', 'agent:a', 'agent:b', 'unassigned', 'agent:old', 'unknown'])
    expect(pills[0].count).toBe(4)
    expect(pills.find(p => p.key === 'agent:old')?.label).toBe('Former: old')
    for (const pill of pills) {
      const filtered = filterMemoryFeed(rows, agents, { ...all, owner: pill.key })
      expect(filtered).toHaveLength(pill.count)
      expect(countRetiredMemories(rows, pill.key, agents)).toBe(filtered.filter(m => m.lifecycle === 'retired').length)
    }
    expect(filterMemoryFeed(rows, agents, { ...all, owner: 'unassigned' })).toEqual([legacy])
    expect(filterMemoryFeed(rows, agents, { ...all, owner: 'unknown' })).toEqual([unknown])
    expect(countRetiredMemories(rows)).toBe(3)
    expect(countRetiredMemories(rows, 'agent:old')).toBe(1)
  })
  it('matches body, retrieval keys, translated kind and assistant without borrowing the counterparty', () => {
    const first = row('report', { currentRetrievalKeys: ['DayPlan'] })
    const other = row('other', { companionAgentId: 'pi', kind: 'lesson', lifecycle: 'retired', currentBody: 'Archive' })
    const rows = [first, other, directed, forgotten]
    expect(filterMemoryFeed(rows, agents, { ...all, owner: 'agent:a', search: '  WeeKLY  ' })).toEqual([first])
    expect(filterMemoryFeed(rows, agents, { ...all, search: 'YpLaN' })).toEqual([first])
    expect(filterMemoryFeed(rows, agents, { ...all, search: 'lesson', kindLabel: k => k === 'lesson' ? 'Lessons' : '' })).toEqual([other])
    expect(filterMemoryFeed(rows, agents, { ...all, search: 'Nova (b)' })).toEqual([directed])
    expect(filterMemoryFeed(rows, agents, { ...all, search: 'Nova', lifecycle: 'retired' })).toEqual([])
  })
  it('sorts instants newest first (not ISO strings), breaks ties by id, never mutates the source', () => {
    const a = row('a'), z = row('z', { updatedAt: '2026-12-01T18:00:00+08:00' })
    const newer = row('newer', { updatedAt: '2026-12-01T05:01:00-05:00' })
    const rows = Object.freeze([z, newer, a])
    expect(filterMemoryFeed(rows, agents, all)).toEqual([newer, a, z])
    expect(rows).toEqual([z, newer, a])
  })
})

const bytes = (s: string) => new TextEncoder().encode(s).length
const reserved = ['memory', 'remember', 'important', 'general', 'note', 'thing', 'stuff', '记忆', '重要', '通用', '其他']
function expectLegal(keys: readonly string[]): void {
  expect(keys.length).toBeGreaterThanOrEqual(1)
  expect(keys.length).toBeLessThanOrEqual(3)
  expect(new Set(keys).size).toBe(keys.length)
  expect(keys.reduce((total, key) => total + bytes(key), 0)).toBeLessThanOrEqual(48)
  for (const key of keys) {
    expect(bytes(key)).toBeGreaterThanOrEqual(2)
    expect(bytes(key)).toBeLessThanOrEqual(24)
    expect(key).not.toMatch(/[|\p{Cc}\p{Cs}]/u)
    expect(reserved).not.toContain(key.toLowerCase())
  }
}

describe('retrieval keys fit Core UTF-8 limits', () => {
  it('takes at most three distinct informative tokens and omits reserved words', () => {
    expect(suggestedRetrievalKeys('IMPORTANT | 记忆 \n Builder builder Release 方法 Later')).toEqual(['builder', 'release', '方法'])
    expect(suggestedRetrievalKeys('先给结论，再给建议')).toEqual(['先给结论', '再给建议'])
  })
  it('clips without splitting multibyte characters and honors the shared 48-byte budget', () => {
    const keys = suggestedRetrievalKeys('界'.repeat(10) + ' ' + '𠀀'.repeat(7) + ' extra')
    expect(keys).toEqual(['界'.repeat(8), '𠀀'.repeat(6)])
    expectLegal(keys)
    const mixed = suggestedRetrievalKeys('a'.repeat(23) + ' ' + 'b'.repeat(22) + ' ' + '界'.repeat(9))
    expect(mixed.at(-1)).toBe('界')
    expectLegal(mixed)
  })
  it.each(['', '!', '🔥⚠️🚀', 'A', '界', '\u0000|\u007f\u0080\u009f', '\ud800', ...reserved])('has a legal deterministic fallback for %j', body => {
    expectLegal(suggestedRetrievalKeys(body))
    expect(suggestedRetrievalKeys(body)).toEqual(suggestedRetrievalKeys(body))
  })
  it('prefers valid explicit keys and can preserve caller-verified unchanged keys', () => {
    const old = Object.freeze(['Manual Key'])
    expect(resolveSubmissionRetrievalKeys('draft', old, ['Ship', 'team'])).toEqual(['Ship', 'team'])
    expect(resolveSubmissionRetrievalKeys('original', old, [])).toEqual(['Manual Key'])
    expect(resolveSubmissionRetrievalKeys('Changed body')).toEqual(['changed', 'body'])
  })
  it('regenerates the entire array rather than submitting generic, damaged or over-budget keys', () => {
    const auto = ['quarterly', 'summary']
    for (const invalid of [['A'], [' NOTE '], ['a|b'], ['a\u007fb'], ['a\nb'], ['a\u0085b'], ['a\ud800b'], ['界'.repeat(9)],
      ['a'.repeat(24), 'b'.repeat(24), 'cc'], ['aa', 'bb', 'cc', 'dd']]) {
      expect(resolveSubmissionRetrievalKeys('Quarterly summary', invalid)).toEqual(auto)
      expect(resolveSubmissionRetrievalKeys('Quarterly summary', ['old'], invalid)).toEqual(auto)
    }
  })
})

describe('relative time uses local calendar boundaries and the injected clock', () => {
  const now = new Date(2026, 11, 20, 14, 0)
  const relative = (date: Date) => (['zh-CN', 'en'] as const).map(lang => formatMemoryRelativeTime(date.toISOString(), lang, now))
  it('handles sub-minute, minute, 59-minute and 60-minute edges', () => {
    expect(relative(new Date(now.getTime() - 59_999))).toEqual(['刚刚', 'Just now'])
    expect(relative(new Date(now.getTime() - 60_000))).toEqual(['1 分钟前', '1m ago'])
    expect(relative(new Date(now.getTime() - 3_599_999))).toEqual(['59 分钟前', '59m ago'])
    expect(relative(new Date(now.getTime() - 3_600_000))).toEqual(['今天 13:00', 'Today 13:00'])
  })
  it('formats same-day times and same-year / cross-year dates without UTC-dependent assertions', () => {
    expect(relative(new Date(2026, 11, 20, 7, 5))).toEqual(['今天 07:05', 'Today 07:05'])
    expect(relative(new Date(2026, 11, 19, 22))).toEqual(['12月19日', 'Dec 19'])
    expect(relative(new Date(2025, 11, 31, 22))).toEqual(['2025年12月31日', 'Dec 31, 2025'])
    expect(formatMemoryRelativeTime('invalid', 'en', now)).toBe('—')
  })
})
