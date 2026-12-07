import { describe, expect, it } from 'vitest'
import type { CoreMethod, ThreadOpenProjection } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { readLoomThreadSnapshot } from './useLoomData'

function reader(extra: Record<string, unknown> = {}): Pick<ThreadClient, 'request'> {
  const projection = {
    schemaVersion: 9,
    throughGlobalSequence: 1,
    thread: { id: 'thread-1' },
    members: [], membershipReconciliations: [], tasksEnabled: false, tasks: null,
    memberCreations: [], messages: [], messageDeliveries: [], turns: [], agentRuns: [],
    executionEvidence: [], agentRunFileChanges: [], approvals: [],
    ...extra
  } as unknown as ThreadOpenProjection
  return {
    request: async <T,>(method: CoreMethod): Promise<T> => {
      if (method === 'threads.open') return projection as T
      if (method === 'camps.memberTimeline') return [] as T
      throw new Error(`Unexpected read: ${method}`)
    }
  }
}

describe('readLoomThreadSnapshot', () => {
  it('preserves additive runtime projections from the authorized thread read', async () => {
    const liveThinking = [{ agentRunId: 'run-1', executionEpoch: 1, itemId: 'thought-1', text: '已遮蔽正文', updatedAt: '2026-01-01T00:00:00Z' }]
    const subagentActivity = [{ key: 'child-1', parentAgentRunId: 'run-1', status: 'running' }]
    const snapshot = await readLoomThreadSnapshot(reader({ liveThinking, subagentActivity }), 'thread-1')
    expect(snapshot).toMatchObject({ liveThinking, subagentActivity })
    expect(snapshot.timeline).toEqual([])
  })

  it('keeps old snapshots compatible and drops malformed optional arrays', async () => {
    const legacy = await readLoomThreadSnapshot(reader(), 'thread-1')
    expect(legacy).not.toHaveProperty('liveThinking')
    expect(legacy).not.toHaveProperty('subagentActivity')
    const malformed = await readLoomThreadSnapshot(reader({ liveThinking: 'raw delta', subagentActivity: {} }), 'thread-1')
    expect(malformed).not.toHaveProperty('liveThinking')
    expect(malformed).not.toHaveProperty('subagentActivity')
  })
})
