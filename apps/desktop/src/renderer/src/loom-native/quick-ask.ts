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

/** In-app shortcut only. The main process does not own a global hotkey or a
 * screen-pick bridge yet; this matcher must not steal existing keys or IME input. */
export function quickAskShortcutMatches(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'isComposing' | 'keyCode' | 'repeat' | 'defaultPrevented'>,
  platform: string
): boolean {
  if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return false
  if (event.altKey || !event.shiftKey || event.key.toLowerCase() !== 'k') return false
  const mac = /Mac|iPhone|iPad|iPod/i.test(platform)
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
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
          if (mine !== ticket) return { status: 'stale' }
          if (options.clearQuickAskDraft !== false) port.clearDraft(agentId, text)
          recoverable = null
          return { status: 'done', threadId }
        } catch {
          // The new thread already owns its filled draft; keep it recoverable
          // and reopen the same thread next time instead of creating another.
          recoverable = { agentId, text, files, threadId, scopeKey: options.scopeKey }
          return {
            status: 'open-failed',
            threadId,
            message: uiAttribute('会话已创建，但暂时无法打开。请刷新会话列表后重试。')
          }
        }
      } finally {
        busy = false
      }
    }
  }
}
