import type {
  McpConfigIssue,
  McpConfigView,
  McpExecutionLocation,
  McpImportCandidate,
  McpImportInspection,
  McpImportSelection,
  McpMutationResult,
  McpProbeParams,
  McpProbeResult,
  McpServerView
} from '@contracts'
// 只借类型：ThreadClient 是已认证的 Core 通道，这里不发任何自制 RPC。
import type { ThreadClient } from '../camp-client'
import { readErrorMessage } from '../error-message'
import { uiAttribute } from '../interface-language'

/**
 * MCP 连接的数据层：只包住 Core 的 mcp.* 方法，不含 React、不含样式。
 *
 * 四条硬边界：
 * 1. 只用已登记的方法。检测只传已保存的 serverId 和配置摘要，不传地址或凭据。
 *    不调用 mcp.servers.reveal：
 *    读出明文存储凭据不属于这个模块的能力。
 * 2. 读模型里 Core 已经用掩码替换了敏感值（`definitionJson` 是脱敏投影），
 *    这里从不把掩码当真实值回写；导入提交原样发送候选自带的 `normalizedDefinitionJson`，
 *    凭据值留在服务端。
 * 3. 建连接和导入都不自动启用、不自动分配队员：Core 建出来就是 enabled=false 且无分配。
 * 4. 被拒绝、冲突、未知失败三者不互相冒充：运输层错误抛出，域内拒绝返回明确状态。
 */

export type McpRpc = Pick<ThreadClient, 'request'>

/** 本地拒绝用 local. 前缀，永不伪装成 Core 错误码。 */
export type McpErrorCode =
  | 'local.mcp_invalid_form'
  | 'local.mcp_digest_required'
  | 'local.mcp_masked_value'
  | 'local.mcp_candidate_mismatch'
  | 'local.mcp_candidate_unusable'
  | 'local.mcp_candidate_duplicate'
  | 'local.mcp_selection_empty'
  | 'local.mcp_replace_target_missing'

/** Core 拒绝或本地前置拒绝。code 原样保留，界面靠它区分「过期」「非法」「要确认风险」。 */
export class McpRequestError extends Error {
  constructor(readonly code: string, message: string, readonly details?: unknown) {
    super(message)
    this.name = 'McpRequestError'
  }
}

function localError(code: McpErrorCode, message: string): McpRequestError {
  return new McpRequestError(code, uiAttribute(message))
}

/** 任何失败都收敛成带 code 的实例；未知码保留为空串，界面自己决定措辞。 */
function asMcpError(error: unknown): McpRequestError {
  if (error instanceof McpRequestError) return error
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : ''
  return new McpRequestError(code, readErrorMessage(error, code || uiAttribute('MCP 请求失败')))
}

/** Core 侧的只读掩码与保留标记；出现在新值里说明调用方把掩码当凭据了。 */
const READ_ONLY_MASK = '********'
const PRESERVE_STORED_VALUE_MARKER = '__LOOM_PRESERVE_STORED_VALUE__'

/** 与 Core 的准入上限同值；本地只做前置拒绝，绝不放宽服务端判断。 */
const MAX_NAME_LENGTH = 64
const MAX_ARGUMENTS = 256
const MAX_MAP_ENTRIES = 128
const MAX_STRING_BYTES = 64 * 1024

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/u

/** 用户界面的两种运输方式；http 在 Core 里叫 streamable_http。 */
export type McpTransport = 'stdio' | 'http'

/** 一条用户填的键值（env 或 header）。值是用户自己输入的，或读模型里的掩码。 */
export type McpFieldEntry = { key: string, value: string }

export function mcpLocationLabel(location: McpExecutionLocation): string {
  return location === 'host' ? uiAttribute('云端主机') : uiAttribute('本机与设备')
}

export type McpStdioFields = {
  executionLocation: McpExecutionLocation
  transport: 'stdio'
  name: string
  command: string
  args: readonly string[]
  env: readonly McpFieldEntry[]
}

export type McpHttpFields = {
  executionLocation: McpExecutionLocation
  transport: 'http'
  name: string
  url: string
  headers: readonly McpFieldEntry[]
}

/** 建连接时用户填的结构化字段。凭据只在这里出现，且只进入这一次 create 调用。 */
export type McpConnectionFields = McpStdioFields | McpHttpFields

/**
 * 这条连接的凭据放在哪、能不能自己配 OAuth。
 * Core 没有 MCP 的 OAuth 流程，所以这里永远如实报 unsupported，不做假的「一键登录」。
 */
export type McpAuthenticationCapability = {
  credential: 'environment' | 'request_headers' | 'none'
  oauth: 'unsupported'
  /** 读模型里的敏感值只有掩码，真实值留在服务端。 */
  valuesAreMasked: true
}

export type McpConnectionRead = {
  serverId: string
  name: string
  transport: McpTransport
  endpoint: string
  enabled: boolean
  assignedAgentIds: string[]
  source: McpServerView['source']
  executionLocation: McpExecutionLocation
  catalogId: string | null
  risk: { level: 'standard' | 'high', acknowledged: boolean }
  /** Core 返回的脱敏定义，含掩码；只用于展示与编辑基线，不是凭据。 */
  definitionJson: string
  configurationIssues: McpConfigIssue[]
  authentication: McpAuthenticationCapability
}

/** 读取只有 ready / error 两种；读失败绝不当成「一条都没有」。 */
export type McpConnectionsRead =
  | {
    status: 'ready'
    configDigest: string
    path: string
    exists: boolean
    connections: McpConnectionRead[]
    fileIssue: McpConfigIssue | null
    permissionIssue: boolean
  }
  | { status: 'error', code: string, message: string }

export type McpScanRead =
  | { status: 'ready', inspection: McpImportInspection }
  | { status: 'error', code: string, message: string }

/**
 * 写操作的结果：applied 是 Core 真写了；其余三种都是没写。
 * conflict / invalid / risk_acknowledgement_required 原样透传，不做「大概成功」。
 */
export type McpWriteOutcome =
  | { status: 'applied', configDigest: string, config: McpConfigView }
  | { status: 'conflict', actualConfigDigest: string }
  | { status: 'invalid', issues: McpConfigIssue[] }
  | { status: 'risk_acknowledgement_required', serverId: string }

export type McpEnableInput = {
  serverId: string
  /** 必须来自最近一次读取的那份 configDigest；界面不能自己猜。 */
  expectedConfigDigest: string
  enabled: boolean
  /** 只在用户当场确认过高风险时传 true；默认一律不勾。 */
  acknowledgeHighRisk?: boolean
}

export type McpMembersInput = Omit<McpEnableInput, 'enabled'> & { agentIds: readonly string[] }

/** 一次导入里用户点的候选。candidateId 是身份，名字不是。 */
export type McpImportPick = {
  candidateId: string
  action: 'create' | 'replace'
  replaceServerId?: string | null
}

function transportOf(server: McpServerView): McpTransport {
  if (server.transport === 'stdio') return 'stdio'
  if (server.transport === 'streamable_http') return 'http'
  throw invalidForm('连接信息不完整，请刷新列表。')
}

function authenticationOf(server: McpServerView): McpAuthenticationCapability {
  if (server.transport === 'stdio') {
    return { credential: 'environment', oauth: 'unsupported', valuesAreMasked: true }
  }
  // 没有 header 的 HTTP 连接通常没有凭据；有 header 就把凭据放在 header 里。
  return {
    credential: server.definitionJson.includes('"headers"') ? 'request_headers' : 'none',
    oauth: 'unsupported',
    valuesAreMasked: true
  }
}

function toConnectionRead(server: McpServerView): McpConnectionRead {
  if (!Array.isArray(server.assignedAgentIds) || new Set(server.assignedAgentIds).size !== server.assignedAgentIds.length
    || server.assignedAgentIds.some(id => typeof id !== 'string' || !id || id.trim() !== id)) {
    throw invalidForm('连接信息不完整，请刷新列表。')
  }
  return {
    serverId: server.serverId,
    name: server.name,
    transport: transportOf(server),
    endpoint: server.endpoint,
    enabled: server.enabled,
    assignedAgentIds: [...server.assignedAgentIds],
    source: server.source,
    executionLocation: server.executionLocation ?? (server.transport === 'stdio' ? 'node' : 'host'),
    catalogId: server.catalogId ?? null,
    risk: { level: server.riskLevel, acknowledged: server.riskAcknowledged },
    definitionJson: server.definitionJson,
    configurationIssues: [...(server.configurationIssues ?? [])],
    authentication: authenticationOf(server)
  }
}

/** 一次完整读取。Core 是启用/分配状态的唯一来源，这里不做乐观合并。 */
export async function readMcpConnections(rpc: McpRpc): Promise<McpConnectionsRead> {
  try {
    const view = await rpc.request<McpConfigView>('mcp.config.get')
    // 响应不是一份真实配置就报错：空数组会被界面读成「用户没有 MCP」。
    if (!view || !Array.isArray(view.servers) || typeof view.configDigest !== 'string'
      || view.servers.some(row => !row || typeof row.serverId !== 'string' || !row.serverId.trim())
      || new Set(view.servers.map(row => row.serverId)).size !== view.servers.length) {
      return { status: 'error', code: 'local.mcp_invalid_form', message: uiAttribute('连接信息不完整，请刷新列表。') }
    }
    return {
      status: 'ready',
      configDigest: view.configDigest,
      path: view.path,
      exists: view.exists,
      connections: view.servers.map(toConnectionRead),
      fileIssue: view.fileIssue ?? null,
      permissionIssue: view.permissionIssue
    }
  } catch (error: unknown) {
    const failure = asMcpError(error)
    return { status: 'error', code: failure.code, message: failure.message }
  }
}

function isPreservationMarker(value: string): boolean {
  return value === READ_ONLY_MASK || value === PRESERVE_STORED_VALUE_MARKER
}

function invalidForm(message: string): McpRequestError {
  return localError('local.mcp_invalid_form', message)
}

function checkedName(raw: string): string {
  const name = raw.trim()
  if (!NAME_PATTERN.test(name) || name.length > MAX_NAME_LENGTH) {
    throw invalidForm('名称请用字母或数字开头，可以加下划线和短横线，最多 64 个字符。')
  }
  return name
}

function checkedText(value: string, message: string): string {
  if (value.length > MAX_STRING_BYTES) throw invalidForm(message)
  return value
}

function checkedPairs(
  entries: readonly McpFieldEntry[],
  field: 'env' | 'headers'
): Record<string, string> | null {
  if (entries.length > MAX_MAP_ENTRIES) throw invalidForm(field === 'env' ? '环境变量太多了。' : '请求头太多了。')
  const values = new Map<string, string>()
  for (const entry of entries) {
    const key = entry.key.trim()
    const value = entry.value
    const validKey = field === 'env' ? ENV_NAME_PATTERN.test(key) : HEADER_NAME_PATTERN.test(key)
    if (!validKey) throw invalidForm(field === 'env' ? '环境变量名不合法。' : '请求头名称不合法。')
    if (values.has(key)) throw invalidForm(field === 'env' ? '环境变量名重复了。' : '请求头名称重复了。')
    if (value.length > MAX_STRING_BYTES) throw invalidForm(field === 'env' ? '环境变量的值太长。' : '请求头的值太长。')
    if (field === 'headers' && (value.includes('\r') || value.includes('\n'))) {
      throw invalidForm('请求头的值不能换行。')
    }
    // 掩码是「服务端还有值」的占位，不是可以新写入的凭据。
    if (isPreservationMarker(value)) {
      throw localError('local.mcp_masked_value', '星号只是用来隐藏原值的，请输入新的内容。')
    }
    values.set(key, value)
  }
  return values.size ? Object.fromEntries(values) : null
}

function checkedUrl(raw: string): string {
  const url = checkedText(raw.trim(), '地址太长。')
  if (!url) throw invalidForm('请填写 MCP 的地址。')
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw invalidForm('请填写完整地址，例如 https://example.com/mcp。')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalidForm('地址只支持 http 或 https。')
  }
  return url
}

/**
 * 结构化字段 → Core 要的那份 `definitionJson`（单个 mcpServers 条目）。
 * 只写标准字段，不塞任何本地私有键；不含掩码。
 */
export function buildMcpDefinitionJson(fields: McpConnectionFields): string {
  const name = checkedName(fields.name)
  if (fields.transport === 'stdio') {
    const command = checkedText(fields.command.trim(), '命令太长。')
    if (!command) throw invalidForm('请填写启动程序的命令或路径。')
    if (fields.args.length > MAX_ARGUMENTS) throw invalidForm('参数太多了。')
    const args = fields.args.map((arg) => checkedText(arg, '参数太长。'))
    for (const arg of args) {
      if (isPreservationMarker(arg)) throw localError('local.mcp_masked_value', '请填写完整的启动参数，不能用隐藏原值的星号代替。')
    }
    const env = checkedPairs(fields.env, 'env')
    return JSON.stringify(
      {
        mcpServers: {
          [name]: {
            command,
            ...(args.length ? { args } : {}),
            ...(env ? { env } : {})
          }
        }
      },
      null,
      2
    )
  }
  const url = checkedUrl(fields.url)
  const headers = checkedPairs(fields.headers, 'headers')
  return JSON.stringify(
    { mcpServers: { [name]: { url, ...(headers ? { headers } : {}) } } },
    null,
    2
  )
}

function writeOutcome(result: McpMutationResult): McpWriteOutcome {
  switch (result?.status) {
    case 'ok':
      return { status: 'applied', configDigest: result.configDigest, config: result.config }
    case 'conflict':
      return { status: 'conflict', actualConfigDigest: result.actualConfigDigest }
    case 'invalid':
      return { status: 'invalid', issues: result.issues }
    case 'risk_acknowledgement_required':
      return { status: 'risk_acknowledgement_required', serverId: result.serverId }
    default:
      // 形状不认识就报未知，不冒充任何一种结果。
      throw new McpRequestError('', uiAttribute('无法确认是否已保存，请刷新连接列表再试。'))
  }
}

function checkedDigest(expected: string): string {
  const digest = (expected ?? '').trim()
  if (!digest) throw localError('local.mcp_digest_required', '请先刷新连接列表，再试一次。')
  return digest
}

/**
 * 用结构化字段建一条连接。Core 建出来是停用、未分配的：
 * 启用和分配都要用户另外点，本函数不代劳。
 * 输入对象不会被改写；界面只在返回 applied 时清空草稿。
 */
export async function createMcpConnection(
  rpc: McpRpc,
  fields: McpConnectionFields,
  expectedConfigDigest: string
): Promise<McpWriteOutcome> {
  const digest = checkedDigest(expectedConfigDigest)
  const { executionLocation } = fields
  if (executionLocation !== 'host' && executionLocation !== 'node') throw invalidForm('请选择运行位置。')
  const definitionJson = buildMcpDefinitionJson(fields)
  let result: McpMutationResult
  try {
    result = await rpc.request<McpMutationResult>('mcp.servers.create', {
      expectedConfigDigest: digest,
      executionLocation,
      definitionJson
    })
  } catch (error: unknown) {
    throw asMcpError(error)
  }
  return writeOutcome(result)
}

/** An ephemeral UI receipt. The label is app-owned copy, never endpoint text. */
export type McpProbeRead = {
  status: McpProbeResult['status']
  messageKey: string
  latencyMs: number
  httpStatus?: number
}

type ClassifiedProbe = Extract<McpProbeResult, { classification: string }>
const probeCopy = {
  reachable: {
    mcp_discover: '已识别出 MCP 服务。',
    json_rpc: '服务支持 JSON-RPC 2.0。',
    sse: '服务返回了 SSE 事件流。',
    html: '返回的是普通网页，而不是 MCP 响应。',
    redirect_refused: '服务要求跳转，未访问新地址。',
    server_error: '服务出错了，暂时无法确认是否支持 MCP。',
    http_error: '请求失败，无法确认这个地址是否支持 MCP。',
    unrecognized: '地址可以访问，但未识别出 MCP 服务。',
    body_too_large: '响应超过 64 KiB，已停止检测。'
  },
  auth_required: {
    bearer: '服务需要 Bearer 令牌。检测时没有发送密钥。',
    unspecified: '服务需要登录，未说明是否支持 Bearer 令牌。'
  },
  unreachable: {
    timeout: '地址检测超时。',
    connection_failed: '无法取得完整响应，请检查地址和网络。'
  },
  invalid_url: '只检测 HTTP(S) 地址，请先移除地址中的账号、密码、查询参数和 # 片段。',
  unsupported_transport: '只检测 HTTP 地址，不启动本机程序。',
  conflict: '连接有变动，请刷新后再检测。',
  not_found: '这条连接已不存在，未检测。',
  config_unavailable: '无法安全读取连接配置，未检测。'
} satisfies {
  [S in ClassifiedProbe['status']]: Record<Extract<ClassifiedProbe, { status: S }>['classification'], string>
} & Record<Exclude<McpProbeResult, ClassifiedProbe>['status'], string>

export async function probeMcpConnection(rpc: McpRpc, input: McpProbeParams): Promise<McpProbeRead> {
  const serverId = (input.serverId ?? '').trim()
  if (!serverId) throw invalidForm('缺少要检测的连接。')
  const expectedConfigDigest = checkedDigest(input.expectedConfigDigest)
  const failed = () => new McpRequestError('', uiAttribute('未能从主机获取检测结果。'))
  let result: McpProbeResult
  try {
    // Rebuild the closed selector; never forward a row, draft URL, or header bag.
    result = await rpc.request<McpProbeResult>('mcp.servers.probe', { serverId, expectedConfigDigest })
  } catch {
    throw failed()
  }
  if (!result || !Number.isSafeInteger(result.latencyMs) || result.latencyMs < 0) throw failed()
  const { status, latencyMs } = result
  const messageKey = status === 'reachable' ? probeCopy.reachable[result.classification]
    : status === 'auth_required' ? probeCopy.auth_required[result.classification]
      : status === 'unreachable' ? probeCopy.unreachable[result.classification] : probeCopy[status]
  if (typeof messageKey !== 'string') throw failed()
  if (status === 'reachable' || status === 'auth_required') {
    const { httpStatus } = result
    if (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599) throw failed()
    return { status, messageKey, httpStatus, latencyMs }
  }
  return { status, messageKey, latencyMs }
}

/** 启用/停用一条已有连接。必须带精确 configDigest；高风险确认只在用户真的确认过时传。 */
export async function setMcpConnectionEnabled(
  rpc: McpRpc,
  input: McpEnableInput
): Promise<McpWriteOutcome> {
  const serverId = (input.serverId ?? '').trim()
  if (!serverId) throw localError('local.mcp_invalid_form', '请先选择一条连接。')
  const digest = checkedDigest(input.expectedConfigDigest)
  let result: McpMutationResult
  try {
    result = await rpc.request<McpMutationResult>('mcp.servers.setEnabled', {
      expectedConfigDigest: digest,
      serverId,
      enabled: input.enabled === true,
      acknowledgeHighRisk: input.acknowledgeHighRisk === true
    })
  } catch (error: unknown) {
    throw asMcpError(error)
  }
  return writeOutcome(result)
}

/** This is a full replacement. Never silently drop a malformed or unresolved member. */
export async function setMcpMembers(rpc: McpRpc, input: McpMembersInput): Promise<McpWriteOutcome> {
  const { serverId, agentIds } = input
  const digest = checkedDigest(input.expectedConfigDigest)
  const validId = (id: string) => typeof id === 'string' && Boolean(id) && id === id.trim()
  if (!validId(serverId) || !Array.isArray(agentIds) || !agentIds.every(validId)
    || new Set(agentIds).size !== agentIds.length) {
    throw invalidForm('连接信息不完整，请刷新列表。')
  }
  const selected = [...agentIds]
  const highRisk = selected.length > 0 && input.acknowledgeHighRisk === true
  let result: McpMutationResult
  try {
    result = await rpc.request<McpMutationResult>('mcp.servers.setMembers', {
      serverId, expectedConfigDigest: digest, agentIds: [...selected], acknowledgeHighRisk: highRisk
    })
  } catch {
    throw new McpRequestError('', uiAttribute('无法确认是否已保存，请刷新连接列表再试。'))
  }
  const outcome = writeOutcome(result)
  if (outcome.status !== 'applied') return outcome
  const rows = outcome.config?.servers
  const matches = Array.isArray(rows) ? rows.filter(row => row?.serverId === serverId) : []
  const saved = matches[0]
  if (!outcome.configDigest?.trim() || outcome.configDigest !== outcome.config?.configDigest || matches.length !== 1
    || saved.enabled !== (selected.length > 0) || !sameMcpMembers(saved.assignedAgentIds, selected)) {
    throw new McpRequestError('', uiAttribute('无法确认是否已保存，请刷新连接列表再试。'))
  }
  return outcome
}

export function sameMcpMembers(ids: readonly string[], selected: readonly string[]): boolean {
  if (!Array.isArray(ids) || ids.length !== selected.length) return false
  const set = new Set(ids)
  return set.size === ids.length && new Set(selected).size === selected.length && selected.every(id => set.has(id))
}

/** 只读扫描本机已有应用的 MCP 配置。扫描失败不是「没有可导入项」。 */
export async function scanMcpImports(rpc: McpRpc): Promise<McpScanRead> {
  try {
    const inspection = await rpc.request<McpImportInspection>('mcp.import.scan')
    if (!inspection || !Array.isArray(inspection.candidates) || typeof inspection.configDigest !== 'string') {
      return { status: 'error', code: 'local.mcp_invalid_form', message: uiAttribute('扫描结果不完整，请重新扫描。') }
    }
    return { status: 'ready', inspection }
  } catch (error: unknown) {
    const failure = asMcpError(error)
    return { status: 'error', code: failure.code, message: failure.message }
  }
}

function primaryCandidate(inspection: McpImportInspection, candidateId: string): McpImportCandidate {
  const candidate = inspection.candidates.find((entry) => entry.candidateId === candidateId)
  if (!candidate) throw localError('local.mcp_candidate_mismatch', '没有找到这条连接，请重新扫描。')
  if (candidate.duplicateOfCandidateId) {
    throw localError('local.mcp_candidate_mismatch', '发现重复的连接，请选择列表里最先出现的那一条。')
  }
  if (candidate.compatibility === 'unsupported' || candidate.normalizedDefinitionJson === null) {
    throw localError('local.mcp_candidate_unusable', '这个配置暂不支持自动导入。')
  }
  if (candidate.issues.some((issue) => issue.blocking)) {
    throw localError('local.mcp_candidate_unusable', '这个配置还有必须先解决的问题，不能导入。')
  }
  return candidate
}

/**
 * 按用户点的候选提交导入。身份、目标版本和正文都来自这一次扫描：
 * expectedConfigDigest 用 inspection.configDigest，正文原样用候选的 normalizedDefinitionJson
 * （里面只有掩码，真实凭据留在服务端由 Core 自己保留），绝不从掩码重建。
 */
export async function commitMcpImports(
  rpc: McpRpc,
  inspection: McpImportInspection,
  picks: readonly McpImportPick[]
): Promise<McpWriteOutcome> {
  const digest = checkedDigest(inspection?.configDigest ?? '')
  if (!picks.length) throw localError('local.mcp_selection_empty', '请选择要导入的 MCP。')
  const seen = new Set<string>()
  const selections: McpImportSelection[] = picks.map((pick) => {
    const candidateId = (pick.candidateId ?? '').trim()
    if (!candidateId) throw localError('local.mcp_candidate_mismatch', '这条连接的信息不完整，请重新扫描。')
    if (seen.has(candidateId)) throw localError('local.mcp_candidate_duplicate', '同一条连接只需要选一次。')
    seen.add(candidateId)
    const candidate = primaryCandidate(inspection, candidateId)
    // 运行时值来自界面和存储，不靠类型收窄当校验。
    const action: 'create' | 'replace' | null =
      pick.action === 'replace' ? 'replace' : pick.action === 'create' ? 'create' : null
    if (!action) throw localError('local.mcp_invalid_form', '请选择创建或覆盖。')
    const replaceServerId = (pick.replaceServerId ?? '').trim()
    if (action === 'replace' && !replaceServerId) {
      throw localError('local.mcp_replace_target_missing', '请选择要替换的连接。')
    }
    return {
      candidateId: candidate.candidateId,
      action,
      ...(action === 'replace' ? { replaceServerId } : {}),
      definitionJson: candidate.normalizedDefinitionJson as string,
      hasBlockingIssues: false
    }
  })
  let result: McpMutationResult
  try {
    result = await rpc.request<McpMutationResult>('mcp.import.commit', {
      expectedConfigDigest: digest,
      selections
    })
  } catch (error: unknown) {
    throw asMcpError(error)
  }
  return writeOutcome(result)
}

export type McpPort = {
  read(): Promise<McpConnectionsRead>
  probe(input: McpProbeParams): Promise<McpProbeRead>
  create(fields: McpConnectionFields, expectedConfigDigest: string): Promise<McpWriteOutcome>
  setEnabled(input: McpEnableInput): Promise<McpWriteOutcome>
  setMembers(input: McpMembersInput): Promise<McpWriteOutcome>
  scan(): Promise<McpScanRead>
  commit(inspection: McpImportInspection, picks: readonly McpImportPick[]): Promise<McpWriteOutcome>
}

/** 把 useThreadClient() 的返回值直接绑成一个端口，界面只管调用。 */
export function createMcpPort(rpc: McpRpc): McpPort {
  return {
    read: () => readMcpConnections(rpc),
    probe: (input) => probeMcpConnection(rpc, input),
    create: (fields, expectedConfigDigest) => createMcpConnection(rpc, fields, expectedConfigDigest),
    setEnabled: (input) => setMcpConnectionEnabled(rpc, input),
    setMembers: (input) => setMcpMembers(rpc, input),
    scan: () => scanMcpImports(rpc),
    commit: (inspection, picks) => commitMcpImports(rpc, inspection, picks)
  }
}
