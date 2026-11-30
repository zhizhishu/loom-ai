import { describe, expect, it } from 'vitest'
import type { ThreadMessageAroundParams, ThreadMessageAroundSnapshot, ThreadMessageView, CoreMethod } from './index'

const CAMP_ID = 'rvcamp_01h47kvsy5fk1shh6w1g60eecf'

const message = (id: string, sequence: number): ThreadMessageView => ({
  id, sequence, timelineGlobalSequence: sequence, authorType: 'user', authorId: 'local_user',
  body: id, content: [{ kind: 'text', text: id }], attachments: [], quotes: [],
  addressMode: 'default', addressedAgentIds: [], sourceAgentRunId: null,
  replyToThreadMessageId: null, threadTurnId: null, presentation: null,
  createdAt: '2026-10-01T00:00:00Z', withdrawn: false, canWithdraw: false, version: 1
})

describe('Thread message anchored read contract', () => {
  it('keeps the closed method and unavailable response shape explicit', () => {
    const method: CoreMethod = 'thread.messages.around'
    const params: ThreadMessageAroundParams = {
      threadId: CAMP_ID,
      messageId: 'message-1'
    }
    const unavailable: ThreadMessageAroundSnapshot = {
      schemaVersion: 1,
      throughGlobalSequence: 42,
      threadId: CAMP_ID,
      anchorMessageId: 'message-1',
      sourceAvailable: false,
      nextMessageSequence: null,
      messages: []
    }

    expect(method).toBe('thread.messages.around')
    expect(params).toEqual({ threadId: CAMP_ID, messageId: 'message-1' })
    expect(unavailable).toEqual({
      schemaVersion: 1,
      throughGlobalSequence: 42,
      threadId: CAMP_ID,
      anchorMessageId: 'message-1',
      sourceAvailable: false,
      nextMessageSequence: null,
      messages: []
    })
  })

  it('keeps the anchor and both window edges explicit', () => {
    const available: ThreadMessageAroundSnapshot = {
      schemaVersion: 1,
      throughGlobalSequence: 42,
      threadId: CAMP_ID,
      anchorMessageId: 'message-2',
      sourceAvailable: true,
      nextMessageSequence: 4,
      messages: [message('message-1', 1), message('message-2', 2), message('message-3', 3)]
    }

    expect(available.anchorMessageId).toBe('message-2')
    expect(available.messages.map(item => item.sequence)).toEqual([1, 2, 3])
    expect(available.nextMessageSequence).toBe(4)
  })
})
