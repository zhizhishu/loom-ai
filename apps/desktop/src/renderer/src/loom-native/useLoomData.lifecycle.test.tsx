// @vitest-environment happy-dom
/**
 * Hook-level lifecycle: the real `useLoomData` mounted in happy-dom, with only its *dependencies*
 * mocked (service reads, room port, mission-event predicate). No production code is touched.
 *
 * Timing is deterministic: fake timers + `advanceTimersByTimeAsync`, so the 200 ms reopen debounce
 * and the navigation coordinator's 120 ms debounce are *advanced*, never waited on. `threads.open`
 * reads are deferred by the harness, so "one read in flight at a time" is a hard assertion rather
 * than a guess.
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CoreEvent, CoreMethod, ThreadOpenProjection, ThreadSnapshot } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import type { ThreadClient } from '../camp-client'
import { snapshotLiveThinking, snapshotThinkingByRun, toolEvidenceRevision, useLoomData, type LoomData } from './useLoomData'
import type { ConversationItem } from './types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const service = vi.hoisted(() => ({
  bootstrapSelection: vi.fn(),
  conversationItems: vi.fn(),
  createThreadForAgent: vi.fn(),
  readAgents: vi.fn(),
  readMissions: vi.fn(),
  readNavigation: vi.fn(),
  readThreadSnapshot: vi.fn(),
  readWorkBundle: vi.fn(),
  sendThreadMessage: vi.fn(),
  steerTargetsFor: vi.fn()
}))
const rooms = vi.hoisted(() => ({ readHiddenRooms: vi.fn(), roomPort: vi.fn(), setRoomHidden: vi.fn() }))

vi.mock('./service', () => service)
vi.mock('./room-service', () => rooms)
// Mission refresh is a dependency of this hook, not the subject of these tests.
vi.mock('../useMissions', () => ({ shouldRefreshMissionsForEvent: () => false }))

const item = (threadId: string): ConversationItem => ({
  id: threadId, title: threadId, subtitle: '', agentId: 'a1', threadId,
  missionId: null, unread: false, updatedAt: null
})
const threadA = item('thread-a')
const threadB = item('thread-b')
const runningRun = { id: 'run-1', agentId: 'a1', status: 'running', executionEpoch: 1 }
const thoughtDelta = (text: string, offset: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  agentRunId: 'run-1', executionEpoch: 1, itemId: 'thought-1', offset, text,
  masked: true, masking: 'credential-redactor+tail-window/v1', ...over
})

type Projection = ThreadOpenProjection & Record<string, unknown>

const projectionPayload = (threadId: string, over: Record<string, unknown> = {}): Projection => ({
  schemaVersion: 9,
  throughGlobalSequence: 1,
  thread: { id: threadId, title: threadId },
  members: [], membershipReconciliations: [], tasksEnabled: false, tasks: [],
  memberCreations: [], messages: [], messageDeliveries: [], turns: [], agentRuns: [],
  executionEvidence: [], agentRunFileChanges: [], agentRunImages: [], approvals: [],
  ...over
} as unknown as Projection)

/** Mirrors `service.readThreadSnapshot`: it deliberately does NOT carry the additive runtime
 * projection fields — those must be restored by `readLoomThreadSnapshot` inside the hook. */
const baseSnapshot = (threadId: string, projection: Projection): ThreadSnapshot => ({
  schemaVersion: 36,
  throughGlobalSequence: projection.throughGlobalSequence,
  thread: projection.thread,
  members: [], membershipReconciliations: [], tasksEnabled: false,
  messages: [], messageDeliveries: [], turns: [],
  agentRuns: projection.agentRuns ?? [], executionEvidence: projection.executionEvidence ?? [],
  agentRunFileChanges: [], approvals: [], contextManifests: [], actions: [], timeline: []
} as unknown as ThreadSnapshot)

interface OpenRead {
  threadId: string
  settled: boolean
  resolve(value: unknown): void
  reject(error: unknown): void
}

function harness() {
  const opens: OpenRead[] = []
  const eventListeners: Array<(event: CoreEvent) => void> = []
  const invalidationListeners: Array<(change?: unknown) => void> = []
  const request = vi.fn(async (method: CoreMethod, params?: unknown) => {
    if (method === 'threads.open') {
      const threadId = String((params as { threadId?: unknown } | undefined)?.threadId ?? '')
      return await new Promise((resolve, reject) => {
        const read: OpenRead = {
          threadId,
          settled: false,
          resolve: value => { read.settled = true; resolve(value) },
          reject: error => { read.settled = true; reject(error) }
        }
        opens.push(read)
      })
    }
    if (method === 'camps.memberTimeline') return []
    throw new Error(`unexpected read: ${method}`)
  })
  const client = {
    request,
    onEvent: (listener: (event: CoreEvent) => void) => { eventListeners.push(listener); return () => undefined },
    onInvalidated: (listener: (change?: unknown) => void) => { invalidationListeners.push(listener); return () => undefined }
  } as unknown as ThreadClient
  return {
    client,
    request,
    opens,
    pending: (): OpenRead[] => opens.filter(read => !read.settled),
    event: (method: string, params: Record<string, unknown>): void => {
      for (const listener of eventListeners) listener({ method, params } as unknown as CoreEvent)
    },
    invalidate: (change?: unknown): void => { for (const listener of invalidationListeners) listener(change) }
  }
}

/** Advance fake timers (debounces included) and let React flush, twice so promise chains settle. */
async function settle(ms = 0): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
}

async function mount(client: ThreadClient): Promise<{ data(): LoomData; renders(): number; unmount(): Promise<void> }> {
  const host = document.createElement('div')
  document.body.append(host)
  const root: Root = createRoot(host)
  let latest: LoomData | null = null
  let renders = 0
  const Harness = (): null => {
    renders += 1
    latest = useLoomData({ client, desktop: null } as unknown as BusinessEnvironment)
    return null
  }
  await act(async () => { root.render(<Harness/>) })
  return {
    data: () => {
      if (!latest) throw new Error('hook not mounted')
      return latest
    },
    renders: () => renders,
    unmount: async () => { await act(async () => { root.unmount() }) }
  }
}

async function resolveOpen(read: OpenRead | undefined, payload: Projection): Promise<void> {
  expect(read).toBeDefined()
  await act(async () => { read!.resolve(payload) })
  await settle()
}

beforeEach(() => {
  // 只假造这四种定时器：去抖窗口靠 advance 推进，微任务与 setImmediate 保持真实，
  // React 的调度与 promise 链不会被假时钟扭曲。
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  service.readAgents.mockResolvedValue([])
  service.readMissions.mockResolvedValue([])
  service.readNavigation.mockResolvedValue({})
  service.conversationItems.mockReturnValue([threadA, threadB])
  service.bootstrapSelection.mockReturnValue(threadA)
  service.readWorkBundle.mockResolvedValue(null)
  service.createThreadForAgent.mockResolvedValue('thread-a')
  service.sendThreadMessage.mockResolvedValue(undefined)
  service.steerTargetsFor.mockImplementation((snapshot: ThreadSnapshot | null) => {
    const run = snapshot?.agentRuns.find(candidate => candidate.canSteer === true && candidate.status === 'queued' && candidate.executionEpoch === 0)
    return run ? [{ agentRunId: run.id, executionEpoch: run.executionEpoch }] : []
  })
  rooms.readHiddenRooms.mockResolvedValue([])
  rooms.roomPort.mockReturnValue({})
  rooms.setRoomHidden.mockResolvedValue(undefined)
  service.readThreadSnapshot.mockImplementation(async (
    reader: { request(method: CoreMethod, params?: unknown): Promise<unknown> },
    threadId: string
  ) => {
    const projection = await reader.request('threads.open', { threadId, traceId: 'trace' }) as Projection
    const timeline = await reader.request('camps.memberTimeline', { threadId }) as ThreadSnapshot['timeline']
    return { ...baseSnapshot(threadId, projection), timeline }
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  document.body.innerHTML = ''
})

/** Mount + finish the initial bootstrap read of thread-a. */
async function boot(initial: Projection = projectionPayload('thread-a')): Promise<{ h: ReturnType<typeof harness>; mounted: Awaited<ReturnType<typeof mount>> }> {
  const h = harness()
  const mounted = await mount(h.client)
  await settle()
  await settle()
  await settle()
  expect(h.opens[0]?.threadId).toBe('thread-a')
  await resolveOpen(h.opens[0], initial)
  await settle()
  expect(mounted.data().loading).toBe(false)
  return { h, mounted }
}

describe('useLoomData lifecycle', () => {
  it('explicit select keeps the additive runtime projections from the authorized thread read', async () => {
    const { h, mounted } = await boot()
    const liveThinking = [{ agentRunId: 'run-1', executionEpoch: 1, itemId: 'thought-1', text: '已遮蔽正文', updatedAt: 'ts-1' }]
    const subagentActivity = [{ key: 'call-1', parentAgentRunId: 'run-1', executionEpoch: 1, status: 'started' }]

    let pending!: Promise<void>
    await act(async () => { pending = mounted.data().select(threadB) })
    await settle()
    const open = h.opens.at(-1)
    expect(open?.threadId).toBe('thread-b')
    await resolveOpen(open, projectionPayload('thread-b', { liveThinking, subagentActivity }))
    await act(async () => { await pending })

    const snapshot = mounted.data().snapshot as ThreadSnapshot & Record<string, unknown>
    expect(snapshot.thread.id).toBe('thread-b')
    // service.ts drops these optional arrays; the hook's own reader must put them back.
    expect(snapshot.liveThinking).toEqual(liveThinking)
    expect(snapshot.subagentActivity).toEqual(subagentActivity)
    expect(mounted.data().loading).toBe(false)
    await mounted.unmount()
  })

  it('rapid runtime events coalesce into one reread and never overlap', async () => {
    const { h, mounted } = await boot()
    const before = h.opens.length

    for (let index = 0; index < 4; index += 1) {
      await act(async () => { h.event('thread.messages.changed', { threadId: 'thread-a' }) })
    }
    await settle(210)
    expect(h.opens.length).toBe(before + 1)
    expect(h.pending()).toHaveLength(1)

    // A second burst while the first reread is still in flight must wait for it.
    for (let index = 0; index < 4; index += 1) {
      await act(async () => { h.event('thread.messages.changed', { threadId: 'thread-a' }) })
    }
    await settle(210)
    expect(h.opens.length).toBe(before + 1)
    expect(h.pending()).toHaveLength(1)

    await resolveOpen(h.opens.at(-1), projectionPayload('thread-a', { throughGlobalSequence: 2 }))
    await settle(210)
    // Exactly one follow-up read; still one at a time.
    expect(h.opens.length).toBe(before + 2)
    expect(h.pending()).toHaveLength(1)
    await resolveOpen(h.opens.at(-1), projectionPayload('thread-a', { throughGlobalSequence: 3 }))
    await settle(210)
    expect(h.opens.length).toBe(before + 2)
    expect(mounted.data().snapshot?.throughGlobalSequence).toBe(3)
    await mounted.unmount()
  })

  it('foreign or flagless invalidations refresh navigation; a current-thread content-only one only rereads the thread', async () => {
    const { h, mounted } = await boot()
    const navigationReads = (): number => service.readNavigation.mock.calls.length
    const base = navigationReads()
    const opensBase = h.opens.length

    // 其他房间的写入：导航（以及导航刷新自己带来的会话重读）都发生了。
    await act(async () => { h.invalidate({ messages: [{ threadId: 'thread-other', indexChanged: false }] }) })
    await settle(200)
    expect(navigationReads()).toBe(base + 1)
    expect(h.opens.length).toBe(opensBase + 1)
    // 必须把这个重读解掉，否则协调器一直 inFlight，下一次导航刷新永远不会发生。
    await resolveOpen(h.opens.at(-1), projectionPayload('thread-a'))

    // 不带标志的旧式失效也可能是计划/候选/别的房间的写入。
    await act(async () => { h.invalidate(undefined) })
    await settle(200)
    expect(navigationReads()).toBe(base + 2)
    expect(h.opens.length).toBe(opensBase + 2)
    await resolveOpen(h.opens.at(-1), projectionPayload('thread-a'))

    // 基线紧接着 content-only 之前重置：它只该多一次会话重读，导航一个都不该多。
    const opensBeforeContentOnly = h.opens.length
    const navBeforeContentOnly = navigationReads()
    await act(async () => { h.invalidate({ messages: [{ threadId: 'thread-a', indexChanged: false }] }) })
    await settle(210)
    expect(navigationReads()).toBe(navBeforeContentOnly)
    expect(h.opens.length).toBe(opensBeforeContentOnly + 1)
    await resolveOpen(h.opens.at(-1), projectionPayload('thread-a'))
    await mounted.unmount()
  })

  it('a runtime reread that supersedes select still finishes the select loading state', async () => {
    const { h, mounted } = await boot()

    let pending!: Promise<void>
    await act(async () => { pending = mounted.data().select(threadB) })
    await settle()
    const selectRead = h.opens.at(-1)
    expect(selectRead?.threadId).toBe('thread-b')
    expect(mounted.data().loading).toBe(true)

    // A runtime notification for the newly selected room starts a newer read.
    await act(async () => { h.event('thread.messages.changed', { threadId: 'thread-b' }) })
    await settle(210)
    const runtimeRead = h.opens.at(-1)
    expect(runtimeRead).not.toBe(selectRead)
    expect(runtimeRead?.threadId).toBe('thread-b')

    await resolveOpen(runtimeRead, projectionPayload('thread-b', { throughGlobalSequence: 9 }))
    // The select read now resolves late with older data.
    await resolveOpen(selectRead, projectionPayload('thread-b', { throughGlobalSequence: 7 }))
    await act(async () => { await pending })
    await settle()

    // Stale select never writes, and loading still finishes.
    expect(mounted.data().snapshot?.throughGlobalSequence).toBe(9)
    expect(mounted.data().loading).toBe(false)
    await mounted.unmount()
  })

  it('keeps the created thread row and coherent selection when navigation omits it', async () => {
    const { h, mounted } = await boot()
    let opening!: Promise<void>
    await act(async () => { opening = mounted.data().openConversation('thread-c') })
    await settle()
    const open = h.opens.at(-1)
    expect(open?.threadId).toBe('thread-c')
    await resolveOpen(open, projectionPayload('thread-c', { thread: { id: 'thread-c', title: '新会话', defaultLeadAgentId: 'a1' } }))
    await act(async () => { await opening })
    expect(mounted.data().selectedId).toBe('thread-c')
    expect(mounted.data().snapshot?.thread.id).toBe('thread-c')
    expect(mounted.data().conversations.some(item => item.threadId === 'thread-c')).toBe(true)
    await mounted.unmount()
  })

  it('never falls back to the selected room agent for an explicit target', async () => {
    const { mounted } = await boot()
    await expect(mounted.data().send('x', [], undefined, undefined, {
      itemId: 'missing-row', threadId: null, agentId: null
    })).rejects.toThrow('请选择一位助手')
    expect(service.createThreadForAgent).not.toHaveBeenCalled()
    await mounted.unmount()
  })

  it('reuses the loaded/reloading same-thread snapshot instead of forcing another threads.open', async () => {
    const { h, mounted } = await boot()
    service.sendThreadMessage.mockResolvedValue({ threadMessageId: 'msg-2' })
    service.readThreadSnapshot.mockImplementation(async (
      reader: { request(method: CoreMethod, params?: unknown): Promise<unknown> },
      threadId: string
    ) => {
      const projection = await reader.request('threads.open', { threadId, traceId: 'trace' }) as Projection
      return { ...baseSnapshot(threadId, projection), members: projection.members, agentRuns: projection.agentRuns }
    })
    const queuedRun = {
      id: 'run-queued', agentId: 'a1', status: 'queued', canSteer: true, executionEpoch: 0, cancelRequestedAt: null
    }
    let selecting!: Promise<void>
    await act(async () => { selecting = mounted.data().select(threadA) })
    await settle()
    const selectRead = h.opens.at(-1)
    expect(selectRead?.threadId).toBe('thread-a')
    await resolveOpen(selectRead, projectionPayload('thread-a', { agentRuns: [queuedRun] }))
    await act(async () => { await selecting })
    const opensBeforeSend = h.opens.length
    let first!: Promise<unknown>
    await act(async () => {
      first = mounted.data().send('补充', [], undefined, undefined, {
        itemId: 'thread-a', threadId: 'thread-a', agentId: 'a1'
      })
    })
    await act(async () => { await first })
    expect(service.sendThreadMessage).toHaveBeenCalledWith(h.client, expect.objectContaining({
      threadId: 'thread-a', text: '补充',
      recipients: expect.objectContaining({ steerTargets: [{ agentRunId: 'run-queued', executionEpoch: 0 }] })
    }))
    // Only the post-receipt reload read exists; the send itself used the loaded snapshot.
    expect(h.opens.length).toBe(opensBeforeSend + 1)
    const reloadOpen = h.opens.at(-1)
    expect(reloadOpen?.settled).toBe(false)
    // A queued supplement reuses that in-flight reload snapshot without another read.
    let second!: Promise<unknown>
    await act(async () => {
      second = mounted.data().send('再补充', [], undefined, undefined, {
        itemId: 'thread-a', threadId: 'thread-a', agentId: 'a1', freshSteer: true
      })
    })
    await settle()
    expect(h.opens.length).toBe(opensBeforeSend + 1)
    await resolveOpen(reloadOpen, projectionPayload('thread-a', { agentRuns: [queuedRun] }))
    await act(async () => { await second })
    expect(service.sendThreadMessage).toHaveBeenCalledTimes(2)
    const after = h.opens.at(-1)
    if (after && !after.settled) await resolveOpen(after, projectionPayload('thread-a'))
    await mounted.unmount()
  })

  it('batches high-frequency masked thought deltas into one snapshot commit and keeps the static authority token', async () => {
    const { h, mounted } = await boot(projectionPayload('thread-a', { agentRuns: [runningRun] }))
    const before = mounted.data().snapshot as ThreadSnapshot
    const authority = toolEvidenceRevision(before)
    const renders = mounted.renders()

    await act(async () => {
      for (let index = 0; index < 20; index += 1) h.event('agent.thought.delta', thoughtDelta('a', index))
    })
    // Still inside the frame batch: no snapshot rebuild or render yet.
    expect(mounted.data().snapshot).toBe(before)
    expect(mounted.renders()).toBe(renders)

    await settle(16)
    const after = mounted.data().snapshot as ThreadSnapshot
    expect(after).not.toBe(before)
    expect(mounted.renders()).toBe(renders + 1)
    expect(toolEvidenceRevision(after)).toBe(authority)
    expect(snapshotThinkingByRun(after).get('run-1')?.[0]).toMatchObject({ text: 'a'.repeat(20) })

    // Replayed same-value and empty fragments do not rebuild or reread.
    await act(async () => {
      h.event('agent.thought.delta', thoughtDelta('a', 0))
      h.event('agent.thought.delta', thoughtDelta('', 20))
    })
    await settle(16)
    expect(mounted.data().snapshot).toBe(after)
    expect(mounted.renders()).toBe(renders + 1)

    // An older execution epoch can never amend this run: no rebuild and no reread.
    const opens = h.opens.length
    await act(async () => { h.event('agent.thought.delta', thoughtDelta('污染', 0, { executionEpoch: 0 })) })
    await settle(16)
    await settle(210)
    expect(mounted.data().snapshot).toBe(after)
    expect(mounted.renders()).toBe(renders + 1)
    expect(h.opens.length).toBe(opens)
    await mounted.unmount()
  })

  it('flushes pending thought deltas before approval/reopen events instead of waiting for the batch window', async () => {
    const { h, mounted } = await boot(projectionPayload('thread-a', { agentRuns: [runningRun] }))
    const before = mounted.data().snapshot as ThreadSnapshot
    const renders = mounted.renders()

    await act(async () => {
      h.event('agent.thought.delta', thoughtDelta('即时', 0))
      h.event('thread.messages.changed', { threadId: 'thread-a' })
    })
    const after = mounted.data().snapshot as ThreadSnapshot
    expect(after).not.toBe(before)
    expect(mounted.renders()).toBe(renders + 1)
    expect(snapshotThinkingByRun(after).get('run-1')?.[0]?.text).toBe('即时')

    await settle(210)
    expect(h.pending()).toHaveLength(1)
    await resolveOpen(h.opens.at(-1), projectionPayload('thread-a', { agentRuns: [runningRun] }))
    await settle(16)
    await mounted.unmount()
  })

  it('drops pending live thoughts when switching threads and ignores old-thread deltas', async () => {
    const { h, mounted } = await boot(projectionPayload('thread-a', { agentRuns: [runningRun] }))
    await act(async () => { h.event('agent.thought.delta', thoughtDelta('旧会话', 0)) })

    let selecting!: Promise<void>
    await act(async () => { selecting = mounted.data().select(threadB) })
    expect(mounted.data().snapshot).toBeNull()
    await settle(16)
    expect(mounted.data().snapshot).toBeNull()

    const open = h.opens.at(-1)
    expect(open?.threadId).toBe('thread-b')
    const liveB = [{ agentRunId: 'run-b', executionEpoch: 2, itemId: 'thought-b', text: '新会话', updatedAt: 'ts' }]
    await resolveOpen(open, projectionPayload('thread-b', {
      agentRuns: [{ id: 'run-b', agentId: 'a1', status: 'running', executionEpoch: 2 }],
      liveThinking: liveB
    }))
    await act(async () => { await selecting })
    const snapshotB = mounted.data().snapshot as ThreadSnapshot
    expect(snapshotB.thread.id).toBe('thread-b')
    expect(snapshotThinkingByRun(snapshotB).has('run-1')).toBe(false)
    expect(snapshotThinkingByRun(snapshotB).get('run-b')?.[0]?.text).toBe('新会话')

    const renders = mounted.renders()
    await act(async () => { h.event('agent.thought.delta', thoughtDelta('旧污染', 0)) })
    await settle(16)
    expect(mounted.data().snapshot).toBe(snapshotB)
    expect(mounted.renders()).toBe(renders)
    await mounted.unmount()
  })

  it('does not flash a late thought fragment after a verified terminal event, and confirms it only through the authorized read', async () => {
    const { h, mounted } = await boot(projectionPayload('thread-a', { agentRuns: [runningRun] }))
    const before = mounted.data().snapshot as ThreadSnapshot
    const renders = mounted.renders()

    await act(async () => {
      h.event('agent_run.terminal', { threadId: 'thread-a', agentRunId: 'run-1' })
      h.event('agent.thought.delta', thoughtDelta('迟到尾字', 0))
    })
    // Inside the 16 ms batch window: the invalidated tail is blocked and no terminal state is fabricated.
    await settle(16)
    expect(mounted.data().snapshot).toBe(before)
    expect(mounted.renders()).toBe(renders)
    expect(mounted.data().snapshot?.agentRuns.find(run => run.id === 'run-1')?.status).toBe('running')

    // The verified terminal schedules exactly one authorized reread; only that snapshot settles it.
    await settle(210)
    const open = h.opens.at(-1)
    expect(open?.threadId).toBe('thread-a')
    const stillRunning = projectionPayload('thread-a', { agentRuns: [runningRun], throughGlobalSequence: 2 })
    await resolveOpen(open, stillRunning)
    expect(mounted.data().snapshot?.agentRuns.find(run => run.id === 'run-1')?.status).toBe('running')

    const lateRenders = mounted.renders()
    const opensBeforeLate = h.opens.length
    await act(async () => { h.event('agent.thought.delta', thoughtDelta('仍未封口', 0)) })
    await settle(16)
    await settle(210)
    expect(mounted.renders()).toBe(lateRenders)
    expect(snapshotThinkingByRun(mounted.data().snapshot).get('run-1')).toBeUndefined()
    expect(h.opens.length).toBe(opensBeforeLate)

    // A second verified terminal notification schedules the next authorized confirmation.
    await act(async () => { h.event('agent_run.terminal', { threadId: 'thread-a', agentRunId: 'run-1' }) })
    await settle(210)
    const confirm = h.opens.at(-1)
    expect(h.opens.length).toBe(opensBeforeLate + 1)
    expect(confirm?.threadId).toBe('thread-a')
    const terminalRun = { id: 'run-1', agentId: 'a1', status: 'succeeded', executionEpoch: 1 }
    await resolveOpen(confirm, projectionPayload('thread-a', { agentRuns: [terminalRun], throughGlobalSequence: 3 }))
    expect(mounted.data().snapshot?.agentRuns.find(run => run.id === 'run-1')?.status).toBe('succeeded')
    await mounted.unmount()
  })

  it('ignores an unverified terminal epoch and keeps accepting the current run fragments', async () => {
    const { h, mounted } = await boot(projectionPayload('thread-a', { agentRuns: [runningRun] }))
    await act(async () => {
      h.event('agent_run.terminal', { threadId: 'thread-a', agentRunId: 'run-1', executionEpoch: 0 })
      h.event('agent.thought.delta', thoughtDelta('当前代仍有效', 0))
    })
    await settle(16)
    expect(snapshotThinkingByRun(mounted.data().snapshot).get('run-1')?.[0]?.text).toBe('当前代仍有效')
    await mounted.unmount()
  })

  it('keeps pending final thoughts through a terminal event and replaces them with the authoritative sealed backfill', async () => {
    const { h, mounted } = await boot(projectionPayload('thread-a', { agentRuns: [runningRun] }))
    const before = mounted.data().snapshot as ThreadSnapshot

    await act(async () => {
      h.event('agent.thought.delta', thoughtDelta('最终实时', 0, { truncated: true }))
      h.event('agent_run.terminal', { threadId: 'thread-a', agentRunId: 'run-1' })
    })
    const live = mounted.data().snapshot as ThreadSnapshot
    expect(live).not.toBe(before)
    expect(snapshotThinkingByRun(live).get('run-1')?.[0]).toMatchObject({ text: '最终实时', truncated: true })

    await settle(210)
    const open = h.opens.at(-1)
    expect(open?.threadId).toBe('thread-a')
    const evidence = [{
      agentRunId: 'run-1', executionEpoch: 1, eventType: 'agent.thought.block',
      payload: { itemId: 'thought-1', text: '权威封口' }, occurredAt: 't', sequence: 1
    }]
    const terminalRun = { id: 'run-1', agentId: 'a1', status: 'succeeded', executionEpoch: 1 }
    const staleLive = [{ agentRunId: 'run-1', executionEpoch: 1, itemId: 'thought-1', text: '旧实时', updatedAt: 't' }]
    await resolveOpen(open, projectionPayload('thread-a', {
      agentRuns: [terminalRun], executionEvidence: evidence, liveThinking: staleLive
    }))
    const terminal = mounted.data().snapshot as ThreadSnapshot
    expect(terminal.thread.id).toBe('thread-a')
    const entries = snapshotThinkingByRun(terminal).get('run-1')
    expect(entries).toHaveLength(1)
    expect(entries?.[0]).toMatchObject({ text: '权威封口' })
    expect(snapshotLiveThinking(terminal)[0]).toMatchObject({ text: '旧实时', truncated: true })

    // A late fragment for the finished run cannot rebuild or re-enter the transcript.
    const renders = mounted.renders()
    await act(async () => { h.event('agent.thought.delta', thoughtDelta('迟到', 0)) })
    await settle(16)
    expect(mounted.data().snapshot).toBe(terminal)
    expect(mounted.renders()).toBe(renders)
    await mounted.unmount()
  })

  it('keeps the newer same-thread reload reusable when an older overlapping read settles first', async () => {
    const { h, mounted } = await boot()
    service.sendThreadMessage.mockResolvedValue({ threadMessageId: 'msg-3' })
    const queuedRun = {
      id: 'run-queued', agentId: 'a1', status: 'queued', canSteer: true, executionEpoch: 0, cancelRequestedAt: null
    }

    let older!: Promise<void>
    await act(async () => { older = mounted.data().openConversation('thread-a') })
    await settle()
    const olderRead = h.opens.at(-1)
    expect(olderRead?.threadId).toBe('thread-a')

    let newer!: Promise<void>
    await act(async () => { newer = mounted.data().openConversation('thread-a') })
    await settle()
    const newerRead = h.opens.at(-1)
    expect(newerRead?.threadId).toBe('thread-a')
    expect(newerRead).not.toBe(olderRead)

    // The older reload finishes first: its finally cleanup must not erase the newer in-flight read.
    await resolveOpen(olderRead, projectionPayload('thread-a', { throughGlobalSequence: 2 }))
    await act(async () => { await older })
    expect(mounted.data().snapshot?.throughGlobalSequence).toBe(1)

    const opensBeforeSupplement = h.opens.length
    service.sendThreadMessage.mockClear()
    let supplement!: Promise<unknown>
    await act(async () => {
      supplement = mounted.data().send('再补充', [], undefined, undefined, {
        itemId: 'thread-a', threadId: 'thread-a', agentId: 'a1', freshSteer: true
      })
    })
    await settle()
    // The queued send is waiting on the still-registered newer reload, not issuing a fresh read.
    expect(h.opens.length).toBe(opensBeforeSupplement)
    expect(service.sendThreadMessage).not.toHaveBeenCalled()

    await resolveOpen(newerRead, projectionPayload('thread-a', { agentRuns: [queuedRun], throughGlobalSequence: 4 }))
    await act(async () => { await supplement })
    await settle()
    // A's older snapshot never replaced the newer read's snapshot or its steer evidence.
    expect(mounted.data().snapshot?.throughGlobalSequence).toBe(4)
    expect(service.sendThreadMessage).toHaveBeenCalledWith(h.client, expect.objectContaining({
      threadId: 'thread-a', text: '再补充',
      recipients: expect.objectContaining({ steerTargets: [{ agentRunId: 'run-queued', executionEpoch: 0 }] })
    }))

    const after = h.opens.at(-1)
    if (after && !after.settled) await resolveOpen(after, projectionPayload('thread-a', { throughGlobalSequence: 5 }))
    await settle()
    await act(async () => { await newer })
    await mounted.unmount()
  })

  it('never lets a late older reload feed an old run to a queued freshSteer supplement', async () => {
    const oldRun = {
      id: 'run-queued', agentId: 'a1', status: 'queued', canSteer: true, executionEpoch: 0, cancelRequestedAt: null
    }
    const { h, mounted } = await boot(projectionPayload('thread-a', { agentRuns: [oldRun], throughGlobalSequence: 1 }))
    service.sendThreadMessage.mockResolvedValue({ threadMessageId: 'msg-4' })

    // A reload hangs while a queued supplement starts waiting on its snapshot promise.
    let staleReload!: Promise<void>
    await act(async () => { staleReload = mounted.data().openConversation('thread-a') })
    await settle()
    const staleRead = h.opens.at(-1)
    expect(staleRead?.threadId).toBe('thread-a')

    const prepared: ThreadSnapshot[] = []
    let supplement!: Promise<unknown>
    await act(async () => {
      supplement = mounted.data().send('补充', [], undefined, undefined, {
        itemId: 'thread-a', threadId: 'thread-a', agentId: 'a1', freshSteer: true,
        onPrepared: snapshot => { if (snapshot) prepared.push(snapshot) }
      })
    })
    await settle()
    expect(service.sendThreadMessage).not.toHaveBeenCalled()
    const opensBeforeNewer = h.opens.length

    // B reload starts later and commits a newer execution epoch while A is still in flight.
    let newerReload!: Promise<void>
    await act(async () => { newerReload = mounted.data().openConversation('thread-a') })
    await settle()
    const newerRead = h.opens.at(-1)
    expect(newerRead?.threadId).toBe('thread-a')
    expect(newerRead).not.toBe(staleRead)
    expect(h.opens.length).toBe(opensBeforeNewer + 1)
    const newRun = { ...oldRun, executionEpoch: 1 }
    await resolveOpen(newerRead, projectionPayload('thread-a', { agentRuns: [newRun], throughGlobalSequence: 5 }))
    await act(async () => { await newerReload })
    await settle()
    expect(mounted.data().snapshot?.throughGlobalSequence).toBe(5)
    expect(mounted.data().snapshot?.agentRuns.find(run => run.id === 'run-queued')?.executionEpoch).toBe(1)

    // A resolves last with the old epoch: it neither overwrites B nor feeds the supplement.
    await resolveOpen(staleRead, projectionPayload('thread-a', { agentRuns: [oldRun], throughGlobalSequence: 2 }))
    await act(async () => { await staleReload })
    await act(async () => { await supplement })
    await settle()

    expect(mounted.data().snapshot?.throughGlobalSequence).toBe(5)
    expect(prepared).toHaveLength(1)
    expect(prepared[0]?.thread.id).toBe('thread-a')
    expect(prepared[0]?.agentRuns.find(run => run.id === 'run-queued')?.executionEpoch).toBe(1)
    expect(service.sendThreadMessage).toHaveBeenCalledTimes(1)
    const sent = service.sendThreadMessage.mock.calls[0]?.[1] as {
      threadId?: string; text?: string; recipients?: { steerTargets?: unknown[] }
    }
    expect(sent.threadId).toBe('thread-a')
    expect(sent.text).toBe('补充')
    expect(sent.recipients?.steerTargets).toBeUndefined()

    const after = h.opens.at(-1)
    if (after && !after.settled) await resolveOpen(after, projectionPayload('thread-a', { agentRuns: [newRun], throughGlobalSequence: 6 }))
    await settle()
    await mounted.unmount()
  })

  it('uses the second in-flight reload rather than steering into a superseded read', async () => {
    const { h, mounted } = await boot()
    const staleRun = { id: 'retired', agentId: 'a1', status: 'queued', canSteer: true, executionEpoch: 0 }
    const currentRun = { ...staleRun, id: 'current' }
    let first!: Promise<void>, second!: Promise<void>, supplement!: Promise<unknown>
    await act(async () => { first = mounted.data().openConversation('thread-a') })
    const older = h.opens.at(-1)
    await act(async () => {
      supplement = mounted.data().send('补充', [], undefined, undefined, {
        itemId: 'thread-a', threadId: 'thread-a', agentId: 'a1', freshSteer: true
      })
    })
    await act(async () => { second = mounted.data().openConversation('thread-a') })
    const newer = h.opens.at(-1)
    expect(newer).not.toBe(older)
    await resolveOpen(older, projectionPayload('thread-a', { agentRuns: [staleRun], throughGlobalSequence: 2 }))
    await act(async () => { await first })
    expect(service.sendThreadMessage).not.toHaveBeenCalled()
    await resolveOpen(newer, projectionPayload('thread-a', { agentRuns: [currentRun], throughGlobalSequence: 3 }))
    await act(async () => { await Promise.all([second, supplement]) })
    expect(service.sendThreadMessage).toHaveBeenCalledExactlyOnceWith(h.client, expect.objectContaining({
      threadId: 'thread-a', recipients: expect.objectContaining({ steerTargets: [{ agentRunId: 'current', executionEpoch: 0 }] })
    }))
    const after = h.opens.at(-1)
    if (after && !after.settled) await resolveOpen(after, projectionPayload('thread-a', { throughGlobalSequence: 4 }))
    await mounted.unmount()
  })

  it('never lets a late reload from the previous room overwrite the newly selected room', async () => {
    const { h, mounted } = await boot()

    let staleOpen!: Promise<void>
    await act(async () => { staleOpen = mounted.data().openConversation('thread-a') })
    await settle()
    const staleRead = h.opens.at(-1)
    expect(staleRead?.threadId).toBe('thread-a')

    let selecting!: Promise<void>
    await act(async () => { selecting = mounted.data().select(threadB) })
    await settle()
    const selectRead = h.opens.at(-1)
    expect(selectRead?.threadId).toBe('thread-b')
    expect(mounted.data().snapshot).toBeNull()
    await resolveOpen(selectRead, projectionPayload('thread-b', { throughGlobalSequence: 9 }))
    await act(async () => { await selecting })
    expect(mounted.data().snapshot?.thread.id).toBe('thread-b')
    expect(mounted.data().snapshot?.throughGlobalSequence).toBe(9)

    // The old room's reload settles after the switch and must be dropped completely.
    await resolveOpen(staleRead, projectionPayload('thread-a', { throughGlobalSequence: 2 }))
    await act(async () => { await staleOpen })
    await settle()
    expect(mounted.data().selectedId).toBe('thread-b')
    expect(mounted.data().snapshot?.thread.id).toBe('thread-b')
    expect(mounted.data().snapshot?.throughGlobalSequence).toBe(9)
    await mounted.unmount()
  })
})
