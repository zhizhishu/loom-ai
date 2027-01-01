import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import type { BusinessEnvironment } from '../business-environment'
import { uiAttribute } from '../interface-language'
import type { AgentProfile } from './types'

/** Drafts are owned per assistant. A quick-ask draft never shares a key with a
 * thread composer, so opening or handing off cannot consume an existing draft. */
export type QuickAskDrafts = Readonly<Record<string, string>>

export type QuickAskHandoffInput = { agentId: string; text: string; files?: readonly File[] }

export function emptyQuickAskDrafts(): QuickAskDrafts {
  return {}
}

export function readQuickAskDraft(drafts: QuickAskDrafts, agentId: string): string {
  return agentId ? drafts[agentId] ?? '' : ''
}

export function writeQuickAskDraft(drafts: QuickAskDrafts, agentId: string, text: string): QuickAskDrafts {
  if (!agentId || (drafts[agentId] ?? '') === text) return drafts
  const next: Record<string, string> = { ...drafts }
  if (text === '') delete next[agentId]
  else next[agentId] = text
  return next
}

/** Only clear the exact text that was handed off. A later edit for the same
 * assistant, or a late response, must not erase newer input. */
export function clearQuickAskDraft(drafts: QuickAskDrafts, agentId: string, expectedText: string): QuickAskDrafts {
  if (!agentId || drafts[agentId] !== expectedText) return drafts
  const next: Record<string, string> = { ...drafts }
  delete next[agentId]
  return next
}

export function quickAskAgents(agents: readonly AgentProfile[]): AgentProfile[] {
  return agents.filter(agent => agent.presence !== 'removed' && !agent.removedAt)
}

export function defaultQuickAskAgentId(agents: readonly AgentProfile[], preferredId?: string | null): string {
  if (preferredId && agents.some(agent => agent.agentId === preferredId)) return preferredId
  return agents.find(agent => agent.isBuiltinPiPrimary === true)?.agentId ?? agents[0]?.agentId ?? ''
}

export function cycleQuickAskAgent(agents: readonly AgentProfile[], currentId: string, delta: 1 | -1): string {
  if (!agents.length) return ''
  const index = agents.findIndex(agent => agent.agentId === currentId)
  const next = index < 0
    ? (delta > 0 ? 0 : agents.length - 1)
    : (index + delta + agents.length) % agents.length
  return agents[next]?.agentId ?? ''
}

/** In-app only. The opt-in global accelerator is owned by the desktop bridge. */
export function quickAskShortcutMatches(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'isComposing' | 'keyCode' | 'repeat' | 'defaultPrevented'>,
  platform: string
): boolean {
  if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return false
  if (event.altKey || !event.shiftKey || event.key.toLowerCase() !== 'k') return false
  const mac = /Mac|iPhone|iPad|iPod/i.test(platform)
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
}

type EntrySnapshot = { supported: boolean; enabled: boolean; reason?: 'conflict' | 'rejected' | 'unsupported' }
type EntryBridge = { get(): Promise<EntrySnapshot>; setEnabled(enabled: boolean): Promise<EntrySnapshot> }
type EntryState = {
  supported: boolean | null
  enabled: boolean
  busy: boolean
  refusal: 'conflict' | 'rejected' | null
  readFailed: boolean
}
const unread: EntryState = { supported: null, enabled: false, busy: false, refusal: null, readFailed: false }

/** A desktop read must never undo a later toggle, even after switching back to the same client. */
function useQuickAskEntry(bridge: EntryBridge | undefined, owner?: object) {
  const [state, setState] = useState(unread)
  const ticket = useRef(0)
  const enabled = useRef(false)
  const writing = useRef(false)
  const request = useCallback(async (next?: boolean) => {
    if (!bridge || writing.current) return
    const mine = ++ticket.current
    if (next !== undefined) {
      writing.current = true
      setState(current => ({ ...current, busy: true, refusal: null }))
    }
    try {
      const result = await (next === undefined ? bridge.get() : bridge.setEnabled(next))
      if (mine !== ticket.current) return
      enabled.current = result.supported && result.enabled
      const declined = result.reason === 'rejected' || (next !== undefined && enabled.current !== next)
      setState({ supported: result.supported, enabled: enabled.current, busy: false, readFailed: false,
        refusal: result.reason === 'conflict' ? 'conflict' : declined ? 'rejected' : null })
    } catch {
      if (mine !== ticket.current) return
      setState(current => next === undefined ? { ...current, readFailed: true }
        : { ...current, busy: false, refusal: 'rejected' })
    } finally {
      if (mine === ticket.current) writing.current = false
    }
  }, [bridge])
  useEffect(() => {
    setState(unread)
    if (!bridge) return
    void request()
    return () => {
      ++ticket.current
      // Only the shell owns registration. Leaving Preferences must not switch it off.
      if (owner && (enabled.current || writing.current)) void bridge.setEnabled(false).catch(() => undefined)
      enabled.current = false
      writing.current = false
    }
  }, [bridge, owner, request])
  const refresh = useCallback(() => { void request() }, [request])
  return { ...(bridge ? state : unread), refresh, onSetEnabled: (value: boolean) => { void request(value) } }
}

type EntryControl = ReturnType<typeof useQuickAskEntry>
export const QuickAskEntriesContext = createContext<{ shortcut: EntryControl; floating: EntryControl } | null>(null)

/** The settings page and the wake listener must see the same confirmed opt-ins. */
export function useQuickAskEntries(desktop: BusinessEnvironment['desktop'], owner?: object) {
  const shared = useContext(QuickAskEntriesContext)
  const shortcut = useQuickAskEntry(shared ? undefined : desktop?.quickAskShortcut, owner)
  const floating = useQuickAskEntry(shared ? undefined : desktop?.quickAskFloat, owner)
  const refreshShortcut = shared?.shortcut.refresh
  const refreshFloat = shared?.floating.refresh
  useEffect(() => { refreshShortcut?.(); refreshFloat?.() }, [refreshShortcut, refreshFloat])
  return shared ?? { shortcut, floating }
}

export function quickAskHandoffError(input: QuickAskHandoffInput, agents: readonly AgentProfile[]): string | null {
  const agentId = input.agentId.trim()
  if (!agentId) return uiAttribute('请选择一位助手。')
  if (!agents.some(agent => agent.agentId === agentId)) return uiAttribute('原队员不可用，请重新选择。')
  if (!input.text.trim() && !(input.files?.length)) return uiAttribute('先写下要交给助手的问题。')
  return null
}

export type QuickAskHandoffResult =
  | { status: 'done'; threadId: string }
  | { status: 'busy' }
  | { status: 'stale' }
  | { status: 'invalid'; message: string }
  | { status: 'create-failed'; message: string }
  | { status: 'open-failed'; threadId: string; message: string }

export type QuickAskHandoffPort = {
  createThread(agentId: string): Promise<string>
  /** Fill only the newly created thread's composer draft; never send. */
  fillDraft(threadId: string, text: string, files?: readonly File[]): void
  clearDraft(agentId: string, expectedText: string): void
  openConversation(threadId: string): Promise<void>
}

export type QuickAskHandoffOptions = {
  /** Enqueue synchronously only if the draft still matches. The new composer owns delivery and recovery. */
  sendNow?(threadId: string, agentId: string): boolean
  /** Independent QuickAsk drafts are cleared only for QuickAsk's own submit. */
  clearQuickAskDraft?: boolean
  /** Account/scope identity; a recoverable thread is never reused across scopes. */
  scopeKey?: unknown
  /** False after the initiating account, assistant or thread changed, or unmount. */
  isCurrent?: () => boolean
}

/** One in-flight handoff at a time. `invalidate` is called when the surface
 * closes or the shell unmounts so a late creation receipt never navigates. */
export function createQuickAskHandoff() {
  let busy = false
  let ticket = 0
  let recoverable: { agentId: string; text: string; files: readonly File[]; threadId: string; scopeKey?: unknown } | null = null
  const sameFiles = (left: readonly File[], right: readonly File[]) => left.length === right.length
    && left.every((file, index) => file === right[index])
  return {
    get busy(): boolean { return busy },
    invalidate(): void { ticket += 1 },
    async handoff(
      input: QuickAskHandoffInput,
      agents: readonly AgentProfile[],
      port: QuickAskHandoffPort,
      options: QuickAskHandoffOptions = {}
    ): Promise<QuickAskHandoffResult> {
      if (busy) return { status: 'busy' }
      const invalid = quickAskHandoffError(input, agents)
      if (invalid) return { status: 'invalid', message: invalid }
      const current = options.isCurrent
      if (current && !current()) return { status: 'stale' }
      const agentId = input.agentId.trim()
      const text = input.text
      const files = input.files ? [...input.files] : []
      busy = true
      const mine = ++ticket
      try {
        const reused = recoverable
          && recoverable.agentId === agentId
          && recoverable.text === text
          && sameFiles(recoverable.files, files)
          && recoverable.scopeKey === options.scopeKey
          ? recoverable : null
        let threadId: string
        if (reused) {
          if (mine !== ticket || (current && !current())) return { status: 'stale' }
          threadId = reused.threadId
        } else {
          try {
            threadId = await port.createThread(agentId)
          } catch {
            if (mine !== ticket || (current && !current())) return { status: 'stale' }
            return { status: 'create-failed', message: uiAttribute('会话创建结果暂时不可用，请重试。') }
          }
          if (mine !== ticket || (current && !current())) return { status: 'stale' }
          if (!threadId) {
            return { status: 'create-failed', message: uiAttribute('会话创建结果暂时不可用，请重试。') }
          }
          if (files.length) port.fillDraft(threadId, text, files)
          else port.fillDraft(threadId, text)
          recoverable = { agentId, text, files, threadId, scopeKey: options.scopeKey }
        }
        try {
          if (mine !== ticket || (current && !current())) return { status: 'stale' }
          await port.openConversation(threadId)
        } catch {
          // Already retained before opening; a dismissed surface must not show a late failure.
          if (mine !== ticket) return { status: 'stale' }
          return {
            status: 'open-failed',
            threadId,
            message: uiAttribute('会话已创建，但暂时无法打开。请刷新会话列表后重试。')
          }
        }
        if (mine !== ticket || (options.sendNow && current && !current())) return { status: 'stale' }
        recoverable = null
        if (options.sendNow && !options.sendNow(threadId, agentId)) {
          return { status: 'invalid', message: uiAttribute('新对话的草稿已更改，未发送。请检查后重试。') }
        }
        if (options.clearQuickAskDraft !== false) port.clearDraft(agentId, text)
        return { status: 'done', threadId }
      } finally {
        busy = false
      }
    }
  }
}
