import { describe, expect, it } from 'vitest'
import { parallelEligible, parallelPicks, parallelRecipients, type ParallelDraft, type ParallelMember } from './parallel-targets'

const members: ParallelMember[] = [
  { agentId: 'a1', displayName: 'Nova' },
  { agentId: 'a2', displayName: 'Iris' },
  { agentId: 'a3', displayName: 'Mira' }
]

const draft = (over: Partial<ParallelDraft> = {}): ParallelDraft => ({
  threadId: 'th-1',
  hasMention: false, hasQuote: false, hasFiles: false,
  composing: false, busy: false, error: false,
  activeAgentIds: [], ...over
})

describe('parallel-targets', () => {
  it('keeps only explicitly picked active members, deduped and in roster order', () => {
    expect(parallelPicks(['a3', 'a2', 'a2', 'stale', 'a3'], members)).toEqual(['a2', 'a3'])
  })

  it('allows a clean group draft with two or more active members and no active runs', () => {
    expect(parallelEligible(draft(), members)).toEqual({ ok: true })
    expect(parallelEligible(draft(), members.slice(0, 1))).toEqual({ ok: false, reason: 'roster' })
  })

  it('rejects mention, quote, files, IME, busy, loading, error, active runs, cross-thread and duplicate names', () => {
    expect(parallelEligible(draft({ hasMention: true }), members)).toEqual({ ok: false, reason: 'mention' })
    expect(parallelEligible(draft({ hasQuote: true }), members)).toEqual({ ok: false, reason: 'quote' })
    expect(parallelEligible(draft({ hasFiles: true }), members)).toEqual({ ok: false, reason: 'files' })
    expect(parallelEligible(draft({ composing: true }), members)).toEqual({ ok: false, reason: 'ime' })
    expect(parallelEligible(draft({ busy: true }), members)).toEqual({ ok: false, reason: 'busy' })
    expect(parallelEligible(draft({ error: true }), members)).toEqual({ ok: false, reason: 'error' })
    expect(parallelEligible(draft({ activeAgentIds: ['a1'] }), members)).toEqual({ ok: false, reason: 'active' })
    expect(parallelEligible(draft({ threadId: null }), members)).toEqual({ ok: false, reason: 'cross-thread' })
    expect(parallelEligible(draft(), [...members.slice(0, 2), { agentId: 'a9', displayName: ' nova ' }])).toEqual({ ok: false, reason: 'ambiguous-name' })
    expect(parallelEligible(draft(), [...members.slice(0, 2), { agentId: 'a9', displayName: '   ' }])).toEqual({ ok: false, reason: 'ambiguous-name' })
  })

  it('rejects duplicate or blank roster identities even when two other picks would be valid', () => {
    for (const agentId of ['a3', '', '   ', ' a3 ']) {
      const roster = [...members, { agentId, displayName: 'Vega' }]
      expect(parallelEligible(draft(), roster)).toEqual({ ok: false, reason: 'roster' })
      expect(parallelRecipients(['a1', 'a2'], roster)).toBeNull()
    }
  })

  it('rejects the whole batch when either the membership or profile is leaving or removed', () => {
    const changes: Partial<ParallelMember>[] = [
      { membershipStatus: 'left' }, { leaveRequestedAt: '2026-12-01T00:00:00Z' },
      { profilePresence: 'removed' }, { presence: 'removed' }, { removedAt: '2026-12-01T00:00:00Z' }
    ]
    for (const change of changes) {
      const roster = members.map(member => member.agentId === 'a3' ? { ...member, ...change } : member)
      expect(parallelEligible(draft(), roster)).toEqual({ ok: false, reason: 'roster' })
      expect(parallelRecipients(['a1', 'a2', 'a3'], roster)).toBeNull()
    }
  })

  it('builds one deduped recipient list for onSend and refuses fewer than two or stale ids', () => {
    expect(parallelRecipients(['a2', 'a1', 'a2'], members)).toEqual({
      memberAgentIds: ['a1', 'a2'], allMembers: false,
      mentions: [{ agentId: 'a1', displayName: 'Nova' }, { agentId: 'a2', displayName: 'Iris' }]
    })
    expect(parallelRecipients(['a1'], members)).toBeNull()
    expect(parallelRecipients(['a1', 'stale'], members)).toBeNull()
    expect(parallelRecipients(['stale-1', 'stale-2'], members)).toBeNull()
    // A removed third pick must reject the whole send, never silently deliver to the remaining two.
    expect(parallelRecipients(['a1', 'a2', 'removed'], members)).toBeNull()
    // Duplicate or blank display names cannot be addressed unambiguously.
    expect(parallelRecipients(['a1', 'a9'], [...members.slice(0, 2), { agentId: 'a9', displayName: ' nova ' }])).toBeNull()
    expect(parallelRecipients(['a1', 'a9'], [...members.slice(0, 2), { agentId: 'a9', displayName: '   ' }])).toBeNull()
  })
})
