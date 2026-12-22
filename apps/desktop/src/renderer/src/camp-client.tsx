import { TaskCapabilityProvider } from './TaskCapabilityProvider'
import { uiAttribute } from './interface-language'
import { createContext, useContext, type ReactNode } from 'react'
import type { LoomApi } from '@contracts'
import { desktopThreadClient } from './desktop-camp-client'
import type { WithdrawalRequest } from './message-reedit-store'
import type { WithdrawalResult } from './message-withdrawal'

/** Dependencies of the existing Thread UI, not a public HTTP operation allowlist.
 * Remote adapters must authorize each operation and resource at the Host boundary.
 * Native startup, credentials, window controls and supervisor are intentionally absent.
 */
export interface EditingRecovery { get(identity: string): unknown; set(identity: string, value: unknown): void }

export type ThreadClient = Pick<LoomApi,
  'request' | 'singleChatAttachments' | 'platform'
> & {
  resolveApprovalsBatch?(input: import('@contracts').ResolveApprovalsBatchInput): Promise<import('@contracts').ResolveApprovalsBatchResult>
  listThreadWorkspaceFiles?(input: { threadId: string }): Promise<import('@contracts').ThreadWorkspaceFile[]>
  previewThreadWorkspaceFile?(input: { threadId: string; relativePath: string; download?: boolean }): Promise<import('@contracts').ThreadWorkspacePreview>
  missionAttachments: LoomApi['missionAttachments'] | null
  composerAttachments: Omit<LoomApi['composerAttachments'], 'preview'> & {
    preview(locator: import('@contracts').LocalAttachmentOwnerLocator): Promise<Omit<import('@contracts').AttachmentPreviewResult, 'preview'> & {
      preview: import('@contracts').AttachmentPreview | { blob: Blob } | null
    }>
  }
  editingRecovery?: EditingRecovery
  /** Stable local profile/Host/Owner scope; absence disables withdrawn-text persistence. */
  reeditScope?: string
  /** Web may resolve the original Promise through receipt lookup; preserve that provenance. */
  withdrawMessage?: (request: WithdrawalRequest) => Promise<WithdrawalResult>
  /** Explicit resource/platform dependencies of the shared management pages. */
  exportMonitoring: (filter: import('@contracts').MonitoringFilter) => Promise<{ exported: boolean; path?: string }>
  revealMonitoringExport: LoomApi['revealMonitoringExport'] | null
  exportDiagnostics: () => Promise<{ exported: boolean; path?: string }>
  revealDiagnosticsExport: LoomApi['revealDiagnosticsExport'] | null
  memberAvatars: LoomApi['memberAvatars']
  selectSkillImportDirectory: LoomApi['selectSkillImportDirectory']
  selectRuntimeExecutable: LoomApi['selectRuntimeExecutable'] | null
  revealMcpConfig: LoomApi['revealMcpConfig'] | null
  /** Browser-only device push (Web Push + Bark); absent surfaces show no push section. */
  pushNotifications?: import('./push-notification-contract').PushNotificationPort | null
  channels: (Pick<LoomApi['channels'], 'get' | 'onChanged' | 'publishMemberBot' | 'retryMemberBot' | 'selectPublicationApprover'> & {
    native: Pick<LoomApi['channels'], 'connect' | 'disconnect' | 'cancelQrAttempt' | 'refreshLoginQr'> | null
  }) | null
  onEvent?: LoomApi['onEvent']
  /** Authorized invalidation signal; it is deliberately not a CoreEvent. */
  onInvalidated?: (listener: (change?: import('@contracts').ThreadReadInvalidation) => void) => () => void
  /** Optional host shortcut; browsers retain their own tab/window shortcuts. */
  onClosePreviewRequested?: LoomApi['windowControls']['onCloseTabRequested']
  attachmentLocation?: (locator: import('@contracts').LocalAttachmentOwnerLocator) => Promise<{ path: string; location: 'local' | 'server' } | null>
  attachments: (LoomApi['attachments'] & { kind: 'native' }) | {
    kind: 'download'
    download: LoomApi['attachments']['open']
  }
}

/** Adapters keep their original authenticated request transport (including host and editor). */
const workspaceClients = new WeakMap<ThreadClient, ThreadClient>()
export function withThreadWorkspaceMethods(client: ThreadClient): ThreadClient {
  const existing = workspaceClients.get(client)
  if (existing) return existing
  const wrapped: ThreadClient = Object.create(client)
  wrapped.resolveApprovalsBatch = client.resolveApprovalsBatch?.bind(client) ??
    (input => client.request('action.approval.resolve_batch', input))
  wrapped.listThreadWorkspaceFiles = client.listThreadWorkspaceFiles?.bind(client) ??
    (input => client.request('thread.workspace.files', input))
  wrapped.previewThreadWorkspaceFile = client.previewThreadWorkspaceFile?.bind(client) ??
    (input => client.request('thread.workspace.file.preview', input))
  workspaceClients.set(client, wrapped)
  return wrapped
}

const ThreadClientContext = createContext<ThreadClient | null>(null)

export function ThreadClientProvider({ client, children }: {
  // Stable for one Host/Owner/editor scope. Authentication renewal changes the
  // transport generation, not this object or the mounted Composer.
  client: ThreadClient
  children: ReactNode
}): React.JSX.Element {
  return <ThreadClientContext.Provider value={withThreadWorkspaceMethods(client)}><TaskCapabilityProvider client={client}>{children}</TaskCapabilityProvider></ThreadClientContext.Provider>
}

export function useOptionalThreadClient(): ThreadClient | null {
  const client = useContext(ThreadClientContext)
  if (client) return client
  if (typeof window === 'undefined' || window.loom) return desktopThreadClient
  return null
}

export function useThreadClient(): ThreadClient {
  // Existing Desktop mounts retain their real bridge. Browser/review mounts must
  // inject a client; no global window.loom shim or empty-result fallback is created.
  const client = useOptionalThreadClient()
  if (client) return client
  throw new Error(uiAttribute('共享页面缺少 ThreadClientProvider；浏览器不能使用 Desktop 默认适配。'))
}

export function useEditingRecovery(): EditingRecovery | undefined { return useContext(ThreadClientContext)?.editingRecovery }

type ThreadSendIdentity = { commandId: string; threadId: string }
const unconfirmedThreadSends = new Map<string, Set<() => void>>()

export function observeUnconfirmedThreadSend(identity: ThreadSendIdentity, listener: () => void): () => void {
  const key = JSON.stringify([identity.commandId, identity.threadId])
  const listeners = unconfirmedThreadSends.get(key) ?? new Set<() => void>()
  listeners.add(listener)
  unconfirmedThreadSends.set(key, listeners)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) unconfirmedThreadSends.delete(key)
  }
}

export function notifyUnconfirmedThreadSend(params: unknown): void {
  if (!params || typeof params !== 'object') return
  const { commandId, threadId } = params as Partial<ThreadSendIdentity>
  if (typeof commandId !== 'string' || typeof threadId !== 'string') return
  for (const listener of [...unconfirmedThreadSends.get(JSON.stringify([commandId, threadId])) ?? []]) {
    try { listener() } catch { /* An observer must not interrupt transport recovery. */ }
  }
}
