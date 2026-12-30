import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentProfile, HiddenThreadItem, CoreEvent, CoreMethod, MissionRecord, ThreadSnapshot } from '@contracts'
import type { ThreadClient } from '../camp-client'
import type { BusinessEnvironment } from '../business-environment'
import { readErrorMessage } from '../error-message'
import { uiAttribute } from '../interface-language'
import { shouldRefreshMissionsForEvent } from '../useMissions'
import { createNavigationRefreshCoordinator, type NavigationRefreshCoordinator } from '../navigation-refresh-coordinator'
import { chatThinkingByRun, thinkingEntryKey, type ChatThinkingEntry } from './thinking-projection'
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
  steerTargetsFor,
  type SendRecipients,
  type SteerTarget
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
/** Masked thought deltas arrive far faster than a frame; merge one frame into one snapshot. */
const THOUGHT_DELTA_BATCH_MS = 16

const THOUGHT_PREVIEW_MASKING = 'credential-redactor+tail-window/v1'

/** A verified terminal notification invalidates its live run until an authorized read settles it. */
type PendingTerminal = { threadId: string; agentRunId: string; executionEpoch: number }
const terminalKey = (threadId: string, agentRunId: string, executionEpoch: number): string =>
  `${threadId}\u0000${agentRunId}\u0000${executionEpoch}`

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

export type LiveThinkingUpdate = LiveThinkingEntry & { updatedAt: string }

function displayUpdate(row: LiveThinkingEntry): LiveThinkingUpdate | null {
  if (Array.isArray(row) || !row.agentRunId || !row.itemId || !Number.isFinite(row.executionEpoch) || row.executionEpoch < 0 || !row.text.trim()) return null
  return { agentRunId: row.agentRunId, executionEpoch: row.executionEpoch, itemId: row.itemId, text: row.text,
    updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '', ...(row.truncated === true ? { truncated: true } : {}) }
}

export function snapshotLiveThinking(snapshot: ThreadSnapshot | null | undefined): LiveThinkingUpdate[] {
  return snapshot ? liveThinkingRows(snapshot).flatMap(row => displayUpdate(row) ?? []) : []
}

const encoder = new TextEncoder()
const entryOrder = (a: ChatThinkingEntry, b: ChatThinkingEntry): number => a.sequence - b.sequence || a.key.localeCompare(b.key)

function updatedEntry(entry: ChatThinkingEntry, update: LiveThinkingUpdate): ChatThinkingEntry {
  // Whole projections (unlike deltas) can legitimately disagree after a masking revision.
  const merged = mergeUtf8OffsetText(entry.text, update.text, 0)
  const divergent = merged === entry.text && !entry.text.startsWith(update.text)
  const text = divergent && encoder.encode(update.text).length >= encoder.encode(entry.text).length ? update.text : merged
  const truncated = entry.truncated || update.truncated === true
  return text === entry.text && truncated === entry.truncated ? entry :
    { ...entry, text, truncated, occurredAt: update.updatedAt || entry.occurredAt }
}

function newEntry(update: LiveThinkingUpdate, key: string, sequence: number): ChatThinkingEntry {
  return { key, sequence, agentRunId: update.agentRunId, executionEpoch: update.executionEpoch, itemId: update.itemId,
    text: update.text, truncated: update.truncated === true, occurredAt: update.updatedAt }
}

/** Batch reference surface used by projections and callers. Index each touched run once.
 * Untouched groups are borrowed read-only. Source snapshots and entries are never mutated. */
export function mergeLiveThinking(
  byRun: ReadonlyMap<string, ChatThinkingEntry[]>, updates: readonly LiveThinkingUpdate[], runningRunIds: ReadonlySet<string>
): Map<string, ChatThinkingEntry[]>
export function mergeLiveThinking(
  byRun: ReadonlyMap<string, readonly ChatThinkingEntry[]>, updates: readonly LiveThinkingUpdate[], runningRunIds: ReadonlySet<string>
): Map<string, readonly ChatThinkingEntry[]>
export function mergeLiveThinking(
  byRun: ReadonlyMap<string, readonly ChatThinkingEntry[]>, updates: readonly LiveThinkingUpdate[], runningRunIds: ReadonlySet<string>
): Map<string, readonly ChatThinkingEntry[]> {
  const merged = new Map(byRun)
  const working = new Map<string, { entries: ChatThinkingEntry[]; index: Map<string, number>; max: number; unsorted: boolean }>()
  for (const update of updates) {
    const id = update.agentRunId
    if (!runningRunIds.has(id)) continue
    let group = working.get(id)
    if (!group) {
      const entries = [...(merged.get(id) ?? [])]
      const index = new Map<string, number>()
      let max = 0, unsorted = false
      entries.forEach((e, i) => {
        if (!index.has(e.key)) index.set(e.key, i)
        max = Math.max(max, e.sequence)
        if (i && entryOrder(entries[i - 1], e) > 0) unsorted = true
      })
      group = { entries, index, max, unsorted }
      working.set(id, group)
      merged.set(id, entries)
    }
    const key = thinkingEntryKey(id, update.executionEpoch, update.itemId)
    const at = group.index.get(key)
    if (at !== undefined) group.entries[at] = updatedEntry(group.entries[at], update)
    else {
      group.index.set(key, group.entries.length)
      const sequence = group.max + 1
      group.entries.push(newEntry(update, key, sequence))
      // Production sequences are ordered and normally keep growing. Preserve the
      // original stable sort for unordered inputs or a JS number that cannot advance.
      if (group.unsorted || !(sequence > group.max)) {
        group.entries.sort(entryOrder)
        group.index.clear()
        for (let i = 0; i < group.entries.length; i++) {
          const k = group.entries[i].key
          if (!group.index.has(k)) group.index.set(k, i)
        }
        group.unsorted = false
      }
      group.max = sequence
    }
  }
  return merged
}

// Immutable 32-way pages: appending/replacing a slot copies at most seven short paths
// for JS array indices, never the other U blocks. Compatibility arrays are materialized
// only when actually requested (and shared across snapshots for an unchanged run).
interface Page<T> { children?: Page<T>[]; values?: T[] }
class Slots<T> {
  private flat?: T[]
  constructor(readonly length = 0, private root: Page<T> = {}, private level = 0) {}
  at(i: number): T {
    let page = this.root
    for (let level = this.level; level > 0; level--) page = page.children![(i >>> (5 * level)) & 31]
    return page.values![i & 31]
  }
  with(i: number, value: T): Slots<T> {
    let root = this.root, level = this.level
    if (i >= 32 ** (level + 1)) { root = { children: [root] }; level++ }
    function put(page: Page<T> | undefined, depth: number): Page<T> {
      if (!depth) {
        const values = page?.values?.slice() ?? []
        values[i & 31] = value
        return { values }
      }
      const children = page?.children?.slice() ?? []
      const child = (i >>> (5 * depth)) & 31
      children[child] = put(children[child], depth - 1)
      return { children }
    }
    return new Slots(Math.max(this.length, i + 1), put(root, level), level)
  }
  array(): T[] {
    return this.flat ??= Array.from({ length: this.length }, (_, i) => this.at(i))
  }
  static from<T>(rows: readonly T[]): Slots<T> {
    let slots = new Slots<T>()
    for (const row of rows) slots = slots.with(slots.length, row)
    return slots
  }
}
type RawSlot = { row: LiveThinkingEntry; order: number; bytes: number }
type Bucket = {
  raw: Slots<RawSlot>; view: Slots<ChatThinkingEntry>; max: number; first: number
  sealed: ReadonlyMap<string, ChatThinkingEntry>
}
type Lookups = { raw: Map<string, number>; duplicate: Set<string>; view: Map<string, number> }
const lookups = new WeakMap<Bucket, Lookups>()
// Raw deltas compare the three fields individually (item IDs may contain separators).
const rawKey = (epoch: number, item: string): string => String(epoch) + ':' + item
function indexOfBucket(bucket: Bucket): Lookups {
  let ix = lookups.get(bucket)
  if (ix) return ix
  ix = { raw: new Map(), duplicate: new Set(), view: new Map() }
  for (let i = 0; i < bucket.raw.length; i++) {
    const { row } = bucket.raw.at(i)
    const key = rawKey(row.executionEpoch, row.itemId)
    if (!ix.raw.has(key)) ix.raw.set(key, i)
    else ix.duplicate.add(key)
  }
  for (let i = 0; i < bucket.view.length; i++) ix.view.set(bucket.view.at(i).key, i)
  lookups.set(bucket, ix)
  return ix
}
function makeBucket(id: string, raw: Slots<RawSlot>, sealed: ReadonlyMap<string, ChatThinkingEntry>, epoch: number | undefined): Bucket {
  const updates: LiveThinkingUpdate[] = []
  let first = Infinity
  if (epoch !== undefined) for (const { row, order } of raw.array()) {
    if (row.executionEpoch !== epoch) continue
    const update = displayUpdate(row)
    if (update) { first = Math.min(first, order); updates.push(update) }
  }
  const base = [...sealed.values()]
  const entries = mergeLiveThinking(new Map([[id, base]]), updates, new Set([id])).get(id)!
  return { raw, sealed, first, view: Slots.from(entries), max: entries.reduce((n, e) => Math.max(n, e.sequence), 0) }
}
type ThinkingState = {
  authority: ThreadSnapshot; epochs: Map<string, number>; running: Map<string, number>
  buckets: Map<string, Bucket>; order: string[]; length: number; views?: Map<string, ChatThinkingEntry[]>
}
const thinkingStates = new WeakMap<ThreadSnapshot, ThinkingState>()
const sealedProjections = new WeakMap<NonNullable<ThreadSnapshot['executionEvidence']>, ReturnType<typeof chatThinkingByRun>>()
function sealedProjection(evidence: ThreadSnapshot['executionEvidence']) {
  if (!evidence) return new Map<string, ChatThinkingEntry[]>()
  const cached = sealedProjections.get(evidence)
  if (cached) return cached
  const result = chatThinkingByRun(evidence)
  sealedProjections.set(evidence, result)
  return result
}
function stateOf(snapshot: ThreadSnapshot): ThinkingState {
  const cached = thinkingStates.get(snapshot)
  if (cached) return cached
  const epochs = new Map<string, number>(), running = new Map<string, number>()
  for (const run of snapshot.agentRuns ?? []) {
    if (!epochs.has(run.id)) epochs.set(run.id, run.executionEpoch)
    if (run.status === 'running') running.set(run.id, run.executionEpoch)
  }
  const sealed = sealedProjection(snapshot.executionEvidence)
  const groups = new Map<string, RawSlot[]>()
  const rows = liveThinkingRows(snapshot)
  rows.forEach((row, order) => {
    const slot = { row, order, bytes: encoder.encode(row.text).length }
    const group = groups.get(row.agentRunId)
    if (group) group.push(slot)
    else groups.set(row.agentRunId, [slot])
  })
  const buckets = new Map<string, Bucket>()
  for (const id of new Set([...sealed.keys(), ...groups.keys()])) {
    buckets.set(id, makeBucket(id, Slots.from(groups.get(id) ?? []), new Map(sealed.get(id)?.map(e => [e.key, e] as const)), running.get(id)))
  }
  const liveIds = [...buckets].filter(([id,b]) => !sealed.has(id) && b.view.length)
    .sort(([,a],[,b]) => a.first - b.first).map(([id]) => id)
  const state = { authority: snapshot, epochs, running, buckets, order: [...sealed.keys(), ...liveIds], length: rows.length }
  thinkingStates.set(snapshot, state)
  return state
}

export function snapshotThinkingByRun(snapshot: ThreadSnapshot | null | undefined): Map<string, ChatThinkingEntry[]> {
  if (!snapshot) return new Map()
  const state = stateOf(snapshot)
  if (!state.views) {
    state.views = new Map()
    for (const id of state.order) state.views.set(id, state.buckets.get(id)!.view.array())
  }
  return state.views
}

/** A read (even a legacy snapshot with no counters) can change tool evidence. Only a
 * positively classified masked text patch inherits the previous authority token. */
export function toolEvidenceRevision(snapshot: ThreadSnapshot | null | undefined): unknown {
  return snapshot && (thinkingStates.get(snapshot)?.authority ?? snapshot)
}

function publishState(state: ThinkingState): ThreadSnapshot {
  let flat: LiveThinkingEntry[] | undefined
  const snapshot = {
    ...state.authority,
    get liveThinking() {
      if (!flat) {
        flat = new Array<LiveThinkingEntry>(state.length)
        for (const bucket of state.buckets.values()) for (const { row, order } of bucket.raw.array()) flat[order] = row
      }
      return flat
    }
  }
  thinkingStates.set(snapshot, state)
  return snapshot
}

type DeltaResult = { snapshot: ThreadSnapshot | null; reread: boolean }

/** Only an authenticated, already-masked preview with the current run/epoch can amend
 * a row. A replay may carry a new truncation bit even when it adds no new text. */
function maskedThoughtDelta(snapshot: ThreadSnapshot | null, params: Record<string, unknown>): DeltaResult {
  const reconcile = { snapshot, reread: true }
  if (!snapshot || params.masked !== true || params.masking !== THOUGHT_PREVIEW_MASKING) return reconcile
  const { agentRunId, executionEpoch, itemId, offset, text } = params
  if (typeof agentRunId !== 'string' || !agentRunId || typeof itemId !== 'string' || !itemId ||
      typeof text !== 'string' || typeof executionEpoch !== 'number' ||
      typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return reconcile
  // Reject unknown/old-run events before constructing any row or evidence projections.
  const known = thinkingStates.get(snapshot)
  const currentEpoch = known ? known.epochs.get(agentRunId) : snapshot.agentRuns.find(r => r.id === agentRunId)?.executionEpoch
  if (currentEpoch === undefined) return reconcile
  // An older epoch can never be current again; ignore it without a rebuild or reread.
  if (executionEpoch < currentEpoch) return { snapshot, reread: false }
  if (executionEpoch !== currentEpoch) return reconcile
  const state = known ?? stateOf(snapshot)
  // Terminal/queued runs cannot render live rows; a late fragment must not rebuild the snapshot.
  if (state.running.get(agentRunId) !== executionEpoch) return { snapshot, reread: false }
  // An empty fragment adds no text; only a new truncation bit needs a row update.
  if (text === '' && params.truncated !== true) return { snapshot, reread: false }
  const bucket = state.buckets.get(agentRunId) ?? makeBucket(agentRunId, new Slots(), new Map(), state.running.get(agentRunId))
  const ix = indexOfBucket(bucket)
  const rawId = rawKey(executionEpoch, itemId)
  const at = ix.raw.get(rawId)
  const old = at === undefined ? undefined : bucket.raw.at(at)
  const before = old?.row.text ?? ''
  const bytes = old?.bytes ?? 0
  // The common next-fragment offset needs no scan of the preceding accumulated text.
  const appended = offset === bytes
  const merged = appended ? before + text : contiguousUtf8Text(before, text, offset)
  const truncated = old?.row.truncated === true || params.truncated === true
  const nextText = merged ?? before
  const reread = merged === null
  if (nextText === before && truncated === (old?.row.truncated === true)) return { snapshot, reread }

  const row = { ...old?.row, agentRunId, executionEpoch, itemId, text: nextText, truncated, updatedAt: new Date().toISOString() }
  // JS strings can end/begin in unpaired surrogate halves; concatenation then turns
  // two replacement characters (six encoded bytes) into one four-byte scalar.
  const tail = before.charCodeAt(before.length - 1), head = text.charCodeAt(0)
  const joinsPair = appended && tail >= 0xd800 && tail <= 0xdbff && head >= 0xdc00 && head <= 0xdfff
  const size = nextText === before ? bytes : appended ? bytes + encoder.encode(text).length - (joinsPair ? 2 : 0) : encoder.encode(nextText).length
  const raw = bucket.raw.with(at ?? bucket.raw.length, { row, order: old?.order ?? state.length, bytes: size })
  let next: Bucket = { ...bucket, raw }
  const visible = state.running.get(agentRunId) === executionEpoch && displayUpdate(row)
  // A legacy host may repeat a key, or a preceding empty marker may become visible.
  // Rebuild this run only in those cases: its original source order determines sequence.
  if (visible && (bucket.max + 1 === bucket.max || ix.duplicate.has(rawId) ||
      (at !== undefined && !displayUpdate(old!.row) && at < raw.length - 1))) {
    next = makeBucket(agentRunId, raw, bucket.sealed, executionEpoch)
  } else {
    // Transfer the disposable lookup cache, not snapshot data. Branching from an old
    // immutable snapshot simply reconstructs its own index from its own pages.
    lookups.delete(bucket)
    if (at === undefined) ix.raw.set(rawId, bucket.raw.length)
    if (visible) {
      next.first = Math.min(next.first, old?.order ?? state.length)
      const key = thinkingEntryKey(agentRunId, executionEpoch, itemId)
      const displayAt = ix.view.get(key)
      const seal = bucket.sealed.get(key)
      const entry = seal ? updatedEntry(seal, visible) : newEntry(visible, key,
        displayAt === undefined ? ++next.max : bucket.view.at(displayAt).sequence)
      if (displayAt === undefined) ix.view.set(key, bucket.view.length)
      if (displayAt === undefined || bucket.view.at(displayAt) !== entry) {
        next.view = bucket.view.with(displayAt ?? bucket.view.length, entry)
      }
    }
    lookups.set(next, ix)
  }
  const buckets = new Map(state.buckets)
  buckets.set(agentRunId, next)
  let order = state.order
  if (!bucket.sealed.size && next.first < bucket.first) {
    // A repaired empty marker may precede another already displayed run.
    if (!old) order = [...order, agentRunId]
    else {
      order = order.filter(id => id !== agentRunId)
      const at = order.findIndex(id => { const b = buckets.get(id)!; return !b.sealed.size && b.first > next.first })
      order.splice(at < 0 ? order.length : at, 0, agentRunId)
    }
  }
  return { snapshot: publishState({ ...state, buckets, order, length: state.length + (old ? 0 : 1), views: undefined }), reread }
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

export type SendTarget = {
  /** Conversation row captured at submit time; a queued send never follows a later selection. */
  itemId?: string | null
  /** Known target thread; absent only for a first send that must create one. */
  threadId?: string | null
  /** Agent captured at submit time for first-send thread creation. */
  agentId?: string | null
  /** A queued supplement: reuse the same-thread in-flight/latest reload snapshot after
   * the earlier receipt, refreshing only when no such snapshot exists. */
  freshSteer?: boolean
  /** Run/epoch captured by the composer; frozen for this delivery and judged by Core. */
  steerTargets?: readonly SteerTarget[]
  /** LoomApp independent/exact-recovery sends never inherit a stored native draft. */
  freshDraft?: boolean
  /** Queued behind an earlier send: a new message, never a retry of its attempt. */
  distinctAttempt?: boolean
  /** The same-thread snapshot used for steer inference, delivered before the request. */
  onPrepared?: (snapshot: ThreadSnapshot | null) => void
}

export type SendResult = { threadId: string; threadMessageId: string | null }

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
  send(text: string, files: File[], recipients?: SendRecipients, onThreadCreated?: (threadId: string) => void, target?: SendTarget): Promise<SendResult>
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
  const reloadSnapshotReads = useRef(new Map<string, Promise<ThreadSnapshot>>())
  const selectionGeneration = useRef(0)
  // An explicit open/select survives background navigation refreshes.
  const requestedThread = useRef<string | null>(null)
  const bootstrapDone = useRef(false)
  const reopenTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reopenAfterDeltas = useRef<(() => void) | null>(null)
  const pendingThoughtDeltas = useRef<{ threadId: string; params: Record<string, unknown>[] } | null>(null)
  const pendingTerminals = useRef(new Map<string, PendingTerminal>())
  const thoughtDeltaTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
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

  const cancelThoughtDeltas = useCallback((): void => {
    if (thoughtDeltaTimer.current !== null) {
      clearTimeout(thoughtDeltaTimer.current)
      thoughtDeltaTimer.current = null
    }
    pendingThoughtDeltas.current = null
  }, [])

  const commit = useCallback((next: Partial<LiveState>): void => {
    const authoritative = next.snapshot !== undefined
      && (next.snapshot === null || toolEvidenceRevision(next.snapshot) === next.snapshot)
    const switched = next.selectedThreadId !== undefined && next.selectedThreadId !== live.current.selectedThreadId
    if (authoritative || switched) cancelThoughtDeltas()
    if (authoritative && next.snapshot) {
      // Only an authorized snapshot can confirm or supersede a terminal invalidation.
      const pending = pendingTerminals.current
      if (pending.size) {
        const runs = new Map(next.snapshot.agentRuns.map(run => [run.id, run]))
        for (const [key, entry] of pending) {
          const run = runs.get(entry.agentRunId)
          if (next.snapshot.thread.id !== entry.threadId || !run
              || run.executionEpoch !== entry.executionEpoch || run.status !== 'running') pending.delete(key)
        }
      }
    }
    if (next.snapshot && toolEvidenceRevision(next.snapshot) === next.snapshot) next = { ...next, snapshot: preserveLiveTruncation(live.current.snapshot, next.snapshot) }
    live.current = { ...live.current, ...next }
    if (next.agents !== undefined) setAgents(next.agents)
    if (next.conversations !== undefined) setConversations(next.conversations)
    if (next.missions !== undefined) setMissions(next.missions)
    if (next.snapshot !== undefined) setSnapshot(next.snapshot)
    if (next.selectedId !== undefined) setSelectedId(next.selectedId)
  }, [cancelThoughtDeltas])

  /** Apply queued masked thought deltas in order as one snapshot commit. The immutable
   * authority token stays untouched, so tool evidence reads do not invalidate. */
  const flushThoughtDeltas = useCallback((reread = true): void => {
    if (thoughtDeltaTimer.current !== null) {
      clearTimeout(thoughtDeltaTimer.current)
      thoughtDeltaTimer.current = null
    }
    const pending = pendingThoughtDeltas.current
    pendingThoughtDeltas.current = null
    if (!pending) return
    const current = live.current
    if (!current.snapshot || current.selectedThreadId !== pending.threadId
        || current.snapshot.thread.id !== pending.threadId) return
    let snapshot = current.snapshot
    let needsReread = false
    for (const params of pending.params) {
      if (typeof params.agentRunId === 'string' && typeof params.executionEpoch === 'number'
          && pendingTerminals.current.has(terminalKey(pending.threadId, params.agentRunId, params.executionEpoch))) continue
      const result = maskedThoughtDelta(snapshot, params)
      if (result.reread) needsReread = true
      if (result.snapshot && result.snapshot !== snapshot) snapshot = result.snapshot
    }
    if (snapshot !== current.snapshot) commit({ snapshot })
    if (needsReread && reread) reopenAfterDeltas.current?.()
  }, [commit])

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
    const snapshotRead = readLoomThreadSnapshot(client, threadId)
    reloadSnapshotReads.current.set(threadId, snapshotRead)
    try {
      const nextSnapshot = await snapshotRead
      const [nextAgents, navigation, nextMissions] = await Promise.all([
        readAgents(client),
        readNavigation(client),
        readMissions(client)
      ])
      if (generation !== listGeneration.current || requestedThread.current !== threadId) return
      const nextConversations = conversationItems(nextAgents, navigation, nextMissions)
      const selected = nextConversations.find(item => item.threadId === threadId)
        ?? live.current.conversations.find(item => item.threadId === threadId || item.id === threadId)
        ?? { id: threadId, threadId, missionId: null, agentId: nextSnapshot.thread.defaultLeadAgentId ?? null,
          title: nextSnapshot.thread.title || '新对话', subtitle: '尚未发送', unread: false, updatedAt: null }
      const conversations = nextConversations.some(item => item.threadId === threadId)
        ? nextConversations : [...nextConversations, selected]
      commit({
        agents: nextAgents,
        conversations,
        missions: nextMissions,
        selectedId: selected.id,
        selectedThreadId: threadId,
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
    } finally {
      // Keep the snapshot promise available for queued supplements until this
      // reload finishes; an older request never removes a newer thread read.
      if (reloadSnapshotReads.current.get(threadId) === snapshotRead) reloadSnapshotReads.current.delete(threadId)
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
    text: string, files: File[], recipients?: SendRecipients, onThreadCreated?: (threadId: string) => void, target?: SendTarget
  ): Promise<SendResult> => {
    const current = live.current
    const selection = selectionGeneration.current
    const requestedAtSubmit = requestedThread.current
    const targetItemId = target?.itemId ?? null
    const originItemId = target ? targetItemId : current.selectedId
    const item = target
      ? (targetItemId !== null ? current.conversations.find(entry => entry.id === targetItemId) ?? null : null)
      : current.conversations.find(entry => entry.id === current.selectedId) ?? null
    // 建单聊 Thread 仍只按第一个被 @ 到的具体助手；群里不 @ 时收件人里已经是主理人。
    // An explicit queued target never falls back to the currently selected room's agent.
    const agentId = target
      ? target.agentId ?? item?.agentId ?? recipients?.memberAgentIds?.[0] ?? null
      : recipients?.memberAgentIds?.[0] ?? item?.agentId ?? current.snapshot?.thread.defaultLeadAgentId ?? null
    let threadId = target ? target.threadId ?? item?.threadId ?? null : item?.threadId ?? null
    setError(null)
    let createdNow = false
    if (!threadId) {
      if (!agentId) throw new Error(uiAttribute('请选择一位助手后再发送。'))
      threadId = await createThreadForAgent(client, agentId)
      createdNow = true
      onThreadCreated?.(threadId)
      bootstrapDone.current = true
      const created: ConversationItem = { id: threadId, threadId, missionId: null,
        agentId, title: current.agents.find(agent => agent.agentId === agentId)?.displayName || '新对话',
        subtitle: '尚未发送', unread: false, updatedAt: null }
      const stillSelected = selection === selectionGeneration.current && requestedAtSubmit === requestedThread.current &&
        live.current.selectedId === originItemId
      if (stillSelected) requestedThread.current = threadId
      commit({
        conversations: [...live.current.conversations.filter(entry => entry.id !== created.id), created],
        ...(stillSelected ? { selectedId: created.id, selectedThreadId: threadId, snapshot: null } : {})
      })
    }
    const sameThread = (snapshot: ThreadSnapshot | null | undefined): ThreadSnapshot | null =>
      snapshot && snapshot.thread.id === threadId ? snapshot : null
    const frozenTargets = target?.steerTargets?.length ? [...target.steerTargets] : null
    let steerSnapshot: ThreadSnapshot | null = null
    if (!createdNow) {
      if (frozenTargets) {
        steerSnapshot = sameThread(live.current.snapshot)
      } else if (target?.freshSteer) {
        // Reuse the active reload, following a replacement once. Never infer a target from
        // a superseded read or let a stream-only render hide a newer authoritative reply.
        const start = toolEvidenceRevision(sameThread(live.current.snapshot))
        let pending = reloadSnapshotReads.current.get(threadId)
        for (let attempt = 0; pending && attempt < 2; attempt++) {
          const read = sameThread(await pending.catch(() => null))
          const latest = reloadSnapshotReads.current.get(threadId)
          if (!latest || latest === pending) {
            steerSnapshot = read
            break
          }
          pending = latest
        }
        const committed = sameThread(live.current.snapshot)
        if (committed && (!steerSnapshot || committed.throughGlobalSequence > steerSnapshot.throughGlobalSequence
          || (committed.throughGlobalSequence === steerSnapshot.throughGlobalSequence && toolEvidenceRevision(committed) !== start))) {
          steerSnapshot = committed
        }
        if (!steerSnapshot) steerSnapshot = sameThread(await readLoomThreadSnapshot(client, threadId).catch(() => null))
      } else {
        steerSnapshot = sameThread(live.current.snapshot)
        if (!steerSnapshot) steerSnapshot = sameThread(await readLoomThreadSnapshot(client, threadId).catch(() => null))
      }
    }
    target?.onPrepared?.(steerSnapshot)
    const baseRecipients: SendRecipients | undefined = recipients ? {
      ...(recipients.memberAgentIds !== undefined ? { memberAgentIds: recipients.memberAgentIds } : {}),
      ...(recipients.allMembers !== undefined ? { allMembers: recipients.allMembers } : {}),
      ...(recipients.mentions !== undefined ? { mentions: recipients.mentions } : {})
    } : undefined
    const activeMemberIds = steerSnapshot
      ? live.current.agents.filter(agent => steerSnapshot!.members.some(member =>
          member.agentId === agent.agentId && member.membershipStatus === 'active')).map(agent => agent.agentId)
      : undefined
    const steerTargets = frozenTargets ?? steerTargetsFor(steerSnapshot, baseRecipients, agentId, activeMemberIds)
    const sendRecipients = steerTargets.length ? { ...(baseRecipients ?? {}), steerTargets } : baseRecipients
    // Let the submitter report rejection against the originating composer, never the global banner.
    const outcome = await sendThreadMessage(client, {
      threadId, text, files,
      ...(sendRecipients ? { recipients: sendRecipients } : {}),
      ...(target?.distinctAttempt ? { distinctAttempt: true } : {}),
      ...(target?.freshDraft ? { freshDraft: true } : {})
    })
    // The receipt already confirms the send. Refresh in the background so a queued
    // follow-up never waits for the whole navigation/work refresh.
    if (live.current.selectedThreadId === threadId) {
      void reloadThread(threadId).catch(nextError => setError(readErrorMessage(nextError)))
    } else {
      void loadAll('invalidation').catch(nextError => setError(readErrorMessage(nextError)))
    }
    return { threadId, threadMessageId: outcome?.threadMessageId ?? null }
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
    reopenAfterDeltas.current = reopen
    const onEvent = (event: CoreEvent): void => {
      const params = event.params && typeof event.params === 'object'
        ? event.params as Record<string, unknown>
        : {}
      const maskedThought = event.method === 'agent.thought.delta' && params.masked === true
      // Any other event (approval, terminal, invalidation) flushes queued text first,
      // so approvals never wait for the frame batch and event order is preserved.
      if (!maskedThought) flushThoughtDeltas()
      const threadId = typeof params.threadId === 'string' ? params.threadId : null
      const agentRunId = typeof params.agentRunId === 'string' ? params.agentRunId : null
      const scopedEvent = THREAD_SCOPE_EVENTS.has(event.method)
      // 运行期流事件（如 agent.thought.block）只带 agentRunId：只有「这个 run 已经在当前快照里」
      // 才算本会话的事件，别的线程的 run 不会让这里多读一次。
      const runThreadId = scopedEvent && threadId === null && agentRunId !== null
        && live.current.snapshot && (thinkingStates.get(live.current.snapshot)?.epochs.has(agentRunId)
          ?? live.current.snapshot.agentRuns.some(run => run.id === agentRunId))
        ? live.current.snapshot?.thread.id ?? null
        : null
      const scopeThreadId = threadId ?? runThreadId
      if (scopeThreadId !== null && scopeThreadId === live.current.selectedThreadId && scopedEvent) {
        if (maskedThought) {
          const executionEpoch = typeof params.executionEpoch === 'number' ? params.executionEpoch : null
          if (scopeThreadId !== null && agentRunId !== null && executionEpoch !== null
              && pendingTerminals.current.has(terminalKey(scopeThreadId, agentRunId, executionEpoch))) {
            // The run is terminally invalidated; wait for the authorized read, never render this tail.
            return
          }
          const pending = pendingThoughtDeltas.current
          if (pending && pending.threadId === scopeThreadId) pending.params.push(params)
          else pendingThoughtDeltas.current = { threadId: scopeThreadId, params: [params] }
          if (thoughtDeltaTimer.current === null) {
            thoughtDeltaTimer.current = setTimeout(() => {
              thoughtDeltaTimer.current = null
              flushThoughtDeltas()
            }, THOUGHT_DELTA_BATCH_MS)
          }
          return
        }
        if (event.method === 'agent_run.terminal' && scopeThreadId !== null && agentRunId !== null) {
          const current = live.current.snapshot
          const run = current && current.thread.id === scopeThreadId
            ? current.agentRuns?.find(candidate => candidate.id === agentRunId)
            : undefined
          const declaredEpoch = params.executionEpoch
          const epochVerified = declaredEpoch === undefined || declaredEpoch === null
            || (typeof declaredEpoch === 'number' && Number.isSafeInteger(declaredEpoch) && declaredEpoch === run?.executionEpoch)
          if (run && run.status === 'running' && epochVerified) {
            pendingTerminals.current.set(terminalKey(scopeThreadId, run.id, run.executionEpoch), {
              threadId: scopeThreadId, agentRunId: run.id, executionEpoch: run.executionEpoch
            })
          }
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
      flushThoughtDeltas()
      const threadId = live.current.selectedThreadId
      // Only a proven, open-thread content-only change can skip navigation/work refresh.
      // Flagless legacy invalidations can also represent plan/candidate or other-room writes.
      const contentOnly = change && !change.resync && !change.referencesChanged && !change.tasksChanged
        && !change.teamsChanged && !change.notificationsChanged && Boolean(change.messages?.length)
        && change.messages!.every(message => message.threadId === threadId && !message.indexChanged)
      if (contentOnly) reopen()
      else refreshFromEvent(true)
    })
    const onFocus = (): void => {
      if (document.visibilityState === 'visible') {
        flushThoughtDeltas()
        refreshFromEvent(true)
      }
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      disposed = true
      reopenAfterDeltas.current = null
      offEvent?.()
      offInvalidated?.()
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
      cancelThoughtDeltas()
      if (reopenTimer.current !== null) {
        clearTimeout(reopenTimer.current)
        reopenTimer.current = null
      }
    }
  }, [client, commit, flushThoughtDeltas, cancelThoughtDeltas])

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
