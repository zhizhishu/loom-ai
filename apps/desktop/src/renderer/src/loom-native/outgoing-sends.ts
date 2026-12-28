import type { ArtifactQuote } from './artifact-quote'
import type { SendRecipients, SteerTarget } from './service'
import type { ConversationItem, ThreadSnapshot } from './types'

/** One message the user already pressed send on. It is display/ordering state only:
 * delivery identity, confirmation and retry stay with `sendThreadMessage`'s commandId
 * and the threadMessageId Core returns. */
export type OutgoingDraft = { text: string; files: File[]; quote?: ArtifactQuote | null }
export type FailedOriginal = OutgoingDraft & { recipients?: SendRecipients; steerTargets?: readonly SteerTarget[]; distinctAttempt?: boolean; commandId?: string }

export type OutgoingStatus = 'queued' | 'sending' | 'confirmed'

export type OutgoingSend = {
  /** Local list key only; never sent to Core or used to match a message body. */
  localId: string
  /** Draft key the user pressed send in (`agent:<id>`, a thread id, or `new`). */
  originKey: string
  /** Conversation row selected at submit time; keeps a queued send on that row. */
  itemId: string | null
  /** Target thread: known at submit time for an old thread, bound after creation otherwise. */
  threadId: string | null
  /** Agent captured at submit time for a first-send thread creation. */
  agentId: string | null
  draft: OutgoingDraft
  recipients?: SendRecipients
  /** Run/epoch captured by the composer for this exact delivery; never re-inferred later. */
  steerTargets?: readonly SteerTarget[]
  /** Whether this send owns the editor draft it was submitted from. */
  consume: boolean
  status: OutgoingStatus
  /** Core's confirmed message id; null until the send receipt returns it. */
  threadMessageId: string | null
  /** Message ids already present in this thread before the request was sent. */
  baselineIds: readonly string[]
  /** Same-thread IDs seen before the receipt, even if a later snapshot drops them. */
  earlyEchoIds?: readonly string[]
  createdAt: string
}

export type NewOutgoing = Omit<OutgoingSend, 'status' | 'threadMessageId' | 'baselineIds'>

export function addOutgoing(sends: readonly OutgoingSend[], entry: NewOutgoing): readonly OutgoingSend[] {
  return [...sends, { ...entry, status: 'queued', threadMessageId: null, baselineIds: [] }]
}

/** A creation receipt binds every queued send from the same origin to the new thread. */
export function bindOutgoingThread(
  sends: readonly OutgoingSend[], originKey: string, threadId: string
): readonly OutgoingSend[] {
  let changed = false
  const next = sends.map(entry => {
    if (entry.originKey !== originKey || entry.threadId !== null) return entry
    changed = true
    return { ...entry, threadId }
  })
  return changed ? next : sends
}

export function startOutgoing(
  sends: readonly OutgoingSend[], localId: string, baselineIds: readonly string[]
): readonly OutgoingSend[] {
  let changed = false
  const next = sends.map(entry => {
    if (entry.localId !== localId) return entry
    changed = true
    return { ...entry, status: 'sending' as const, baselineIds: [...baselineIds] }
  })
  return changed ? next : sends
}

/** Receipt correlation is only by Core's threadMessageId; display/snapshot reconciliation
 * removes the row once that id (even if withdrawn) is present in the thread snapshot. */
export function confirmOutgoing(
  sends: readonly OutgoingSend[], localId: string, threadMessageId: string
): readonly OutgoingSend[] {
  let changed = false
  const next = sends.flatMap(item => {
    if (item.localId !== localId) return [item]
    changed = true
    if (item.earlyEchoIds?.includes(threadMessageId)) return []
    return [{ ...item, status: 'confirmed' as const, threadMessageId, baselineIds: [], earlyEchoIds: undefined }]
  })
  return changed ? next : sends
}

export function removeOutgoing(sends: readonly OutgoingSend[], localId: string): readonly OutgoingSend[] {
  const next = sends.filter(entry => entry.localId !== localId)
  return next.length === sends.length ? sends : next
}

/** Authoritative snapshot reconciliation is by Core's threadMessageId, never by body. */
export function reconcileOutgoing(
  sends: readonly OutgoingSend[], threadId: string, messageIds: ReadonlySet<string>
): readonly OutgoingSend[] {
  let changed = false
  const next = sends.flatMap(entry => {
    if (entry.threadId !== threadId || entry.status === 'queued') return [entry]
    if (entry.threadMessageId !== null) {
      if (!messageIds.has(entry.threadMessageId)) return [entry]
      changed = true
      return []
    }
    const seen = new Set([...entry.baselineIds, ...entry.earlyEchoIds ?? []])
    const added = [...messageIds].filter(id => !seen.has(id))
    if (!added.length) return [entry]
    changed = true
    return [{ ...entry, earlyEchoIds: [...entry.earlyEchoIds ?? [], ...added] }]
  })
  return changed ? next : sends
}

export function belongsToItem(
  entry: Pick<OutgoingSend, 'threadId' | 'originKey' | 'itemId'>,
  item: Pick<ConversationItem, 'id' | 'threadId'> | null
): boolean {
  if (item?.threadId) return entry.threadId === item.threadId
  if (item) return entry.threadId === null ? (entry.originKey === item.id || entry.itemId === item.id)
    : entry.itemId === item.id
  return entry.threadId === null && entry.originKey === 'new'
}

/** Optimistic rows for the selected surface. A confirmed row whose threadMessageId
 * already arrived in this thread's snapshot is filtered out before the prune effect runs. */
export function visibleOutgoingForItem(
  sends: readonly OutgoingSend[],
  item: Pick<ConversationItem, 'id' | 'threadId'> | null,
  snapshot: ThreadSnapshot | null | undefined
): readonly OutgoingSend[] {
  const echoIds = snapshot && item?.threadId && snapshot.thread.id === item.threadId
    ? new Set(snapshot.messages.map(message => message.id))
    : null
  return sends.filter(entry => belongsToItem(entry, item)
    && !(entry.threadMessageId !== null && echoIds?.has(entry.threadMessageId)))
}

/** Only queued/sending rows are in flight; a confirmed row awaiting its snapshot
 * echo stays visible but never blocks attachments, quotes or retries. */
export function hasInFlightOutgoing(
  sends: readonly OutgoingSend[],
  item: Pick<ConversationItem, 'id' | 'threadId'> | null,
  snapshot: ThreadSnapshot | null | undefined
): boolean {
  return visibleOutgoingForItem(sends, item, snapshot).some(entry => entry.status !== 'confirmed')
}

/** Any visible optimistic row, including a confirmed one still waiting for echo;
 * used only to reuse the same-thread reload snapshot for a follow-up supplement. */
export function hasVisibleOutgoing(
  sends: readonly OutgoingSend[],
  item: Pick<ConversationItem, 'id' | 'threadId'> | null,
  snapshot: ThreadSnapshot | null | undefined
): boolean {
  return visibleOutgoingForItem(sends, item, snapshot).length > 0
}

/** In-flight rows that cannot yet be positively matched to the server snapshot.
 * We never hide authoritative rows and never guess by time/order/uniqueness: another
 * device or external person may have written first. The UI keeps the server row and
 * briefly shows these local rows as pending confirmation (without repeating their body)
 * until Core returns the matching threadMessageId. */
export function unconfirmedInFlightIds(
  sends: readonly OutgoingSend[], snapshot: ThreadSnapshot | null | undefined
): readonly string[] {
  if (!snapshot) return []
  const inFlight = sends.filter(entry => entry.threadId === snapshot.thread.id
    && entry.status === 'sending' && entry.threadMessageId === null)
  if (!inFlight.length) return []
  const claimed = new Set(sends.flatMap(item => item.threadMessageId ? [item.threadMessageId] : []))
  return inFlight.filter(entry => {
    const baseline = new Set(entry.baselineIds)
    return snapshot.messages.some(message =>
      (message.authorType === 'user' || message.authorType === 'external_principal')
      && !baseline.has(message.id) && !claimed.has(message.id))
  }).map(entry => entry.localId)
}

/** Per-conversation send queue. A send without an affirmative receipt halts all
 * successors; queued originals are failed independently, never auto-created or replayed. */
export type SendQueue = {
  tail: Promise<void>
  threadId: string | null
  count: number
  keys: Set<string>
  halted: boolean
}

export function createSendQueue(threadId: string | null): SendQueue {
  return { tail: Promise.resolve(), threadId, count: 0, keys: new Set(), halted: false }
}

export function enqueueSendQueue(
  queue: SendQueue,
  task: () => Promise<boolean>,
  hooks?: { onStopped?: () => void; onIdle?: () => void }
): Promise<boolean> {
  queue.count += 1
  const run = queue.tail.then(async () => {
    if (queue.halted) {
      hooks?.onStopped?.()
      return false
    }
    try {
      const ok = await task()
      if (!ok) queue.halted = true
      return ok
    } catch {
      // A task rejection is the same as no affirmative receipt: settle false,
      // halt the queue, and never let successors run their task.
      queue.halted = true
      hooks?.onStopped?.()
      return false
    }
  }).finally(() => {
    queue.count -= 1
    if (queue.count === 0) hooks?.onIdle?.()
  })
  queue.tail = run.then(() => undefined, () => undefined)
  return run
}

/** Restore into an empty draft, or explicitly merge pure text only. Failed attachments
 * or quotes are never silently mixed into a different later draft. */
export function mergeRecoveredDraft(current: OutgoingDraft, recovery: OutgoingDraft): OutgoingDraft {
  const empty = !current.text.trim() && current.files.length === 0 && !current.quote
  if (empty) return { text: recovery.text, files: [...recovery.files], quote: recovery.quote ?? null }
  if (current.files.length || recovery.files.length || current.quote || recovery.quote) {
    return { ...current, files: [...current.files], quote: current.quote ?? null }
  }
  const text = current.text && recovery.text ? `${current.text}\n\n${recovery.text}` : current.text || recovery.text
  return { text, files: [], quote: null }
}
