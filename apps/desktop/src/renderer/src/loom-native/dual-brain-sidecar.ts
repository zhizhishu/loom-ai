// SPDX-License-Identifier: MIT
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { readErrorMessage } from '../error-message'
import { classifyDualBrainInterjection } from './progress-question'

export type { DualBrainInterjectionKind } from './progress-question'

export interface DualBrainRouteInput {
  text: string
  isGroup: boolean
  hasFiles: boolean
  hasQuote: boolean
  hasActiveRun: boolean
  canSteer: boolean
  hasClient: boolean
}

export function resolveDualBrainSendAction(input: DualBrainRouteInput): 'sidecar' | 'abort' | 'normal' {
  if (input.isGroup || input.hasFiles || input.hasQuote || !input.hasActiveRun || !input.hasClient) return 'normal'
  const kind = classifyDualBrainInterjection(input.text, input.canSteer)
  if (kind === 'sidecar_chat' || kind === 'sidecar_status') return 'sidecar'
  return kind === 'abort' ? 'abort' : 'normal'
}

export interface DualBrainSidecarPreview {
  sidecarId: string
  userText: string
  streamingText: string
  agentId: string | null
  startedAt: number
}

export interface UseDualBrainSidecarOptions {
  client: {
    request<T = unknown>(method: string, params?: unknown): Promise<T>
    subscribe?: unknown
  } | null | undefined
  /** Web's request adapter passes through the Host workbench, not ConsoleClient itself. */
  eventSource?: object | null
  threadId: string | null | undefined
  agentId: string | null | undefined
  userDisplayName?: string | null
  onSettled?: () => void
}

type SidecarClient = NonNullable<UseDualBrainSidecarOptions['client']>
type Flight = { threadId: string; sidecarId: string; agentId: string | null }

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function belongsTo(row: Record<string, unknown>, flight: Flight): boolean {
  return row.sidecar === true && row.threadId === flight.threadId && row.sidecarId === flight.sidecarId
    && (!flight.agentId || row.agentId == null || row.agentId === flight.agentId)
}

function committed(row: Record<string, unknown>): boolean {
  return typeof row.assistantMessageId === 'string' && row.assistantMessageId.trim().length > 0
}

function subscribeToDeltas(client: SidecarClient, listener: (payload: unknown) => void, eventSource?: object | null): (() => void) | undefined {
  // Prefer the native client. Web exposes the same port on its workbench;
  // subscribe(invalidate, status) is NOT a Core event feed.
  const source = 'onEvent' in client && typeof client.onEvent === 'function' ? client : eventSource
  const onEvent = source && 'onEvent' in source ? source.onEvent : undefined
  const subscribe = typeof onEvent === 'function' ? onEvent : client.subscribe
  if (typeof subscribe !== 'function' || (subscribe !== onEvent && subscribe.length > 1)) return
  try {
    const off: unknown = subscribe.call(subscribe === onEvent ? source : client, (event: unknown) => {
      const row = record(event)
      if (row?.method === 'muse.fastloop.delta') listener(row.params)
      else if (row && !('method' in row)) listener(row)
    })
    if (typeof off === 'function') return () => { off() }
  } catch {
    // A request-only client still receives the persisted answer via onSettled.
  }
}

export function useDualBrainSidecar(options: UseDualBrainSidecarOptions): {
  activePreview: DualBrainSidecarPreview | null
  sendingSidecar: boolean
  sidecarError: string | null
  sendSidecar: (text: string) => Promise<boolean>
  handleFastloopDelta: (payload: unknown) => void
  clearSidecarError: () => void
} {
  const { client, threadId, eventSource } = options
  const [activePreview, setPreview] = useState<DualBrainSidecarPreview | null>(null)
  const [sidecarError, setError] = useState<string | null>(null)
  const [sendingSidecar, setSending] = useState(false)
  const flight = useRef<Flight | null>(null)
  const current = useRef(options)
  useLayoutEffect(() => { current.current = options })
  useLayoutEffect(() => {
    setPreview(null)
    setError(null)
    setSending(false)
    // Object identity fences late RPCs, including after A → B → A navigation.
    return () => { flight.current = null }
  }, [client, threadId])

  const handleFastloopDelta = useCallback((payload: unknown) => {
    const row = record(payload)
    const pending = flight.current
    if (!pending || !row || !belongsTo(row, pending)) return
    // A host forwarding a matching committed snapshot can retire the preview
    // before the RPC comes back. Late text never recreates a retired bubble.
    if (committed(row)) {
      setPreview(null)
      return
    }
    const delta = row.delta
    if (row.kind !== 'text' || typeof delta !== 'string' || !delta) return
    if (pending.agentId === null && typeof row.agentId === 'string') pending.agentId = row.agentId
    setPreview(preview => preview?.sidecarId === pending.sidecarId
      ? { ...preview, agentId: pending.agentId, streamingText: preview.streamingText + delta }
      : preview)
  }, [])

  useEffect(() => client ? subscribeToDeltas(client, handleFastloopDelta, eventSource) : undefined, [client, handleFastloopDelta, eventSource])

  const sendSidecar = useCallback(async (text: string): Promise<boolean> => {
    const { client, threadId, agentId, userDisplayName } = current.current
    const trimmed = text.trim()
    if (!client || !threadId || !trimmed || flight.current) return false
    const sidecarId = globalThis.crypto.randomUUID?.()
      ?? `sidecar-${globalThis.crypto.getRandomValues(new Uint32Array(4)).join('-')}`
    const pending: Flight = { threadId, sidecarId, agentId: agentId ?? null }
    flight.current = pending
    setPreview({ sidecarId, userText: trimmed, streamingText: '', agentId: pending.agentId, startedAt: Date.now() })
    setSending(true)
    setError(null)
    let error: string | null = null
    try {
      const kind = classifyDualBrainInterjection(text, false)
      const reply = record(await client.request('chat.muse.fastloop', {
        ...pending, text: trimmed, sidecar: true, userDisplayName: userDisplayName ?? null, effort: 'off',
        ...(kind === 'sidecar_status' ? { kind } : {})
      }))
      if (!reply || !belongsTo(reply, pending) || !committed(reply)) error = 'sidecar_failed'
    } catch (failure) {
      error = readErrorMessage(failure, 'sidecar_failed').trim() || 'sidecar_failed'
    }
    if (flight.current !== pending) return false
    flight.current = null
    setPreview(null)
    setSending(false)
    setError(error)
    // Reconcile the committed pair (or clear a failed preview) before the caller falls back.
    try { current.current.onSettled?.() } catch { /* Refresh failures do not undo a committed reply. */ }
    return error === null
  }, [])

  const clearSidecarError = useCallback(() => setError(null), [])
  return { activePreview, sendingSidecar, sidecarError, sendSidecar, handleFastloopDelta, clearSidecarError }
}
