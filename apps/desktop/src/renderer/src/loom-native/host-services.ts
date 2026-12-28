import type { NativeSource } from './native-source-presentation'
/** Authenticated Host capabilities, deliberately separate from Core domain RPC.
 * A desktop, local Web Host or paired cloud Host implements the same port. No
 * caller receives credentials, arbitrary filesystem access or a shell endpoint. */
export type NativeKind = 'skill' | 'mcp' | 'rule' | 'hook'
export type NativeRuntime = 'claude-code-cli' | 'codex-cli' | 'deepseek-harness' | 'pi'
export type NativeProgram = {
  kind: NativeRuntime; label: string; detected: boolean; evidence: string
  installationId?: string | null; executablePath?: string | null
  pathState?: string | null; enabled?: boolean | null
}
export type NativeCapability = {
  sourceId: string; kind: NativeKind; name: string; runtime: NativeRuntime
  sourceScope: 'user' | 'project'; sourcePath: string; digest: string
  compatibility?: string; aliasSource?: string; importable: boolean; import?: { status: 'importable' | 'not-importable'; operation?: string; reason?: string }
  masked?: { command?: string | null; argsCount?: number; envCount?: number; urlOrigin?: string | null }
  hook?: { event: string; commandDigest?: string; executed: false }
  truncated?: boolean
}
export type NativeCatalog = {
  protocolVersion: 1; programs: NativeProgram[]; items: NativeCapability[]
  sources?: NativeSource[]
  errors: { scope: string; runtime?: string; code: string; detail?: string }[]
  truncated: { limitHit: boolean; visited: number; visitedItems: number; depth: number }
  home?: { root: string; admitted: boolean }
}
export type NativePreview = {
  protocolVersion: 1; sourceId: string; digest: string; kind: NativeKind; available: boolean
  content?: { format: 'markdown' | 'json'; text: string }; truncated: boolean
  reason?: { code: string; message: string }
}
export type ScreenBounds = { x: number; y: number; width: number; height: number }
export type ComputerDevice = { deviceId: string; platform: string; bounds: ScreenBounds }
export type ComputerView = ComputerDevice & { viewId: string; expiresAt: number; serverTime: number }
export type ComputerControl = { controlId: string; viewId: string; generation: number; expiresAt: number; totalDeadline: number; seq?: number; serverTime?: number }
export type ComputerStatus = {
  nodeId?: string | null
  configured: boolean; ready: boolean; reason: string | null; device: ComputerDevice | null
  view: Pick<ComputerView, 'viewId' | 'bounds' | 'expiresAt'> | null
  control: ComputerControl | null; serverTime: number
  limits: { maxTextCodepoints: number; minFrameIntervalMs: number; controlTotalSeconds: number; inputIdleSeconds: number }
}
export type ComputerEvent =
  | { kind: 'pointer'; action: 'click' | 'move'; x: number; y: number; button?: 'left' | 'right' | 'middle' }
  /** `delta` counts wheel detents (one scroll notch), never pixels: the Host backend is
   * the only place that turns a detent into platform units (Windows `WHEEL_DELTA` = 120,
   * X11 one button-4/5 click), so a caller must not pre-scale it. */
  | { kind: 'wheel'; x: number; y: number; delta: number }
  | { kind: 'key'; key: string }
  | { kind: 'text'; text: string }
export type ComputerFrame = { blob: Blob; bounds: ScreenBounds; width: number; height: number; seq: number; capturedAt: number }
export type ComputerLeaseIdentity = { viewId: string; controlId: string; generation: number }
export type ComputerAgentGrant = {
  grantId: string; assistantId: string; deviceId: string; scope: 'view' | 'control'
  /** The paired node that owns `deviceId`, or null when the grant covers this computer. */
  nodeId?: string | null
  serverId: string | null; expiresAt: number; validForSeconds: number
  state: 'active' | 'expired' | 'revoked' | 'owner_session_closed'
}
export type ComputerAgentGrants = {
  grants: ComputerAgentGrant[]
  limits: { configured: boolean; reason: string | null; maxGrants: number; maxGrantSeconds: number; runtimes: string[]; piEnabled: boolean }
}
export type ComputerAgentMode = 'ask' | 'full'
export type ComputerAgentApproval = {
  nodeId?: string | null
  approvalId: string; assistantId: string; grantId: string; runId?: string | null
  digest: string; tool: string; summary: string; step?: string | null
  x?: number | null; y?: number | null; rect?: { x: number; y: number; w: number; h: number } | null
  createdAt: number; expiresAt: number
  status: 'pending' | 'approved' | 'denied' | 'expired'
}
export interface ComputerAgentPort {
  list(): Promise<ComputerAgentGrants>
  grant(input: { assistantId: string; deviceId: string; scope: 'view' | 'control'; expectedConfigDigest: string; ttlSeconds: number; nodeId?: string }): Promise<ComputerAgentGrant>
  revoke(grantId: string): Promise<{ revoked: boolean; grantId: string }>
  modeStatus?(assistantId: string): Promise<{ assistantId: string; mode: ComputerAgentMode }>
  setMode?(assistantId: string, mode: ComputerAgentMode): Promise<{ assistantId: string; mode: ComputerAgentMode }>
  approvalsList?(assistantId?: string): Promise<{ items: ComputerAgentApproval[] }>
  decideApproval?(approvalId: string, decision: 'approve' | 'deny', scope?: 'once' | 'run', digest?: string): Promise<{ approvalId: string; status: 'approved' | 'denied' }>
}
export interface ComputerPort {
  agents?: ComputerAgentPort
  status(): Promise<ComputerStatus>
  startView(deviceId: string): Promise<ComputerView>
  frame(viewId: string, signal?: AbortSignal): Promise<ComputerFrame>
  acquire(viewId: string, deviceId: string): Promise<ComputerControl>
  heartbeat(identity: ComputerLeaseIdentity): Promise<ComputerControl>
  release(identity: ComputerLeaseIdentity): Promise<unknown>
  stop(viewId: string): Promise<unknown>
  input(identity: ComputerLeaseIdentity, seq: number, event: ComputerEvent): Promise<{ applied: boolean; seq: number; generation: number }>
}
/** The three device-sharing scopes are independent: a tenant allowed to look at a
 * screen is not thereby allowed to drive it, and driving it grants no assistant
 * tools. The Host stays the authority — this list only names what a caller may ask for. */
export type ComputerShareScope = 'computer.view' | 'computer.control' | 'computer.agent_control'
export const COMPUTER_SHARE_SCOPES: readonly ComputerShareScope[] = ['computer.view', 'computer.control', 'computer.agent_control']
/** One sharing grant of one paired device, exactly the fields the Host returns.
 *  Owner and grantee are tenant labels, never people or tokens: the Owner window is
 *  the literal `auth::CLOUD_OWNER_ID`, so every identity field is a plain string. */
export type ComputerShareGrant = {
  grantId: string; nodeId: string; ownerTenantId: string; granteeTenantId: string
  scopes: ComputerShareScope[]; expiresAt: number | null; revokedAt: number | null
  revision: number; grantedBy: string; createdAt: number
}
/** One audit row of a device share; every field is required and `timestamp` is epoch ms. */
export type ComputerShareAudit = {
  timestamp: number; action: string; grantId: string; revision: number; result: string
  actorTenantId: string; deviceOwnerTenantId: string; nodeId: string
}
export type ComputerShareListing = { shares: ComputerShareGrant[]; audit: ComputerShareAudit[] }
/** A row of `GET /api/v1/computer/shared-nodes`: the paired-device row plus who owns
 *  it and what this tenant may do with it. Own devices keep their own list. */
export type ComputerSharedNode = {
  nodeId: string; displayName: string; status: string; os: string | null
  computerProtocolVersions: number[]; shared: true; ownerTenantId: string; scopes: ComputerShareScope[]
}
/** What a caller may ask for: the grantee is always a tenant window, never a person or a token. */
export type ComputerShareCreation = { granteeTenantId: string; scopes: ComputerShareScope[]; expiresAt?: number | null }
export interface ComputerSharingPort {
  /** Devices another tenant shared with this one. */
  sharedNodes(): Promise<ComputerSharedNode[]>
  list(nodeId: string): Promise<ComputerShareListing>
  create(nodeId: string, input: ComputerShareCreation): Promise<ComputerShareGrant>
  revoke(nodeId: string, grantId: string): Promise<ComputerShareGrant>
}
export type BuiltinComputerStatus = {
  available: boolean; running: boolean; state: 'stopped' | 'starting' | 'running' | 'unavailable'
  reason: string | null; display: string; resolution: { width: number; height: number }
  startedAt: number | null; lastActivityAt: number | null; idleTimeoutSeconds: number; canControl: boolean
}
export interface BuiltinComputerPort {
  status(): Promise<BuiltinComputerStatus>
  start(): Promise<BuiltinComputerStatus>
  stop(): Promise<BuiltinComputerStatus>
  /** Mint a fresh, session-bound ticket for this socket only. Never persist its URL. */
  connect(signal: AbortSignal): Promise<WebSocket>
}
export interface HostWorkbench {
  builtinComputer?: BuiltinComputerPort
  setNativeDiscoveryHome?(root: string | null): Promise<{ root: string | null; mode: 'auto' | 'custom'; admitted: boolean }>
  catalog(threadId?: string): Promise<NativeCatalog>
  preview(sourceId: string, expectedDigest: string, threadId?: string): Promise<NativePreview>
  importMcp(sourceId: string, expectedDigest: string, expectedConfigDigest: string, threadId?: string): Promise<{ status: string; serverId?: string | null; name?: string; enabled?: boolean; assignedAgentIds?: string[] }>
  computer: ComputerPort
  remoteComputer?(nodeId: string): ComputerPort
  computerNodes?(): Promise<{ nodeId: string; displayName: string; status: string; computerProtocolVersions: number[]; os: string | null }[]>
  /** Tenant device sharing. Optional exactly like the other adapters: a Host that
   *  publishes no sharing route simply has no sharing surface, never an empty one. */
  sharing?: ComputerSharingPort
}

export function hostFeatureError(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
  const messages: Record<string, string> = {
    computer_agent_unsupported: '当前主机还没有启用助手电脑工具。',
    computer_agent_runtime_unsupported: '这个助手的 AI 引擎暂不支持电脑操作，请选择已支持的 AI 引擎。',
    computer_agent_target_unsupported: '助手目前不在这台主机执行，不能授予这台电脑的控制。',
    computer_agent_digest_mismatch: '工具配置已经变化，请重新检查后授权。',
    computer_agent_grant_conflict: '已有同范围授权，请查看并先撤销旧授权。',
    computer_agent_control_held: '电脑正在由另一个会话控制，请先归还控制。',
    computer_agent_cleanup_unconfirmed: '输入已被撤销，但工具清理尚未确认，请检查连接后刷新。',
    computer_unsupported: '这台主机尚未启用电脑服务。',
    computer_helper_not_configured: '这台主机尚未配置电脑服务。',
    computer_backend_unavailable: '这台主机没有可访问的图形桌面。',
    computer_encoder_unavailable: '电脑服务的画面编码组件不可用。',
    computer_session_locked: '这台主机的桌面已锁定，请先在主机解锁。',
    computer_control_held: '已有另一个会话在控制这台电脑，请先归还控制。',
    computer_lease_expired: '控制授权已到期，已停止发送输入。',
    computer_view_unknown: '画面会话已失效，请重新连接。',
    computer_view_expired: '查看授权已到期，请重新连接。',
    computer_input_stale: '控制身份已变更，旧输入已丢弃。',
    computer_input_out_of_order: '重复或过期输入已被拒绝。',
    computer_input_invalid: '这次输入不受支持；请使用普通文字或下方的按键。',
    computer_busy: '电脑服务正在处理另一个请求，请稍后重试。',
    computer_timeout: '电脑响应超时，不能确定输入结果，控制已停止。',
    computer_input_failed: '主机未确认输入结果，控制已停止，未自动重放。',
    computer_input_unknown: '主机未确认输入结果，控制已撤销，没有自动重放。',
    computer_unavailable: '电脑服务暂时不可用；输入已停止。',
    discovery_home_required: '还没选择要读取的本机文件夹。请到设置里选择一个。',
    discovery_home_invalid: '这个本机文件夹读不到。请到设置里换一个。',
    share_invalid: '这次共享操作的答复无效，没有显示任何默认值。',
    session_required: '连接已失效，请重新登录。'
  }
  return Object.hasOwn(messages, code) ? messages[code] : (error instanceof Error ? error.message : '主机请求未完成，请检查连接。')
}

/** Map inside the actual painted image, not a letterboxed parent rectangle. */
export function screenPoint(rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>, bounds: ScreenBounds, clientX: number, clientY: number): { x: number; y: number } | null {
  if (rect.width <= 0 || rect.height <= 0 || bounds.width <= 0 || bounds.height <= 0) return null
  const x = (clientX - rect.left) / rect.width
  const y = (clientY - rect.top) / rect.height
  if (x < 0 || y < 0 || x >= 1 || y >= 1) return null
  return { x: bounds.x + Math.min(bounds.width - 1, Math.floor(x * bounds.width)), y: bounds.y + Math.min(bounds.height - 1, Math.floor(y * bounds.height)) }
}

/** The wheel detents one browser wheel event carries: always a bounded integer.
 *
 * A `WheelEvent.deltaY` magnitude is a scroll distance in pixels, so it differs per
 * device and per OS; the wire contract only promises notches. One browser event is one
 * notch here (`deltaY > 0` = scroll down = `-1`), and `0` means this event carries no
 * vertical scroll at all and must not be sent. */
export function wheelDetent(deltaY: number): -1 | 0 | 1 {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0
  return deltaY > 0 ? -1 : 1
}

/** What the page may offer for one device. An own device (no `scopes`) keeps every
 * capability; a shared device gets exactly the scopes the Host issued. The three
 * scopes never imply one another: `computer.agent_control` alone opens neither the
 * screen nor the human controls, and `computer.control` hands no tools to a model.
 * The Host still intersects these with its own rules — this is a display gate only. */
export type ComputerShareAccess = { view: boolean; control: boolean; agent: boolean; readOnly: boolean }

export function computerShareAccess(scopes: readonly ComputerShareScope[] | undefined): ComputerShareAccess {
  const granted = (scope: ComputerShareScope): boolean => scopes === undefined || scopes.includes(scope)
  const control = granted('computer.control')
  return { view: granted('computer.view'), control, agent: granted('computer.agent_control'), readOnly: !control }
}

function shareScope(value: unknown): ComputerShareScope | null {
  return COMPUTER_SHARE_SCOPES.find(scope => scope === value) ?? null
}

/** Only the three contract scopes, each at most once; anything else is dropped rather
 *  than shown as a capability. */
export function readComputerShareScopes(value: unknown): ComputerShareScope[] {
  if (!Array.isArray(value)) return []
  const scopes: ComputerShareScope[] = []
  for (const entry of value) {
    const scope = shareScope(entry)
    if (scope !== null && !scopes.includes(scope)) scopes.push(scope)
  }
  return scopes
}

function epochMs(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function nonEmptyText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** One grant row: every contract field is required, identity fields are tenant strings
 *  (the Owner window is `auth::CLOUD_OWNER_ID`), and times are epoch ms. A row that
 *  misses a field or carries an unusable time is dropped, never drawn with a guess. */
export function readComputerShareGrant(value: unknown): ComputerShareGrant | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const grantId = nonEmptyText(row.grantId)
  const nodeId = nonEmptyText(row.nodeId)
  const ownerTenantId = nonEmptyText(row.ownerTenantId)
  const granteeTenantId = nonEmptyText(row.granteeTenantId)
  const grantedBy = nonEmptyText(row.grantedBy)
  const revision = epochMs(row.revision)
  const createdAt = epochMs(row.createdAt)
  const expiresAt = row.expiresAt === null || row.expiresAt === undefined ? null : epochMs(row.expiresAt)
  const revokedAt = row.revokedAt === null || row.revokedAt === undefined ? null : epochMs(row.revokedAt)
  if (grantId === null || nodeId === null || ownerTenantId === null || granteeTenantId === null || grantedBy === null) return null
  if (revision === null || createdAt === null) return null
  if (expiresAt === null && row.expiresAt !== null && row.expiresAt !== undefined) return null
  if (revokedAt === null && row.revokedAt !== null && row.revokedAt !== undefined) return null
  return {
    grantId, nodeId, ownerTenantId, granteeTenantId, scopes: readComputerShareScopes(row.scopes),
    expiresAt, revokedAt, revision, grantedBy, createdAt
  }
}

/** One audit row: all eight contract fields are required and `timestamp` is epoch ms. */
export function readComputerShareAudit(value: unknown): ComputerShareAudit | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const timestamp = epochMs(row.timestamp)
  const revision = epochMs(row.revision)
  const action = nonEmptyText(row.action)
  const grantId = nonEmptyText(row.grantId)
  const result = nonEmptyText(row.result)
  const actorTenantId = nonEmptyText(row.actorTenantId)
  const deviceOwnerTenantId = nonEmptyText(row.deviceOwnerTenantId)
  const nodeId = nonEmptyText(row.nodeId)
  if (timestamp === null || revision === null || action === null || grantId === null || result === null) return null
  if (actorTenantId === null || deviceOwnerTenantId === null || nodeId === null) return null
  return { timestamp, action, grantId, revision, result, actorTenantId, deviceOwnerTenantId, nodeId }
}

export function readComputerShareGrants(value: unknown): ComputerShareGrant[] {
  if (!Array.isArray(value)) return []
  return value.map(readComputerShareGrant).filter((grant): grant is ComputerShareGrant => grant !== null)
}

export function readComputerShareAudits(value: unknown): ComputerShareAudit[] {
  if (!Array.isArray(value)) return []
  return value.map(readComputerShareAudit).filter((row): row is ComputerShareAudit => row !== null)
}

/** `GET /api/v1/nodes/{node_id}/shares` → `{shares, audit}`. Both arrays are part of the
 *  contract, so a missing or non-array field is `null` (one unreadable answer) instead of
 *  two silently empty lists. A single malformed row is still dropped, never guessed. */
export function readComputerShareListing(value: unknown): ComputerShareListing | null {
  if (!value || typeof value !== 'object') return null
  const body = value as { shares?: unknown; audit?: unknown }
  if (!Array.isArray(body.shares) || !Array.isArray(body.audit)) return null
  return { shares: readComputerShareGrants(body.shares), audit: readComputerShareAudits(body.audit) }
}

/** `GET /api/v1/computer/shared-nodes` → `{nodes: shared node records[]}`: the pairing row
 *  plus `shared`, `ownerTenantId` and the scopes this tenant actually holds. A body without
 *  a `nodes` array is `null`, so a caller can never `.find/.map` an envelope by mistake. */
export function readComputerSharedNodes(value: unknown): ComputerSharedNode[] | null {
  if (!value || typeof value !== 'object') return null
  const rows = (value as { nodes?: unknown }).nodes
  if (!Array.isArray(rows)) return null
  const nodes: ComputerSharedNode[] = []
  for (const entry of rows) {
    if (!entry || typeof entry !== 'object') continue
    const row = entry as Record<string, unknown>
    const nodeId = nonEmptyText(row.nodeId)
    if (nodeId === null) continue
    const computer = row.computer && typeof row.computer === 'object' ? row.computer as { advertised?: unknown; version?: unknown } : null
    const versions = computer !== null && computer.advertised === true && Number.isInteger(computer.version) ? [computer.version as number] : []
    nodes.push({
      nodeId,
      displayName: typeof row.displayName === 'string' && row.displayName.length > 0 ? row.displayName : nodeId,
      status: typeof row.status === 'string' && row.status.length > 0 ? row.status : 'unknown',
      os: typeof row.os === 'string' ? row.os : null,
      computerProtocolVersions: versions,
      shared: true,
      ownerTenantId: nonEmptyText(row.ownerTenantId) ?? '',
      scopes: readComputerShareScopes(row.scopes)
    })
  }
  return nodes
}

/** One unreadable sharing answer, with the same code the Web adapter reports so both
 *  doors localize through `hostFeatureError`. */
function shareInvalid(detail: string): Error {
  return Object.assign(new Error(detail), { code: 'share_invalid' })
}

/** Bilingual device-sharing copy, chosen by the language the page already shows
 *  (`computerFrameAgeText` is the precedent): no new catalog key is invented here. */
export type ComputerShareCopy = {
  sharedWithMe: string; sharedEmpty: string; deviceSharing: string; tenant: string; tenantId: string
  scopes: string; view: string; control: string; agent: string; independent: string
  expiry: string; noExpiry: string; expired: string; revoked: string; active: string
  revoke: string; refresh: string; recentAudit: string; newGrant: string; noGrants: string
  readOnly: string; readOnlyNote: string; takeoverReadOnly: string; screenReadOnly: string
  grantCreated: string; grantRevoked: string; unconfirmed: string; selectedScopes: string
}

export function computerShareCopy(english: boolean): ComputerShareCopy {
  return english
    ? {
        sharedWithMe: 'Shared with me', sharedEmpty: 'Nothing is shared with me yet.', deviceSharing: 'Device sharing',
        tenant: 'Tenant', tenantId: 'Tenant ID', scopes: 'Permissions', view: 'View', control: 'Manual control',
        agent: 'Assistant screen control', independent: 'Each permission stands alone: viewing grants no control, control grants no assistant tools.',
        expiry: 'Expiry', noExpiry: 'No expiry', expired: 'Expired', revoked: 'Revoked', active: 'Active',
        revoke: 'Revoke', refresh: 'Refresh', recentAudit: 'Recent audit', newGrant: 'New grant',
        noGrants: 'This device is not shared with another tenant yet.', readOnly: 'Read-only share',
        readOnlyNote: 'This share is view only: takeover and input stay off.',
        takeoverReadOnly: 'Take over · read only', screenReadOnly: 'Shared screen (read only); takeover is off',
        grantCreated: 'Grant created.', grantRevoked: 'Grant revoked.', unconfirmed: 'Result unconfirmed; refresh and check again.', selectedScopes: 'Selected permissions'
      }
    : {
        sharedWithMe: '共享给我的设备', sharedEmpty: '还没有共享给我的设备。', deviceSharing: '设备共享',
        tenant: '租户', tenantId: '租户 ID', scopes: '权限', view: '查看', control: '人工控制',
        agent: '助手控屏', independent: '三项权限互不隐含：查看不给控制，控制不给助手工具。',
        expiry: '到期', noExpiry: '不过期', expired: '已过期', revoked: '已撤销', active: '有效',
        revoke: '撤销', refresh: '刷新', recentAudit: '最近审计', newGrant: '新建授权',
        noGrants: '这台设备还没有共享给其他租户。', readOnly: '只读共享',
        readOnlyNote: '这项共享只允许查看：接管和输入都不可用。',
        takeoverReadOnly: '接管电脑 · 只读', screenReadOnly: '共享屏幕（只读）；不能接管',
        grantCreated: '已新建授权。', grantRevoked: '已撤销这条授权。', unconfirmed: '结果尚未确认，刷新后核对。', selectedScopes: '已选权限'
      }
}

/** One port per bridge object: the adapter closes over the fixed four Main operations and
 *  keeps one identity for the whole window, so effect dependencies never churn. */
const sharingPorts = new WeakMap<object, ComputerSharingPort>()

/** Desktop's only door to device sharing. Main passes the Host's JSON through unchanged
 *  (it must not import this renderer module), so every answer is parsed here once, with the
 *  same readers the Web adapter uses: `{nodes: [...]}` becomes rows, `{shares, audit}` needs
 *  both arrays, and a create/revoke receipt must be a complete grant. A malformed answer is
 *  reported, never turned into an empty list or an unverified success. No caller can pass a
 *  URL, a method or a credential, and there is no fake fallback when the bridge is absent. */
export function desktopComputerSharing(): ComputerSharingPort | undefined {
  if (typeof window === 'undefined') return undefined
  const bridge = window.loom?.workbench?.sharing
  if (!bridge) return undefined
  const cached = sharingPorts.get(bridge)
  if (cached) return cached
  const port: ComputerSharingPort = {
    sharedNodes: async () => {
      const nodes = readComputerSharedNodes(await bridge.sharedNodes())
      if (nodes === null) throw shareInvalid('共享设备列表的答复无效，没有显示任何默认值。')
      return nodes
    },
    list: async nodeId => {
      const listing = readComputerShareListing(await bridge.list(nodeId))
      if (listing === null) throw shareInvalid('共享授权列表的答复无效，没有显示任何默认值。')
      return listing
    },
    create: async (nodeId, input) => {
      const grant = readComputerShareGrant(await bridge.create(nodeId, input))
      if (grant === null) throw shareInvalid('这条共享授权没有完整回执，请重新读取后再确认。')
      return grant
    },
    revoke: async (nodeId, grantId) => {
      const receipt = await bridge.revoke(nodeId, grantId)
      // A revocation receipt must carry its own epoch-ms time: an absent field is not
      // "not revoked", it is an unreadable answer.
      const revokedAt = receipt && typeof receipt === 'object' ? (receipt as { revokedAt?: unknown }).revokedAt : undefined
      if (typeof revokedAt !== 'number') throw shareInvalid('撤销的回执不完整，请重新读取后再确认。')
      const grant = readComputerShareGrant(receipt)
      if (grant === null || grant.grantId !== grantId || grant.revokedAt !== revokedAt) throw shareInvalid('撤销的回执不完整，请重新读取后再确认。')
      return grant
    }
  }
  sharingPorts.set(bridge, port)
  return port
}

/** Frames cross IPC as bytes; the renderer owns the blob and the cancellation. */
async function desktopRemoteFrame(viewId: string, nodeId: string, signal?: AbortSignal): Promise<ComputerFrame> {
  const bridge = window.loom.workbench.computer
  const abortError = (): DOMException => new DOMException('Frame cancelled', 'AbortError')
  if (signal?.aborted) throw abortError()
  let onAbort: (() => void) | undefined
  try {
    const frame = await new Promise<{ bytes: Uint8Array; bounds: ScreenBounds; width: number; height: number; seq: number; capturedAt: number }>((resolve, reject) => {
      onAbort = () => reject(abortError())
      signal?.addEventListener('abort', onAbort, { once: true })
      bridge.frame(viewId, nodeId).then(resolve, reject)
    })
    if (signal?.aborted) throw abortError()
    const { bytes, ...metadata } = frame
    return { ...metadata, blob: new Blob([new Uint8Array(bytes)], { type: 'image/png' }) }
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

const remoteComputerPorts = new WeakMap<object, Map<string, ComputerPort>>()

/** A paired device's computer port with the node id threaded into **every** call,
 *  including the assistant family. A tenant that reached this device through a share is a
 *  Member here, so its assistant grants must travel the node-scoped `…/nodes/{id}/agents/*`
 *  routes instead of the Owner-only `computer/agents/*` ones. One port per (bridge, node id)
 *  so a caller can keep it as an effect dependency. */
export function desktopRemoteComputer(nodeId: string): ComputerPort | undefined {
  if (typeof window === 'undefined') return undefined
  const bridge = window.loom?.workbench?.computer
  if (!bridge) return undefined
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(nodeId)) throw new Error('执行节点身份无效。')
  const cached = remoteComputerPorts.get(bridge)?.get(nodeId)
  if (cached) return cached
  const port: ComputerPort = {
    agents: {
      list: () => bridge.agents.list(nodeId),
      grant: input => bridge.agents.grant({ ...input, nodeId }),
      revoke: grantId => bridge.agents.revoke(grantId, nodeId),
      modeStatus: assistantId => bridge.agents.modeStatus(assistantId, nodeId),
      setMode: (assistantId, mode) => bridge.agents.setMode(assistantId, mode, nodeId),
      approvalsList: assistantId => bridge.agents.approvalsList(assistantId),
      decideApproval: (approvalId, decision, scope, digest) => bridge.agents.decideApproval(approvalId, decision, scope, digest)
    },
    status: () => bridge.status(nodeId),
    startView: deviceId => bridge.startView(deviceId, nodeId),
    frame: (viewId, signal) => desktopRemoteFrame(viewId, nodeId, signal),
    acquire: (viewId, deviceId) => bridge.acquire(viewId, deviceId, nodeId),
    heartbeat: identity => bridge.heartbeat(identity, nodeId),
    release: identity => bridge.release(identity, nodeId),
    stop: viewId => bridge.stop(viewId, nodeId),
    input: (identity, seq, event) => bridge.input(identity, seq, event, nodeId)
  }
  const byNode = remoteComputerPorts.get(bridge) ?? new Map<string, ComputerPort>()
  byNode.set(nodeId, port)
  remoteComputerPorts.set(bridge, byNode)
  return port
}
