import type { ExecutionNodeCli, ExecutionNodePairing, ExecutionNodeRecord } from '@contracts'
import { getInterfaceLanguage, uiAttribute } from './interface-language'

export type NodeListState = {
  nodes: ExecutionNodeRecord[] | null
  readError: string | null
  refreshError: string | null
}

export function applyListResult(
  current: NodeListState,
  result: { ok: true; nodes: ExecutionNodeRecord[] } | { ok: false; code: string }
): NodeListState {
  if (result.ok) return { nodes: result.nodes, readError: null, refreshError: null }
  if (current.nodes) return { nodes: current.nodes, readError: null, refreshError: result.code }
  return { nodes: null, readError: result.code, refreshError: null }
}

export function isLocalNode(node: ExecutionNodeRecord): boolean {
  return node.role === 'local'
}

export function remoteNodes(nodes: ExecutionNodeRecord[]): ExecutionNodeRecord[] {
  return nodes.filter(node => !isLocalNode(node))
}

export function relativeAge(iso: string | null, now: number): string | null {
  if (!iso) return null
  const then = Date.parse(iso)
  if (Number.isNaN(then)) return null
  const seconds = Math.max(0, Math.round((now - then) / 1000))
  if (seconds < 60) return uiAttribute('{0} 秒前', seconds)
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return uiAttribute('{0} 分钟前', minutes)
  const hours = Math.round(minutes / 60)
  if (hours < 48) return uiAttribute('{0} 小时前', hours)
  return uiAttribute('{0} 天前', Math.round(hours / 24))
}

/** Keep the wire timestamp for <time>, but display it in the viewer's language and time zone. */
export function nodeTime(iso: string | null | undefined): { text: string; dateTime?: string } {
  const value = typeof iso === 'string' ? iso.trim() : ''
  const day = /^(\d{4}-\d{2}-\d{2})(?:T|$)/i.exec(value)?.[1]
  const parsed = Date.parse(value)
  // Date.parse normalizes dates such as February 30. Don't display a different day as fact.
  if (!day || !Number.isFinite(parsed) || new Date(day).toISOString().slice(0, 10) !== day) {
    return { text: uiAttribute('时间未知') }
  }
  const locale = getInterfaceLanguage()
  const text = day === value ? new Date(parsed).toLocaleDateString(locale, { timeZone: 'UTC' })
    : new Date(parsed).toLocaleString(locale, {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
    })
  return { text, dateTime: value }
}

export function roleLabel(node: ExecutionNodeRecord): string {
  return isLocalNode(node) ? uiAttribute('当前主机') : uiAttribute('远程电脑')
}

export function statusLabel(node: ExecutionNodeRecord): { kind: 'ok' | 'stale'; text: string } {
  if (node.revokedAt) return { kind: 'stale', text: uiAttribute('已撤销') }
  if (node.status === 'online') return { kind: 'ok', text: uiAttribute('在线') }
  return { kind: 'stale', text: uiAttribute('离线') }
}

export type DeviceFilter = 'all' | 'online' | 'offline' | 'revoked'

function hasRevokedAt(node: ExecutionNodeRecord): boolean {
  return !(node.revokedAt == null || node.revokedAt === '')
}

export function deviceMatchesFilter(node: ExecutionNodeRecord, filter: DeviceFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'revoked') return hasRevokedAt(node)
  if (hasRevokedAt(node)) return false
  return filter === 'online' ? node.status === 'online' : node.status !== 'online'
}

export function deviceScreenCapability(node: ExecutionNodeRecord): 'available' | 'unsupported' | 'unknown' | 'offline' | 'revoked' {
  if (hasRevokedAt(node)) return 'revoked'
  if (node.status !== 'online') return 'offline'
  const advertised = node.computer?.advertised
  if (advertised === true) return 'available'
  if (advertised === false) return 'unsupported'
  return 'unknown'
}

export function nodeMeta(node: ExecutionNodeRecord, now: number): string {
  const os = node.os || uiAttribute('未知')
  const arch = node.arch || uiAttribute('未知')
  const age = relativeAge(node.lastHeartbeat, now)
  const beat = node.status === 'online'
    ? (age ? uiAttribute('心跳 {0}', age) : uiAttribute('还没有心跳'))
    : (age ? uiAttribute('上次心跳 {0}', age) : uiAttribute('还没有心跳'))
  const transport = isLocalNode(node) ? uiAttribute('进程内') : uiAttribute('出站 WebSocket')
  return `${os} · ${arch} · ${beat} · ${transport}`
}

export function runSummary(node: ExecutionNodeRecord): string {
  if (!node.activeRunCount) return uiAttribute('空闲')
  return node.status === 'online'
    ? uiAttribute('{0} 个任务运行中', node.activeRunCount)
    : uiAttribute('上次有 {0} 个任务运行中', node.activeRunCount)
}

export type CliTone = 'ok' | 'stale' | 'warn'

export function cliPresentation(node: ExecutionNodeRecord, cli: ExecutionNodeCli, now: number): { tone: CliTone; status: string } {
  if (cli.availability === 'last_seen') {
    const age = relativeAge(cli.reportedAt, now)
    return { tone: 'stale', status: age ? uiAttribute('上次见到 {0}', age) : uiAttribute('上次见到') }
  }
  if (cli.availability === 'path_missing') return { tone: 'warn', status: uiAttribute('路径缺失') }
  if (cli.availability === 'reported') return { tone: 'ok', status: uiAttribute('路径有效') }
  if (node.status !== 'online') return { tone: 'stale', status: uiAttribute('上次见到') }
  return cli.pathPresent
    ? { tone: 'ok', status: uiAttribute('路径有效') }
    : { tone: 'warn', status: uiAttribute('路径缺失') }
}

export function offlineRunBanner(nodes: ExecutionNodeRecord[]): string | null {
  const names = nodes
    .filter(node => !isLocalNode(node) && node.status !== 'online' && node.activeRunCount > 0 && !node.revokedAt)
    .map(node => node.displayName)
  if (names.length === 0) return null
  return uiAttribute('{0} 已离线。在途的 Run 留在那台机器上，不改派。新 Run 不会派给它。上次上报的 CLI 还留着。', names.join('、'))
}

export type NodePlatform = 'windows' | 'macos' | 'linux'

/** 启动脚本会另行提示输入配对码，命令历史里只留连接地址。 */
export function pairingCommand({ connectUrl }: ExecutionNodePairing, platform: NodePlatform = 'linux'): string {
  const windows = platform === 'windows'
  // IPv6 地址的方括号等字符在 shell 中有特殊含义。
  const address = /^[a-z0-9.:/_-]+$/i.test(connectUrl)
    ? connectUrl
    : "'" + connectUrl.replaceAll("'", windows ? "''" : "'\\''") + "'"
  return (windows ? '.\\Connect-LoomNode.ps1 -Server ' : './Connect-LoomNode.sh -s ') + address
}

/** 配对票不带 nodeId，只报告新上线的候选，不把旧设备重连当成配对成功。 */
export function newOnlineNodes(nodes: ExecutionNodeRecord[], known: ReadonlySet<string>): ExecutionNodeRecord[] {
  return remoteNodes(nodes).filter(node =>
    node.status === 'online' && !node.revokedAt && !known.has(node.nodeId)
  )
}

export function formatRemaining(deadlineMs: number, now: number): string {
  const total = Math.max(0, Math.ceil((deadlineMs - now) / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export function pairLifetimeCopy(deadlineMs: number, now: number): string {
  if (deadlineMs <= now) return uiAttribute('配对码已过期')
  return uiAttribute('剩余 {0}', formatRemaining(deadlineMs, now))
}

/** Idle nodes confirm immediately. A node with active runs must match its display name. */
export function canConfirmRevoke(node: ExecutionNodeRecord, typed: string): boolean {
  if (isLocalNode(node) || !node.revocable || node.revokedAt) return false
  if (node.activeRunCount > 0) return typed === node.displayName
  return true
}

export function currentRevokeTarget(
  nodes: readonly ExecutionNodeRecord[] | null,
  original: ExecutionNodeRecord
): ExecutionNodeRecord | null {
  if (!nodes || isLocalNode(original) || !original.revocable || hasRevokedAt(original)) return null
  const sameId = nodes.filter(node => node.nodeId === original.nodeId)
  if (sameId.length !== 1) return null
  const current = sameId[0]!
  if (!original.nodeId?.trim() || !original.pairedAt?.trim() || current.pairedAt !== original.pairedAt) return null
  if (isLocalNode(current) || !current.revocable || hasRevokedAt(current)) return null
  if (!Number.isSafeInteger(current.activeRunCount) || current.activeRunCount < 0) return null
  return current
}

export function listFailureDetail(code: string): string {
  if (code === 'nodes_unavailable') return uiAttribute('请先在「远程连接」中开启 Web 服务。')
  if (code === 'session_required') return uiAttribute('登录已失效，请重新登录。')
  return uiAttribute('暂时无法获取电脑列表，请重试。')
}

export function pairFailure(code: string): string {
  if (code === 'node_channel_requires_https') return uiAttribute('请先为 LOOM 设置可访问的 HTTPS 地址。')
  if (code === 'node_pair_owner_only') return uiAttribute('仅所有者可以获取配对码。')
  if (code === 'nodes_unavailable') return uiAttribute('请先在「远程连接」中开启 Web 服务。')
  if (code === 'session_required') return uiAttribute('登录已失效，请重新登录。')
  return uiAttribute('配对码暂时无法生成，请重试。')
}

export function revokeFailure(code: string): string {
  if (code === 'node_not_revocable') return uiAttribute('当前主机不能撤销配对。')
  if (code === 'node_not_found') return uiAttribute('未找到这台电脑。')
  return uiAttribute('未能撤销配对，请重试。')
}
