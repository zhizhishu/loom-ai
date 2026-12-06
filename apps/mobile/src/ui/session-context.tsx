import { AppState, type AppStateStatus } from 'react-native'
import Constants from 'expo-constants'
import * as SecureStore from 'expo-secure-store'
import { fetch as expoFetch } from 'expo/fetch'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { LoomMobileClient, LoomSessionRequired, probeAuthStatus } from '../loom/client.mjs'
import { createDeviceStore, normalizeDeviceLabel } from '../loom/device-store.mjs'
import { normalizeApiBase } from '../loom/endpoint.mjs'
import { parseBoundLoginTicket, parseLoginErrorFragment } from '../loom/login-ticket.mjs'
import { createSavedServersStore } from '../loom/saved-servers.mjs'

/**
 * Session state for the LOOM mobile shell.
 *
 * Deliberate limits, matching `src/loom/client.mjs`:
 * - the owner token, a scan ticket and the editor proof live only inside one
 *   in-memory client; the token comes back from the Host as a Session and is never
 *   written to disk, so a restart always asks to sign in again;
 * - renewal is explicit (`client.renew()`), never a background timer;
 * - only origins (`createSavedServersStore`) and one origin-bound device pairing id
 *   (`createDeviceStore`) are remembered — never a credential;
 * - every read/write goes through the Host's own RPC results. This module turns
 *   them into narrow, verified view shapes and refuses to render anything else.
 */

export type ConnectionState = 'connecting' | 'live' | 'offline' | 'unauthenticated'

export type SessionStatus = 'booting' | 'signed-out' | 'signed-in'

export interface SavedServer {
  apiBase: string
  label: string | null
}

export interface ThreadRow {
  id: string
  title: string
  lastActivityAt: string
  /** `'loading' | 'unread_completed' | 'none'`, straight from Core. */
  marker: string
  lead: { agentId: string; displayName: string } | null
}

export interface MessageRow {
  id: string
  sequence: number
  /** `'user' | 'agent' | 'system' | 'external_principal'`. */
  authorType: string
  /** `authorDisplayName` when Core sent one, else the raw author type. Never invented. */
  authorLabel: string
  body: string
  createdAt: string
  withdrawn: boolean
}

export interface ApprovalOption {
  optionId: string
  /** `'allow_once' | 'allow_session' | 'deny' | 'cancel' | 'other'`. */
  kind: string
  label: string
  consequence: string
}

export interface ApprovalCard {
  id: string
  /** The revision this request was read at; the Host refuses a stale decision. */
  version: number
  actionKind: string
  summary: string
  reason: string | null
  requestedAt: string
  options: ApprovalOption[]
}

export interface ThreadView {
  id: string
  title: string
  throughGlobalSequence: number
  messages: MessageRow[]
  approvals: ApprovalCard[]
}

export interface MessagePageView {
  messages: MessageRow[]
  hasMore: boolean
  nextBeforeSequence: number | null
  throughGlobalSequence: number
}

export type ReadResult<T> = { ok: true; value: T } | { ok: false; error: string }

/** One write whose outcome is not yet settled, session-scoped and in memory only. */
export interface PendingCommand {
  /** `send:<threadId>` or `approval:<threadId>:<approvalId>`. */
  key: string
  kind: 'send' | 'approval'
  commandId: string
  /** The exact operation and params the write was sent with; reconcile uses these verbatim. */
  operation: string
  params: Record<string, unknown>
  threadId: string
  approvalId: string | null
  /** The composer text a send must keep until its outcome is known; null for a decision. */
  draft: string | null
  createdAt: string
  /**
   * `sending` exists only between the synchronous reservation and the settle; it
   * is what blocks a remount or a same-tick second tap from writing again.
   */
  state: 'sending' | 'unconfirmed' | 'checking' | 'recorded' | 'error'
  note: string | null
}

/** What a caller reserves before it starts a write. */
export interface BeginCommandInput {
  kind: 'send' | 'approval'
  commandId: string
  operation: string
  params: Record<string, unknown>
  threadId: string
  approvalId?: string | null
  draft?: string | null
}

/** How a reserved write ended. A bare rejection is not ambiguous: the Host answered. */
export type SettleOutcome = 'confirmed' | 'rejected' | 'ambiguous'

export interface SettleCommandInput {
  key: string
  commandId: string
  outcome: SettleOutcome
  note?: string | null
}

/** A pending command plus what is needed to settle it honestly; never rendered. */
interface PendingEntry extends PendingCommand {
  client: LoomMobileClient
  generation: number
}

/**
 * Outcome of one write.
 *
 * `final` separates a definite refusal — nothing may be tracked, no status can
 * change — from an unknown result, where the command may already have landed and
 * must be reconciled by its own operation and params before anything else is
 * written to the same key.
 */
export type CommandOutcome =
  | { ok: true; status: 'applied' | 'accepted'; code: string }
  | { ok: false; final: boolean; error: string }

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textField(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function numberField(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function unsupported(what: string): { ok: false; error: string } {
  return { ok: false, error: `This app cannot read the ${what} shape this server sent. Update the app or the Host.` }
}

// ------------------------------------------------------------- view shapes

/** One `NavigationThreadItem`, verified field by field. */
function readThreadRow(raw: unknown): ReadResult<ThreadRow> {
  if (!isRecord(raw)) return unsupported('thread row')
  const id = textField(raw.id)
  const title = textField(raw.title)
  const lastActivityAt = textField(raw.lastActivityAt)
  if (id === null || title === null || lastActivityAt === null) return unsupported('thread row')
  let lead: ThreadRow['lead'] = null
  if (raw.defaultLead !== null && raw.defaultLead !== undefined) {
    if (!isRecord(raw.defaultLead)) return unsupported('thread lead')
    const agentId = textField(raw.defaultLead.agentId)
    const displayName = textField(raw.defaultLead.displayName)
    if (agentId === null || displayName === null) return unsupported('thread lead')
    lead = { agentId, displayName }
  }
  const marker = textField(raw.marker)
  if (marker === null) return unsupported('thread marker')
  return { ok: true, value: { id, title, lastActivityAt, marker, lead } }
}

/**
 * `navigation.snapshot` → the unified thread list (schemaVersion 3).
 *
 * Flattened exactly like `service.ts` `navigationThreads` (98-125): quick chat
 * first, then every project group in Host order, each thread kept once (the
 * first occurrence wins) and the result sorted newest activity first. An
 * unreadable project group fails the whole read instead of being skipped, so the
 * list can never look shorter than what the Host actually sent.
 */
export function readNavigationSnapshot(raw: unknown): ReadResult<{ throughGlobalSequence: number; threads: ThreadRow[] }> {
  if (!isRecord(raw)) return unsupported('navigation snapshot')
  if (numberField(raw.schemaVersion) !== 3) return unsupported('navigation snapshot version')
  const throughGlobalSequence = numberField(raw.throughGlobalSequence)
  if (throughGlobalSequence === null) return unsupported('navigation snapshot')
  if (!isRecord(raw.quickChat) || !Array.isArray(raw.quickChat.recentThreads)) return unsupported('quick chat group')
  if (!Array.isArray(raw.projects)) return unsupported('project groups')
  const groups: unknown[][] = [raw.quickChat.recentThreads]
  for (const group of raw.projects) {
    if (!isRecord(group) || !Array.isArray(group.recentThreads)) return unsupported('project group')
    groups.push(group.recentThreads)
  }
  const seen = new Set<string>()
  const threads: ThreadRow[] = []
  for (const group of groups) {
    for (const candidate of group) {
      const row = readThreadRow(candidate)
      if (!row.ok) return row
      if (seen.has(row.value.id)) continue
      seen.add(row.value.id)
      threads.push(row.value)
    }
  }
  threads.sort((left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt))
  return { ok: true, value: { throughGlobalSequence, threads } }
}

function readMessages(raw: unknown): ReadResult<MessageRow[]> {
  if (!Array.isArray(raw)) return unsupported('message list')
  const messages: MessageRow[] = []
  for (const item of raw) {
    if (!isRecord(item)) return unsupported('message')
    const id = textField(item.id)
    const sequence = numberField(item.sequence)
    const authorType = textField(item.authorType)
    const body = typeof item.body === 'string' ? item.body : null
    const createdAt = textField(item.createdAt)
    const withdrawn = typeof item.withdrawn === 'boolean' ? item.withdrawn : null
    if (id === null || sequence === null || authorType === null || body === null || createdAt === null || withdrawn === null) {
      return unsupported('message')
    }
    messages.push({
      id,
      sequence,
      authorType,
      authorLabel: textField(item.authorDisplayName) ?? authorType,
      body,
      createdAt,
      withdrawn
    })
  }
  return { ok: true, value: messages }
}

/** `threads.open` → `ThreadOpenProjection` (schemaVersion 9). */
export function readThreadView(raw: unknown): ReadResult<ThreadView> {
  if (!isRecord(raw)) return unsupported('thread')
  if (numberField(raw.schemaVersion) !== 9) return unsupported('thread projection version')
  const throughGlobalSequence = numberField(raw.throughGlobalSequence)
  if (throughGlobalSequence === null) return unsupported('thread')
  if (!isRecord(raw.thread)) return unsupported('thread')
  const id = textField(raw.thread.id)
  const title = textField(raw.thread.title)
  if (id === null || title === null) return unsupported('thread')
  const messages = readMessages(raw.messages)
  if (!messages.ok) return messages
  if (!Array.isArray(raw.approvals)) return unsupported('approval list')
  const approvals: ApprovalCard[] = []
  for (const item of raw.approvals) {
    if (!isRecord(item)) return unsupported('approval')
    // Only pending requests can be acted on; resolved ones are not a card.
    if (item.status !== 'pending') continue
    const approvalId = textField(item.id)
    const version = numberField(item.version)
    const actionKind = textField(item.actionKind)
    const summary = textField(item.actionSummary)
    const requestedAt = textField(item.requestedAt)
    if (approvalId === null || version === null || actionKind === null || summary === null || requestedAt === null) {
      return unsupported('approval')
    }
    if (!Array.isArray(item.options)) return unsupported('approval options')
    const options: ApprovalOption[] = []
    for (const option of item.options) {
      if (!isRecord(option)) return unsupported('approval option')
      const optionId = textField(option.optionId)
      const kind = textField(option.kind)
      const label = textField(option.label)
      const consequence = typeof option.consequence === 'string' ? option.consequence : null
      if (optionId === null || kind === null || label === null || consequence === null) {
        return unsupported('approval option')
      }
      options.push({ optionId, kind, label, consequence })
    }
    if (options.length === 0) return unsupported('approval options')
    approvals.push({
      id: approvalId,
      version,
      actionKind,
      summary,
      reason: typeof item.reason === 'string' ? item.reason : null,
      requestedAt,
      options
    })
  }
  return {
    ok: true,
    value: { id, title, throughGlobalSequence, messages: messages.value, approvals }
  }
}

/** `thread.messages.page` → `ThreadMessagePage` (schemaVersion 1). */
export function readMessagePage(raw: unknown): ReadResult<MessagePageView> {
  if (!isRecord(raw)) return unsupported('message page')
  if (numberField(raw.schemaVersion) !== 1) return unsupported('message page version')
  const throughGlobalSequence = numberField(raw.throughGlobalSequence)
  if (throughGlobalSequence === null || typeof raw.hasMore !== 'boolean') return unsupported('message page')
  const nextBeforeSequence = raw.nextBeforeSequence === null ? null : numberField(raw.nextBeforeSequence)
  if (raw.nextBeforeSequence !== null && nextBeforeSequence === null) return unsupported('message page')
  const messages = readMessages(raw.messages)
  if (!messages.ok) return messages
  return {
    ok: true,
    value: { messages: messages.value, hasMore: raw.hasMore, nextBeforeSequence, throughGlobalSequence }
  }
}

/** `thread.messages.send` → `SendThreadMessageResult`. */
export function readSendOutcome(raw: unknown): CommandOutcome {
  if (!isRecord(raw) || !isRecord(raw.commandResult)) {
    return { ok: false, final: false, error: 'The server did not say whether this message was accepted. The text is kept.' }
  }
  const status = raw.commandResult.status
  const code = typeof raw.commandResult.code === 'string' ? raw.commandResult.code : ''
  if (status === 'rejected') {
    return { ok: false, final: true, error: code === '' ? 'The Host refused this message. The text is kept.' : `The Host refused this message (${code}). The text is kept.` }
  }
  if (status !== 'applied' && status !== 'accepted') {
    return { ok: false, final: false, error: 'This message’s outcome is unknown. Check its status before writing again.' }
  }
  return { ok: true, status, code }
}

/** `action.approvals.resolve` → `StoredCommandResult`. */
export function readApprovalOutcome(raw: unknown): CommandOutcome {
  if (!isRecord(raw)) return { ok: false, final: false, error: 'The server did not say whether this decision was recorded.' }
  const status = raw.status
  const code = typeof raw.code === 'string' ? raw.code : ''
  if (status === 'rejected') {
    return { ok: false, final: true, error: code === '' ? 'The Host refused this decision. Refresh and try again.' : `The Host refused this decision (${code}). Refresh and try again.` }
  }
  if (status !== 'applied' && status !== 'accepted') {
    return { ok: false, final: false, error: 'This decision’s outcome is unknown. Check its status before deciding again.' }
  }
  if (!isRecord(raw.payload)) {
    // Applied with no readable receipt: the decision is recorded, so the honest
    // move is to re-read Host truth, never to invite the same decision again.
    return {
      ok: false,
      final: true,
      error: 'The Host applied this decision but its receipt could not be read. The thread is re-read instead of asking again.'
    }
  }
  return { ok: true, status, code }
}

/** True when the failure means "sign in again" rather than "try later". */
export function isSessionLost(error: unknown): boolean {
  if (error instanceof LoomSessionRequired) return true
  return isRecord(error) && error.code === 'session_required'
}

export function describeError(error: unknown, fallback: string): string {
  if (error instanceof Error && typeof error.message === 'string' && error.message.trim() !== '') return error.message
  return fallback
}

// ------------------------------------------------------------------ session

export interface LoomSessionValue {
  status: SessionStatus
  /** Non-null only while signed in; holds the credential in memory only. */
  client: LoomMobileClient | null
  origin: string | null
  ownerId: string | null
  connectionState: ConnectionState
  /** Bumps on every Host invalidation; screens re-read when it changes. */
  revision: number
  savedServers: SavedServer[]
  /** False until the saved list has been read; an unread list is not an empty one. */
  serversReadable: boolean
  authError: string | null
  probeServerAuth(apiBase: string): ReturnType<typeof probeAuthStatus>
  signInWithPassword(apiBase: string, identifier: string, password: string): Promise<string | null>
  cancelSignIn(): void
  handleAuthCallback(url: string): Promise<void>
  signInWithToken(originInput: string, token: string): Promise<string | null>
  signInWithTicket(originInput: string, ticketLink: string): Promise<string | null>
  signOut(): Promise<void>
  /** A read/write hit `session_required`: drop the client and go back to sign-in. */
  reportSessionLost(message: string): void
  refreshSavedServers(): Promise<void>
  forgetSavedServer(apiBase: string): Promise<void>
  /**
   * Increments on every attach/sign-out/session loss. An async callback that
   * started under one generation must not publish state under another.
   */
  generation: number
  /** Unsettled writes for this session, oldest first; re-rendered after screen remounts. */
  pendingCommands: PendingCommand[]
  findPending(key: string): PendingCommand | null
  /**
   * Reserve a key synchronously, before the network await. False when the key is
   * already held (a write for it is sending or unsettled).
   */
  beginCommand(input: BeginCommandInput): boolean
  /** Settle the matching reservation only: same key, command id, client, generation. */
  settleCommand(input: SettleCommandInput): void
  /** Ask the Host about the stored operation and exact params. Never writes. */
  checkPending(key: string): Promise<void>
  /**
   * Drop one record. An unknown write is only ever dropped through this explicit,
   * warned path, which hands the command id to `client.forgetUnconfirmed`.
   */
  dismissPending(key: string): void
}

const LoomSessionContext = createContext<LoomSessionValue | null>(null)

/**
 * This phone's label in the Host's device list: the platform's own device name,
 * trimmed and bounded by the store. A display aid only — never an identity, never
 * a fingerprint — and it is only ever written next to the pairing id.
 */
function currentDeviceLabel(): string {
  // `deviceName` is optional on some platforms (and null on the web), so it is read
  // as unknown and allowed to fall back rather than being trusted.
  const constants = Constants as unknown as { deviceName?: unknown }
  return normalizeDeviceLabel(constants.deviceName) ?? 'Loom mobile'
}

export function LoomSessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionStatus>('booting')
  const [client, setClient] = useState<LoomMobileClient | null>(null)
  const [origin, setOrigin] = useState<string | null>(null)
  const [ownerId, setOwnerId] = useState<string | null>(null)
  const [connectionState, setConnectionState] = useState<ConnectionState>('connecting')
  const [revision, setRevision] = useState(0)
  const [savedServers, setSavedServers] = useState<SavedServer[]>([])
  const [serversReadable, setServersReadable] = useState(false)
  const [authError, setAuthError] = useState<string | null>(null)
  const [pendingCommands, setPendingCommands] = useState<PendingCommand[]>([])
  const [generation, setGeneration] = useState(0)

  const storeRef = useRef<ReturnType<typeof createSavedServersStore> | null>(null)
  const deviceStoreRef = useRef<ReturnType<typeof createDeviceStore> | null>(null)
  const unsubscribeRef = useRef<(() => void) | null>(null)
  const pendingRef = useRef<Map<string, PendingEntry>>(new Map())
  const generationRef = useRef(0)
  const attemptRef = useRef(0)
  const authTargetRef = useRef<{ origin: string; server: boolean } | null>(null)

  const cancelSignIn = useCallback(() => {
    attemptRef.current += 1
    authTargetRef.current = null
  }, [])

  const probeServerAuth = useCallback(async (apiBase: string) => {
    cancelSignIn()
    const attempt = attemptRef.current
    const normalized = normalizeApiBase(apiBase)
    if (normalized.ok) authTargetRef.current = { origin: normalized.url as string, server: true }
    const result = await probeAuthStatus(apiBase, { fetch: expoFetch })
    if (attemptRef.current === attempt && authTargetRef.current) {
      authTargetRef.current.server = result.kind === 'server' || result.kind === 'probe_error'
    }
    return result
  }, [cancelSignIn])

  const publishPending = useCallback(() => {
    setPendingCommands(
      Array.from(pendingRef.current.values()).map(entry => ({
        key: entry.key,
        kind: entry.kind,
        commandId: entry.commandId,
        operation: entry.operation,
        params: entry.params,
        threadId: entry.threadId,
        approvalId: entry.approvalId,
        draft: entry.draft,
        createdAt: entry.createdAt,
        state: entry.state,
        note: entry.note
      }))
    )
  }, [])

  const bumpGeneration = useCallback(() => {
    generationRef.current += 1
    setGeneration(generationRef.current)
  }, [])

  const dropAllPending = useCallback(() => {
    pendingRef.current.clear()
    publishPending()
  }, [publishPending])

  const store = useCallback(() => {
    if (storeRef.current === null) storeRef.current = createSavedServersStore(SecureStore)
    return storeRef.current
  }, [])

  const deviceStore = useCallback(() => {
    if (deviceStoreRef.current === null) deviceStoreRef.current = createDeviceStore(SecureStore)
    return deviceStoreRef.current
  }, [])

  const publishSavedServers = useCallback(() => {
    setSavedServers(store().list() as SavedServer[])
    setServersReadable(store().readable as boolean)
  }, [store])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        await store().load()
        if (!cancelled) publishSavedServers()
      } catch {
        if (!cancelled) setServersReadable(false)
      }
      if (!cancelled) setStatus(current => (current === 'booting' ? 'signed-out' : current))
    })()
    return () => {
      cancelled = true
    }
  }, [store, publishSavedServers])

  useEffect(
    () => () => {
      unsubscribeRef.current?.()
      unsubscribeRef.current = null
      cancelSignIn()
    },
    [cancelSignIn]
  )

  const attach = useCallback((next: LoomMobileClient, nextOrigin: string) => {
    unsubscribeRef.current?.()
    unsubscribeRef.current = next.subscribe(
      (changed: unknown) => {
        // Any Host invalidation can move the thread list or a thread's timeline.
        if (isRecord(changed)) setRevision(value => value + 1)
      },
      (state: unknown) => setConnectionState(state as ConnectionState)
    )
    // A new session never inherits another session's unsettled writes.
    dropAllPending()
    bumpGeneration()
    setClient(next)
    setOrigin(nextOrigin)
    setOwnerId(next.ownerId as string | null)
    setConnectionState(next.connectionState as ConnectionState)
    setAuthError(null)
    setStatus('signed-in')
  }, [bumpGeneration, dropAllPending])

  const signInWithPassword = useCallback(async (apiBase: string, identifier: string, password: string) => {
    const normalized = normalizeApiBase(apiBase)
    if (!normalized.ok) return normalized.error as string
    const attempt = ++attemptRef.current
    const startedAt = generationRef.current
    // Members never inherit an origin-wide Host device/editor identity.
    const next = new LoomMobileClient(normalized.url as string, { fetch: expoFetch })
    try {
      await next.loginWithPassword(identifier, password)
    } catch (error) {
      return attemptRef.current !== attempt ? 'Sign-in was superseded.' : describeError(error, 'Server sign-in did not complete.')
    }
    if (attemptRef.current !== attempt || generationRef.current !== startedAt) {
      void next.logout().catch(() => undefined)
      return 'Sign-in was superseded.'
    }
    authTargetRef.current = null
    attach(next, normalized.url as string)
    try { await store().record(normalized.url); publishSavedServers() } catch { /* address only */ }
    return null
  }, [attach, store, publishSavedServers])

  const signInWithToken = useCallback(
    async (originInput: string, token: string) => {
      const normalized = normalizeApiBase(originInput)
      if (!normalized.ok) return normalized.error as string
      const attempt = ++attemptRef.current
      const startedAt = generationRef.current
      const authTarget = authTargetRef.current
      const next = new LoomMobileClient(normalized.url as string, {
        fetch: expoFetch,
        // Only a positively identified personal/legacy Host may resume pairing.
        deviceStore: authTarget && authTarget.origin === normalized.url && !authTarget.server ? deviceStore() : null,
        deviceLabel: currentDeviceLabel()
      })
      try {
        await next.login(token)
      } catch (error) {
        return describeError(error, 'Sign-in did not complete. Check the server address and the token.')
      }
      if (attemptRef.current !== attempt || generationRef.current !== startedAt) {
        void next.logout().catch(() => undefined)
        return 'Sign-in was superseded.'
      }
      authTargetRef.current = null
      attach(next as LoomMobileClient, normalized.url as string)
      try {
        await store().record(normalized.url)
        publishSavedServers()
      } catch {
        // Remembering the origin is a convenience; it never blocks a live session.
      }
      return null
    },
    [attach, deviceStore, store, publishSavedServers]
  )

  const signInWithTicket = useCallback(
    async (originInput: string, ticketLink: string) => {
      const normalized = normalizeApiBase(originInput)
      if (!normalized.ok) return normalized.error as string
      // Web callbacks remain bound to the explicitly selected server.
      const callbackError = parseLoginErrorFragment(ticketLink, normalized.url as string)
      if (callbackError.ok) return callbackError.message
      const parsed = parseBoundLoginTicket(ticketLink, normalized.url as string)
      if (!parsed.ok) return parsed.error
      const attempt = ++attemptRef.current
      const startedAt = generationRef.current
      const authTarget = authTargetRef.current
      const next = new LoomMobileClient(normalized.url as string, {
        fetch: expoFetch,
        deviceStore: authTarget && authTarget.origin === normalized.url && !authTarget.server ? deviceStore() : null,
        deviceLabel: currentDeviceLabel()
      })
      try {
        await next.loginTicket(parsed.ticket)
      } catch (error) {
        return describeError(error, 'Scan sign-in did not complete. Generate a new QR code on the Host.')
      }
      if (attemptRef.current !== attempt || generationRef.current !== startedAt) {
        void next.logout().catch(() => undefined)
        return 'Sign-in was superseded.'
      }
      authTargetRef.current = null
      attach(next as LoomMobileClient, normalized.url as string)
      try {
        await store().record(normalized.url)
        publishSavedServers()
      } catch {
        // See signInWithToken.
      }
      return null
    },
    [attach, deviceStore, store, publishSavedServers]
  )

  const handleAuthCallback = useCallback(async (url: string) => {
    const target = authTargetRef.current
    if (!target || client !== null) {
      setAuthError('Choose the server on the sign-in screen before opening a login ticket.')
      return
    }
    const attempt = attemptRef.current
    const failure = await signInWithTicket(target.origin, url)
    if (failure !== null && authTargetRef.current === target && attemptRef.current <= attempt + 1) setAuthError(failure)
  }, [client, signInWithTicket])

  const signOut = useCallback(async () => {
    cancelSignIn()
    const active = client
    unsubscribeRef.current?.()
    unsubscribeRef.current = null
    dropAllPending()
    bumpGeneration()
    setClient(null)
    setOrigin(null)
    setOwnerId(null)
    setConnectionState('unauthenticated')
    setAuthError(null)
    setStatus('signed-out')
    if (active !== null) {
      // The Session is already gone from this app; a failed logout is not a user problem.
      await active.logout().catch(() => undefined)
    }
  }, [client, dropAllPending, bumpGeneration, cancelSignIn])

  const reportSessionLost = useCallback((message: string) => {
    cancelSignIn()
    unsubscribeRef.current?.()
    unsubscribeRef.current = null
    dropAllPending()
    bumpGeneration()
    setClient(null)
    setOrigin(null)
    setOwnerId(null)
    setConnectionState('unauthenticated')
    setAuthError(message)
    setStatus('signed-out')
  }, [bumpGeneration, dropAllPending, cancelSignIn])

  useEffect(() => {
    if (client === null) return
    const startedAt = generationRef.current
    let active = true
    const sub = AppState.addEventListener('change', (state: AppStateStatus) => {
      if (state !== 'active' || generationRef.current !== startedAt) return
      void client.renew().catch((error: unknown) => {
        if (active && generationRef.current === startedAt && isSessionLost(error)) {
          reportSessionLost(describeError(error, 'The session has ended. Sign in again.'))
        }
      })
    })
    return () => { active = false; sub.remove() }
  }, [client, reportSessionLost])

  const findPending = useCallback((key: string): PendingCommand | null => {
    const entry = pendingRef.current.get(key)
    if (entry === undefined) return null
    return {
      key: entry.key,
      kind: entry.kind,
      commandId: entry.commandId,
      operation: entry.operation,
      params: entry.params,
      threadId: entry.threadId,
      approvalId: entry.approvalId,
      draft: entry.draft,
      createdAt: entry.createdAt,
      state: entry.state,
      note: entry.note
    }
  }, [])

  /**
   * Reserves the key synchronously, before the caller's first await: a remount or
   * a second tap in the same tick reads this map and is refused, and the composer
   * stays blocked until the write is settled.
   */
  const beginCommand = useCallback(
    (input: BeginCommandInput): boolean => {
      if (client === null) return false
      const approvalId = input.approvalId ?? null
      const key = input.kind === 'send' ? `send:${input.threadId}` : `approval:${input.threadId}:${approvalId ?? ''}`
      if (pendingRef.current.has(key)) return false
      const entry: PendingEntry = {
        key,
        kind: input.kind,
        commandId: input.commandId,
        operation: input.operation,
        params: input.params,
        threadId: input.threadId,
        approvalId,
        draft: input.draft ?? null,
        createdAt: new Date().toISOString(),
        state: 'sending',
        note: null,
        // The client that took the write is the only one that can reconcile it.
        client,
        generation: generationRef.current
      }
      pendingRef.current.set(key, entry)
      publishPending()
      return true
    },
    [client, publishPending]
  )

  /**
   * Settles the reservation it belongs to and nothing else: same key, same
   * command id, same client, same generation. `confirmed` and `rejected` clear;
   * `ambiguous` keeps the entry and makes it checkable.
   */
  const settleCommand = useCallback(
    (input: SettleCommandInput) => {
      const entry = pendingRef.current.get(input.key)
      if (entry === undefined) return
      if (entry.commandId !== input.commandId) return
      if (entry.client !== client) return
      if (entry.generation !== generationRef.current) return
      if (input.outcome === 'ambiguous') {
        entry.state = 'unconfirmed'
        entry.note = input.note ?? null
        publishPending()
        return
      }
      pendingRef.current.delete(input.key)
      publishPending()
    },
    [client, publishPending]
  )

  const checkPending = useCallback(
    async (key: string) => {
      const entry = pendingRef.current.get(key)
      if (entry === undefined || entry.state === 'sending' || entry.state === 'checking') return
      const startedAt = generationRef.current
      entry.state = 'checking'
      entry.note = null
      publishPending()
      try {
        // Exactly the stored operation and params; this only reads the receipt.
        const receipt = await entry.client.reconcile({ operation: entry.operation, params: entry.params })
        if (generationRef.current !== startedAt) return
        const current = pendingRef.current.get(key)
        // Dismissal may have freed this key for a different command while awaiting.
        if (current !== entry) return
        if (receipt.state === 'recorded') {
          if (receipt.error) {
            const code = isRecord(receipt.error) ? (textField(receipt.error.code) ?? 'request_failed') : 'request_failed'
            current.state = 'error'
            current.note = `The Host recorded this command and refused it (${code}).`
          } else {
            current.state = 'recorded'
            current.note = null
          }
        } else {
          current.state = 'unconfirmed'
          current.note = 'The Host still cannot say whether this command landed. Nothing new can be written here until it does.'
        }
      } catch (failure) {
        if (generationRef.current !== startedAt) return
        if (isSessionLost(failure)) {
          reportSessionLost(describeError(failure, 'The session has ended. Sign in again.'))
          return
        }
        const current = pendingRef.current.get(key)
        if (current === entry) {
          current.state = 'unconfirmed'
          current.note = describeError(failure, 'The Host could not be asked about this command.')
        }
      }
      publishPending()
    },
    [publishPending, reportSessionLost]
  )

  const dismissPending = useCallback(
    (key: string) => {
      const entry = pendingRef.current.get(key)
      if (entry === undefined) return
      // A write still on the wire is passive: there is nothing to dismiss yet.
      if (entry.state === 'sending') return
      if (entry.state === 'unconfirmed' || entry.state === 'checking') {
        // The audited dismissal: the client drops its in-flight record for this id.
        entry.client.forgetUnconfirmed(entry.commandId)
      }
      pendingRef.current.delete(key)
      publishPending()
    },
    [publishPending]
  )

  const refreshSavedServers = useCallback(async () => {
    try {
      await store().load()
    } catch {
      // Handled by publishSavedServers via the store's own `readable`.
    }
    publishSavedServers()
  }, [store, publishSavedServers])

  const forgetSavedServer = useCallback(
    async (apiBase: string) => {
      try {
        await store().remove(apiBase)
      } finally {
        publishSavedServers()
      }
    },
    [store, publishSavedServers]
  )

  const value = useMemo<LoomSessionValue>(
    () => ({
      status,
      client,
      origin,
      ownerId,
      connectionState,
      revision,
      savedServers,
      serversReadable,
      authError,
      probeServerAuth,
      signInWithPassword,
      cancelSignIn,
      handleAuthCallback,
      signInWithToken,
      signInWithTicket,
      signOut,
      reportSessionLost,
      refreshSavedServers,
      forgetSavedServer,
      generation,
      pendingCommands,
      findPending,
      beginCommand,
      settleCommand,
      checkPending,
      dismissPending
    }),
    [
      status,
      client,
      origin,
      ownerId,
      connectionState,
      revision,
      savedServers,
      serversReadable,
      authError,
      probeServerAuth,
      signInWithPassword,
      cancelSignIn,
      handleAuthCallback,
      signInWithToken,
      signInWithTicket,
      signOut,
      reportSessionLost,
      refreshSavedServers,
      forgetSavedServer,
      generation,
      pendingCommands,
      findPending,
      beginCommand,
      settleCommand,
      checkPending,
      dismissPending
    ]
  )

  return <LoomSessionContext.Provider value={value}>{children}</LoomSessionContext.Provider>
}

export function useLoomSession(): LoomSessionValue {
  const value = useContext(LoomSessionContext)
  if (value === null) throw new Error('useLoomSession needs a LoomSessionProvider above it.')
  return value
}
