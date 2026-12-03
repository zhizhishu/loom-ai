// 线 S（S2 前端）分享合同的瘦客户端层。后端由 S1 的 `crates/loom-web/src/shares.rs` 实现，
// 字段以 `_artifacts/wave3-s/s1-contract.md` / `s2-contract.md` 为准；解析按单一格式收敛
//（时间一律 ISO 字符串或 null，不收数字时间戳、不做别名兼容），后端字段收敛时只改这里。
//
// 安全纪律（照 mikka-current@1cdc4575 lib/artifacts/store.ts:257-296）：服务端只存 token 的
// SHA-256，明文链接只在创建响应出现一次；这里提供「仅内存、按端口隔离」的链接记忆——
// 以 SharesApi 实例（WeakMap）为界，登录/换账号产生新端口后旧链接记忆自然失效，
// 不会跨成员串链；同一会话内重复复制不重发创建请求，也不假装能从哈希找回链接。
import type { OpenFilePreviewRequest } from '@contracts'

/** 分享来源：既有授权文件预览来源（S1 按同一身份解析，不收裸路径），或任务成果。 */
export type ShareSource = OpenFilePreviewRequest | { kind: 'artifact'; missionId: string; artifactId: string }

/** 过期档位（宝宝拍板）：1 / 7 / 30 天，或永不过期。 */
export type ShareExpiryDays = 1 | 7 | 30 | null

/** 分享种类：成果（显示最新版）、副本（冻结）、网页（成果里可沙箱展示的单文件网页）。 */
export type ShareKind = 'artifact' | 'copy' | 'page'

/** `GET /api/v1/shares` 的一行投影（S1 合同）：绝不包含明文 token，也不回显来源
 *  （“同一内容的已有分享”只按 id 核对：重开弹窗时对记忆链接重读列表）。 */
export interface ShareRow {
  id: string
  kind: ShareKind
  title: string
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
  /** 副本分享的冻结清单校验值（L06 终端对拍用），成果/网页分享没有。 */
  snapshotDigest?: string
  /** 副本分享的文件数；成果/网页分享没有。 */
  fileCount?: number
}

/** 创建响应：`url` 是站内路径（`/s/<token>`），明文只在这一次出现；`token` 是合同里的可选回传。 */
export interface ShareCreation {
  share: ShareRow
  url: string
}

/** 分享端口：只有 Web 接线注入（`business-environment.shares`）；桌面版恒缺省、不出现分享入口。
 *  实例身份就是会话身份：WeakMap 记忆以它为键，退出登录/换账号后旧记忆不可达。 */
export interface SharesApi {
  list(): Promise<ShareRow[]>
  /** 成果分享：链接始终显示最新版。 */
  create(source: ShareSource, expiresInDays: ShareExpiryDays): Promise<ShareCreation>
  /** 副本分享：服务端冻结副本，链接固定为分享那一刻的内容。 */
  createCopy(source: ShareSource, expiresInDays: ShareExpiryDays): Promise<ShareCreation>
  revoke(id: string): Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function readShareKind(value: unknown): ShareKind | null {
  return value === 'artifact' || value === 'copy' || value === 'page' ? value : null
}

/** 合同时间只有一种形状：非空 ISO 字符串或 null。不收数字，不做别名。 */
function readShareTimestamp(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

export function readShareRow(value: unknown): ShareRow | null {
  if (!isRecord(value)) return null
  const id = typeof value.id === 'string' && value.id !== '' ? value.id : null
  const kind = readShareKind(value.kind)
  const createdAt = readShareTimestamp(value.createdAt)
  // id/kind/createdAt 是合同必填；缺一个就整行不画，不猜形状。
  if (id === null || kind === null || createdAt === null) return null
  const row: ShareRow = {
    id,
    kind,
    title: typeof value.title === 'string' ? value.title : '',
    createdAt,
    expiresAt: readShareTimestamp(value.expiresAt),
    revokedAt: readShareTimestamp(value.revokedAt),
  }
  if (typeof value.snapshotDigest === 'string' && value.snapshotDigest !== '') row.snapshotDigest = value.snapshotDigest
  if (typeof value.fileCount === 'number' && Number.isFinite(value.fileCount)) row.fileCount = value.fileCount
  return row
}

export function readShareRows(value: unknown): ShareRow[] {
  if (!Array.isArray(value)) return []
  return value.map(row => readShareRow(row)).filter((row): row is ShareRow => row !== null)
}

export function readShareCreation(value: unknown): ShareCreation | null {
  if (!isRecord(value)) return null
  const share = readShareRow(value.share)
  if (share === null) return null
  // 合同：url 是 `/s/<token>` 形状的站内路径；`token` 是可选回传，两者必有其一。
  const url = typeof value.url === 'string' && value.url.startsWith('/s/') ? value.url
    : typeof value.token === 'string' && value.token !== '' ? `/s/${value.token}` : null
  return url === null ? null : { share, url }
}

/** 合同时间的唯一解析入口：ISO 字符串 → 毫秒；读不出就不显示时间。 */
export function shareTimestampMs(value: string | null | undefined): number | null {
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

export type ShareStatus = 'active' | 'expired' | 'revoked'

/** 撤销优先于过期：同一行两个时间都有时，按「已停止」显示。 */
export function shareStatus(row: ShareRow, now: number): ShareStatus {
  if (row.revokedAt !== null) return 'revoked'
  const expiresAt = shareTimestampMs(row.expiresAt)
  if (expiresAt !== null && expiresAt <= now) return 'expired'
  return 'active'
}

/** 展示时间的统一格式（与 ArtifactView 文档元信息同一处理）。 */
export function formatShareTime(value: string | null | undefined): string {
  const ms = shareTimestampMs(value)
  if (ms === null) return ''
  return new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/** 站内路径 → 绝对链接：origin 尾斜杠归一，路径原样。 */
export function absoluteShareUrl(url: string, origin: string): string {
  return `${origin.replace(/\/+$/, '')}${url}`
}

/** 来源的稳定键：键序无关的 JSON（用于「同一来源」匹配与链接记忆）。 */
export function stableSourceKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => stableSourceKey(item)).join(',')}]`
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableSourceKey(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** 弹窗里的来源模式：成果走最新版，其余走副本冻结。 */
export function shareSourceMode(source: ShareSource): 'artifact' | 'copy' {
  return source.kind === 'artifact' ? 'artifact' : 'copy'
}

/**
 * 明文链接只留内存、按端口（SharesApi 实例）隔离：登录/换账号由接线层新建端口，
 * 旧端口的记忆随 WeakMap 不可达，绝不跨会话/跨成员复用；单个端口内最多记 16 条，
 * 同一来源再次打开弹窗复用同一次创建，不重发创建请求，也不写任何浏览器存储。
 */
const rememberedLinks = new WeakMap<object, Map<string, ShareCreation>>()
function linksFor(api: object): Map<string, ShareCreation> {
  let map = rememberedLinks.get(api)
  if (map === undefined) { map = new Map(); rememberedLinks.set(api, map) }
  return map
}
export function rememberShareCreation(api: object, source: ShareSource, creation: ShareCreation): void {
  const map = linksFor(api)
  map.set(stableSourceKey(source), creation)
  while (map.size > 16) map.delete(map.keys().next().value!)
}
export function rememberedShareCreation(api: object, source: ShareSource): ShareCreation | null {
  return linksFor(api).get(stableSourceKey(source)) ?? null
}
export function forgetShareCreation(api: object, source: ShareSource): void {
  linksFor(api).delete(stableSourceKey(source))
}

/**
 * 公开页（匿名）响应，单一格式合同（s2-contract.md，S1 按此实现）：
 * `title` 人话标题；`kind` 分享种类；`markdown` 成果正文（kind=artifact）；
 * `framePath` 沙箱 frame 的站内路径（kind=page，`/s/<token>/frame`）；
 * `entries` 副本冻结清单（kind=copy，递归扁平），每条 `href` 是 S1 提供的
 * 站内内容端点（只接受 `/` 开头，前端不拼 URL、不接受任意地址）。
 */
export interface PublicShareEntry {
  name: string
  size: number | null
  directory: boolean
  href: string | null
}

export interface PublicShareContent {
  title: string
  kind: ShareKind | null
  markdown: string | null
  framePath: string | null
  entries: PublicShareEntry[]
}

export function readPublicShare(value: unknown): PublicShareContent | null {
  if (!isRecord(value)) return null
  const framePath = typeof value.framePath === 'string' && value.framePath.startsWith('/') ? value.framePath : null
  const markdown = typeof value.markdown === 'string' ? value.markdown : null
  const entries: PublicShareEntry[] = []
  if (Array.isArray(value.entries)) {
    for (const entry of value.entries) {
      if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name === '') continue
      const href = typeof entry.href === 'string' && entry.href.startsWith('/') ? entry.href : null
      entries.push({
        name: entry.name,
        size: typeof entry.size === 'number' && Number.isFinite(entry.size) ? entry.size : null,
        directory: entry.directory === true,
        href,
      })
    }
  }
  return {
    title: typeof value.title === 'string' ? value.title : '',
    kind: readShareKind(value.kind),
    markdown,
    framePath,
    entries,
  }
}
