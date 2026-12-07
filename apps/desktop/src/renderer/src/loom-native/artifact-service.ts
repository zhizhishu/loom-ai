import type {
  LoomAcceptanceCriterion,
  LoomAcceptanceCriterionResult,
  LoomArtifactPreviewResult,
  LoomArtifactPptxPreview,
  LoomDispatch,
  LoomReviewRecordInput,
  LoomReviewRecordReceipt,
  LoomTaskStatus
} from '@contracts'
// 只借类型：ThreadClient 是已认证的 Core 通道，这里不发任何自制 RPC。
import type { ThreadClient } from '../camp-client'
import { readErrorMessage } from '../error-message'
import {
  loomCandidateAcceptable,
  loomCandidateVersions,
  loomStageReviewFreshness,
  loomStageReviewLatest,
  loomVersionLabel
} from '../loom-control-model'
import type {
  ArtifactSelection,
  LoomArtifact,
  LoomCandidate,
  LoomReview,
  LoomTask,
  LoomVerification,
  WorkBundle,
  WorkControlFacts
} from './types'
import { uiAttribute } from '../interface-language'

/**
 * 成果浮层的数据层：纯函数 + 两个真实 Core 调用，不含 React、不含样式、不 import 任何旧界面组件。
 * 这里唯一的「事实来源」是预览回执与已记录的候选/评审/核验投影，不编正文、不编验收结论。
 */

/** RPC 端口：只要求 request，方便把 useThreadClient() 的返回直接传进来。 */
export type LoomRpc = Pick<ThreadClient, 'request'>

/**
 * Core 在 `loom.artifact.preview` 结果上追加的两个字段（S3 cross-worker 协议）。
 * 合同包由 Core 侧单独拥有，本轮不改 `@contracts`，这里用本地结构化扩展对齐；
 * `crates/loom-web/src/operations.rs` 的 `LoomArtifactPreview` 白名单同步放行这两个字段。
 */
export type LoomArtifactPreviewPayload = LoomArtifactPreviewResult & {
  /** 原件字节（标准 base64）：docx 转 PDF 前的 docx、pptx 的原始 pptx。 */
  originalBytesBase64?: string | null
  /** 预览降级原因（缺 LibreOffice、转换失败等）：有它时没有可用的转换产物。 */
  previewError?: string | null
}

/** 界面手里的原件字节：转换产物（docx→PDF）和逐页截图（pptx）都不是原件本身。 */
export type ArtifactOriginal = { bytes: Uint8Array }

/** 一次预览的在途/结果状态；错误独立保留，可单条重试，不折算成「没有归档」。 */
export type ArtifactPreviewState =
  | { status: 'reading' }
  | { status: 'ready'; text: string }
  /** `converted` 表示当前字节是 Core 转出的 PDF（docx），原件另放在 `original`。 */
  | { status: 'media'; media: ArtifactMedia; original?: ArtifactOriginal; converted?: true }
  | { status: 'pptx'; pptx: LoomArtifactPptxPreview; original?: ArtifactOriginal }
  | { status: 'unavailable'; reason: 'too_large' | 'binary' | 'not_archived'; original?: ArtifactOriginal }
  | { status: 'error'; message: string; original?: ArtifactOriginal }

/** Core 归一后的媒体类型：白名单与 Core 一一对应，多一个都不认。 */
export type ArtifactMediaType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif'
  | 'application/pdf'
  | 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  | 'video/mp4'
  | 'video/quicktime'
  | 'video/webm'
  | 'video/x-matroska'

/** 媒体预览：图片/视频走 Blob，PDF/表格走各自查看器；字节是 Core 归档字节的解码结果。 */
export type ArtifactMedia = {
  mediaType: ArtifactMediaType
  kind: 'image' | 'pdf' | 'spreadsheet' | 'video'
  bytes: Uint8Array
}

const ARTIFACT_MEDIA_TYPES: readonly ArtifactMediaType[] = [
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska'
]

/**
 * 只认白名单里的规范化媒体类型。返回值不认识（含缺字段、`null`、拼错的类型、svg/html）
 * 时给 null，调用方据此走文本逻辑或直接报读失败，绝不按「大约像图片」放行。
 */
export function normalizeArtifactMediaType(value: unknown): ArtifactMediaType | null {
  if (typeof value !== 'string') return null
  return ARTIFACT_MEDIA_TYPES.find(entry => entry === value) ?? null
}

/** 图片、视频、PDF 与表格在界面上是不同渲染路径，判定只在这里做一次。 */
export function artifactMediaKind(mediaType: ArtifactMediaType): 'image' | 'pdf' | 'spreadsheet' | 'video' {
  if (mediaType === 'application/pdf') return 'pdf'
  if (mediaType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'spreadsheet'
  return mediaType.startsWith('video/') ? 'video' : 'image'
}

/**
 * 标准 base64 → 字节。任何不合法的输入都返回 null，调用方必须当读失败处理：
 * 这里不做「尽量解码」，也不吞掉长度错误，否则半张图会被当成整张展示。
 */
export function decodeArtifactBase64(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) return null
  // 标准字母表 + 只在末尾出现的 padding：`atob` 对多数坏输入已经会抛，这是第二道门。
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) return null
  if (typeof atob !== 'function') return null
  let binary: string
  try {
    binary = atob(value)
  } catch {
    return null
  }
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** 文件名主标题：只取路径最后一段，不显示整条相对路径。 */
export function artifactFileName(relativePath: string): string {
  const name = relativePath.split(/[\\/]/u).filter(part => part !== '').pop() ?? relativePath
  return name === '' ? relativePath : name
}

/**
 * 正文渲染方式：Markdown 走 ReactMarkdown，网页（Canvas 单文件页面）有隔离预览与源码两态，
 * 其余一律按纯文本进 pre。判定只看路径末尾的扩展名（`dir.html/notes.txt` 仍是文本）。
 */
export type ArtifactPreviewKind = 'markdown' | 'html' | 'text'

export function artifactPreviewKind(relativePath: string): ArtifactPreviewKind {
  if (/\.(md|markdown|mdx)$/iu.test(relativePath)) return 'markdown'
  // `.html` 与 `.htm` 同义，大小写不敏感；Core 不在媒体白名单里，所以网页正文是归档文本。
  return /\.html?$/iu.test(relativePath) ? 'html' : 'text'
}

/**
 * 网页成果隔离预览的 iframe sandbox：只放行脚本，其他 capability 一个不给。
 *
 * Canvas 类单文件网页靠运行时脚本把界面挂上去（React 之类），没有脚本就是一片空白，
 * 所以脚本必须在；但永远不加 `allow-same-origin`——那等于把不透明来源变回应用来源，
 * 也就丢掉了这一层的全部意义。表单、弹窗、原生弹窗、顶层跳转与下载也一律不放。
 *
 * 能力档位与公开分享页的沙箱帧一致（`apps/web/src/SharePage.tsx:74` 的 `sandbox="allow-scripts"`
 * 加 `crates/loom-web/src/lib.rs:944-945` 的画布 CSP）：脚本能跑，但读不到应用的同源存储、
 * cookie 与 DOM。本地文件预览（`HtmlFileViewer.tsx:163`，独立 preview 源上的
 * `allow-scripts allow-same-origin`）不受影响，也不向这里借口子。
 */
export const ARTIFACT_HTML_FRAME_SANDBOX = 'allow-scripts'

/**
 * srcdoc 拿不到响应头，所以把公开分享页画布帧的策略写进文档本身（`crates/loom-web/src/lib.rs:944-945`），
 * 只去掉 meta 策略里本来就会被忽略的 `sandbox` / `frame-ancestors`：
 * 内联脚本与内联样式可用（Canvas 单文件），其余外部资源一律不许——图片/字体/媒体只认
 * `data:` 与 `blob:`，连接、表单提交与 base 改写全部关掉，所以 CDN、远程图片与接口请求都进不来。
 * 策略是固定常量，不随文件内容变化；这里只做字符串前缀，不解析、不改写、不重排原件字节。
 */
export const ARTIFACT_HTML_FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'"

/**
 * iframe 的 srcdoc 载荷：固定 doctype + 固定 CSP meta + 原件文本。
 * doctype 在最前面，文档进标准模式；原件自带 doctype 时它只是后面一个被忽略的 token，
 * 原件文本依然自第一字节起原样跟在后头（不改写、不重排）。
 */
export function artifactHtmlFrameDocument(text: string): string {
  return `<!doctype html>\n<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_HTML_FRAME_CSP}">\n${text}`
}

/**
 * 归档相对路径 → 会话工作区引用，只给「当前工作区网页预览」用。
 *
 * 语义：Core 登记时已把 `relativePath` 收窄成不离开 Mission 工作区的相对路径
 * （`crates/loom-core/src/loom.rs:3106-3140`），这里再挡一次绝对路径、盘符、`..`、`.`、
 * 空段与 NUL，可疑字符串一律不给入口；真正的授权仍由 Main 的文件预览服务重做，
 * 这个函数不承担任何权限判断。返回的是「工作区里的同名路径」，不是归档字节。
 */
export function artifactWorkspaceReference(relativePath: string): string | null {
  const reference = relativePath.trim().replace(/\\/gu, '/')
  if (reference === '' || reference.length > 4096 || reference.includes('\u0000')) return null
  if (reference.startsWith('/') || /^[A-Za-z]:/u.test(reference)) return null
  const segments = reference.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return null
  return segments.join('/')
}

/** 字节数只换单位，不回写、不取整成「看起来更整」的值。 */
export function artifactSizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

/**
 * 预览回执 → 界面状态。只认契约里的取值：形状不认识就是读失败，
 * 绝不把「读不到」伪装成 not_archived。
 *
 * 优先级是刻意的：Core 命中媒体白名单就只给 `bytesBase64`，所以媒体分支必须排在
 * 文本之前——即便字节恰好是 UTF-8 也走媒体，不能退回文本。媒体命中了却没有可用字节
 * 就是读失败，不猜测、不降级成文本。
 */
/** 扩展名判定：仅 docx 的在线预览是 Core 用 LibreOffice 转出的 PDF，不是原件。 */
export function isConvertedWordPreview(relativePath: string): boolean {
  const name = relativePath.split(/[\\/]/u).filter(part => part !== '').pop() ?? relativePath
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return false
  const extension = name.slice(dot + 1).toLowerCase()
  return extension === 'docx'
}

/**
 * PDF 文件头 `%PDF-`：转换产物必须自己证明是 PDF，绝不把 docx 二进制喂给 pdf.js。
 * 上游同一判据见 DSH `packages/skill/skill-office/assets/office/SKILL.md`
 * （PDF 导出后先确认非空且以 `%PDF-` 开头，SHA 3a3519f292c0a15a2567c56c48adc314d8177cbf）。
 */
export function hasPdfMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 5
    && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d
}

/** 原件只认严格标准 base64；解不开就没有原件可下载，绝不放半份文件出去。 */
function decodeArtifactOriginal(value: unknown): ArtifactOriginal | null {
  const bytes = decodeArtifactBase64(value)
  return bytes === null || bytes.length === 0 ? null : { bytes }
}

/** 原件是可选事实：没有就不写这个键，旧回执的形状保持不变。 */
function withOriginal(original: ArtifactOriginal | null): { original?: ArtifactOriginal } {
  return original === null ? {} : { original }
}

/**
 * DOCX 的媒体分支（DSH ui-sidebar-documentpreview `src/client/office/index.ts` 的同一分流：
 * Office 文档走 Host 转出的 PDF，再进既有 PDF 查看器）。Core 成功时 `bytesBase64` 是真正的 PDF
 * （mediaType=application/pdf）；失败时没有 PDF 字节，只有 `previewError` 与原件。
 * 媒体类型与文件头双证，原件永远不走 PDF 查看器。
 */
function convertedWordPreviewState(
  result: LoomArtifactPreviewPayload,
  original: ArtifactOriginal | null,
  previewError: string | null
): ArtifactPreviewState {
  const mediaType = normalizeArtifactMediaType(result.mediaType)
  const bytes = decodeArtifactBase64(result.bytesBase64)
  if (mediaType === 'application/pdf' && bytes !== null && bytes.length > 0 && hasPdfMagic(bytes)) {
    return { status: 'media', media: { mediaType, kind: 'pdf', bytes }, converted: true, ...withOriginal(original) }
  }
  // 失败原因按可诊断性排序：Core 的原话 > 类型不对 > 没有字节 > 文件头不对。
  const message = previewError
    ?? (mediaType !== null && mediaType !== 'application/pdf'
      ? 'DOCX 预览只能渲染 Core 转出的 PDF。'
      : bytes === null || bytes.length === 0
        ? 'DOCX 转换没有返回可用的 PDF 字节。'
        : 'DOCX 转换产物没有 PDF 文件头，已停止渲染。')
  return { status: 'error', message, ...withOriginal(original) }
}

/**
 * 预览回执 → 界面状态。只认契约里的取值：形状不认识就是读失败，
 * 绝不把「读不到」伪装成 not_archived。
 *
 * 优先级是刻意的：Core 命中媒体白名单就只给 `bytesBase64`，所以媒体分支必须排在
 * 文本之前——即便字节恰好是 UTF-8 也走媒体，不能退回文本。媒体命中了却没有可用字节
 * 就是读失败，不猜测、不降级成文本。docx 有单独分支：它的 `bytesBase64` 是转换产物。
 */
export function previewStateFromResult(result: LoomArtifactPreviewPayload): ArtifactPreviewState {
  const reason = result.unavailableReason
  const original = decodeArtifactOriginal(result.originalBytesBase64)
  if (reason === 'too_large' || reason === 'binary' || reason === 'not_archived') {
    return { status: 'unavailable', reason, ...withOriginal(original) }
  }
  if (result.pptxPreview && typeof result.pptxPreview === 'object') {
    return { status: 'pptx', pptx: result.pptxPreview, ...withOriginal(original) }
  }
  const previewError = typeof result.previewError === 'string' && result.previewError.trim() !== ''
    ? result.previewError.trim() : null
  if (isConvertedWordPreview(result.relativePath)) {
    return convertedWordPreviewState(result, original, previewError)
  }
  const mediaType = normalizeArtifactMediaType(result.mediaType)
  if (mediaType !== null) {
    const bytes = decodeArtifactBase64(result.bytesBase64)
    if (bytes === null || bytes.length === 0) {
      return { status: 'error', message: '媒体预览没有可用的归档字节', ...withOriginal(original) }
    }
    return { status: 'media', media: { mediaType, kind: artifactMediaKind(mediaType), bytes }, ...withOriginal(original) }
  }
  if (typeof result.text === 'string') return { status: 'ready', text: result.text }
  return { status: 'error', message: '预览没有返回正文', ...withOriginal(original) }
}

/** 下载载荷：文件名只跟真实文件走，PDF 转换产物不会被命名成 .docx。 */
export type ArtifactDownload = {
  name: string
  mediaType: string
  bytes: Uint8Array
  /** original = Core 另给的原件字节（转换/逐页预览之外的那份文件）。 */
  source: 'original' | 'archived'
}

/** 原件按二进制交付：文件名扩展名说了算，不猜 Blob 类型。 */
const ORIGINAL_DOWNLOAD_MEDIA_TYPE = 'application/octet-stream'

/**
 * 下载与预览分开：有原件就只下发原件。
 * - 文本：正文按 UTF-8 原件下发（与既往行为一致）
 * - 媒体：普通媒体字节就是原件；docx 的 PDF 只是渲染代理，没有原件时宁可不给下载
 * - pptx：逐页 JPEG 不是原件，只有原件可下载（ready/失败/缺依赖都一样）
 * - error：Core 给了原件就仍可下载
 */
export function artifactDownload(preview: ArtifactPreviewState, fileName: string): ArtifactDownload | null {
  if (preview.status === 'ready') {
    return { name: fileName, mediaType: 'text/plain;charset=utf-8', bytes: new TextEncoder().encode(preview.text), source: 'archived' }
  }
  if (preview.status === 'media') {
    if (preview.original !== undefined) {
      return { name: fileName, mediaType: ORIGINAL_DOWNLOAD_MEDIA_TYPE, bytes: preview.original.bytes, source: 'original' }
    }
    return preview.converted === true
      ? null
      : { name: fileName, mediaType: preview.media.mediaType, bytes: preview.media.bytes, source: 'archived' }
  }
  if (preview.status === 'pptx' || preview.status === 'unavailable' || preview.status === 'error') {
    return preview.original === undefined
      ? null
      : { name: fileName, mediaType: ORIGINAL_DOWNLOAD_MEDIA_TYPE, bytes: preview.original.bytes, source: 'original' }
  }
  return null
}

/** 真实预览调用：loom.artifact.preview。只读已归档文本，不写任何核验/验收状态。 */
export async function readArtifactPreview(
  rpc: LoomRpc,
  missionId: string,
  artifactId: string
): Promise<ArtifactPreviewState> {
  try {
    const result = await rpc.request<LoomArtifactPreviewPayload>('loom.artifact.preview', {
      missionId,
      artifactId
    })
    return previewStateFromResult(result)
  } catch (error) {
    return { status: 'error', message: readErrorMessage(error, '读取正文失败') }
  }
}

/** 展示用：去掉正文开头的第一个 H1，浮层已经有自己的文档标题，不重复渲染两级标题。 */
export function stripLeadingHeading(text: string): string {
  const match = /^\s*#\s+.*(?:\r?\n|$)[ \t]*(?:\r?\n)?/u.exec(text)
  if (match === null) return text
  return text.slice(match[0].length)
}

/** 任务状态：枚举是英文标识，界面只显示翻译后的说法，data-state 保留原值。 */
export function taskStatusLabel(status: LoomTaskStatus): string {
  switch (status) {
    case 'draft': return '草稿'
    case 'ready': return '就绪'
    case 'blocked': return '阻塞'
    case 'in_review': return '待审'
    case 'done': return '已完成'
    case 'canceled': return '已取消'
    default: return status
  }
}

/** 核验/验收徽章文案；未知取值原样显示，不丢信息。 */
export function verificationLabel(state: LoomCandidate['verificationStatus']): string {
  return state === 'verified' ? '已核验' : state === 'failed' ? '核验失败' : '未核验'
}

export function acceptanceLabel(state: LoomCandidate['acceptanceStatus']): string {
  return state === 'accepted' ? '已验收' : state === 'rejected' ? '已驳回' : '待验收'
}

// ------------------------------------------------------ artifact review status (M7-C)

/**
 * 成果状态。判定顺序移植上游 `lib/factory/artifact-review.ts`
 * （终局 → 受阻 → 返工 → 等你的审查 → 还没交付），事实源换成 LOOM 契约：
 * 任务状态、候选不可变的验收状态、人工验收记录、控制投影里的阶段审查与派发。
 *
 * - `none`：还没有成果侧结论（卡片沿用任务状态本身）。
 * - `preparing`：准备中——候选已登记，归档成果还没出现。
 * - `ready`：已归档——有这份成果，但不是当前可验收的那一版（没有候选持有它，或它是历史版本）。
 * - `reviewing`：审查中——助手阶段审查还没交回结论，或控制事实还没读到。
 * - `fixing`：返工中——链头候选被要求返工/被人工退回，助手正在改。
 * - `review`：等你——审查结论已交回，等你的验收。
 * - `accepted`：已接受。
 * - `blocked`：受阻——任务阻塞（含 Core 只写在任务上的阻塞原因），
 *   或当前授权下的阶段审查结论就是阻塞。
 */
export type ArtifactReviewKind =
  | 'none'
  | 'preparing'
  | 'ready'
  | 'reviewing'
  | 'fixing'
  | 'review'
  | 'accepted'
  | 'blocked'

const ARTIFACT_REVIEW_LABEL: Record<ArtifactReviewKind, string> = {
  none: '',
  preparing: '准备中',
  ready: '已归档',
  reviewing: '审查中',
  fixing: '返工中',
  review: '等你',
  accepted: '已接受',
  blocked: '受阻'
}

/**
 * 人工验收被 Core 拒绝后的界面文案。LOOM_TASK_NOT_IN_REVIEW 换成能指导下一步的中文：
 * 任务已不在待验收状态（例如被阶段审查改成 BLOCKED），刷新后应按受阻/返工处理。
 */
export function artifactReviewRejectionMessage(code: string, message: string): string {
  if (code === 'LOOM_TASK_NOT_IN_REVIEW') {
    return uiAttribute('任务已不在待验收状态，当前不能验收。请刷新记录，按受阻或返工状态处理。')
  }
  return uiAttribute('无法保存：{0}', message)
}

/** 界面文案；`none` 没有话可说，调用方据此不渲染状态位。 */
export function artifactReviewLabel(kind: ArtifactReviewKind): string {
  const label = ARTIFACT_REVIEW_LABEL[kind]
  return label === '' ? '' : uiAttribute(label)
}

/** 状态色调（上游 artifactReviewDot）：amber 等你、grey 在办、purple 已接受、red 受阻。 */
export function artifactReviewTone(kind: ArtifactReviewKind): 'warning' | 'neutral' | 'merged' | 'destructive' | null {
  if (kind === 'review') return 'warning'
  if (kind === 'reviewing' || kind === 'fixing') return 'neutral'
  if (kind === 'accepted') return 'merged'
  if (kind === 'blocked') return 'destructive'
  return null
}

/** 某候选上最新一条人工验收记录；按 reviewedAt，平手取数组靠后的一条（与阶段审查同规则）。 */
export function latestCandidateReview(reviews: readonly LoomReview[], candidateId: string): LoomReview | null {
  if (!Array.isArray(reviews)) return null
  const time = (review: LoomReview): number => {
    const value = Date.parse(review.reviewedAt)
    return Number.isNaN(value) ? -Infinity : value
  }
  return reviews
    .filter(review => review.candidateId === candidateId)
    .reduce<LoomReview | null>((latest, review) =>
      latest === null || time(review) >= time(latest) ? review : latest, null)
}

/** 只有 `waiting`/`dispatched` 才算还在办；settled/blocked/cancelled 都已有结局。 */
function dispatchInFlight(
  dispatches: readonly LoomDispatch[] | undefined,
  taskId: string | null,
  kind: LoomDispatch['kind'],
  candidateId: string | null
): boolean {
  if (taskId === null || !Array.isArray(dispatches)) return false
  return dispatches.some(dispatch => dispatch.taskId === taskId
    && dispatch.kind === kind
    && (dispatch.status === 'waiting' || dispatch.status === 'dispatched')
    && (dispatch.candidateId === null || candidateId === null || dispatch.candidateId === candidateId))
}

/** 控制事实只有 `observed` 才能用来下结论；未知一律不外推。 */
function observedControl(control: WorkControlFacts | undefined): (WorkControlFacts & { status: 'observed' })['snapshot'] | null {
  return control?.status === 'observed' ? control.snapshot : null
}

export type ArtifactReviewInput = {
  /** 这个任务已经有归档成果（候选的证据确实在归档里） */
  hasArtifact: boolean
  taskId: string | null
  taskStatus: LoomTaskStatus | null
  /**
   * 任务上的阻塞原因。Core 的派发预算耗尽、前置结果未知、审查者不可用只写这里，
   * 并不改任务状态——不读它就会把真的受阻说成在办。
   */
  blockedReason?: string | null
  /** 成果归属候选；没有候选引用这份证据时为 null */
  candidate: LoomCandidate | null
  /** 候选是否返工链链头；历史版本恒为 false */
  latest: boolean
  /** 这个任务的人工验收记录（按候选筛选最新一条） */
  reviews?: readonly LoomReview[]
  /** 控制／阶段审查事实；缺省＝尚未读取，不得外推 */
  control?: WorkControlFacts
}

/**
 * 成果状态：纯函数，只读真实投影。
 *
 * 关键约束（与 types.ts 的控制事实约定一致）：读不到控制事实时，候选的 `pending`
 * 绝不外推成「等你」——那时只能说「审查中」，因为助手审查的结论还没读到。
 */
export function artifactReviewKind(input: ArtifactReviewInput): ArtifactReviewKind {
  const { taskStatus, candidate, latest } = input
  const snapshot = observedControl(input.control)
  const candidateId = candidate?.candidateId ?? null
  const review = candidateId === null ? null : latestCandidateReview(input.reviews ?? [], candidateId)
  const stageReview = candidateId === null || snapshot === null
    ? null
    : loomStageReviewLatest(snapshot.stageReviews, candidateId)
  // 旧授权下的阶段审查结论已被新授权取代：只作历史，不当现在的判定。
  const stale = stageReview !== null && loomStageReviewFreshness(stageReview, snapshot?.policy ?? null) === 'stale'

  // 1. 人工终判已经成立（接受是永久的，历史版本同样算已接受）。它排在最前，因为 Core 的
  //    接受只把任务改成 DONE（loom.rs review_record），并**不清**任务上残留的 dispatch
  //    阻塞原因；反过来 dispatch 只写原因、不改任务状态，也从不碰 DONE 任务。
  //    两者同时出现时，真实的终局是「已接受」——照上游的顺序，完成优先于受阻。
  if (candidate !== null && (candidate.acceptanceStatus === 'accepted' || review?.verdict === 'accepted')) return 'accepted'
  // 2. 任务阻塞是当下的真事实：卡片不因候选还在等验收就藏起来。任务状态是阻塞，或 Core
  //    只写了阻塞原因（派发/返工预算耗尽、前置结果未知、审查者不可用）都算受阻。
  if (taskStatus === 'blocked' || (input.blockedReason ?? '').trim() !== '') return 'blocked'
  // 3. 已取消的工作不再向人要验收。
  if (taskStatus === 'canceled') return 'none'
  // 4. 当前授权下的阶段审查判了阻塞：这也是受阻。
  if (stageReview !== null && !stale && stageReview.verdict === 'blocked') return 'blocked'
  // 5. 还没有归档成果：候选已登记就是「准备中」，否则沿用任务状态本身。
  if (!input.hasArtifact) return candidate !== null ? 'preparing' : 'none'
  // 6. 有成果但没有可验收的候选，或它是历史版本：已归档，不归当前工作。
  //    返工与审查只属于链头；旧版本不能被接受，也不该冒充正在返工。
  if (candidate === null || !latest) return 'ready'
  // 7. 返工中：人工退回、当前授权要求返工，或返工派发还在办。
  if (candidate !== null && (candidate.acceptanceStatus === 'rejected' || review?.verdict === 'rejected')) return 'fixing'
  if (stageReview !== null && !stale && stageReview.verdict === 'request_changes') return 'fixing'
  if (dispatchInFlight(snapshot?.dispatches, input.taskId, 'rework', candidateId)) return 'fixing'
  // 8. 助手审查还在办：不归你处理，也绝不说「等你」。
  if (dispatchInFlight(snapshot?.dispatches, input.taskId, 'review', candidateId)) return 'reviewing'
  // 9. 控制事实还没读到：pending 不外推成「等你」。
  if (snapshot === null) return 'reviewing'
  // 10. 当前授权指定了独立审查者，却还没交回当前授权下的结论：审查中。
  if (snapshot.policy !== null
    && snapshot.policy.taskIds.includes(input.taskId ?? '')
    && (stageReview === null || stale)) return 'reviewing'
  // 11. 审查结论已交回（通过），或这份工作没有机器审查：等你。
  return 'review'
}

/**
 * 浮层上下文里唯一的一份事实：绑定「拥有这份证据的那个候选」，不换成链头。
 * 看历史版本的正文时，候选仍是当初产出它的那一版，latest=false 因此关掉接受入口。
 */
export type ArtifactCandidateFacts = {
  /** 证据归属候选；没有候选引用这份产物时为 null */
  candidate: LoomCandidate | null
  task: LoomTask | null
  review: LoomReview | null
  verification: LoomVerification | null
  /** 该候选在返工链上的版本号；无候选为 null */
  version: number | null
  /** 是否链头。历史版本恒为 false */
  latest: boolean
  /** 可写入验收的唯一条件：链头 + 尚未有评审 */
  reviewable: boolean
  /** 逐条验收标准：一律取候选自己钉住的快照，不读计划现值 */
  criteria: readonly LoomAcceptanceCriterion[]
  criteriaVersion: string
  /** 成果状态（M7-C）：只描述位置，不接管可写入口 */
  reviewKind: ArtifactReviewKind
}

export function artifactCandidateFacts(
  bundle: WorkBundle,
  artifact: LoomArtifact,
  preferred: LoomCandidate | null
): ArtifactCandidateFacts {
  const owners = bundle.candidates.filter(candidate => candidate.evidenceIds.includes(artifact.artifactId))
  // 优先沿用调用方选中的候选（必须它自己也拥有这份证据），否则取最新的拥有者。
  // 两个分支都在「拥有该证据」的集合内，不跨证据换候选。
  const preferredOwner = preferred === null ? undefined : owners.find(entry => entry.candidateId === preferred.candidateId)
  const owner: LoomCandidate | null = preferredOwner !== undefined ? preferredOwner
    : owners.reduce<LoomCandidate | null>((newest, entry) => newest === null || newest.createdAt < entry.createdAt ? entry : newest, null)
  const versions = loomCandidateVersions(bundle.candidates)
  const latest = owner !== null && loomCandidateAcceptable(versions, owner.candidateId)
  const ownedTaskId = owner?.taskId ?? artifact.taskId
  const task = ownedTaskId === null
    ? null
    : bundle.tasks.find(entry => entry.taskId === ownedTaskId) ?? null
  const review = owner === null
    ? null
    : bundle.reviews.find(entry => entry.candidateId === owner.candidateId) ?? null
  const verification = owner === null
    ? null
    : bundle.verifications.find(entry => entry.candidateId === owner.candidateId) ?? null
  // 这份归档成果确实在这里：状态从真实投影推导，不另存一份。
  const reviewKind = artifactReviewKind({
    hasArtifact: true,
    taskId: ownedTaskId,
    taskStatus: task?.status ?? null,
    blockedReason: task?.blockedReason ?? null,
    candidate: owner,
    latest,
    reviews: bundle.reviews,
    control: bundle.control
  })
  return {
    candidate: owner,
    task,
    review,
    verification,
    version: owner === null
      ? null
      : versions.find(entry => entry.candidateId === owner.candidateId)?.version ?? 1,
    latest,
    // 精确镜像 Core 的验收门（loom.rs review_record）：只有 IN_REVIEW 任务能写人工验收。
    // 投影里的状态是契约的小写拼写；BLOCKED/READY 等一律不可写，不能只靠提交后被拒。
    reviewable: owner !== null && latest && review === null && task?.status === 'in_review',
    criteria: owner?.acceptanceCriteria.criteria ?? [],
    criteriaVersion: owner?.acceptanceCriteria.version ?? '',
    reviewKind
  }
}

/** 版本标签：「v2 · 最新」；没有候选时为 null，界面不显示空标签。 */
export function artifactVersionLabel(facts: ArtifactCandidateFacts): string | null {
  if (facts.candidate === null) return null
  return `${loomVersionLabel(facts.version ?? 1)} · ${uiAttribute(facts.latest ? '最新' : '历史版本')}`
}

/** 一次人工验收的在途表单：勾选集合按 criterionId 记，不依赖数组下标。 */
export type ArtifactReviewDraft = {
  candidateId: string
  verdict: 'accepted' | 'rejected'
  reason: string
  satisfied: readonly string[]
}

export function newReviewDraft(candidateId: string, verdict: 'accepted' | 'rejected'): ArtifactReviewDraft {
  return { candidateId, verdict, reason: '', satisfied: [] }
}

/**
 * 提交门槛：必须写明理由；接受还必须逐条勾满该候选快照里的每条标准。
 * 退回只要求理由，不勾标准也必须能提交——门槛不放宽也不加码。
 */
export function reviewDraftComplete(draft: ArtifactReviewDraft, facts: ArtifactCandidateFacts): boolean {
  if (draft.reason.trim() === '') return false
  if (draft.verdict === 'rejected') return true
  // 空快照时「覆盖每条标准」是空真：这与 Core 的判据一致，不在这里加更严的门槛。
  return facts.criteria.every(criterion => draft.satisfied.includes(criterion.criterionId))
}

/**
 * 提交门槛（prepare 与 submit 共用）：必须写明理由；接受还必须逐条勾满该候选快照里的每条标准。
 * 退回只要求理由。门槛不放宽也不加码。
 */
function reviewSubmissionGuard(facts: ArtifactCandidateFacts, draft: ArtifactReviewDraft): LoomCandidate {
  const candidate = facts.candidate
  if (candidate === null) throw new Error('没有可验收的候选')
  if (draft.candidateId !== candidate.candidateId) throw new Error('验收表单与候选不一致')
  if (!facts.reviewable || !facts.latest) throw new Error('这份成果现在不可验收，请刷新后重试')
  if (!reviewDraftComplete(draft, facts)) throw new Error('请填写理由并逐条确认验收标准')
  return candidate
}

/**
 * 真实写入：loom.review.record。reviewerId 由 Core 从可信身份注入，客户端不发；
 * 这里只发真实候选、该候选钉住的标准版本与逐条结论。
 *
 * @deprecated 无 attempt 的历史用法仅为兼容保留：它每次调用都生成新 commandId，
 * 回执丢失后无法幂等重试。生产写入只能走 prepareArtifactReviewAttempt + 显式
 * attempt 的 send 路径（冻结 payload + 同一 commandId 重试）；未确认 attempt
 * 未清理时不得重新组装提交。
 */
export async function submitArtifactReview(
  rpc: LoomRpc,
  missionId: string,
  facts: ArtifactCandidateFacts,
  draft: ArtifactReviewDraft,
  attempt?: ArtifactReviewAttempt
): Promise<LoomReviewRecordReceipt> {
  const candidate = reviewSubmissionGuard(facts, draft)
  if (attempt !== undefined) {
    if (attempt.missionId !== missionId) throw new Error('冻结的验收attempt属于另一个 Mission')
    if (attempt.candidateId !== candidate.candidateId) throw new Error('冻结的验收attempt指向另一个候选')
    if (draft.candidateId !== attempt.candidateId) throw new Error('验收表单与冻结attempt不一致')
    // 表单内容也必须与冻结 payload 逐字段一致：不一致时拒绝发送，
    // 不静默重发旧内容让用户误以为新理由已保存。
    if (draft.verdict !== attempt.payload.verdict
      || draft.reason.trim() !== attempt.payload.reason
      || attempt.payload.criteriaResults.some(row => row.satisfied !== draft.satisfied.includes(row.criterionId))) {
      throw new Error('验收表单与冻结attempt内容不一致；请取回原attempt，不能静默替换已冻结的理由')
    }
    const outcome = await sendArtifactReviewAttempt(rpc, attempt)
    if (outcome.state === 'completed') {
      discardUnconfirmedReviewAttempt(rpc, attempt, 'confirmed_receipt')
      return outcome.receipt
    }
    if (outcome.state === 'rejected') {
      discardUnconfirmedReviewAttempt(rpc, attempt, 'confirmed_rejection')
      throw new Error(`验收提交被拒绝（${outcome.code}）：${outcome.message}`)
    }
    // 通信未知：attempt 必须留在内存仓里，二次打开取回后重发同一 commandId，不换包。
    throw new Error(outcome.message)
  }
  return rpc.request<LoomReviewRecordReceipt>('loom.review.record', {
    missionId,
    taskId: candidate.taskId,
    candidateId: candidate.candidateId,
    commandId: crypto.randomUUID(),
    acceptanceCriteriaVersion: facts.criteriaVersion,
    verdict: draft.verdict,
    reason: draft.reason.trim(),
    criteriaResults: facts.criteria.map(criterion => ({
      criterionId: criterion.criterionId,
      satisfied: draft.satisfied.includes(criterion.criterionId),
      evidenceIds: [],
      note: null
    }))
  })
}

// ------------------------------------------------------- idempotent review attempt

/** 一次冻结的验收提交：commandId 与完整 payload 组装后不可变，重试只重发同一份。 */
export type ArtifactReviewAttempt = {
  readonly commandId: string
  readonly missionId: string
  readonly candidateId: string
  readonly taskId: string
  /** 冻结自 facts.task?.planId；无 task 时为 null（回执只能按非空形状弱验）。 */
  readonly planId: string | null
  /** 冻结的完整 loom.review.record 载荷；reviewerId 由 Core 注入，客户端从不发送。 */
  readonly payload: LoomReviewRecordInput
}

/** 递归冻结：包括嵌套数组（criteriaResults 行、evidenceIds）在内不留任何可变入口。 */
function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    value.forEach(entry => deepFreeze(entry))
    return Object.freeze(value) as T
  }
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry)
    return Object.freeze(value as T)
  }
  return value
}

/**
 * 组装并冻结一次验收提交：门槛与旧 submit 完全一致，commandId 只在这里生成一次。
 * 返回的 attempt 深度冻结——重试路径没有任何改 payload 或换 commandId 的入口。
 * 不写任何 registry、不发请求；发送交给 sendArtifactReviewAttempt。
 */
export function prepareArtifactReviewAttempt(
  missionId: string,
  facts: ArtifactCandidateFacts,
  draft: ArtifactReviewDraft
): ArtifactReviewAttempt {
  const candidate = reviewSubmissionGuard(facts, draft)
  const payload: LoomReviewRecordInput = {
    missionId,
    taskId: candidate.taskId,
    candidateId: candidate.candidateId,
    commandId: crypto.randomUUID(),
    acceptanceCriteriaVersion: facts.criteriaVersion,
    verdict: draft.verdict,
    reason: draft.reason.trim(),
    criteriaResults: facts.criteria.map(criterion => ({
      criterionId: criterion.criterionId,
      satisfied: draft.satisfied.includes(criterion.criterionId),
      evidenceIds: [],
      note: null
    }))
  }
  return Object.freeze({
    commandId: payload.commandId,
    missionId,
    candidateId: payload.candidateId,
    taskId: payload.taskId,
    planId: facts.task?.planId ?? null,
    payload: deepFreeze({ ...payload }) as LoomReviewRecordInput
  })
}

export type ArtifactReviewSendOutcome =
  | { state: 'completed'; receipt: LoomReviewRecordReceipt }
  | { state: 'rejected'; code: string; message: string }
  | { state: 'unknown'; message: string }

const LOOM_TASK_STATUSES = ['draft', 'ready', 'blocked', 'in_review', 'done', 'canceled'] as const

/** 真合同枚举守卫：全部字面量命中才算合法 taskStatus，不靠 as 强转未知值。 */
function isLoomTaskStatus(value: unknown): value is (typeof LOOM_TASK_STATUSES)[number] {
  return (LOOM_TASK_STATUSES as readonly unknown[]).includes(value)
}

/**
 * 与冻结 payload 的 criteriaResults 精确匹配：同长度、同序，每行 criterionId/satisfied/note/
 * evidenceIds 逐一相等（evidenceIds 也同序同内容且每个元素都验过是字符串）。
 */
function criteriaResultsMatchPayload(
  value: unknown,
  attempt: ArtifactReviewAttempt
): boolean {
  if (!Array.isArray(value) || value.length !== attempt.payload.criteriaResults.length) return false
  return attempt.payload.criteriaResults.every((row, index) => {
    const other = value[index] as Record<string, unknown> | undefined
    if (!other || typeof other !== 'object') return false
    if (other.criterionId !== row.criterionId) return false
    if (other.satisfied !== row.satisfied) return false
    if (other.note !== row.note) return false
    const otherEvidence: unknown = other.evidenceIds
    if (!Array.isArray(otherEvidence) || otherEvidence.length !== row.evidenceIds.length) return false
    return row.evidenceIds.every((id, i) => {
      const evidence: unknown = otherEvidence[i]
      return typeof evidence === 'string' && evidence === id
    })
  })
}

/**
 * 完整回执校验：形状 + 身份 + 与冻结 payload 的一致性 + Core 实际回执语义。
 * 真合同（packages/contracts/src/loom.ts:148-165, 341-369）：review 携带
 * acceptanceCriteriaVersion/criteriaResults/reviewerId/reviewedAt；非 replay 的回执里
 * accepted 应 task done/candidate accepted，rejected 应 task ready/candidate rejected，
 * pending 永远不能算 completed；replayed 回执的 taskStatus 是 Core 读到的当前状态
 * （loom.rs 重放分支），允许合法枚举内任意值；reviewerId 只验非空字符串，不硬编码身份。
 * 身份不符/形状不认识/与冻结 payload 不一致一律 unknown。
 */
function validatedReviewReceipt(value: unknown, attempt: ArtifactReviewAttempt): LoomReviewRecordReceipt | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  const review = row.review
  if (!review || typeof review !== 'object' || Array.isArray(review)) return null
  const reviewRow = review as Record<string, unknown>
  if (row.missionId !== attempt.missionId) return null
  // planId：attempt 冻结了 facts.task?.planId 时强证；无 task 时只验非空形状。
  const planId = typeof row.planId === 'string' && row.planId !== '' ? row.planId : null
  if (planId === null) return null
  if (attempt.planId !== null && planId !== attempt.planId) return null
  if (row.taskId !== attempt.taskId) return null
  const reviewId = reviewRow.reviewId
  if (typeof reviewId !== 'string' || reviewId === '') return null
  if (reviewRow.candidateId !== attempt.candidateId) return null
  if (reviewRow.verdict !== attempt.payload.verdict) return null
  if (reviewRow.reason !== attempt.payload.reason) return null
  if (reviewRow.acceptanceCriteriaVersion !== attempt.payload.acceptanceCriteriaVersion) return null
  if (!criteriaResultsMatchPayload(reviewRow.criteriaResults, attempt)) return null
  const reviewerId = reviewRow.reviewerId
  if (typeof reviewerId !== 'string' || reviewerId === '') return null
  const reviewedAt = reviewRow.reviewedAt
  if (typeof reviewedAt !== 'string' || reviewedAt === '') return null
  const taskStatus = row.taskStatus
  if (!isLoomTaskStatus(taskStatus)) return null
  const verdict = attempt.payload.verdict
  const expectedAcceptance = verdict === 'accepted' ? 'accepted' : 'rejected'
  const acceptanceStatus = row.candidateAcceptanceStatus
  // pending 不能算 completed：候选验收状态必须与 verdict 一致（重放也成立：候选
  // 不可变，其 acceptance_status 永远等于它那份评审的 verdict）。
  if (acceptanceStatus !== 'accepted' && acceptanceStatus !== 'rejected') return null
  if (acceptanceStatus !== expectedAcceptance) return null
  const releasedDependencyIds = row.releasedDependencyIds
  if (!Array.isArray(releasedDependencyIds)) return null
  const releasedIds: string[] = []
  for (const entry of releasedDependencyIds) {
    // 每一项都必须是非空字符串；任何形状未知条目让整份回执不可信。
    if (typeof entry !== 'string' || entry === '') return null
    releasedIds.push(entry)
  }
  const replayed = row.replayed
  if (typeof replayed !== 'boolean') return null
  // 非 replay：task 状态必须被 verdict 推进到位；replay：taskStatus 是 Core 读到的
  // 当前状态快照（loom.rs 重放分支），允许合法枚举内任意值。
  if (replayed !== true && taskStatus !== (verdict === 'accepted' ? 'done' : 'ready')) return null
  // 每个字段都验过之后才组装回执，不靠 as 强转掩盖漏验字段。
  return {
    review: {
      reviewId,
      candidateId: attempt.candidateId,
      acceptanceCriteriaVersion: attempt.payload.acceptanceCriteriaVersion,
      verdict: attempt.payload.verdict,
      reason: attempt.payload.reason,
      criteriaResults: attempt.payload.criteriaResults,
      reviewerId,
      reviewedAt
    },
    missionId: attempt.missionId,
    planId,
    taskId: attempt.taskId,
    taskStatus,
    candidateAcceptanceStatus: acceptanceStatus,
    releasedDependencyIds: releasedIds,
    replayed
  }
}

/** 只有错误对象自带精确 kind==='domain_rejection' 与非空 code 才算已证实的拒绝。 */
function structuredRejectionCode(error: unknown): string | null {
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null
  const kind = (error as { kind?: unknown }).kind
  const code = (error as { code?: unknown }).code
  return kind === 'domain_rejection' && typeof code === 'string' && code !== '' ? code : null
}

/**
 * 严格以 attempt 的冻结 payload 发送：同一 commandId、同一份字段，不生成新 ID、
 * 不改 reviewerId、不发任何自制 API（没有 commands.getResult 这类东西，本模块也不造）。
 * 发送前原子登记 attempt 并标记 sending（UI 侧 remember 是幂等 no-op）；同 attempt
 * 的并发 send 共用同一个在途 Promise（返回的就是同一条 record.inFlight）。
 * rpc.request 同步 throw 也安全：执行体在 microtask 中执行，inFlight 先登记、
 * 落定清理必挂上，同步 throw 走统一 catch 记 unknown，显式 retry 可真再发。
 * completed 仅当 Core 回了形状、身份与冻结 payload 都一致的真实回执；已证实的结构化拒绝是 rejected；其余（网络、超时、回执形状不认识、
 * 身份不符）一律 unknown——未知不是成功，落定后状态留在 unknown，调用方不得据此改
 * payload 或另起 command，只能取回原 attempt 同包重试或等待明确结局。
 */
export function sendArtifactReviewAttempt(
  rpc: LoomRpc,
  attempt: ArtifactReviewAttempt
): Promise<ArtifactReviewSendOutcome> {
  const store = attemptStore(rpc)
  const key = attemptStoreKey(attempt.missionId, attempt.candidateId)
  const existing = store.get(key)
  // 同 scope 已有另一个 attempt：不能覆盖，也不能并行发送（旧attempt不能换成新包）。
  if (existing !== undefined && existing.attempt !== attempt) {
    return Promise.reject(new Error('该候选已有另一个未确认的验收attempt，不能覆盖或并行发送'))
  }
  // 同 attempt 的并发 send 共用同一个在途 Promise；发送前原子登记并标记发送。
  if (existing !== undefined && existing.inFlight !== null) return existing.inFlight
  const record: AttemptRecord = existing ?? { attempt, state: 'not_sent', inFlight: null }
  if (existing === undefined) store.set(key, record)
  record.state = 'sending'
  // 执行体放进 microtask：rpc.request 同步 throw 时 inFlight 已先登记、落定清理必挂上。
  const flight = Promise.resolve().then(async (): Promise<ArtifactReviewSendOutcome> => {
    let raw: unknown
    try {
      raw = await rpc.request('loom.review.record', { ...attempt.payload })
    } catch (error) {
      const code = structuredRejectionCode(error)
      if (code !== null) {
        record.state = 'rejected'
        return { state: 'rejected', code, message: readErrorMessage(error, '验收提交被拒绝') }
      }
      record.state = 'unknown'
      return { state: 'unknown', message: readErrorMessage(error, '验收提交结果未知') }
    }
    const receipt = validatedReviewReceipt(raw, attempt)
    if (receipt === null) {
      record.state = 'unknown'
      return { state: 'unknown', message: '验收回执形状、身份或与冻结 payload 不一致，结果未知' }
    }
    record.state = 'completed'
    return { state: 'completed', receipt }
  })
  record.inFlight = flight
  // 落定后清出在途句柄，之后的 unknown 同包重试才能重新发送。
  void flight.then(() => { if (record.inFlight === flight) record.inFlight = null },
    () => { if (record.inFlight === flight) record.inFlight = null })
  return flight
}

// ------------------------------------------------- unconfirmed attempt memory store

/** attempt 的真实生命周期：由 send 内部推进，调用方不可伪造。 */
export type AttemptLifecycle = 'not_sent' | 'sending' | 'unknown' | 'completed' | 'rejected'

type AttemptRecord = {
  attempt: ArtifactReviewAttempt
  state: AttemptLifecycle
  /** 非空表示有一个在途 send，所有并发调用共用同一个 Promise。 */
  inFlight: Promise<ArtifactReviewSendOutcome> | null
}

/**
 * 未确认 attempt 的内存仓：按 rpc 对象分桶（WeakMap，通道被回收时桶随之消失），
 * 桶内按 missionId+candidateId 各保留一条（含生命周期）。不落盘、不跨会话、
 * 没有全局 registry，也没有超时放弃——只有拿到真实回执、收到精确结构化拒绝、
 * 或该 attempt 确实从未发送时才允许显式清理。
 */
const unconfirmedReviewAttempts = new WeakMap<object, Map<string, AttemptRecord>>()

function attemptStoreKey(missionId: string, candidateId: string): string {
  return `${missionId}\u0000${candidateId}`
}

function attemptStore(rpc: LoomRpc): Map<string, AttemptRecord> {
  let store = unconfirmedReviewAttempts.get(rpc)
  if (store === undefined) {
    store = new Map()
    unconfirmedReviewAttempts.set(rpc, store)
  }
  return store
}

/** 登记一条未确认 attempt；重复登记同一对象是幂等 no-op，不同对象拒绝覆盖。 */
export function rememberUnconfirmedReviewAttempt(rpc: LoomRpc, attempt: ArtifactReviewAttempt): void {
  const store = attemptStore(rpc)
  const key = attemptStoreKey(attempt.missionId, attempt.candidateId)
  const existing = store.get(key)
  if (existing !== undefined) {
    if (existing.attempt !== attempt) {
      throw new Error('该候选已有未确认的验收提交，不能覆盖；请先取回原 attempt 或明确清理')
    }
    return
  }
  store.set(key, { attempt, state: 'not_sent', inFlight: null })
}

/** 二次打开同一候选时取回原 attempt（冻结 payload 原样）；没有未确认记录则 null。 */
export function recallUnconfirmedReviewAttempt(
  rpc: LoomRpc,
  missionId: string,
  candidateId: string
): ArtifactReviewAttempt | null {
  return attemptStore(rpc).get(attemptStoreKey(missionId, candidateId))?.attempt ?? null
}

/** 只读查询内部生命周期；调用方不能写。没有记录/对象不符则 null。 */
export function unconfirmedAttemptLifecycle(
  rpc: LoomRpc,
  attempt: ArtifactReviewAttempt
): AttemptLifecycle | null {
  const record = attemptStore(rpc).get(attemptStoreKey(attempt.missionId, attempt.candidateId))
  return record !== undefined && record.attempt === attempt ? record.state : null
}

/** 明确的清理理由；不存在超时/放弃式入口。 */
export type UnconfirmedAttemptDiscardReason = 'confirmed_receipt' | 'confirmed_rejection' | 'never_sent'

const DISCARD_ALLOWED_STATES: Record<UnconfirmedAttemptDiscardReason, AttemptLifecycle> = {
  confirmed_receipt: 'completed',
  confirmed_rejection: 'rejected',
  never_sent: 'not_sent'
}

/**
 * 只对已确定结局的 attempt 清理：真实回执（completed）、精确结构化拒绝（rejected）、
 * 或确实从未发送（not_sent）。理由必须与 send 内部维护的真实状态相符，且必须是同一个
 * attempt 对象——旧 attempt 删不掉同 scope 的新 attempt，通信未知（unknown/sending）
 * 时无论传什么理由都不会被清理。
 */
export function discardUnconfirmedReviewAttempt(
  rpc: LoomRpc,
  attempt: ArtifactReviewAttempt,
  reason: UnconfirmedAttemptDiscardReason
): boolean {
  const store = attemptStore(rpc)
  const record = store.get(attemptStoreKey(attempt.missionId, attempt.candidateId))
  if (record === undefined || record.attempt !== attempt) return false
  if (record.state !== DISCARD_ALLOWED_STATES[reason]) return false
  return store.delete(attemptStoreKey(attempt.missionId, attempt.candidateId))
}

// ------------------------------------------------------------ selection refresh

/** 一次选择刷新的结果：contextAvailable=false 表示旧上下文不可再信（缺失/身份变化）。 */
export type ArtifactSelectionRefresh = {
  selection: ArtifactSelection
  contextAvailable: boolean
}

/**
 * 用最新 bundles 刷新打开着的成果 selection：严格同 missionId + artifactId + sha256，
 * 候选按原 candidateId 取回并验证它仍拥有这份证据。任何缺失或身份变化都不自动跳到
 * 另一个候选：保留原只读 selection 并把 contextAvailable 置 false，禁写与状态提示由 UI 负责。
 */
export function refreshArtifactSelection(
  selection: ArtifactSelection,
  bundles: readonly WorkBundle[]
): ArtifactSelectionRefresh {
  const { artifact, candidate, bundle } = selection
  const freshBundle = bundles.find(
    entry => entry.mission.missionId === bundle.mission.missionId
  )
  if (freshBundle === undefined) return { selection, contextAvailable: false }
  // 产物严格同 artifactId + sha256，且 task/run 归属都不变：归属变了就是另一份事实。
  const freshArtifact = freshBundle.artifacts.find(entry =>
    entry.artifactId === artifact.artifactId
    && entry.sha256 === artifact.sha256
    && entry.taskId === artifact.taskId
    && entry.agentRunId === artifact.agentRunId
  )
  if (freshArtifact === undefined) return { selection, contextAvailable: false }
  if (candidate === null) {
    return {
      selection: { artifact: freshArtifact, candidate: null, bundle: freshBundle },
      contextAvailable: true
    }
  }
  // 候选是 immutable 行：同 candidateId 但 contentHash/taskId/钉住的验收标准快照变化
  // 视为身份变化，拒绝静默更新；证据归属也必须仍然成立。
  const freshCandidate = freshBundle.candidates.find(entry =>
    entry.candidateId === candidate.candidateId
    && entry.contentHash === candidate.contentHash
    && entry.taskId === candidate.taskId
    && sameAcceptanceCriteria(entry.acceptanceCriteria, candidate.acceptanceCriteria)
    && entry.evidenceIds.includes(freshArtifact.artifactId)
  )
  if (freshCandidate === undefined) return { selection, contextAvailable: false }
  return {
    selection: { artifact: freshArtifact, candidate: freshCandidate, bundle: freshBundle },
    contextAvailable: true
  }
}

// ------------------------------------------------------- stage review rework release

/**
 * 阶段审查受阻的前缀：Core 只把助手阶段审查的结论写成 `stage review: <reason>`。
 * 这是唯一有「退回重做」出口的阻塞；execution_authority_lost 等其他阻塞属于执行权/
 * 运行时问题，退回重发既救不回来，也会多发一条真实写命令。
 */
const STAGE_REVIEW_BLOCK_PREFIX = 'stage review: '

/** 这条阻塞原因是否来自阶段审查（决定要不要给出退回重做）。 */
export function stageReviewBlocked(reason: string | null | undefined): boolean {
  return (reason ?? '').trim().startsWith(STAGE_REVIEW_BLOCK_PREFIX)
}

/** `loom.task.release` 回执（Core `LoomTaskReleaseResult`）：只用来确认写成功，界面状态一律重读。 */
export type LoomTaskReleaseReceipt = {
  missionId: string
  planId: string
}

/**
 * 退回重做：真实写入已有的准入操作 `loom.task.release`，参数只取浮层里真实投影的
 * missionId/taskId。不生成第二个任务、不自造原因、不改写任务正文；成功后界面必须
 * 由调用方 `await onRefresh()` 重读，本函数不缓存任何第二份状态。
 */
export async function releaseStageReviewTask(
  rpc: LoomRpc,
  missionId: string,
  taskId: string
): Promise<LoomTaskReleaseReceipt> {
  const mission = missionId.trim()
  const task = taskId.trim()
  // 空身份只会写出一条 Core 必然拒绝的请求：宁可在这里说清楚。
  if (mission === '' || task === '') throw new Error('缺少真实的任务身份，暂时不能退回重做')
  return rpc.request<LoomTaskReleaseReceipt>('loom.task.release', { missionId: mission, taskId: task })
}

/**
 * 退回重做的在途表：同一个 Channel + 同一个任务只允许一条 `loom.task.release`。
 * 与验收 attempt 仓同一个手法（按 rpc 对象存 WeakMap），不进全局变量、不跟界面耦合。
 * Core 的 release 接受 DRAFT 或阶段审查受阻的 BLOCKED，一次点击只该是一条命令：
 * 所以 pending 期间的重复点击必须复用同一个 Promise，而不是再写一次。
 */
const releasesInFlight = new WeakMap<object, Map<string, Promise<void>>>()

function inFlightReleases(rpc: LoomRpc): Map<string, Promise<void>> {
  let store = releasesInFlight.get(rpc)
  if (!store) { store = new Map(); releasesInFlight.set(rpc, store) }
  return store
}

/**
 * 一次「退回重做」点击的全部行为，组件只把它接到按钮上：
 * 1. 真实写 `loom.task.release`（missionId/taskId 来自当前投影，不造假）；
 * 2. pending 期间重复点击拿到同一次写入，不会第二条；
 * 3. 写成功后 `await refresh()`，界面只认重读后的投影；
 * 4. 失败原样抛出，由调用方的现有错误位显示。
 */
export function releaseStageReviewRework(input: {
  rpc: LoomRpc
  missionId: string
  taskId: string
  refresh(): Promise<void> | void
}): Promise<void> {
  const store = inFlightReleases(input.rpc)
  const key = `${input.missionId}\u0000${input.taskId}`
  const pending = store.get(key)
  if (pending !== undefined) return pending
  const run = (async (): Promise<void> => {
    await releaseStageReviewTask(input.rpc, input.missionId, input.taskId)
    // 写已经成功：刷新失败不能被说成「退回失败」，否则用户会再点一次。
    try {
      await input.refresh()
    } catch (error) {
      throw new Error('已退回重做，但列表刷新失败：' + readErrorMessage(error, '请稍后刷新'))
    }
  })()
  store.set(key, run)
  // 成功后清表：下一次点击是一次新的真实意图，复用旧 Promise 会让界面等不到刷新。
  return run.finally(() => { if (store.get(key) === run) store.delete(key) })
}

/** 验收标准快照的精确相等：同 version、同序、每条 criterionId/text 相同。 */
function sameAcceptanceCriteria(
  a: LoomCandidate['acceptanceCriteria'],
  b: LoomCandidate['acceptanceCriteria']
): boolean {
  if (a.version !== b.version || a.criteria.length !== b.criteria.length) return false
  return a.criteria.every((criterion, index) =>
    criterion.criterionId === b.criteria[index].criterionId
    && criterion.text === b.criteria[index].text
  )
}
