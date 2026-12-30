// Mikka `lib/artifacts/quote.ts`：成果选文放在消息开头，助手按原位读到，
// 聊天界面再把它拆出来画在正文上方。
//   <quote artifact="<id>" version="2" kind="text">核对首页并保存截图</quote>
//   请把首页截图放大一点
//
// 批注沿用同一个 `element` 引用：留言放在正文里，旧端只读 artifact/version/kind/text/
// selector 也能显示；归一化区域、锚点与文件是附加属性，旧解析器按未知属性忽略。

export interface ArtifactQuotePoint {
  /** 归一化横向锚点，0–100。 */
  x: number
  /** 归一化纵向锚点，0–100。 */
  y: number
}

export interface ArtifactQuoteRegion {
  /** 归一化左边界，0–100。 */
  x: number
  /** 归一化上边界，0–100。 */
  y: number
  /** 归一化宽度，0–100。 */
  width: number
  /** 归一化高度，0–100。 */
  height: number
}

import {
  artifactSourceRangeValue,
  isArtifactSourceRange,
  parseArtifactSourceRange,
  sourceRangeAt,
  type ArtifactSourceRange
} from './html-annotation'
import {
  htmlElementAnchorMatches,
  parseHtmlElementAnchorSelector,
  readHtmlElementAnchor,
  type HtmlElementAnchor
} from './html-element-anchor'

export interface ArtifactQuote {
  artifactId: string
  version: number
  kind: 'text' | 'element'
  /** The quoted words, or the element's text. */
  text: string
  /** For an element: its chip label, such as 「卡片 · 首页截图」. */
  label?: string
  /** For an element: a CSS selector that finds it in that version. */
  selector?: string
  /** 批注锚点（图钉或框选中心），归一化到预览区域 0–100。 */
  anchor?: ArtifactQuotePoint
  /** 批注框选区域，归一化到预览区域 0–100；纯图钉没有这个字段。 */
  region?: ArtifactQuoteRegion
  /** 批注所在的归档相对路径。 */
  file?: string
  /** HTML 源码选文的原文位置（UTF-16 偏移与 1 起始行列）；旧文本引用没有这个字段。 */
  sourceRange?: ArtifactSourceRange
}

/** 已校验的批注锚点：文件、版本与几何绑定在一起，不能拿别的版本/文件顶替。 */
export interface ArtifactQuoteAnchor {
  file: string
  version: number
  anchor: ArtifactQuotePoint
  region: ArtifactQuoteRegion | null
}

export const QUOTE_TEXT_MAX = 2000
/** 拖选区域的最小归一化边长；小于它按图钉处理。 */
export const ARTIFACT_ANNOTATION_MIN_SIZE = 1

const round2 = (value: number): number => Math.round(value * 100) / 100
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))
const formatNumber = (value: number): string => String(round2(value))

/** 把任意输入夹进 0–100 的归一化锚点；非有限数返回 null。 */
export function normalizeArtifactPoint(point: { x?: unknown; y?: unknown } | null | undefined): ArtifactQuotePoint | null {
  if (!point) return null
  const x = typeof point.x === 'number' ? point.x : Number.NaN
  const y = typeof point.y === 'number' ? point.y : Number.NaN
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return { x: round2(clamp(x, 0, 100)), y: round2(clamp(y, 0, 100)) }
}

/** 把区域夹进 0–100；保持尺寸并整体推回边界内，非有限数或零尺寸返回 null。 */
export function normalizeArtifactRegion(region: { x?: unknown; y?: unknown; width?: unknown; height?: unknown } | null | undefined): ArtifactQuoteRegion | null {
  if (!region) return null
  const x = typeof region.x === 'number' ? region.x : Number.NaN
  const y = typeof region.y === 'number' ? region.y : Number.NaN
  const width = typeof region.width === 'number' ? region.width : Number.NaN
  const height = typeof region.height === 'number' ? region.height : Number.NaN
  if (![x, y, width, height].every(Number.isFinite)) return null
  const w = clamp(width, 0, 100)
  const h = clamp(height, 0, 100)
  if (w <= 0 || h <= 0) return null
  const left = round2(clamp(x, 0, 100 - w))
  const top = round2(clamp(y, 0, 100 - h))
  const roundedWidth = round2(Math.min(w, 100 - left))
  const roundedHeight = round2(Math.min(h, 100 - top))
  if (roundedWidth <= 0 || roundedHeight <= 0) return null
  return { x: left, y: top, width: roundedWidth, height: roundedHeight }
}

const escapeAttribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/\n/g, ' ')
const escapeBody = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;')
const unescape = (value: string) => value.replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&amp;/g, '&')

const regionValue = (region: ArtifactQuoteRegion): string =>
  `${formatNumber(region.x)},${formatNumber(region.y)},${formatNumber(region.width)},${formatNumber(region.height)}`
const pointValue = (point: ArtifactQuotePoint): string => `${formatNumber(point.x)},${formatNumber(point.y)}`

function numberList(value: string): number[] | null {
  const parts = value.split(',').map(part => Number(part.trim()))
  return parts.every(Number.isFinite) ? parts : null
}

function parseRegionValue(value: string | undefined): ArtifactQuoteRegion | null {
  if (!value) return null
  const parts = numberList(value)
  if (!parts || parts.length !== 4) return null
  return normalizeArtifactRegion({ x: parts[0], y: parts[1], width: parts[2], height: parts[3] })
}

function parsePointValue(value: string | undefined): ArtifactQuotePoint | null {
  if (!value) return null
  const parts = numberList(value)
  if (!parts || parts.length !== 2) return null
  return normalizeArtifactPoint({ x: parts[0], y: parts[1] })
}

function selectorGeometry(selector: string | undefined): { region: ArtifactQuoteRegion | null; anchor: ArtifactQuotePoint | null } {
  if (!selector) return { region: null, anchor: null }
  const trimmed = selector.trim()
  const rect = /^rect:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/u.exec(trimmed)
  if (rect) {
    const region = normalizeArtifactRegion({ x: Number(rect[1]), y: Number(rect[2]), width: Number(rect[3]), height: Number(rect[4]) })
    return {
      region,
      anchor: region ? normalizeArtifactPoint({ x: region.x + region.width / 2, y: region.y + region.height / 2 }) : null
    }
  }
  const point = /^point:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/u.exec(trimmed)
  if (point) return { region: null, anchor: normalizeArtifactPoint({ x: Number(point[1]), y: Number(point[2]) }) }
  return { region: null, anchor: null }
}

const centerOf = (region: ArtifactQuoteRegion): ArtifactQuotePoint | null =>
  normalizeArtifactPoint({ x: region.x + region.width / 2, y: region.y + region.height / 2 })

/** The message text with the quote in front. */
export function withQuote(text: string, quote: ArtifactQuote | null | undefined): string {
  if (!quote) return text
  const attributes = [`artifact="${escapeAttribute(quote.artifactId)}"`, `version="${quote.version}"`, `kind="${quote.kind}"`]
  if (quote.label) attributes.push(`label="${escapeAttribute(quote.label)}"`)
  if (quote.selector) attributes.push(`selector="${escapeAttribute(quote.selector)}"`)
  if (quote.file) attributes.push(`file="${escapeAttribute(quote.file)}"`)
  if (quote.kind === 'text' && quote.file && isArtifactSourceRange(quote.sourceRange)
    && quote.text.length <= QUOTE_TEXT_MAX && quote.text.length > 0
    && quote.sourceRange.end - quote.sourceRange.start === quote.text.length) {
    attributes.push(`range="${artifactSourceRangeValue(quote.sourceRange)}"`)
  }
  const region = normalizeArtifactRegion(quote.region)
  if (region) attributes.push(`region="${regionValue(region)}"`)
  const anchor = normalizeArtifactPoint(quote.anchor)
  if (anchor) attributes.push(`anchor="${pointValue(anchor)}"`)
  return `<quote ${attributes.join(' ')}>${escapeBody(quote.text.slice(0, QUOTE_TEXT_MAX))}</quote>\n${text}`
}

const kindIsText = (kind: string | undefined): boolean => kind === 'text'

/**
 * HTML 源码精确选文引用：仍走旧 `kind="text"` 与正文，只附加 file 和 range 位置。
 * 只接受真实原文切片、合法行列、同文件/版本绑定与上限内文本，不造缺定位的引用。
 */
export function htmlSourceQuote(input: {
  artifactId: string
  version: number
  file: string
  sourceText: string
  start: number
  end: number
  text: string
}): ArtifactQuote | null {
  const artifactId = input.artifactId.trim()
  const file = input.file.trim()
  if (artifactId === '' || file === '' || !Number.isInteger(input.version) || input.version < 1) return null
  if (typeof input.text !== 'string' || input.text.trim() === '' || input.text.length > QUOTE_TEXT_MAX) return null
  const located = sourceRangeAt(input.sourceText, input.start, input.end)
  if (located === null || input.sourceText.slice(located.start, located.end) !== input.text) return null
  // 只有选区确实落在唯一显式 id 元素里时才附元素 selector；有歧义/注释/脚本内一律退回纯选文。
  // readHtmlElementAnchor 已一次校验唯一性、完整闭合、长度与精确 offset，不再二次扫描。
  const anchor = readHtmlElementAnchor(input.sourceText, { start: located.start, end: located.end })
  return {
    artifactId, version: input.version, kind: 'text', text: input.text, file, sourceRange: located,
    ...(anchor ? { selector: anchor.selector } : {})
  }
}

/** 从源码引用里读回元素 selector（仅 `#id` 形式）；普通文本引用返回 null。 */
export function artifactSourceElementSelector(quote: ArtifactQuote): string | null {
  if (!isArtifactSourceQuote(quote)) return null
  const id = parseHtmlElementAnchorSelector(quote.selector)
  return id === null ? null : `#${id}`
}

/**
 * 当前版本回跳定位：引用必须仍绑定同一成果/版本/文件、原选文偏移与正文一致，
 * 且 `#id` 在当前原文里仍唯一、引用区间仍落在该元素内。否则返回 null 退回原选文。
 */
export function locateArtifactElementQuote(
  quote: ArtifactQuote,
  target: { artifactId: string; version: number; file: string; sourceText: string }
): HtmlElementAnchor | null {
  if (!artifactSourceQuoteMatches(quote, target)) return null
  if (!isArtifactSourceRange(quote.sourceRange)) return null
  const selector = artifactSourceElementSelector(quote)
  if (selector === null) return null
  return htmlElementAnchorMatches(target.sourceText, selector, quote.sourceRange, quote.text)
}

/** 校验源码文本引用仍指向当前成果、版本、文件，且位置切出的原文与引用正文一致。 */
export function artifactSourceQuoteMatches(
  quote: ArtifactQuote,
  target: { artifactId: string; version: number; file: string; sourceText: string }
): boolean {
  if (quote.kind !== 'text' || !quote.file || quote.file !== target.file) return false
  if (quote.artifactId !== target.artifactId || quote.version !== target.version) return false
  if (!isArtifactSourceRange(quote.sourceRange)) return false
  const { start, end } = quote.sourceRange
  if (end > target.sourceText.length || quote.text.length > QUOTE_TEXT_MAX) return false
  if (target.sourceText.slice(start, end) !== quote.text) return false
  const located = sourceRangeAt(target.sourceText, start, end)
  if (located === null) return false
  return located.startLine === quote.sourceRange.startLine && located.startColumn === quote.sourceRange.startColumn
    && located.endLine === quote.sourceRange.endLine && located.endColumn === quote.sourceRange.endColumn
}

/** 是否带 HTML 源码定位的文本引用。 */
export function isArtifactSourceQuote(quote: ArtifactQuote): boolean {
  return quote.kind === 'text' && quote.file !== undefined && quote.file.trim() !== ''
    && quote.sourceRange !== undefined && isArtifactSourceRange(quote.sourceRange)
    && quote.sourceRange.end - quote.sourceRange.start === quote.text.length
}

const QUOTE = /^<quote ((?:[a-z]+="[^"]*"\s*)+)>([\s\S]*?)<\/quote>\n?/

/** Splits a stored message into its quote, if it starts with one, and the rest. */
export function splitQuote(message: string): { quote: ArtifactQuote | null; text: string } {
  const match = QUOTE.exec(message)
  if (!match) return { quote: null, text: message }
  const attributes = Object.fromEntries([...match[1].matchAll(/([a-z]+)="([^"]*)"/g)].map(([, key, value]) => [key, unescape(value)]))
  const version = Number(attributes.version)
  if (!attributes.artifact || !Number.isInteger(version) || version < 1 || (attributes.kind !== 'text' && attributes.kind !== 'element')) return { quote: null, text: message }
  const fromSelector = selectorGeometry(attributes.selector)
  const region = parseRegionValue(attributes.region) ?? fromSelector.region
  const anchor = parsePointValue(attributes.anchor) ?? fromSelector.anchor ?? (region ? centerOf(region) : null)
  const file = attributes.file && attributes.file.trim() !== '' ? attributes.file : undefined
  const body = unescape(match[2])
  const parsedRange = kindIsText(attributes.kind) ? parseArtifactSourceRange(attributes.range) : null
  // 位置与正文长度必须一致；不一致的属性按未知属性忽略，仍保留原文本引用。
  const sourceRange = parsedRange !== null && parsedRange.end - parsedRange.start === body.length ? parsedRange : null
  return {
    quote: {
      artifactId: attributes.artifact, version, kind: attributes.kind, text: body,
      ...(attributes.label ? { label: attributes.label } : {}),
      ...(attributes.selector ? { selector: attributes.selector } : {}),
      ...(file ? { file } : {}),
      ...(sourceRange && file ? { sourceRange } : {}),
      ...(region ? { region } : {}),
      ...(anchor ? { anchor } : {})
    },
    text: message.slice(match[0].length)
  }
}

/**
 * 最薄地组合一条已有元素引用：留言作为正文，图钉/框选作为锚点与 selector，
 * 版本与归档相对路径一起钉住；没有有效几何或留言时返回 null，不造空引用。
 */
export function artifactAnnotationQuote(input: {
  artifactId: string
  version: number
  file: string
  text: string
  anchor?: ArtifactQuotePoint | null
  region?: ArtifactQuoteRegion | null
}): ArtifactQuote | null {
  const artifactId = input.artifactId.trim()
  const file = input.file.trim()
  const text = input.text.trim().slice(0, QUOTE_TEXT_MAX)
  if (artifactId === '' || file === '' || text === '' || !Number.isInteger(input.version) || input.version < 1) return null
  const region = normalizeArtifactRegion(input.region)
  const anchor = normalizeArtifactPoint(input.anchor) ?? (region ? centerOf(region) : null)
  if (anchor === null) return null
  const selector = region
    ? `rect:${regionValue(region)}`
    : `point:${pointValue(anchor)}`
  return {
    artifactId,
    version: input.version,
    kind: 'element',
    text,
    selector,
    file,
    anchor,
    ...(region ? { region } : {})
  }
}

/** 从引用里读回经过校验的批注锚点；缺少文件/版本/几何或类型不对返回 null。 */
export function artifactQuoteAnchor(quote: ArtifactQuote): ArtifactQuoteAnchor | null {
  if (quote.kind !== 'element' || !quote.file || quote.file.trim() === '') return null
  if (!Number.isInteger(quote.version) || quote.version < 1) return null
  const fromSelector = selectorGeometry(quote.selector)
  const region = normalizeArtifactRegion(quote.region) ?? fromSelector.region
  const anchor = normalizeArtifactPoint(quote.anchor) ?? fromSelector.anchor ?? (region ? centerOf(region) : null)
  if (anchor === null) return null
  return { file: quote.file, version: quote.version, anchor, region }
}

/** 批注引用是否仍指向同一份成果、同一版本与同一个归档文件。 */
export function artifactQuoteMatchesAnchor(quote: ArtifactQuote, target: { artifactId: string; version: number; file: string }): boolean {
  const anchor = artifactQuoteAnchor(quote)
  return anchor !== null && quote.artifactId === target.artifactId && anchor.version === target.version && anchor.file === target.file
}

/** 是否批注型元素引用：只认合法几何/锚点，普通 CSS selector（含 rect:focus）保持原引用；旧无 file 的合法数字框仍可识别。 */
export function isArtifactAnnotationQuote(quote: ArtifactQuote): boolean {
  if (quote.kind !== 'element') return false
  if (artifactQuoteAnchor(quote) !== null) return true
  const fromSelector = selectorGeometry(quote.selector)
  return normalizeArtifactRegion(quote.region) !== null
    || normalizeArtifactPoint(quote.anchor) !== null
    || fromSelector.region !== null
    || fromSelector.anchor !== null
}
