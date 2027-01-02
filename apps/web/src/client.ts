import type { AdminMailConfig, AdminMailConfigInput } from './MailSettings'
// rakazo@51ff52e infra/updater/src/updater-logic.ts:106-119 (default-off interval), structural comparison; PiBot@6741737 web/src/ClientUpdateSection.tsx:105,218 / ClientUpdateProvider.tsx:134,147-155, structural comparison; label 「自动检查更新」: 无参考，按用户定.
import type { HostWorkbench, ComputerPort, ComputerFrame, NativeCatalog, NativePreview, ComputerShareCreation, ComputerShareGrant, ComputerShareListing, ComputerSharedNode } from '../../desktop/src/renderer/src/loom-native/host-services'
import { readComputerShareGrant, readComputerShareListing, readComputerSharedNodes } from '../../desktop/src/renderer/src/loom-native/host-services'
import type { CloudUser, CloudUserCreation } from '../../desktop/src/renderer/src/business-environment'
// 账号区 / 管理台的展示类型直接取组件里的那一份：端口的形状只有一处权威，接线层不再抄一套。
import type { AccountCredential, AccountCredentialKind, AccountDevice, AccountRole, AccountSnapshot, AccountStatus, AccountUser } from './AuthAccountSection'
import type { AdminAuditEntry, AdminCredentialKind, AdminDownloadTicket, AdminExportKind, AdminInspect, AdminInspectCredential, AdminInspectFile, AdminInspectTable, AdminInvite, AdminInviteCreation, AdminInviteInput, AdminSettings, AdminUser } from './AdminConsole'
import { TAB_AUTH_KEY, type AuthStorage, type BrowserSession } from './auth-storage'
import { browserDeviceLabel, browserDeviceStorage, validDeviceId, validDeviceLabel, type DeviceStorage } from './device-storage'
import { browserEditingRecovery } from './editing-recovery'
import { RECOVERY_KEY, type RecoveryStorage } from './tab-recovery'
import { anySignal, throwIfAborted, timeoutSignal, withAbort } from './abort'
import { fileDigest } from './file-digest'
import { liveRetryDelay, retryableLiveStatus, retryAfterMs } from './live-retry'
import { uploadRequest } from './upload-request'
import { newCommandId } from '../../desktop/src/shared/command-id'
import { recoverLocalThreadSend } from '../../desktop/src/renderer/src/camp-composer-send-recovery'
import { notifyUnconfirmedThreadSend } from '../../desktop/src/renderer/src/camp-client'
import { readShareCreation, readShareRows, type ShareCreation, type ShareExpiryDays, type ShareRow, type ShareSource } from './shares-client'
import type { ThreadReadInvalidation, ChannelKind, ChannelSettingsSnapshot, ExecutionNodeList, ExecutionNodePairing, ExecutionNodeRevocation, FilePreviewBinaryContent, FilePreviewOperationResult, LocalAttachmentSourceView, NodeOutputPage, LoomRequestFailureKind } from '@contracts'

const HOST_WEB_PROTOCOL_VERSION = 6

const transferErrors: Record<string, string> = {
  upload_too_large: '单个上传文件大小超过 30 MiB 上限（31,457,280 字节），请压缩或更换较小的文件后重试。',
  upload_envelope_too_large: '上传请求超出传输额度，请检查文件大小和附加信息。',
  upload_capacity: '当前上传较多，请稍后重试。',
  invalid_upload: '上传内容未能通过校验，请重新选择文件后重试。',
  download_expired: '下载地址已过期，请重新点击下载。',
  download_capacity: '当前下载较多，请稍后重试。',
  download_ticket_capacity: '待使用的下载申请过多，请稍后重新申请。',
  download_timeout: '准备下载超时，请重试。',
  core_unavailable: '服务暂不可用，请稍后重试。',
  read_failed: '服务器暂时无法读取此文件，请稍后重试。',
  download_too_large: '文件超过此服务器设置的下载额度。',
  file_changed: '文件已变化，请刷新预览或重新申请下载。',
  file_not_found: '源文件已不存在，可能已被清理。',
  file_unreadable: '服务器暂时无法读取此文件，请检查文件权限后重试。',
  source_not_authorized: '此文件来源已失效或未获授权。',
  not_regular_file: '当前入口只支持下载普通文件。',
  download_unavailable: '文件暂不可读，请稍后重试。',
  // 边界云人员的三条写入拒绝：服务只回 code，人话在这里给，不把错误码抛到界面上。
  invalid_cloud_user: '账号或显示名不符合这台 LOOM 服务的规则；账号只允许小写字母、数字和 -。',
  cloud_user_exists: '这个账号名已经存在，换一个再试。',
  multiuser_store_unavailable: '云端成员记录暂时不可用，请稍后重试。',
  // 自有账号的拒绝：服务只回 code，原始码留在 error.code，界面只给人话原因和下一步。
  identity_credential_already_bound: '这个登录账号已被其他账号使用，请换一个。',
  identity_cannot_modify_owner: '这个账号的登录方式不能在这里解绑。',
  identity_invalid_input: '输入无效，请检查后重试。',
  identity_storage_unavailable: '身份记录暂时不可用，请稍后重试。',
  resource_not_found: '这个条目不存在或已被移除，页面会重新读取。',
  inspect_unavailable: '这个成员的内容明细暂时读不到，请稍后重试。',
  audit_unavailable: '审计记录没有写成，这次读取已取消，请稍后重试。',
  admin_worker_unavailable: '服务暂时没法处理这次管理请求，请稍后重试。',
  export_unavailable: '这次导出没有生成，请稍后重试。'
}

export class HttpRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) { super(message || transferErrors[code] || `请求未完成（${code}）。`) }
}

function sessionStorageMessage(body: { error?: { code?: string; message?: string } }): string | undefined {
  return body?.error?.code === 'session_storage_unavailable' && typeof body.error.message === 'string'
    ? body.error.message : undefined
}

/** 邀请注册的缺省显示名：账号去掉邮箱后缀（`a@b.c` → `a`），按 Host 的显示名上限
 *  60 字截断（`identity_store::MAX_DISPLAY_NAME_CHARS`）；其余合法性仍由 Host 裁决。 */
function defaultDisplayName(account: string): string {
  return account.split('@')[0].slice(0, 60)
}

class CoreRequestError extends Error {
  constructor(readonly code: string, message?: string, readonly kind?: LoomRequestFailureKind) { super(message || `操作未完成（${code}）。`) }
}

export class SessionRequired extends Error {
  constructor() { super('会话已失效，请重新登录。') }
}

class EditorResumeDenied extends Error {
  constructor() { super('编辑恢复身份已被拒绝。') }
}

class ConnectionUnavailable extends Error {
  readonly code = 'transport.unavailable'
  constructor() { super('服务连接已中断，请恢复连接后重试。') }
}

export type WorkspaceListing = { name: string; projectPath: string; parentPath: string | null; roots: string[]; directories: { name: string; projectPath: string }[]; nextOffset: number | null }

export const WEB_OPERATIONS = [
  'threads.rename',
  'threads.setHidden',
  'threads.hiddenList',
  'threads.delete',
  'threads.deletionIssues',
  'threads.retryDeletion',
  'threads.discardPending',
  'threads.pendingDraft.setPresence',
  'threads.members.fast.check',
  'threads.members.fast.set',
  'members.removalPreview',
  'members.remove',
  'members.reorder',
  'runtime.subsystems.retry',
  'notifications.inbox',
  'notifications.threadInterruptions',
  'notifications.changesSince',
  'notifications.preference.get',
  'notifications.preference.update',
  'notifications.acknowledge',
  'notifications.acknowledgeVisibleSources',
  'notifications.acknowledgeThreadInterruptions',
  // Device push (Bark + Web Push). APNs stays a Host-side interface only; the
  // browser sees these owned operations and never a provider credential.
  'push.status.get',
  'push.subscription.upsert',
  'push.subscription.remove',
  'push.test.send',
  'push.ledger.list',
  'push.config.save',
  // The owner's one gesture for the Host's own VAPID triple; a member Session is
  // denied at the gate before Core sees it.
  'push.config.generateVapid',
  'diagnostics.check',
  'diagnostics.export',
  'skills.reconcile',
  'singleChat.list',
  'singleChat.get',
  'singleChat.open',
  'singleChat.send',
  'singleChat.end',
  'singleChat.pendingInputs.edit',
  'singleChat.composerDraft.removeAttachment',
  'skills.content.read',
  'skills.import.inspect',
  'skills.import.github.inspect',
  'skills.import.commit',
  'skills.metadata.set',
  'skills.setEnabled',
  'skills.setGroupAssignments',
  'skills.delete',
  'skills.create',
  'skills.updateContent',
  'marketplace.catalog.list',
  'marketplace.skill.install',
  'marketplace.mcp.install',
  'mcp.servers.get',
  'mcp.servers.create',
  'mcp.servers.update',
  'mcp.servers.setMembers',
  'mcp.servers.setEnabled',
  'mcp.servers.delete',
  'mcp.servers.probe',
  'mcp.servers.reveal',
  'mcp.config.repairPermissions',
  'mcp.import.scan',
  'mcp.import.commit',
  'runtime.startup.get',
  'runtime.environment.get',
  'member.runtimeEnvironment.get',
  'conversations.memberSession.get',
  'conversations.restartNativeSession',
  'runtime.environmentLegacy.list',
  'runtime.environmentLegacy.get',
  'runtime.environmentLegacy.acknowledge',

  'runtime.startup.save',
  'runtime.startup.inspect',
  'runtime.startup.check',
  'navigation.findThread',
  'agentRunExecution.page',
  'agentRunExecution.changes',
  'tasks.create',
  'tasks.update',
  'memory.create',
  'memory.assign',
  'memory.revise',
  'memory.retire',
  'memory.reactivate',
  'memory.forget',
  'memory.supersede',
  'memory.review.schedule',
  'memory.hearthReviewItems.accept',
  'memory.hearthReviewItems.reject',
  'memory.export',
  'missions.workspace.cleanup',
  'missions.workspace.prepareRemote',
  'missions.cleanup.list',
  'missions.cleanup.retry',
  'missions.list',
  'missions.get',
  'missions.activity',
  'missions.delivery',
  'missions.changes',
  'missions.fileDiff',
  'missions.diffSession.release',
  'missions.create',
  'missions.update',
  'missions.status',
  'missions.start',
  'missions.linkPr',
  'loom.bundles.getMany',
  'loom.plan.get',
  'loom.tasks.list',
  'loom.dependencies.list',
  'loom.candidates.list',
  'loom.claims.list',
  'loom.artifacts.list',
  'loom.artifact.preview',
  'loom.reviews.list',
  'loom.verifications.list',
  'loom.task.release',
  'loom.review.record',
  'loom.verification.record',
  'loom.control.get',
  'loom.control.configure',
  'loom.control.pause',
  'automations.create',
  'automations.update',
  'automations.close',
  'automations.delete',
  'automations.run',
  'app.info',
  'navigation.snapshot',
  'navigation.threads',
  'navigation.groupThreads',
  'navigation.campViewed',
  'threads.exists',
  'threads.open',
  'threads.memberTimeline',
  'camps.memberTimeline',
  'threads.enter',
  'thread.messages.page',
  'thread.messages.anchors',
  'thread.messages.anchorPreview',
  'thread.messages.replies',
  'thread.messages.around',
  'thread.messages.find',
  'members.list',
  'members.get',
  'members.executionTarget.get',
  'members.executionTarget.save',
  'members.runProjection.preview',
  'members.capabilityCatalog.get',
  'members.capabilityCatalog.set',
  'members.capabilityCatalog.putItem',
  'members.capabilityCatalog.listGlobal',
  'members.capabilityCatalog.deleteItem',
  'tasks.list',
  'tasks.get',
  'memory.list',
  'memory.get',
  'memory.distill.get',
  'memory.distill.set',
  'memory.distill.run',
  'memory.hearthReviewItems.list',
  'automations.list',
  'automations.get',
  'automations.previewSchedule',
  'automations.runs.list',
  'runtime.installations.list',
  'runtime.subsystems.get',
  'monitoring.snapshot',
  'monitoring.execution',
  'health.check',
  'runtime.status.get',
  'skills.list',
  'skills.get',
  'toolbox.list',
  'toolbox.read',
  'toolbox.setMembers',
  'nativeSkills.list',
  'nativeSkills.read',
  'skills.candidates',
  'threadReferences.list',
  'threadReferences.resolve',
  'skills.deliveryGroups.list',
  'mcp.config.get',
  'agentRunEvidence.list',
  'agentRunEvidence.getContent',
  'messageQuotes.mutateDraft',
  'messageQuotes.capture',
  'thread.messages.send',
  'thread.messages.withdraw',
  'pi.extensionUi.pending',
  'pi.extensionUi.respond',
  'pi.modelProvider.get',
  'pi.modelProvider.save',
  'action.approval.resolve_batch',
  'action.grants.list',
  'action.grants.add',
  'action.grants.revoke',
  'memory.muse.log',
  'memory.muse.clear_log',
  'memory.muse.undo',
  'memory.muse.tidy',
  'memory.muse.embedding_config',
  'chat.muse.fastloop',
  'chat.muse.inbox',
  'mcp.external.tokens.list',
  'mcp.external.tokens.create',
  'mcp.external.tokens.revoke',
  'thread.workspace.files',
  'thread.workspace.file.preview',
  'action.approvals.resolve',
  'agentRuns.cancel', 'agentRuns.continue',
  'commands.reconcile',
  'threads.create',
  'threads.creationPreflight',
  'threads.members.add',
  'threads.members.remove',
  'threads.members.removalPreview',
  'threads.changeDefaultLead',
  'members.create',
  'preferences.tasks.get',
  'preferences.tasks.set',
  'teams.list',
  'teams.save',
  'teams.delete',
  'preferences.newConversation.setTeam',
  'preferences.newConversation.get',
  'preferences.newConversation.setDefaults',
  'preferences.newConversation.setOneClick',
  'preferences.newConversation.invalidate',
  'preferences.ownerPermissions.get',
  'preferences.ownerPermissions.set',
  'members.update',
  'members.avatar.set',
  'members.runtime.set',
  'members.runtime.clear',
  'workspaces.inspect',
  'workspaces.validate',
  'agentRunImages.read',
  'agentRunFileChanges.get',
  'agentRuns.diagnostic.get',
  'runtime.product.ensure',
  'runtime.product.check',
  'runtime.modelCatalog.open',
  'runtime.discovery.rescan',
] as const
export type WebOperation = typeof WEB_OPERATIONS[number]

const RECONCILABLE_COMMANDS = new Set<WebOperation>([
  'teams.save',
  'teams.delete',
  'threads.rename',
  'threads.delete',
  'threads.retryDeletion',
  'threads.discardPending',
  'threads.members.fast.set',
  'members.remove',
  'members.reorder',
  'notifications.preference.update',
  'notifications.acknowledge',
  'notifications.acknowledgeVisibleSources',
  'notifications.acknowledgeThreadInterruptions',
  'skills.reconcile',

  'singleChat.open', 'singleChat.send', 'singleChat.end', 'singleChat.pendingInputs.edit',
  'skills.import.commit',
  'skills.metadata.set',
  'skills.setEnabled',
  'skills.setGroupAssignments',
  'skills.delete',

  'tasks.create',
  'tasks.update',
  'memory.create',
  'memory.assign',
  'memory.revise',
  'memory.retire',
  'memory.reactivate',
  'memory.forget',
  'memory.supersede',
  'memory.review.schedule',
  'memory.hearthReviewItems.accept',
  'memory.hearthReviewItems.reject',
  'missions.create',
  'missions.update',
  'missions.status',
  'missions.start',
  'missions.linkPr',
  // `loom.review.record` and `loom.task.release` stay out of this set: Core's `commands.reconcile`
  // does not admit LOOM operations (web_commands.rs own reconcile whitelist), so a domain
  // rejection would look like a lost service. `review_record` is already idempotent by `commandId`,
  // the task release carries no `commandId` and is confirmed by re-reading the Mission, and the
  // artifact service keeps the original attempt for an explicit retry.
  'loom.verification.record',
  'loom.control.configure',
  'loom.control.pause',
  'automations.create',
  'automations.update',
  'automations.close',
  'automations.delete',
  'automations.run',

  'thread.messages.send', 'thread.messages.withdraw', 'action.approvals.resolve', 'agentRuns.cancel', 'agentRuns.continue',
  'threads.create', 'threads.changeDefaultLead', 'threads.members.add', 'threads.members.remove',
  'members.create', 'members.update', 'members.avatar.set', 'members.runtime.set', 'members.runtime.clear',
  'messageQuotes.mutateDraft'
])

export type ConnectionState = 'connecting' | 'reconnecting' | 'live' | 'offline' | 'expired'
export type RequestResult<T> = { result: T; source: 'direct' | 'recovery' }
type PendingCommand = { operation: WebOperation; params: unknown; resolve(value: unknown, source?: RequestResult<unknown>['source']): void; reject(error: unknown): void }
export type UploadProgress = { id: string; name: string; phase: 'hashing' | 'transferring' | 'binding' | 'unknown' | 'received'; percent: number; cancelled: boolean }
type UploadTarget = { kind: 'pasted_text' } | { kind: 'single_chat'; conversationId: string }
  | { kind: 'single_chat_pending'; conversationId: string; pendingInputId: string; editToken: string }
type UploadIntent = { commandId: string; threadId: string; expectedRevision: number; target?: UploadTarget; displayName: string; byteSize: number; sha256: string }
type PendingUpload = { cancelled?: boolean; signal?: AbortSignal; intent: UploadIntent; data: FormData | null; resolve(draft: unknown): void; reject(error: unknown): void }
type CommandReceipt = { state: 'unknown' | 'recorded'; result?: unknown; error?: { kind?: LoomRequestFailureKind; code: string; message?: string } }

/** One SSE cursor: the host's own `id:` text, the epoch it belongs to, and its sequence. */
type InvalidationCursor = { raw: string; epoch: string | null; seq: number }

/**
 * Reads `id:` as the current `<epoch>:<seq>` cursor or as a legacy bare `<seq>`.
 * Anything else is not a resume point and is ignored.
 */
function readCursor(value: string): InvalidationCursor | null {
  const scoped = /^([0-9A-Za-z._-]{1,128}):(\d{1,16})$/.exec(value)
  const seq = Number(scoped?.[2] ?? (/^\d{1,16}$/.test(value) ? value : NaN))
  if (!Number.isSafeInteger(seq)) return null
  // A legacy bare zero is the SSE default, never a resume point.
  if (!scoped && seq <= 0) return null
  return { raw: value, epoch: scoped ? scoped[1] : null, seq }
}

/** Only invalidations carry a cursor. Fastloop previews have a separate, live-only drain. */
export class InvalidationDecoder {
  #buffer = ''
  #changes: ThreadReadInvalidation[] = []
  #fastloopDeltas: unknown[] = []
  #cursor: InvalidationCursor | null = null
  /** Cursor this connection may echo verbatim: `<epoch>:<seq>`, or a legacy bare seq. */
  cursor(): string | null { return this.#cursor?.raw ?? null }
  #advance(cursor: InvalidationCursor): void {
    const current = this.#cursor
    // A different epoch is a different numbering space: the whole cursor is
    // replaced, never ordered against the retired one.
    if (!current || current.epoch !== cursor.epoch) { this.#cursor = cursor; return }
    // Same epoch: a replayed frame must never rewind the cursor.
    if (cursor.seq > current.seq) this.#cursor = cursor
  }
  takeChanges(): ThreadReadInvalidation[] { return this.#changes.splice(0) }
  takeFastloopDeltas(): unknown[] { return this.#fastloopDeltas.splice(0) }
  push(text: string): boolean {
    this.#buffer += text
    if (this.#buffer.length > 64 * 1024) throw new Error('实时连接的数据超出限制。')
    let changed = false
    for (;;) {
      const match = /\r?\n\r?\n/.exec(this.#buffer)
      if (!match) return changed
      const frame = this.#buffer.slice(0, match.index)
      this.#buffer = this.#buffer.slice(match.index + match[0].length)
      if (/^event: ?fastloop\r?$/m.test(frame)) {
        // Ignore even an accidental id. A broken preview must not discard an
        // adjacent invalidation or force an otherwise healthy SSE reconnect.
        const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
          .map(line => line.replace(/^data: ?/, '')).join('\n')
        try {
          const payload: unknown = JSON.parse(data)
          if (payload && typeof payload === 'object' && !Array.isArray(payload)) this.#fastloopDeltas.push(payload)
        } catch { /* The final snapshot is authoritative. */ }
        continue
      }
      const id = /^id: ?(.*?)\r?$/m.exec(frame)?.[1]
      const resync = /^event: ?resync\r?$/m.test(frame)
      // A resync frame hands over a full snapshot and moves no cursor.
      const cursor = id === undefined || resync ? null : readCursor(id)
      if (cursor) this.#advance(cursor)
      if (/^event: ?(?:resync|invalidate)\r?$/m.test(frame)) {
        changed = true
        if (resync) this.#changes.push({ resync: true })
        else {
          const data = /^data: ?(.*)\r?$/m.exec(frame)?.[1]
          const payload = data ? JSON.parse(data) as ThreadReadInvalidation : {}
          const messages = Array.isArray(payload.messages) ? payload.messages.filter(change =>
            typeof change.threadId === 'string' && typeof change.indexChanged === 'boolean'
            && Number.isSafeInteger(change.throughGlobalSequence)) : []
          this.#changes.push({ messages, ...(payload.resync === true ? { resync: true } : {}), ...(payload.referencesChanged === true ? { referencesChanged: true } : {}), ...(payload.tasksChanged === true ? { tasksChanged: true } : {}), ...(payload.teamsChanged === true ? { teamsChanged: true } : {}), ...(payload.notificationsChanged === true ? { notificationsChanged: true } : {}) })
        }
      }
    }
  }
}

type SessionResponse = { protocolVersion?: unknown; token?: unknown; clientId?: unknown; editorProof?: unknown; ownerId?: unknown; channels?: unknown; fileTransfers?: { uploadMaxBytes?: unknown; nativeDownload?: unknown }; expiresAt?: unknown; serverTime?: unknown; renewalWindowSeconds?: unknown; cloudUser?: unknown; deviceId?: unknown }

/** Host-declared cloud identity; an absent or malformed value stays single-user. */
function readCloudUser(value: unknown): CloudUser | null {
  if (!value || typeof value !== 'object') return null
  const user = value as { id?: unknown; displayName?: unknown; role?: unknown }
  return typeof user.id === 'string' && typeof user.displayName === 'string' && typeof user.role === 'string'
    ? { id: user.id, displayName: user.displayName, role: user.role } : null
}

/** 登录态 `/capabilities` 里这一页真正要读的项。`canAccessLocalComputer` 只有 Host 明确
 *  回 `true` 才算“可以用本机电脑”：字段缺失、`false`、非布尔或整段读不到，一律按不可用处理，
 *  绝不 fail-open——本机桌面只对 Owner 有意义，猜错就会是一次注定被拒的 local 请求。 */
export type HostSessionCapabilities = { canAccessLocalComputer: boolean }

export function readHostSessionCapabilities(value: unknown): HostSessionCapabilities {
  const body = value && typeof value === 'object' ? value as { canAccessLocalComputer?: unknown } : {}
  return {
    canAccessLocalComputer: body.canAccessLocalComputer === true
  }
}

/** 成员目录的一行：`tenantId` 就是设备共享 ACL 已经认的那个租户值（成员 id，Owner 为
 *  `owner`），`username` 由 Host 打码且可能为 `null`。邮箱、手机号、令牌等其余字段一律不读、
 *  不存、不画。 */
export type MemberDirectoryMember = { tenantId: string; userId: string; displayName: string; username: string | null }
/** 一页目录：`nextOffset` 为 `null` 表示没有更多；`0` 是第一页本身，永远不是续页。 */
export type MemberDirectoryPage = { items: MemberDirectoryMember[]; nextOffset: number | null }

/** 搜索词的客户端上限：Host 按**编码后**的查询值算 256 字节，而一个汉字编码后是 9 字节，
 *  所以光按字符截断不够。这里先把词剪到 64 字，再在编码超长时从尾巴上收，
 *  这样搜索仍然可用，而不会变成一个被 Host 拒绝的请求。 */
function directoryQueryTerm(value: string | undefined): string {
  let term = value?.trim().slice(0, 64) ?? ''
  while (term.length > 0 && encodeURIComponent(term).length > 200) term = term.slice(0, -1)
  return term
}

/** `GET /api/v1/members/directory` → `{items, nextOffset}`。`items` 不是数组就是读不到（不猜空表），
 *  没有 `tenantId` 的行直接丢掉（没有租户值就不能授权给别人），名字退回打码后的登录名、再退回租户值——
 *  绝不把邮箱或手机号当成显示名。 */
export function readMemberDirectoryPage(value: unknown): MemberDirectoryPage | null {
  if (!value || typeof value !== 'object') return null
  const body = value as { items?: unknown; nextOffset?: unknown }
  if (!Array.isArray(body.items)) return null
  const items: MemberDirectoryMember[] = []
  for (const entry of body.items) {
    if (!entry || typeof entry !== 'object') continue
    const row = entry as Record<string, unknown>
    const tenantId = typeof row.tenantId === 'string' ? row.tenantId.trim() : ''
    if (!tenantId) continue
    const masked = typeof row.username === 'string' ? row.username.trim() : ''
    const userId = typeof row.userId === 'string' && row.userId ? row.userId : tenantId
    const named = typeof row.displayName === 'string' ? row.displayName.trim() : ''
    items.push({ tenantId, userId, displayName: named || masked || tenantId, username: masked || null })
  }
  const nextOffset = typeof body.nextOffset === 'number' && Number.isSafeInteger(body.nextOffset) && body.nextOffset > 0
    ? body.nextOffset : null
  return { items, nextOffset }
}

/** 边界云人员的固定路由：名册、新建、逐个移除，以及一个群聊的成员增删。
 * 每一段都只装 Host 自己签发的 id，不允许拼出别的路径。 */
type CloudRoute = 'cloud/users' | `cloud/users/${string}` | 'cloud/camp-members' | `cloud/camp-members/${string}` | `cloud/camp-members/${string}/${string}`
/** 两个写入体内的字段；新建与拉人/移人各自只读自己那几个，不共用一个宽对象。 */
type CloudRouteBody = { campId: string; userId: string } | { userId: string; displayName: string }

/** One Host-registered login device. The id is the durable pairing identity; the
 * label is a display aid and never a physical-device fingerprint. */
export interface PairedDeviceRecord {
  deviceId: string
  label: string
  cloudUserId: string
  pairedAt: number
  lastUsedAt: number
  revokedAt: number | null
  online?: boolean
  sessionCount?: number
}

export interface PairedDeviceList { devices: PairedDeviceRecord[] }
export interface PairedDeviceRevocation { deviceId: string; revokedAt: number }
/** Optional Web-boundary provider, mirroring the `cloudPeople` shape. */
export interface PairedDevicesApi {
  list(): Promise<PairedDeviceList>
  revoke(deviceId: string): Promise<PairedDeviceRevocation>
  /** The device id this browser is signed in as, exactly as the Host returned it at
   * login; null while signed out, so a stored id is never presented as current. */
  currentDeviceId(): string | null
}

function readPairedDevice(value: unknown): PairedDeviceRecord | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const deviceId = validDeviceId(row.deviceId) ? row.deviceId : validDeviceId(row.id) ? row.id : null
  if (!deviceId) return null
  const time = (entry: unknown): number => typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0
    ? entry : typeof entry === 'string' && Number.isSafeInteger(Date.parse(entry)) ? Date.parse(entry) : 0
  return {
    deviceId,
    label: typeof row.label === 'string' ? row.label : '',
    cloudUserId: typeof row.cloudUserId === 'string' ? row.cloudUserId : '',
    pairedAt: time(row.pairedAt),
    lastUsedAt: time(row.lastUsedAt),
    revokedAt: row.revokedAt === null || row.revokedAt === undefined ? null : time(row.revokedAt),
    ...(typeof row.online === 'boolean' ? { online: row.online } : {}),
    ...(typeof row.sessionCount === 'number' && Number.isSafeInteger(row.sessionCount) && row.sessionCount >= 0 ? { sessionCount: row.sessionCount } : {})
  }
}

/** `/api/v1/auth/status` 里登录页要用的可用能力。
 *
 * 旧 Host 没有分角色的能力，仍以必填的成员总闸与 provider 开关为准。 */
export type WebAuthStatus = {
  deployment?: 'personal' | 'server'
  ownerClaimRequired: boolean
  lockdownActive: boolean
  ownerLogin: { github: boolean }
  memberLogin: { password: boolean; github: boolean; google: boolean; inviteRequired: boolean }
  providers: { github: boolean; google: boolean }
  hasBootstrapCode?: boolean
  bootstrapLocked: boolean
  ownerGithubRequired: boolean
  ownerGithubBound: boolean
  allowMemberLogin: boolean
  mailEnabled: boolean
}

/** 前端的 OAuth 意图；接受邀请在 startOAuth 发送时映射为 Host 的 invite。 */
export type WebOAuthIntent = 'login' | 'claimOwner' | 'bindSelf' | 'redeemInvite'

function booleanOf(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function readAuthStatus(value: unknown): WebAuthStatus | null {
  if (!value || typeof value !== 'object') return null
  const body = value as Record<string, unknown>
  const providers = body.providers && typeof body.providers === 'object' ? body.providers as { github?: unknown; google?: unknown } : null
  const github = booleanOf(providers?.github)
  const google = booleanOf(providers?.google)
  const bootstrapLocked = booleanOf(body.bootstrapLocked)
  const ownerGithubRequired = booleanOf(body.ownerGithubRequired)
  const ownerGithubBound = booleanOf(body.ownerGithubBound)
  const allowMemberLogin = booleanOf(body.allowMemberLogin)
  if (github === null || google === null || bootstrapLocked === null || ownerGithubRequired === null || ownerGithubBound === null || allowMemberLogin === null) return null
  const owner = body.ownerLogin && typeof body.ownerLogin === 'object' ? body.ownerLogin as Record<string, unknown> : null
  const member = body.memberLogin && typeof body.memberLogin === 'object' ? body.memberLogin as Record<string, unknown> : null
  const deployment = body.deployment === 'personal' || body.deployment === 'server' ? body.deployment : undefined
  return {
    ...(deployment ? { deployment } : {}),
    ownerClaimRequired: booleanOf(body.ownerClaimRequired) ?? (ownerGithubRequired && !ownerGithubBound),
    lockdownActive: booleanOf(body.lockdownActive) ?? !allowMemberLogin,
    ownerLogin: { github: booleanOf(owner?.github) ?? github },
    memberLogin: {
      password: booleanOf(member?.password) ?? allowMemberLogin,
      github: booleanOf(member?.github) ?? (allowMemberLogin && github),
      google: booleanOf(member?.google) ?? (allowMemberLogin && google),
      inviteRequired: booleanOf(member?.inviteRequired) ?? true
    },
    mailEnabled: body.mailEnabled === true, providers: { github, google }, hasBootstrapCode: body.hasBootstrapCode === true,
    bootstrapLocked, ownerGithubRequired, ownerGithubBound, allowMemberLogin
  }
}

/** 当前登录者。Host 的 `me` 用 `userId`/`account`；早期的 `id`/`email` 写法同样认，不猜新字段。 */
function readAccountUser(value: unknown): AccountUser | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const userId = typeof row.userId === 'string' ? row.userId : typeof row.id === 'string' ? row.id : ''
  const role: AccountRole | null = row.role === 'owner' ? 'owner' : row.role === 'member' ? 'member' : null
  const status: AccountStatus | null = row.status === 'active' ? 'active' : row.status === 'disabled' ? 'disabled' : null
  if (!userId || !role || !status) return null
  const account = typeof row.account === 'string' ? row.account : typeof row.email === 'string' ? row.email : typeof row.login === 'string' ? row.login : ''
  const createdAt = typeof row.createdAt === 'number' && Number.isSafeInteger(row.createdAt) ? row.createdAt : undefined
  return { userId, account, displayName: typeof row.displayName === 'string' ? row.displayName : '', role, status, ...(createdAt !== undefined ? { createdAt } : {}) }
}

const ACCOUNT_CREDENTIAL_KINDS: readonly AccountCredentialKind[] = ['github', 'google', 'password']

/** 一条登录方式：`bound` 缺省即已绑定（服务列出来的就是存在的），`identifier` 只取公开原文；
 *  `id` 是服务签发的凭据身份，解绑只认它（`DELETE /auth/me/credentials/{id}`），不再按 kind 猜。 */
function readAccountCredential(value: unknown): AccountCredential | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const kind = ACCOUNT_CREDENTIAL_KINDS.find(entry => entry === row.kind)
  if (!kind) return null
  const id = typeof row.id === 'string' && row.id ? row.id : undefined
  const identifier = typeof row.identifier === 'string' ? row.identifier
    : typeof row.loginOrEmail === 'string' ? row.loginOrEmail : typeof row.subject === 'string' ? row.subject : undefined
  const boundAt = typeof row.boundAt === 'number' ? row.boundAt : typeof row.linkedAt === 'number' ? row.linkedAt : undefined
  return { kind, ...(id ? { id } : {}), bound: typeof row.bound === 'boolean' ? row.bound : true, ...(identifier ? { identifier } : {}), ...(boundAt !== undefined ? { boundAt } : {}) }
}

function readAccountDevice(value: unknown): AccountDevice | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  if (typeof row.deviceId !== 'string' || !row.deviceId) return null
  const time = (entry: unknown): number => typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0 ? entry : 0
  return {
    deviceId: row.deviceId,
    label: typeof row.label === 'string' ? row.label : '',
    pairedAt: time(row.pairedAt),
    lastUsedAt: time(row.lastUsedAt),
    revokedAt: row.revokedAt === null || row.revokedAt === undefined ? null : time(row.revokedAt),
    ...(row.current === true ? { current: true } : {})
  }
}

/** 成员登录：Host 的 `GET /admin/settings` 是 `{settings, lockdownActive}`，写入口也回同一层信封。 */
function readAdminSettings(value: unknown): AdminSettings {
  const body = value && typeof value === 'object' ? value as { settings?: unknown; allowMemberLogin?: unknown; updatedAt?: unknown } : null
  const source = body?.settings && typeof body.settings === 'object'
    ? body.settings as { allowMemberLogin?: unknown; updatedAt?: unknown }
    : body
  if (!source || typeof source.allowMemberLogin !== 'boolean') throw new HttpRequestError(0, 'admin_unavailable', '未能读取成员登录设置，请重试。')
  return { allowMemberLogin: source.allowMemberLogin, ...(typeof source.updatedAt === 'number' && Number.isSafeInteger(source.updatedAt) ? { updatedAt: source.updatedAt } : {}) }
}

function readAdminInvite(value: unknown): AdminInvite | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const inviteId = typeof row.inviteId === 'string' ? row.inviteId : typeof row.id === 'string' ? row.id : ''
  if (!inviteId) return null
  const time = (entry: unknown): number => typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0 ? entry : 0
  const stamp = (entry: unknown): number | null => typeof entry === 'number' && Number.isSafeInteger(entry) && entry > 0 ? entry : null
  return {
    inviteId,
    note: typeof row.note === 'string' ? row.note : '',
    createdAt: time(row.createdAt),
    expiresAt: stamp(row.expiresAt),
    usedAt: stamp(row.usedAt),
    revokedAt: stamp(row.revokedAt),
    ...(typeof row.usedByUserId === 'string' ? { usedByUserId: row.usedByUserId } : {})
  }
}

/** 用户行：Host 的 `UserRecord` 没有 `account`，登录名在密码凭据里；这里只取它公开的 `email`。 */
function readAdminUser(value: unknown): AdminUser | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const userId = typeof row.userId === 'string' ? row.userId : typeof row.id === 'string' ? row.id : ''
  const role = row.role === 'owner' ? 'owner' : row.role === 'member' ? 'member' : null
  const status = row.status === 'active' ? 'active' : row.status === 'disabled' ? 'disabled' : null
  if (!userId || !role || !status) return null
  const account = typeof row.account === 'string' ? row.account : typeof row.email === 'string' ? row.email : ''
  const lastSeenAt = typeof row.lastSeenAt === 'number' ? row.lastSeenAt : typeof row.lastLoginAt === 'number' ? row.lastLoginAt : undefined
  return {
    userId, account, displayName: typeof row.displayName === 'string' ? row.displayName : '', role, status,
    createdAt: typeof row.createdAt === 'number' ? row.createdAt : 0,
    ...(lastSeenAt !== undefined ? { lastSeenAt } : {}),
    ...(typeof row.deviceCount === 'number' ? { deviceCount: row.deviceCount } : {})
  }
}

function timeOf(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

/** 成员内容明细：服务只放行 9 张业务表，`tables` 是 `[{table, columns, rows:[{列:值}]}]`（`tenants::BUSINESS_TABLES`）。
 *  没有租户数据库时服务给 `null`；形状不对就整次读取失败——不画成一张空表，也不在前端另存一份表名白名单。 */
function readAdminInspectTables(value: unknown): AdminInspectTable[] {
  if (value === undefined || value === null) return []
  const malformed = (): HttpRequestError => new HttpRequestError(0, 'admin_unavailable', '内容明细响应无效，未显示部分结果。')
  if (!Array.isArray(value)) throw malformed()
  const tables: AdminInspectTable[] = []
  for (const entry of value as unknown[]) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw malformed()
    const row = entry as Record<string, unknown>
    const name = row.table
    const lines = row.rows
    if (typeof name !== 'string' || !name || !Array.isArray(lines)) throw malformed()
    const rows: Array<Record<string, unknown>> = []
    for (const line of lines as unknown[]) {
      if (!line || typeof line !== 'object' || Array.isArray(line)) throw malformed()
      rows.push(line as Record<string, unknown>)
    }
    tables.push({ name, rowCount: rows.length, rows })
  }
  return tables
}

function readAdminAuditRows(raw: unknown): AdminAuditEntry[] {
  const audit: AdminAuditEntry[] = []
  if (Array.isArray(raw)) for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const row = entry as Record<string, unknown>
    if (typeof row.action !== 'string') continue
    const at = typeof row.at === 'number' ? row.at : timeOf(row.ts)
    const detail = row.detail === undefined || row.detail === null ? ''
      : typeof row.detail === 'string' ? row.detail : JSON.stringify(row.detail)
    audit.push({ at, action: row.action, actorUserId: typeof row.actorUserId === 'string' ? row.actorUserId : '', ...(detail ? { detail: detail.slice(0, 300) } : {}) })
  }
  return audit
}

/** 成员内容：`files` 是 `{count, entries:[{path,size,modifiedAt}]}`；`tables` 是服务放行的 9 张业务表。 */
function readAdminInspect(value: unknown): AdminInspect {
  const body = value && typeof value === 'object' ? value as Record<string, unknown> : null
  const user = readAdminUser(body?.user)
  if (!body || !user) throw new HttpRequestError(0, 'admin_unavailable', '检查响应缺少用户信息，未显示部分结果。')
  const credentials: AdminInspectCredential[] = []
  if (Array.isArray(body.credentials)) for (const entry of body.credentials) {
    if (!entry || typeof entry !== 'object') continue
    const row = entry as Record<string, unknown>
    const kind: AdminCredentialKind | null = row.kind === 'github' ? 'github' : row.kind === 'google' ? 'google' : row.kind === 'password' ? 'password' : null
    if (!kind) continue
    const identifier = typeof row.identifier === 'string' ? row.identifier
      : typeof row.loginOrEmail === 'string' ? row.loginOrEmail : typeof row.subject === 'string' ? row.subject : undefined
    const boundAt = typeof row.boundAt === 'number' ? row.boundAt : typeof row.linkedAt === 'number' ? row.linkedAt : undefined
    const lastUsedAt = typeof row.lastUsedAt === 'number' ? row.lastUsedAt : undefined
    credentials.push({ kind, ...(identifier ? { identifier } : {}), ...(boundAt !== undefined ? { boundAt } : {}), ...(lastUsedAt !== undefined ? { lastUsedAt } : {}) })
  }
  const audit = readAdminAuditRows(body.audit)
  const manifest = body.files
  const entries = Array.isArray(manifest) ? manifest
    : manifest && typeof manifest === 'object' && Array.isArray((manifest as { entries?: unknown }).entries) ? (manifest as { entries: unknown[] }).entries
      : []
  const files: AdminInspectFile[] = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const row = entry as Record<string, unknown>
    if (typeof row.path !== 'string' || !row.path) continue
    const byteSize = typeof row.byteSize === 'number' ? row.byteSize : timeOf(row.size)
    const updatedAt = typeof row.updatedAt === 'number' ? row.updatedAt : timeOf(row.modifiedAt)
    files.push({ path: row.path, byteSize, updatedAt })
  }
  return { user, credentials, audit, tables: readAdminInspectTables(body.tables), files }
}

/** 账号、管理台与分享共用 `/api/v1` 下的同一条鉴权通道（线 S 的 `shares` 路由挂同一前缀）。 */
type AccountApiPath = `auth/${string}` | `admin/${string}` | 'shares' | `shares/${string}`

type RemoteComputerPath = `computer/nodes/${string}`
/** 成员目录：路径段只有一个，变化全在查询串里（`q`/`limit`/`offset`）。 */
type MemberDirectoryPath = 'members/directory' | `members/directory?${string}`
type WorkbenchPath = RemoteComputerPath | 'computer/builtin/status' | 'computer/builtin/start' | 'computer/builtin/stop' | 'computer/builtin/ticket' | 'native-discovery/home' | 'computer/agents/list' | 'computer/agents/grant' | 'computer/agents/revoke' | 'computer/agents/mode' | 'computer/agents/mode/status' | 'computer/agents/approvals/list' | 'computer/agents/approvals/decide' | 'native-discovery' | 'native-discovery/preview' | 'native-discovery/import-mcp' | 'computer/status' | 'computer/view' | 'computer/frame' | 'computer/control' | 'computer/control/heartbeat' | 'computer/control/release' | 'computer/view/stop' | 'computer/input'

type FastloopListener = (event: { method: string; params: unknown }) => void

/** Web-only ports are feature-detected by the shared renderer. */
export type WebWorkbenchExtras = {
  onEvent(listener: FastloopListener): () => void
  capabilities(): Promise<HostSessionCapabilities>
  memberDirectory(input?: { q?: string; limit?: number; offset?: number }): Promise<MemberDirectoryPage>
}

export class ConsoleClient {
  readonly origin: string
  #channels: 'desktop' | 'unsupported' = 'unsupported'
  get channels(): 'desktop' | 'unsupported' { return this.#channels }
  #uploadMaxBytes = 20 * 1024 * 1024
  #nativeDownload = false
  get nativeDownload(): boolean { return this.#nativeDownload }
  #token: string | null = null
  #attemptedRestoreToken: string | null = null
  #authStorage?: AuthStorage
  #deviceStorage?: DeviceStorage
  #deviceId: string | null = null
  /** Only the id the Host itself returned for the current Session. The durable
   * id above may be read from storage before login; it must never mark a row as
   * 本机 unless this login also confirmed it. */
  #confirmedDeviceId: string | null = null
  #deviceLabel: string | null = null
  #now: () => number
  #expiresAt: number | null = null
  #localExpiry: number | null = null
  #renewalWindow = 7 * 24 * 60 * 60 * 1000
  #renewal: Promise<void> | null = null
  #retryRenewalAt = 0
  #generation = 0
  #lifetime = new AbortController()
  #fetch: typeof fetch
  #editor: { clientId: string; proof: string } | null = null
  #clientId: string | null = null
  #ownerId: string | null = null
  #cloudUser: CloudUser | null = null
  /** Host-declared signed-in cloud identity; null on single-user Hosts. */
  get cloudUser(): CloudUser | null { return this.#cloudUser }
  #authListeners = new Set<() => void>()
  #eventListeners = new Set<FastloopListener>()

  /** Piggyback on the authenticated subscription; never open another SSE connection. */
  onEvent(listener: FastloopListener): () => void {
    const scope = this.editingScope
    const scoped: FastloopListener = event => {
      if (scope === null || scope === this.editingScope) listener(event)
    }
    this.#eventListeners.add(scoped)
    return () => { this.#eventListeners.delete(scoped) }
  }

  #pending = new Map<string, PendingCommand>()
  #pendingUploads = new Map<string, PendingUpload>()
  #receivedUploads = new Map<string, unknown>()
  #uploadProgress = new Map<string, UploadProgress>()
  #uploadControllers = new Map<string, AbortController>()
  #uploadListeners = new Set<() => void>()
  get uploadProgress(): UploadProgress[] { return [...this.#uploadProgress.values()] }
  onUploadsChanged(listener: () => void): () => void { this.#uploadListeners.add(listener); return () => { this.#uploadListeners.delete(listener) } }
  #notifyUploads(): void { for (const listener of this.#uploadListeners) listener() }
  #uploadPhase(id: string, phase: UploadProgress['phase'], percent = 0): void {
    const current = this.#uploadProgress.get(id)
    if (current) { this.#uploadProgress.set(id, { ...current, phase, percent }); this.#notifyUploads() }
  }
  dismissUpload(id: string): void { this.#uploadProgress.delete(id); this.#notifyUploads() }
  cancelUpload(id: string): void {
    const current = this.#uploadProgress.get(id)
    if (!current || current.cancelled || current.phase === 'received') return
    this.#uploadProgress.set(id, { ...current, cancelled: true, phase: 'unknown' })
    const entry = this.#pendingUploads.get(id)
    if (entry) {
      entry.cancelled = true; entry.data = null
      entry.reject(new Error('已取消上传；若服务器已接收，将继续核对原结果。'))
    }
    this.#uploadControllers.get(id)?.abort()
    this.#notifyUploads()
  }
  canRetryUpload(id: string): boolean { const entry = this.#pendingUploads.get(id); return Boolean(entry?.data && !entry.cancelled) }
  #finishUploadSignal(id: string): void {
    this.#uploadControllers.get(id)?.abort()
    this.#uploadControllers.delete(id)
  }
  #resetUploadSignal(id: string, entry: PendingUpload): void {
    this.#finishUploadSignal(id)
    const controller = new AbortController()
    this.#uploadControllers.set(id, controller)
    entry.signal = anySignal([controller.signal, this.#lifetime.signal])
  }
  async retryUpload(id: string): Promise<void> {
    await this.reconcilePending()
    const entry = this.#pendingUploads.get(id)
    if (entry?.data && !entry.cancelled) { this.#resetUploadSignal(id, entry); await this.#dispatchUpload(id, entry, true) }
  }
  #localUploads = new Map<string, File>()
  #reconciling: Promise<void> | null = null
  #retrying: Promise<boolean> | null = null
  #connection: ConnectionState = 'connecting'
  #needsRecovery = false
  #connectionListeners = new Set<() => void>()
  #wakeReconnect: (() => void) | null = null
  // The framed SSE cursor, echoed verbatim as `Last-Event-ID`. Reconnects resume
  // after it; a server that never sends ids leaves it empty, so no header is sent.
  #lastEventId: string | null = null
  get connectionState(): ConnectionState {
    return this.#connection === 'live' && this.#needsRecovery ? 'offline' : this.#connection
  }
  onConnectionChanged(listener: () => void): () => void {
    this.#connectionListeners.add(listener)
    return () => { this.#connectionListeners.delete(listener) }
  }
  #notifyConnection(): void { for (const listener of this.#connectionListeners) listener() }
  #setConnection(state: ConnectionState): void { this.#connection = state; this.#notifyConnection() }
  #requireRecovery(): void { this.#needsRecovery = this.pendingCommandCount > 0; this.#notifyConnection() }
  #restored = false
  #storage?: RecoveryStorage
  #assertTab?: () => Promise<void>
  #recoveryListeners = new Set<() => void>()
  onRecovered(listener: () => void): () => void { this.#recoveryListeners.add(listener); return () => { this.#recoveryListeners.delete(listener) } }
  #notifyRecovered(): void { for (const listener of this.#recoveryListeners) listener() }
  #pendingListeners = new Set<() => void>()
  get pendingCommandCount(): number { return this.#pending.size + this.#pendingUploads.size }
  onPendingCommandsChanged(listener: () => void): () => void {
    this.#pendingListeners.add(listener)
    return () => { this.#pendingListeners.delete(listener) }
  }
  #notifyPending(): void {
    this.#persistRecovery()
    if (!this.pendingCommandCount) { this.#needsRecovery = false; this.#notifyConnection() }
    for (const listener of this.#pendingListeners) listener()
  }

  get editingScope(): string | null {
    const clientId = this.#editor?.clientId ?? this.#clientId
    return clientId && this.#ownerId ? `${this.origin}/${this.#ownerId}/${clientId}` : null
  }
  get presentationScope(): string | null {
    return this.#ownerId ? `${this.origin}/${this.#ownerId}` : null
  }
  get authenticated(): boolean { return this.#token !== null }
  onAuthenticationChanged(listener: () => void): () => void {
    this.#authListeners.add(listener)
    return () => { this.#authListeners.delete(listener) }
  }

  constructor(origin: string, fetcher: typeof fetch = fetch, storage?: RecoveryStorage, authStorage?: AuthStorage, now: () => number = Date.now, deviceStorage?: DeviceStorage) {
    const parsed = new URL(origin)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) throw new Error('控制台地址无效。')
    this.origin = origin
    this.#storage = storage
    this.#authStorage = authStorage
    this.#deviceStorage = deviceStorage ?? (typeof indexedDB === 'undefined' ? undefined : browserDeviceStorage(origin))
    this.#now = now
    // Native Window.fetch requires its Window receiver even when retained by a
    // transport object. Node's implementation does not expose this constraint.
    this.#fetch = fetcher.bind(globalThis)
  }

  async restore(fork = false, assertTab: () => Promise<void> = async () => undefined, authenticate = true): Promise<boolean> {
    this.#assertTab = assertTab
    if (this.#restored) return this.authenticated
    this.#restored = true
    await this.#readStoredDevice()
    const raw = this.#storage?.getItem(RECOVERY_KEY)
    type Recovery = { version: number; origin: string; token?: string | null; editor: { clientId: string; proof: string }; ownerId: string; pending?: Array<{ operation: WebOperation; params: unknown }>; uploads?: unknown[]; receivedUploads?: unknown[] }
    let saved: Recovery | null = null
    const identity = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
    if (raw) {
      try { saved = JSON.parse(raw) } catch { throw new Error('编辑恢复材料损坏，请清除该标签页数据后重新登录。') }
      if (!saved || ![1, 2].includes(saved.version) || saved.origin !== this.origin || !identity(saved.editor?.clientId) || !identity(saved.editor?.proof) || typeof saved.ownerId !== 'string' || (saved.version === 1 && saved.token !== null && !identity(saved.token))) throw new Error('编辑恢复材料无效。')
    }
    const tabRaw = this.#storage?.getItem(TAB_AUTH_KEY)
    let authentication: BrowserSession | null = null
    if (tabRaw) {
      try { authentication = JSON.parse(tabRaw) } catch { throw new Error('登录恢复材料损坏。') }
    } else if (saved?.version === 1 && saved.token) {
      // One-time migration of the old per-tab snapshot. The long login Token
      // was never saved; only the existing ordinary Bearer can be recovered.
      authentication = { version: 1, origin: this.origin, token: saved.token, ownerId: saved.ownerId, expiresAt: null }
    } else if (!saved && authenticate) {
      try { authentication = await this.#authStorage?.read() ?? null }
      catch (error) { this.#restored = false; throw error }
    }
    if (authentication && (authentication.version !== 1 || authentication.origin !== this.origin || !identity(authentication.token) || typeof authentication.ownerId !== 'string'
      || (authentication.expiresAt !== null && (!Number.isSafeInteger(authentication.expiresAt) || authentication.expiresAt <= 0)))) throw new Error('登录恢复材料无效。')
    if (fork) { this.#storage?.removeItem(RECOVERY_KEY); this.#storage?.removeItem(TAB_AUTH_KEY); this.clearEditingRecovery() }
    if (saved && !fork) {
      if (saved.version === 1 && authentication) this.#storage?.setItem(TAB_AUTH_KEY, JSON.stringify(authentication))
      this.#editor = saved.editor; this.#clientId = saved.editor.clientId; this.#ownerId = saved.ownerId
      for (const command of saved.pending ?? []) {
        const id = (command.params as { commandId?: string })?.commandId
        if (typeof id === 'string' && RECONCILABLE_COMMANDS.has(command.operation)) this.#pending.set(id, { ...command, resolve: value => this.#settleRecovered(command.operation, command.params, value), reject: () => this.#notifyRecovered() })
      }
      for (const intent of saved.uploads ?? []) {
        const id = (intent as { commandId?: string })?.commandId
        if (typeof id === 'string') {
          this.#uploadProgress.set(id, { id, name: (intent as { displayName: string }).displayName, phase: 'unknown', percent: 0, cancelled: false })
          this.#pendingUploads.set(id, { intent: intent as UploadIntent, data: null, resolve: () => {
            this.#receivedUploads.set(id, intent); this.#persistRecovery(); this.#uploadPhase(id, 'received'); this.#notifyRecovered()
          }, reject: () => this.#notifyRecovered() })
        }
      }
      for (const intent of saved.receivedUploads ?? []) {
        const recorded = intent as { commandId?: string; displayName?: string }
        if (typeof recorded.commandId === 'string' && typeof recorded.displayName === 'string') {
          this.#receivedUploads.set(recorded.commandId, intent)
          this.#uploadProgress.set(recorded.commandId, { id: recorded.commandId, name: recorded.displayName, phase: 'received', percent: 0, cancelled: true })
        }
      }
      if (this.pendingCommandCount) this.#requireRecovery()
      this.#persistRecovery()
    }
    if (!authenticate || !authentication) return false
    // A stored pairing is only a claim to present at login; it is never proof
    // that the Host returned this id for the Session being restored.
    this.#confirmedDeviceId = null
    const source = authentication
    const generation = this.#generation
    this.#token = source.token
    this.#attemptedRestoreToken = source.token
    this.#cloudUser = readCloudUser(source.cloudUser)
    const isMemberRestore = this.#cloudUser?.role === 'member'
    const newEditor = !isMemberRestore && (fork || !saved)
    try {
      const resume = async (forkEditor: boolean) => await this.#json<SessionResponse>('session', { method: 'POST', body: JSON.stringify({ ...(saved && !forkEditor ? { editor: saved.editor } : {}), fork: forkEditor }) })
      let editorForked = newEditor
      let response: SessionResponse
      try { response = await resume(newEditor) } catch (error) {
        if (newEditor || isMemberRestore || !(error instanceof EditorResumeDenied)) throw error
        this.#editor = null
        editorForked = true
        response = await resume(true)
      }
      const responseCloudUser = response.cloudUser !== undefined ? readCloudUser(response.cloudUser) : this.#cloudUser
      const responseOwnerId = typeof response.ownerId === 'string'
        ? response.ownerId
        : responseCloudUser?.role === 'member' ? `member:${responseCloudUser.id}` : undefined
      if (responseOwnerId !== source.ownerId || (!editorForked && saved && response.clientId !== saved.editor.clientId)) throw new Error('服务或编辑归属已变化，无法恢复当前页面。')
      this.#acceptSession({ ...response, token: editorForked ? response.token : source.token })
      await this.#rememberDevice(response.deviceId)
      await this.#saveAuthentication(source.token)
      if (generation !== this.#generation) throw new DOMException('Connection replaced', 'AbortError')
      this.#notifyAuthentication()
      await this.reconcilePending()
      return true
    } catch (error) {
      if (generation !== this.#generation && !(error instanceof SessionRequired)) throw error
      this.#token = null
      if (error instanceof SessionRequired) { this.#persistRecovery(); return false }
      // A network failure must not erase durable credentials or force another
      // login. The same tab can retry / reload with its original editing scope.
      this.#restored = false
      throw error
    }
  }

  #settleRecovered(operation: WebOperation, params: unknown, result: unknown): void {
    if (operation === 'thread.messages.send') recoverLocalThreadSend(params, result)
    if (operation === 'singleChat.send' && this.#storage && this.editingScope && (result as { status?: string })?.status !== 'rejected') {
      const command = (params as { command?: { threadId?: string; conversationId?: string; body?: string } })?.command
      if (command?.threadId && command.conversationId && typeof command.body === 'string') {
        const recovery = browserEditingRecovery(this.editingScope, this.#storage)
        const key = `single-chat:${command.threadId}`
        const drafts = recovery.get(key) as Record<string, string> | null
        const draftKey = `${command.threadId}:${command.conversationId}`
        if (drafts?.[draftKey]?.trim() === command.body) { delete drafts[draftKey]; recovery.set(key, drafts) }
      }
    }
    this.#notifyRecovered()
  }

  #persistRecovery(): void {
    if (!this.#storage || !this.#editor || !this.#ownerId) return
    this.#storage.setItem(RECOVERY_KEY, JSON.stringify({ version: 2, origin: this.origin, editor: this.#editor, ownerId: this.#ownerId,
      pending: [...this.#pending.values()].map(({ operation, params }) => ({ operation, params })), uploads: [...this.#pendingUploads.values()].map(({ intent }) => intent), receivedUploads: [...this.#receivedUploads.values()] }))
  }

  clearEditingRecovery(): void { this.#storage?.removeItem('loom.web.edits.v1') }

  async login(administratorToken: string): Promise<void> {
    await this.#login('login', { administratorToken })
  }

  async loginTicket(ticket: string): Promise<void> {
    await this.#login('login-ticket', { ticket })
  }

  async #login(path: 'login' | 'login-ticket', credential: { administratorToken: string } | { ticket: string }): Promise<void> {
    if (this.#assertTab) await this.#assertTab()
    // The Host must confirm the device id on this login reply; a stored id is
    // only the pairing claim sent in the request.
    this.#confirmedDeviceId = null
    await this.#readStoredDevice()
    await this.#forgetAuthentication()
    const generation = this.#generation
    let resumeEditor = this.#editor
    let retriedRevokedDevice = false
    const signal = anySignal([this.#lifetime.signal, timeoutSignal(20_000)])
    let response: Response
    for (;;) {
      throwIfAborted(signal)
      response = await withAbort(this.#fetch(`${this.origin}/api/v1/${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ protocolVersion: HOST_WEB_PROTOCOL_VERSION, ...credential, ...(this.#deviceId ? { deviceId: this.#deviceId } : {}), ...(this.#deviceLabel ? { deviceLabel: this.#deviceLabel } : {}), ...(resumeEditor ? { editor: resumeEditor } : {}) }), credentials: 'omit', redirect: 'error', cache: 'no-store',
        signal
      }), signal)
      if (!response.ok) {
        const body = await withAbort(response.json().catch(() => ({})), signal)
        if (response.status === 401 && body?.error?.code === 'editor_resume_denied' && resumeEditor) {
          resumeEditor = null
          this.#editor = null
          continue
        }
        if (response.status === 401 && body?.error?.code === 'device_revoked') {
          await this.#forgetDevice()
          // The Host refuses a revoked claim without consuming a scan ticket, so
          // the same explicit login can immediately continue as a new device.
          if (!retriedRevokedDevice) { retriedRevokedDevice = true; continue }
          throw new Error('此设备的登录权限已被撤销。请重新登录；扫码配对会登记为新设备。')
        }
        const code = typeof body?.error?.code === 'string' && body.error.code ? body.error.code : response.status === 404 ? 'resource_not_found' : 'login_failed'
        const message = sessionStorageMessage(body)
          || (response.status === 409 ? '网页端与服务的版本不一致，请使用同一版本。'
            : response.status === 429 ? '登录暂受限，请稍后再试。'
              : response.status >= 500 ? '服务暂不可用，请稍后重试。'
                : response.status === 404 && path === 'login' ? '这个实例不支持旧版管理员令牌登录，请使用 GitHub 登录或联系管理员确认。'
                  : path === 'login-ticket' ? '扫码登录未完成，二维码可能已过期或已使用。请在运行服务的 Desktop 重新生成，或使用登录 Token 登录。'
                    : 'Token 无效，请检查后重试。')
        throw new HttpRequestError(response.status, code, message)
      }
      break
    }
    const session = await withAbort(response.json(), signal) as SessionResponse
    if (generation !== this.#generation) throw new SessionRequired()
    try {
      this.#acceptSession(session)
      await this.#rememberDevice(session.deviceId)
      await this.#saveAuthentication()
      if (generation !== this.#generation) throw new SessionRequired()
      this.#notifyAuthentication()
      void this.reconcilePending()
    } catch (error) { if (generation === this.#generation) this.clear(); throw error }
  }

  #acceptSession(session: SessionResponse): void {
    if (session.protocolVersion !== HOST_WEB_PROTOCOL_VERSION) throw new Error('网页端与服务的版本不一致，请使用同一版本。')
    if (typeof session.token !== 'string' || !/^[a-f0-9]{64}$/.test(session.token)) throw new Error('会话响应无效。')
    const cloudUser = session.cloudUser !== undefined ? readCloudUser(session.cloudUser) : this.#cloudUser
    const isMember = cloudUser?.role === 'member'
    if (typeof session.clientId !== 'string' || !/^[a-f0-9]{64}$/.test(session.clientId)) throw new Error('编辑归属响应无效。')
    let nextEditor: { clientId: string; proof: string } | null
    let nextOwnerId: string
    if (isMember) {
      if (!cloudUser?.id) throw new Error('编辑归属响应无效。')
      if (session.editorProof !== undefined && session.editorProof !== null && (typeof session.editorProof !== 'string' || !/^[a-f0-9]{64}$/.test(session.editorProof))) throw new Error('编辑归属响应无效。')
      nextEditor = typeof session.editorProof === 'string' ? { clientId: session.clientId, proof: session.editorProof } : null
      nextOwnerId = typeof session.ownerId === 'string' ? session.ownerId : `member:${cloudUser.id}`
    } else {
      if (typeof session.editorProof !== 'string' || !/^[a-f0-9]{64}$/.test(session.editorProof)
        || typeof session.ownerId !== 'string') throw new Error('编辑归属响应无效。')
      nextEditor = { clientId: session.clientId, proof: session.editorProof }
      nextOwnerId = session.ownerId
    }
    if (this.#ownerId !== null && this.#ownerId !== nextOwnerId) {
      if (!cloudUser || this.pendingCommandCount > 0 || this.#pendingUploads.size > 0) {
        throw new Error('Owner 已变化，请先保存当前编辑并切换连接。')
      }
      this.#editor = null
      this.#clientId = null
      this.#ownerId = null
      this.#storage?.removeItem(RECOVERY_KEY)
      this.clearEditingRecovery()
    }
    if (this.#editor !== null && this.#editor.clientId !== session.clientId) throw new Error('编辑归属已变化，无法把当前编辑转交给新的草稿身份。')
    if (session.deviceId !== undefined && session.deviceId !== null && session.deviceId !== '' && !validDeviceId(session.deviceId)) throw new Error('设备响应无效。')
    this.#acceptTiming(session)
    this.#editor = nextEditor
    this.#clientId = session.clientId
    this.#ownerId = nextOwnerId
    // A session reply may omit the cloud identity (older Host); the last Host-declared value stays.
    if (session.cloudUser !== undefined) this.#cloudUser = cloudUser
    this.#channels = session.channels === 'desktop' ? 'desktop' : 'unsupported'
    this.#uploadMaxBytes = typeof session.fileTransfers?.uploadMaxBytes === 'number' && Number.isSafeInteger(session.fileTransfers.uploadMaxBytes) && session.fileTransfers.uploadMaxBytes >= 0
      ? Math.min(512 * 1024 * 1024, session.fileTransfers.uploadMaxBytes) : 20 * 1024 * 1024
    this.#nativeDownload = session.fileTransfers?.nativeDownload === true
    this.#token = session.token
    this.#setConnection('live')
    this.#persistTabAuthentication()
    this.#persistRecovery()
  }

  #notifyAuthentication(): void { for (const listener of this.#authListeners) listener() }

  /** Read the durable pairing id, never inventing one: the Host generates the
   * id when a login arrives without a valid id and returns it in the response. */
  async #readStoredDevice(): Promise<void> {
    try {
      const stored = await this.#deviceStorage?.read()
      if (stored?.origin === this.origin && validDeviceId(stored.deviceId)) {
        this.#deviceId = stored.deviceId
        this.#deviceLabel = validDeviceLabel(stored.label) ? stored.label.trim() : browserDeviceLabel()
      }
    } catch {
      // A failed read falls back to a new Host-generated identity; it never
      // blocks the ordinary login or restore path.
    }
    // A first login has no id yet but can still name the new device row. Only
    // browsers with durable device storage do this, so older/test transports
    // keep their exact request shape.
    if (this.#deviceStorage && !validDeviceLabel(this.#deviceLabel)) this.#deviceLabel = browserDeviceLabel()
  }

  /** Persist the Host-authoritative device id. Storage failure is recoverable
   * (the next login registers a fresh device), so it cannot fail a login. */
  async #rememberDevice(value: unknown): Promise<void> {
    if (!validDeviceId(value)) return
    this.#deviceId = value
    this.#confirmedDeviceId = value
    if (!validDeviceLabel(this.#deviceLabel)) this.#deviceLabel = browserDeviceLabel()
    try {
      await this.#deviceStorage?.write({ version: 1, origin: this.origin, deviceId: value, label: this.#deviceLabel })
    } catch {
      // The in-memory id still serves this page; a later login starts over.
    }
  }

  /** `device_revoked` is terminal for this browser identity. Clear only the id,
   * not the ordinary login document, so the next login starts as a new device. */
  async #forgetDevice(): Promise<void> {
    const deviceId = this.#deviceId ?? undefined
    this.#deviceId = null
    this.#confirmedDeviceId = null
    this.#deviceLabel = null
    try { await this.#deviceStorage?.clear(deviceId) } catch { /* already unusable */ }
  }

  #acceptTiming(session: SessionResponse): void {
    // Older protocol-v2 Hosts have no renewable Session metadata. They may
    // still reconnect but cannot be treated as having a thirty-day lease.
    if (session.expiresAt === undefined && session.serverTime === undefined) {
      this.#expiresAt = this.#localExpiry = null
      return
    }
    if (typeof session.expiresAt !== 'number' || !Number.isSafeInteger(session.expiresAt)
      || typeof session.serverTime !== 'number' || !Number.isSafeInteger(session.serverTime)
      || session.expiresAt <= session.serverTime || session.renewalWindowSeconds !== 7 * 24 * 60 * 60) throw new Error('会话有效期响应无效。')
    this.#expiresAt = session.expiresAt
    this.#localExpiry = this.#now() + session.expiresAt - session.serverTime
    this.#renewalWindow = session.renewalWindowSeconds * 1000
  }

  #authentication(): BrowserSession | null {
    return this.#token && this.#ownerId ? { version: 1, origin: this.origin, token: this.#token, ownerId: this.#ownerId, expiresAt: this.#expiresAt, ...(this.#cloudUser ? { cloudUser: this.#cloudUser } : {}) } : null
  }
  #persistTabAuthentication(): void { this.#storage?.setItem(TAB_AUTH_KEY, JSON.stringify(this.#authentication())) }
  async #saveAuthentication(expectedToken?: string): Promise<void> {
    const session = this.#authentication()
    const generation = this.#generation
    if (session) await this.#authStorage?.write(session, expectedToken, () => this.#generation === generation && this.#token === session.token)
  }
  async #forgetAuthentication(token = this.#token): Promise<void> {
    try { this.clear() }
    finally { if (token) await this.#authStorage?.remove(token) }
  }
  clear(): void {
    this.#token = null
    this.#attemptedRestoreToken = null
    this.#cloudUser = null
    this.#expiresAt = this.#localExpiry = null
    this.#retryRenewalAt = 0
    this.#renewal = null
    this.#lastEventId = null
    this.#generation++
    this.#localUploads.clear()
    this.#lifetime.abort()
    this.#lifetime = new AbortController()
    this.#setConnection('expired')
    try {
      this.#persistTabAuthentication()
      this.#persistRecovery()
    } finally { this.#notifyAuthentication() }
  }

  async logout(): Promise<void> {
    const generation = this.#generation
    try { await this.#authorized('logout', { method: 'POST' }) }
    catch (error) {
      if (error instanceof HttpRequestError && error.code === 'session_storage_unavailable') throw error
      if (generation !== this.#generation && !(error instanceof SessionRequired)) throw error
      if (!(error instanceof SessionRequired)) throw new Error('退出未完成，请检查网络后重试。')
      return
    }
    if (generation === this.#generation) await this.#forgetAuthentication()
  }

  /** Called by ordinary requests and the visible-page activity timer. A failed
   * renewal leaves a still-valid Session usable and retries after one minute. */
  async renewIfNeeded(): Promise<void> {
    if (!this.#token || this.#localExpiry === null || this.#localExpiry - this.#now() > this.#renewalWindow || this.#now() < this.#retryRenewalAt) return
    if (this.#renewal) return this.#renewal
    const generation = this.#generation
    const token = this.#token
    const renewal = (async () => {
      try {
        // Host is authoritative at expiry, including when the browser's clock
        // moved. A 401 drops only authentication, never the tab's editing data.
        if (this.#localExpiry !== null && this.#localExpiry <= this.#now()) {
          const verified = await this.#json<SessionResponse>('session', { method: 'POST', body: JSON.stringify({ ...(this.#editor ? { editor: this.#editor } : {}), fork: false }) })
          this.#acceptTiming(verified)
          if (this.#localExpiry === null || this.#localExpiry - this.#now() > this.#renewalWindow) return
        }
        const timing = await this.#json<SessionResponse>('session/renew', { method: 'POST' })
        if (generation !== this.#generation) return
        this.#acceptTiming(timing)
        this.#persistTabAuthentication()
        await this.#saveAuthentication(token)
      } catch (error) {
        if (generation === this.#generation) this.#retryRenewalAt = this.#now() + 60_000
        if (error instanceof SessionRequired) throw error
      }
    })()
    this.#renewal = renewal
    try { await renewal } finally { if (this.#renewal === renewal) this.#renewal = null }
  }

  async request<T>(operation: WebOperation, params: unknown = {}): Promise<T> {
    return (await this.requestWithSource<T>(operation, params)).result
  }

  /** Client-only provenance; the RPC value and persisted command/receipt shape stay unchanged. */
  async requestWithSource<T>(operation: WebOperation, params: unknown = {}): Promise<RequestResult<T>> {
    const commandId = params && typeof params === 'object' && 'commandId' in params ? params.commandId : undefined
    if (!RECONCILABLE_COMMANDS.has(operation) || typeof commandId !== 'string') return { result: await this.#rpc<T>(operation, params), source: 'direct' }
    if (!this.authenticated) throw new SessionRequired()
    this.#assertConnected()
    if ([...this.#pending.values()].some(entry => entry.operation === operation)) throw new Error('同类操作的原提交仍待核对，请先核对原提交结果。')
    if (this.#pending.has(commandId)) throw new Error('原命令仍在核对中，请等待其结果。')
    // Keep the original request and promise alive through connection/session
    // loss. Shared production handlers retain their submitting state; no new ID
    // or automatic redispatch is manufactured by the Web adapter.
    return new Promise<RequestResult<T>>((resolve, reject) => {
      const entry: PendingCommand = { operation, params: structuredClone(params),
        resolve: (value, source = 'direct') => resolve({ result: value as T, source }), reject }
      this.#pending.set(commandId, entry)
      this.#notifyPending()
      void this.#dispatchCommand(commandId, entry)
    })
  }

  async #dispatchCommand(commandId: string, entry: PendingCommand, preserveUnknown = false): Promise<void> {
    await this.#rpc(entry.operation, entry.params, preserveUnknown).then(value => {
        if (this.#pending.get(commandId) !== entry) return
        this.#pending.delete(commandId); this.#notifyPending(); entry.resolve(value, preserveUnknown ? 'recovery' : 'direct')
      }).catch(async error => {
        if (!preserveUnknown && (error instanceof ConnectionUnavailable || error instanceof HttpRequestError && ['operation_not_admitted', 'workspace_not_authorized', 'request_capacity'].includes(error.code))) {
          if (this.#pending.get(commandId) === entry) { this.#pending.delete(commandId); this.#notifyPending(); entry.reject(error) }
          return
        }
        if (error instanceof CoreRequestError || !preserveUnknown && error instanceof SessionRequired) {
          // An explicit authentication rejection was not admitted. A Core error
          // is first checked for a receipt, including errors after a commit.
          await this.#settleKnownFailure(commandId, entry, error)
        } else {
          this.#requireRecovery()
          if (entry.operation === 'thread.messages.send') notifyUnconfirmedThreadSend(entry.params)
          await this.reconcilePending()
        }
      })
  }

  async #settleKnownFailure(commandId: string, entry: PendingCommand, error: Error): Promise<void> {
    if (error instanceof SessionRequired) {
      if (this.#pending.get(commandId) === entry) { this.#pending.delete(commandId); this.#notifyPending(); entry.reject(error) }
      return
    }
    try {
      const receipt = await this.#rpc<CommandReceipt>('commands.reconcile', { operation: entry.operation, params: entry.params })
      if (this.#pending.get(commandId) !== entry) return
      this.#pending.delete(commandId); this.#notifyPending()
      if (receipt.state === 'recorded' && receipt.error) entry.reject(new CoreRequestError(receipt.error.code, receipt.error.message, receipt.error.kind))
      else if (receipt.state === 'recorded') entry.resolve(receipt.result, 'recovery')
      else entry.reject(error) // Explicit Core completion plus a successful absent-receipt lookup.
    } catch { this.#requireRecovery() /* Still unknown if reconciliation itself could not complete. */ }
  }

  async uploadFile(threadId: string, expectedRevision: number, file: File, target?: UploadTarget): Promise<LocalAttachmentSourceView> {
    const source = await this.uploadTo<{
      id: string; sourcePath: string; displayName: string; kind: 'file' | 'directory'
      mediaType: string | null; observedByteSize: number | null
      generatedBy?: 'long_text_paste'; pastedTextPreview?: string
    }>(threadId, expectedRevision, file, target)
    return {
      id: source.id, sourcePath: source.sourcePath, displayName: source.displayName, kind: source.kind,
      mediaType: source.mediaType, byteSize: source.observedByteSize,
      fileCount: source.kind === 'file' ? 1 : null,
      previewKind: source.mediaType?.startsWith('image/') ? 'image' : source.mediaType?.startsWith('video/') ? 'video' : 'none',
      availability: 'available',
      ...(source.generatedBy ? { generatedBy: source.generatedBy } : {}),
      ...(source.pastedTextPreview !== undefined ? { pastedTextPreview: source.pastedTextPreview } : {})
    }
  }

  async uploadTo<T>(threadId: string, expectedRevision: number, file: File, target?: UploadTarget): Promise<T> {
    if (!this.authenticated) throw new SessionRequired()
    this.#assertConnected()
    const maxBytes = target?.kind === 'pasted_text' ? Math.min(this.#uploadMaxBytes, 25 * 1024 * 1024) : this.#uploadMaxBytes
    if (file.size > maxBytes) throw new HttpRequestError(413, 'upload_too_large', `单个上传文件大小超过 ${maxBytes / (1024 * 1024)} MiB 上限（${maxBytes.toLocaleString('en-US')} 字节），请压缩或更换较小的文件后重试。`)
    const scope = this.editingScope
    let commandId = newCommandId()
    const controller = new AbortController()
    const signal = anySignal([controller.signal, this.#lifetime.signal])
    this.#uploadControllers.set(commandId, controller)
    this.#uploadProgress.set(commandId, { id: commandId, name: file.name, phase: 'hashing', percent: 0, cancelled: false }); this.#notifyUploads()
    let digest: string
    try { digest = await fileDigest(file, signal); this.#assertConnected() }
    catch (error) {
      const cancelled = controller.signal.aborted
      this.#finishUploadSignal(commandId); this.dismissUpload(commandId)
      throw cancelled ? new Error('已取消上传。') : error
    }
    const matchesFile = (intent: unknown): boolean => {
      const previous = intent as UploadIntent
      return previous.threadId === threadId && previous.sha256 === digest && previous.displayName === file.name && previous.byteSize === file.size
        && previous.target?.kind === target?.kind
        && (previous.target?.kind !== 'single_chat' && previous.target?.kind !== 'single_chat_pending'
          || (target?.kind === 'single_chat' || target?.kind === 'single_chat_pending') && previous.target.conversationId === target.conversationId)
        && (previous.target?.kind !== 'single_chat_pending' || target?.kind === 'single_chat_pending'
          && previous.target.pendingInputId === target.pendingInputId && previous.target.editToken === target.editToken)
    }
    const pendingUpload = [...this.#pendingUploads.entries()].find(([, entry]) => matchesFile(entry.intent))
    if (pendingUpload) {
      try {
        if (pendingUpload[1].data) throw new Error('同一文件的原上传仍待核对，请先核对原结果。')
        await this.#reconcileUpload(pendingUpload[0], pendingUpload[1], signal)
        throwIfAborted(signal)
      } catch (error) { this.#finishUploadSignal(commandId); this.dismissUpload(commandId); throw error }
    }
    // Re-selecting a file after a confirmed cancelled/recovered upload reuses
    // its original receipt. No second byte upload or source is created.
    for (const [id, original] of this.#receivedUploads) {
      if (!matchesFile(original)) continue
      try {
        const confirmed = await this.#json<{ draft?: T }>('uploads/reconcile', { method: 'POST', body: JSON.stringify(original), signal })
        throwIfAborted(signal)
        if (!confirmed.draft) throw new Error('原上传结果仍待核对，请稍后重试。')
        this.#receivedUploads.delete(id); this.dismissUpload(id); this.#persistRecovery()
        return confirmed.draft
      } finally { this.#finishUploadSignal(commandId); this.dismissUpload(commandId) }
    }
    const previousUpload = [...this.#pendingUploads.entries()].find(([, entry]) => matchesFile(entry.intent))
    if (previousUpload?.[1].data) { this.#finishUploadSignal(commandId); this.dismissUpload(commandId); throw new Error('同一文件的原上传仍待核对，请先核对原结果。') }
    if (previousUpload) {
      // A cancelled request or a refreshed page has lost its File body. This
      // explicit re-selection supplies bytes for the original idempotent intent.
      this.#uploadControllers.delete(commandId); this.dismissUpload(commandId)
      commandId = previousUpload[0]
      this.#uploadControllers.set(commandId, controller)
      this.#uploadProgress.set(commandId, { id: commandId, name: file.name, phase: 'hashing', percent: 0, cancelled: false }); this.#notifyUploads()
    }
    const intent = previousUpload?.[1].intent ?? { commandId, threadId, expectedRevision, ...(target ? { target } : {}), displayName: file.name, byteSize: file.size,
      sha256: digest }
    const data = new FormData(); data.append('intent', JSON.stringify(intent)); data.append('file', file)
    return new Promise((resolve, reject) => {
      const entry: PendingUpload = { intent, data, signal, resolve: value => {
        // A successful binding or its canonical reconciliation is required before
        // retaining a payload for previews. Never persist local bytes or credentials.
        this.#finishUploadSignal(commandId)
        if (entry.cancelled) { this.#receivedUploads.set(commandId, intent); this.#persistRecovery(); this.#uploadPhase(commandId, 'received'); this.#notifyRecovered(); return }
        this.dismissUpload(commandId)
        if (scope === this.editingScope && this.authenticated) this.#retainUpload(threadId, digest, file)
        resolve(value as T)
      }, reject }
      this.#pendingUploads.set(commandId, entry); this.#notifyPending()
      void this.#dispatchUpload(commandId, entry, Boolean(previousUpload))
    })
  }

  #retainUpload(threadId: string, digest: string, file: File): void {
    const key = `${threadId}:${digest}`
    this.#localUploads.delete(key); this.#localUploads.set(key, file)
    let bytes = [...this.#localUploads.values()].reduce((size, item) => size + item.size, 0)
    // This is a bounded, disposable optimization; eviction restores Host reads.
    while (this.#localUploads.size > 16 || bytes > 40 * 1024 * 1024) {
      const oldest = this.#localUploads.keys().next().value!
      bytes -= this.#localUploads.get(oldest)!.size; this.#localUploads.delete(oldest)
    }
  }

  confirmedUpload(threadId: string, generation: string, size: number): File | null {
    const key = `${threadId}:${generation}`
    const file = this.#localUploads.get(key)
    if (!file || file.size !== size) return null
    this.#localUploads.delete(key); this.#localUploads.set(key, file)
    return file
  }

  async #dispatchUpload(commandId: string, entry: PendingUpload, preserveUnknown = false): Promise<void> {
    if (!entry.data) throw new Error('上传内容无法随刷新保留。请先核对原上传结果；未完成时重新选择文件。')
    this.#uploadPhase(commandId, 'transferring')
    await this.#sendUpload(commandId, entry, preserveUnknown).then(result => {
        if (this.#pendingUploads.get(commandId) !== entry) return
        this.#pendingUploads.delete(commandId); this.#notifyPending(); entry.resolve(result.draft)
      }).catch(async error => {
        if (error instanceof HttpRequestError && error.code === 'draft_changed'
          || !preserveUnknown && (error instanceof SessionRequired || error instanceof ConnectionUnavailable || (error instanceof HttpRequestError && [ 'invalid_upload', 'upload_too_large', 'upload_envelope_too_large', 'upload_changed_or_session_expired', 'upload_conflict', 'upload_capacity'].includes(error.code)))) {
          if (this.#pendingUploads.get(commandId) === entry) { this.#pendingUploads.delete(commandId); this.#finishUploadSignal(commandId); this.dismissUpload(commandId); this.#notifyPending(); entry.reject(error) }
        } else {
          this.#uploadPhase(commandId, 'unknown')
          // An explicit cancellation keeps its uncertain receipt, but does not
          // mean that the healthy connection or the rest of the page is blocked.
          if (!entry.cancelled) this.#requireRecovery()
          await this.reconcilePending()
        }
      })
  }

  async #sendUpload(id: string, entry: PendingUpload, recovery = false): Promise<{ draft: unknown }> {
    const generation = this.#generation
    if (!this.#token) throw new SessionRequired()
    if (!recovery) this.#assertConnected(true)
    await this.renewIfNeeded()
    await this.#assertTab?.()
    if (generation !== this.#generation) throw new DOMException('Connection replaced', 'AbortError')
    const signal = entry.signal ? anySignal([entry.signal, this.#lifetime.signal]) : this.#lifetime.signal
    // Non-browser test transports retain Fetch; production uses native upload progress.
    if (typeof XMLHttpRequest === 'undefined') return this.#json('uploads', { method: 'POST', body: entry.data, signal, headers: { 'X-Loom-Upload-Command-Id': id } }, recovery)
    if (!recovery) this.#assertConnected(true)
    let response: Response
    try {
      response = await uploadRequest(`${this.origin}/api/v1/uploads`, this.#token!, id, entry.data!, signal, fraction => {
        this.#uploadPhase(id, fraction >= 1 ? 'binding' : 'transferring', Math.min(100, Math.floor(fraction * 100)))
      })
    } catch (error) {
      if (generation === this.#generation && !signal.aborted) this.#setConnection('offline')
      throw error
    }
    if (generation !== this.#generation) throw new DOMException('Connection replaced', 'AbortError')
    if (response.status === 401) { await this.#forgetAuthentication(); throw new SessionRequired() }
    const body = await this.#readResponse(() => response.json(), generation, signal)
    if (generation !== this.#generation) throw new DOMException('Connection replaced', 'AbortError')
    if (!response.ok) {
      const code = body.error?.code ?? 'connection_unavailable'
      if (['connection_unavailable', 'core_unavailable', 'result_unavailable', 'upload_binding_unknown'].includes(code)) this.#setConnection('offline')
      throw new HttpRequestError(response.status, code)
    }
    return body
  }

  /** Returns the page to the network now instead of waiting out SSE backoff.
   * iOS suspends background pages, so visibility/online wakes the loop too. */
  wakeLive(): void { this.#wakeReconnect?.() }

  /** Explicit user action only. Reconcile first, then reuse exact identities and
   * payloads for requests whose receipts are still unknown. Never called by SSE,
   * reconnect or login. Core remains the sole command/replay authority. */
  retryPending(): Promise<boolean> {
    if (this.#retrying) return this.#retrying
    const retry = this.#recoverConnection().finally(() => { if (this.#retrying === retry) this.#retrying = null })
    this.#retrying = retry
    return retry
  }

  /** Returns whether an upload needs its local file reselected after refresh. */
  async #recoverConnection(): Promise<boolean> {
    if (!this.authenticated) throw new SessionRequired()
    const generation = this.#generation
    // A Core read verifies the service even when there are no pending commands.
    await this.#rpc('app.info', {}, true)
    this.#setConnection('live')
    this.#wakeReconnect?.()
    await this.reconcilePending()
    for (const [id, entry] of [...this.#pending]) {
      if (this.#pending.get(id) === entry) await this.#dispatchCommand(id, entry, true)
    }
    for (const [id, entry] of [...this.#pendingUploads]) {
      if (this.#pendingUploads.get(id) === entry && entry.data && !entry.cancelled) { this.#resetUploadSignal(id, entry); await this.#dispatchUpload(id, entry, true) }
    }
    if (generation !== this.#generation) throw new DOMException('Connection replaced', 'AbortError')
    if (this.#pending.size || [...this.#pendingUploads.values()].some(entry => entry.data)) {
      this.#requireRecovery()
      throw new ConnectionUnavailable()
    }
    // Unavailable file bytes must not trap the entire app. Retain those intents
    // for receipt lookup / exact-file reselection; they are not failed receipts.
    this.#needsRecovery = false
    this.#setConnection('live')
    this.#notifyRecovered()
    return this.#pendingUploads.size > 0
  }

  async avatar<T>(action: 'read' | 'save', request: unknown): Promise<T> {
    return this.#json('avatars', { method: 'POST', body: JSON.stringify({ action, request }) })
  }

  async files<T>(action: string, request: unknown): Promise<T> {
    return this.#json('files', { method: 'POST', body: JSON.stringify({ action, request }) })
  }
  async updates(operation: 'get' | 'check' | 'download' | 'install' | 'setAutoCheck', version?: string, enabled?: boolean): Promise<import('@contracts').AppUpdateSnapshot> {
    const response = await this.#json<{ result: import('@contracts').AppUpdateSnapshot }>('updates', {
      method: 'POST', body: JSON.stringify({ operation, ...(version ? { version } : {}), ...(enabled !== undefined ? { enabled } : {}) })
    })
    return response.result
  }
  async fileBytes(action: 'readBinary' | 'readChildImage' | 'download', request: unknown): Promise<FilePreviewOperationResult<Omit<FilePreviewBinaryContent, 'bytes'> & { blob: Blob; name: string }>> {
    const generation = this.#generation
    const response = await this.#authorized('files/bytes', { method: 'POST', body: JSON.stringify({ action, request }) })
    const value = response.headers.get('Content-Type')?.includes('application/json')
      ? await this.#readResponse(() => response.json(), generation) as FilePreviewOperationResult<never>
      : { ok: true as const, value: { blob: await this.#readResponse(() => response.blob(), generation), mime: response.headers.get('Content-Type') ?? 'application/octet-stream',
        contentGeneration: response.headers.get('x-loom-content-generation') ?? '',
        contentVersion: JSON.parse(response.headers.get('x-loom-content-version') ?? 'null') as FilePreviewBinaryContent['contentVersion'],
        name: responseFileName(response) } }
    if (generation !== this.#generation) throw new DOMException('Connection replaced', 'AbortError')
    return value
  }
  async download(request: { kind: 'source'; source: unknown } | { kind: 'preview'; handleId: string; expectedGeneration: string }): Promise<void> {
    if (!this.#nativeDownload) throw new Error('当前服务还不支持单独下载，请升级后再试。')
    const generation = this.#generation
    const result = await this.#json<{ url: string; name: string }>('downloads', { method: 'POST', body: JSON.stringify(request) })
    // A short-lived capability is never persisted, logged, or passed to an
    // external origin. Do not follow a server-provided arbitrary URL.
    if (typeof result.url !== 'string' || !/^\/api\/v1\/downloads\/[a-f0-9]{64}$/.test(result.url)) throw new Error('下载地址无效。')
    const url = new URL(result.url, this.origin)
    if (url.origin !== this.origin || generation !== this.#generation || !this.authenticated) throw new DOMException('Connection replaced', 'AbortError')
    const link = document.createElement('a')
    link.href = url.href; link.download = result.name; link.rel = 'noreferrer'; link.referrerPolicy = 'no-referrer'
    document.body.append(link); link.click(); link.remove()
  }

  async attachment(locator: unknown): Promise<{ blob: Blob; name: string }> {
    const generation = this.#generation
    const response = await this.#authorized('attachments', { method: 'POST', body: JSON.stringify(locator) })
    const blob = await this.#readResponse(() => response.blob(), generation)
    if (generation !== this.#generation) throw new DOMException('Connection replaced', 'AbortError')
    return { blob, name: responseFileName(response) }
  }

  async #reconcileUpload(id: string, entry: PendingUpload, signal?: AbortSignal): Promise<void> {
    const result = await this.#json<{ draft?: unknown; state?: 'unknown' | 'unbound' }>('uploads/reconcile', { method: 'POST', body: JSON.stringify(entry.intent), signal })
    if (this.#pendingUploads.get(id) !== entry) return
    if (result.draft) {
      this.#pendingUploads.delete(id); this.#notifyPending(); entry.resolve(result.draft)
    } else if (result.state === 'unbound') {
      this.#pendingUploads.delete(id); this.#finishUploadSignal(id); this.dismissUpload(id); this.#notifyPending()
      entry.reject(new Error('文件未完成上传，请重新选择后重试。'))
    }
  }

  reconcilePending(): Promise<void> {
    if (this.#reconciling) return this.#reconciling
    if (!this.authenticated) return Promise.resolve()
    const reconciliation = this.#reconcilePending().finally(() => { if (this.#reconciling === reconciliation) this.#reconciling = null })
    this.#reconciling = reconciliation
    return reconciliation
  }

  async #reconcilePending(): Promise<void> {
    for (const [id, entry] of this.#pending) {
      try {
        const receipt = await this.#rpc<CommandReceipt>('commands.reconcile', { operation: entry.operation, params: entry.params })
        if (receipt.state === 'recorded' && this.#pending.get(id) === entry) {
          this.#pending.delete(id); this.#notifyPending()
          if (receipt.error) entry.reject(new CoreRequestError(receipt.error.code, receipt.error.message, receipt.error.kind))
          else entry.resolve(receipt.result, 'recovery')
        }
      } catch { /* Unknown stays associated with its original commandId. */ }
    }
    for (const [id, entry] of this.#pendingUploads) {
      try {
        await this.#reconcileUpload(id, entry)
      } catch { /* No deletion or redispatch while binding remains unknown. */ }
    }
  }

  async #rpc<T>(operation: WebOperation, params: unknown, recovery = false): Promise<T> {
    if (operation === 'mcp.external.tokens.list' || operation === 'mcp.external.tokens.create' || operation === 'mcp.external.tokens.revoke') {
      if (typeof window === 'undefined' || this.origin !== window.location.origin || !['https:', 'http:'].includes(window.location.protocol)) throw new Error('请在已登录的所有者网页中管理令牌')
      if (!this.#token) throw new SessionRequired()
      const generation = this.#generation
      const input = params && typeof params === 'object' ? params as Record<string, unknown> : {}
      const remove = operation === 'mcp.external.tokens.revoke', create = operation === 'mcp.external.tokens.create'
      if (remove && (typeof input.id !== 'string' || !/^[a-f0-9]{24}$/.test(input.id))) throw new Error('令牌编号无效')
      if (this.#assertTab) await this.#assertTab()
      if (generation !== this.#generation || !this.#token) throw new SessionRequired()
      const response = await this.#fetch(window.location.origin + '/api/mcp/tokens' + (remove ? '/' + input.id : ''), {
        method: create ? 'POST' : remove ? 'DELETE' : 'GET', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
        headers: { Authorization: `Bearer ${this.#token}`, ...(create ? { 'Content-Type': 'application/json' } : {}) },
        body: create ? JSON.stringify({ name: input.name }) : undefined,
        signal: anySignal([this.#lifetime.signal, timeoutSignal(10_000)])
      })
      if (generation !== this.#generation) throw new SessionRequired()
      if (!response.ok) throw new HttpRequestError(response.status, 'mcp_token_denied', '未获准管理外部令牌')
      const result = await this.#readResponse(() => response.json(), generation) as Record<string, unknown>
      if (generation !== this.#generation) throw new SessionRequired()
      return (create || remove ? result : { ...result, origin: window.location.origin }) as T
    }
    const generation = this.#generation
    const response = await this.#authorized('request', { method: 'POST', body: JSON.stringify({ operation, params }) }, recovery || operation === 'commands.reconcile')
    const body = await this.#readResponse(() => response.json(), generation) as { result: T; error?: { kind?: LoomRequestFailureKind; code?: string; message?: string } }
    if (generation !== this.#generation) throw new DOMException('Connection replaced', 'AbortError')
    if (body.error) throw new CoreRequestError(body.error.code ?? 'request_failed', body.error.message, body.error.kind)
    return body.result
  }

  async channel(request: { operation: 'get' | 'publish' | 'retry' | 'selectApprover'; kind?: ChannelKind; agentId?: string; userId?: string }): Promise<ChannelSettingsSnapshot> {
    try {
      const reply = await this.#json<{ result: ChannelSettingsSnapshot }>('channels', { method: 'POST', body: JSON.stringify(request) })
      return reply.result
    } catch (error) {
      if (!(error instanceof HttpRequestError)) throw error
      const message = error.code === 'channel_session_expired'
        ? '请在运行此服务的 LOOM Desktop 中重新连接账号，完成后返回本页重试。'
        : error.code === 'channel_native_interaction'
          ? '此步骤需要原生页面，请在运行此服务的 LOOM Desktop 中完成后返回。'
          : error.code === 'channels_unsupported'
            ? '独立 Server 当前不支持飞书／钉钉渠道。渠道功能请使用 LOOM Desktop。'
            : error.code === 'channel_capacity'
              ? '渠道操作较多，请稍后重新读取状态。'
              : '渠道操作结果暂时无法确认。请重新读取发布状态，再继续原发布流程。'
      throw new CoreRequestError(error.code, message)
    }
  }

  /** Node routes stay off the domain-command allowlist and do not flip the app connection. */
  async listNodes(): Promise<ExecutionNodeList> {
    return this.#node('nodes', 'GET')
  }

  async pairNode(): Promise<ExecutionNodePairing> {
    return this.#node('nodes/pair', 'POST')
  }

  async revokeNode(nodeId: string): Promise<ExecutionNodeRevocation> {
    return this.#node(`nodes/${encodeURIComponent(nodeId)}/revoke`, 'POST')
  }

  /** Device sharing (tenant level). The Host is the authority for who may see or drive a
   * paired device; these three calls only carry the tenant window, the three independent
   * scopes and an optional expiry, and never a person, a token or a hidden extra scope. */
  async listNodeShares(nodeId: string): Promise<ComputerShareListing> {
    const body = await this.#node<unknown>(`nodes/${encodeURIComponent(nodeId)}/shares`, 'GET')
    const listing = readComputerShareListing(body)
    if (listing === null) throw new HttpRequestError(0, 'share_invalid', '这次共享读取的答复无效，没有显示任何默认值。')
    return listing
  }

  async createNodeShare(nodeId: string, input: ComputerShareCreation): Promise<ComputerShareGrant> {
    const body = await this.#node<unknown>(`nodes/${encodeURIComponent(nodeId)}/shares`, 'POST', {
      granteeTenantId: input.granteeTenantId,
      scopes: [...input.scopes],
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt })
    })
    const grant = readComputerShareGrant(body)
    if (grant === null) throw new HttpRequestError(0, 'share_invalid', '这条共享授权没有完整回执，请重新读取后再确认。')
    return grant
  }

  async revokeNodeShare(nodeId: string, grantId: string): Promise<ComputerShareGrant> {
    const body = await this.#node<unknown>(`nodes/${encodeURIComponent(nodeId)}/shares/${encodeURIComponent(grantId)}/revoke`, 'POST')
    // The receipt must revoke this grant and carry its own epoch-ms time; an absent
    // `revokedAt` is an unreadable answer, never a success.
    const revokedAt = body && typeof body === 'object' ? (body as { revokedAt?: unknown }).revokedAt : undefined
    const grant = readComputerShareGrant(body)
    if (typeof revokedAt !== 'number' || grant === null || grant.grantId !== grantId || grant.revokedAt !== revokedAt) throw new HttpRequestError(0, 'share_invalid', '撤销的回执不完整，请重新读取后再确认。')
    return grant
  }

  /** Devices another tenant shared with this one; own devices keep `listNodes`.
   *  The Host answers `{nodes: shared node records[]}`; a body without that array is
   *  refused instead of being read as "nothing shared" or mapped as an envelope. */
  async sharedComputerNodes(): Promise<ComputerSharedNode[]> {
    const body = await this.#node<unknown>('computer/shared-nodes', 'GET')
    const nodes = readComputerSharedNodes(body)
    if (nodes === null) throw new HttpRequestError(0, 'share_invalid', '共享设备列表的答复无效，没有显示任何默认值。')
    return nodes
  }

  /** 登录态 `/capabilities`：本页只读 `canAccessLocalComputer` 与角色，两项都由 Host 裁决。
   *  这里不做失败回落——调用方拿到拒绝或未知时按“不能用本机”处理；一个挂住的答复也不会
   *  把页面卡在“正在加载”，到点算一次失败（不把整页判成离线）。 */
  async capabilities(): Promise<HostSessionCapabilities> {
    return readHostSessionCapabilities(await this.#json<unknown>('capabilities', { method: 'GET', signal: timeoutSignal(10_000) }))
  }

  /** 成员目录（登录态、租户内部）：只有搜索词、页码与上限进查询串，`limit` 锁在 1..50。
   *  返回的行只带 `tenantId`/`userId`/`displayName`/`username`；选好后仍然把 `tenantId` 交给
   *  既有的设备共享 ACL，用户名永远不会被当成租户值。 */
  async memberDirectory(input: { q?: string; limit?: number; offset?: number } = {}): Promise<MemberDirectoryPage> {
    const query = new URLSearchParams()
    // Host 自己的契约：q 去空白、最多 64 字且编码值不超 256 字节；limit 默认 20、硬上限 50；
    // offset 从 0 起（省略就是第一页）。空搜索词不进查询串：Host 会把空值当一次拒绝。
    const term = directoryQueryTerm(input.q)
    if (term) query.set('q', term)
    query.set('limit', String(Math.min(50, Math.max(1, Number.isSafeInteger(input.limit) ? input.limit! : 20))))
    if (Number.isSafeInteger(input.offset) && (input.offset ?? 0) > 0) query.set('offset', String(input.offset))
    const body = await this.#json<unknown>(`members/directory?${query.toString()}`, { method: 'GET' })
    const page = readMemberDirectoryPage(body)
    if (page === null) throw new HttpRequestError(0, 'directory_unavailable', '成员目录的答复无效，没有显示任何默认值。')
    return page
  }

  /** Login devices registered in the Host's Web boundary. Only the Web adapter
   * supplies this provider; Desktop does not show the block. */
  readonly devices: PairedDevicesApi = {
    list: () => this.listDevices(),
    revoke: deviceId => this.revokeDevice(deviceId),
    currentDeviceId: () => this.currentDeviceId()
  }

  /** The login device the Host assigned to this session (`#confirmedDeviceId`, set
   * only by a Session reply); a stored id alone is never presented as current. */
  currentDeviceId(): string | null { return this.#token ? this.#confirmedDeviceId : null }

  async listDevices(): Promise<PairedDeviceList> {
    const body = await this.#pairedDevice<{ devices?: unknown }>('devices', 'GET')
    return { devices: Array.isArray(body.devices) ? body.devices.map(readPairedDevice).filter((device): device is PairedDeviceRecord => device !== null) : [] }
  }

  async revokeDevice(deviceId: string): Promise<PairedDeviceRevocation> {
    if (!validDeviceId(deviceId)) throw new HttpRequestError(400, 'invalid_device')
    const body = await this.#pairedDevice<{ deviceId?: unknown; revokedAt?: unknown }>(`devices/${encodeURIComponent(deviceId)}/revoke`, 'POST')
    const revokedAt = typeof body.revokedAt === 'number' && Number.isSafeInteger(body.revokedAt) && body.revokedAt >= 0
      ? body.revokedAt : typeof body.revokedAt === 'string' && Number.isSafeInteger(Date.parse(body.revokedAt)) ? Date.parse(body.revokedAt) : this.#now()
    return { deviceId: validDeviceId(body.deviceId) ? body.deviceId : deviceId, revokedAt }
  }

  async #pairedDevice<T>(path: string, method: 'GET' | 'POST'): Promise<T> {
    if (!path.startsWith('devices')) throw new HttpRequestError(400, 'devices_unavailable')
    if (!this.#token) throw new SessionRequired()
    // Device management is session metadata, not realtime collaboration input;
    // a reconnecting invalidation stream must not hold the settings list hostage.
    if (this.#localExpiry !== null && this.#localExpiry - this.#now() <= this.#renewalWindow) await this.renewIfNeeded()
    const signal = method === 'GET' ? anySignal([this.#lifetime.signal, timeoutSignal(10_000)]) : this.#lifetime.signal
    let response: Response
    try {
      response = await withAbort(this.#fetch(`${this.origin}/api/v1/${path}`, {
        method, credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: { Accept: 'application/json', ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}), Authorization: `Bearer ${this.#token}` },
        signal
      }), signal)
    } catch (error) {
      if (error instanceof DOMException && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw error
      throw new HttpRequestError(0, 'devices_unavailable')
    }
    const payload = await withAbort(response.json().catch(() => ({})), signal) as { error?: { code?: string; message?: string } }
    if (response.status === 401) {
      if (payload.error?.code === 'device_revoked') await this.#forgetDevice()
      throwIfAborted(signal)
      await this.#forgetAuthentication(); throw new SessionRequired()
    }
    if (!response.ok) throw new HttpRequestError(response.status, payload.error?.code ?? 'devices_unavailable', payload.error?.message || sessionStorageMessage(payload))
    return payload as T
  }

  // ---------------------------------------------------------------------------
  // 账号与实例管理（`/api/v1/auth/*`、`/api/v1/admin/*`）
  //
  // 与 `devices` 同一条纪律：Bearer 只在 Authorization 头，Cookie 只在 OAuth start
  // （`credentials:'same-origin'`）上出现。一次性材料（邀请 token、下载地址、密码）只在
  // 返回值里走一遭：不缓存、不进 URL、不写日志。
  // ---------------------------------------------------------------------------

  /** 登录页的公开登录能力（无 Bearer）。读不全就抛错，不拿默认值冒充 Host 的答复。 */
  async authStatus(): Promise<WebAuthStatus> {
    const signal = anySignal([this.#lifetime.signal, timeoutSignal(10_000)])
    let response: Response
    try {
      response = await withAbort(this.#fetch(`${this.origin}/api/v1/auth/status`, {
        method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: { Accept: 'application/json' }, signal
      }), signal)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw new HttpRequestError(0, 'auth_status_unavailable', '读取登录方式失败，请检查网络后重试。')
    }
    const payload = await withAbort(response.json().catch(() => ({})), signal) as { error?: { code?: string; message?: string } }
    if (!response.ok) throw new HttpRequestError(response.status, payload.error?.code ?? 'auth_status_unavailable', payload.error?.message)
    const status = readAuthStatus(payload)
    if (!status) throw new HttpRequestError(0, 'auth_status_invalid', '登录方式响应无效，请确认服务版本。')
    return status
  }

  /** Recovery is public even in an authenticated tab; never attach stale credentials. */
  async #authMailPost(path: string, input: Record<string, string>): Promise<Record<string, unknown>> {
    let response: Response
    try {
      response = await this.#fetch(`${this.origin}/api/v1/${path}`, {
        method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(input), signal: timeoutSignal(15_000)
      })
    } catch (error) {
      if (error instanceof DOMException) throw error
      throw new HttpRequestError(0, 'auth_mail_connection')
    }
    const payload = await response.json().catch(() => ({})) as Record<string, unknown> & { error?: { code?: string } }
    if (!response.ok) throw new HttpRequestError(response.status, payload.error?.code ?? 'auth_mail_failed')
    return payload
  }

  async requestPasswordReset(email: string): Promise<void> {
    const body = await this.#authMailPost('auth/password/request', { email })
    if (body.status !== 'accepted' || body.delivery !== 'unconfirmed') throw new HttpRequestError(0, 'auth_mail_invalid')
  }

  async resetPassword(token: string, password: string): Promise<void> {
    const body = await this.#authMailPost('auth/password/reset', { token, password })
    if (body.status !== 'reset') throw new HttpRequestError(0, 'auth_mail_invalid')
    // All server sessions are already revoked. Do not call logout or let stale local cleanup
    // turn a completed reset into an apparent failure.
    // A failed restore cleared the live token, not its durable copy. Remove only
    // that attempted identity; AuthStorage.remove preserves a newer other-tab login.
    try { await this.#forgetAuthentication(this.#token ?? this.#attemptedRestoreToken) } catch { /* clear() already ran; no server logout */ }
  }

  async verifyEmail(token: string): Promise<void> {
    const body = await this.#authMailPost('auth/email/verify', { token })
    if (body.status !== 'verified') throw new HttpRequestError(0, 'auth_mail_invalid')
  }

  async resendEmailVerification(): Promise<'sent' | 'unavailable' | 'not_applicable' | 'throttled'> {
    const body = await this.#accountJson<{ status?: unknown }>('auth/me/email/verification', 'POST', {})
    if (body.status !== 'sent' && body.status !== 'unavailable' && body.status !== 'not_applicable' && body.status !== 'throttled') throw new HttpRequestError(0, 'auth_mail_invalid')
    return body.status
  }

  async adminMailConfig(): Promise<AdminMailConfig> {
    return this.#accountJson<AdminMailConfig>('admin/mail/config', 'GET')
  }

  async saveAdminMailConfig(input: AdminMailConfigInput): Promise<AdminMailConfig> {
    return this.#accountJson<AdminMailConfig>('admin/mail/config', 'PATCH', input)
  }

  async testMail(email: string): Promise<void> {
    const response = await this.#accountResponse('admin/mail/test', 'POST', { email }, 25_000)
    const body = await response.json().catch(() => ({})) as { status?: unknown }
    if (body.status !== 'accepted') throw new HttpRequestError(0, 'auth_mail_invalid')
  }

  /** 账号密码登录：Host 只回一次性 ticket，随后走既有 login-ticket 换会话。
   *  界面口径的 `account` 在传输处映成 Host `PasswordLogin` 的 `identifier`，只送这两个字段。 */
  async loginWithPassword(input: { account: string; password: string }): Promise<void> {
    await this.loginTicket(await this.#publicTicket('auth/login', { identifier: input.account, password: input.password }))
  }

  /** 邀请注册：同一张 ticket 通道；邀请 token 与密码只在这一个请求体里出现。
   *  传输处映成 Host `InviteRedeem` 的四个字段；显示名不设输入框，缺省取账号名
   *  并去掉邮箱后缀（`defaultDisplayName`），多余字段 Host 一律按非法输入拒绝。 */
  async redeemInvite(input: { inviteToken: string; account: string; password: string }): Promise<void> {
    await this.loginTicket(await this.#publicTicket('auth/invite/redeem', {
      token: input.inviteToken, displayName: defaultDisplayName(input.account),
      identifier: input.account, password: input.password
    }))
  }

  /** 第三方登录：整页跳转由 Host 的 `redirectUrl` 决定，本页不拼 provider 地址。
   *  只有这一步带同源 Cookie；`bindSelf` 额外带本次会话的 Bearer（未登录就明说）。 */
  async startOAuth(provider: 'github' | 'google', intent: WebOAuthIntent, options: { bootstrapCode?: string; inviteToken?: string } = {}): Promise<void> {
    if (intent === 'bindSelf' && !this.#token) throw new SessionRequired()
    const headers: Record<string, string> = { Accept: 'application/json', 'Content-Type': 'application/json' }
    if (this.#token && intent === 'bindSelf') headers.Authorization = `Bearer ${this.#token}`
    let response: Response
    try {
      response = await this.#fetch(`${this.origin}/api/v1/auth/oauth/${provider}/start`, {
        method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store', headers,
        body: JSON.stringify({ intent: intent === 'redeemInvite' ? 'invite' : intent, ...(options.bootstrapCode ? { bootstrapCode: options.bootstrapCode } : {}), ...(options.inviteToken ? { inviteToken: options.inviteToken } : {}) }),
        signal: anySignal([this.#lifetime.signal, timeoutSignal(15_000)])
      })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw new HttpRequestError(0, 'oauth_unavailable', '第三方登录没有开始，请检查网络后重试。')
    }
    const payload = await response.json().catch(() => ({})) as { redirectUrl?: unknown; error?: { code?: string; message?: string } }
    if (!response.ok) throw new HttpRequestError(response.status, payload.error?.code ?? 'oauth_unavailable', payload.error?.message)
    const redirectUrl = typeof payload.redirectUrl === 'string' ? payload.redirectUrl.trim() : ''
    let target: URL
    try { target = new URL(redirectUrl) } catch { throw new HttpRequestError(0, 'oauth_redirect_invalid', '第三方登录地址无效，请重试。') }
    // 只接受明确的 http(s) 绝对地址，且不得自带账号密码；不向跳转目标附加任何东西。
    if (!/^https?:$/.test(target.protocol) || target.username || target.password || target.href.length > 4096) throw new HttpRequestError(0, 'oauth_redirect_invalid', '第三方登录地址无效，请重试。')
    window.location.assign(target.href)
  }

  /** 当前登录者 + 登录方式 + 本机设备。`me` 的答复是 Owner 标记的唯一来源。 */
  async accountSnapshot(): Promise<AccountSnapshot> {
    const body = await this.#accountJson<Record<string, unknown>>('auth/me', 'GET')
    const user = readAccountUser(body?.user ?? body)
    if (!user) throw new HttpRequestError(0, 'account_invalid', '账号响应无效，请确认服务版本。')
    const credentials: AccountCredential[] = []
    if (Array.isArray(body.credentials)) for (const entry of body.credentials) {
      const credential = readAccountCredential(entry)
      if (credential) credentials.push(credential)
    }
    // Host 在 me 里给了设备就用它的；否则退回已有的登录设备路由。两处都没有就不画设备块。
    const declared = body.devices
    const rows = Array.isArray(declared) ? declared
      : declared && typeof declared === 'object' && Array.isArray((declared as { devices?: unknown }).devices) ? (declared as { devices: unknown[] }).devices
        : null
    let devices: AccountDevice[] | undefined
    if (rows) {
      devices = []
      for (const entry of rows) {
        const device = readAccountDevice(entry)
        if (device) devices.push(device)
      }
    } else {
      try {
        const current = this.currentDeviceId()
        devices = (await this.listDevices()).devices.map(device => ({
          deviceId: device.deviceId, label: device.label, pairedAt: device.pairedAt, lastUsedAt: device.lastUsedAt, revokedAt: device.revokedAt,
          ...(current !== null && device.deviceId === current ? { current: true } : {})
        }))
      } catch (error) {
        // A missing or slow optional device list must not discard the verified /auth/me identity.
        const unavailable = error instanceof HttpRequestError && (error.status === 404 || error.status === 405)
        if (!unavailable && !(error instanceof DOMException && error.name === 'TimeoutError')) throw error
      }
    }
    const rawEmail = body.emailVerification
    let emailVerification: AccountSnapshot['emailVerification']
    if (rawEmail !== undefined) {
      const row = rawEmail && typeof rawEmail === 'object' ? rawEmail as Record<string, unknown> : null
      if (!row || !(row.email === null || typeof row.email === 'string') || typeof row.verified !== 'boolean' || typeof row.available !== 'boolean') throw new HttpRequestError(0, 'account_invalid')
      emailVerification = { email: row.email as string | null, verified: row.verified, available: row.available }
    }
    return { user, credentials, ...(devices ? { devices } : {}), ...(emailVerification ? { emailVerification } : {}) }
  }

  /** 解绑第三方登录方式：服务按凭据 id 删（`DELETE /auth/me/credentials/{credential_id}`），不再按 kind 拼路径。
   *  密码不在这里解绑（它是这个实例的本地登录方式，界面也不给入口）。 */
  async unbindCredential(credentialId: string): Promise<void> {
    await this.#accountJson(`auth/me/credentials/${encodeURIComponent(credentialId)}`, 'DELETE')
  }

  /** 设置或修改密码：`POST /auth/me/password` 只收 `{identifier, password}`（`deny_unknown_fields`），
   *  旧密码不由这个接口校验——会话身份就是授权，所以不送 `currentPassword` 这类服务端不认的字段。 */
  async setAccountPassword(input: { identifier: string; password: string }): Promise<void> {
    await this.#accountJson('auth/me/password', 'POST', { identifier: input.identifier, password: input.password })
  }

  async adminSettings(): Promise<AdminSettings> {
    return readAdminSettings(await this.#accountJson('admin/settings', 'GET'))
  }

  async saveAdminSettings(input: { allowMemberLogin: boolean }): Promise<AdminSettings> {
    return readAdminSettings(await this.#accountJson('admin/settings', 'PATCH', { allowMemberLogin: input.allowMemberLogin }))
  }

  async adminInvites(): Promise<AdminInvite[]> {
    const body = await this.#accountJson<{ invites?: unknown }>('admin/invites', 'GET')
    const invites: AdminInvite[] = []
    if (Array.isArray(body.invites)) for (const entry of body.invites) {
      const invite = readAdminInvite(entry)
      if (invite) invites.push(invite)
    }
    return invites
  }

  async adminCreateInvite(input: AdminInviteInput): Promise<AdminInviteCreation> {
    const { note, expiresInHours, allowedEmail, allowedGithubLogin } = input
    if (expiresInHours === null || !Number.isSafeInteger(expiresInHours) || expiresInHours < 1 || expiresInHours > 720) {
      throw new HttpRequestError(0, 'invite_ttl_required', '有效期请填 1 到 720 之间的整数小时。')
    }
    const body = await this.#accountJson<{ invite?: unknown; token?: unknown }>('admin/invites', 'POST', {
      note, ttlSecs: expiresInHours * 3600, allowedEmail, allowedGithubLogin
    })
    const invite = readAdminInvite(body.invite)
    const inviteToken = typeof body.token === 'string' ? body.token : ''
    // 半份回执（有邀请没 token，或有 token 没邀请）不算成功。
    if (!invite || !inviteToken) throw new HttpRequestError(0, 'invite_invalid', '服务没有交回完整的邀请，请重试。')
    return { invite, inviteToken }
  }

  async adminRevokeInvite(inviteId: string): Promise<void> {
    await this.#accountJson(`admin/invites/${encodeURIComponent(inviteId)}`, 'DELETE')
  }

  async adminUsers(): Promise<AdminUser[]> {
    const body = await this.#accountJson<{ users?: unknown }>('admin/users', 'GET')
    const users: AdminUser[] = []
    if (Array.isArray(body.users)) for (const entry of body.users) {
      const user = readAdminUser(entry)
      if (user) users.push(user)
    }
    return users
  }

  async adminAudit(): Promise<AdminAuditEntry[]> {
    const body = await this.#accountJson<{ audit?: unknown }>('admin/audit', 'GET')
    return readAdminAuditRows(body.audit)
  }

  async adminSetUserStatus(input: { userId: string; status: 'active' | 'disabled' }): Promise<AdminUser> {
    const body = await this.#accountJson<{ user?: unknown }>(`admin/users/${encodeURIComponent(input.userId)}/status`, 'POST', { status: input.status })
    const user = readAdminUser(body.user)
    if (!user) throw new HttpRequestError(0, 'admin_unavailable', '用户状态响应无效。')
    return user
  }

  /** 重置密码：管理员**提供**下一次登录用的密码（`identifier` 是该用户的登录名），
   *  Host 只回 credential 投影，不回任何可打印的临时密码。 */
  async adminResetPassword(input: { userId: string; identifier: string; nextPassword: string }): Promise<void> {
    await this.#accountJson(`admin/users/${encodeURIComponent(input.userId)}/reset-password`, 'POST', { identifier: input.identifier, password: input.nextPassword })
  }

  async adminDeleteUser(input: { userId: string; confirmUserId: string }): Promise<void> {
    await this.#accountJson(`admin/users/${encodeURIComponent(input.userId)}`, 'DELETE', { confirmUserId: input.confirmUserId })
  }

  /** 分享（线 S）：登录成员对自己空间内容的分享 CRUD；合同见 `_artifacts/wave3-s/s1-contract.md`。
   *  明文链接只在创建响应出现一次，列表与撤销都不回传 token。 */
  async listShares(): Promise<ShareRow[]> {
    const body = await this.#accountJson<{ shares?: unknown }>('shares', 'GET')
    return readShareRows(body.shares)
  }

  /** 成果分享：链接始终显示最新版（照 mikka artifact-share 的语义）。 */
  async createShare(source: ShareSource, expiresInDays: ShareExpiryDays): Promise<ShareCreation> {
    const body = await this.#accountJson<unknown>('shares', 'POST', { source, expiresInDays })
    return this.#requireShareCreation(body)
  }

  /** 副本分享：服务端冻结副本，链接固定为分享那一刻的内容（照 pibot 的校验值做法，由 S1 落地）。 */
  async createCopyShare(source: ShareSource, expiresInDays: ShareExpiryDays): Promise<ShareCreation> {
    const body = await this.#accountJson<unknown>('shares/copy', 'POST', { source, expiresInDays })
    return this.#requireShareCreation(body)
  }

  async revokeShare(id: string): Promise<void> {
    const body = await this.#accountJson<{ ok?: unknown }>(`shares/${encodeURIComponent(id)}`, 'DELETE')
    if (body.ok !== true) throw new HttpRequestError(0, 'share_revoke_unconfirmed', '停止分享的答复不完整，请重新检查。')
  }

  #requireShareCreation(body: unknown): ShareCreation {
    const creation = readShareCreation(body)
    if (creation === null) throw new HttpRequestError(0, 'share_invalid', '服务没有交回完整的分享链接，请重试。')
    return creation
  }

  async adminInspect(userId: string): Promise<AdminInspect> {
    return readAdminInspect(await this.#accountJson(`admin/users/${encodeURIComponent(userId)}/inspect`, 'GET'))
  }

  /** 原件/导出都经过认证 fetch，再变成只在本文档有效的 blob 地址：
   *  下载链接里永远没有 Bearer，也不把 Host 的一次性地址交给浏览器历史。 */
  async adminPrepareFile(input: { userId: string; path: string }): Promise<AdminDownloadTicket> {
    return await this.#blobTicket(`admin/users/${encodeURIComponent(input.userId)}/inspect/file?path=${encodeURIComponent(input.path)}`, 'attachment.bin', 60_000)
  }

  async adminPrepareExport(input: { userId: string; kind: AdminExportKind }): Promise<AdminDownloadTicket> {
    const suffix = input.kind === 'sqlite' ? '/export/sqlite' : '/export'
    return await this.#blobTicket(`admin/users/${encodeURIComponent(input.userId)}${suffix}`, `${input.userId}.export.json`, 300_000)
  }

  async prepareMyExport(): Promise<AdminDownloadTicket> {
    return await this.#blobTicket('auth/me/export', 'my-data.export.json.gz', 300_000)
  }

  /** 账号/管理台共用的一条通道。`credentials:'omit'` 与其余请求一致：OAuth start 是唯一例外。 */
  async #accountResponse(path: AccountApiPath, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown, timeout = 10_000): Promise<Response> {
    if (!this.#token) throw new SessionRequired()
    // 账号与管理台是会话元数据，不是实时协作输入：正在重连的失效流不该扣住它们。
    if (this.#localExpiry !== null && this.#localExpiry - this.#now() <= this.#renewalWindow) await this.renewIfNeeded()
    const signal = anySignal([this.#lifetime.signal, timeoutSignal(timeout)])
    let response: Response
    try {
      response = await withAbort(this.#fetch(`${this.origin}/api/v1/${path}`, {
        method, credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), Authorization: `Bearer ${this.#token}` },
        body: body === undefined ? undefined : JSON.stringify(body), signal
      }), signal)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw new HttpRequestError(0, 'account_unavailable', '服务连接已中断，请恢复连接后重试。')
    }
    if (response.status === 401) { await this.#forgetAuthentication(); throw new SessionRequired() }
    if (!response.ok) {
      const payload = await response.json().catch(() => ({})) as { error?: { code?: string; message?: string } }
      throw new HttpRequestError(response.status, payload.error?.code ?? 'account_unavailable', payload.error?.message || sessionStorageMessage(payload))
    }
    return response
  }

  async #accountJson<T>(path: AccountApiPath, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown): Promise<T> {
    const response = await this.#accountResponse(path, method, body)
    return await response.json().catch(() => ({})) as T
  }

  /** 把认证 fetch 的字节变成一个只在本文档有效的下载地址；到期即回收，与界面上的有效期一致。 */
  async #blobTicket(path: `admin/${string}` | 'auth/me/export', fallbackName: string, lifetime: number): Promise<AdminDownloadTicket> {
    const generation = this.#generation
    const response = await this.#accountResponse(path, 'GET', undefined, Math.max(lifetime, 10_000))
    const blob = await this.#readResponse(() => response.blob(), generation, null, false)
    if (generation !== this.#generation) throw new DOMException('Connection replaced', 'AbortError')
    const url = URL.createObjectURL(blob)
    setTimeout(() => URL.revokeObjectURL(url), lifetime)
    const name = responseFileName(response)
    return { url, filename: name === 'attachment' ? fallbackName : name, expiresAt: this.#now() + lifetime }
  }

  /** 登录/注册的票据通道：无 Bearer、无 Cookie，只收一张一次性 ticket。 */
  async #publicTicket(path: 'auth/login' | 'auth/invite/redeem', body: unknown): Promise<string> {
    const signal = anySignal([this.#lifetime.signal, timeoutSignal(20_000)])
    let response: Response
    try {
      response = await withAbort(this.#fetch(`${this.origin}/api/v1/${path}`, {
        method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal
      }), signal)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw new HttpRequestError(0, 'login_unavailable', '暂时无法连接，请检查网络后重试。')
    }
    const payload = await withAbort(response.json().catch(() => ({})), signal) as { ticket?: unknown; error?: { code?: string; message?: string } }
    if (!response.ok) {
      const code = payload.error?.code ?? 'login_failed'
      const fallback = response.status === 429 ? '登录暂受限，请稍后再试。'
        : response.status >= 500 ? '服务暂不可用，请稍后重试。'
          : code === 'identity_invalid_credentials' ? '账号或密码不正确，请检查后重试，或点击“忘记密码？”重置。'
            : '账号、密码或邀请不可用，请检查后重试。'
      throw new HttpRequestError(response.status, code, payload.error?.message || fallback)
    }
    if (typeof payload.ticket !== 'string' || !/^[a-f0-9]{64}$/.test(payload.ticket)) throw new HttpRequestError(0, 'login_ticket_invalid', '服务没有交回可用的登录票据，请重试。')
    return payload.ticket
  }

  async workspaceFiles(body: { threadId?: string; missionId?: string; relative?: string; op?: 'list' | 'read' }): Promise<{
    ownerName?: string
    lastHeartbeat?: string | null
    online?: boolean
    entries?: { name: string; kind: 'file' | 'dir' }[]
    truncated?: boolean
    data?: string
    size?: number
  }> {
    return this.#node('nodes/workspaces/files', 'POST', body)
  }

  async nodeOutput(runId: string, from: number): Promise<NodeOutputPage> {
    return this.#node(`nodes/runs/${encodeURIComponent(runId)}/output/${from}`, 'GET')
  }

  async #node<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
    // Node-scoped routes only. `computer/shared-nodes` is the one route of the same
    // node family that is not spelled under `/nodes`: it lists the devices other
    // tenants shared with this one, so it shares this transport (same Bearer, same
    // failure codes, no connection flip) instead of borrowing the workbench helper.
    if (!path.startsWith('nodes') && path !== 'computer/shared-nodes') throw new HttpRequestError(400, 'nodes_unavailable')
    if (!this.#token) throw new SessionRequired()
    this.#assertConnected(true)
    if (this.#localExpiry !== null && this.#localExpiry - this.#now() <= this.#renewalWindow) await this.renewIfNeeded()
    let response: Response
    try {
      response = await this.#fetch(`${this.origin}/api/v1/${path}`, {
        method, credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: { Accept: 'application/json', ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}), Authorization: `Bearer ${this.#token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: this.#lifetime.signal
      })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw new HttpRequestError(0, 'nodes_unavailable')
    }
    if (response.status === 401) { await this.#forgetAuthentication(); throw new SessionRequired() }
    const payload = await response.json().catch(() => ({})) as { error?: { code?: string; message?: string } }
    if (!response.ok) throw new HttpRequestError(response.status, payload.error?.code ?? 'nodes_unavailable', payload.error?.message || sessionStorageMessage(payload))
    return payload as T
  }

  /** Cloud people live only in the Host's web boundary (simulated tenancy). These
   * fixed routes share the ordinary Bearer session; the Host stays the sole authority.
   * The two Owner removals are `DELETE`s with no body; only the two writes carry JSON. */
  async #cloud<T>(path: CloudRoute, method: 'GET' | 'POST' | 'DELETE', body?: CloudRouteBody): Promise<T> {
    if (!this.#token) throw new SessionRequired()
    this.#assertConnected(true)
    if (this.#localExpiry !== null && this.#localExpiry - this.#now() <= this.#renewalWindow) await this.renewIfNeeded()
    let response: Response
    try {
      response = await this.#fetch(`${this.origin}/api/v1/${path}`, {
        method, credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), Authorization: `Bearer ${this.#token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: this.#lifetime.signal
      })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw new HttpRequestError(0, 'cloud_unavailable')
    }
    if (response.status === 401) { await this.#forgetAuthentication(); throw new SessionRequired() }
    const payload = await response.json().catch(() => ({})) as { error?: { code?: string; message?: string } }
    if (!response.ok) throw new HttpRequestError(response.status, payload.error?.code ?? 'cloud_unavailable', payload.error?.message || sessionStorageMessage(payload))
    return payload as T
  }

  async cloudUsers(): Promise<CloudUser[]> {
    const body = await this.#cloud<{ users?: unknown }>('cloud/users', 'GET')
    return Array.isArray(body.users) ? body.users.map(readCloudUser).filter((user): user is CloudUser => user !== null) : []
  }

  async cloudCampMembers(campId: string): Promise<string[]> {
    const body = await this.#cloud<{ memberUserIds?: unknown }>(`cloud/camp-members/${encodeURIComponent(campId)}`, 'GET')
    return Array.isArray(body.memberUserIds) ? body.memberUserIds.filter((id): id is string => typeof id === 'string') : []
  }

  async addCloudCampMember(campId: string, userId: string): Promise<string[]> {
    const body = await this.#cloud<{ memberUserIds?: unknown }>('cloud/camp-members', 'POST', { campId, userId })
    return Array.isArray(body.memberUserIds) ? body.memberUserIds.filter((id): id is string => typeof id === 'string') : []
  }

  /** Owner 把一个人移出这个群聊；成员关系只按 Host 回的列表显示，不在本地推演。 */
  async removeCloudCampMember(campId: string, userId: string): Promise<string[]> {
    const body = await this.#cloud<{ memberUserIds?: unknown }>(`cloud/camp-members/${encodeURIComponent(campId)}/${encodeURIComponent(userId)}`, 'DELETE')
    return Array.isArray(body.memberUserIds) ? body.memberUserIds.filter((id): id is string => typeof id === 'string') : []
  }

  /** Owner 新建云账号。Host 只在这一个响应里交回口令：本方法把它原样交出去，
   * 不存进任何本地状态、不写日志、也不拼进错误信息或重试请求。 */
  async createCloudUser(input: { userId: string; displayName: string }): Promise<CloudUserCreation> {
    const body = await this.#cloud<{ user?: unknown; token?: unknown }>('cloud/users', 'POST', { userId: input.userId, displayName: input.displayName })
    const user = readCloudUser(body.user)
    // 半份回执（有账号没口令，或有口令没账号）不算成功：宁可按失败重来，也不显示一个用不了的口令。
    if (!user || typeof body.token !== 'string' || body.token.length === 0) throw new HttpRequestError(0, 'invalid_cloud_user', '服务没有返回可用的新账号或口令，请重试。')
    return { user, token: body.token }
  }

  /** Owner 移除云账号；Host 的裁决与错误码原样交给调用方。 */
  async removeCloudUser(userId: string): Promise<void> {
    await this.#cloud<unknown>(`cloud/users/${encodeURIComponent(userId)}`, 'DELETE')
  }

  /** The Web ThreadClient adapter forwards request/onInvalidated, not raw events.
   *  Its workbench is passed through intact, so expose the preview port here too. */
  readonly workbench: HostWorkbench & WebWorkbenchExtras = {
    onEvent: listener => this.onEvent(listener),
    capabilities: () => this.capabilities(),
    memberDirectory: input => this.memberDirectory(input),
    setNativeDiscoveryHome: root => this.#workbenchJson('native-discovery/home', { root }),
    builtinComputer: {
      status: () => this.#json('computer/builtin/status', { method: 'GET', signal: timeoutSignal(10_000) }),
      start: () => this.#json('computer/builtin/start', { method: 'POST', signal: timeoutSignal(45_000) }),
      stop: () => this.#workbenchJson('computer/builtin/stop', {}),
      connect: async signal => {
        if (window.location.origin !== this.origin) throw new Error('Screen requires the same origin')
        const receipt = await this.#json<{ ticket: string; wsPath: string }>('computer/builtin/ticket', {
          method: 'POST', signal: anySignal([signal, timeoutSignal(10_000)])
        })
        throwIfAborted(signal)
        const path = '/api/v1/computer/builtin/vnc'
        if (receipt?.wsPath !== path || !/^[a-f0-9]{64}$/i.test(receipt.ticket)) throw new Error('Invalid screen ticket')
        const url = new URL(path, this.origin)
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
        url.searchParams.set('ticket', receipt.ticket)
        return new WebSocket(url)
      }
    },
    catalog: threadId => this.#workbenchJson<NativeCatalog>('native-discovery', threadId ? { threadId } : {}),
    preview: (sourceId, expectedDigest, threadId) => this.#workbenchJson<NativePreview>('native-discovery/preview', { sourceId, expectedDigest, ...(threadId ? { threadId } : {}) }),
    importMcp: (sourceId, expectedDigest, expectedConfigDigest, threadId) => this.#workbenchJson('native-discovery/import-mcp', { sourceId, expectedDigest, expectedConfigDigest, consent: true, ...(threadId ? { threadId } : {}) }),
    computerNodes: async () => { const list = await this.listNodes(); return list.nodes.map(node => ({ nodeId:node.nodeId, displayName:node.displayName, status:node.status, computerProtocolVersions:node.computer?.advertised === true && Number.isInteger(node.computer.version) ? [node.computer.version] : [], os:node.os })) },
    sharing: {
      sharedNodes: () => this.sharedComputerNodes(),
      list: nodeId => this.listNodeShares(nodeId),
      create: (nodeId, input) => this.createNodeShare(nodeId, input),
      revoke: (nodeId, grantId) => this.revokeNodeShare(nodeId, grantId)
    },
    remoteComputer: nodeId => this.#remoteComputer(nodeId),
    computer: {
      agents: {
        list: () => this.#workbenchJson('computer/agents/list', {}),
        grant: input => this.#workbenchJson('computer/agents/grant', { ...input, consent: true }),
        revoke: grantId => this.#workbenchJson('computer/agents/revoke', { grantId }),
        modeStatus: assistantId => this.#workbenchJson('computer/agents/mode/status', { assistantId }),
        setMode: (assistantId, mode) => this.#workbenchJson('computer/agents/mode', { assistantId, mode }),
        approvalsList: assistantId => this.#workbenchJson('computer/agents/approvals/list', assistantId ? { assistantId } : {}),
        decideApproval: (approvalId, decision, scope = 'once', digest) => this.#workbenchJson('computer/agents/approvals/decide', { approvalId, decision, scope, digest })
      },
      status: () => this.#workbenchJson('computer/status', {}),
      startView: deviceId => this.#workbenchJson('computer/view', { deviceId, consent: true }),
      frame: (viewId, signal) => this.#computerFrame(viewId, signal),
      acquire: (viewId, deviceId) => this.#workbenchJson('computer/control', { viewId, deviceId, consent: true, ttlSeconds: 30 }),
      heartbeat: identity => this.#workbenchJson('computer/control/heartbeat', { ...identity, consent: true }),
      release: identity => this.#workbenchJson('computer/control/release', identity),
      stop: viewId => this.#workbenchJson('computer/view/stop', { viewId }),
      input: (identity, seq, event) => this.#workbenchJson('computer/input', { ...identity, seq, event, consent: true })
    }
  }

  #remoteComputer(nodeId: string): ComputerPort {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(nodeId)) throw new Error('执行节点身份无效。')
    const base = `computer/nodes/${nodeId}` as const
    // Agent authorization for a paired node is its own Member-scoped family
    // (`…/nodes/{id}/agents/{grant,list,revoke,mode,mode/status}`): the same Host consent and
    // reviewed configuration digest as the Owner-only `computer/agents/*` routes, scoped to this
    // one machine. The grant also names the node in its body, because the Host resolves the
    // reviewed device from `nodeId` and the two must agree. The approval queue is not node-scoped
    // on the Host — it stays on the tenant route, which already filters by the caller's tenant.
    return {
      agents: {
        list: () => this.#workbenchJson(`${base}/agents/list`, {}),
        grant: input => this.#workbenchJson(`${base}/agents/grant`, { ...input, nodeId, consent: true }),
        revoke: grantId => this.#workbenchJson(`${base}/agents/revoke`, { grantId }),
        modeStatus: assistantId => this.#workbenchJson(`${base}/agents/mode/status`, { assistantId }),
        setMode: (assistantId, mode) => this.#workbenchJson(`${base}/agents/mode`, { assistantId, mode }),
        approvalsList: assistantId => this.#workbenchJson('computer/agents/approvals/list', assistantId ? { assistantId } : {}),
        decideApproval: (approvalId, decision, scope = 'once', digest) => this.#workbenchJson('computer/agents/approvals/decide', { approvalId, decision, scope, digest })
      },
      status: () => this.#workbenchJson(base, {}),
      startView: deviceId => this.#workbenchJson(`${base}/view`, { deviceId, consent:true }),
      frame: (viewId, signal) => this.#computerFrame(viewId,signal,`${base}/frame`),
      acquire: (viewId,deviceId) => this.#workbenchJson(`${base}/control`, { viewId,deviceId,consent:true,ttlSeconds:30 }),
      heartbeat: identity => this.#workbenchJson(`${base}/control/heartbeat`, { ...identity,consent:true }),
      release: identity => this.#workbenchJson(`${base}/control/release`,identity),
      stop: viewId => this.#workbenchJson(`${base}/view/stop`,{viewId}),
      input: (identity,seq,event) => this.#workbenchJson(`${base}/input`,{...identity,seq,event,consent:true})
    }
  }

  async #workbenchJson<T>(path: WorkbenchPath, body: unknown): Promise<T> {
    // Native discovery may inspect multiple bounded roots. Computer calls have a
    // shorter local helper deadline too; no request is allowed to hang forever.
    // `…/agents/*` reads and writes the Core MCP configuration, so both the Owner and the
    // node-scoped Member family get the long deadline.
    const timeout = path.startsWith('computer/agents/') || path.includes('/agents/') ? 45_000 : path.startsWith('native-discovery') ? 25_000 : 10_000
    return this.#json<T>(path, { method: 'POST', body: JSON.stringify(body), signal: timeoutSignal(timeout) })
  }

  async #computerFrame(viewId: string, signal?: AbortSignal, path: WorkbenchPath = 'computer/frame'): Promise<ComputerFrame> {
    const generation = this.#generation
    const timeout = timeoutSignal(10_000)
    const response = await this.#authorized(path, { method: 'POST', body: JSON.stringify({ viewId, consent: true }), signal: signal ? anySignal([signal, timeout]) : timeout })
    const size = Number(response.headers.get('Content-Length'))
    if (Number.isFinite(size) && size > 4 * 1024 * 1024) throw new Error('电脑画面超出允许大小。')
    if (!response.headers.get('Content-Type')?.startsWith('image/png')) throw new Error('主机返回的画面格式无效。')
    const blob = await this.#readResponse(() => response.blob(), generation, signal)
    if (generation !== this.#generation) throw new DOMException('Connection replaced', 'AbortError')
    const parts = (response.headers.get('x-loom-computer-bounds') ?? '').split(',').map(Number)
    const width = Number(response.headers.get('x-loom-computer-width'))
    const height = Number(response.headers.get('x-loom-computer-height'))
    const seq = Number(response.headers.get('x-loom-computer-frame-seq'))
    const capturedAt = Number(response.headers.get('x-loom-computer-captured-at'))
    if (blob.size === 0 || blob.size > 4 * 1024 * 1024 || parts.length !== 4 || !parts.every(Number.isSafeInteger)
      || parts[2]! <= 0 || parts[3]! <= 0 || ![width, height, seq, capturedAt].every(Number.isSafeInteger)
      || width <= 0 || height <= 0 || width > 4096 || height > 4096 || seq < 0) throw new Error('电脑画面元数据无效，未显示。')
    return { blob, bounds: { x: parts[0]!, y: parts[1]!, width: parts[2]!, height: parts[3]! }, width, height, seq, capturedAt }
  }

  async getWorkspaces(path?: string, offset = 0): Promise<WorkspaceListing> {
    return this.#json('workspaces', { method: 'POST', body: JSON.stringify({ path, offset }) })
  }

  async #json<T>(path: WorkbenchPath | MemberDirectoryPath | 'capabilities' | 'session' | 'session/renew' | 'channels' | 'updates' | 'workspaces' | 'uploads' | 'uploads/reconcile' | 'files' | 'downloads' | 'avatars', options: RequestInit = {}, recovery = false): Promise<T> {
    const generation = this.#generation
    // Keep the same session deadline through body parsing, even if WebKit ignores abort.
    const deadline = path === 'session' || path === 'session/renew' ? timeoutSignal(20_000) : undefined
    const response = await this.#authorized(path, options, recovery, deadline)
    const result = await this.#readResponse(() => deadline ? withAbort(response.json(), deadline) : response.json(), generation, options.signal, path !== 'session/renew') as T
    if (generation !== this.#generation) throw new DOMException('Connection replaced', 'AbortError')
    return result
  }

  #assertConnected(allowPending = false): void {
    if (this.#connection === 'offline' || !allowPending && this.#needsRecovery) throw new ConnectionUnavailable()
  }

  async #readResponse<T>(read: () => Promise<T>, generation: number, signal?: AbortSignal | null, reportFailure = true): Promise<T> {
    try { return await read() }
    catch (error) {
      // Use the caller's cancellation signal, not the combined request signal:
      // the internal recovery deadline still represents an unavailable connection.
      if (generation === this.#generation && !signal?.aborted && reportFailure) this.#setConnection('offline')
      throw error
    }
  }

  async #authorized(path: WorkbenchPath | MemberDirectoryPath | 'capabilities' | 'session' | 'session/renew' | 'channels' | 'updates' | 'request' | 'events' | 'logout' | 'workspaces' | 'uploads' | 'uploads/reconcile' | 'files' | 'files/bytes' | 'attachments' | 'downloads' | 'avatars', options: RequestInit = {}, recovery = false, deadline?: AbortSignal): Promise<Response> {
    if (!this.#token) throw new SessionRequired()
    const internal = recovery || ['session', 'session/renew', 'events', 'logout', 'uploads/reconcile'].includes(path)
    // Pending domain submissions block new commands/uploads at their admission
    // points. Once the service is reachable, background reads must still be able
    // to mount/refresh the page behind the interaction boundary.
    if (!internal) this.#assertConnected(true)
    const generation = this.#generation
    if (this.#localExpiry !== null && this.#localExpiry - this.#now() <= this.#renewalWindow && !['session', 'session/renew', 'logout'].includes(path)) await this.renewIfNeeded()
    if (this.#assertTab) await this.#assertTab()
    if (generation !== this.#generation) throw new DOMException('Connection replaced', 'AbortError')
    if (!internal) this.#assertConnected(true)
    const signals = [this.#lifetime.signal, ...(options.signal ? [options.signal] : [])]
    // Bound recovery, including reading the response body; leave ordinary long
    // Runtime operations and the streaming SSE body on their existing limits.
    if (internal && path !== 'events') signals.push(deadline ?? timeoutSignal(20_000))
    const signal = anySignal(signals)
    let response: Response
    try {
      const request = this.#fetch(`${this.origin}/api/v1/${path}`, {
        ...options, credentials: path === 'computer/builtin/ticket' ? 'same-origin' : 'omit', redirect: 'error', cache: 'no-store',
        headers: { ...Object.fromEntries(new Headers(options.headers)), ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), Authorization: `Bearer ${this.#token}` },
        signal
      })
      response = internal && path !== 'events' ? await withAbort(request, signal) : await request
    } catch (error) {
      if (generation === this.#generation && !options.signal?.aborted && path !== 'session/renew') this.#setConnection('offline')
      throw error
    }
    if (generation !== this.#generation) throw new DOMException('Connection replaced', 'AbortError')
    if (response.status === 401) {
      const body = await withAbort(response.clone().json().catch(() => ({})), signal)
      if (path === 'session' && body?.error?.code === 'editor_resume_denied') throw new EditorResumeDenied()
      if (body?.error?.code === 'device_revoked') await this.#forgetDevice()
      throwIfAborted(signal)
      await this.#forgetAuthentication(); throw new SessionRequired()
    }
    // A refused stream can still serve ordinary reads; its status and Retry-After belong to the subscriber.
    if (path === 'events') return response
    if (!response.ok) {
      const error = await this.#readResponse(() => withAbort(response.json().catch(error => {
        if (error instanceof SyntaxError) return {}
        throw error
      }), signal), generation, options.signal, path !== 'session/renew') as { error?: { code?: string; message?: string } }
      if (generation !== this.#generation) throw new DOMException('Connection replaced', 'AbortError')
      const code = error.error?.code ?? 'connection_unavailable'
      if (['connection_unavailable', 'core_unavailable', 'result_unavailable', 'upload_binding_unknown'].includes(code)) this.#setConnection('offline')
      throw new HttpRequestError(response.status, code, sessionStorageMessage(error))
    }
    return response
  }

  subscribe(invalidate: (change: ThreadReadInvalidation) => void, status: (state: ConnectionState) => void): () => void {
    const controller = new AbortController()
    const signal = anySignal([controller.signal, this.#lifetime.signal])
    let streamState: ConnectionState = 'connecting'
    const report = (): void => status(this.connectionState === 'live' ? streamState : this.connectionState)
    const unsubscribe = this.onConnectionChanged(report)
    report()
    const run = async (): Promise<void> => {
      let failures = 0
      while (!signal.aborted) {
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
        let requested: number | undefined
        const attempt = new AbortController()
        let woken = false
        const wakeActive = (): void => {
          if (this.#connection === 'offline' && !attempt.signal.aborted) {
            woken = true
            attempt.abort()
          }
        }
        this.#wakeReconnect = wakeActive
        try {
          // Starting another fetch neither proves availability nor invalidates
          // the successful login. Keep an existing offline gate until it opens.
          const lastEventId = this.#lastEventId
          const response = await this.#authorized('events', {
            signal: anySignal([signal, attempt.signal]),
            // The host compares the cursor's epoch before its sequence, so the
            // cursor travels unchanged; no cursor means a full snapshot.
            ...(lastEventId ? { headers: { 'Last-Event-ID': lastEventId } } : {})
          })
          if (signal.aborted || attempt.signal.aborted) {
            await response.body?.cancel()
            if (signal.aborted) return
            continue
          }
          if (!response.ok || !response.body) {
            const retry = response.ok || retryableLiveStatus(response.status)
            streamState = retry ? 'reconnecting' : 'offline'
            this.#setConnection('live')
            requested = retryAfterMs(response.headers.get('Retry-After'), this.#now())
            await response.body?.cancel().catch(() => undefined)
            if (!retry) return
          } else {
            reader = response.body.getReader()
            const decoder = new TextDecoder()
            const frames = new InvalidationDecoder()
            streamState = 'live'
            this.#setConnection('live')
            void this.reconcilePending()
            failures = 0
            for (;;) {
              const { value, done } = await reader.read()
              if (done || signal.aborted || attempt.signal.aborted) break
              if (this.#connection === 'offline') {
                this.#setConnection('live')
                void this.reconcilePending()
              }
              const changed = frames.push(decoder.decode(value, { stream: true }))
              for (const params of frames.takeFastloopDeltas()) {
                for (const listener of this.#eventListeners) {
                  try { listener({ method: 'muse.fastloop.delta', params }) }
                  catch { /* A preview consumer cannot interrupt cursor delivery. */ }
                }
              }
              if (changed) {
                // A frame that frames no cursor (resync, id-less invalidate) leaves
                // the resume point this connection already knows untouched.
                const cursor = frames.cursor()
                if (cursor) this.#lastEventId = cursor
                const changes = frames.takeChanges()
                invalidate({ resync: changes.some(change => change.resync), ...(changes.some(change => change.referencesChanged) ? { referencesChanged: true } : {}), ...(changes.some(change => change.notificationsChanged) ? { notificationsChanged: true } : {}), ...(changes.some(change => change.tasksChanged) ? { tasksChanged: true } : {}), ...(changes.some(change => change.teamsChanged) ? { teamsChanged: true } : {}), messages: changes.flatMap(change => change.messages ?? []) })
                void this.reconcilePending()
              }
            }
          }
        } catch (error) {
          if (signal.aborted) return
          if (error instanceof SessionRequired) { this.#setConnection('expired'); return }
        } finally {
          if (this.#wakeReconnect === wakeActive) this.#wakeReconnect = null
          // A clean EOF must also detach this attempt from the long-lived subscription.
          attempt.abort()
          await reader?.cancel().catch(() => undefined)
          reader?.releaseLock()
        }
        if (signal.aborted) return
        if (woken) { failures = 0; continue }
        streamState = 'reconnecting'
        report()
        if (signal.aborted) return
        const delay = liveRetryDelay(reader ? 0 : failures++, requested, Math.random())
        await new Promise<void>((resolve) => {
          // A displaced background tab must not keep evicting the tab in front.
          const hiddenPage = reader && typeof document !== 'undefined' && document.visibilityState === 'hidden' ? document : null
          let timer: ReturnType<typeof setTimeout> | undefined
          const visible = (): void => { if (hiddenPage?.visibilityState === 'visible') wake() }
          const wake = (): void => {
            hiddenPage?.removeEventListener('visibilitychange', visible)
            if (typeof window !== 'undefined') window.removeEventListener('online', wake)
            if (this.#wakeReconnect === wake) this.#wakeReconnect = null
            if (hiddenPage && timer === undefined && !signal.aborted) {
              timer = setTimeout(wake, delay)
              return
            }
            clearTimeout(timer); signal.removeEventListener('abort', wake)
            resolve()
          }
          if (hiddenPage) hiddenPage.addEventListener('visibilitychange', visible)
          else timer = setTimeout(wake, delay)
          signal.addEventListener('abort', wake, { once: true })
          // Foreground/online wakes may shorten local backoff, never a server's Retry-After.
          if (!requested) {
            this.#wakeReconnect = wake
            if (typeof window !== 'undefined') window.addEventListener('online', wake, { once: true })
          }
        })
      }
    }
    void run()
    return () => { unsubscribe(); controller.abort() }
  }
}

function responseFileName(response: Response): string {
  const name = /filename\*=UTF-8''([^;]+)/i.exec(response.headers.get('Content-Disposition') ?? '')?.[1]
  return name ? decodeURIComponent(name).replace(/[\\/\x00-\x1f\x7f]/g, '_') : 'attachment'
}
