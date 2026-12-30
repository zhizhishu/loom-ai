import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  addOutgoing,
  bindOutgoingThread,
  confirmOutgoing,
  createSendQueue,
  enqueueSendQueue,
  hasInFlightOutgoing,
  hasVisibleOutgoing,
  mergeRecoveredDraft,
  reconcileOutgoing,
  removeOutgoing,
  startOutgoing,
  unconfirmedInFlightIds,
  visibleOutgoingForItem,
  type OutgoingSend
} from './outgoing-sends'
import type { ConversationItem, ThreadSnapshot } from './types'

const item = (over: Partial<ConversationItem> = {}): ConversationItem => ({
  id: 'th-1', title: '与 Nova 的对话', subtitle: '', agentId: 'a1', threadId: 'th-1',
  missionId: null, unread: false, updatedAt: null, ...over
})

const send = (over: Partial<OutgoingSend> = {}): OutgoingSend => ({
  localId: 'out-1', originKey: 'th-1', itemId: 'th-1', threadId: 'th-1', agentId: 'a1',
  draft: { text: '补充', files: [] }, consume: true, status: 'queued', threadMessageId: null,
  baselineIds: [], createdAt: '2026-12-27T00:00:00.000Z', ...over
})

const snapshot = (over: Partial<ThreadSnapshot> = {}): ThreadSnapshot => ({
  schemaVersion: 9, throughGlobalSequence: 1,
  thread: { id: 'th-1', title: '与 Nova 的对话', defaultLeadAgentId: 'a1', projectPath: '/repo/app', projectBindingKind: 'directory', version: 1 },
  members: [], membershipReconciliations: [], tasksEnabled: false, tasks: [], memberCreations: [],
  messages: [], messageDeliveries: [], turns: [], agentRuns: [], executionEvidence: [],
  agentRunFileChanges: [], agentRunImages: [], approvals: [], contextManifests: [], actions: [], timeline: [],
  ...over
} as unknown as ThreadSnapshot)

const message = (id: string, body = '补充', authorType: 'user' | 'agent' | 'external_principal' = 'user') => ({
  id, sequence: 1, timelineGlobalSequence: null, authorType, authorId: authorType === 'user' ? 'local_user' : authorType === 'external_principal' ? 'other_user' : 'a1',
  authorDisplayName: null, sourceAgentRunId: null, body, content: { version: 2, segments: [] }, attachments: [],
  addressMode: 'default', addressedAgentIds: [], replyToThreadMessageId: null, threadTurnId: null,
  presentation: null, createdAt: '2026-12-27T00:00:01.000Z', withdrawn: false, canWithdraw: false, version: 1
}) as unknown as ThreadSnapshot['messages'][number]

describe('optimistic outgoing sends', () => {
  it('keeps two identical texts as two ordered rows, never merged by body', () => {
    let sends = addOutgoing([], send({ localId: 'out-1' }))
    sends = addOutgoing(sends, send({ localId: 'out-2' }))
    expect(sends.map(entry => entry.localId)).toEqual(['out-1', 'out-2'])
    expect(sends.map(entry => entry.draft.text)).toEqual(['补充', '补充'])
    expect(visibleOutgoingForItem(sends, item(), snapshot()).map(entry => entry.localId)).toEqual(['out-1', 'out-2'])
  })

  it('binds every queued first-send row to the created thread and keeps other conversations separate', () => {
    const agentRow = item({ id: 'agent:a1', threadId: null })
    let sends = addOutgoing([], send({ localId: 'out-1', originKey: 'agent:a1', itemId: 'agent:a1', threadId: null }))
    sends = addOutgoing(sends, send({ localId: 'out-2', originKey: 'agent:a1', itemId: 'agent:a1', threadId: null }))
    expect(visibleOutgoingForItem(sends, agentRow, null).map(entry => entry.localId)).toEqual(['out-1', 'out-2'])
    sends = bindOutgoingThread(sends, 'agent:a1', 'th-new')
    expect(sends.every(entry => entry.threadId === 'th-new')).toBe(true)
    expect(visibleOutgoingForItem(sends, item({ id: 'th-new', threadId: 'th-new' }), null).map(entry => entry.localId)).toEqual(['out-1', 'out-2'])
    expect(visibleOutgoingForItem(sends, item({ id: 'th-other', threadId: 'th-other' }), null)).toEqual([])
  })

  it('marks an in-flight row pending when another person writes first, without hiding their row', () => {
    let sends = addOutgoing([], send())
    sends = startOutgoing(sends, 'out-1', ['m-old'])
    const other = snapshot({ messages: [message('m-old'), message('m-other', '别人的消息', 'external_principal')] })
    expect(unconfirmedInFlightIds(sends, other)).toEqual(['out-1'])
    // No server message is hidden or replaced by the pending local row.
    expect(other.messages.map(row => row.id)).toEqual(['m-old', 'm-other'])
    expect(sends).toHaveLength(1)
  })

  it('keeps the server echo visible and drops only the local row when its receipt matches', () => {
    let sends = addOutgoing([], send())
    sends = startOutgoing(sends, 'out-1', ['m-old'])
    const echo = snapshot({ messages: [message('m-old'), message('m-new')] })
    expect(unconfirmedInFlightIds(sends, echo)).toEqual(['out-1'])
    sends = confirmOutgoing(sends, 'out-1', 'm-new')
    expect(visibleOutgoingForItem(sends, item(), echo)).toEqual([])
    expect(unconfirmedInFlightIds(sends, echo)).toEqual([])
  })

  it('keeps two identical in-flight texts distinct and pending until their own receipts', () => {
    let sends = addOutgoing([], send({ localId: 'out-1' }))
    sends = addOutgoing(sends, send({ localId: 'out-2' }))
    sends = startOutgoing(sends, 'out-1', ['m-old'])
    const echo1 = snapshot({ messages: [message('m-old'), message('m-1', '补充')] })
    expect(unconfirmedInFlightIds(sends, echo1)).toEqual(['out-1'])
    sends = confirmOutgoing(sends, 'out-1', 'm-1')
    sends = reconcileOutgoing(sends, 'th-1', new Set(['m-1']))
    expect(sends.map(entry => entry.localId)).toEqual(['out-2'])
    sends = startOutgoing(sends, 'out-2', ['m-old', 'm-1'])
    const echo2 = snapshot({ messages: [message('m-old'), message('m-1', '补充'), message('m-2', '补充')] })
    expect(unconfirmedInFlightIds(sends, echo2)).toEqual(['out-2'])
    sends = confirmOutgoing(sends, 'out-2', 'm-2')
    sends = reconcileOutgoing(sends, 'th-1', new Set(['m-2']))
    expect(sends).toEqual([])
  })

  it('keeps a confirmed row until the snapshot contains it, then reconciles by id', () => {
    let sends = addOutgoing([], send())
    sends = startOutgoing(sends, 'out-1', ['m-old'])
    sends = confirmOutgoing(sends, 'out-1', 'm-new')
    expect(sends).toHaveLength(1)
    expect(visibleOutgoingForItem(sends, item(), snapshot({ messages: [message('m-old')] }))).toHaveLength(1)
    sends = reconcileOutgoing(sends, 'th-other', new Set(['m-old', 'm-new']))
    expect(sends).toHaveLength(1)
    sends = reconcileOutgoing(sends, 'th-1', new Set(['m-old', 'm-new']))
    expect(sends).toEqual([])
  })

  it('treats multiple new user messages as pending rather than guessing which one is ours', () => {
    let sends = addOutgoing([], send())
    sends = startOutgoing(sends, 'out-1', ['m-old'])
    expect(unconfirmedInFlightIds(sends, snapshot({ messages: [message('m-old'), message('m-a'), message('m-b')] }))).toEqual(['out-1'])
    sends = confirmOutgoing(sends, 'out-1', 'm-a')
    expect(unconfirmedInFlightIds(sends, snapshot({ messages: [message('m-old'), message('m-a')] }))).toEqual([])
  })

  it('clears a same-id optimistic row when the authoritative message is withdrawn, filtering only at display', () => {
    let sends = addOutgoing([], send())
    sends = startOutgoing(sends, 'out-1', ['m-old'])
    const withdrawn = { ...message('m-withdrawn'), withdrawn: true } as ThreadSnapshot['messages'][number]
    const snap = snapshot({ messages: [message('m-old'), withdrawn] })
    expect(visibleOutgoingForItem(sends, item(), snap)).toHaveLength(1)
    sends = confirmOutgoing(sends, 'out-1', 'm-withdrawn')
    expect(visibleOutgoingForItem(sends, item(), snap)).toEqual([])
    expect(reconcileOutgoing(sends, 'th-1', new Set(['m-withdrawn']))).toEqual([])
  })

  it('tracks in-flight rows only for the selected conversation', () => {
    const sends = addOutgoing([], send())
    expect(hasInFlightOutgoing(sends, item(), snapshot())).toBe(true)
    expect(hasInFlightOutgoing(sends, item({ id: 'th-2', threadId: 'th-2' }), snapshot({ thread: { ...snapshot().thread, id: 'th-2' } }))).toBe(false)
    expect(removeOutgoing(sends, 'out-1')).toEqual([])
  })

  it('remembers an early echo across a thread switch or a later snapshot omitting it', () => {
    const sending = startOutgoing(addOutgoing([], send()), 'out-1', ['old'])
    const seen = reconcileOutgoing(sending, 'th-1', new Set(['old', 'early']))
    const later = reconcileOutgoing(seen, 'th-1', new Set(['old']))
    expect(confirmOutgoing(later, 'out-1', 'early')).toEqual([])
    expect(confirmOutgoing(later, 'out-1', 'different')).toHaveLength(1)
    const other = reconcileOutgoing(sending, 'th-other', new Set(['early']))
    expect(confirmOutgoing(other, 'out-1', 'early')).toHaveLength(1)
  })

  it('keeps a confirmed row visible for echo but out of the in-flight gate', () => {
    let sends = addOutgoing([], send())
    sends = startOutgoing(sends, 'out-1', ['m-old'])
    sends = confirmOutgoing(sends, 'out-1', 'm-new')
    const beforeEcho = snapshot({ messages: [message('m-old')] })
    expect(visibleOutgoingForItem(sends, item(), beforeEcho)).toHaveLength(1)
    expect(hasVisibleOutgoing(sends, item(), beforeEcho)).toBe(true)
    expect(hasInFlightOutgoing(sends, item(), beforeEcho)).toBe(false)
  })

  it('restores failed text into an empty draft and appends without overwriting a later draft', () => {
    const original = { text: '第一条', files: [], quote: null }
    expect(mergeRecoveredDraft({ text: '', files: [] }, original)).toEqual(original)
    expect(mergeRecoveredDraft({ text: '第二条', files: [] }, original)).toMatchObject({ text: '第二条\n\n第一条' })
    expect(mergeRecoveredDraft({ text: '第二条', files: [] }, { text: '第一条', files: [{} as File] })).toMatchObject({ text: '第二条', files: [] })
  })
})

describe('deferred send queue', () => {
  const deferred = <T,>() => {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }
  const tick = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve() }

  it('runs three plain sends strictly in order with a single thread creation', async () => {
    const queue = createSendQueue(null)
    const gates = [deferred<boolean>(), deferred<boolean>(), deferred<boolean>()]
    const started: string[] = []
    let created: string | null = null
    const done = gates.map((gate, index) => enqueueSendQueue(queue, async () => {
      if (index === 0) created = 'thread-new'
      started.push(`${index}:${created}`)
      return gate.promise
    }))
    await tick()
    expect(started).toEqual(['0:thread-new'])
    gates[0]!.resolve(true)
    await tick()
    expect(started).toEqual(['0:thread-new', '1:thread-new'])
    gates[1]!.resolve(true)
    await tick()
    expect(started).toEqual(['0:thread-new', '1:thread-new', '2:thread-new'])
    gates[2]!.resolve(true)
    await expect(Promise.all(done)).resolves.toEqual([true, true, true])
  })

  it('stops every successor after an unknown first receipt and never creates again', async () => {
    const queue = createSendQueue(null)
    const first = deferred<boolean>()
    const started: number[] = []
    const stopped: number[] = []
    const done = [0, 1, 2].map(index => enqueueSendQueue(queue, async () => {
      started.push(index)
      return index === 0 ? first.promise : true
    }, { onStopped: () => stopped.push(index) }))
    await tick()
    expect(started).toEqual([0])
    first.resolve(false)
    await expect(Promise.all(done)).resolves.toEqual([false, false, false])
    expect(started).toEqual([0])
    expect(stopped).toEqual([1, 2])
  })

  it('settles every queued row and halts successors when the first task rejects', async () => {
    const queue = createSendQueue('th-1')
    const first = deferred<boolean>()
    const started: number[] = []
    const stopped: number[] = []
    const done = [0, 1, 2].map(index => enqueueSendQueue(queue, async () => {
      started.push(index)
      return index === 0 ? first.promise : true
    }, { onStopped: () => stopped.push(index) }))
    await tick()
    expect(started).toEqual([0])
    first.reject(new Error('boom'))
    await expect(Promise.all(done)).resolves.toEqual([false, false, false])
    expect(started).toEqual([0])
    expect(stopped).toEqual([0, 1, 2])
    expect(queue.halted).toBe(true)
  })

  it('keeps separate conversations independent while switching and reports idle once', async () => {
    const a = createSendQueue('th-a')
    const b = createSendQueue('th-b')
    const gateA = deferred<boolean>()
    const gateB = deferred<boolean>()
    const started: string[] = []
    let idleA = 0
    const doneA = enqueueSendQueue(a, async () => { started.push('a'); return gateA.promise }, { onIdle: () => { idleA++ } })
    const doneB = enqueueSendQueue(b, async () => { started.push('b'); return gateB.promise })
    await tick()
    expect(started).toEqual(['a', 'b'])
    gateB.resolve(true)
    await expect(doneB).resolves.toBe(true)
    expect(started).toEqual(['a', 'b'])
    gateA.resolve(true)
    await expect(doneA).resolves.toBe(true)
    await tick()
    expect(idleA).toBe(1)
  })
})

describe('ordinary send vs explicit retry identity', () => {
  it('marks ordinary composer sends distinct while explicit retry paths keep old command reuse', () => {
    const app = readFileSync(new URL('./LoomApp.tsx', import.meta.url), 'utf8')
    const view = readFileSync(new URL('./ConversationView.tsx', import.meta.url), 'utf8')
    expect(app).toContain('options?.explicitRetry !== true')
    expect(app).toContain('explicitRetry: true')
    expect(view).toContain('onSend(composerRecipientsForSend(), true)')
    const sendComposerBody = view.match(/const sendComposer = \(\) => \{([\s\S]*?)\r?\n  \}/)?.[1]
    expect(sendComposerBody).toBeDefined()
    const body = sendComposerBody ?? ''
    expect(body).toContain('setParallelChoice(null)')
    expect(body.indexOf('setParallelChoice(null)')).toBeLessThan(body.indexOf('onSend(composerRecipientsForSend())'))
    expect(body.match(/onSend\(/g)).toHaveLength(1)
    expect(body.match(/onSend\(composerRecipientsForSend\(\)\)/g)).toHaveLength(1)
    expect(body).not.toContain('explicitRetry')
    expect(body).not.toContain(', true')
  })
})

describe('lazy overlay fallback', () => {
  it('keeps ordinary overlay loading silent and preserves the real chunk-load retry surface', () => {
    const source = readFileSync(new URL('./LoomApp.tsx', import.meta.url), 'utf8')
    expect(source).not.toContain('正在打开助手编辑…')
    expect(source).not.toContain('正在打开新工作…')
    expect(source).not.toContain('正在打开能力库…')
    expect(source).toContain('const AssistantStudio = lazySurface')
    expect(source).toContain('const CapabilityLibrary = lazySurface')
    expect(source).toContain('const RoomDialog = lazySurface')
    expect(source).toContain('function RetrySurface')
    expect(source).toContain('visitedPanels.members && <Suspense fallback={null}>')
  })
})
