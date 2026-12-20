import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentProfile, HiddenThreadItem, CoreEvent, CoreMethod, MissionRecord, ThreadSnapshot } from '@contracts'
import type { ThreadClient } from '../camp-client'
import type { BusinessEnvironment } from '../business-environment'
import { readErrorMessage } from '../error-message'
import { uiAttribute } from '../interface-language'
import { shouldRefreshMissionsForEvent } from '../useMissions'
import { createNavigationRefreshCoordinator, type NavigationRefreshCoordinator } from '../navigation-refresh-coordinator'
import { thinkingEntryKey } from './thinking-projection'
import { WorkBundleCache } from './work-bundle-cache'
import {
  bootstrapSelection,
  conversationItems,
  createThreadForAgent,
  readAgents,
  readMissions,
  readNavigation,
  readThreadSnapshot,
  readWorkBundle,
  sendThreadMessage,
  type SendRecipients
} from './service'
import { deleteRoom, readHiddenRooms, renameRoom, roomPort, setRoomHidden } from './room-service'
import { applyCustomConversationOrder, readConversationOrder, writeConversationOrder } from './conversation-order'
import { mergeWithRemainder } from './drag-gesture'
import type { ConversationItem, WorkBundle } from './types'

/** Thread-scoped Core events: the open conversation re-reads itself, nothing else moves. */
const THREAD_SCOPE_EVENTS = new Set([
  'thread.messages.changed',
  'thread.memberCreated',
  'thread.member.fast.updated',
  'camp.member_added',
  'camp.member_removed',
  'camp.membership_reconciliation_started',
  'camp.membership_reconciliation_completed',
  'camp.default_lead_reconciled',
  'agent_run.cancelled',
  'agent_run.continuation_requested',
  'agent_run.recovery_blocker_resolved',
  'agent_run.runtime_model_observed',
  'agent_run.terminal',
  'agent_run.images.updated',
  'agent_run.file_changes_completed',
  // Runtime notifications invalidate authorized reads; never render their raw payloads.
  'agent.thought.block',
  'agent.reasoning.summary.block',
  'agent.thought.delta',
  'agent.reasoning.summary.delta',
  'agent.thinking.title',
  'activity.started',
  'activity.completed',
  'runtime.action',
  'file.change.updated',
  'agent_run.runtime_phase_changed',
  'loom.subagent.started',
  'loom.subagent.running',
  'loom.subagent.usage',
  'loom.subagent.terminal',
  'loom.subagent.completed',
  'loom.subagent.rejected',
  'loom.subagent.cancelled'
])

const EVENT_REOPEN_DEBOUNCE_MS = 200

const THOUGHT_PREVIEW_MASKING = 'credential-redactor+tail-window/v1'

interface LiveThinkingEntry {
  agentRunId: string
  executionEpoch: number
  itemId: string
  text: string
  updatedAt?: string
  truncated?: boolean
}

function liveThinkingRows(snapshot: ThreadSnapshot): LiveThinkingEntry[] {
  const rows: unknown = (snapshot as ThreadSnapshot & { liveThinking?: unknown }).liveThinking
  return Array.isArray(rows) ? rows.filter((row): row is LiveThinkingEntry =>
    row !== null && typeof row === 'object' && typeof row.agentRunId === 'string' &&
    typeof row.itemId === 'string' && typeof row.executionEpoch === 'number' && typeof row.text === 'string'
  ) : []
}

/** Rust's offset counts UTF-8 bytes. Find the corresponding UTF-16 boundary without
 * allocating a byte array for every fragment of this bounded preview. */
function utf8SliceIndex(text: string, offsetBytes: number): number | null {
  if (!Number.isSafeInteger(offsetBytes) || offsetBytes < 0) return null
  let bytes = 0
  let index = 0
  while (bytes < offsetBytes && index < text.length) {
    const scalar = text.codePointAt(index)!
    bytes += scalar < 0x80 ? 1 : scalar < 0x800 ? 2 : scalar < 0x10000 ? 3 : 4
    index += scalar < 0x10000 ? 1 : 2
  }
  return bytes === offsetBytes ? index : null
}

/** null means a hole, conflicting overlap, or a non-boundary offset: read rather than guess. */
function contiguousUtf8Text(existing: string, incoming: string, offsetBytes: number): string | null {
  const index = utf8SliceIndex(existing, offsetBytes)
  if (index === null) return null
  if (existing.startsWith(incoming, index)) return existing
  if (index === existing.length) return existing + incoming
  const suffix = existing.slice(index)
  return incoming.startsWith(suffix) ? existing + incoming.slice(suffix.length) : null
}

export function mergeUtf8OffsetText(existing: string, incoming: string, offsetBytes: number): string {
  return contiguousUtf8Text(existing, incoming, offsetBytes) ?? existing
}

type DeltaResult = { snapshot: ThreadSnapshot | null; reread: boolean }

/** Only an authenticated, already-masked preview with the current run/epoch can amend
 * a row. A replay may carry a new truncation bit even when it adds no new text. */
function maskedThoughtDelta(snapshot: ThreadSnapshot | null, params: Record<string, unknown>): DeltaResult {
  const reconcile = { snapshot, reread: true }
  if (!snapshot || params.masked !== true || params.masking !== THOUGHT_PREVIEW_MASKING) return reconcile
  const { agentRunId, executionEpoch, itemId, offset, text } = params
  if (typeof agentRunId !== 'string' || !agentRunId || typeof itemId !== 'string' || !itemId ||
      typeof text !== 'string' || !text || typeof executionEpoch !== 'number' ||
      typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return reconcile
  const run = snapshot.agentRuns.find(entry => entry.id === agentRunId)
  if (!run || run.executionEpoch !== executionEpoch) return reconcile
  const rows = liveThinkingRows(snapshot)
  const idx = rows.findIndex(entry =>
    entry.agentRunId === agentRunId && entry.executionEpoch === executionEpoch && entry.itemId === itemId
  )
  const current = rows[idx]
  const before = current?.text ?? ''
  const merged = contiguousUtf8Text(before, text, offset)
  const truncated = current?.truncated === true || params.truncated === true
  const nextText = merged ?? before
  const reread = merged === null
  if (nextText === before && truncated === (current?.truncated === true)) return { snapshot, reread }

  // If only a terminal bit arrived beyond a gap, the empty marker is not rendered;
  // the scoped snapshot read fills the missing text. Never append the unanchored tail.
  const updated = { ...current, agentRunId, executionEpoch, itemId, text: nextText, truncated, updatedAt: new Date().toISOString() }
  if (idx < 0) rows.push(updated)
  else rows[idx] = updated
  return { snapshot: { ...snapshot, liveThinking: rows } as ThreadSnapshot, reread }
}

export function applyMaskedThoughtDelta(
  snapshot: ThreadSnapshot | null, params: Record<string, unknown>
): ThreadSnapshot | null {
  return maskedThoughtDelta(snapshot, params).snapshot
}

/** Some hosts omit the truncation bit on re-open. Preserve already-observed bits on
 * matching live rows only; the authoritative read still owns the text and row membership. */
export function preserveLiveTruncation(previous: ThreadSnapshot | null, next: ThreadSnapshot): ThreadSnapshot {
  if (!previous || previous.thread.id !== next.thread.id) return next
  const key = (row: LiveThinkingEntry): string => thinkingEntryKey(row.agentRunId, row.executionEpoch, row.itemId)
  const flags = new Set(liveThinkingRows(previous).filter(row => row.truncated === true).map(key))
  if (!flags.size) return next
  let changed = false
  const rows = liveThinkingRows(next).map(row => {
    if (row.truncated === true || !flags.has(key(row))) return row
    changed = true
    return { ...row, truncated: true }
  })
  return changed ? { ...next, liveThinking: rows } as ThreadSnapshot : next
}

/** Preserve additive authorized runtime projections across the legacy snapshot adapter.
 * Old Hosts omit these arrays. Raw events are never a substitute for this read.
 */
export async function readLoomThreadSnapshot(client: Pick<ThreadClient, 'request'>, threadId: string): Promise<ThreadSnapshot> {
  let projection: Record<string, unknown> = {}
  const snapshot = await readThreadSnapshot({
    request: async <T,>(method: CoreMethod, params?: unknown): Promise<T> => {
      const result = await client.request<T>(method, params)
      if (method === 'threads.open' && result && typeof result === 'object') {
        projection = result as Record<string, unknown>
      }
      return result
    }
  }, threadId)
  return {
    ...snapshot,
    ...(Array.isArray(projection.liveThinking) ? { liveThinking: projection.liveThinking } : {}),
    ...(Array.isArray(projection.subagentActivity) ? { subagentActivity: projection.subagentActivity } : {})
  }
}

interface LiveState {
  agents: AgentProfile[]
  conversations: ConversationItem[]
  missions: MissionRecord[]
  snapshot: ThreadSnapshot | null
  selectedId: string | null
  selectedThreadId: string | null
}

export interface LoomData {
  /** Durable onboarding checkpoint id; null outside the real first-run thread. */
  firstRunThreadId: string | null
  agents: AgentProfile[]
  conversations: ConversationItem[]
  /** `已隐藏` 里的群：不在会话列表里，但群、成员与历史都还在。 */
  hidden: HiddenThreadItem[]
  missions: MissionRecord[]
  bundles: WorkBundle[]
  snapshot: ThreadSnapshot | null
  loading: boolean
  error: string | null
  selectedId: string | null
  select(item: ConversationItem): Promise<void>
  refresh(): Promise<void>
  send(text: string, files: File[], recipients?: SendRecipients, onThreadCreated?: (threadId: string) => void): Promise<void>
  createConversation(agentId?: string): Promise<void>
  openConversation(threadId: string): Promise<void>
  /** 隐藏（从我的列表拿出去）或恢复一个群；恢复后它重新出现在会话列表里。 */
  setHidden(threadId: string, hidden: boolean): Promise<void>
  reorderConversations(orderedIds: string[]): void
  renameThread(threadId: string, title: string, expectedVersion: number): Promise<void>
  deleteThread(threadId: string, expectedVersion: number): Promise<void>
}

/** Sole adapter between the authenticated ThreadClient and the native UI. Every read is
 * read-only: nothing is created, started or accepted without an explicit user action. */
export function useLoomData(environment: BusinessEnvironment): LoomData {
  const client = environment.client
  const [agents, setAgents] = useState<AgentProfile[]>([])
  const [rows, setConversations] = useState<ConversationItem[]>([])
  const [customOrder, setCustomOrder] = useState(readConversationOrder)
  const conversations = useMemo(() => applyCustomConversationOrder(rows, customOrder), [rows, customOrder])
  const [hidden, setHiddenList] = useState<HiddenThreadItem[]>([])
  const [missions, setMissions] = useState<MissionRecord[]>([])
  const [bundles, setBundles] = useState<WorkBundle[]>([])
  const [snapshot, setSnapshot] = useState<ThreadSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [firstRunThreadId, setFirstRunThreadId] = useState<string | null>(null)

  const listGeneration = useRef(0)
  const workCache = useRef(new WorkBundleCache())
  const snapshotGeneration = useRef(0)
  const selectionGeneration = useRef(0)
  // An explicit open/select survives background navigation refreshes.
  const requestedThread = useRef<string | null>(null)
  const bootstrapDone = useRef(false)
  const reopenTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const live = useRef<LiveState>({
    agents: [], conversations: [], missions: [], snapshot: null, selectedId: null, selectedThreadId: null
  })
  // Latest committed objects, readable synchronously by async work started in this render.
  live.current = {
    agents,
    conversations,
    missions,
    snapshot,
    selectedId,
    selectedThreadId: conversations.find(item => item.id === selectedId)?.threadId ?? null
  }

  const commit = useCallback((next: Partial<LiveState>): void => {
    if (next.snapshot) next = { ...next, snapshot: preserveLiveTruncation(live.current.snapshot, next.snapshot) }
    live.current = { ...live.current, ...next }
    if (next.agents !== undefined) setAgents(next.agents)
    if (next.conversations !== undefined) setConversations(next.conversations)
    if (next.missions !== undefined) setMissions(next.missions)
    if (next.snapshot !== undefined) setSnapshot(next.snapshot)
    if (next.selectedId !== undefined) setSelectedId(next.selectedId)
  }, [])

  /** One Thread read. A superseded ticket or a switched selection never writes. */
  const openThread = useCallback(async (threadId: string, list: number): Promise<void> => {
    const ticket = ++snapshotGeneration.current
    const next = await readLoomThreadSnapshot(client, threadId)
    if (ticket !== snapshotGeneration.current || list !== listGeneration.current) return
    if (live.current.selectedThreadId !== threadId) return
    commit({ snapshot: next })
  }, [client, commit])

  const reloadSnapshot = useCallback(async (threadId: string): Promise<void> => {
    const ticket = ++snapshotGeneration.current
    const next = await readLoomThreadSnapshot(client, threadId)
    if (ticket !== snapshotGeneration.current || live.current.selectedThreadId !== threadId) return
    commit({ snapshot: next })
  }, [client, commit])

  const loadAll = useCallback(async (trigger: 'initial' | 'explicit' | 'invalidation'): Promise<void> => {
    const generation = ++listGeneration.current
    if (trigger !== 'invalidation') setLoading(true)
    setError(null)
    try {
      const [nextAgents, navigation, nextMissions] = await Promise.all([
        readAgents(client),
        readNavigation(client),
        readMissions(client)
      ])
      if (generation !== listGeneration.current) return
      const nextConversations = conversationItems(nextAgents, navigation, nextMissions)
      // The right pane is all work, so every actual Mission is read; selection plays no part.
      // A thrown read becomes a surfaced error, never an empty-but-successful workspace.
      const bundlesTask = workCache.current.read(client, nextMissions, trigger === 'explicit').then(
        result => result,
        (nextError: unknown) => ({ bundles: [] as WorkBundle[], errors: [readErrorMessage(nextError)], fetched: 0 })
      )
      const kept = nextConversations.find(item => item.id === live.current.selectedId) ?? null
      const requested = requestedThread.current
        ? nextConversations.find(item => item.threadId === requestedThread.current) ?? null
        : null
      // Bootstrap only ever selects an existing conversation; it never creates one.
      const nextSelection = requested ?? kept ?? (bootstrapDone.current ? null : bootstrapSelection(nextConversations, nextMissions))
      if (nextSelection) bootstrapDone.current = true
      commit({
        agents: nextAgents,
        conversations: nextConversations,
        missions: nextMissions,
        selectedId: nextSelection?.id ?? null,
        selectedThreadId: nextSelection?.threadId ?? null
      })
      if (nextSelection?.threadId !== live.current.snapshot?.thread.id) commit({ snapshot: null })
      let threadError: string | null = null
      if (nextSelection?.threadId) await openThread(nextSelection.threadId, generation).catch(nextError => { threadError = readErrorMessage(nextError) })
      const work = await bundlesTask
      if (generation !== listGeneration.current) return
      setBundles(previous => previous.length === work.bundles.length && previous.every((bundle,index) => bundle === work.bundles[index]) ? previous : work.bundles)
      const failures = [...work.errors, ...(threadError ? [threadError] : [])]
      // 已隐藏列表与主列表同一次刷新。读不到就是一条错误，绝不当成「没有隐藏」。
      let hiddenError: string | null = null
      try {
        const nextHidden = await readHiddenRooms(roomPort(environment))
        if (generation === listGeneration.current) setHiddenList(nextHidden)
      } catch (nextError) { hiddenError = readErrorMessage(nextError) }
      const allFailures = hiddenError === null ? failures : [...failures, hiddenError]
      if (allFailures.length > 0) setError(allFailures.join(' '))
    } catch (nextError) {
      if (generation === listGeneration.current) setError(readErrorMessage(nextError))
      throw nextError
    } finally {
      if (generation === listGeneration.current) setLoading(false)
    }
  }, [client, commit, openThread])

  /** After an accepted send/create: new row, coherent selection, refreshed thread. */
  const reloadThread = useCallback(async (threadId: string): Promise<void> => {
    requestedThread.current = threadId
    bootstrapDone.current = true
    const generation = ++listGeneration.current
    const ticket = ++snapshotGeneration.current
    const nextSnapshot = await readLoomThreadSnapshot(client, threadId)
    const [nextAgents, navigation, nextMissions] = await Promise.all([
      readAgents(client),
      readNavigation(client),
      readMissions(client)
    ])
    if (generation !== listGeneration.current || requestedThread.current !== threadId) return
    const nextConversations = conversationItems(nextAgents, navigation, nextMissions)
    const selected = nextConversations.find(item => item.threadId === threadId) ?? null
    commit({
      agents: nextAgents,
      conversations: nextConversations,
      missions: nextMissions,
      selectedId: selected?.id ?? live.current.selectedId,
      selectedThreadId: selected?.threadId ?? threadId,
      // A newer background read may belong to the previously selected room.
      // Keep a newer same-room snapshot, never keep another room's transcript.
      ...(ticket === snapshotGeneration.current || live.current.snapshot?.thread.id !== threadId
        ? { snapshot: nextSnapshot } : {})
    })
    // This explicit open can supersede a select whose finally block belongs to another room.
    ++selectionGeneration.current
    setLoading(false)
    const mission = selected?.missionId
      ? nextMissions.find(candidate => candidate.missionId === selected.missionId) ?? null
      : null
    if (!mission) return
    try {
      const bundle = await readWorkBundle(client, mission)
      if (generation !== listGeneration.current) return
      workCache.current.prime(bundle)
      setBundles(current => [...current.filter(item => item.mission.missionId !== mission.missionId), bundle])
    } catch (nextError) {
      if (generation === listGeneration.current) setError(readErrorMessage(nextError))
    }
  }, [client, commit])

  const select = useCallback(async (item: ConversationItem): Promise<void> => {
    const selectionTicket = ++selectionGeneration.current
    requestedThread.current = item.threadId
    bootstrapDone.current = true
    setError(null)
    // Switching always drops the previous Thread surface first; a member row has none.
    commit({ selectedId: item.id, selectedThreadId: item.threadId, snapshot: null })
    if (!item.threadId) {
      setLoading(false)
      return
    }
    // A selected-but-unread thread is loading, not empty; a failed read keeps snapshot null
    // and surfaces error instead of flashing the empty state over the previous conversation.
    setLoading(true)
    const ticket = ++snapshotGeneration.current
    try {
      const next = await readLoomThreadSnapshot(client, item.threadId)
      if (ticket !== snapshotGeneration.current || live.current.selectedThreadId !== item.threadId) return
      commit({ snapshot: next })
    } catch (nextError) {
      if (ticket !== snapshotGeneration.current) return
      setError(readErrorMessage(nextError))
      throw nextError
    } finally {
      // Runtime rereads share the snapshot cursor, not the explicit selection's loading state.
      if (selectionTicket === selectionGeneration.current && live.current.selectedThreadId === item.threadId) setLoading(false)
    }
  }, [client, commit])

  const refresh = useCallback((): Promise<void> => loadAll('explicit'), [loadAll])

  const reorderConversations = useCallback((orderedIds: string[]) => {
    // 侧栏只拖动可见行，不能把主助手和暂时隐藏的对话从排序里抹掉。
    const next = mergeWithRemainder(live.current.conversations.map(item => item.id), orderedIds)
    setCustomOrder(next)
    writeConversationOrder(next)
  }, [])

  const renameThread = useCallback(async (threadId: string, title: string, expectedVersion: number) => {
    await renameRoom(roomPort(environment), { threadId, title, expectedVersion })
    // 已收到写入回执；读取失败由刷新入口处理，不要重复提交。
    await refresh().catch(() => undefined)
  }, [environment, refresh])

  const deleteThread = useCallback(async (threadId: string, expectedVersion: number) => {
    const current = live.current
    const selection = selectionGeneration.current
    const hiddenIds = new Set(hidden.map(row => row.id))
    const visible = current.conversations.filter(item => !item.threadId || !hiddenIds.has(item.threadId))
    const index = visible.findIndex(item => item.threadId === threadId)
    const next = index < 0 ? null : visible[index + 1] ?? visible[index - 1]
    await deleteRoom(roomPort(environment), { threadId, expectedVersion })
    // 先清掉旧消息，按用户看到的顺序选邻行。等待删除期间用户切换了对话则不抢焦点。
    if (current.selectedThreadId === threadId && selection === selectionGeneration.current) {
      ++snapshotGeneration.current
      requestedThread.current = next?.threadId ?? null
      commit({ selectedId: next?.id ?? null, selectedThreadId: requestedThread.current, snapshot: null })
    }
    commit({ conversations: live.current.conversations.filter(item => item.threadId !== threadId) })
    await refresh().catch(() => undefined)
  }, [environment, hidden, commit, refresh])

  const send = useCallback(async (
    text: string, files: File[], recipients?: SendRecipients, onThreadCreated?: (threadId: string) => void
  ): Promise<void> => {
    const current = live.current
    const selection = selectionGeneration.current
    const requestedAtSubmit = requestedThread.current
    const item = current.conversations.find(entry => entry.id === current.selectedId) ?? null
    // 建单聊 Thread 仍只按第一个被 @ 到的具体助手；群里不 @ 时收件人里已经是主理人。
    const agentId = recipients?.memberAgentIds?.[0] ?? item?.agentId ?? current.snapshot?.thread.defaultLeadAgentId ?? null
    let threadId = item?.threadId ?? null
    setError(null)
    if (!threadId) {
      if (!agentId) throw new Error(uiAttribute('请选择一位助手后再发送。'))
      threadId = await createThreadForAgent(client, agentId)
      onThreadCreated?.(threadId)
      bootstrapDone.current = true
      const created: ConversationItem = { id: threadId, threadId, missionId: null,
        agentId, title: current.agents.find(agent => agent.agentId === agentId)?.displayName || '新对话',
        subtitle: '尚未发送', unread: false, updatedAt: null }
      const stillSelected = selection === selectionGeneration.current && requestedAtSubmit === requestedThread.current &&
        current.selectedId === live.current.selectedId
      if (stillSelected) requestedThread.current = threadId
      commit({
        conversations: [...live.current.conversations.filter(entry => entry.id !== created.id), created],
        ...(stillSelected ? { selectedId: created.id, selectedThreadId: threadId, snapshot: null } : {})
      })
    }
    // Let the submitter report rejection against the originating composer, never the global banner.
    await sendThreadMessage(client, { threadId, text, files, ...(recipients ? { recipients } : {}) })
    if (live.current.selectedThreadId === threadId) {
      await reloadThread(threadId).catch(nextError => setError(readErrorMessage(nextError)))
    } else {
      await loadAll('invalidation').catch(nextError => setError(readErrorMessage(nextError)))
    }
  }, [client, commit, loadAll, reloadThread])

  const createConversation = useCallback(async (agentId?: string): Promise<void> => {
    const current = live.current
    const resolved = agentId
      ?? current.conversations.find(entry => entry.id === current.selectedId)?.agentId
      ?? null
    setError(null)
    let threadId: string
    try {
      if (!resolved) throw new Error(uiAttribute('请选择一位助手。'))
      threadId = await createThreadForAgent(client, resolved)
    } catch (nextError) {
      setError(readErrorMessage(nextError))
      throw nextError
    }
    bootstrapDone.current = true
    await reloadThread(threadId).catch(nextError => setError(readErrorMessage(nextError)))
  }, [client, reloadThread])

  useEffect(() => {
    const onboarding = environment.desktop?.onboarding
    if (!onboarding) return undefined
    let alive = true
    void onboarding.get().then(snapshot => {
      if (!alive) return
      setFirstRunThreadId(snapshot.status === 'completed' ? snapshot.quickChatThreadId : null)
    }).catch(() => { if (alive) setFirstRunThreadId(null) })
    return () => { alive = false }
  }, [environment.desktop])

  const loadAllRef = useRef(loadAll)
  loadAllRef.current = loadAll
  const reloadSnapshotRef = useRef(reloadSnapshot)
  reloadSnapshotRef.current = reloadSnapshot

  /** 隐藏／恢复一个群：群本身不动，只改「我的列表」看见它没有。 */
  const setHidden = useCallback(async (threadId: string, hidden: boolean): Promise<void> => {
    setError(null)
    try {
      await setRoomHidden(roomPort(environment), { threadId, hidden })
    } catch (nextError) {
      setError(readErrorMessage(nextError))
      throw nextError
    }
    await loadAllRef.current('explicit').catch(nextError => setError(readErrorMessage(nextError)))
  }, [environment])

  const coordinatorRef = useRef<NavigationRefreshCoordinator | null>(null)

  useEffect(() => {
    const coordinator = createNavigationRefreshCoordinator(() => loadAllRef.current('invalidation'), { debounceMs: 120 })
    coordinatorRef.current = coordinator
    void loadAllRef.current('initial').catch(() => undefined)
    return () => {
      ++listGeneration.current
      ++snapshotGeneration.current
      coordinator.dispose()
      if (coordinatorRef.current === coordinator) coordinatorRef.current = null
      if (reopenTimer.current !== null) {
        clearTimeout(reopenTimer.current)
        reopenTimer.current = null
      }
    }
  }, [client])

  useEffect(() => {
    const refreshFromEvent = (dirtyWork = false, missionId?: string | null): void => {
      if (dirtyWork) workCache.current.invalidate(missionId)
      void coordinatorRef.current?.refresh('invalidation').catch(() => undefined)
    }
    let disposed = false
    let reopening = false
    let reopenRequested = false
    // Bound the rate without resetting the deadline or overlapping slow reads.
    // Read the current selection when the timer fires, never a previously opened room.
    const reopen = (): void => {
      reopenRequested = true
      if (reopening || reopenTimer.current !== null) return
      reopenTimer.current = setTimeout(() => {
        reopenTimer.current = null
        const threadId = live.current.selectedThreadId
        reopenRequested = false
        if (disposed || threadId === null) return
        reopening = true
        void reloadSnapshotRef.current(threadId)
          .catch(nextError => { if (!disposed) setError(readErrorMessage(nextError)) })
          .finally(() => {
            reopening = false
            if (!disposed && reopenRequested) reopen()
          })
      }, EVENT_REOPEN_DEBOUNCE_MS)
    }
    const onEvent = (event: CoreEvent): void => {
      const params = event.params && typeof event.params === 'object'
        ? event.params as Record<string, unknown>
        : {}
      const threadId = typeof params.threadId === 'string' ? params.threadId : null
      const agentRunId = typeof params.agentRunId === 'string' ? params.agentRunId : null
      const scopedEvent = THREAD_SCOPE_EVENTS.has(event.method)
      // 运行期流事件（如 agent.thought.block）只带 agentRunId：只有「这个 run 已经在当前快照里」
      // 才算本会话的事件，别的线程的 run 不会让这里多读一次。
      const runThreadId = scopedEvent && threadId === null && agentRunId !== null
        && live.current.snapshot?.agentRuns.some(run => run.id === agentRunId)
        ? live.current.snapshot?.thread.id ?? null
        : null
      const scopeThreadId = threadId ?? runThreadId
      if (scopeThreadId !== null && scopeThreadId === live.current.selectedThreadId && scopedEvent) {
        if (event.method === 'agent.thought.delta' && params.masked === true) {
          const result = maskedThoughtDelta(live.current.snapshot, params)
          if (result.snapshot && result.snapshot !== live.current.snapshot) commit({ snapshot: result.snapshot })
          if (!result.reread) return
        }
        reopen()
        return
      }
      if (shouldRefreshMissionsForEvent(event, new Set(live.current.missions.map(mission => mission.threadId)))) {
        refreshFromEvent(true,typeof params.missionId === 'string' ? params.missionId : null)
        return
      }
      if (event.method.startsWith('loom.') && event.method.endsWith('.invalidated')) {
        refreshFromEvent(true,typeof params.missionId === 'string' ? params.missionId : null)
        return
      }
      if (event.method === 'navigation.invalidated' || event.method === 'members.invalidated') refreshFromEvent()
    }
    const offEvent = client.onEvent?.(onEvent)
    // Browser transport emits read-invalidations instead of raw Core events.
    // A plan/candidate write can leave Mission.updatedAt unchanged, so keeping
    // the bundle cache here would redraw a stale empty plan indefinitely.
    const offInvalidated = client.onInvalidated?.(change => {
      const threadId = live.current.selectedThreadId
      // Only a proven, open-thread content-only change can skip navigation/work refresh.
      // Flagless legacy invalidations can also represent plan/candidate or other-room writes.
      const contentOnly = change && !change.resync && !change.referencesChanged && !change.tasksChanged
        && !change.teamsChanged && !change.notificationsChanged && Boolean(change.messages?.length)
        && change.messages!.every(message => message.threadId === threadId && !message.indexChanged)
      if (contentOnly) reopen()
      else refreshFromEvent(true)
    })
    const onFocus = (): void => { if (document.visibilityState === 'visible') refreshFromEvent(true) }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      disposed = true
      offEvent?.()
      offInvalidated?.()
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
      if (reopenTimer.current !== null) {
        clearTimeout(reopenTimer.current)
        reopenTimer.current = null
      }
    }
  }, [client])

  return {
    firstRunThreadId,
    agents,
    conversations,
    hidden,
    missions,
    bundles,
    snapshot,
    loading,
    error,
    selectedId,
    select,
    refresh,
    send,
    createConversation,
    openConversation: reloadThread,
    setHidden,
    reorderConversations,
    renameThread,
    deleteThread
  }
}
