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
import { useLoomData, type LoomData } from './useLoomData'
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
  sendThreadMessage: vi.fn()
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
  messages: [], messageDeliveries: [], turns: [], agentRuns: [], executionEvidence: [],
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

async function mount(client: ThreadClient): Promise<{ data(): LoomData; unmount(): Promise<void> }> {
  const host = document.createElement('div')
  document.body.append(host)
  const root: Root = createRoot(host)
  let latest: LoomData | null = null
  const Harness = (): null => {
    latest = useLoomData({ client, desktop: null } as unknown as BusinessEnvironment)
    return null
  }
  await act(async () => { root.render(<Harness/>) })
  return {
    data: () => {
      if (!latest) throw new Error('hook not mounted')
      return latest
    },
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
async function boot(): Promise<{ h: ReturnType<typeof harness>; mounted: Awaited<ReturnType<typeof mount>> }> {
  const h = harness()
  const mounted = await mount(h.client)
  await settle()
  await settle()
  await settle()
  expect(h.opens[0]?.threadId).toBe('thread-a')
  await resolveOpen(h.opens[0], projectionPayload('thread-a'))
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
})
